// HTTP surface of Coordinator consent approval:
//   GET  /consent/pending?convo_id=…   the parked asks, every kind (chat, spawn, transfer)
//   POST /consent/answer {convo_id, kind, id, decision, reason}
// Agent connections only, and only when convo_id is a top-level
// conversation this device owns AND the user's Coordinator — the same gate
// session_control applies. Checks, in order (every failure is a bare error
// body): client → 403 forbidden; bad shape → 400; convo not this device's →
// 404; not the Coordinator → 403 not_coordinator; an answer while the
// account is panic-locked → 403 account_locked (with since); switch off → 403
// consent_disabled; then per answer: the ask must exist (404) and still be
// awaiting (409 conflict); an approval of an ask a user-only box takes part
// in is 403 user_only (declines stay allowed); a spawn approval into an
// offline, unwakeable box is 409 target_offline; an approval of the
// Coordinator's OWN ask — or of another session's ask the Coordinator had
// it make — is refused unless its cause checks out
// (src/consent-own-ask.js: own_ask_unverified, envelope, left_for_user,
// verifier, verifier_unavailable, routine_cap); approvals at the rolling 24 h cap are
// 409 daily_cap (a cap of 0 is no cap). Declines skip every approval check.
// Opt-in setting MATRON_COORDINATOR_OWN_SESSION_CHATS=1 (off by default): a
// chat ask between the user's own sessions on the user's own boxes, the
// Coordinator's own or another session's, is approved without a root in the
// user's words when the room, its box, the asking box and the target box are
// all the user's, none is user-only or private, no other person or journal is
// in the room, and only the user's own sessions led to the ask (ownSessionChat,
// src/consent-own-ask.js): one the Coordinator relayed is approvable too. An
// integration in its lineage is still refused first. Spawns and transfers
// keep their rules. Its decision row has cause_kind
// 'setting', cause_ref 'own_session_chats'. These approvals have their own
// cap, MATRON_COORDINATOR_OWN_SESSION_CHAT_DAILY_CAP (default 200, 0 = no cap)
// (MATRON_COORDINATOR_OWN_SESSION_CHATS_RELAYED=1 on top, also off by default:
// the same for an ask the Coordinator relayed whose relay does not trace to
// the user's words or tap; cause_ref 'own_session_chats_relayed'.)
// per rolling 24 h; past it the approval is 409 own_session_cap (the ask
// stays for the user; it does not fall back to the cause check). They do not
// count toward the daily cap above.
// Opt-in setting MATRON_COORDINATOR_OWN_BOX_SPAWNS=1 (off by default): a
// spawn ask onto one of the user's own boxes is approved without tracing its
// causes, whatever started it (the user's message, a room message, a routine,
// a carry-on) and whether the Coordinator or another session asked, when the
// target box, the asking box and the asking conversation are all the user's
// and neither box is user-only, protected or private (ownBoxSpawn,
// src/consent-own-ask.js). Every other check stays: not_found, conflict,
// user_only, integration asks, target_offline and the daily cap. Its decision
// row has cause_kind 'setting', cause_ref 'own_box_spawns'; these approvals
// count toward the ordinary daily cap. Chats and transfers are unaffected.
// An ordinary (non-private) Coordinator neither lists nor answers an ask a
// private device takes part in: such an ask is left out of the list and is
// 404 on answer, approve or decline (docs/protocol.md "Device privacy").
// Nothing here can reach a tool permission prompt or a secret request —
// those never exist as journal asks.
import { json, readBody } from './http-body.js'
import { sanitizePeerText } from './peer-text.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { panicLock } from './panic.js'
import {
  CONSENT_REASON_MAX, CONSENT_DAILY_CAP_DEFAULT, CONSENT_OWN_SESSION_CHAT_CAP_DEFAULT, OWN_SESSION_CHATS_REF, OWN_SESSION_CHATS_RELAYED_REF, OWN_BOX_SPAWNS_REF, OWN_BOX_TRANSFERS_REF, CONSENT_TRANSFER_DAILY_CAP_DEFAULT, CONSENT_DAILY_WINDOW_MS, CONSENT_KINDS, CONSENT_DECISIONS,
  getConsentEnabled, getTransferConsentEnabled, getOwnBoxTransfersEnabled, listPendingAsks, parseChatAskId, coordinatorApprovalsSince, deviceState,
  isUserOnlySpawn, isUserOnlyChat, isUserOnlyTransfer, spawnAskInvolvesPrivate, chatAskInvolvesPrivate, transferAskInvolvesPrivate,
} from './consent.js'
import { filteredAgent } from './privacy.js'
import { answerChatAsk, answerSpawnAsk } from './consent-answer.js'
import { answerTransferAsk } from './transfer-consent.js'
import { AUTO_APPROVE_REASON } from './consent.js'
import { getTransfer, isTransferId } from './transfers.js'
import { verifyOwnAsk, confirmOwnAsk, spawnAsk, chatAsk, ownSessionChat, ownBoxSpawn, ownBoxTransfer } from './consent-own-ask.js'
import { getSpawn } from './spawns.js'
import { resolveRelayedAsk, integrationAskRefusal } from './cause-hops.js'
import { parseCauses } from './ask-causes.js'

