import { projectSharingEnabled } from './project-shares.js'
import { chatsOf } from './federation-chats.js'
// HTTP surface of contacts and grants (spec 2026-10-02 matron-to-matron
// sharing, phase 1; docs/protocol.md "Contacts and grants").
//
//   GET    /contacts/users                 this journal's other users, names only
//   GET    /contacts[?state=]              my contacts
//   POST   /contacts {user, convo_id?}     ask someone to be a contact
//   POST   /contacts/:id/answer {decision} approve | decline       (client only)
//   POST   /contacts/:id/block             DELETE /contacts/:id    (remove / withdraw)
//   POST   /contacts/:id/unblock                                   (client only)
//   GET    /contacts/:id/activity          the audit events for one contact
//   /contacts/invites…                      contacts on other journals, and an agent's ask for an
//                                           invite link (src/federation-contacts-http.js)
//   POST   /missions/:id/shares {contact, level, brief?, exclude_media?, keep_level?, convo_id?}
//   GET    /missions/:id/shares            the owner's grants on one mission
//   PATCH  /missions/:id/shares/:grant {level}  change an active mission grant (owner client only)
//   DELETE /missions/:id/shares/:grant         revoke (owner client only)
//   POST   /projects/:id/shares {contact, level, brief?, exclude_media?, keep_level?, convo_id?}
//   GET    /projects/:id/shares               the owner's grants and preview
//   PATCH  /projects/:id/shares/:grant {level} change an active project grant (owner client only)
//   DELETE /projects/:id/shares/:grant         revoke (owner client only)
//   GET    /grants[?direction=in|out][&state=]
//   POST   /grants/:id/answer {decision, level?, exclude_media?, keep_level?, start_session?}   (client only)
//   DELETE /grants/:id                     revoke (owner) / leave (grantee)
//
// Who may do what:
//   - An AGENT asking (POST /contacts, POST …/shares) never sends anything:
//     the ask is parked, a card and its tracker mirror go to the agent's
//     own user, and only that user's tap sends it on. A CLIENT asking is the
//     user's own tap, and goes straight out.
//   - Every answer is a client's. An agent — the Coordinator included — gets
//     403 on both answer routes and on unblock, and these asks are not in
//     /consent/pending: a card from another person, or one that sends data
//     to another person, is the user's alone.
//   - Agents may remove, block and revoke: those only ever reduce access.
import { json, readBody } from './http-body.js'
import { badRequest, notFound, conflict } from './http-who.js'
import { PEOPLE_EVENT_TYPE } from './journal.js'
import {
  DECISIONS, CONTACT_STATES, contactRow, listJournalUsers, getContactRaw, listContacts, requestContact, answerContact,
  removeContact, blockContact, unblockContact,
} from './contacts.js'
import { grantRow, getGrantRaw, shareMission, shareProject, changeMissionGrantLevel, answerGrant, revokeGrant, projectOfferPreview, listGrants, askOf, GRANT_LEVELS, GRANT_STATES } from './grants.js'
import { validBrief, validExcludeMedia, validKeepLevel } from './handover.js'
import { onContactOutcome, onContactEnded, onContactUnblocked, onGrantOutcome, onGrantRevoked, snapshotGrantShares } from './sharing-events.js'
import { HANDOVER_CHOICE, beginHandoverSession, pickableBoxes, cardLine } from './handover-session.js'
import { talkQuestionActions, recordFollowUpTap } from './talk-requests-events.js'
import { visibleMission, writableConvo } from './missions-http.js'
import { getProject } from './projects.js'
import { filteredAgent } from './privacy.js'
import { getItem } from './items.js'
import { USERNAME_RE } from './users-http.js'
import { revokeSharesBetween, linksBetween, endPersonRoom } from './person-rooms.js'
import { onPersonRoomEnded, onShareEnded } from './person-rooms-events.js'
import { handleInviteRoute } from './federation-contacts-http.js'
import { listIncoming, getIncoming, incomingRow } from './federation-grants.js'
import { applyInviteAnswer } from './federation-invite-asks.js'
import { shapeReply } from './integration-text.js'
import { fedRoomsOf } from './federation-rooms.js'
import { userOnlyDevice } from './consent.js'
import { isPrivateDevice } from './db.js'
import { TRUSTED_SHARES_HOURLY_CAP, TRUST_ROOMS_WINDOW_MS } from './federation-trust-rooms.js'