// An ask with an integration cause anywhere in its lineage, or from a
// device since adopted as an integration, is the user's to answer
// (src/cause-hops.js integrationAskRefusal). Checked here first, for an
// early answer before the verifier is asked; the approval's own
// transaction checks it again (src/consent-answer.js). → true once refused.
function integrationRefused(res, db, userId, causesText, createdAt, convoId = null, askerDeviceId = null) {
  const r = integrationAskRefusal(db, { userId, causes: causesText, createdAt, convoId, askerDeviceId })
  if (!r) return false
  json(res, r.status, r.body)
  return true
}

const forbidden = (res, detail) => { json(res, 403, { error: 'forbidden', ...(detail ? { detail } : {}) }); return true }

// Ownership and role, in that order so a caller who is not the
// Coordinator learns nothing beyond "not yours".
// `answering`: an answer (not the list), which a panic-locked account
// (src/panic.js) refuses ahead of the switch, which the lock turned off.
function coordinatorCaller(db, who, convoId, { answering = false } = {}) {
  if (typeof convoId !== 'string' || !convoId || convoId.length > 128) return { status: 400 }
  const convo = db.prepare('SELECT owner_user_id, agent_device_id, parent_convo_id FROM conversations WHERE id=?').get(convoId)
  if (!convo || convo.owner_user_id !== who.userId || convo.agent_device_id !== who.deviceId || convo.parent_convo_id != null) return { status: 404 }
  if (getCoordinatorConvoId(db, who.userId) !== convoId) return { status: 403, detail: 'not_coordinator' }
  const lock = answering ? panicLock(db, who.userId) : null
  if (lock) return { status: 403, detail: 'account_locked', since: lock.since }
  if (!getConsentEnabled(db, who.userId)) return { status: 403, detail: 'consent_disabled' }
  return { ok: true }
}

function refuse(res, gate) {
  if (gate.status === 400) { json(res, 400, { error: 'bad_request' }); return true }
  if (gate.status === 404) { json(res, 404, { error: 'not_found' }); return true }
  if (gate.since != null) { json(res, 403, { error: 'forbidden', detail: gate.detail, since: gate.since }); return true }
  return forbidden(res, gate.detail)
}

export async function handleConsentRoute(ctx, req, res, url, who) {
  if (url.pathname !== '/consent/pending' && url.pathname !== '/consent/answer') return false
  const { db, hub, waker } = ctx
  if (who.kind !== 'agent') return forbidden(res)
  if (req.method === 'GET' && url.pathname === '/consent/pending') {
    const gate = coordinatorCaller(db, who, url.searchParams.get('convo_id'))
    if (!gate.ok) return refuse(res, gate)
    json(res, 200, { pending: listPendingAsks({ db, hub, waker }, who.userId, { excludePrivate: filteredAgent(db, who) }) })
    return true
  }
  if (req.method !== 'POST' || url.pathname !== '/consent/answer') return false
  const body = await readBody(req)
  const gate = coordinatorCaller(db, who, body.convo_id, { answering: true })
  if (!gate.ok) return refuse(res, gate)
  if (!CONSENT_KINDS.has(body.kind) || !CONSENT_DECISIONS.has(body.decision)) { json(res, 400, { error: 'bad_request' }); return true }
  if (typeof body.reason !== 'string' || body.reason.length > CONSENT_REASON_MAX) { json(res, 400, { error: 'bad_request' }); return true }
  const reason = sanitizePeerText(body.reason, CONSENT_REASON_MAX)
  // Reserved for the journal's automatic approvals (it also keys their hourly count).
  if (!reason || reason === AUTO_APPROVE_REASON) { json(res, 400, { error: 'bad_request' }); return true }
  const decidedBy = { kind: 'coordinator', deviceId: who.deviceId, convoId: body.convo_id, reason }
  const ordinary = filteredAgent(db, who)
  // Every refusal comes BEFORE any state changes, so a refused answer
  // leaves the ask exactly as it was — for the user.
  if (body.kind === 'spawn') {
    if (typeof body.id !== 'string' || !body.id || body.id.length > 128) { json(res, 400, { error: 'bad_request' }); return true }
    if (ordinary) {
      const row = getSpawn(db, body.id)
      if (row && row.user_id === who.userId && row.state === 'awaiting_user' && spawnAskInvolvesPrivate(db, row)) { json(res, 404, { error: 'not_found' }); return true }
    }
    if (body.decision === 'approve') {
      const row = getSpawn(db, body.id)
      if (!row || row.user_id !== who.userId) { json(res, 404, { error: 'not_found' }); return true }
      if (row.state !== 'awaiting_user') { json(res, 409, { error: 'conflict' }); return true }
      if (isUserOnlySpawn(db, who.userId, row)) return forbidden(res, 'user_only')
      if (integrationRefused(res, db, who.userId, row.causes, row.created_at, row.from_convo_id, row.from_device_id)) return true
      if (deviceState({ db, hub, waker }, who.userId, row.target_device_id) === 'offline') {
        json(res, 409, { error: 'conflict', detail: 'target_offline' }); return true
      }
      const ask = spawnAsk(db, who, body, row)
      // The opt-in setting for spawns onto the user's own boxes: whatever
      // started the ask, no cause trace. The ordinary daily cap still applies.
      const ownBox = ctx.ownBoxSpawns === true && ownBoxSpawn(db, who, row)
      if (ownBox) Object.assign(decidedBy, { causeKind: 'setting', causeRef: OWN_BOX_SPAWNS_REF })
      const verdict = ownBox ? null : await verifyOwnAsk(ctx, { who, convoId: body.convo_id, reason, ask })
      if (!approvalAllowed(ctx, res, who, ask, verdict, decidedBy)) return true
    }
    const r = answerSpawnAsk(ctx, { userId: who.userId, requestId: body.id, decision: body.decision, decidedBy })
    json(res, r.status, r.body); return true
  }
  if (body.kind === 'transfer') return answerTransfer(ctx, res, who, body, decidedBy, ordinary)
  const key = parseChatAskId(body.id)
  if (!key) { json(res, 400, { error: 'bad_request' }); return true }
  if (ordinary && chatAskInvolvesPrivate(db, who.userId, key.roomId, key.targetDeviceId)) { json(res, 404, { error: 'not_found' }); return true }
  if (body.decision === 'approve') {
    if (isUserOnlyChat(db, who.userId, key.roomId, key.targetDeviceId)) return forbidden(res, 'user_only')
    const ask = chatAsk(db, who, body, key)
    if (ask && integrationRefused(res, db, who.userId, ask.causes, ask.createdAt, ask.askConvoId, ask.initiatorDeviceId)) return true
    // The opt-in setting for chats between the user's own sessions: no trace
    // to the user's words, its own cap, and the decision row names the setting.
    // The Coordinator's own ask or another session's, a relayed one included
    // (fork behaviour), as long as only the user's own sessions led to it; an
    // integration in its lineage was refused above.
    // MATRON_COORDINATOR_OWN_SESSION_CHATS_RELAYED=1 (upstream's opt-in) keeps
    // its finer form: a relayed ask whose relay traces to the user's own words
    // or tap is approved on that root, as before; any other relayed ask is
    // approved on the setting with cause_ref own_session_chats_relayed.
    let ownSession = false
    let relayedRef = false
    if (ctx.ownSessionChats === true && ownSessionChat(db, who, ask)) {
      if (ctx.ownSessionChatsRelayed === true && !ask.own) {
        const relay = resolveRelayedAsk(db, { who, userId: who.userId, causes: parseCauses(ask.causes), createdAt: ask.createdAt, fromConvoId: ask.askConvoId })
        if (!relay.relayed) ownSession = true
        else if (!(relay.ok && relay.root.kind !== 'routine')) { ownSession = true; relayedRef = true }
      } else ownSession = true
    }
    if (ownSession) Object.assign(decidedBy, { causeKind: 'setting', causeRef: relayedRef ? OWN_SESSION_CHATS_RELAYED_REF : OWN_SESSION_CHATS_REF })
    const verdict = ask && !ownSession ? await verifyOwnAsk(ctx, { who, convoId: body.convo_id, reason, ask }) : null
    if (!approvalAllowed(ctx, res, who, ask, verdict, decidedBy, { ownSession })) return true
  }
  const r = answerChatAsk(ctx, { userId: who.userId, roomId: key.roomId, targetDeviceId: key.targetDeviceId, decision: body.decision, decidedBy })
  json(res, r.status, r.body)
  return true
}