// Phase 2's share of a contact ending: every room between the two people
// ends on both sides, and every session either one shared with the other
// stops being offered. The state changes run inside the same transaction
// as the contact ending (endContact), so a contact can never end while a
// joined room between the two keeps copying messages. Telling the apps and
// agents comes after the commit, best effort.
function endPeopleRoomsInTx(db, out) {
  const own = out.contact
  if (own.peer_user_id == null) return null
  const links = []
  for (const l of linksBetween(db, own.user_id, own.peer_user_id)) {
    const to = ['awaiting_owner', 'awaiting_guest', 'starting'].includes(l.state) ? 'withdrawn' : 'left'
    const side = own.user_id === l.owner_user_id ? 'owner' : 'guest'
    const by = l.kind === 'chat' ? `${side}:${own.state === 'blocked' ? 'block' : 'contact_removed'}` : 'contact_removed'
    const before = endPersonRoom(db, { linkId: l.id, to, by })
    if (before) links.push(before)
  }
  const peerId = out.peer?.id ?? db.prepare('SELECT id FROM contacts WHERE user_id=? AND peer_user_id=? AND peer_journal IS NULL').get(own.peer_user_id, own.user_id)?.id
  return { links, shares: revokeSharesBetween(db, [own.id, peerId]) }
}

function notifyPeopleRoomsEnded(ctx, out) {
  out.chats?.()
  const ended = out.peopleRooms
  if (!ended) return
  try {
    for (const before of ended.links) onPersonRoomEnded(ctx, before, 'contact_removed')
    for (const s of ended.shares) onShareEnded(ctx, s)
  } catch (err) {
    console.error('person rooms: contact end notice failed (the contact change stands)', err)
  }
}

// Removing or blocking, the rooms and session shares between the two
// people, and for a contact on another journal the message that tells its
// journal, in one transaction: the ending never commits without the
// message that carries it, nor with a room still joined.
const endContact = (ctx, end) => ctx.db.transaction(() => {
  const out = end()
  if (out) {
    out.peopleRooms = endPeopleRoomsInTx(ctx.db, out)
    if (out.contact.peer_journal) out.chats = chatsOf(ctx.db)?.endContactTx(out.contact.id, out.contact.state === 'blocked' ? 'block' : 'contact_removed')
    ctx.federationContacts?.queueEnd(out)
  }
  return out
})()

const forbidden = (res) => { json(res, 403, { error: 'forbidden' }); return true }
const blocked = (res, by, extra = {}) => conflict(res, { blocked_by: by, ...extra })
const handoverCount = (who, count) => who.kind === 'client' && count ? { kept_out: count } : {}
const CONTACT_CONFLICTS = new Set(['already_contact', 'pending', 'pending_in', 'blocked', 'too_many_asks', 'not_pending', 'not_active', 'not_blocked'])
const GRANT_CONFLICTS = new Set(['not_contact', 'level_unavailable', 'private_mission', 'pending', 'too_many_asks', 'not_pending', 'not_active',
  'handed_over', 'mission_closed', 'project_closed', 'empty_project', 'handover_changed', 'federation_off', 'shared_project', 'kept_out_missions'])

// The conversation an agent's ask is parked in — where its card goes. Same
// gate as every other agent-authored append. A client names none.
function askConvo(db, who, convoId) {
  if (who.kind !== 'agent') return { convoId: null }
  if (typeof convoId !== 'string' || !convoId) return { status: 400 }
  if (!writableConvo(db, who, convoId)) return { status: 404 }
  return { convoId }
}

const by = (who) => (who.kind === 'agent' ? 'agent' : 'user')

// Shares sent to this contact without the user's tap in the last window:
// the silent audit lines autoShare and autoSessionShare write (auto:
// 'trusted_person'), in her own People conversation.
// The conversation comes first and the index is named: left alone, SQLite reads
// every event the user has through (user_id, seq), and since this runs inside
// the request, the whole server waits for it.
export const TRUSTED_SHARES_SQL = `SELECT COUNT(*) AS n FROM conversations c
      CROSS JOIN events e INDEXED BY idx_events_convo ON e.convo_id = c.id AND e.user_id = c.owner_user_id
    WHERE c.owner_user_id = ? AND c.system = 'people' AND e.type = ? AND e.ts > ?
      AND json_extract(e.payload, '$.auto') = 'trusted_person' AND json_extract(e.payload, '$.contact_id') = ?`
function trustedSharesSince(db, userId, contactId, since) {
  return db.prepare(TRUSTED_SHARES_SQL).get(userId, PEOPLE_EVENT_TYPE, since, contactId).n
}

// An agent's ask that goes out without the user's tap, because the other
// person is on MATRON_TRUSTED_PEOPLE for this user (federation-rooms.js
// trustedPerson). Never from a box only the user may approve for (protected
// or user-only) or a private one: those keep the card. At most
// TRUSTED_SHARES_HOURLY_CAP an hour per contact; over it, the card again.
export function trustedAsk(ctx, who, contact, now = Date.now()) {
  if (who.kind !== 'agent') return false
  if (userOnlyDevice(ctx.db, who.userId, who.deviceId) || isPrivateDevice(ctx.db, who.deviceId)) return false
  if (!fedRoomsOf(ctx.db)?.trustedPerson(who.userId, contact)) return false
  if (trustedSharesSince(ctx.db, who.userId, contact.id, now - TRUST_ROOMS_WINDOW_MS) >= TRUSTED_SHARES_HOURLY_CAP) {
    console.warn(`sharing: trusted person share cap reached for ${contact.peer_user}@${contact.peer_journal}; the normal card stays`)
    return false
  }
  return true
}