// A file transfer. For an ordinary Coordinator, one a private device takes
// part in is the 404 an unknown id gets, decline included. An approval is
// refused, before anything changes, when the sender's secret scan flagged
// the file (the user alone may let that through), when a user-only box
// sends or receives it, and when the Coordinator sent it from its own
// session: a file the Coordinator sends is the user's to approve, whatever
// its causes say. One the Coordinator had another session send (its causes
// lead back to a carry-on, room message or spawn of the Coordinator's,
// src/cause-hops.js) is the user's too, unless the user switched on
// "Let the Coordinator approve file transfers" (getTransferConsentEnabled):
// then it is answered like any other, and its decision row names the
// switch. The switch is for transfers alone; spawns and chats keep their
// rule. A second switch, "Let the Coordinator approve file transfers between
// my own boxes" (getOwnBoxTransfersEnabled), lifts both of those rules for a
// transfer that stays among the user's own boxes and sessions
// (ownBoxTransfer): the Coordinator's own sends included. A flagged file, a
// user-only box and any other person never qualify. Then the transfer cap, which counts transfers apart from the
// daily cap on chats and spawns.
function answerTransfer(ctx, res, who, body, decidedBy, ordinary) {
  if (!isTransferId(body.id)) { json(res, 400, { error: 'bad_request' }); return true }
  if (ordinary && transferAskInvolvesPrivate(ctx.db, who.userId, getTransfer(ctx.db, body.id))) { json(res, 404, { error: 'not_found' }); return true }
  if (body.decision === 'approve') {
    const row = getTransfer(ctx.db, body.id)
    if (!row || row.user_id !== who.userId) { json(res, 404, { error: 'not_found' }); return true }
    if (row.consent !== 'awaiting_user' || row.phase !== 'open') { json(res, 409, { error: 'conflict' }); return true }
    if (row.scan_verdict === 'flagged') return forbidden(res, 'secret_scan_flagged')
    if (isUserOnlyTransfer(ctx.db, who.userId, row)) return forbidden(res, 'user_only')
    if (integrationRefused(res, ctx.db, who.userId, row.causes, row.created_at, row.from_convo_id, row.sender_device_id)) return true
    // The user's opt-in switch for transfers between their own boxes: the
    // Coordinator's own sends and relayed ones need no cause trace. Flagged
    // files, user-only boxes and integrations were refused above.
    const ownBox = getOwnBoxTransfersEnabled(ctx.db, who.userId) && ownBoxTransfer(ctx.db, who.userId, row)
    if (ownBox) Object.assign(decidedBy, { causeKind: 'setting', causeRef: OWN_BOX_TRANSFERS_REF })
    else if (row.from_convo_id === body.convo_id) {
      json(res, 403, { error: 'forbidden', detail: 'own_ask_unverified', why: 'a file the Coordinator sends is the user\'s to approve' }); return true
    }
    const relay = ownBox ? { relayed: false } : resolveRelayedAsk(ctx.db, { who, userId: who.userId, causes: parseCauses(row.causes), createdAt: row.created_at, fromConvoId: row.from_convo_id })
    if (relay.relayed) {
      if (!getTransferConsentEnabled(ctx.db, who.userId)) {
        json(res, 403, { error: 'forbidden', detail: 'own_ask_unverified', why: 'a file the Coordinator had another session send is the user\'s to approve while Coordinator file approvals are off' }); return true
      }
      Object.assign(decidedBy, { causeKind: 'setting', causeRef: 'transfer_consent' })
    }
    if (!approvalAllowed(ctx, res, who, { kind: 'transfer', own: false }, null, decidedBy)) return true
  }
  const r = answerTransferAsk(ctx, { userId: who.userId, transferId: body.id, decision: body.decision, decidedBy })
  json(res, r.status, r.body)
  return true
}