// --- Contacts ---------------------------------------------------------------

async function handleContactRequest(ctx, req, res, who) {
  const { db } = ctx
  const body = await readBody(req)
  if (typeof body.user !== 'string' || !USERNAME_RE.test(body.user)) return badRequest(res)
  const convo = askConvo(db, who, body.convo_id)
  if (convo.status === 400) return badRequest(res)
  if (convo.status === 404) return notFound(res)
  let out
  try {
    out = requestContact(db, { userId: who.userId, peerName: body.user, by: by(who), convoId: convo.convoId, deviceId: who.deviceId })
  } catch (err) {
    // Unknown user and "yourself" are one 404.
    if (err.message === 'no_user') return notFound(res)
    if (CONTACT_CONFLICTS.has(err.message)) return blocked(res, err.message)
    throw err
  }
  onContactOutcome(ctx, who, out)
  // `pending`: whose yes is still needed. A request the other person has
  // blocked answers exactly like one they have not seen yet.
  const pending = out.outcome === 'parked' ? 'owner' : (out.contact.state === 'active' ? null : 'peer')
  json(res, out.outcome === 'parked' ? 202 : 201, { contact: contactRow(out.contact), ...(pending ? { pending } : {}) })
  return true
}

// Shared by POST /contacts/:id/answer and a tap on the mirror's button.
// Returns {status, body} for the caller to send, plus `closed` (the mirror
// that the answer closed) for the item route.
export function applyContactAnswer(ctx, who, contactId, decision) {
  const { db } = ctx
  let out
  try {
    out = answerContact(db, { userId: who.userId, contactId, decision })
  } catch (err) {
    if (CONTACT_CONFLICTS.has(err.message)) return { status: 409, body: { error: 'conflict', blocked_by: err.message } }
    throw err
  }
  if (!out) return { status: 404, body: { error: 'not_found' } }
  const closed = onContactOutcome(ctx, who, out)
  if (out.outcome === 'expired') return { status: 409, body: { error: 'conflict', blocked_by: 'expired' }, closed }
  return { status: 200, body: { contact: contactRow(out.contact) }, closed }
}

// Block a contact, as POST /contacts/:id/block does: the people chat
// banner's Block reaches the same place. → the contact row, or an
// {error} the caller maps to a status.
export function blockContactFlow(ctx, who, contactId) {
  let out
  try { out = endContact(ctx, () => blockContact(ctx.db, { userId: who.userId, contactId })) } catch (err) {
    if (CONTACT_CONFLICTS.has(err.message)) return { error: err.message }
    throw err
  }
  if (!out) return { error: 'not_found' }
  onContactEnded(ctx, who, out, 'blocked')
  notifyPeopleRoomsEnded(ctx, out)
  ctx.federationContacts?.kick()
  return { contact: out.contact }
}

async function handleContactSub(ctx, req, res, url, who, id, sub) {
  const { db } = ctx
  const own = getContactRaw(db, who.userId, id)
  if (!own) return notFound(res)
  if (!sub) {
    if (req.method === 'GET') { json(res, 200, { contact: contactRow(own) }); return true }
    if (req.method === 'DELETE') {
      let out
      try { out = endContact(ctx, () => removeContact(db, { userId: who.userId, contactId: own.id })) } catch (err) {
        if (CONTACT_CONFLICTS.has(err.message)) return blocked(res, err.message)
        throw err
      }
      if (!out) return notFound(res)
      onContactEnded(ctx, who, out, 'removed')
      notifyPeopleRoomsEnded(ctx, out)
      ctx.federationContacts?.kick()
      json(res, 200, { contact: contactRow(out.contact) })
      return true
    }
    return false
  }
  if (sub === 'activity' && req.method === 'GET') {
    // Client-only, like the events it lists: a line about an ask the user
    // has not yet answered must not reach an agent through this door
    // either (sharing-events.js, rule 1).
    if (who.kind !== 'client') return forbidden(res)
    json(res, 200, { events: contactActivity(db, who.userId, own.id) })
    return true
  }
  if (req.method !== 'POST') return false
  if (sub === 'answer') {
    if (who.kind !== 'client') return forbidden(res)
    const body = await readBody(req)
    if (!DECISIONS.includes(body.decision)) return badRequest(res)
    const r = applyContactAnswer(ctx, who, own.id, body.decision)
    json(res, r.status, r.body)
    return true
  }
  if (sub === 'block') {
    let out
    try { out = endContact(ctx, () => blockContact(db, { userId: who.userId, contactId: own.id })) } catch (err) {
      if (CONTACT_CONFLICTS.has(err.message)) return blocked(res, err.message)
      throw err
    }
    if (!out) return notFound(res)
    onContactEnded(ctx, who, out, 'blocked')
    notifyPeopleRoomsEnded(ctx, out)
    ctx.federationContacts?.kick()
    json(res, 200, { contact: contactRow(out.contact) })
    return true
  }
  if (sub === 'unblock') {
    if (who.kind !== 'client') return forbidden(res)
    let out
    try { out = unblockContact(db, { userId: who.userId, contactId: own.id }) } catch (err) {
      if (CONTACT_CONFLICTS.has(err.message)) return blocked(res, err.message)
      throw err
    }
    if (!out) return notFound(res)
    onContactUnblocked(ctx, out)
    json(res, 200, { contact: contactRow(out.contact) })
    return true
  }
  return false
}

// The audit trail for one contact, newest first: the `people` events in the
// caller's own People conversation that name this contact row. Clients
// only: the events are client-only in the timeline, and so is this door.
const ACTIVITY_MAX = 200
function contactActivity(db, userId, contactId) {
  return db.prepare(`SELECT e.seq, e.ts, e.payload FROM events e
      JOIN conversations c ON c.id = e.convo_id AND c.owner_user_id = e.user_id AND c.system = 'people'
    WHERE +e.user_id = ? AND e.type = ? AND json_extract(e.payload, '$.contact_id') = ?
    ORDER BY e.seq DESC LIMIT ${ACTIVITY_MAX}`).all(userId, PEOPLE_EVENT_TYPE, contactId)
    .map((r) => ({ seq: r.seq, ts: r.ts, ...JSON.parse(r.payload) }))
}

// --- Grants -----------------------------------------------------------------

// `subject` is {kind:'mission'|'project', row}. A hand-over (level owner)
// needs `brief`; `exclude_media` is the owner's own unticking, so only a
// client may send it with the ask (an agent's ask is unticked on the card).
async function handleShareCreate(ctx, req, res, who, subject) {
  const { db } = ctx
  const body = await readBody(req)
  // A contact id or name, or the address (name@host) of one on another journal.
  if (typeof body.contact !== 'string' || !body.contact || body.contact.length > 324) return badRequest(res)
  const level = body.level ?? 'read'
  if (!GRANT_LEVELS.includes(level)) return badRequest(res)
  let brief = null
  if (level === 'owner') {
    brief = validBrief(body.brief)
    if (!brief) return badRequest(res)
  }
  const excludeMedia = validExcludeMedia(body.exclude_media)
  if (excludeMedia === null || (excludeMedia !== undefined && (who.kind !== 'client' || level !== 'owner'))) return badRequest(res)
  // What the owner keeps on the copy: a hand-over's alone. An agent may ask
  // for it; the owner's card can still change it.
  const keepLevel = validKeepLevel(body.keep_level)
  if (keepLevel === null || (keepLevel !== undefined && level !== 'owner')) return badRequest(res)
  const convo = askConvo(db, who, body.convo_id)
  if (convo.status === 400) return badRequest(res)
  if (convo.status === 404) return notFound(res)
  const args = { ownerUserId: who.userId, contact: body.contact, level, brief, excludeMedia: excludeMedia ?? null, keepLevel: keepLevel ?? null, by: by(who), convoId: convo.convoId, deviceId: who.deviceId }
  let out
  try {
    out = subject.kind === 'project'
      ? shareProject(db, { ...args, projectId: subject.row.id })
      : shareMission(db, { ...args, missionId: subject.row.id, federate: ctx.federationGrants?.federate ?? null })
  } catch (err) {
    if (err.message === 'no_mission' || err.message === 'no_project') return notFound(res)
    if (err.message === 'no_brief') return badRequest(res)
    if (GRANT_CONFLICTS.has(err.message)) return blocked(res, err.message, handoverCount(who, err.keptOut))
    throw err
  }
  if (out.existing) { json(res, 200, { grant: grantRow(out.grant, who.userId), existing: true }); return true }
  ctx.federationGrants?.kick()
  const parked = (out.grant.pending_state ?? out.grant.state) === 'awaiting_owner'
  // A read or contribute share with a trusted person goes out now: no card,
  // no tracker item, and a silent audit line. A hand-over keeps its card.
  if (parked && subject.kind === 'mission' && askOf(out.grant).level !== 'owner') {
    const sent = autoShare(ctx, who, out.grant)
    if (sent?.outcome === 'sent') { json(res, 201, { grant: grantRow(sent.grant, who.userId), pending: 'peer' }); return true }
    if (sent) return blocked(res, sent.reason ?? sent.outcome)
  }
  onGrantOutcome(ctx, who, { outcome: parked ? 'parked' : 'sent', grant: out.grant })
  json(res, parked ? 202 : 201, { grant: grantRow(out.grant, who.userId), pending: parked ? 'owner' : 'peer' })
  return true
}