// The last checks on an approval, run synchronously right before the
// answer writes anything: for the Coordinator's own ask (or one it had
// another session make) the verdict of
// verifyOwnAsk (src/consent-own-ask.js) and its re-checks after the wait,
// its root landing on decidedBy for the decision row; then the daily cap
// (0 = unlimited, MATRON_COORDINATOR_CONSENT_DAILY_CAP=0), or for a
// transfer the transfer cap (MATRON_COORDINATOR_TRANSFER_DAILY_CAP). `ask` is null
// for a chat ask that is not awaiting — the answer path gives its own
// 404 / 409 then. → false once a refusal is sent.
function approvalAllowed(ctx, res, who, ask, verdict, decidedBy, { ownSession = false } = {}) {
  if (verdict) {
    const refused = verdict.ok ? confirmOwnAsk(ctx, { who, ask, verdict }) : verdict
    if (refused) { json(res, refused.status, refused.body); return false }
    Object.assign(decidedBy, verdict.cause)
  }
  if (ownSession) {
    const setCap = ctx.ownSessionChatDailyCap
    const cap = Number.isInteger(setCap) && setCap >= 0 ? setCap : CONSENT_OWN_SESSION_CHAT_CAP_DEFAULT
    if (cap > 0 && coordinatorApprovalsSince(ctx.db, who.userId, Date.now() - CONSENT_DAILY_WINDOW_MS, { kind: 'own_session' }) >= cap) {
      json(res, 409, { error: 'conflict', detail: 'own_session_cap', cap }); return false
    }
    return true
  }
  const transfer = ask?.kind === 'transfer'
  const [setCap, defaultCap] = transfer ? [ctx.consentTransferDailyCap, CONSENT_TRANSFER_DAILY_CAP_DEFAULT] : [ctx.consentDailyCap, CONSENT_DAILY_CAP_DEFAULT]
  const cap = Number.isInteger(setCap) && setCap >= 0 ? setCap : defaultCap
  if (cap > 0 && coordinatorApprovalsSince(ctx.db, who.userId, Date.now() - CONSENT_DAILY_WINDOW_MS, { kind: transfer ? 'transfer' : null }) >= cap) {
    json(res, 409, { error: 'conflict', detail: 'daily_cap', cap }); return false
  }
  return true
}