// The owner's yes to her agent's share ask, given by the journal because
// the contact is a trusted person. → the answer's outcome, or null when the
// ask stays parked for her card (not trusted, or the yes did not send it).
function autoShare(ctx, who, grant) {
  const { db } = ctx
  const contact = db.prepare('SELECT * FROM contacts WHERE id=?').get(grant.contact_id)
  if (!trustedAsk(ctx, who, contact)) return null
  let out
  try {
    out = answerGrant(db, { userId: who.userId, grantId: grant.id, decision: 'approve', federate: ctx.federationGrants?.federate ?? null })
  } catch (err) {
    console.error('sharing: trusted share approval failed (the ask stays for the user)', err)
    return null
  }
  if (!out) return null
  if (out.outcome !== 'sent') {
    // The ask ended instead (the contact went between the check and the
    // yes): record it as any answer would, and tell the agent.
    onGrantOutcome(ctx, who, out)
    return out
  }
  ctx.federationGrants?.kick()
  const to = `${contact.peer_user}@${contact.peer_journal}`
  console.log(`sharing: sent a share to ${to} without a card (trusted person)`)
  onGrantOutcome(ctx, who, { ...out, quiet: true })
  return out
}

// `excludeMedia` and `keepLevel` (the owner's approval of a hand-over) only come from POST
// /grants/:id/answer. `startSession` (the recipient's accept) is the
// answer's {device_id, workdir?}, or 'coordinator' for the card's New
// session button (src/handover-session.js).
export function applyGrantAnswer(ctx, who, grantId, decision, { level, excludeMedia, keepLevel, startSession = null } = {}) {
  const { db } = ctx
  const current = getGrantRaw(db, grantId)
  const shareBefore = current?.grantee_user_id === who.userId && askOf(current).state === 'pending'
    && (askOf(current).level !== 'owner' || current.state === 'active') && decision === 'approve' ? snapshotGrantShares(db, current) : null
  let out
  try {
    out = answerGrant(db, { userId: who.userId, grantId, decision, level, excludeMedia, keepLevel, federate: ctx.federationGrants?.federate ?? null })
  } catch (err) {
    if (err.message === 'offer_changed') return changedOffer(err.level)
    if (GRANT_CONFLICTS.has(err.message)) return { status: 409, body: { error: 'conflict', blocked_by: err.message } }
    // The subject of a hand-over was deleted under the ask: nothing to take over.
    if (err.message === 'no_mission' || err.message === 'no_project') return { status: 409, body: { error: 'conflict', blocked_by: 'mission_closed' } }
    throw err
  }
  if (!out) return { status: 404, body: { error: 'not_found' } }
  ctx.federationGrants?.kick()
  const closed = onGrantOutcome(ctx, who, { ...out, shareBefore })
  if (out.outcome === 'expired') return { status: 409, body: { error: 'conflict', blocked_by: 'expired' }, closed }
  if (out.outcome === 'unavailable') return { status: 409, body: { error: 'conflict', blocked_by: 'not_contact' }, closed }
  if (out.outcome === 'refused') {
    const count = who.userId === out.grant.owner_user_id ? handoverCount(who, out.keptOut) : {}
    return { status: 409, body: { error: 'conflict', blocked_by: out.reason, ...count }, closed }
  }
  const session = out.outcome === 'handed_over' && startSession
    ? { start_session: beginHandoverSession(ctx, { g: out.grant, h: out.handover, request: startSession, itemId: out.before?.grantee_item_id ?? null }) }
    : {}
  return { status: 200, body: { grant: grantRow(out.grant, who.userId), ...session }, closed }
}

// {device_id, workdir?}: null = malformed.
function startSessionOf(v) {
  if (v == null) return undefined
  if (typeof v !== 'object' || Array.isArray(v) || !Number.isInteger(v.device_id) || v.device_id < 1) return null
  if (v.workdir !== undefined && (typeof v.workdir !== 'string' || !v.workdir || v.workdir.length > 4096)) return null
  return { device_id: v.device_id, ...(v.workdir !== undefined ? { workdir: v.workdir } : {}) }
}

// A share offered by a contact on another journal (src/federation-grants.js):
// the grantee reads it, answers it (client only) or leaves it.
async function handleIncomingGrant(ctx, req, res, who, id, sub) {
  const row = getIncoming(ctx.db, who.userId, id)
  if (!row) return notFound(res)
  if (!sub) {
    if (req.method === 'GET') { json(res, 200, { grant: incomingRow(row) }); return true }
    if (req.method !== 'DELETE') return false
    if (!ctx.federationGrants) return blocked(res, 'federation_off')
    let out
    try { out = ctx.federationGrants.leave(who.userId, id) } catch (err) {
      if (err.message === 'not_active') return blocked(res, 'not_active')
      throw err
    }
    if (!out) return notFound(res)
    json(res, 200, { grant: incomingRow(out.row) })
    return true
  }
  if (req.method !== 'POST') return false
  if (who.kind !== 'client') return forbidden(res)
  const body = await readBody(req)
  if (!DECISIONS.includes(body.decision)) return badRequest(res)
  if (body.level !== undefined && !GRANT_LEVELS.includes(body.level)) return badRequest(res)
  const r = applyIncomingAnswer(ctx, who, id, body.decision, body.level)
  json(res, r.status, r.body)
  return true
}

const changedOffer = (level) => ({ status: 409, body: { error: 'offer_changed', level } })

function applyIncomingAnswer(ctx, who, id, decision, level) {
  if (!ctx.federationGrants) return { status: 409, body: { error: 'conflict', blocked_by: 'federation_off' } }
  let out
  try { out = ctx.federationGrants.answer(who.userId, id, decision, who.deviceId, level) } catch (err) {
    if (err.message === 'offer_changed') return changedOffer(err.level)
    if (err.message === 'not_pending') return { status: 409, body: { error: 'conflict', blocked_by: 'not_pending' } }
    throw err
  }
  if (!out) return { status: 404, body: { error: 'not_found' } }
  return { status: 200, body: { grant: incomingRow(out.row) }, closed: out.closed }
}

async function handleGrantLevelChange(ctx, req, res, who, g) {
  const body = await readBody(req)
  if (!['read', 'contribute'].includes(body.level)) return badRequest(res)
  const shareBefore = snapshotGrantShares(ctx.db, g)
  let out
  try {
    out = changeMissionGrantLevel(ctx.db, { ownerUserId: who.userId, grantId: g.id, level: body.level,
      deviceId: who.deviceId, federate: ctx.federationGrants?.federate ?? null })
  } catch (err) {
    if (GRANT_CONFLICTS.has(err.message)) return blocked(res, err.message)
    if (err.message === 'no_mission' || err.message === 'no_project') return notFound(res)
    throw err
  }
  if (!out) return notFound(res)
  if (!out.existing) {
    ctx.federationGrants?.kick()
    onGrantOutcome(ctx, who, { ...out, shareBefore })
  }
  json(res, out.outcome === 'sent' ? 201 : 200, { grant: grantRow(out.grant, who.userId),
    ...(out.outcome === 'sent' ? { pending: 'peer' } : {}),
    ...(out.existing ? { existing: true } : {}) })
  return true
}

function handleGrantRevoke(ctx, res, who, g) {
  const { db } = ctx
  if (g.subject_kind === 'project' && g.level !== 'owner' && who.kind !== 'client') return forbidden(res)
  const shareBefore = g.state === 'active' ? snapshotGrantShares(db, g) : null
  let out
  try { out = revokeGrant(db, { userId: who.userId, grantId: g.id, federate: ctx.federationGrants?.federate ?? null }) } catch (err) {
    if (GRANT_CONFLICTS.has(err.message)) return blocked(res, err.message)
    throw err
  }
  if (!out) return notFound(res)
  ctx.federationGrants?.kick()
  onGrantRevoked(ctx, out.before, out.by, who, shareBefore)
  json(res, 200, { grant: grantRow(out.grant, who.userId) })
  return true
}

async function handleGrantRoute(ctx, req, res, url, who) {
  const { db } = ctx
  const path = url.pathname
  if (path === '/grants') {
    if (req.method !== 'GET') return false
    const direction = url.searchParams.get('direction')
    if (direction != null && direction !== 'in' && direction !== 'out') return badRequest(res)
    const state = url.searchParams.get('state')
    if (state != null && !GRANT_STATES.includes(state)) return badRequest(res)
    // With the shares offered by contacts on other journals (fg_ ids).
    const incoming = direction === 'out' ? [] : listIncoming(db, who.userId, { state })
    json(res, 200, { grants: [...listGrants(db, who.userId, { direction, state }), ...incoming] })
    return true
  }
  const m = path.match(/^\/grants\/([^/]+)(?:\/(answer))?$/)
  if (!m) return false
  let id
  try { id = decodeURIComponent(m[1]) } catch { return badRequest(res) }
  if (id.startsWith('fg_')) return handleIncomingGrant(ctx, req, res, who, id, m[2])
  // Not a party — or the grantee of a row never sent to them: an ask its
  // owner has not approved yet, or one that ended before they did — is the
  // same 404 as an unknown id.
  const g = getGrantRaw(db, id)
  const party = g && (g.owner_user_id === who.userId || (g.grantee_user_id === who.userId && g.sent_at != null))
  if (!party) return notFound(res)
  if (!m[2]) {
    if (req.method === 'GET') { json(res, 200, { grant: grantRow(g, who.userId) }); return true }
    if (req.method === 'DELETE') return handleGrantRevoke(ctx, res, who, g)
    return false
  }
  if (req.method !== 'POST') return false
  if (who.kind !== 'client') return forbidden(res)
  const body = await readBody(req)
  if (!DECISIONS.includes(body.decision)) return badRequest(res)
  const excludeMedia = validExcludeMedia(body.exclude_media)
  const startSession = startSessionOf(body.start_session)
  const keepLevel = validKeepLevel(body.keep_level)
  if (excludeMedia === null || keepLevel === null || startSession === null) return badRequest(res)
  if (body.level !== undefined && !GRANT_LEVELS.includes(body.level)) return badRequest(res)
  const r = applyGrantAnswer(ctx, who, g.id, body.decision, { level: body.level, excludeMedia, keepLevel, startSession })
  json(res, r.status, r.body)
  return true
}

// A tap on a contact/share mirror's action button (POST /items/:id/comments
// {action}) IS the answer to its card — the path today's apps already have.
// Called by items-http.js ahead of the generic comment path, for a client
// only. The reply has the comment route's shape: the closed item and the
// status row that closed it.
// The recipient's hand-over card (src/handover-session.js): Accept, New
// session, Pick a box (a follow-up question with their boxes) and Decline;
// a follow-up's tap carries `reply_to`.
function handleHandoverTap(ctx, res, who, item, action, replyTo, grantId) {
  const { db } = ctx
  let decision = 'approve'
  let startSession = null
  if (replyTo != null) {
    const offered = talkQuestionActions(db, item.id, replyTo)
    if (!offered || !offered.includes(action)) { json(res, 400, { error: 'unknown_action' }); return true }
    if (action === HANDOVER_CHOICE.decline) decision = 'decline'
    else {
      let picks = {}
      try { picks = JSON.parse(db.prepare('SELECT pick_options FROM grants WHERE id=?').get(grantId)?.pick_options ?? '{}') } catch { /* none */ }
      if (!Number.isInteger(picks[action])) { json(res, 400, { error: 'unknown_action' }); return true }
      startSession = { device_id: picks[action] }
    }
  } else {
    if (!item.actions.includes(action)) { json(res, 400, { error: 'unknown_action' }); return true }
    if (action === HANDOVER_CHOICE.pick) {
      // Only while the hand-over still waits on the recipient.
      const g = getGrantRaw(db, grantId)
      if (!g || g.grantee_user_id !== who.userId || g.sent_at == null || (g.pending_state ?? g.state) !== 'pending' || (g.pending_level ?? g.level) !== 'owner') {
        json(res, 409, { error: 'conflict', blocked_by: 'not_pending' }); return true
      }
      const options = pickableBoxes(db, who.userId)
      if (!Object.keys(options).length) { json(res, 409, { error: 'conflict', blocked_by: 'not_available' }); return true }
      db.prepare('UPDATE grants SET pick_options=? WHERE id=?').run(JSON.stringify(options), grantId)
      const q = cardLine(ctx, { userId: who.userId, itemId: item.id, grantId, body: 'Which box should start the session?', actions: [...Object.keys(options), HANDOVER_CHOICE.decline] })
      json(res, 200, shapeReply(db, who, { item: q?.item ?? item, comment: q?.comment ?? null }))
      return true
    }
    if (action === HANDOVER_CHOICE.decline) decision = 'decline'
    if (action === HANDOVER_CHOICE.new) startSession = 'coordinator'
  }
  const r = applyGrantAnswer(ctx, who, grantId, decision, { startSession })
  if (r.status !== 200) { json(res, r.status, r.body); return true }
  if (replyTo != null) recordFollowUpTap(ctx, who, item.id, action, replyTo)
  json(res, 200, grantTapReply(db, who, item, r))
  return true
}

function grantTapReply(db, who, item, { body, closed }) {
  const updated = getItem(db, who.userId, item.id) ?? item
  return shapeReply(db, who, {
    item: body.grant?.project === null ? { ...updated, title: 'a project', body: '' } : updated,
    comment: closed?.comment ?? null, ...body,
  })
}

export function handleConsentTap(ctx, res, who, item, action, replyTo = null) {
  const { db } = ctx
  if (item.consent === 'handover') {
    const recipient = db.prepare('SELECT id FROM grants WHERE grantee_item_id=?').get(item.id)
    if (recipient) return handleHandoverTap(ctx, res, who, item, action, replyTo, recipient.id)
  }
  if (replyTo != null) { json(res, 400, { error: 'unknown_action' }); return true }
  if (!item.actions.includes(action)) { json(res, 400, { error: 'unknown_action' }); return true }
  const decision = action === 'Decline' ? 'decline' : 'approve'
  let r
  if (item.consent === 'invite') {
    const row = db.prepare('SELECT id FROM fed_invite_asks WHERE user_id=? AND item_id=?').get(who.userId, item.id)
    if (!row) return conflict(res)
    r = applyInviteAnswer(ctx, who, row.id, decision)
  } else if (item.consent === 'contact') {
    const row = db.prepare('SELECT id FROM contacts WHERE user_id=? AND item_id=?').get(who.userId, item.id)
    if (!row) return conflict(res)
    r = applyContactAnswer(ctx, who, row.id, decision)
  } else {
    const row = db.prepare('SELECT id FROM grants WHERE owner_item_id=? OR grantee_item_id=?').get(item.id, item.id)
    const incoming = row ? null : db.prepare('SELECT id FROM fed_grants_in WHERE user_id=? AND item_id=?').get(who.userId, item.id)
    if (!row && !incoming) return conflict(res)
    r = row ? applyGrantAnswer(ctx, who, row.id, decision) : applyIncomingAnswer(ctx, who, incoming.id, decision)
  }
  if (r.status !== 200) { json(res, r.status, r.body); return true }
  json(res, 200, grantTapReply(db, who, item, r))
  return true
}

export const isSharingMirror = (item) => item?.consent === 'contact' || item?.consent === 'invite' || item?.consent === 'share' || item?.consent === 'handover'

export async function handleSharingRoute(ctx, req, res, url, who) {
  const { db } = ctx
  const path = url.pathname
  if (path === '/grants' || path.startsWith('/grants/')) return handleGrantRoute(ctx, req, res, url, who)

  const sm = path.match(/^\/missions\/([^/]+)\/shares(?:\/([^/]+))?$/)
  if (sm) {
    let idOrNum
    try { idOrNum = decodeURIComponent(sm[1]) } catch { return badRequest(res) }
    // The owner's mission, through the caller's own sieve: a mission an
    // ordinary agent cannot see cannot be shared by it, or probed for.
    const mission = visibleMission(db, who, idOrNum)
    if (!mission) return notFound(res)
    if (sm[2]) {
      if (who.kind !== 'client') return forbidden(res)
      let grantId
      try { grantId = decodeURIComponent(sm[2]) } catch { return badRequest(res) }
      const g = getGrantRaw(db, grantId)
      if (!g || g.owner_user_id !== who.userId || g.subject_kind !== 'mission' || g.subject_id !== mission.id) return notFound(res)
      if (req.method === 'PATCH') return handleGrantLevelChange(ctx, req, res, who, g)
      if (req.method === 'DELETE') return handleGrantRevoke(ctx, res, who, g)
      return false
    }
    if (req.method === 'GET') { json(res, 200, { grants: listGrants(db, who.userId, { direction: 'out', missionId: mission.id }) }); return true }
    if (req.method === 'POST') return handleShareCreate(ctx, req, res, who, { kind: 'mission', row: mission })
    return false
  }

  const pm = path.match(/^\/projects\/([^/]+)\/shares(?:\/([^/]+))?$/)
  if (pm) {
    let idOrNum
    try { idOrNum = decodeURIComponent(pm[1]) } catch { return badRequest(res) }
    // Same stance as a mission: the caller's own sieve, so a project an
    // ordinary agent cannot see cannot be handed over by it, or probed for.
    const project = getProject(db, who.userId, idOrNum, { excludePrivateOwned: filteredAgent(db, who) })
    if (!project) return notFound(res)
    if (pm[2]) {
      if (who.kind !== 'client') return forbidden(res)
      let grantId
      try { grantId = decodeURIComponent(pm[2]) } catch { return badRequest(res) }
      const g = getGrantRaw(db, grantId)
      if (!g || g.owner_user_id !== who.userId || g.subject_kind !== 'project' || g.subject_id !== project.id) return notFound(res)
      if (req.method === 'PATCH') return handleGrantLevelChange(ctx, req, res, who, g)
      if (req.method === 'DELETE') return handleGrantRevoke(ctx, res, who, g)
      return false
    }
    if (req.method === 'GET') {
      const grants = listGrants(db, who.userId, { direction: 'out', projectId: project.id })
      const preview = projectSharingEnabled() ? projectOfferPreview(db, project.id, who.userId, { includeKeptOut: who.kind === 'client' }) : null
      json(res, 200, { grants, ...(preview ? { preview } : {}) })
      return true
    }
    if (req.method === 'POST') return handleShareCreate(ctx, req, res, who, { kind: 'project', row: project })
    return false
  }

  if (path !== '/contacts' && !path.startsWith('/contacts/')) return false
  if (path === '/contacts') {
    if (req.method === 'GET') {
      const state = url.searchParams.get('state')
      if (state != null && !CONTACT_STATES.includes(state)) return badRequest(res)
      json(res, 200, { contacts: listContacts(db, who.userId, { state }) })
      return true
    }
    if (req.method === 'POST') return handleContactRequest(ctx, req, res, who)
    return false
  }
  if (path === '/contacts/invites' || path.startsWith('/contacts/invites/')) return handleInviteRoute(ctx, req, res, url, who)
  if (path === '/contacts/users') {
    if (req.method !== 'GET') return false
    json(res, 200, { users: listJournalUsers(db, who.userId) })
    return true
  }
  const m = path.match(/^\/contacts\/([^/]+)(?:\/(answer|block|unblock|activity))?$/)
  if (!m) return false
  let id
  try { id = decodeURIComponent(m[1]) } catch { return badRequest(res) }
  return handleContactSub(ctx, req, res, url, who, id, m[2] || null)
}
