import { onWorkChatEvent, resumeWork, sweepWork } from './people-chat-work.js'
import { sweepLinks } from './people-chat-links.js'
import { sweepDocReads } from './people-chat-docs.js'
import { resumeSessions, sweepSessions, withSessions } from './people-chat-session.js'
import { missionHasShareSql } from './project-shares.js'
import { projectSharingEnabled } from './project-shares.js'
import { agentHelloChats, resumeChatStarts, onChatOwnerSend, resumeOwnerSend, sweepChatCalls, restoreChatCapabilityWaits, handleChatAgentOp } from './people-chat-agents.js'
import { keepFiles } from './people-chat-files.js'
import { isPeopleChatSystem, isPeopleChatAgentSystem, isPeopleChatAnySystem, halfOfConvo, prepareSend, sendIntoPeopleChat, resumePeopleChatSend, agentConvoRefusal, peopleChatCovers, peopleChatSessionCovers, peopleChatWorkCovers, sweepPeopleChats } from './people-chats.js'
import { googleShareCovers } from './docs-google-schema.js'
import { validPeopleChatLocalId, peopleChatSendKey } from './people-chat-local-id.js'
import { recordUsageTokens } from './usage-tokens.js'
import { randomUUID } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { timed } from './stall-log.js'
import { authToken, touchDevice, authorizeAgentWrite } from './auth.js'
import { getBoxDefaults, boxDefaultsByDevice, effectiveBoxDefaults, normaliseAgent } from './box-defaults.js'
import { sanitizeIntegrationsReport, storeBoxIntegrations } from './box-integrations.js'
import { SETTINGS_FEATURE, getIntegrationSettings, settingsFrame } from './box-integration-settings.js'
import { coordinatorBoxSaidHello, deliverReleased } from './integration-owner.js'
import { applyBridgePrivate, isPrivateDevice, upsertDeviceStatus, mergeDeviceStatus, getDeviceStatus, deviceStatuses, setDeviceSyncScope, parseLocked, parseFeatures, setDeviceFeatures, setDeviceLocked, deviceLocked } from './db.js'
import { parseSyncScope } from './sync-scope.js'
import { noteClientZone, settingsFor, getAutoApproveCoordinatorSpawns } from './settings.js'
import { eventsAfter, agentEventsAfter, agentReplayCount, scopedEventsAfter, scopedReplayCount, append, appendAndBroadcast, findDuplicateAppend, markRead, upsertConversation, toEventShape, isClientOnlyEvent, agentTargetsFor, listAgentBoxes, CONVO_ID_MAX_CHARS } from './journal.js'
import { parseRepo, REPO_MAX } from './repo-identity.js'
import { participantIds, participantConvoIds, joinedAgentIds, answerInvite, leaveConvo, leaveAllParticipants, hasParticipants, getParticipant, isKnownParticipant, expireInvites, parkInvite, expireAwaiting } from './participants.js'
import { sanitizePeerText, sanitizeConsentText, PEER_NAME_CAP, CARD_TITLE_MAX_CHARS, INVITE_TOPIC_MAX_CHARS } from './peer-text.js'
import { deliverPendingInvites } from './invite-delivery.js'
import { countPendingAsks, createSpawnRequest, inheritedSpawnMission, discardSpawnRequest, expireSpawns, expireApproved, sanitizeSpawnActivity, sanitizeSpawnLimits, sanitizeSpawnDisk, sanitizeBoxVitals, sanitizeBoxStatus, sanitizeBoxDefaults, emitSpawnOutcome, refreshSpawnRoomTitle, getSpawn } from './spawns.js'
import { fileSpawnConsentItem, fileChatConsentItem, closeChatConsentItem, reconcileConsentItems } from './consent-items.js'
import { standingChatApproval, STANDING_CHAT_REASON, STANDING_CHAT_REF } from './standing-chat-targets.js'
import { holdConsentCard, releaseConsentHolds } from './consent-hold.js'
import { nudgeCoordinator, chatAskId, getConsentEnabled, isUserOnlySpawn, isUserOnlyChat, autoApprovalsSince, AUTO_APPROVE_REASON, AUTO_APPROVE_OWN_SESSION_REASON, OWN_SESSION_CHATS_REF, CONSENT_OWN_SESSION_CHAT_CAP_DEFAULT, CONSENT_DAILY_WINDOW_MS, coordinatorApprovalsSince, AUTO_APPROVE_WINDOW_MS, AUTO_APPROVE_HOURLY_CAP } from './consent.js'
import { isProtectedDevice, consentSubject } from './consent-subject.js'
import { statementSignsParams } from './start-params.js'
import { hasActiveKey, requireApproval, approvalKeyIdOfDevice, refuse, ApprovalRefused } from './approval-keys.js'
import { securityLogFor, boxTarget, convoTarget } from './security-log.js'
import { agentJournalFrame } from './hub.js'
import { announceApprovalKinds, forgetApprovalKinds, parseApprovalKinds } from './approval-present.js'
import { readerOf, shapeEvent, liveShaper } from './integration-text.js'
import { isIntegrationSystem } from './integrations.js'
import { answerSpawnAsk, answerChatAsk } from './consent-answer.js'
import { resolveAskCause } from './ask-cause.js'
import { expireContactAsks } from './contacts.js'
import { expireInviteAsks, onInviteAskExpired } from './federation-invite-asks.js'
import { expireGrantAsks } from './grants.js'
import { onContactAskExpired, onGrantAskExpired, notifyGrantees, reconcileBoxLoginNotices, snapshotMissionShares, publishMissionShareDiff } from './sharing-events.js'
import { sweepExpiredHandovers } from './item-handover-http.js'
import { sweepMemoryProposals } from './memory-proposals-http.js'
import { parkPersonRoom, linkOfRoom, isGuestRoom, onGuestAgentAnswer, onGuestInviteExpired, expireSessionShareAsks, LIVE_ROOM_STATES } from './person-rooms.js'
import { parkTalk } from './talk-requests.js'
import { fedRoomsOf, fedLinked, isFedGuestRoom } from './federation-rooms.js'
import { ownerTalkAsk, sweepTalkAsks } from './talk-requests-events.js'
import { onPersonRoomOutcome, onGuestAck, onGuestAnswered, onGuestExpired, endAndNotify, copyRoomMessage, onShareAnswered } from './person-rooms-events.js'
import { predictSpawnRun } from './spawn-model.js'
import { causesFromFrame } from './ask-causes.js'
import { recordCarryOn, recordRoomPublish, integrationInLineage } from './cause-hops.js'
import { wakeIfOffline as wakeIfOfflineShared, wakeConvoAgent as wakeConvoAgentShared, isWakeableAgent } from './wake.js'
import { listPins, isSuccessorOfAPin, pinAfterAppend, pinHintBeforeAppend, sendPinsFrame } from './pins.js'
import { archiveChanges, sendArchiveFrame } from './archive.js'
import { unreadMarkChanges, sendUnreadMarkFrame } from './unread-marks.js'
import { PEOPLE_CHAT_UNREAD_FEATURE, peopleChatUnread } from './people-chat-unread.js'
import { labelChanges } from './labels.js'
import { coordinatorFor, getCoordinatorConvoId } from './coordinator.js'
import { chatAsk, ownSessionChat } from './consent-own-ask.js'
import { forwardPeopleMessage, isPeopleConvo } from './people-replies.js'
import { forwardInboundMessage, isInboundConvo } from './inbound-replies.js'
import { emitMarker } from './items-http.js'
import { takeTurnRequest } from './items.js'
import { withdrawForQueuedCancel } from './withdrawn-comments.js'
import { getMission } from './missions.js'
import { sanitizeConvoStatus, upsertConvoStatus } from './convo-status.js'
import { recordBoxUsage, recordSessionUsage } from './usage-history.js'
import { validateSessionControl, authorizeSessionControl, sessionControlResultFrame, carryOnUserOnlyRefused, WHY_CARRY_ON_USER_ONLY } from './session-control.js'
import { validRanges, addSeenRanges, markDeviceUsesRanges, legacyReadAsSeen, markItemSeen } from './seen.js'
import { rpcPendingFor } from './rpc-pending.js'
import { panicLock, isPanicLocked, panicHelloField, panicAnnounced, panicOnFrame, PANIC_OFF_FRAME, announcePanicClears, clientAuthDead, refuseLockedClient, isFrozenDevice, signOutLockedClient, lockedError, closeLockedSocket, closeFrozenSocket, markPanicTold, ACCOUNT_LOCKED } from './panic.js'

const journalFrame = (e) => ({ kind: 'journal', ...toEventShape(e) })

// A box's locked report changed (hello, status, box_status): the user's
// client sockets hear it as `device_meta`, the frame that carries a
// device's full current meta (as a rename or a tag change sends it), so an
// app need not poll GET /devices. Store first; → whether it changed.
function applyDeviceLocked(db, hub, userId, deviceId, locked) {
  if (!setDeviceLocked(db, deviceId, locked)) return false
  const d = db.prepare('SELECT name, tag_char, avatar FROM devices WHERE id=?').get(deviceId)
  if (d) hub.sendToClients(userId, { kind: 'device_meta', device_id: deviceId, name: sanitizePeerText(d.name, PEER_NAME_CAP), tag_char: d.tag_char, avatar: d.avatar, locked: deviceLocked(db, deviceId) })
  return true
}

// file/image sends carry a blob_ref pointing at a prior POST /media upload;
// the payload mirrors the agent-publish shape ({blob_ref, name, content_type,
// size}) so renderers treat both directions identically.
const CLIENT_SEND_TYPES = new Set(['text', 'file', 'image'])

// Exactly what an agent may hand-author via `publish`. `session_status` is
// server-generated (only reachable via convo_upsert); `read_marker` and
// `convo_meta` are server-generated too (read_marker via the read_marker op,
// convo_meta via convo_upsert's title-change detection) — none of the three
// may be forged through a bare publish. Unknown/future types arrive via a
// server upgrade to this whitelist, never through a bare agent frame.
// Attachment rows must name their blob in the indexed events.blob_ref COLUMN,
// not only inside the payload: the quota-pressure reaper (retention.js
// runReapMedia) joins on the column. Client `send` validates a top-level
// blob_ref (see the media-send check below); agent publishes — the bridge's
// send_attachment — only ever carried it inside the payload, so every
// agent-posted picture was invisible to the reaper and counted towards the
// "un-reapable" floor that made it refuse to run (882 MB of one user's
// 2 GiB quota). A top-level blob_ref still wins; only image/file rows
// fall back to the payload, so a text event that mentions a blob never
// acquires a column ref (non-attachment refs are left out of reaping on
// purpose). db.js openDb repairs the rows written before this fallback.
const COLUMN_BLOB_REF_TYPES = new Set(['image', 'file'])
function publishBlobRef(type, msg) {
  if (msg.blob_ref != null) return msg.blob_ref
  const inPayload = msg.payload?.blob_ref
  return COLUMN_BLOB_REF_TYPES.has(type) && typeof inPayload === 'string' && inPayload ? inPayload : null
}

const AGENT_PUBLISH_TYPES = new Set([
  'text', 'prompt', 'prompt_reply', 'tool_output', 'diff',
  'permission_request', 'file', 'image', 'edit', 'summary',
])
// The subset of agent publishes that are a MESSAGE to the conversation's
// other agents (an agent_chat_send into a room lands as one of these) and
// so should start a joined peer whose box is asleep. Status, streams,
// summaries and prompts are the publishing agent's own bookkeeping.
const ROOM_WAKE_PUBLISH_TYPES = new Set(['text', 'file', 'image'])
// A plain `file` or `image` frame from an agent into a room would skip the
// user's approval card (nothing checks that an `image` blob is an image). A
// file reaches a room only through a transfer (POST /transfers): the journal
// writes the room's `file` event itself on release (transfer-consent.js),
// never through publish or finalize.
const ROOM_FILE_TYPES = new Set(['file', 'image'])
const ROOM_FILE_REFUSAL = 'a file or image reaches a room only through an approved file transfer (POST /transfers), not a plain file or image frame'
const PERSON_FILE_REFUSAL = 'files and images do not cross to another person'

// activity op (typing/tool-use indicators, spec §6 ephemeral): the only
// states a bridge may broadcast. Anything else is bad_request.
const ACTIVITY_STATES = new Set(['thinking', 'tool', 'idle'])
// The furthest ahead a background-work lease may reach (convo_upsert
// `background_until`): a bridge renews its ten-minute lease every five.
const BACKGROUND_LEASE_MAX_MS = 60 * 60 * 1000
const ACTIVITY_DETAIL_MAX_CHARS = 200

// status op (session header data — model, context gauge, rate limits):
// ephemeral like activity, but the last one per convo is cached and replayed
// on viewing so client headers populate on open. The payload is passed
// through opaquely (the bridge owns the shape; see the bridge's
// lib/session-status.js) but size-capped — it's held in server memory, so an
// unbounded status would be an unbounded hold.
const STATUS_MAX_BYTES = 4096
// session_control ops in flight per connection (each holds a wake waiter
// and a broker entry) before `conflict`.
const SESSION_CONTROL_MAX_INFLIGHT = 8
const STATUS_CACHE_MAX = 2048

// Agent RPC (spec 2026-07-15-agent-rpc-design.md): opaque client->agent
// request/response relay, never journaled. Whole-frame byte cap — larger
// payloads belong in POST /media with a blob_ref inside params.
const RPC_MAX_BYTES = 16384
const RPC_ID_MAX_CHARS = 128
const RPC_NAME_MAX_CHARS = 64 // method and error.code
// Deepest nesting an RPC frame may have, counting the frame itself as 1 (the
// same limit federation envelopes use, src/federation-json.js). Without it a
// deeply nested params/result would be forwarded on Node 26, whose
// JSON.stringify handles 7000 levels, while Node 22's overflowed its call
// stack; the limit gives one answer on every Node version.
const RPC_MAX_DEPTH = 64

// Whether `value` nests objects/arrays deeper than `max` levels. Iterative,
// so a hostile frame cannot overflow this check's own stack.
function nestsDeeperThan(value, max) {
  const stack = [[value, 1]]
  while (stack.length) {
    const [v, depth] = stack.pop()
    if (v === null || typeof v !== 'object') continue
    if (depth > max) return true
    for (const child of Object.values(v)) stack.push([child, depth + 1])
  }
  return false
}
// `viewing {convo_ids}`: at most VIEWING_SET_MAX distinct conversations per
// connection (the Coordinator shows two; headroom, not a use case). Returns
// the de-duplicated Set, or null when the value is not an array of non-empty
// strings each ≤ CONVO_ID_MAX_CHARS, or has more than the cap after de-dup.
const VIEWING_SET_MAX = 4
function parseViewingConvoIds(value) {
  if (!Array.isArray(value)) return null
  const out = new Set()
  for (const id of value) {
    if (typeof id !== 'string' || !id || id.length > CONVO_ID_MAX_CHARS) return null
    out.add(id)
    if (out.size > VIEWING_SET_MAX) return null
  }
  return out
}

// CONVO_ID_MAX_CHARS (128, imported above) caps a parent_convo_id sent by a
// bridge — see its doc comment in journal.js for why it lives there.
// Cap for a session_outcome sent by a bridge. Shape-only, like the
// parent_convo_id check: the outcome vocabulary belongs to the writing bridge
// (today 'completed' | 'interrupted' | 'failed'), and the journal deliberately
// does not enumerate it — see the session_outcome column comment in db.js.
const SESSION_OUTCOME_MAX_CHARS = 32
// Cap for an agent_kind sent by a bridge. Shape-only, same discipline as
// session_outcome: the backend vocabulary belongs to the writing bridge (today
// 'claude' | 'codex') and the journal does not enumerate it — see the
// agent_kind column comment in db.js.
const AGENT_KIND_MAX_CHARS = 16

// Invite lifecycle (spec: agent chat phase 2). Topic is a title fragment;
// justification/reason are one-paragraph human text — capped so a row/frame
// stays small, same defensive stance as ACTIVITY_DETAIL_MAX_CHARS.
const INVITE_TEXT_MAX_CHARS = 1000
// Spawn asks (spec: 2026-08-09 agent-spawned sessions). task is BOTH the
// child's seed prompt and the card text the user approves — one blob, so
// the text the user reads is the text that takes effect.
const SPAWN_TASK_MAX_CHARS = 2000
const SPAWN_WORKDIR_MAX_CHARS = 1024
// The optional model a spawn may request — an alias ('opus') or a full model
// id ('claude-opus-4-20250514'). The vocabulary belongs to the target bridge,
// so this is a length bound only, not an allowlist: a bridge that learns a new
// alias must work against an older journal. 64 is the same cap RPC method and
// error-code names get — identifier-shaped peer text, not body copy.
const SPAWN_MODEL_MAX_CHARS = 64
// The optional reasoning effort ('high'): the target bridge's --effort
// vocabulary, bounded like model rather than allowlisted.
const SPAWN_EFFORT_MAX_CHARS = 16
// Consent-gate constants (spec: agent chat consent). AWAITING_USER_TTL_MS is
// the 24h clock the sweep uses (see the sweep timer's expireAwaiting loop)
// to expire a parked ask nobody ever answered. MAX_AWAITING_PER_REQUESTER
// caps how many asks a single device can have parked at once, across every
// room, so one chatty agent can't flood the user's attention queue.
// (PEER_NAME_CAP, which bounds the sanitised from_name embedded in a consent
// card, now lives in peer-text.js — http.js applies the same cap.)
const AWAITING_USER_TTL_MS = 24 * 3600_000
const MAX_AWAITING_PER_REQUESTER = 3
// Stranded-'approved' recovery TTL floor (see spawns.js expireApproved's
// doc comment) — comfortably beyond the 30s default start timeout so this
// sweep never races a live approveSpawn still legitimately in flight, but
// short enough that a restart-before-settle gap doesn't leave the parent
// hanging for anywhere near as long as the 24h awaiting-user TTL above.
// A FLOOR, not the value: spawnStartTimeoutMs is configurable, and a start
// timeout raised past this constant would let the sweep fail a row whose
// orchestration is still legitimately awaiting the target's reply — the
// effective TTL is derived in attachWs (2x the start timeout, at minimum
// this) so the two configs can never cross.
const APPROVED_ORPHAN_TTL_FLOOR_MS = 5 * 60_000
// Cap for a convo_upsert's rolling summary (spec: agent chat phase 2) — same
// defensive stance as the invite text caps above.
const SUMMARY_MAX_CHARS = 1000
const SESSION_ACK_STATES = new Set(['idle', 'busy'])

// The five room-lifecycle ops. Their error frames carry the inbound
// room_id (see fail below) — a bridge can have several rooms' ops in
// flight at once, and `ref` alone can't say which room an error is about.
const ROOM_OPS = new Set(['agent_invite', 'agent_join', 'agent_invite_ack', 'agent_invite_answer', 'agent_leave'])

// The room_id echo, as a spreadable fragment ({} when there's nothing safe
// to echo). Module-level rather than a closure inside handleOp's `fail`
// because the OUTERMOST backstop — the internal-error frame sent when
// something unexpected escapes handleOp entirely — needs the identical
// predicate, and that frame is emitted from the socket's message handler,
// where `fail` doesn't exist. An 'internal' error is exactly the case a
// bridge can least afford to leave uncorrelated. Only echoes an id that
// would pass loadRoom's own shape check; an invalid/oversized room_id is
// raw inbound input and must never be reflected back. `msg` may be
// absent/unparsed at the backstop, hence the null guard.
// Same idea for request-keyed ops (spawn_request, spawn_targets…): `ref`
// only names the op, so a bridge with two asks of one op in flight cannot
// tell which one failed. Echoed only when it is a well-formed id.
function requestIdEcho(msg) {
  const rid = msg?.request_id
  return typeof rid === 'string' && rid && rid.length <= RPC_ID_MAX_CHARS ? { request_id: rid } : {}
}

function peopleChatSendLocalIdEcho(db, conn, msg) {
  if (conn.kind !== 'client' || msg?.op !== 'send' || !validPeopleChatLocalId(msg.local_id) ||
      typeof msg.convo_id !== 'string') return {}
  const convo = db.prepare('SELECT system FROM conversations WHERE id=? AND owner_user_id=?').get(msg.convo_id, conn.userId)
  return isPeopleChatSystem(convo?.system) ? { local_id: msg.local_id } : {}
}

function roomIdEcho(msg) {
  const roomId = msg && ROOM_OPS.has(msg.op)
    && typeof msg.room_id === 'string' && msg.room_id && msg.room_id.length <= CONVO_ID_MAX_CHARS
    ? msg.room_id : null
  return roomId ? { room_id: roomId } : {}
}

// Last status per (user, convo). In-memory only and bounded (oldest-written
// evicted first): a lost entry just means the header stays blank until the
// next turn end repaints it. Exported for direct unit testing.
export function makeStatusCache(max = STATUS_CACHE_MAX) {
  const map = new Map()
  return {
    set(userId, convoId, status) {
      const key = `${userId}:${convoId}`
      if (map.has(key)) map.delete(key)
      map.set(key, status)
      if (map.size > max) map.delete(map.keys().next().value)
    },
    get(userId, convoId) {
      return map.get(`${userId}:${convoId}`)
    },
    delete(userId, convoId) {
      map.delete(`${userId}:${convoId}`)
    },
  }
}

const MAX_WS_PAYLOAD_BYTES = 1048576 // 1 MiB

// Compress larger messages only for peers offering permessage-deflate. Avoid
// cross-message history and bound zlib work; ws keeps the (reset) streams
// until the socket closes, so each compressed connection holds a few tens to
// a couple of hundred KiB of zlib state. A 2 KiB window (serverMaxWindowBits
// 11) roughly halves that and still compresses JSON well. Client window bits
// stay negotiable so bare offers and peers requesting smaller windows can
// still connect.
const WS_DEFLATE_OPTIONS = {
  threshold: 1024,
  zlibDeflateOptions: { level: 6, memLevel: 7 },
  serverNoContextTakeover: true,
  serverMaxWindowBits: 11,
  clientNoContextTakeover: true,
  concurrencyLimit: 10,
}

// An offer with `server_max_window_bits=N` for N below ours cannot be
// accepted. Browsers and ws do not send the parameter; this only guards
// unusual clients.
function dropUnsatisfiableDeflateOffer(req) {
  const header = req.headers['sec-websocket-extensions']
  if (!header || !header.includes('server_max_window_bits')) return
  const offers = header.split(',').map((offer) => offer.trim()).filter((offer) => {
    const m = /server_max_window_bits\s*=\s*"?(\d+)"?/.exec(offer)
    return !(m && Number(m[1]) < WS_DEFLATE_OPTIONS.serverMaxWindowBits)
  })
  if (offers.length === 0) delete req.headers['sec-websocket-extensions']
  else req.headers['sec-websocket-extensions'] = offers.join(',')
}

// Between replay batches, a slow/paused reader must not let the server
// buffer an unbounded amount of backlog in the socket's outgoing queue.
const REPLAY_BACKPRESSURE_BYTES = 4 * 1024 * 1024 // 4 MB

// Efficiency valve (spec §6): a resume gap this large (device offline for
// months, or a fresh install with cursor 0 against a huge journal) isn't
// worth replaying frame-by-frame. Journal rows are never deleted, so this
// is never a data-loss boundary — just a "go get a snapshot instead" nudge.
const DEFAULT_MAX_REPLAY = 50000

const noopPushPipeline = { onAppend(userId, event, originDeviceId, pushHint) {} }

// Polls ws.bufferedAmount until it drains below thresholdBytes, or the
// socket stops being open (no point waiting on a dead connection — the
// replay loop's next send would be a no-op anyway). Exported standalone so
// the polling logic itself is unit-testable without a real socket.
export async function waitForDrain(ws, thresholdBytes, pollMs = 20) {
  while (ws.readyState === 1 && ws.bufferedAmount > thresholdBytes) {
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

// Heartbeat skip rule, exported standalone so the two conditions are unit-
// testable without a real socket (same reason as waitForDrain above).
//
// Inbound traffic within the interval proves the peer is alive, so an
// actively-chatting client shouldn't also pay for a ping — every heartbeat
// is a full radio wake on a phone.
//
// It proves nothing about the peer *reading*, though, which is why the skip
// also requires an empty outgoing queue. A client that keeps sending small
// frames (an `activity` op costs it nothing) while never draining what we
// send would otherwise renew its own liveness forever, and the replay loop's
// ~2×pingMs stall bound — see the VERIFIED note at its waitForDrain call —
// would never fire, leaving the loop parked with a full backpressure buffer.
// A pong is the only evidence the outbound direction is moving, so a
// backlogged socket is always pinged.
export function shouldSkipPing(ws, now, pingMs) {
  return ws.bufferedAmount === 0 && now - (ws._lastInbound || 0) < pingMs
}

export function attachWs({
  server, db, hub, pingMs = 55000, pushPipeline = noopPushPipeline,
  replayBackpressureBytes = REPLAY_BACKPRESSURE_BYTES, maxReplay = DEFAULT_MAX_REPLAY,
  revocationSweepMs = 60000, toolStreams, rpcMaxBytes = RPC_MAX_BYTES, inviteTtlMs = 1800000,
  broker, spawnFoldersTimeoutMs = 4000, spawnStartTimeoutMs = 30000, spawnWakeWaitMs = 0, sessionControlTimeoutMs = 30000, waker = null,
  journalHost = null, clientIdleMs, clientIdleClock = Date.now, securityLog = securityLogFor(db),
  ownSessionChats = false, ownSessionChatDailyCap = null, docShare = false, docEdit = false, docsGoogle = false,
  perMessageDeflate = false, consentCardHoldMs = 0, standingChatTargets = null, standingChatDailyCap = null,
  peopleChatUnreadChanged = () => {},
}) {
  // Derived, never raw: the orphan sweep must always outlast a live `start`
  // RPC still in flight (see APPROVED_ORPHAN_TTL_FLOOR_MS's comment) — and,
  // since wake-before-spawn, the wake wait that may precede it.
  const approvedOrphanTtlMs = Math.max(APPROVED_ORPHAN_TTL_FLOOR_MS, (spawnStartTimeoutMs + spawnWakeWaitMs) * 2)
  // ws rejects the whole handshake (400) when a deflate offer asks for a
  // server window smaller than ours. Drop such an offer so that client
  // connects uncompressed instead. Registered before ws's own listener.
  if (perMessageDeflate) server.on('upgrade', dropUnsatisfiableDeflateOffer)
  const wss = new WebSocketServer({
    server, path: '/ws', maxPayload: MAX_WS_PAYLOAD_BYTES,
    perMessageDeflate: perMessageDeflate ? { ...WS_DEFLATE_OPTIONS, zlibDeflateOptions: { ...WS_DEFLATE_OPTIONS.zlibDeflateOptions } } : false,
  })
  const statusCache = makeStatusCache()
  // Last non-idle activity per convo, replayed on `viewing` (see that case).
  const activityCache = makeStatusCache()
  // Prepared once, reused for the per-frame revocation recheck below — one
  // cheap SELECT per inbound frame, not a fresh db.prepare() call each time.
  const deviceRowStmt = db.prepare('SELECT id, kind, created_at, last_seen_at FROM devices WHERE id=?')
  // Alive = the row exists and, for a client, it has not idled out. A live
  // check is also a use of the device, so an open socket keeps it signed in.
  // A client socket of a locked account met after its hello (mid-replay,
  // or as it registers): a frozen device's is closed as the lock closes
  // them, the device left as it is; any other is signed out and closed as
  // a revoked one.
  const closeLockedClient = (ws, who, lock) => {
    const frozen = refuseLockedClient({ db, hub, securityLog }, who.userId, who.deviceId, lock)
    if (ws.readyState !== 1) return
    if (frozen) closeFrozenSocket(ws, lock)
    else closeLockedSocket(ws, lock)
  }
  // A device adopted as an integration (src/integration-manage.js) while a
  // socket of its was open is no longer alive here: integrations are
  // HTTP-only, so that socket closes like a revoked one's.
  const deviceAlive = (id) => {
    const row = deviceRowStmt.get(id)
    return !!row && row.kind !== 'integration' && touchDevice(db, row, { now: clientIdleClock(), clientIdleMs })
  }
  const interval = setInterval(() => timed('ws ping sweep', () => {
    const now = Date.now()
    for (const ws of wss.clients) {
      if (shouldSkipPing(ws, now, pingMs)) { ws._alive = true; continue }
      if (ws._alive === false) { ws.terminate(); continue }
      ws._alive = false
      ws.ping()
    }
  }), pingMs)
  // Revocation sweep — the backstop for SILENT listeners. The per-frame
  // recheck (below) only fires on a connection's own next inbound frame, so
  // a revoked device that just listens would otherwise keep receiving live
  // journal broadcasts forever. Every registered connection's device id is
  // compared against the devices table in one query; gone → same error
  // frame + 4001 close as the per-frame path. Enforcement is therefore
  // next-frame or ≤ one sweep interval (60s default), whichever comes
  // first. unref'd — never keeps the process alive on its own.
  const chatCallCtx = { db, hub, broker, spawnStartTimeoutMs, waker, pushPipeline }
  restoreChatCapabilityWaits(chatCallCtx)
  const sweep = setInterval(() => timed('connection sweep', () => {
    // Panic locks cleared on the host (matron-admin panic clear, a separate
    // process): the clear frame to each of the account's bridge sockets that
    // was told it was locked, once, within one sweep interval
    // (src/panic.js). First and on its own, so nothing else in this sweep
    // can skip it.
    try {
      announcePanicClears(db, hub)
    } catch (err) {
      console.error('panic: clear announcement failed', err)
    }
    // Whole-body guard: this callback now does DB work (expireInvites below
    // plus a per-expired-row lookup) ahead of the connection-count
    // early-return, so any SQLite error here (a shutdown race, SQLITE_BUSY)
    // must not become an uncaught exception on the process's timer thread —
    // that would kill the whole server. A reproduced suite flake ("database
    // connection is not open" surfacing well after a test's server had
    // closed) traced to exactly this gap. Fail loud, not fatal.
    try {
      // Tool-stream idle sweep piggybacks on this timer: a bridge that died
      // mid-command never finalizes, so its buffer must expire and any viewer
      // must learn the stream is dead. Runs before the early-return below —
      // buffers expire even when no connection is registered.
      for (const ev of toolStreams.sweepIdle()) notifyStale(db, hub, ev)
      // Invite expiry (spec: 30 min default, generous because busy is
      // reported honestly via the ack). Piggybacks on this sweep timer, same
      // as the tool-stream idle sweep above. The initiator (room owner for
      // invites, the joiner for join requests) hears an expiry exactly like
      // a refusal, with reason 'expired'; if it is offline right now it
      // simply misses the frame — its next roster/answer attempt tells the
      // same story (conflict / state=expired). Statement prepared once per
      // tick, not once per expired row — expiry is rare but a busy sweep
      // tick could still carry several rows.
      const expired = expireInvites(db, inviteTtlMs)
      const ownerLookup = db.prepare('SELECT owner_user_id FROM conversations WHERE id=?')
      for (const row of expired) {
        const convo = ownerLookup.get(row.convo_id)
        if (!convo) continue
        // A twin's invite (a room with another person): the owner agent is
        // the other user's, and hears it on its own room.
        if (isGuestRoom(db, row.convo_id)) {
          try { onGuestExpired({ db, hub }, onGuestInviteExpired(db, { guestRoomId: row.convo_id })) } catch (err) { console.error('person room: invite expiry failed', err) }
          continue
        }
        if (isFedGuestRoom(db, row.convo_id)) {
          try { fedRoomsOf(db)?.onGuestInviteExpired(row.convo_id) } catch (err) { console.error('federation room: invite expiry failed', err) }
          continue
        }
        hub.sendToDevice(convo.owner_user_id, row.initiator_device_id, {
          kind: 'invite', event: 'answer', room_id: row.convo_id,
          peer_device_id: row.agent_device_id, accept: false, reason: 'expired',
        })
      }
      // Catch-all delivery attempt (spec: single pump, three callers) — an
      // admin-approved or HTTP-approved row whose target was already
      // connected by the time it got approved has no hello to catch it;
      // this sweep tick is what finally gets it there.
      deliverPendingInvites(db, hub)
      // awaiting_user TTL (24h, AWAITING_USER_TTL_MS): a parked ask the user
      // never answered at all. Told to the requester as reason: 'refused',
      // NEVER 'expired' — a user-side timeout that never even reached a
      // decision must be indistinguishable from a deliberate no, or a peer
      // could infer "the user hasn't looked yet" and keep re-asking.
      for (const row of expireAwaiting(db, AWAITING_USER_TTL_MS)) {
        // The tracker mirror closes as cancelled (spec: 2026-09-22
        // consent-items); best-effort, before the frame like every close.
        closeChatConsentItem({ db, hub }, row.convo_id, row.agent_device_id, { outcome: 'expired' })
        const convo = ownerLookup.get(row.convo_id)
        if (!convo) continue
        hub.sendToDevice(convo.owner_user_id, row.initiator_device_id, {
          kind: 'invite', event: 'answer', room_id: row.convo_id,
          peer_device_id: row.agent_device_id, accept: false, reason: 'refused',
        })
      }
      // Spawn-ask TTL — same 24h clock as chat's parked asks and the same
      // sweep tick. Unlike chat's masking ('refused', never 'expired'),
      // spawn asks report expiry honestly: spawn denials are already told
      // plainly as 'declined' (there is no peer to hide behind), so
      // distinguishing "the user never answered" from "the user said no"
      // reveals nothing the parent doesn't already learn from a denial.
      // The cap (countPendingAsks) is what stops a re-ask loop, not
      // ambiguity. Rows carry their own user/device ids — no lookups.
      for (const row of expireSpawns(db, AWAITING_USER_TTL_MS)) {
        emitSpawnOutcome(db, hub, { userId: row.user_id, fromDeviceId: row.from_device_id, fromConvoId: row.from_convo_id, requestId: row.id, outcome: 'expired' })
      }
      // Contact and share asks an agent parked for its own user (spec
      // 2026-10-02 matron-to-matron sharing): the same 24 h. Nothing was
      // sent to the other person, so there is nobody else to tell; the
      // mirror closes as cancelled. Best-effort like every sweep tail.
      try {
        for (const row of expireContactAsks(db)) onContactAskExpired({ db, hub }, row)
        for (const row of expireGrantAsks(db)) onGrantAskExpired({ db, hub }, row)
        for (const row of expireInviteAsks(db)) onInviteAskExpired({ db, hub }, row)
        // Room asks, session or talk (the owner's 24 h, a talk guest's week).
        sweepTalkAsks({ db, hub, broker, spawnStartTimeoutMs, spawnWakeWaitMs, waker })
        fedRoomsOf(db)?.sweep({ db, hub, pushPipeline, broker, spawnStartTimeoutMs, spawnWakeWaitMs, waker })
        for (const row of expireSessionShareAsks(db)) onShareAnswered({ db, hub }, null, { outcome: 'expired', share: { ...row, state: 'expired' }, before: row })
        // People chat invites nobody opened in 30 days (src/people-chats.js).
        sweepPeopleChats({ db, hub, pushPipeline })
        sweepChatCalls(chatCallCtx)
        sweepLinks(chatCallCtx)
        sweepWork(chatCallCtx)
        sweepSessions(chatCallCtx)
        sweepDocReads(chatCallCtx)
      } catch (err) {
        console.error('sharing: ask expiry sweep failed', err)
      }
      // Item handover offers (src/item-handover.js): the same 24 h, whether
      // the offer waited on the user's tap or on the target session.
      try {
        sweepExpiredHandovers({ db, hub, waker })
      } catch (err) {
        console.error('handover: expiry sweep failed', err)
      }
      // Memory proposals nobody answered in 7 days (src/memory-proposals.js).
      try {
        sweepMemoryProposals({ db, hub, pushPipeline })
      } catch (err) {
        console.error('memory proposals: expiry sweep failed', err)
      }
      // Stranded-'approved' recovery (see spawns.js expireApproved's doc
      // comment): a row a claimApprove won but whose orchestration never
      // settled — a restart in the gap before approveSpawn resolves it, or a
      // throw inside approveSpawn that its own catch only logs. Reported to
      // the parent as a plain failure, distinct code so it's diagnosable —
      // this is the one outcome a healthy orchestration never produces
      // itself.
      for (const row of expireApproved(db, approvedOrphanTtlMs)) {
        // A room_id on the row means the orchestration got as far as
        // creating the room before it was orphaned (approveSpawn persists
        // the linkage before issuing `start`) — give that room the same
        // epitaph a live failure writes, so the user isn't left with an
        // unexplained dead room. Best-effort, exactly like fail()'s: the
        // outcome frame below is the one thing this tail cannot skip.
        if (row.room_id) {
          try {
            appendAndBroadcast(db, hub, {
              userId: row.user_id, convoId: row.room_id, sender: 'journal', type: 'text',
              payload: { body: '❌ spawn failed — orphaned. This room\'s child session never started.' },
            })
          } catch (err) {
            console.error('orphan sweep: epitaph write failed', err)
          }
        }
        emitSpawnOutcome(db, hub, { userId: row.user_id, fromDeviceId: row.from_device_id, fromConvoId: row.from_convo_id, requestId: row.id, outcome: 'failed', errorCode: 'orphaned' })
      }
      // After every expiry above has settled its own mirror: any spawn or
      // chat consent item still open on an ask that is not waiting is
      // closed (consent-items.js reconcileConsentItems).
      reconcileConsentItems({ db, hub })
      // Cards held for the Coordinator (src/consent-hold.js): file the ones
      // it left past their time, drop the ones it answered.
      releaseConsentHolds({ db, hub, waker })
      const conns = hub.allConns()
      if (conns.length === 0) return
      const ids = [...new Set(conns.map((c) => c.deviceId))]
      const rows = db.prepare(`SELECT id, kind, created_at, last_seen_at FROM devices WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids)
      const now = clientIdleClock()
      // Gone, idled out or adopted as an integration (deviceAlive): all
      // close the socket as revoked. A live one is in use, so its clock is
      // kept fresh (at most hourly, see touchDevice).
      const alive = new Set(rows.filter((r) => r.kind !== 'integration' && touchDevice(db, r, { now, clientIdleMs })).map((r) => r.id))
      for (const c of conns) {
        if (alive.has(c.deviceId) && !c.authDead?.()) continue
        if (c.ws.readyState !== 1) continue // already closing; its 'close' handler unregisters it
        c.ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'revoked' }))
        c.ws.close(4001)
      }
    } catch (err) {
      console.error('sweep failed', err)
    }
  }), revocationSweepMs)
  sweep.unref()
  wss.on('close', () => { clearInterval(interval); clearInterval(sweep) })

  wss.on('connection', (ws) => {
    ws._alive = true
    ws.on('pong', () => { ws._alive = true })
    // Without a listener, a protocol-level error (e.g. a frame over
    // maxPayload, a bad opcode, invalid UTF-8) makes 'ws' emit 'error' on
    // this socket; an unhandled 'error' event is a Node EventEmitter throw,
    // which would otherwise crash the process. Fails-closed: terminate just
    // this connection instead (the WS library has typically already started
    // tearing the socket down by the time this fires).
    ws.on('error', () => { ws.terminate() })
    let conn = null
    // Every device a hello on this socket announced approval kinds for:
    // more than one only if two hellos raced before the first finished.
    // All are forgotten when the socket closes.
    const announcedKindsFor = new Set()

    // Named in the stall log by its op, never its content. The op is what the
    // peer sent, so anything that doesn't look like one is not logged.
    let lastOp = null
    const opLabel = () => `ws ${typeof lastOp === 'string' && /^[a-z_]{1,40}$/.test(lastOp) ? lastOp : 'frame'}`
    ws.on('message', (data) => { lastOp = null; void timed(opLabel, () => onMessage(data)) })
    const onMessage = async (data) => {
      // Closing (a restart close frame is out, waiting for the client's): no
      // new work, the database is about to close.
      if (ws.readyState !== 1) return
      ws._lastInbound = Date.now()
      let msg = null
      try { msg = JSON.parse(data) } catch { /* handled below */ }
      lastOp = msg?.op
      if (!msg || typeof msg !== 'object') {
        // Malformed or non-object frame (e.g. literal `null`, a bare number, or invalid
        // JSON). Pre-auth this is fatal — close the unauthenticated socket rather than
        // leaving it open forever. Post-auth we just ignore it and keep the connection.
        if (!conn) ws.close()
        return
      }
      try {
        if (!conn) {
          if (msg.op !== 'hello') { ws.close(); return }
          const authAt = Date.now()
          const who = msg.token && authToken(db, msg.token, { now: clientIdleClock(), clientIdleMs })
          if (!who) {
            ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'auth' }))
            ws.close()
            return
          }
          // Integrations are HTTP-only (src/integration-http.js): a token of
          // one in hello is refused and the socket closed.
          if (who.kind === 'integration') {
            ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'integration_route_forbidden', ref: 'hello' }))
            ws.close()
            return
          }
          // A client of a panic-locked account (src/panic.js): the auth
          // error's shape with account_locked and since, the usual close,
          // and the device is signed out, or, frozen (an approval key
          // attached), left as it is and told `unlock: true`. Agents of the
          // account connect as ever (hello_ok then carries `panic`).
          if (who.kind === 'client') {
            const lock = panicLock(db, who.userId)
            if (lock) {
              const frozen = refuseLockedClient({ db, hub, securityLog }, who.userId, who.deviceId, lock)
              ws.send(JSON.stringify(lockedError(lock, frozen)))
              ws.close()
              return
            }
          }
          // An agent's hello shows its box is up. touchDevice refreshes
          // last_seen_at at most hourly, so stamp it exactly here: a wake
          // refused before this hello then no longer marks the box as one
          // the journal can't wake (stale-awaiting.js wakeable).
          if (who.kind === 'agent') db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(clientIdleClock(), who.deviceId)
          // Same shape as ack's own cursor validation below (`!Number.isInteger(msg.cursor)
          // || msg.cursor < 0`) — a negative cursor is exactly as invalid here as a
          // non-integer one; without this, a negative `msg.cursor` sails through as a
          // "valid" replay start point (headSeq - negativeCursor is even LARGER than the
          // real gap, so it'd either wrongly trip snapshot_required or, for a small
          // negative value, attempt an eventsAfter() scan with a bogus lower bound).
          if (msg.cursor !== undefined && msg.cursor !== null && (!Number.isInteger(msg.cursor) || msg.cursor < 0)) {
            ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'bad_request', ref: 'hello' }))
            ws.close()
            return
          }
          // Optional bridge assertion of its own visibility flag (spec:
          // agent visibility & privacy — MATRON_AGENT_PRIVATE, bridge-side).
          // Same reject shape as a bad cursor: a malformed hello dies here.
          if (msg.private !== undefined && typeof msg.private !== 'boolean') {
            ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'bad_request', ref: 'hello' }))
            ws.close()
            return
          }
          // Agents only — a client has no visibility flag to assert, and
          // silently ignoring it beats closing a working app's socket over a
          // field it should never send. Applied BEFORE replay/registration so
          // every read this connection triggers already sees the new state.
          // Absent field = asserts visible: an unpinned flag follows the env
          // var exactly, including its removal (admin pin is the override).
          if (who.kind === 'agent') {
            const device = db.prepare('SELECT private, private_pinned, private_eligible FROM devices WHERE id=?').get(who.deviceId)
            if (device && !device.private_pinned) {
              const reportedPrivate = msg.private === true
              const changesPrivate = Boolean(device.private) !== reportedPrivate && (!reportedPrivate || device.private_eligible !== 0)
              const ids = changesPrivate ? db.prepare(`SELECT m.id FROM missions m LEFT JOIN projects p ON p.id = m.project_id
                WHERE m.user_id = @user AND (m.origin_device_id = @device OR p.origin_device_id = @device
                  OR m.origin_convo_id IN (SELECT id FROM conversations WHERE agent_device_id = @device)
                  OR p.origin_convo_id IN (SELECT id FROM conversations WHERE agent_device_id = @device))
                  AND ${missionHasShareSql('m')}`).all({ user: who.userId, device: who.deviceId }).map(({ id }) => id) : []
              const before = snapshotMissionShares(db, ids)
              applyBridgePrivate(db, who.deviceId, reportedPrivate)
              if (before.size) publishMissionShareDiff({ db, hub }, before)
            }
          }
          // Locked mode (a bridge setting, src/db.js parseLocked): the box's
          // own report, kept as sent for the device list. A hello without it,
          // or with locked: null, says the box is not locked; a malformed one
          // changes nothing.
          if (who.kind === 'agent') {
            const locked = msg.locked === undefined ? null : parseLocked(msg.locked)
            if (locked !== undefined) applyDeviceLocked(db, hub, who.userId, who.deviceId, locked)
          }
          // Feature flags an agent announces (`features`, src/db.js
          // parseFeatures): stored as the device's current list, replaced on
          // every hello and cleared when absent or unusable. Client support
          // for docs notifications is negotiated per socket.
          const features = parseFeatures(msg.features)
          if (who.kind === 'agent') setDeviceFeatures(db, who.deviceId, features)
          // The kinds of approval key this bridge can verify
          // (`approval_kinds`, src/approval-present.js): held for this
          // socket only and dropped when it closes, so it is never
          // remembered from an earlier connection. Absent or unusable: none.
          if (who.kind === 'agent') {
            announceApprovalKinds(db, who.deviceId, ws, parseApprovalKinds(msg.approval_kinds))
            announcedKindsFor.add(who.deviceId)
          }
          // Optional client sync scope (src/sync-scope.js). Same reject shape
          // as a bad cursor. Agents' delivery is already scoped by
          // membership, so they ignore it.
          const syncScope = parseSyncScope(msg.sync)
          if (syncScope === undefined) {
            ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'bad_request', ref: 'hello' }))
            ws.close()
            return
          }
          // conn is assigned here, before replay/registration complete below. If another
          // message arrives while the replay loop is yielded (see setImmediate below),
          // it will be dispatched to handleOp before hub.register(conn) runs. That's safe
          // for every op handled today: any journal append it triggers gets a seq greater
          // than the in-flight cursor, so it's picked up by a later replay batch rather
          // than lost. Revisit this assumption if a future op has other side effects.
          conn = { ws, ...who, viewingConvoIds: new Set(), syncScope: who.kind === 'client' ? syncScope : null }
          conn.peopleChat = who.kind === 'agent' && features?.includes('people_chat') === true
          // This bridge says who a post is for. Its posts carry `to`; an older
          // bridge's do not, so they show in full on the other side.
          conn.peopleChatTo = conn.peopleChat && features.includes('people_chat_to')
          // Its chat agent can hand work over (src/people-chat-work.js).
          conn.peopleChatWork = conn.peopleChat && features.includes('people_chat_work')
          conn.docs = features?.includes('docs')
          conn.docsDeleted = who.kind === 'client' && features?.includes('docs_deleted_v1') === true
          conn.docShareEnds = who.kind === 'client' && features?.includes('docs_share_v1')
          conn.docsShare = docShare && conn.docShareEnds
          const googleCovered = docsGoogle && googleShareCovers(db, who.userId)
          conn.docsGoogle = googleCovered && who.kind === 'client' && features?.includes('google_docs_share_v1')
          conn.messageLimits = features?.includes('message_limits') === true
          // The number on the app's Chats entry (src/people-chat-unread.js).
          conn.peopleChatUnread = who.kind === 'client' && features?.includes(PEOPLE_CHAT_UNREAD_FEATURE) === true
            && peopleChatCovers(db, who.userId)
          // A client's socket is as dead as its token: once an unlock has
          // replaced the device's token, or a panic lock of the account has
          // ended since this hello, it is closed as a revoked one (checked
          // where the device row is: mid-replay, at registration, on every
          // frame and in the sweep).
          if (who.kind === 'client') {
            const auth = { userId: who.userId, deviceId: who.deviceId, token: msg.token, at: authAt }
            Object.defineProperty(conn, 'authDead', { value: () => clientAuthDead(db, auth) })
          }
          // Kept on the device row for the push pipeline's wakes, which
          // decide for devices that have no socket.
          if (who.kind === 'client') setDeviceSyncScope(db, who.deviceId, conn.syncScope)
          conn.username = db.prepare('SELECT name FROM users WHERE id=?').get(who.userId).name
          // Changes outside the journal can reach only registered sockets.
          // If replay yields, catch up on those changes after registration.
          let yielded = false
          const head = db.prepare('SELECT seq FROM user_seq WHERE user_id=?').get(who.userId)
          const headSeq = head ? head.seq : 0
          // device_id/name: the connection's own identity, echoed back so the
          // peer knows who it authenticated as — bridges need it for agent-chat
          // rooms (own-echo guard, roster self-exclusion, room titles); the
          // token is otherwise opaque to them. Reuses the row authToken already
          // resolved (`who`) — no extra lookup.
          // coordinator_convo_id (spec 2026-09-23 coordinator redesign §1a):
          // the user's Coordinator, so an app knows it on connect without a
          // separate GET /coordinator. Sieved exactly like that route — an
          // ordinary agent never learns a private-owned conversation's id.
          // applyBridgePrivate ran above, so the flag is already current.
          const coordinator = coordinatorFor(db, who.userId, { excludePrivateOwned: who.kind === 'agent' && !isPrivateDevice(db, who.deviceId) })
          // A for_you socket carries every event of the Coordinator
          // conversation; hub.broadcastJournal keeps this current after.
          conn.coordinatorConvoId = coordinator
          // pins (src/pins.js): a client's sidebar entries, so a reconnecting
          // app catches up on changes made elsewhere while it was offline.
          // box_defaults (src/box-defaults.js): an agent's own defaults for
          // new sessions, nulls when unset, so a bridge is right from its
          // first frame; the box_defaults frame keeps it current after.
          // archive (src/archive.js): only for a client that asks with
          // `archive_since` (ms; 0 = everything), so an app that predates
          // archiving is not sent every archived id on each connect.
          const archive = who.kind === 'client' && Number.isInteger(msg.archive_since) && msg.archive_since >= 0
            ? archiveChanges(db, who.userId, msg.archive_since)
            : null
          conn.archiveAt = archive?.at ?? null
          // unread marks, like archive: only on hello when the client asks.
          const unread_marks = who.kind === 'client' && Number.isInteger(msg.unread_marks_since) && msg.unread_marks_since >= 0
            ? unreadMarkChanges(db, who.userId, msg.unread_marks_since)
            : null
          conn.unreadMarksAt = unread_marks?.at ?? null
          // The user's own chat names (src/labels.js), the same way.
          const labels = who.kind === 'client' && Number.isInteger(msg.labels_since) && msg.labels_since >= 0
            ? labelChanges(db, who.userId, msg.labels_since)
            : null
          conn.labelsAt = labels?.at ?? null
          // panic: on every agent hello while the account is locked, read
          // from the database (so a restart cannot forget it); absent
          // otherwise, which a bridge reads as "not locked".
          const helloLock = who.kind === 'agent' ? panicLock(db, who.userId) : null
          if (helloLock) panicAnnounced(hub).add(who.userId)
          markPanicTold(conn, !!helloLock)
          const agents = who.kind === 'client' ? listAgentBoxes(db, who.userId) : null
          // The owner's switches for this box (src/box-integration-settings.js).
          const integrationSettings = who.kind === 'agent' && features?.includes(SETTINGS_FEATURE)
            ? getIntegrationSettings(db, who.userId, who.deviceId)
            : null
          if (conn.peopleChatUnread) conn.peopleChatUnreadSent = peopleChatUnread(db, who.userId)
          const helloFeatures = {
            integrations_v1: true,
            ...(features?.includes(SETTINGS_FEATURE) ? { [SETTINGS_FEATURE]: true } : {}),
            ...(who.kind === 'client' && features?.includes('project_suggestions_v1') ? { project_suggestions_v1: true } : {}),
            ...(who.kind === 'client' && features?.includes('chat_labels_v1') ? { chat_labels_v1: true } : {}),
            ...(features?.includes('project_emoji_v1') ? { project_emoji_v1: true } : {}),
            ...(projectSharingEnabled() ? { project_share_v1: true } : {}),
            ...(conn.docs ? { docs: true } : {}),
            ...(who.kind === 'client' && features?.includes('docs_list_v1') ? { docs_list_v1: true } : {}),
            ...(conn.docsDeleted ? { docs_deleted_v1: true } : {}),
            ...(conn.docsShare ? { docs_share_v1: true } : {}),
            ...(docShare && docEdit && who.kind === 'client' && features?.includes('docs_edit_v1') ? { docs_edit_v1: true } : {}),
            ...(docShare && docEdit && who.kind === 'client' && features?.includes('docs_join_saves') ? { docs_join_saves: true } : {}),
            ...(googleCovered && features?.includes('google_docs_share_v1') ? { google_docs_share_v1: true } : {}),
            ...(agents && peopleChatCovers(db, who.userId) ? { people_chat: 1, people_chat_to: 1 } : {}),
            ...(conn.peopleChatUnread ? { [PEOPLE_CHAT_UNREAD_FEATURE]: true } : {}),
            ...(peopleChatWorkCovers(db, who.userId) ? { people_chat_work: 1 } : {}),
            ...(peopleChatSessionCovers(db, who.userId) ? { people_chat_session: 1, ...(who.kind === 'client' ? { people_chat_settings: 1 } : {}) } : {}),
          }
          ws.send(JSON.stringify({
            kind: 'control', op: 'hello_ok', seq: headSeq, device_id: who.deviceId, name: who.name, coordinator_convo_id: coordinator,
            settings: settingsFor(db, who),
            ...(agents ? { pins: listPins(db, who.userId), agents } : {}),
            // sync: the scope this socket got, for a client that named one, so
            // an app can tell a journal that honours `hello.sync` from one
            // that predates it.
            ...(who.kind === 'client' && msg.sync != null ? { sync: conn.syncScope ?? 'everything' } : {}),
            ...(archive ? { archive } : {}),
            ...(unread_marks ? { unread_marks } : {}),
            ...(conn.peopleChatUnread ? { people_chat_unread: conn.peopleChatUnreadSent } : {}),
            ...(labels ? { labels } : {}),
            ...(who.kind === 'agent' ? { box_defaults: getBoxDefaults(db, who.userId, who.deviceId) } : {}),
            ...(integrationSettings ? { integrations_settings: integrationSettings } : {}),
            features: helloFeatures,
            ...agentHelloChats(db, conn),
            ...panicHelloField(helloLock),
          }))
          if (msg.cursor != null) {
            // snapshot_required valve (spec §6): a gap this large is not worth
            // replaying — tell the client to wipe, GET /snapshot, and reconnect
            // with the fresh cursor instead. Close 4009 right after; the socket
            // is never registered (no live traffic for this abandoned attempt).
            // Clients may lower the valve for this connection only. Invalid
            // values are ignored; agents keep the server's limit.
            const clientMax = who.kind === 'client' && Number.isInteger(msg.max_replay) && msg.max_replay >= 0
              ? msg.max_replay : Infinity
            const valve = Math.min(maxReplay, clientMax)
            // A for_you replay is measured by what it would send, not by the
            // whole journal's gap: most of that gap is never sent to it. So
            // is an agent's: it is sent its own conversations only, and it
            // has no snapshot to fall back on (a bridge told
            // snapshot_required goes live-only and never sees what was sent
            // to it while it was away), so a box that slept through a busy
            // day must still replay its own few events.
            const scoped = conn.syncScope === 'for_you'
            const gap = scoped
              ? scopedReplayCount(db, who.userId, msg.cursor, conn.coordinatorConvoId, valve)
              : who.kind === 'agent'
                ? agentReplayCount(db, who.userId, who.deviceId, msg.cursor, valve)
                : headSeq - msg.cursor
            if (gap > valve) {
              // Counted gaps stop at valve + 1, so they print as "over".
              const counted = scoped || who.kind === 'agent'
              console.warn(`ws: snapshot_required user=${who.userId} device=${who.deviceId} kind=${who.kind} sync=${conn.syncScope ?? 'everything'} cursor=${msg.cursor} head=${headSeq} gap=${counted ? `>${valve}` : gap} valve=${valve}${valve < maxReplay ? ' (client max_replay)' : ''}`)
              ws.send(JSON.stringify({ kind: 'control', op: 'snapshot_required' }))
              ws.close(4009)
              return
            }
            let cursor = msg.cursor
            // Agent connections replay only frames for conversations they
            // manage or have joined — the same scoping hub.broadcastJournal
            // applies to live traffic (NULL owner = legacy broadcast).
            // Decision cached per convo for one page only: membership can
            // change while the loop yields, and an agent that has left must
            // not get the pages after that.
            const decisionCache = who.kind === 'agent' ? new Map() : null
            const replaysTo = (convoId) => {
              let d = decisionCache.get(convoId)
              if (d === undefined) {
                const targets = agentTargetsFor(db, convoId)
                d = targets == null || targets.has(who.deviceId)
                decisionCache.set(convoId, d)
              }
              return d
            }
            for (;;) {
              decisionCache?.clear()
              // Re-read per batch: the role can move while the loop yields,
              // and this socket is not registered yet, so hub.broadcastJournal
              // cannot tell it. Replayed `coordinator` frames are history; the
              // current holder is what a for_you socket follows.
              if (scoped) conn.coordinatorConvoId = coordinatorFor(db, who.userId)
              // An agent's page is filtered to its conversations before the
              // payloads are parsed; it pages on the rows it read, not on
              // what it kept.
              let batch, next, done
              if (decisionCache) ({ events: batch, next, done } = agentEventsAfter(db, who.userId, cursor, replaysTo, 500))
              else {
                batch = scoped
                  ? scopedEventsAfter(db, who.userId, cursor, conn.coordinatorConvoId, 500)
                  : eventsAfter(db, who.userId, cursor, 500)
                done = batch.length < 500
                next = done ? cursor : batch[batch.length - 1].seq
              }
              // Integration text reaches this device as its features are
              // now: they were stored above, before any replay, so a hello
              // that dropped integration_framing replays withheld text. A
              // reader per batch: its memo of item owners must not outlive
              // the yield below, where an item can move off its feed.
              const reader = who.kind === 'agent' ? readerOf(db, who) : null
              for (const e of batch) {
                // Client-only events (the agent-chat approval card) never
                // reach an agent device, live or replayed — see
                // isClientOnlyEvent's docstring in journal.js. This is the
                // replay-path half of that guarantee; fanOut below is the
                // live half.
                if (who.kind === 'agent' && isClientOnlyEvent(e.type, e.payload, e.sender)) continue
                if (e.type === 'item' && e.payload?.consent === 'doc_share') continue
                if (e.type === 'item' && (e.payload?.consent === 'doc_google_feedback' ||
                    e.payload?.consent === 'doc_google_share_ask' && !conn.docsGoogle)) continue
                // History does not say which device sent it: a user's event
                // replays to an agent with approval_key_id null.
                if (reader) {
                  const shaped = shapeEvent(reader, journalFrame(e))
                  if (shaped != null) ws.send(JSON.stringify(agentJournalFrame(shaped, null, e.sent_tz)))
                } else ws.send(JSON.stringify(journalFrame(e)))
              }
              if (done) break
              cursor = next
              // A slow/paused reader must not let the server buffer an unbounded amount
              // of replay data in the socket's outgoing queue — wait for it to drain
              // below the threshold before fetching/sending the next batch.
              //
              // VERIFIED: a reader that never drains at all (not just slow — fully
              // stalled, e.g. the client process stopped reading the socket) is still
              // bounded, by the ping/pong heartbeat above. `wss.clients` is populated by
              // the `ws` library at handshake time (websocket-server.js), before our
              // 'connection' handler even runs — so this socket is already a member of
              // the heartbeat sweep despite not yet being `hub.register()`ed. If no pong
              // arrives within two ping intervals (worst case ~2×pingMs), the sweep calls
              // `ws.terminate()`, which sets `readyState = CLOSING` *synchronously*
              // (websocket.js) regardless of whatever is stuck in the OS socket buffer —
              // so `waitForDrain`'s `ws.readyState === 1` check fails on its very next
              // poll, this loop's `conn.closed` check (a few lines down) returns shortly
              // after, and the replay never has to be resumed. No separate bounded-stall
              // timer or test needed here — it would just be re-testing the heartbeat.
              // The heartbeat's inbound-traffic skip does NOT weaken this: `shouldSkipPing`
              // refuses to skip while anything is queued outbound, which is exactly the
              // state a socket parked here is in.
              await waitForDrain(ws, replayBackpressureBytes)
              // Yield between batches only — a large backlog must not block the event
              // loop (and starve other connections' pings) while replaying.
              await new Promise((r) => setImmediate(r))
              yielded = true
              // The socket may have closed while we were awaiting above; its 'close'
              // handler already ran (unregister was a pre-registration no-op), so
              // finishing the replay and registering would insert a permanently-dead
              // conn into the hub that nothing ever prunes. Bail out instead.
              if (conn.closed) return
              // Locked (a client's account) or signed out while the loop
              // yielded: no more history. Closed as the lock or a revoke
              // closes a registered socket, before the next batch.
              const replayLock = who.kind === 'client' ? panicLock(db, who.userId) : null
              if (replayLock) {
                closeLockedClient(ws, who, replayLock)
                return
              }
              if (!deviceAlive(who.deviceId) || conn.authDead?.()) {
                ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'revoked' }))
                ws.close(4001)
                return
              }
            }
          }
          // INVARIANT (live-event gap): no yield between the final eventsAfter call (the
          // batch that broke the loop above, batch.length < 500) and hub.register(conn).
          // That synchronous tail is what guarantees no live event can slip through the
          // gap between the end of replay and live registration.
          // INVARIANT (no dead registrations): a closed socket must never remain
          // registered — 'close' can fire during the replay awaits, before registration,
          // making its hub.unregister a no-op; the conn.closed re-check here (and inside
          // the loop above) closes that window. Both checks are synchronous with
          // register, so 'close' cannot interleave between check and register.
          if (conn.closed) return
          // A for_you replay skips most seqs, so its last frame is not the
          // head. This frame moves the app's cursor to the head the replay
          // reached. Sent in the same synchronous tail as register, so no
          // event can land between the two.
          if (conn.syncScope && msg.cursor != null) {
            const reached = db.prepare('SELECT seq FROM user_seq WHERE user_id=?').get(who.userId)
            ws.send(JSON.stringify({ kind: 'control', op: 'cursor', seq: reached ? reached.seq : 0 }))
          }
          hub.register(conn)
          conn.registered = true
          // It may have moved while the replay yielded.
          if (conn.peopleChatUnread) peopleChatUnreadChanged(who.userId)
          if (conn.docsGoogle) ws.send(JSON.stringify({ kind: 'docs_google', op: 'refresh' }))
          if (conn.docsShare) ws.send(JSON.stringify({ kind: 'docs_share', op: 'refresh' }))
          if (who.kind === 'agent') {
            resumeChatStarts(chatCallCtx, conn)
            resumeWork(chatCallCtx, conn)
            resumeSessions(chatCallCtx, conn)
          }
          // A Coordinator box whose hello declared integration_framing (its
          // features were stored above) is a live owner: the integration
          // items waiting for one move to it now, and their held markers
          // reach this socket live, after its replay
          // (src/integration-owner.js).
          if (who.kind === 'agent') {
            try {
              deliverReleased({ db, hub, waker }, coordinatorBoxSaidHello(db, who.userId, who.deviceId))
            } catch (err) {
              console.error('ws: releasing pending integration items failed', err)
            }
          }
          // A lock set or cleared while the replay above yielded reached
          // registered sockets only: tell this one now.
          // A switch changed while the replay above yielded, likewise.
          if (yielded && integrationSettings) {
            const now = getIntegrationSettings(db, who.userId, who.deviceId)
            if (now.rev !== integrationSettings.rev) ws.send(JSON.stringify(settingsFrame(who.deviceId, now)))
          }
          if (who.kind === 'agent') {
            const lockNow = panicLock(db, who.userId)
            if (lockNow && lockNow.since !== helloLock?.since) {
              panicAnnounced(hub).add(who.userId)
              ws.send(JSON.stringify(panicOnFrame(lockNow)))
              markPanicTold(conn, true)
            } else if (!lockNow && conn.panicTold) {
              ws.send(JSON.stringify(PANIC_OFF_FRAME))
              markPanicTold(conn, false)
            }
          } else {
            // A client: locked or signed out while the replay above yielded,
            // when the lock's own close could not see this unregistered
            // socket. Closed now, as the lock closes the others.
            const lockNow = panicLock(db, who.userId)
            if (lockNow) {
              closeLockedClient(ws, who, lockNow)
              return
            }
            if (!deviceAlive(who.deviceId) || conn.authDead?.()) {
              ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'revoked' }))
              ws.close(4001)
              return
            }
          }
          if (yielded && agents) {
            if (conn.docs) ws.send(JSON.stringify({ kind: 'docs', op: 'refresh' }))
            if (conn.docsDeleted) ws.send(JSON.stringify({ kind: 'docs_deleted', op: 'changed' }))
            ws.send(JSON.stringify({ kind: 'pins', pins: listPins(db, who.userId) }))
            // Avatar edits during replay reached only registered clients.
            const before = new Map(agents.map(({ device_id, avatar }) => [device_id, avatar]))
            for (const { device_id, avatar } of listAgentBoxes(db, who.userId)) {
              if ((before.get(device_id) ?? null) !== avatar) ws.send(JSON.stringify({ kind: 'box_avatar', device_id, avatar }))
            }
          }
          if (yielded && conn.archiveAt != null) {
            const missed = archiveChanges(db, who.userId, conn.archiveAt)
            if (missed.changes.length) ws.send(JSON.stringify({ kind: 'archive', ...missed }))
          }
          if (yielded && conn.unreadMarksAt != null) {
            const missed = unreadMarkChanges(db, who.userId, conn.unreadMarksAt)
            if (missed.changes.length) ws.send(JSON.stringify({ kind: 'unread_marks', ...missed }))
          }
          if (yielded && conn.labelsAt != null) {
            const missed = labelChanges(db, who.userId, conn.labelsAt)
            if (missed.changes.length) ws.send(JSON.stringify({ kind: 'labels', ...missed }))
          }
          // Catch-up delivery for THIS device only (spec: single pump, three
          // callers) — an invite approved while this agent was offline sits
          // undelivered until it next connects; this is that moment. Scoped
          // to agent connections: a client device is never a recipient row.
          if (who.kind === 'agent') deliverPendingInvites(db, hub, { deviceId: conn.deviceId })
          return
        }
        // Spec §8 close-on-next-frame: revocation is just deleting the
        // devices row (matron-admin device revoke); this is the socket-side
        // half — every frame AFTER hello re-checks that row still exists
        // (hello itself already does the equivalent check via authToken's
        // token-hash lookup, so this must only run post-hello or a revoked
        // token's hello would get checked twice for no benefit).
        if (!deviceAlive(conn.deviceId) || conn.authDead?.()) {
          conn.ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'revoked' }))
          conn.ws.close(4001)
          return
        }
        // A client socket of a panic-locked account still open (a race, or
        // a device made by a path the lock missed): the frame is refused
        // with account_locked (its ref and request_id echoed, so an RPC
        // caller can correlate it), the device is signed out and the socket
        // closed as a revoked one is. A frozen device's: the same refusal
        // with `unlock: true`, an ordinary close, and the device stays.
        if (conn.kind === 'client') {
          const lock = panicLock(db, conn.userId)
          if (lock) {
            // The refusal first: the sign-out closes the device's sockets.
            const frozen = isFrozenDevice(db, conn.userId, conn.deviceId, lock)
            conn.ws.send(JSON.stringify(lockedError(lock, frozen, { ref: msg.op, ...requestIdEcho(msg), ...peopleChatSendLocalIdEcho(db, conn, msg) })))
            if (!frozen) signOutLockedClient({ db, hub, securityLog }, conn.userId, conn.deviceId, lock)
            if (frozen) conn.ws.close()
            else if (conn.ws.readyState === 1) closeLockedSocket(conn.ws, lock)
            return
          }
        }
        // frameBytes = the inbound frame's size as received on the wire —
        // the RPC ops cap THAT (spec: whole inbound frame <= 16 KiB), not a
        // reserialization, which JSON.parse's whitespace-stripping would
        // shrink. `data` is a Buffer here (ws delivers text frames as
        // Buffers), so .length is the byte count.
        await handleOp({ db, hub, conn, msg, pushPipeline, toolStreams, statusCache, activityCache, rpcMaxBytes, frameBytes: data.length, broker, spawnFoldersTimeoutMs, spawnStartTimeoutMs, spawnWakeWaitMs, sessionControlTimeoutMs, waker, journalHost, securityLog, consentCardHoldMs, standingChatTargets, standingChatDailyCap, ownSessionChats, ownSessionChatDailyCap })
      } catch (err) {
        // Process-crash backstop: handleOp already has its own try/catch for authz
        // errors, so anything reaching here is unexpected. Never let it take the
        // process down. Exceptions before registration (e.g. during replay) close the
        // socket (clients resume from their cursor by design); after registration they
        // send an error-frame and keep the connection.
        if (!conn || !conn.registered) {
          ws.close()
        } else {
          ws.send(JSON.stringify({ kind: 'control', op: 'error', code: 'internal', ref: msg && msg.op, ...roomIdEcho(msg), ...requestIdEcho(msg), ...peopleChatSendLocalIdEcho(db, conn, msg) }))
        }
      }
    }

    ws.on('close', () => {
      for (const deviceId of announcedKindsFor) forgetApprovalKinds(db, deviceId, ws)
      if (!conn) return
      // Mark first, then unregister: if this fires mid-replay (before
      // registration), unregister is a no-op and the flag is what stops the
      // replay path from registering a dead conn afterwards.
      conn.closed = true
      if (db.open && conn.registered && conn.peopleChat &&
        !hub.connsOf(conn.userId).some(c => c !== conn && c.deviceId === conn.deviceId && c.ws.readyState === 1)) {
        // A long-lived bridge can disconnect just before a new mention.
        db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(clientIdleClock(), conn.deviceId)
      }
      hub.unregister(conn)
      // Producer-disconnect teardown (the THIRD tool-stream teardown trigger,
      // alongside explicit `finalize` and the 30-min idle sweep): a producer
      // that dies mid-command never finalizes, stranding its live buffers as a
      // "Running …" overlay until the idle sweep clears it up to 30 min later.
      // Cascade-close exactly the streams THIS connection opened and emit the
      // terminal `end{disconnected}` frame the web client already understands.
      // Scoped to this producer only (closeForProducer keys on the conn), so
      // other producers' streams are untouched; a producer with no open
      // streams is a clean no-op; a stream already finalized/swept is gone from
      // the store and can't double-emit. Only agent connections ever open
      // buffers, so a client close returns [] harmlessly.
      for (const ev of toolStreams.closeForProducer(conn)) {
        notifyStale(db, hub, ev, 'disconnected')
      }
      // A producer that vanished mid-turn never sends its idle: forget the
      // activity it left (unless a newer connection has since replaced it),
      // so a later `viewing` catch-up does not replay a stale indicator.
      for (const [convoId, entry] of conn._activityConvos ?? []) {
        if (activityCache.get(conn.userId, convoId) === entry) activityCache.delete(conn.userId, convoId)
      }
    })
  })
  return wss
}

// A buffer freed WITHOUT a durable completion event (idle sweep, count-cap
// eviction, or producer disconnect) — tell anyone watching so the client
// doesn't render a live terminal forever. Normal completion needs no
// ephemeral: the finalized tool_output journal frame retires the overlay by
// message_ref. `reason` distinguishes the teardown trigger for the client
// ('stale' = idle sweep/eviction, 'disconnected' = producer connection drop);
// the client treats any `end` frame as terminal regardless.
export function notifyStale(db, hub, entry, reason = 'stale') {
  hub.sendEphemeral(entry.userId, entry.convoId, {
    kind: 'ephemeral', convo_id: entry.convoId, message_ref: entry.ref,
    tool_stream: { event: 'end', reason },
  }, () => agentTargetsFor(db, entry.convoId))
}

// The shared gate for auto-approving the Coordinator's OWN asks (spawns and
// chat invites) under user_settings.auto_approve_coordinator_spawns. Returns
// the verified non-routine root cause to approve on, or null to leave the
// filed card for the user. `userOnly()` and `row()` are thunks so the cheap
// checks run first; `row()` yields the parked ask ({ created_at }) or null.
// The opt-in does not waive the Coordinator own-ask rule
// (src/consent-own-ask.js): the ask's causes must resolve to the user's
// verified words or a comment/tap on one of the Coordinator conversation's
// items. A routine-fire root (envelope + verifier + routine cap) and an
// unverified or absent cause both fall through to the filed card.
function coordinatorAutoRoot(db, conn, { fromConvoId, causes, userOnly, row }) {
  if (!fromConvoId) return null
  if (!getAutoApproveCoordinatorSpawns(db, conn.userId)
    || !getConsentEnabled(db, conn.userId)
    || getCoordinatorConvoId(db, conn.userId) !== fromConvoId
    || userOnly()
    || autoApprovalsSince(db, conn.userId, Date.now() - AUTO_APPROVE_WINDOW_MS) >= AUTO_APPROVE_HOURLY_CAP) return null
  const ask = row()
  if (!ask) return null
  if (integrationInLineage(db, { userId: conn.userId, causes: causes ?? [], createdAt: ask.created_at, convoId: fromConvoId })) return null
  const res = resolveAskCause(db, {
    who: { userId: conn.userId, deviceId: conn.deviceId, kind: conn.kind, name: conn.name },
    userId: conn.userId, causes: causes ?? [], createdAt: ask.created_at, fromConvoId,
  })
  return res.ok && res.root.kind !== 'routine' ? res.root : null
}

// Auto-approval of a chat ask between the user's own sessions on the user's
// own boxes, the Coordinator's own included
// (MATRON_COORDINATOR_OWN_SESSION_CHATS=1; the same conditions as the
// Coordinator's approval over HTTP, ownSessionChat in
// src/consent-own-ask.js). It is the Coordinator
// acting, so the Coordinator must be set and consent on. Refused (card stays)
// when an integration is in the lineage, past the own-session 24 h cap, or
// past the shared hourly cap. Returns true when `ask` may be approved now.
function ownSessionAutoOk(db, conn, { roomId, targetDeviceId, fromConvoId, causes, ownSessionChats, ownSessionChatDailyCap }) {
  if (ownSessionChats !== true || !fromConvoId) return false
  const coordConvo = getCoordinatorConvoId(db, conn.userId)
  if (!coordConvo || !getConsentEnabled(db, conn.userId)) return false
  const who = { userId: conn.userId, deviceId: null }
  const ask = chatAsk(db, who, { kind: 'chat', convo_id: coordConvo }, { roomId, targetDeviceId })
  if (!ask || !ownSessionChat(db, who, ask)) return false
  if (integrationInLineage(db, { userId: conn.userId, causes: causes ?? [], createdAt: ask.createdAt, convoId: fromConvoId })) return false
  if (autoApprovalsSince(db, conn.userId, Date.now() - AUTO_APPROVE_WINDOW_MS) >= AUTO_APPROVE_HOURLY_CAP) return false
  const cap = Number.isInteger(ownSessionChatDailyCap) && ownSessionChatDailyCap >= 0 ? ownSessionChatDailyCap : CONSENT_OWN_SESSION_CHAT_CAP_DEFAULT
  if (cap > 0 && coordinatorApprovalsSince(db, conn.userId, Date.now() - CONSENT_DAILY_WINDOW_MS, { kind: 'own_session' }) >= cap) return false
  return true
}

// A bridge sends a reply again under the same key until it hears its echo, and
// may do so thousands of times in one round trip. append() would find each one
// already stored, but only after several queries, and together they hold the
// thread. So each socket remembers the last replies it stored, and a repeat of
// one is dropped before any query.
const SETTLED_REPLIES_MAX = 256
const SETTLED_REPLY_KEY_MAX_CHARS = 512
const settledReplyKey = (msg) => {
  if (msg.type !== 'prompt_reply' || typeof msg.convo_id !== 'string' || typeof msg.idem_key !== 'string' || !msg.idem_key) return null
  const key = JSON.stringify([msg.convo_id, msg.idem_key])
  return key.length <= SETTLED_REPLY_KEY_MAX_CHARS ? key : null
}
const rememberSettledReply = (conn, key) => {
  conn.settledReplies ??= new Set()
  if (conn.settledReplies.size >= SETTLED_REPLIES_MAX) conn.settledReplies.delete(conn.settledReplies.values().next().value)
  conn.settledReplies.add(key)
}

// Extended by Tasks 7-8 with client and agent operations.
export async function handleOp({ db, hub, conn, msg, pushPipeline = noopPushPipeline, toolStreams, statusCache = makeStatusCache(), activityCache = makeStatusCache(), rpcMaxBytes = RPC_MAX_BYTES, frameBytes = 0, broker, spawnFoldersTimeoutMs, spawnStartTimeoutMs = 4000, spawnWakeWaitMs = 0, sessionControlTimeoutMs = 30000, waker = null, journalHost = null, securityLog = securityLogFor(db), ownSessionChats = false, ownSessionChatDailyCap = null, consentCardHoldMs = 0, standingChatTargets = null, standingChatDailyCap = null }) {
  const fail = (code, detail, fields = {}) => {
    conn.ws.send(JSON.stringify({
      kind: 'control', op: 'error', code, ref: msg.op,
      ...roomIdEcho(msg), ...requestIdEcho(msg), ...peopleChatSendLocalIdEcho(db, conn, msg),
      ...(detail ? { detail } : {}), ...fields,
    }))
  }
  // A message already stored under this key is a retry: it goes on as a
  // duplicate, whatever its length.
  const roomMessageRefusal = (type, idemKey) => {
    const refusal = conn.messageLimits ? fedRoomsOf(db)?.messageRefusal(conn.userId, msg.convo_id, type, msg.payload.body) : null
    const stored = refusal && idemKey &&
      db.prepare('SELECT 1 FROM events WHERE user_id=? AND convo_id=? AND idem_key=?').get(conn.userId, msg.convo_id, idemKey)
    return stored ? null : refusal
  }
  const refuseRoomMessage = (detail) => fail('bad_request', detail, {
    convo_id: msg.convo_id,
    ...(typeof msg.idem_key === 'string' ? { idem_key: msg.idem_key } : {}),
  })
  // A bridge's locked-mode report on a later frame (box_status, status), for
  // its own device only: absent or malformed changes nothing, an object is
  // stored as sent (on:false too), null clears it (src/db.js parseLocked).
  // → whether it carried a valid one.
  const applyLocked = () => {
    if (conn.kind !== 'agent' || msg.locked === undefined) return false
    const locked = parseLocked(msg.locked)
    if (locked === undefined) return false
    applyDeviceLocked(db, hub, conn.userId, conn.deviceId, locked)
    return true
  }
  // Invite ops: validate a room id + load the row. Rooms are top-level
  // conversations of this conn's user; children (sub-chats) are silenced
  // conversations and can never be rooms.
  const loadRoom = (roomId) => {
    if (typeof roomId !== 'string' || !roomId || roomId.length > CONVO_ID_MAX_CHARS) return { err: ['bad_request', 'bad room_id'] }
    const room = db.prepare('SELECT owner_user_id, agent_device_id, parent_convo_id, system, title FROM conversations WHERE id=?').get(roomId)
    if (!room || room.owner_user_id !== conn.userId) return { err: ['not_found'] }
    // A people chat and its agent's workspace are no room: unknown, as an
    // id that does not exist (src/people-chats.js).
    if (isPeopleChatAnySystem(room.system)) return { err: ['not_found'] }
    // Privacy gate — single choke point (spec: agent visibility & privacy).
    // A room owned by a private device does not exist for an ordinary
    // caller with no standing footing in it: every other loadRoom-gated op
    // (agent_invite's "only the owner may invite", agent_join's owner-null/
    // self checks, agent_invite_ack/_answer's "no pending invite",
    // agent_leave's "not a joined participant", and the child-convo check
    // right below) would otherwise answer differently for a private-owned
    // room than for an unknown one — an existence oracle one caller-
    // controlled field away. Must run before ALL of those, including the
    // child-convo check. The exemption is `isKnownParticipant`, NOT plain
    // isParticipant — a row the caller only knows about because THEY
    // legitimately initiated it, or that was actually delivered to them, or
    // where they're joined. A merely parked ('awaiting_user', never
    // relayed) or denied (never told) row must not exempt the gate — either
    // would leak a private room's existence to an agent the user never
    // approved or explicitly refused. See isKnownParticipant's doc comment
    // for the 'expired' ambiguity this also resolves.
    if (room.agent_device_id != null && isPrivateDevice(db, room.agent_device_id)
      && !isPrivateDevice(db, conn.deviceId) && !isKnownParticipant(db, roomId, conn.deviceId)) {
      return { err: ['not_found'] }
    }
    if (room.parent_convo_id != null) return { err: ['bad_request', 'child conversations cannot be rooms'] }
    return { room }
  }
  // Single choke point: every journal event becomes a WS frame AND (fire and
  // forget) a candidate push, right here — nowhere else calls
  // hub.broadcastJournal for a freshly-appended event. The push pipeline runs
  // strictly after the append+broadcast have succeeded, so a failure inside
  // it is a server-side delivery concern only — swallow and log rather than
  // letting it bubble up and surface as a spurious {op:'error'} frame for an
  // op that, from the client's perspective, already succeeded.
  // `pushHint` is an in-memory-only extra for the push pipeline (e.g.
  // session_status's prevSessionState, for turn-finished detection in
  // push.js classify()) — it never touches the frame, so it can't leak onto
  // the wire or into the stored event payload.
  const fanOut = (frame, pushHint, sentTz = null) => {
    // Delivery targets: recorded owner + joined participants (spec: agent
    // chat phase 2 room fan-out). null owner = legacy broadcast. The convo
    // row is already hot from append()'s own authorization read; the
    // participant lookup is a primary-key-prefix seek on convo_agents.
    // Client-only events (the agent-chat approval card) skip every agent
    // device, including the room's own recorded owner — an empty Set here
    // is deliberately NOT the same as the null "legacy broadcast" case
    // below: broadcastJournal treats null as "no agent filtering at all"
    // and an empty Set as "every agent kind connection is excluded".
    const targets = isClientOnlyEvent(frame.type, frame.payload, frame.sender) ? new Set() : agentTargetsFor(db, frame.convo_id)
    // Live frames carry the producing connection's device id: device names
    // have no unique constraint, so a bridge in a shared room can't reliably
    // tell its own echoes apart by sender name alone. Deliberately LIVE-only
    // — absent from hello replay (journalFrame over eventsAfter) and never
    // stored in the event row, so consumers must fall back to sender-name
    // matching for replayed history.
    frame.sender_device_id = conn.deviceId
    // A user's event reaches an agent stamped with the approval key of the
    // client device that sent it (hub.js agentJournalFrame).
    const keyIdOf = conn.kind === 'client' ? () => approvalKeyIdOfDevice(db, conn.userId, conn.deviceId) : null
    // A text naming an integration's item (an `item_id` with fallback_for)
    // is shaped per receiving agent device like the journal's own markers.
    hub.broadcastJournal(conn.userId, frame, targets, keyIdOf, liveShaper(db, frame), sentTz)
    try {
      pushPipeline.onAppend(conn.userId, frame, conn.deviceId, pushHint)
    } catch (err) {
      console.error('push pipeline onAppend failed (append/broadcast already succeeded)', err)
    }
  }
  // `also(seq)` runs in the append's transaction.
  const appendAndFan = (args, also = null) => {
    // A message into a pinned desk can retract that pin's "move pin here?"
    // hint (src/pins.js pinHintBeforeAppend); refresh the apps' list if so.
    const hintBefore = pinHintBeforeAppend(db, args.userId, args.convoId, args.type)
    const r = !also ? append(db, args) : db.transaction(() => {
      const saved = append(db, args)
      if (!saved.duplicate) also(saved.seq)
      return saved
    })()
    if (!r.duplicate) {
      fanOut(journalFrame({
        seq: r.seq, convo_id: args.convoId, ts: r.ts,
        sender: args.sender, type: args.type, payload: args.payload,
      }), args.pushHint, args.sentTz)
      if (hintBefore) sendPinsFrame(db, hub, args.userId)
      pinAfterAppend(db, hub, args.userId, args.convoId, args.type)
      if (r.unarchived) sendArchiveFrame(hub, args.userId, [r.unarchived], r.ts)
      try {
        onWorkChatEvent({ db, hub, pushPipeline }, args, args.pushHint?.prevSessionState)
      } catch (err) {
        console.error('people chat work: event hook failed (the event stands)', err)
      }
    }
    return r
  }
  // Sub-chats (child convos, parent_convo_id set) mirror a subagent's transcript
  // for durability and are READ-ONLY to clients: a user write injects an orphan
  // message no session is reading, and a send can race a mid-upload media
  // reclassification. The client hides the composer, but
  // an old tab or a direct WS caller could still reach a client-write op — this
  // is the authoritative guard, applied to EVERY client write path (send,
  // prompt_reply). Scoped to the sender's own user; a missing/foreign convo (row
  // null) is NOT treated as a child here, so it still falls through to append()'s
  // own not-authorized throw, preserving the foreign-convo anti-enumeration path.
  // Agents keep writing children freely via publish/convo_upsert.
  const isReadOnlyChild = (convoId) => {
    const row = db.prepare('SELECT parent_convo_id FROM conversations WHERE id=? AND owner_user_id=?').get(convoId, conn.userId)
    return !!row && row.parent_convo_id != null
  }
  // Wake-on-message: when traffic targets an agent device with no live
  // socket, ask the infra layer to start its (possibly idle-stopped) box.
  // Purely additive: every op keeps its existing answer. Shared with the
  // HTTP items routes — see src/wake.js for the full rationale.
  const wakeIfOffline = (agentDeviceId) => wakeIfOfflineShared({ db, hub, waker }, conn.userId, agentDeviceId)
  const wakeConvoAgent = (convoId, opts) => wakeConvoAgentShared({ db, hub, waker }, conn.userId, convoId, opts)
  // Rooms between people (person-rooms.js): the side effects need the push
  // pipeline and the waker, for the OTHER user as well as this one.
  const personCtx = { db, hub, pushPipeline, waker }
  // A room taking part in a room with another person (either side) holds
  // exactly two agents: no other invite or join, either way.
  const personLinked = (roomId) => {
    if (isGuestRoom(db, roomId) || fedLinked(db, roomId)) return true
    const hit = linkOfRoom(db, roomId)
    return !!hit && LIVE_ROOM_STATES.includes(hit.link.state)
  }
  // The detail to refuse an agent's file/image frame into `convoId` with, or
  // null when the frame may go on. Shared by publish and finalize.
  const roomFileRefusal = (type, convoId) => {
    if (!ROOM_FILE_TYPES.has(type)) return null
    if (personLinked(convoId)) return PERSON_FILE_REFUSAL
    return hasParticipants(db, convoId) ? ROOM_FILE_REFUSAL : null
  }
  // After an append into a room joined to another person's: their copy.
  const copyOut = (args, r) => {
    if (!r || r.duplicate) return
    copyRoomMessage(personCtx, { userId: args.userId, convoId: args.convoId, sender: args.sender, type: args.type, payload: args.payload, seq: r.seq })
    // A room with a contact on another journal: their journal's copy.
    fedRoomsOf(db)?.copyOut({ userId: args.userId, convoId: args.convoId, sender: args.sender, type: args.type, payload: args.payload, seq: r.seq })
  }
  // Membership convo_meta fan (spec: multi-agent room tags): live clients
  // re-chip a room the moment its membership changes. Best-effort like every
  // other post-commit notification in the invite lifecycle — by the time
  // this runs the membership flip is already committed, so a failing
  // append/broadcast must log and move on, not surface as {code:'internal'}
  // (the caller would retry an op that already happened) or strand the peer
  // notifications that follow it.
  // The requester's own asking conversation on agent_invite / agent_join
  // (spec: agent chat request naming; 2026-10-01 for agent_join). Optional —
  // absent resolves to {title:''} — but when present it is authorisation,
  // not a hint: a top-level conversation of this user that THIS connection's
  // device owns, else not_found (never confirm a conversation the caller
  // cannot see). The title is shown to the user as the asker's identity, and
  // the id is persisted as the row's initiator_convo_id, which places the
  // room under that session's missions (participantConvoIds).
  const resolveFromConvo = () => {
    if (msg.from_convo_id == null) return { title: '' }
    if (typeof msg.from_convo_id !== 'string' || !msg.from_convo_id) return { err: ['bad_request', 'bad from_convo_id'] }
    const fromConvo = db.prepare(
      'SELECT owner_user_id, agent_device_id, parent_convo_id, title FROM conversations WHERE id=?'
    ).get(msg.from_convo_id)
    if (!fromConvo || fromConvo.owner_user_id !== conn.userId
      || fromConvo.agent_device_id !== conn.deviceId
      || fromConvo.parent_convo_id != null) return { err: ['not_found'] }
    return { title: sanitizePeerText(fromConvo.title, CARD_TITLE_MAX_CHARS) }
  }
  const fanParticipants = (roomId) => {
    try {
      appendAndBroadcast(db, hub, {
        userId: conn.userId, convoId: roomId, sender: 'journal',
        type: 'convo_meta', payload: { participants: participantIds(db, roomId), participant_convos: participantConvoIds(db, roomId) },
      })
    } catch (err) {
      console.error('participants meta fan failed (the membership change itself already committed)', err)
    }
  }
  try {
    switch (msg.op) {
      case 'people_chat_post':
      case 'people_chat_turn':
      case 'people_chat_work_start':
      case 'people_chat_mission_read':
      case 'foreign_notice':
      case 'foreign_action_request': {
        if (!peopleChatCovers(db, conn.userId)) break
        const out = handleChatAgentOp({ ...personCtx, broker, spawnStartTimeoutMs }, conn, msg)
        if (out.error) return fail(out.error, out.detail)
        conn.ws.send(JSON.stringify({ kind: 'control', op: msg.op + '_ok', ...requestIdEcho(msg), ...out }))
        break
      }
      case 'viewing': {
        // A client op: no bridge sends it, and an agent viewing set would
        // subscribe that agent to live ephemerals for convos journal fan-out
        // and hello replay hide from it — a private box's work, a room it has
        // not joined. hub.sendEphemeral also scopes agents.
        if (conn.kind !== 'client') return fail('forbidden')
        // `convo_ids` (optional) is the FULL set of conversations this
        // connection is looking at — the Coordinator puts two live chats on
        // screen at once. Without it, `convo_id` (string|null) means {convo_id}
        // or {} exactly as before. A bad `convo_ids` is rejected and leaves
        // the current set untouched.
        //
        // Catch-up (below) for the set form runs only for convos newly ADDED
        // to the set, plus `convo_id` when it is sent alongside `convo_ids`
        // (and is in the set) — even if already viewed. The single form keeps
        // its old behaviour of catching up on every send. Both exist because
        // clients re-send `viewing` for a convo to force a tool-stream resync.
        let next
        let prev
        if (msg.convo_ids !== undefined) {
          next = parseViewingConvoIds(msg.convo_ids)
          if (!next) return fail('bad_request', `convo_ids must be an array of at most ${VIEWING_SET_MAX} non-empty convo id strings`)
          prev = new Set(conn.viewingConvoIds)
        } else {
          next = new Set(msg.convo_id == null ? [] : [msg.convo_id])
          prev = new Set()
        }
        const wasViewing = conn.viewingConvoIds
        next = withSessions(db, conn.userId, next)
        for (const convoId of withSessions(db, conn.userId, [msg.convo_id])) prev.delete(convoId)
        conn.viewingConvoIds = next
        // A coalesced activity frame still pending for a convo no longer on
        // screen would flush after the client cleared its live state, and
        // nothing would end it. Drop it; the catch-up below covers re-views.
        for (const convoId of wasViewing) if (!next.has(convoId)) hub.discardPendingActivity(conn, convoId)
        // Catch-up for live tool-output streams: whoever just started viewing
        // gets full scrollback-so-far, one sync frame per active buffer, sent
        // directly (not via hub coalescing) and synchronously — no append can
        // interleave before these because this `viewing` case body is entirely
        // synchronous (no `await`), start to finish, in one event-loop turn.
        // NOT a property of handleOp as a whole any more — spawn_targets
        // awaits mid-handler, so a message dispatched to that case can
        // interleave with other work between its awaits. Scoped to the conn's
        // own user; buffersFor enforces it too.
        for (const convoId of next) {
          if (!convoId || prev.has(convoId)) continue
          for (const b of toolStreams.buffersFor(conn.userId, convoId)) {
            conn.ws.send(JSON.stringify({
              kind: 'ephemeral', convo_id: convoId, message_ref: b.ref,
              tool_stream: {
                event: 'sync', meta: b.meta, offset: b.start,
                content: b.content, head_truncated: b.headTruncated,
              },
            }))
          }
          // Header catch-up: replay the last cached status (same direct-send
          // reasoning as the tool-stream syncs above) so the header populates
          // on open instead of waiting for the next turn end.
          const cachedStatus = statusCache.get(conn.userId, convoId)
          if (cachedStatus) {
            conn.ws.send(JSON.stringify({
              kind: 'ephemeral', convo_id: convoId, status: cachedStatus,
            }))
          }
          // Activity catch-up: activity is latest-wins, so a client that was
          // not viewing (tracker open, tab hidden) missed the frame that
          // would have ended or changed its indicator. Send the current
          // state, or `idle` (the frame clients already treat as "clear the
          // indicator") when none is cached. Sent directly, after any
          // still-pending older frame for this convo is dropped, so the
          // replay is the last word on this socket.
          hub.discardPendingActivity(conn, convoId)
          conn.ws.send(JSON.stringify({
            kind: 'ephemeral', convo_id: convoId,
            activity: activityCache.get(conn.userId, convoId) ?? { state: 'idle' },
          }))
        }
        break
      }
      case 'ack':
        if (!Number.isInteger(msg.cursor) || msg.cursor < 0) return fail('bad_request')
        db.prepare('UPDATE devices SET cursor=? WHERE id=?').run(msg.cursor, conn.deviceId)
        break
      case 'send': {
        if (conn.kind !== 'client') return fail('forbidden')
        const loadConvo = () => db.prepare('SELECT system, parent_convo_id FROM conversations WHERE id=? AND owner_user_id=?')
          .get(msg.convo_id, conn.userId)
        const stringId = typeof msg.convo_id === 'string'
        const convo = stringId ? loadConvo() : null
        const localId = validPeopleChatLocalId(msg.local_id) ? msg.local_id : null
        const chatIdemKey = peopleChatSendKey(conn.deviceId, localId)
        if (isPeopleChatSystem(convo?.system) && chatIdemKey) {
          const duplicate = findDuplicateAppend(db, conn.userId, msg.convo_id, chatIdemKey)
          if (duplicate) {
            const half = halfOfConvo(db, msg.convo_id)
            resumePeopleChatSend(personCtx, half, duplicate)
            if (half) resumeOwnerSend({ ...personCtx, broker, spawnStartTimeoutMs }, conn, half, duplicate)
            break
          }
        }
        const type = msg.type || 'text'
        if (!CLIENT_SEND_TYPES.has(type)) return fail('forbidden')
        if (typeof msg.payload !== 'object' || msg.payload === null) return fail('bad_request')
        // Media sends are useless without a blob to fetch — reject early
        // instead of appending a row no consumer can resolve.
        if (type !== 'text' && (typeof msg.blob_ref !== 'string' || msg.blob_ref.length === 0)) {
          return fail('bad_request', 'media send requires blob_ref')
        }
        // Read-only sub-chat guard (see isReadOnlyChild above).
        const target = stringId ? convo : loadConvo()
        if (target?.parent_convo_id != null) return fail('forbidden', 'sub-chat is read-only')
        // An integration's feed (src/integrations.js) is read-only for
        // everyone: a message typed there would reach no one.
        const sendSystem = target?.system
        if (isIntegrationSystem(sendSystem)) {
          return fail('feed_read_only', 'an integration feed is read-only')
        }
        // A per-chat agent's own conversation is its workspace, read-only to
        // people; a people chat takes the person's text only, rebuilt from
        // `body`, the files named in it and validated `mentions`
        // (src/people-chats.js).
        if (isPeopleChatAgentSystem(sendSystem)) return fail('forbidden', agentConvoRefusal(db, msg.convo_id))
        const idemKey = msg.local_id ? `client:${conn.deviceId}:${msg.local_id}` : null
        const messageRefusal = roomMessageRefusal(type, idemKey)
        if (messageRefusal) return refuseRoomMessage(messageRefusal)
        const sentTz = noteClientZone(db, hub, conn.userId, msg.tz)
        if (isPeopleChatSystem(sendSystem)) {
          if (msg.local_id != null && localId == null) return fail('bad_request', 'bad local_id')
          const half = halfOfConvo(db, msg.convo_id)
          if (!half || half.user_id !== conn.userId) return fail('forbidden')
          const prepared = prepareSend(personCtx, conn, half, type, msg.payload)
          if (prepared.error) return fail(...prepared.error)
          const args = {
            userId: conn.userId, convoId: msg.convo_id, sender: `user:${conn.username}`, type: 'text',
            // A direct people chat stores no device zone on either side.
            payload: { ...prepared.payload, ...(localId ? { local_id: localId } : {}) }, blobRef: null,
            idemKey: chatIdemKey,
          }
          // Marked pending before the append, delivered after it.
          const sent = sendIntoPeopleChat(personCtx, half, () => appendAndFan(args, (seq) => keepFiles(db, half, seq, args.payload.files ?? [])))
          onChatOwnerSend({ ...personCtx, broker, spawnStartTimeoutMs }, conn, half, sent)
          break
        }
        // Files do not cross to another person (phase 2): refused up front
        // rather than landing on one side only.
        if (type !== 'text' && personLinked(msg.convo_id)) return fail('bad_request', 'files and images do not cross to another person')
        const sendArgs = {
          sentTz,
          userId: conn.userId, convoId: msg.convo_id,
          sender: `user:${conn.username}`, type,
          payload: msg.payload,
          blobRef: msg.blob_ref ?? null,
          idemKey,
        }
        // The People conversation has no agent (people-convo.js), so a file
        // sent there would reach no one: refused, where text is passed on.
        if (type !== 'text' && isPeopleConvo(db, conn.userId, msg.convo_id)) return fail('bad_request', 'files and images are not passed on from People')
        // The same goes for an inbound source's conversation (src/inbound.js).
        const inboundConvo = isInboundConvo(db, conn.userId, msg.convo_id)
        if (type !== 'text' && inboundConvo) return fail('bad_request', 'files and images are not passed on from this conversation')
        const sent = appendAndFan(sendArgs)
        copyOut(sendArgs, sent)
        // A retry can finish a forward after a crash, even from a different zone.
        if (type === 'text' && sent.seq != null && (inboundConvo || isPeopleConvo(db, conn.userId, msg.convo_id))) {
          const forward = inboundConvo ? forwardInboundMessage : forwardPeopleMessage
          const tz = sent.duplicate
            ? db.prepare('SELECT sent_tz FROM events WHERE user_id=? AND seq=?').get(conn.userId, sent.seq).sent_tz
            : sentTz
          forward(personCtx, emitMarker, { kind: 'client', userId: conn.userId, deviceId: conn.deviceId, tz }, {
            convoId: msg.convo_id, seq: sent.seq, text: typeof msg.payload.body === 'string' ? msg.payload.body : '',
          })
        }
        // After the append (which authorizes the convo): a message for a
        // stopped box should also start that box.
        wakeConvoAgent(msg.convo_id)
        break
      }
      case 'prompt_reply': {
        if (conn.kind !== 'client') return fail('forbidden')
        if (!Number.isInteger(msg.target_seq)) return fail('bad_request')
        // Read-only sub-chat guard (see isReadOnlyChild above).
        if (isReadOnlyChild(msg.convo_id)) return fail('forbidden', 'sub-chat is read-only')
        // A people chat has no prompts to answer, and its agent's
        // workspace takes nothing from a person (src/people-chats.js).
        if (isPeopleChatAnySystem(db.prepare('SELECT system FROM conversations WHERE id=? AND owner_user_id=?').get(msg.convo_id, conn.userId)?.system)) return fail('forbidden')
        // Optional client-chosen id that makes a re-sent answer safe (the
        // same job `local_id` does on `send`). Unlike `send`, a value that
        // is not a usable id is refused, not coerced: a coerced key could
        // swallow a different answer without a trace.
        const replyLocalId = msg.local_id ?? null
        if (replyLocalId !== null && (typeof replyLocalId !== 'string' || replyLocalId.length === 0 || replyLocalId.length > RPC_ID_MAX_CHARS)) {
          return fail('bad_request', 'bad local_id')
        }
        const replyPayload = { target_seq: msg.target_seq, choice: msg.choice ?? null, text: msg.text ?? null }
        // Derive control provenance from the stored prompt, even when clients
        // no longer have its card loaded. Ordinary answers can also say "send".
        const targetPrompt = db.prepare(
          'SELECT type, payload FROM events WHERE user_id=? AND convo_id=? AND seq=?'
        ).get(conn.userId, msg.convo_id, msg.target_seq)
        if (targetPrompt?.type === 'prompt') {
          let targetKind
          try { targetKind = JSON.parse(targetPrompt.payload)?.kind } catch { targetKind = undefined }
          if (targetKind === 'queued_release') replyPayload.kind = 'queued_release'
        }
        appendAndFan({
          userId: conn.userId, convoId: msg.convo_id,
          sender: `user:${conn.username}`, type: 'prompt_reply',
          payload: replyPayload, sentTz: noteClientZone(db, hub, conn.userId, msg.tz),
          // Its own prefix: `send` keys are `client:<device>:<local_id>` in
          // the same (user, convo, idem_key) index, and no local_id can turn
          // one prefix into the other, so a reply and a message that share
          // a local_id never dedupe against each other. A repeat appends
          // and fans out nothing (appendAndFan), so the agent sees one.
          idemKey: replyLocalId !== null ? `client-reply:${conn.deviceId}:${replyLocalId}` : null,
        })
        wakeConvoAgent(msg.convo_id)
        break
      }
      case 'agent_request': {
        if (conn.kind !== 'client') return fail('forbidden')
        const rid = msg.request_id
        // request_id is echoed on every correlated frame, so it validates
        // first — errors after this point can carry it.
        if (typeof rid !== 'string' || rid.length === 0 || rid.length > RPC_ID_MAX_CHARS) return fail('bad_request', 'bad request_id')
        const failRpc = (code, detail) => conn.ws.send(JSON.stringify(
          { kind: 'control', op: 'error', code, ref: msg.op, request_id: rid, ...(detail ? { detail } : {}) }))
        // Ops are dispatched during this connection's own hello replay,
        // BEFORE hub.register (see the hello handler's comment: "revisit
        // this assumption if a future op has other side effects" — this is
        // that op). A request accepted mid-replay would forward fine, but
        // the response's hub scan couldn't see this unregistered socket and
        // the reply would silently vanish — inviting a timeout-retry of a
        // non-idempotent `start`. Reject instead: nothing forwarded, so a
        // verbatim re-send after replay is always safe.
        if (!conn.registered) return failRpc('not_ready')
        if (typeof msg.method !== 'string' || msg.method.length === 0 || msg.method.length > RPC_NAME_MAX_CHARS) return failRpc('bad_request', 'bad method')
        if (!Number.isInteger(msg.agent_device_id)) return failRpc('bad_request', 'bad agent_device_id')
        // Wire-byte cap (spec: whole inbound frame <= 16 KiB as received) —
        // measured on the raw payload, not a reserialization that
        // JSON.parse's whitespace-stripping would shrink.
        if (frameBytes > rpcMaxBytes) return failRpc('bad_request', 'frame too large')
        // Nesting cap: refuse a deeply nested params/result here as a
        // correlated bad_request rather than forward it (see RPC_MAX_DEPTH).
        if (nestsDeeperThan(msg, RPC_MAX_DEPTH)) return failRpc('bad_request', 'nested too deeply')
        // Unknown id, another user's device, and a client-kind device are
        // indistinguishable — anti-enumeration, same stance as the HTTP 404s.
        if (msg.params?.people_chat != null && peopleChatCovers(db, conn.userId)) return failRpc('forbidden')
        // Only the journal starts the session of a people chat.
        if (msg.params?.people_chat_session != null) return failRpc('forbidden')
        const target = db.prepare('SELECT user_id, kind FROM devices WHERE id=?').get(msg.agent_device_id)
        if (!target || target.user_id !== conn.userId || target.kind !== 'agent') return failRpc('not_found')
        // A panic-locked account (src/panic.js): nothing goes to its boxes.
        // The socket check above signs such a client out first; a backstop.
        const rpcLock = panicLock(db, conn.userId)
        if (rpcLock) {
          conn.ws.send(JSON.stringify({ kind: 'control', op: 'error', code: ACCOUNT_LOCKED, ref: msg.op, request_id: rid, since: rpcLock.since }))
          return
        }
        // approval_key_id: the approval key attached to the calling client
        // device, or null, stamped from the journal's own tables like a
        // user's journal event (hub.js agentJournalFrame); never the
        // client's. A locked box binds its unlock window to it.
        // The request is remembered before it goes out, so a fast reply
        // always finds it; if it never reached the box the list goes back to
        // how it was, so an earlier send of the same id can still be
        // answered (src/rpc-pending.js: only a remembered request may be).
        const pending = rpcPendingFor(hub)
        const send = () => {
          const undo = pending.add(conn.userId, msg.agent_device_id, conn.deviceId, rid)
          const ok = hub.sendRpcRequest(conn.userId, msg.agent_device_id, {
            kind: 'rpc',
            request: {
              request_id: rid, from_device_id: conn.deviceId, approval_key_id: approvalKeyIdOfDevice(db, conn.userId, conn.deviceId),
              method: msg.method, params: msg.params ?? null,
            },
          })
          if (!ok) undo()
          return ok
        }
        // A direct `start` on a protected box (src/consent-subject.js) is an
        // account action once the account has an approval key: the client
        // signs {op:'start', box, workdir, prompt_sha256[, params_sha256]} and sends it as
        // params.approval; the params go to the box unchanged, approval
        // included, for the box to check itself. Checked and sent in one
        // transaction: a refusal, or a box with no live socket, leaves the
        // nonce unspent. Every other request, and every request of an
        // account with no key, is today's.
        let delivered
        if (msg.method === 'start' && isProtectedDevice(db, conn.userId, msg.agent_device_id) && hasActiveKey(db, conn.userId)) {
          const p = msg.params
          const isText = (v) => v === undefined || typeof v === 'string'
          if (p === null || typeof p !== 'object' || Array.isArray(p) || !isText(p.workdir) || !isText(p.prompt)) return failRpc('bad_request', 'bad params')
          const box = db.prepare('SELECT name FROM devices WHERE id=?').get(msg.agent_device_id).name
          // The start's other choices (agent, model, effort, browser,
          // mission, room) are covered when the statement carries
          // `params_sha256`: it must then be the hash of these very params
          // (src/start-params.js). A statement without it is checked as
          // before, and the box refuses or drops what it did not cover.
          const subject = consentSubject('start', { box, workdir: p.workdir ?? '', prompt: p.prompt ?? '', params: statementSignsParams(p.approval) ? p : null })
          try {
            delivered = db.transaction(() => {
              const g = requireApproval({ db, journalHost }, conn, { approval: p.approval }, { type: 'account', subject })
              if (!g.ok) refuse(g.status, g.body)
              if (!send()) throw new Error('undelivered')
              return true
            })()
          } catch (err) {
            if (err instanceof ApprovalRefused) return failRpc(err.refusal.body.error, err.refusal.body.reason)
            if (err?.message !== 'undelivered') throw err
            delivered = false
          }
        } else {
          // Single-consumer delivery (see hub.sendRpcRequest): false means no
          // live socket — no queueing, the client hears it immediately.
          delivered = send()
        }
        if (!delivered) {
          // Box memory browsing only reads from already connected boxes.
          if (msg.method !== 'local_memories' && msg.method !== 'local_memory_get') {
            wakeIfOffline(msg.agent_device_id)
          }
          return failRpc('agent_unreachable')
        }
        // A session started on a box directly, not through a consent ask:
        // once it has gone to the box (the security log).
        if (msg.method === 'start') {
          securityLog.record(conn.userId, 'session_started_direct', { deviceId: conn.deviceId, target: boxTarget(db, msg.agent_device_id), decidedBy: 'user' })
        }
        break
      }
      case 'agent_response': {
        if (conn.kind !== 'agent') return fail('forbidden')
        const rid = msg.request_id
        if (typeof rid !== 'string' || rid.length === 0 || rid.length > RPC_ID_MAX_CHARS) return fail('bad_request', 'bad request_id')
        const failRpc = (code, detail) => conn.ws.send(JSON.stringify(
          { kind: 'control', op: 'error', code, ref: msg.op, request_id: rid, ...(detail ? { detail } : {}) }))
        if (typeof msg.ok !== 'boolean') return failRpc('bad_request', 'bad ok')
        if (!Number.isInteger(msg.to_device_id)) return failRpc('bad_request', 'bad to_device_id')
        // The only payload shape rule the server enforces: a failure must
        // carry a machine-usable code. Everything else is bridge-owned.
        if (!msg.ok && (typeof msg.error !== 'object' || msg.error === null
            || typeof msg.error.code !== 'string' || msg.error.code.length === 0
            || msg.error.code.length > RPC_NAME_MAX_CHARS)) {
          return failRpc('bad_request', 'error.code required when ok is false')
        }
        // Wire-byte cap (spec: whole inbound frame <= 16 KiB as received) —
        // measured on the raw payload, not a reserialization that
        // JSON.parse's whitespace-stripping would shrink.
        if (frameBytes > rpcMaxBytes) return failRpc('bad_request', 'frame too large')
        // Nesting cap: refuse a deeply nested params/result here as a
        // correlated bad_request rather than forward it (see RPC_MAX_DEPTH).
        if (nestsDeeperThan(msg, RPC_MAX_DEPTH)) return failRpc('bad_request', 'nested too deeply')
        // Journal-originated requests (spawn brokering, folder discovery)
        // resolve internally instead of being forwarded — the broker checks
        // that THIS device, on THIS user, is the one the request went to.
        // Unmatched replies fall through to the client-forward path below,
        // where to_device_id 0 lands in the same not_found every unknown
        // device gets.
        if (broker && broker.resolve(rid, { userId: conn.userId, deviceId: conn.deviceId, msg })) break
        const target = db.prepare('SELECT user_id, kind FROM devices WHERE id=?').get(msg.to_device_id)
        if (!target || target.user_id !== conn.userId || target.kind !== 'client') return failRpc('not_found')
        // Only an answer to a request that client sent this box, and that
        // is still waiting, is relayed. Anything else is the same not_found
        // an unknown device gets, so a box cannot push unasked-for replies
        // at the user's apps.
        if (!rpcPendingFor(hub).take(conn.userId, conn.deviceId, msg.to_device_id, rid)) return failRpc('not_found')
        // Multicast (see hub.sendRpcResponse); a fully disconnected client
        // just misses it — stateless relay, the app re-asks.
        hub.sendRpcResponse(conn.userId, msg.to_device_id, {
          kind: 'rpc',
          response: {
            request_id: rid, agent_device_id: conn.deviceId, ok: msg.ok,
            ...(msg.ok
              ? { result: msg.result ?? null }
              : { error: { code: msg.error.code, ...(typeof msg.error.detail === 'string' ? { detail: msg.error.detail } : {}) } }),
          },
        })
        break
      }
      case 'spawn_request': {
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!conn.registered) return fail('not_ready')
        const rid = msg.request_id
        if (typeof rid !== 'string' || rid.length === 0 || rid.length > RPC_ID_MAX_CHARS) return fail('bad_request', 'bad request_id')
        if (typeof msg.workdir !== 'string' || !msg.workdir || msg.workdir.length > SPAWN_WORKDIR_MAX_CHARS) return fail('bad_request', 'bad workdir')
        if (typeof msg.task !== 'string' || !msg.task || msg.task.length > SPAWN_TASK_MAX_CHARS) return fail('bad_request', 'bad task')
        if (msg.topic != null && (typeof msg.topic !== 'string' || msg.topic.length > INVITE_TOPIC_MAX_CHARS)) return fail('bad_request', 'bad topic')
        // Optional, same shape rule as topic: absent is fine, present must be
        // a bounded string. Deliberately NOT re-checked for emptiness after
        // sanitisation the way workdir/task are — a model that sieves down to
        // nothing means "no model named", which is a legal ask, not a bad one.
        if (msg.model != null && (typeof msg.model !== 'string' || msg.model.length > SPAWN_MODEL_MAX_CHARS)) return fail('bad_request', 'bad model')
        if (msg.effort != null && (typeof msg.effort !== 'string' || msg.effort.length > SPAWN_EFFORT_MAX_CHARS)) return fail('bad_request', 'bad effort')
        // Optional agent (docs/specs/box-defaults.md): 'claude' | 'codex',
        // trimmed and lowercased; absent, null, "" or "default" leave it to
        // the target box's default. Anything else is a bad ask.
        const agent = msg.agent == null ? null : normaliseAgent(msg.agent)
        if (agent === undefined) return fail('bad_request', 'bad agent')
        // Optional: whether approval also opens a chat room between parent
        // and child. Absent means no room (a spawn is a clean break by
        // default); anything but a boolean is a bad ask, not a coerced one.
        if (msg.link != null && typeof msg.link !== 'boolean') return fail('bad_request', 'bad link')
        const link = msg.link === true
        // Optional causes of the asking turn (src/ask-causes.js), stored on
        // the row for GET /consent/pending and never put on the client card.
        // Absent or null stores NULL; any other value that does not
        // normalise is a bad ask, refused before the wake below so it never
        // starts a box.
        const frameCauses = causesFromFrame(msg)
        if (!frameCauses.ok) return fail('bad_request', 'bad causes')
        const causes = frameCauses.causes
        if (!Number.isInteger(msg.target_device_id)) return fail('bad_request', 'bad target_device_id')
        // Spawning on the caller's own box is allowed: the start rpc lands on
        // the same bridge, which already runs several sessions side by side
        // (same-bridge rooms), and the user's consent card gates it like any
        // other spawn.
        // Ownership stance copied from agent_request/agent_invite: unknown
        // id, another user's device, a client device — and a private device
        // seen by an ordinary agent — are indistinguishable not_found.
        const target = db.prepare('SELECT user_id, kind, private, name FROM devices WHERE id=?').get(msg.target_device_id)
        if (!target || target.user_id !== conn.userId || target.kind !== 'agent'
          || (target.private === 1 && !isPrivateDevice(db, conn.deviceId))) return fail('not_found')
        // Which of the parent's own conversations is asking — REQUIRED here
        // (the card and the outcome both land in it), same authorisation
        // shape as agent_invite's from_convo_id.
        if (typeof msg.from_convo_id !== 'string' || !msg.from_convo_id) return fail('bad_request', 'bad from_convo_id')
        const fromConvo = db.prepare(
          'SELECT owner_user_id, agent_device_id, parent_convo_id, title, mission_id FROM conversations WHERE id=?'
        ).get(msg.from_convo_id)
        if (!fromConvo || fromConvo.owner_user_id !== conn.userId
          || fromConvo.agent_device_id !== conn.deviceId
          || fromConvo.parent_convo_id != null) return fail('not_found')
        // Optional mission the child joins as soon as it exists (spec
        // 2026-09-23 coordinator redesign §1c). Checked BEFORE the wake below
        // so a doomed ask never starts a box, and before the card so the
        // user is never asked about it. Resolved through the visibility sieve
        // of BOTH ends: a mission the asker cannot see is no oracle
        // (no_mission, same as unknown), and one the child could never read
        // must not become its mission either. Unfiltered only when both are
        // private devices.
        let missionNum = null
        let missionTitle = ''
        let missionInherited = false
        if (msg.mission_num != null) {
          if (!Number.isInteger(msg.mission_num) || msg.mission_num < 1) return fail('bad_request', 'bad mission_num')
          const excludePrivateOwned = !isPrivateDevice(db, conn.deviceId) || !isPrivateDevice(db, msg.target_device_id)
          const mission = getMission(db, conn.userId, msg.mission_num, { excludePrivateOwned })
          if (!mission) return fail('no_mission', `mission #${msg.mission_num} not found`)
          if (mission.state !== 'open') return fail('mission_closed', `mission #${msg.mission_num} is closed`)
          missionNum = mission.num
          // Shown on the client-only card (agents never receive it), so the
          // user sees the mission they are sending the child to. Sieved like
          // from_convo_title.
          missionTitle = sanitizePeerText(mission.title, CARD_TITLE_MAX_CHARS)
        } else if (fromConvo.mission_id != null) {
          // No mission named: the child inherits the parent conversation's
          // current one, through inheritance's gates (spawns.js
          // inheritedSpawnMission). Failing one is not an error — the child
          // just starts unattached, as before.
          const inherited = inheritedSpawnMission(db, { userId: conn.userId, fromConvoId: msg.from_convo_id, fromDeviceId: conn.deviceId, targetDeviceId: msg.target_device_id })
          if (inherited) {
            missionNum = inherited.num
            missionTitle = sanitizePeerText(inherited.title, CARD_TITLE_MAX_CHARS)
            missionInherited = true
          }
        }
        // A box with no live socket is asleep when this journal can wake it
        // (wake-before-spawn): fire the wake now and park the ask as usual —
        // the user's tap takes minutes anyway, and approveSpawn waits for the
        // box to attach before issuing `start`. Only a box that cannot be
        // woken (no MATRON_WAKE_CMD, or the wake refused) is still refused
        // BEFORE any card is published, so the user's tap is never spent on
        // an ask that cannot work. Same liveness rule as hub.sendRpcRequest.
        const online = hub.connsOf(conn.userId).some((c) => c.deviceId === msg.target_device_id && c.ws.readyState === 1)
        const targetWaking = !online && wakeIfOffline(msg.target_device_id)
        if (!online && !targetWaking) return fail('agent_unreachable')
        const workdir = sanitizePeerText(msg.workdir, SPAWN_WORKDIR_MAX_CHARS)
        if (!workdir) return fail('bad_request', 'bad workdir')
        const task = sanitizePeerText(msg.task, SPAWN_TASK_MAX_CHARS)
        if (!task) return fail('bad_request', 'bad task')
        const topic = sanitizePeerText(msg.topic, INVITE_TOPIC_MAX_CHARS)
        const model = sanitizePeerText(msg.model, SPAWN_MODEL_MAX_CHARS)
        const effort = sanitizePeerText(msg.effort, SPAWN_EFFORT_MAX_CHARS)
        // Shared attention throttle — counts chat asks AND spawn asks.
        if (countPendingAsks(db, conn.deviceId) >= MAX_AWAITING_PER_REQUESTER) {
          return fail('conflict', 'too many requests awaiting user approval')
        }
        const spawnId = randomUUID()
        createSpawnRequest(db, {
          id: spawnId, userId: conn.userId, fromDeviceId: conn.deviceId,
          fromConvoId: msg.from_convo_id, targetDeviceId: msg.target_device_id,
          workdir, task, topic, model, effort, agent, link, missionNum, missionInherited, causes,
        })
        // Client-only card (isClientOnlyEvent covers kind:'agent_spawn'),
        // published into the PARENT's own conversation — where the user is
        // already talking to the agent that is asking. The row was inserted
        // FIRST (the card must carry a real request_id) — so an append
        // failure must take the row back out, or a phantom awaiting_user
        // row squats on the shared pending cap for 24h with no card the
        // user could ever answer. Append and broadcast are deliberately
        // SPLIT here (not appendAndFan): the durable append is the commit
        // point that decides row-vs-discard — discarding after a mere
        // broadcast failure would orphan an already-journaled card whose
        // request_id no longer resolves. A broadcast failure after the
        // append is a delivery concern only (same stance as fanOut's own
        // push tail): row and card both exist, clients catch up at their
        // next snapshot.
        const cardSender = `agent:${conn.name}`
        const cardPayload = {
          kind: 'agent_spawn', request_id: spawnId,
          from_device_id: conn.deviceId, from_name: sanitizePeerText(conn.name, PEER_NAME_CAP),
          from_convo_id: msg.from_convo_id,
          from_convo_title: sanitizePeerText(fromConvo.title, CARD_TITLE_MAX_CHARS),
          target_device_id: msg.target_device_id, target_name: sanitizePeerText(target.name, PEER_NAME_CAP),
          workdir, task, topic,
          // What will run (src/spawn-model.js predictSpawnRun): agent, model
          // and effort as named (*_source 'explicit') or from the target's
          // box defaults ('box_default'), each omitted rather than sent
          // empty (the capacity blocks' stance, not topic's): a client
          // renders "will run on <model>" / "will think at <effort>" chips,
          // and an empty one would read as a model named "". Plus, when no
          // model of its own will run and the target's last box_status
          // shows its Fable weekly meter spent, the Opus fallback the
          // bridge will apply — fallback_model/fallback_reason.
          ...predictSpawnRun(db, conn.userId, msg.target_device_id, { agent: agent || '', model, effort }),
          // Same omit-when-absent stance: a linked ask says so, a detached
          // one says nothing about a room — the common case stays the
          // card shape every client already renders.
          ...(link ? { link: true } : {}),
          // Same omit-when-absent stance: the card says "joins mission #N"
          // only for an ask that named one.
          ...(missionNum ? { mission_num: missionNum } : {}),
          ...(missionNum && missionTitle ? { mission_title: missionTitle } : {}),
        }
        // Held for the Coordinator when it may decide the ask
        // (src/consent-hold.js): decided before the card is journaled, so
        // the card's push waits as long. The card is the user's either way.
        const spawnHeld = holdConsentCard({ db, hub, waker }, 'spawn', { userId: conn.userId, fromDeviceId: conn.deviceId, fromName: conn.name, fromConvoId: msg.from_convo_id, spawnId, card: cardPayload }, { holdMs: consentCardHoldMs })
        let cardAppend
        const cardHinted = pinHintBeforeAppend(db, conn.userId, msg.from_convo_id, 'permission_request')
        try {
          cardAppend = append(db, { userId: conn.userId, convoId: msg.from_convo_id, sender: cardSender, type: 'permission_request', payload: cardPayload })
        } catch (err) {
          console.error('spawn_request: card append failed, discarding row', err)
          discardSpawnRequest(db, spawnId)
          return fail('internal', 'card publish failed')
        }
        if (!cardAppend.duplicate) {
          try {
            fanOut(journalFrame({
              seq: cardAppend.seq, convo_id: msg.from_convo_id, ts: cardAppend.ts,
              sender: cardSender, type: 'permission_request', payload: cardPayload,
            }))
          } catch (err) {
            console.error('spawn_request: card broadcast failed (card is journaled; clients catch up via snapshot)', err)
          }
          if (cardHinted) sendPinsFrame(db, hub, conn.userId)
        }
        // The card's mirror in the tracker (spec: 2026-09-22 consent-items):
        // a question item on the parent conversation, closed by the spawn's
        // outcome. After the card and before the ack: the card is the
        // commit point above; the item is best-effort and its own failure
        // never costs the ask (the row's item_id simply stays NULL).
        if (!spawnHeld) fileSpawnConsentItem({ db, hub }, { userId: conn.userId, fromDeviceId: conn.deviceId, fromName: conn.name, fromConvoId: msg.from_convo_id, spawnId, card: cardPayload })
        // Opt-in auto-approval (user_settings.auto_approve_coordinator_spawns).
        // Hourly ceiling so a looping Coordinator cannot start sessions without
        // bound: the pending-ask cap never trips once a row is answered at once.
        // The opt-in does not waive the Coordinator own-ask rule
        // (src/consent-own-ask.js): the ask's causes must resolve to the
        // user's verified words or a comment/tap on one of the Coordinator
        // conversation's items. A routine-fire root (envelope + verifier +
        // routine cap) and an unverified or absent cause both fall through to
        // the filed card, for the user or the checked POST /consent/answer.
        const autoRoot = online && coordinatorAutoRoot(db, conn, {
          fromConvoId: msg.from_convo_id, causes,
          userOnly: () => isUserOnlySpawn(db, conn.userId, { from_device_id: conn.deviceId, target_device_id: msg.target_device_id }),
          row: () => getSpawn(db, spawnId),
        })
        // target_waking: the box was asleep and is being started; the parent's
        // tool copy can tell its user the session begins once the box is up
        // AND the card is answered. Omitted (never false) when it was online.
        // mission_num: the mission the child will join, named or inherited
        // (mission_inherited: true for the latter) — omitted when none.
        conn.ws.send(JSON.stringify({
          kind: 'spawn', event: 'pending', request_id: rid, spawn_id: spawnId,
          ...(targetWaking ? { target_waking: true } : {}),
          ...(missionNum ? { mission_num: missionNum } : {}),
          ...(missionInherited ? { mission_inherited: true } : {}),
        }))
        let autoApproved = false
        if (autoRoot) {
          // Keeps the shared answer path for claiming, audit and closing the
          // item. Failure leaves the filed card available for a manual answer.
          try {
            const result = answerSpawnAsk({ db, hub, broker, waker, spawnStartTimeoutMs, spawnWakeWaitMs, journalHost, securityLog }, {
              userId: conn.userId, requestId: spawnId, decision: 'approve',
              decidedBy: { kind: 'coordinator', deviceId: conn.deviceId, convoId: msg.from_convo_id, reason: AUTO_APPROVE_REASON, automatic: true, causeKind: autoRoot.kind, causeRef: autoRoot.ref },
            })
            autoApproved = result.status === 200
          } catch (err) {
            console.error('spawn_request: auto-approval failed; card remains available', err)
          }
        }
        if (!autoApproved) nudgeCoordinator({ db, hub, waker }, conn.userId, { kind: 'spawn', id: spawnId }, { askerConvoId: msg.from_convo_id })
        break
      }
      case 'spawn_targets': {
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!conn.registered) return fail('not_ready')
        const rid = msg.request_id
        if (typeof rid !== 'string' || rid.length === 0 || rid.length > RPC_ID_MAX_CHARS) return fail('bad_request', 'bad request_id')
        // Single-flight per connection: every spawn_targets frame fans one
        // recent_folders RPC out to EVERY online box and holds up to
        // spawnFoldersTimeoutMs for each — without this, a looping agent
        // could stack unbounded concurrent fan-outs on one socket and spam
        // every box the user owns. One in flight is all discovery ever
        // needs; a second concurrent ask is a caller bug, told as the same
        // 'conflict' the pending-ask cap uses.
        if (conn.spawnTargetsInflight) return fail('conflict', 'spawn_targets already in flight')
        conn.spawnTargetsInflight = true
        // Private boxes hidden from ordinary agents, as the roster does. Unlike
        // the roster, the caller's OWN box is listed (flagged self:true): the
        // user may want the new session on the machine they are already
        // talking to — the one with InDesign on it, say. The "self-spawn
        // trap" (a looping agent spawning copies of itself) is fenced by the
        // consent card every spawn goes through and the per-requester
        // pending cap, not by hiding the box.
        const callerPrivate = isPrivateDevice(db, conn.deviceId)
        const boxes = db.prepare(
          "SELECT id AS device_id, name, private, wake_refused_at FROM devices WHERE user_id=? AND kind='agent'"
        ).all(conn.userId)
          .filter((d) => callerPrivate || d.private !== 1)
        const live = new Set(hub.connsOf(conn.userId).filter((c) => c.ws.readyState === 1).map((c) => c.deviceId))
        // Folder discovery rides the broker (spec: "once it exists, folder
        // discovery rides it for free"). Offline boxes are listed with no
        // folders and no RPC; a box that fails or times out degrades to []
        // — discovery must never error because one box is sick.
        // Last reported box status per device (box_status op / earlier
        // spawn_targets replies): what an OFFLINE box is listed with, so a
        // sleeping box still shows its last known usage instead of nothing.
        const stored = deviceStatuses(db, conn.userId)
        // Each box's defaults for new sessions (src/box-defaults.js): the
        // bridge's own effective block when it reported one, else these.
        const journalDefaults = boxDefaultsByDevice(db, conn.userId)
        try {
          const out = await Promise.all(boxes.map(async (d) => {
            const online = live.has(d.device_id)
            let folders = []
            let activity = null
            let limits = null
            let disk = null
            let reportedAt = null
            let reportedDefaults = null
            // Host load and memory (box_status `vitals`, which carry their
            // own sampled_at_ms): a bridge reports them in box_status about
            // every 45 s, as a vitals-only report that does not move
            // reported_at, so the reported_at race check below cannot see
            // them. Instead the stored row is read again once the RPC is
            // done, and the newer sample (by sampled_at_ms) of that and any
            // the reply carried is listed.
            let replyVitals = null
            if (online) {
              const issuedAt = Date.now()
              const r = await broker.issue(hub, conn.userId, d.device_id, 'recent_folders', null, { timeoutMs: spawnFoldersTimeoutMs })
              if (r.ok && Array.isArray(r.result?.folders)) folders = r.result.folders
              if (r.ok) {
                // Optional capacity blocks (2026-08-10 bridge capacity spec): validated
                // all-or-nothing; a bridge that predates them just lists folders.
                activity = sanitizeSpawnActivity(r.result?.activity)
                limits = sanitizeSpawnLimits(r.result?.limits)
                disk = sanitizeSpawnDisk(r.result?.disk)
                replyVitals = sanitizeBoxVitals(r.result?.vitals)
                reportedDefaults = sanitizeBoxDefaults(r.result?.defaults)
                // A live reply is also the freshest status this journal
                // holds for the box: keep it, so the next reader (or the
                // next time the box is asleep) sees these numbers. Merged,
                // not replaced: this reply never carries account and may
                // omit other blocks, and an omission here is "not in this
                // RPC", not "gone" — the box's own box_status still owns
                // the full row.
                const fresh = sanitizeBoxStatus(r.result)
                if (fresh) {
                  // A box_status that landed while this RPC was in flight is
                  // newer than the reply (the bridge composed it later):
                  // list that row and leave it alone, rather than merging a
                  // stale reply over it and stamping the listing reply-time.
                  const current = getDeviceStatus(db, conn.userId, d.device_id)
                  // Also stale: a reply to a later-issued RPC for this box was
                  // merged already, and this older one landed second.
                  // hub.spawnMergedAt: per user+device, the issue time of the
                  // newest recent_folders RPC whose reply was merged. A reply
                  // merge does not advance reported_at, so reported_at alone
                  // cannot order overlapping RPCs to one box. In memory: a
                  // restart drops every in-flight RPC anyway.
                  const spawnMergedAt = (hub.spawnMergedAt ??= new Map())
                  const mergedKey = `${conn.userId}:${d.device_id}`
                  if (current && (current.reported_at >= issuedAt || (spawnMergedAt.get(mergedKey) ?? 0) >= issuedAt)) {
                    activity = current.activity ?? null
                    limits = current.limits ?? null
                    disk = current.disk ?? null
                    reportedDefaults = current.defaults ?? null
                    reportedAt = current.reported_at
                  } else {
                    // Never merge reply vitals over a newer stored sample
                    // (a vitals-only report does not move reported_at).
                    if (fresh.vitals && current?.vitals && current.vitals.sampled_at_ms >= fresh.vitals.sampled_at_ms) delete fresh.vitals
                    if (Object.keys(fresh).length) {
                      // A recent_folders reply never advances the stored
                      // reported_at: it stamps the usage, activity and disk
                      // figures the box's own box_status last reported, and
                      // the blocks this reply omits (or the vitals it
                      // carries, which have their own sampled_at_ms) must
                      // not make them look freshly reported. Only a box with
                      // no stored report yet gets a stamp.
                      reportedAt = current ? current.reported_at : Date.now()
                      spawnMergedAt.set(mergedKey, issuedAt)
                      try { mergeDeviceStatus(db, { userId: conn.userId, deviceId: d.device_id, status: fresh, reportedAt }) } catch (err) { console.error('spawn_targets: device_status merge failed', err) }
                    } else reportedAt = current?.reported_at ?? null
                  }
                }
              }
            } else if (stored.has(d.device_id)) {
              const last = stored.get(d.device_id)
              activity = last.activity ?? null
              limits = last.limits ?? null
              disk = last.disk ?? null
              reportedDefaults = last.defaults ?? null
              reportedAt = last.reported_at
            }
            const storedVitals = online ? getDeviceStatus(db, conn.userId, d.device_id)?.vitals : stored.get(d.device_id)?.vitals
            const vitals = [replyVitals, storedVitals].filter(Boolean)
              .reduce((a, b) => (a && a.sampled_at_ms >= b.sampled_at_ms ? a : b), null)
            // A live reply without the block (a bridge that sends it only in
            // box_status) still has its last report to go on.
            const defaults = effectiveBoxDefaults(reportedDefaults || stored.get(d.device_id)?.defaults, journalDefaults.get(d.device_id))
            // Sanitised like every other client-bound device name (roster,
            // consent cards) — the recipient here is an agent, not a client, so
            // this is cheap insurance rather than closing a real hole.
            return {
              device_id: d.device_id, name: sanitizePeerText(d.name, PEER_NAME_CAP), online, folders,
              ...(d.device_id === conn.deviceId ? { self: true } : {}),
              // Offline + a wake command configured + a box the command
              // would take and has not refused (wakeIfOffline's own rule) =
              // asleep, not gone: a spawn or invite aimed at it starts the
              // box (wake-before-spawn). Omitted when online or when nothing
              // could wake it.
              ...(!online && waker?.enabled && isWakeableAgent(db, conn.userId, d) ? { wakeable: true } : {}),
              // When the blocks below came from the journal's stored status
              // rather than a live reply (offline box), say how old they are.
              ...(reportedAt != null ? { reported_at: reportedAt } : {}),
              ...(activity ? { activity } : {}),
              ...(limits ? { limits } : {}),
              ...(disk ? { disk } : {}),
              ...(vitals ? { vitals } : {}),
              // {agent, model, effort} a new session there starts with;
              // omitted when neither the box nor the journal says.
              ...(defaults ? { defaults } : {}),
            }
          }))
          conn.ws.send(JSON.stringify({ kind: 'spawn', event: 'targets', request_id: rid, boxes: out }))
        } finally {
          conn.spawnTargetsInflight = false
        }
        break
      }
      case 'agent_invite': {
        if (conn.kind !== 'agent') return fail('forbidden')
        // Replies (delivered/ack/answer) are found by a hub scan of this
        // device's sockets — mid-replay this socket is invisible there, so
        // reject like agent_request does rather than lose the reply.
        if (!conn.registered) return fail('not_ready')
        const { room, err } = loadRoom(msg.room_id)
        if (err) return fail(...err)
        if (room.agent_device_id !== conn.deviceId) return fail('forbidden', 'only the room owner may invite')
        // The asking turn's causes, same rules as spawn_request's. Checked
        // ahead of both paths so the op has one shape; only the same-user
        // park below stores them.
        const frameCauses = causesFromFrame(msg)
        if (!frameCauses.ok) return fail('bad_request', 'bad causes')
        const causes = frameCauses.causes
        // A talk request: aimed at a PERSON, who chooses where their side
        // talks when they accept (talk-requests.js). Exactly one of
        // target_person and target_device_id. Every refusal that would say
        // something about the person (unknown, self, a block) is not_found.
        if (msg.target_person != null) {
          // A session a contact on another journal shares (an fs_ id from the
          // roster) rides with their address; nothing else names a session.
          const remoteSession = typeof msg.target_person === 'string' && msg.target_person.includes('@') && typeof msg.target_convo_id === 'string' && msg.target_convo_id.startsWith('fs_')
          if (msg.target_device_id != null || (msg.target_convo_id != null && !remoteSession)) return fail('bad_request', 'target_person or target_device_id, not both')
          if (typeof msg.target_person !== 'string' || !msg.target_person || msg.target_person.length > 324) return fail('bad_request', 'bad target_person')
          if (msg.topic != null && (typeof msg.topic !== 'string' || msg.topic.length > INVITE_TOPIC_MAX_CHARS)) return fail('bad_request', 'bad topic')
          if (typeof msg.justification !== 'string' || !msg.justification || msg.justification.length > INVITE_TEXT_MAX_CHARS) return fail('bad_request', 'bad justification')
          if (msg.mission != null && !((Number.isInteger(msg.mission) && msg.mission > 0) || (typeof msg.mission === 'string' && msg.mission.length > 0 && msg.mission.length <= 64))) {
            return fail('bad_request', 'bad mission')
          }
          const from = resolveFromConvo()
          if (from.err) return fail(...from.err)
          const pJustification = sanitizeConsentText(msg.justification, INVITE_TEXT_MAX_CHARS)
          if (!pJustification) return fail('bad_request', 'bad justification')
          // An address: a contact on another journal (src/federation-rooms.js).
          if (msg.target_person.includes('@')) {
            const fr = fedRoomsOf(db)
            if (!fr) return fail('conflict', 'federation_off: this journal does not federate with other journals, so it cannot reach someone on another one')
            let half
            try {
              half = fr.parkTalk({
                ownerUserId: conn.userId, roomId: msg.room_id, ownerDeviceId: conn.deviceId, ownerSender: `agent:${conn.name}`, ownerConvoId: msg.from_convo_id ?? null,
                person: msg.target_person, session: remoteSession ? msg.target_convo_id : null, missionRef: msg.mission ?? null,
                topic: sanitizeConsentText(msg.topic, INVITE_TOPIC_MAX_CHARS), justification: pJustification,
              })
            } catch (err) {
              if (err.message === 'not_found' && remoteSession) return fail('not_found', 'that session is not shared with you by this contact any more: check agent_roster')
              if (err.message === 'not_found') return fail('not_found', 'not a contact on another journal: a talk across journals needs an existing contact')
              if (err.message === 'pending') return fail('conflict', 'pending: a talk request to this person is already waiting')
              if (err.message === 'room_busy') return fail('conflict', 'room_busy: a room with another person holds just the two agents: start a new room')
              if (err.message === 'too_many_asks') return fail('conflict', 'too_many_asks: too many requests awaiting user approval')
              if (err.message === 'no_mission') return fail('not_found', 'no such mission')
              if (err.message === 'mission_not_shared') return fail('conflict', 'mission_not_shared: that mission is not shared with this person: share it first')
              if (err.message === 'private_box') return fail('forbidden', 'private_box: a private box cannot open a room with another person')
              if (err.message === 'not_fresh') return fail('conflict', 'not_fresh: a room with another person must be a new room: everything said in it crosses to them (use agent_chat_start)')
              throw err
            }
            fr.ownerAsk(personCtx, half)
            conn.ws.send(JSON.stringify({ kind: 'invite', event: 'delivered', room_id: msg.room_id, target_person: msg.target_person, room_link_id: half.id }))
            break
          }
          let link
          try {
            link = parkTalk(db, {
              ownerUserId: conn.userId, roomId: msg.room_id, ownerDeviceId: conn.deviceId, ownerSender: `agent:${conn.name}`, ownerConvoId: msg.from_convo_id ?? null,
              person: msg.target_person, missionRef: msg.mission ?? null,
              topic: sanitizeConsentText(msg.topic, INVITE_TOPIC_MAX_CHARS), justification: pJustification,
            })
          } catch (err) {
            if (err.message === 'not_found') return fail('not_found')
            if (err.message === 'pending') return fail('conflict', 'pending: a talk request to this person is already waiting')
            if (err.message === 'room_busy') return fail('conflict', 'room_busy: a room with another person holds just the two agents: start a new room')
            if (err.message === 'too_many_asks') return fail('conflict', 'too_many_asks: too many requests awaiting user approval')
            if (err.message === 'no_mission') return fail('not_found', 'no such mission')
            if (err.message === 'mission_not_shared') return fail('conflict', 'mission_not_shared: that mission is not shared with this person: share it first')
            if (err.message === 'private_box') return fail('forbidden', 'private_box: a private box cannot open a room with another person')
            if (err.message === 'not_fresh') return fail('conflict', 'not_fresh: a room with another person must be a new room: everything said in it crosses to them (use agent_chat_start)')
            throw err
          }
          ownerTalkAsk(personCtx, link)
          conn.ws.send(JSON.stringify({ kind: 'invite', event: 'delivered', room_id: msg.room_id, target_person: link.guest_name, room_link_id: link.id }))
          break
        }
        if (!Number.isInteger(msg.target_device_id)) return fail('bad_request', 'bad target_device_id')
        if (msg.target_device_id === conn.deviceId) return fail('bad_request', 'cannot invite self')
        if (msg.topic != null && (typeof msg.topic !== 'string' || msg.topic.length > INVITE_TOPIC_MAX_CHARS)) return fail('bad_request', 'bad topic')
        if (typeof msg.justification !== 'string' || !msg.justification || msg.justification.length > INVITE_TEXT_MAX_CHARS) return fail('bad_request', 'bad justification')
        // Unknown id, another user's device, a client device — and now a
        // private device seen by an ORDINARY agent — are indistinguishable
        // (spec: agent visibility & privacy; a distinct error would confirm
        // the existence being hidden). A private CALLER passes: invisible,
        // not blinded.
        const target = db.prepare('SELECT user_id, kind, private, name FROM devices WHERE id=?').get(msg.target_device_id)
        // Another person's agent (spec 2026-10-02 sharing, phase 2): only a
        // session that contact shares with this user, and the ask parks for
        // both people's consent (person-rooms.js). Every refusal that would
        // say something about the other person's sessions is not_found.
        if (target && target.kind === 'agent' && target.user_id !== conn.userId) {
          if (msg.mission != null && !((Number.isInteger(msg.mission) && msg.mission > 0) || (typeof msg.mission === 'string' && msg.mission.length > 0 && msg.mission.length <= 64))) {
            return fail('bad_request', 'bad mission')
          }
          const from = resolveFromConvo()
          if (from.err) return fail(...from.err)
          const pTopic = sanitizeConsentText(msg.topic, INVITE_TOPIC_MAX_CHARS)
          const pJustification = sanitizeConsentText(msg.justification, INVITE_TEXT_MAX_CHARS)
          if (!pJustification) return fail('bad_request', 'bad justification')
          let link
          try {
            link = parkPersonRoom(db, {
              ownerUserId: conn.userId, roomId: msg.room_id, ownerDeviceId: conn.deviceId, ownerSender: `agent:${conn.name}`, ownerConvoId: msg.from_convo_id ?? null,
              targetDeviceId: msg.target_device_id, targetConvoId: msg.target_convo_id, missionRef: msg.mission ?? null,
              topic: pTopic, justification: pJustification,
            })
          } catch (err) {
            if (err.message === 'not_found') return fail('not_found')
            if (err.message === 'room_busy') return fail('conflict', 'a room with another person holds just the two agents: start a new room')
            if (err.message === 'pending') return fail('conflict', 'already awaiting_user')
            if (err.message === 'too_many_asks') return fail('conflict', 'too many requests awaiting user approval')
            if (err.message === 'no_mission') return fail('not_found', 'no such mission')
            if (err.message === 'mission_not_shared') return fail('conflict', 'that mission is not shared with this person: share it first')
            if (err.message === 'private_box') return fail('forbidden', 'a private box cannot open a room with another person')
            if (err.message === 'not_fresh') return fail('conflict', 'a room with another person must be a new room: everything said in it crosses to them (use agent_chat_start)')
            throw err
          }
          onPersonRoomOutcome(personCtx, null, { outcome: 'parked', link, before: link })
          conn.ws.send(JSON.stringify({ kind: 'invite', event: 'delivered', room_id: msg.room_id, target_device_id: msg.target_device_id }))
          break
        }
        if (personLinked(msg.room_id)) return fail('conflict', 'a room with another person holds just the two agents: start a new room')
        if (!target || target.user_id !== conn.userId || target.kind !== 'agent'
          || (target.private === 1 && !isPrivateDevice(db, conn.deviceId))) return fail('not_found')
        // Which of the target's conversations this ask is FOR (spec: agent
        // chat phase 3.5). Optional — a pre-3.5 bridge sends none — but when
        // present it is authorisation, not a hint: the requester may only
        // address a top-level conversation that the target device actually
        // owns. Without this check a caller could name any convo id and the
        // receiving bridge would bind the room to that session, which is a
        // write into a conversation the requester was never invited to.
        // Every failure is the same 'not_found' the unknown-device case
        // gets: distinguishing "no such convo" from "not that device's"
        // would confirm the existence of conversations the caller cannot see.
        let targetConvoId = null
        let toConvoTitle = ''
        if (msg.target_convo_id != null) {
          if (typeof msg.target_convo_id !== 'string' || !msg.target_convo_id) return fail('bad_request', 'bad target_convo_id')
          const targetConvo = db.prepare(
            'SELECT owner_user_id, agent_device_id, parent_convo_id, title FROM conversations WHERE id=?'
          ).get(msg.target_convo_id)
          if (!targetConvo || targetConvo.owner_user_id !== conn.userId
            || targetConvo.agent_device_id !== msg.target_device_id
            || targetConvo.parent_convo_id != null) return fail('not_found')
          targetConvoId = msg.target_convo_id
          toConvoTitle = sanitizePeerText(targetConvo.title, CARD_TITLE_MAX_CHARS)
        }
        // Which of the REQUESTER's own conversations is doing the asking
        // (spec: agent chat request naming). Same authorisation shape as
        // target_convo_id above, and for the same reason turned around: a
        // title is presented to the user as the asker's identity, so a
        // requester naming a conversation it does not own would be
        // borrowing someone else's name to be trusted by. Optional — a
        // bridge that predates this field sends none and the card simply
        // says less.
        const from = resolveFromConvo()
        if (from.err) return fail(...from.err)
        const fromConvoTitle = from.title
        const topic = sanitizeConsentText(msg.topic, INVITE_TOPIC_MAX_CHARS)
        const justification = sanitizeConsentText(msg.justification, INVITE_TEXT_MAX_CHARS)
        // The raw-string check above only catches a literally empty string —
        // a payload of spaces/control chars passes it and THEN sanitises
        // down to '', which would park/relay an invite with an empty
        // justification and publish an empty card body. Re-check post-
        // sanitisation with the same error the empty-string case gets.
        if (!justification) return fail('bad_request', 'bad justification')
        // Every ask parks for consent, so nothing reaches the target's socket
        // before it is answered: by the user, the Coordinator, or (for a
        // standing chat target, below) the journal. Capped per requester device so one chatty
        // agent can't flood the user's attention queue with asks. The sum
        // counts both chat asks (convo_agents) and spawn requests.
        if (countPendingAsks(db, conn.deviceId) >= MAX_AWAITING_PER_REQUESTER) {
          return fail('conflict', 'too many requests awaiting user approval')
        }
        const r = parkInvite(db, { convoId: msg.room_id, agentDeviceId: msg.target_device_id, initiatorDeviceId: conn.deviceId, justification, topic, targetConvoId, initiatorConvoId: msg.from_convo_id ?? null, causes })
        if (!r.ok) return fail('conflict', `already ${r.state}`)
        // An asleep target is started now, while the ask waits for the user:
        // by the time they approve, the box is usually up to receive it, and
        // if not, the approved row is pumped on its hello anyway
        // (deliverPendingInvites). Fire-and-forget like every wake.
        wakeIfOffline(msg.target_device_id)
        // A standing chat target (src/standing-chat-targets.js): the journal
        // approves the ask itself, before any card or tracker mirror exists,
        // so nothing reaches the user. The requester hears 'delivered' and
        // then the answer, as for any approval. Any refusal falls through to
        // the card below, as an ordinary ask.
        const delivered = JSON.stringify({ kind: 'invite', event: 'delivered', room_id: msg.room_id, target_device_id: msg.target_device_id })
        let deliveredSent = false
        if (standingChatApproval(db, { userId: conn.userId, roomId: msg.room_id, targetDeviceId: msg.target_device_id, targets: standingChatTargets, cap: standingChatDailyCap })) {
          conn.ws.send(delivered)
          deliveredSent = true
          let standingApproved = false
          try {
            const result = answerChatAsk({ db, hub, waker, journalHost, securityLog }, {
              userId: conn.userId, roomId: msg.room_id, targetDeviceId: msg.target_device_id, decision: 'approve',
              decidedBy: { kind: 'coordinator', deviceId: conn.deviceId, convoId: msg.from_convo_id ?? msg.room_id, reason: STANDING_CHAT_REASON, automatic: true, causeKind: 'setting', causeRef: STANDING_CHAT_REF },
            })
            standingApproved = result.status === 200
          } catch (err) {
            console.error('agent_invite: standing chat target approval failed; filing the card', err)
            // An approval that committed before the throw already answered the ask.
            standingApproved = getParticipant(db, msg.room_id, msg.target_device_id)?.state !== 'awaiting_user'
          }
          if (standingApproved) break
        }
        // Client-only card (isClientOnlyEvent in journal.js): appendAndFan's
        // own fan-out already excludes every agent device, including the
        // room's recorded owner, so this never reaches an agent socket.
        const inviteCard = {
            kind: 'agent_chat', request: 'invite', room_id: msg.room_id,
            from_device_id: conn.deviceId, from_name: sanitizePeerText(conn.name, PEER_NAME_CAP),
            target_device_id: msg.target_device_id, topic, justification,
            // Display-only identity, alongside the routing ids above: who is
            // asking, and who they want to talk to. Without these a client
            // holds two opaque device ids and can only say "another agent",
            // which is not something a user can consent to. to_name is
            // always resolvable here; the two titles are blank when the
            // bridge named no conversation.
            // The ids travel alongside the titles because a title is
            // mutable, agent-written, and not guaranteed to identify
            // anything: bridges seed session titles with a "<box>:<first two
            // of the id>" prefix, but a room's title has none, a retitle can
            // drop one, and two sessions can end up with the same words. The
            // id is the stable handle a client renders the short form from —
            // and the one it would need to deep-link to the conversation.
            from_convo_id: msg.from_convo_id ?? '',
            from_convo_title: fromConvoTitle,
            to_name: sanitizePeerText(target.name, PEER_NAME_CAP),
            to_convo_id: targetConvoId ?? '',
            to_convo_title: toConvoTitle,
        }
        const inviteArgs = { userId: conn.userId, fromDeviceId: conn.deviceId, fromName: conn.name, roomId: msg.room_id, agentDeviceId: msg.target_device_id, card: inviteCard }
        // Held for the Coordinator when it may decide the ask, before the
        // card is journaled so its push waits as long (src/consent-hold.js).
        const inviteHeld = holdConsentCard({ db, hub, waker }, 'chat', inviteArgs, { holdMs: consentCardHoldMs })
        appendAndFan({ userId: conn.userId, convoId: msg.room_id, sender: `agent:${conn.name}`, type: 'permission_request', payload: inviteCard })
        // The card's mirror in the tracker (spec: 2026-09-22 consent-items),
        // best-effort — its failure never costs the ask.
        if (!inviteHeld) fileChatConsentItem({ db, hub }, inviteArgs)
        // Opt-in auto-approval of the Coordinator's OWN chat invite, on the
        // same gate as its spawns (coordinatorAutoRoot). Decided before the
        // ack, applied after it, so the requester hears 'delivered' first and
        // a failure leaves the filed card for a manual answer. The target need
        // not be online: answerChatAsk pumps the approved row on its hello and
        // wakes a sleeping box itself.
        const autoRoot = coordinatorAutoRoot(db, conn, {
          fromConvoId: msg.from_convo_id, causes,
          userOnly: () => isUserOnlyChat(db, conn.userId, msg.room_id, msg.target_device_id),
          row: () => getParticipant(db, msg.room_id, msg.target_device_id),
        })
        // Same ack as a relayed request: to the bridge, delivered means
        // "accepted into the system" — its tool copy already says pending is
        // normal and the answer arrives as a later turn. A distinct 'parked'
        // event would let a requester distinguish gated targets from
        // ungated ones.
        if (!deliveredSent) conn.ws.send(delivered)
        let autoApproved = false
        if (autoRoot) {
          try {
            const result = answerChatAsk({ db, hub, waker, journalHost, securityLog }, {
              userId: conn.userId, roomId: msg.room_id, targetDeviceId: msg.target_device_id, decision: 'approve',
              decidedBy: { kind: 'coordinator', deviceId: conn.deviceId, convoId: msg.from_convo_id, reason: AUTO_APPROVE_REASON, automatic: true, causeKind: autoRoot.kind, causeRef: autoRoot.ref },
            })
            autoApproved = result.status === 200
          } catch (err) {
            console.error('agent_invite: auto-approval failed; card remains available', err)
          }
        }
        // Chats between the user's own sessions on their own boxes need no
        // one, whatever started them (ownSessionAutoOk). The decision row
        // names the setting and counts toward its own cap and the hourly one.
        if (!autoApproved) {
          try {
            if (ownSessionAutoOk(db, conn, { roomId: msg.room_id, targetDeviceId: msg.target_device_id, fromConvoId: msg.from_convo_id, causes, ownSessionChats, ownSessionChatDailyCap })) {
              const result = answerChatAsk({ db, hub, waker, journalHost, securityLog }, {
                userId: conn.userId, roomId: msg.room_id, targetDeviceId: msg.target_device_id, decision: 'approve',
                decidedBy: { kind: 'coordinator', deviceId: null, convoId: getCoordinatorConvoId(db, conn.userId), reason: AUTO_APPROVE_OWN_SESSION_REASON, automatic: true, causeKind: 'setting', causeRef: OWN_SESSION_CHATS_REF },
              })
              autoApproved = result.status === 200
            }
          } catch (err) {
            console.error('agent_invite: own-session auto-approval failed; card remains available', err)
          }
        }
        if (!autoApproved) nudgeCoordinator({ db, hub, waker }, conn.userId, { kind: 'chat', id: chatAskId(msg.room_id, msg.target_device_id) }, { askerConvoId: msg.from_convo_id ?? null, askerDeviceId: conn.deviceId })
        break
      }
      case 'agent_join': {
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!conn.registered) return fail('not_ready')
        const { room, err } = loadRoom(msg.room_id)
        if (err) return fail(...err)
        if (typeof msg.justification !== 'string' || !msg.justification || msg.justification.length > INVITE_TEXT_MAX_CHARS) return fail('bad_request', 'bad justification')
        // The asking turn's causes, same rules as spawn_request's.
        const frameCauses = causesFromFrame(msg)
        if (!frameCauses.ok) return fail('bad_request', 'bad causes')
        const causes = frameCauses.causes
        if (room.agent_device_id == null) return fail('conflict', 'room has no recorded owner to ask')
        if (room.agent_device_id === conn.deviceId) return fail('bad_request', 'cannot join own room')
        if (personLinked(msg.room_id)) return fail('conflict', 'a room with another person holds just the two agents')
        const justification = sanitizeConsentText(msg.justification, INVITE_TEXT_MAX_CHARS)
        // See agent_invite's matching check: the raw-string check above only
        // catches a literally empty string, not whitespace/control chars
        // that sanitise down to ''.
        if (!justification) return fail('bad_request', 'bad justification')
        // The joiner's own session, same rules as agent_invite's from_convo_id.
        const from = resolveFromConvo()
        if (from.err) return fail(...from.err)
        // Room ownership was established above, so this row exists; `?.name`
        // only guards the device being deleted between the two statements,
        // in which case the card degrades to a nameless owner rather than
        // throwing inside the op handler.
        const ownerName = db.prepare('SELECT name FROM devices WHERE id=?').get(room.agent_device_id)?.name ?? ''
        // Every ask parks for the user's consent — there is no standing
        // allowance and no fast path, so nothing reaches the room owner's
        // socket before a human answers. Capped per requester device so one
        // chatty agent can't flood the user's attention queue with asks. The
        // sum counts both chat asks (convo_agents) and spawn requests.
        if (countPendingAsks(db, conn.deviceId) >= MAX_AWAITING_PER_REQUESTER) {
          return fail('conflict', 'too many requests awaiting user approval')
        }
        const r = parkInvite(db, { convoId: msg.room_id, agentDeviceId: conn.deviceId, initiatorDeviceId: conn.deviceId, justification, topic: '', initiatorConvoId: msg.from_convo_id ?? null, causes })
        if (!r.ok) return fail('conflict', `already ${r.state}`)
        // The recipient of a join is the room's owner box; start it if asleep
        // (same stance as agent_invite above).
        wakeIfOffline(room.agent_device_id)
        const joinCard = {
            kind: 'agent_chat', request: 'join', room_id: msg.room_id,
            from_device_id: conn.deviceId, from_name: sanitizePeerText(conn.name, PEER_NAME_CAP),
            // The row this card asks about is keyed on the JOINER (parkInvite
            // above passes agentDeviceId: conn.deviceId), and that is exactly
            // what POST /agent-chat/answer looks up. A join self-targets, so
            // this equals from_device_id — the answer endpoint relies on that
            // (`isJoin = row.initiator_device_id === target_device_id`).
            // Sending the room owner here instead would make a client that
            // echoes the card's own field back get a 409: no such row.
            // Not to be confused with the ephemeral `invite/delivered` ack
            // below, whose target_device_id IS the owner — that frame reports
            // who was asked, not which row is pending.
            target_device_id: conn.deviceId, topic: '', justification,
            // Display-only, mirroring the invite card. Note this deliberately
            // does NOT follow target_device_id: that field names the row to
            // answer (the joiner, self-targeted), whereas the user needs to
            // read who is being asked to let them in — the room's owner.
            from_convo_id: msg.from_convo_id ?? '',
            from_convo_title: from.title,
            to_name: sanitizePeerText(ownerName, PEER_NAME_CAP),
            to_convo_id: '',
            to_convo_title: sanitizePeerText(room.title, CARD_TITLE_MAX_CHARS),
        }
        const joinArgs = { userId: conn.userId, fromDeviceId: conn.deviceId, fromName: conn.name, roomId: msg.room_id, agentDeviceId: conn.deviceId, card: joinCard }
        const joinHeld = holdConsentCard({ db, hub, waker }, 'chat', joinArgs, { holdMs: consentCardHoldMs })
        appendAndFan({ userId: conn.userId, convoId: msg.room_id, sender: `agent:${conn.name}`, type: 'permission_request', payload: joinCard })
        // Mirror in the tracker, keyed on the joiner like the row (spec:
        // 2026-09-22 consent-items); best-effort.
        if (!joinHeld) fileChatConsentItem({ db, hub }, joinArgs)
        nudgeCoordinator({ db, hub, waker }, conn.userId, { kind: 'chat', id: chatAskId(msg.room_id, conn.deviceId) }, { askerConvoId: msg.from_convo_id ?? null, askerDeviceId: conn.deviceId })
        conn.ws.send(JSON.stringify({ kind: 'invite', event: 'delivered', room_id: msg.room_id, target_device_id: room.agent_device_id }))
        break
      }
      case 'agent_invite_ack':
      case 'agent_invite_answer': {
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!conn.registered) return fail('not_ready')
        const { room, err } = loadRoom(msg.room_id)
        if (err) return fail(...err)
        // Direction rule: the row names the non-owner participant;
        // initiator_device_id says who started it; the NON-initiator acks/
        // answers. peer_device_id present = the owner acting on a join
        // request; absent = the participant acting on an owner invite.
        let rowDeviceId
        if (msg.peer_device_id != null) {
          if (!Number.isInteger(msg.peer_device_id)) return fail('bad_request', 'bad peer_device_id')
          if (room.agent_device_id !== conn.deviceId) return fail('forbidden', 'only the room owner answers a join request')
          rowDeviceId = msg.peer_device_id
        } else {
          rowDeviceId = conn.deviceId
        }
        const row = getParticipant(db, msg.room_id, rowDeviceId)
        if (!row || row.state !== 'invited') return fail('conflict', 'no pending invite')
        if (row.initiator_device_id === conn.deviceId) return fail('forbidden', 'the initiator cannot answer its own invite')
        if (msg.op === 'agent_invite_ack') {
          if (!SESSION_ACK_STATES.has(msg.session_state)) return fail('bad_request', 'bad session_state')
          hub.sendToDevice(conn.userId, row.initiator_device_id, {
            kind: 'invite', event: 'ack', room_id: msg.room_id,
            from_device_id: conn.deviceId, session_state: msg.session_state,
          })
          onGuestAck(personCtx, msg.room_id, msg.session_state)
          break
        }
        if (typeof msg.accept !== 'boolean') return fail('bad_request', 'bad accept')
        if (msg.reason != null && (typeof msg.reason !== 'string' || msg.reason.length > INVITE_TEXT_MAX_CHARS)) return fail('bad_request', 'bad reason')
        if (!answerInvite(db, { convoId: msg.room_id, agentDeviceId: rowDeviceId, accept: msg.accept })) {
          return fail('conflict', 'no pending invite')
        }
        // Membership grew. Refusals change nothing and fan nothing.
        if (msg.accept) fanParticipants(msg.room_id)
        hub.sendToDevice(conn.userId, row.initiator_device_id, {
          kind: 'invite', event: 'answer', room_id: msg.room_id,
          peer_device_id: rowDeviceId, accept: msg.accept, from_device_id: conn.deviceId,
          ...(typeof msg.reason === 'string' && msg.reason ? { reason: msg.reason } : {}),
        })
        // The guest agent of a room with another person answered on its
        // twin: the owner agent (the other user's) hears it on its own room.
        if (isGuestRoom(db, msg.room_id)) {
          // No free-text reason crosses: the owner side reads its answer in
          // an ordinary turn, and the guest agent's words belong in the room.
          onGuestAnswered(personCtx, onGuestAgentAnswer(db, { guestRoomId: msg.room_id, accept: msg.accept }), msg.accept, msg.accept ? null : 'refused')
        }
        if (isFedGuestRoom(db, msg.room_id)) fedRoomsOf(db)?.onGuestAgentAnswer(msg.room_id, msg.accept)
        break
      }
      case 'agent_leave': {
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!conn.registered) return fail('not_ready')
        const { room, err } = loadRoom(msg.room_id)
        if (err) return fail(...err)
        // Best-effort notification: by the time these run the DB flip is
        // already committed, so a throwing send (a socket that died between
        // the hub's lookup and the write) must not surface as {code:
        // 'internal'} — the caller would retry a leave that has already
        // happened, the retry would no-op, and the peers not yet reached
        // would never be told. Swallow and log, same stance as fanOut's
        // push-pipeline guard.
        const notify = (deviceId, frame) => {
          try {
            hub.sendToDevice(conn.userId, deviceId, frame)
          } catch (sendErr) {
            console.error('agent_leave notify failed (the leave itself already committed)', sendErr)
          }
        }
        // The owner of a room with another person leaving ends that room on
        // both sides (and withdraws an ask still waiting on either person).
        // A room with a contact on another journal: its owner leaving ends
        // it on both journals. Nobody else is in it here.
        if (room.agent_device_id === conn.deviceId && !hasParticipants(db, msg.room_id) && fedRoomsOf(db)?.onAgentLeft(msg.room_id, conn.deviceId)) break
        if (room.agent_device_id === conn.deviceId) {
          const hit = linkOfRoom(db, msg.room_id)
          if (hit?.side === 'owner' && LIVE_ROOM_STATES.includes(hit.link.state)) {
            const pending = ['awaiting_owner', 'awaiting_guest', 'starting'].includes(hit.link.state)
            endAndNotify(personCtx, hit.link.id, 'owner_agent', pending ? 'withdrawn' : 'left')
            if (!hasParticipants(db, msg.room_id)) break
          }
        }
        // Owner leave: the recorded owner has no convo_agents row, so
        // leaveConvo can never represent it — the room dissolves instead.
        // Gated on the convo actually being a ROOM (any convo_agents row,
        // any state): convo_upsert stamps agent_device_id on every
        // agent-created conversation, so without this a plain solo convo
        // that never had a participant would take the dissolve branch and
        // answer a bogus agent_leave with silent success instead of the
        // historical `not a joined participant` conflict below. State-
        // agnostic, so an already-dissolved room (all rows 'left') still
        // takes this branch and stays idempotent.
        if (room.agent_device_id === conn.deviceId && hasParticipants(db, msg.room_id)) {
          const { joined, pending } = leaveAllParticipants(db, msg.room_id)
          // Membership shrank to the owner alone. Only when someone was
          // actually joined: a repeat dissolve of an already-empty room must
          // stay a no-op on the event stream, not append a duplicate meta.
          if (joined.length > 0) fanParticipants(msg.room_id)
          // Everyone who was actually in the room hears the owner leave.
          for (const deviceId of joined) {
            notify(deviceId, {
              kind: 'invite', event: 'left', room_id: msg.room_id, from_device_id: conn.deviceId,
            })
          }
          // Pending rows the OTHER side initiated are join requests — either
          // already relayed ('invited') or still parked awaiting the user's
          // consent ('awaiting_user', never delivered to any agent socket).
          // Either way that peer is blocked waiting for an answer this
          // dissolve just made impossible, and neither the expiry sweep nor
          // the awaiting-TTL sweep can rescue it (the row is 'left', not
          // 'invited'/'awaiting_user' anymore). Close the loop with the same
          // synthetic-refusal frame both sweeps send — no from_device_id, so
          // the initiator's existing expiry/timeout handling fires
          // unchanged — only the reason differs ('left' vs 'expired'). Rows
          // the owner itself initiated need nothing: for an 'invited' row
          // the owner is the side waiting on the peer's answer, and for an
          // 'awaiting_user' row the owner is the side waiting on the user's
          // decision — either way it is the one leaving, so no notification
          // is owed (and for the parked case the target never even knew).
          for (const row of pending) {
            // A parked ask's tracker item closes as cancelled whoever
            // initiated it (an owner-initiated parked invite has an item
            // too); an already-answered row's item is closed and untouched.
            closeChatConsentItem({ db, hub }, msg.room_id, row.agent_device_id, { outcome: 'left' })
            if (row.initiator_device_id === conn.deviceId) continue
            notify(row.initiator_device_id, {
              kind: 'invite', event: 'answer', room_id: msg.room_id,
              peer_device_id: row.agent_device_id, accept: false, reason: 'left',
            })
          }
          break
        }
        if (!leaveConvo(db, { convoId: msg.room_id, agentDeviceId: conn.deviceId })) {
          return fail('conflict', 'not a joined participant')
        }
        // Same re-chip as the dissolve branch above, one departure at a time.
        fanParticipants(msg.room_id)
        // The guest agent leaving its twin ends the room with the other
        // person on both sides; the owner agent (the other user's) is told
        // by endAndNotify, which the notify below cannot reach.
        if (isGuestRoom(db, msg.room_id)) {
          const hit = linkOfRoom(db, msg.room_id)
          if (hit && LIVE_ROOM_STATES.includes(hit.link.state)) endAndNotify(personCtx, hit.link.id, 'guest_agent')
          break
        }
        if (isFedGuestRoom(db, msg.room_id)) {
          fedRoomsOf(db)?.onAgentLeft(msg.room_id, conn.deviceId)
          break
        }
        // A participant left. While other members are still joined the room
        // goes on, so the owner and every remaining member hear
        // `member_left` with the membership that remains, and nobody's room
        // ends. Bridges read `left` as "this room is over" (rooms began as
        // pairs), so it is kept for the last guest leaving, when the owner
        // is left alone. A bridge that predates `member_left` ignores the
        // event and keeps the room live, which is the right outcome for
        // it too. (No need to exclude the caller from the owner — a caller
        // that IS the owner has no convo_agents row to have been 'joined'
        // in, so leaveConvo above would have failed it into the conflict.)
        const remaining = joinedAgentIds(db, msg.room_id)
        if (remaining.length > 0) {
          const participants = participantIds(db, msg.room_id)
          for (const deviceId of participants) {
            if (deviceId === conn.deviceId) continue
            notify(deviceId, {
              kind: 'invite', event: 'member_left', room_id: msg.room_id, from_device_id: conn.deviceId, participants,
            })
          }
        } else if (room.agent_device_id != null) {
          notify(room.agent_device_id, {
            kind: 'invite', event: 'left', room_id: msg.room_id, from_device_id: conn.deviceId,
          })
        }
        break
      }
      case 'read_marker': {
        // null means "resolve server-side to the conversation head" (see
        // markRead); anything else must be a genuine non-negative seq.
        if (msg.up_to_seq != null && (!Number.isInteger(msg.up_to_seq) || msg.up_to_seq < 0)) {
          return fail('bad_request')
        }
        // Privacy gate (spec: agent visibility & privacy, final-review
        // finding): read_marker has no membership check at all, so an
        // ORDINARY agent could otherwise both mark-read into a private
        // room it has no standing in (fanning a read_marker event out into
        // it) AND use the distinct forbidden-vs-success outcome as an
        // existence oracle for the private device's rooms. Same exemption
        // as loadRoom's gate: a private caller, or an ordinary caller that
        // is a known participant (isKnownParticipant — initiated, actually
        // delivered, or joined), passes unfiltered. Must run BEFORE
        // markRead so a refused mark never appends an event or fans out.
        // The unknown-id path below throws inside markRead and lands in
        // this same fail('forbidden') via the outer catch — reusing it
        // here keeps the two paths byte-identical, not just similarly
        // shaped.
        // No agent marks a people chat or a per-chat agent's conversation
        // read: it would be an agent's write into them (src/people-chats.js).
        if (conn.kind === 'agent' && isPeopleChatAnySystem(db.prepare('SELECT system FROM conversations WHERE id=?').get(msg.convo_id)?.system)) {
          return fail('forbidden')
        }
        if (conn.kind === 'agent' && !isPrivateDevice(db, conn.deviceId)) {
          const room = db.prepare('SELECT owner_user_id, agent_device_id FROM conversations WHERE id=?').get(msg.convo_id)
          if (room && room.owner_user_id === conn.userId && room.agent_device_id != null
            && isPrivateDevice(db, room.agent_device_id) && !isKnownParticipant(db, msg.convo_id, conn.deviceId)) {
            return fail('forbidden')
          }
        }
        // Both kinds may advance the read marker: a client marking read for
        // itself, or an agent (bridge) marking read on behalf of its user —
        // e.g. after mirroring the user's own message into the journal, so
        // that mirrored round-trip doesn't inflate the unread badge. Sender
        // follows each connection's normal identity convention.
        const sender = conn.kind === 'agent' ? `agent:${conn.name}` : `user:${conn.username}`
        const r = markRead(db, conn.userId, msg.convo_id, msg.up_to_seq, sender)
        fanOut(journalFrame({
          seq: r.seq, convo_id: msg.convo_id, ts: r.ts,
          sender, type: 'read_marker',
          payload: { convo_id: msg.convo_id, up_to_seq: r.upToSeq },
        }))
        // Read state's legacy fallback (spec 2026-09-30 read state §3): a
        // client that doesn't report seen ranges yet has "seen" what it
        // marked read. A bridge's marker never counts — it mirrors the
        // user's own message, it doesn't mean the user looked.
        if (conn.kind === 'client') {
          legacyReadAsSeen(db, conn.userId, msg.convo_id, conn.deviceId, r.upToSeq)
          if (r.unreadMarkChange) sendUnreadMarkFrame(hub, conn.userId, [r.unreadMarkChange], r.unreadMarkAt)
        }
        break
      }
      case 'seen': {
        // What the user actually had on screen (spec 2026-09-30 read state):
        // client connections only, the owner's own conversations only. Not
        // journaled — seen state is not conversation content and must not
        // bump unread, the snippet or push. No reply. An empty `ranges`
        // registers the device as a range reporter (ending its legacy
        // read_marker fallback) without marking anything.
        if (conn.kind !== 'client') return fail('forbidden')
        if (typeof msg.convo_id !== 'string' || !msg.convo_id || msg.convo_id.length > CONVO_ID_MAX_CHARS) return fail('bad_request')
        const ranges = validRanges(msg.ranges)
        if (!ranges) return fail('bad_request')
        markDeviceUsesRanges(db, conn.deviceId)
        if (ranges.length === 0) break
        try {
          addSeenRanges(db, conn.userId, msg.convo_id, ranges)
        } catch (err) {
          if (err.message === 'not_found') return fail('forbidden')
          throw err
        }
        break
      }
      case 'item_seen': {
        // An item's detail was on screen: its body and its comments up to
        // `through_comment_at` (the newest rendered; 0 = none). Same rules as
        // `seen`.
        if (conn.kind !== 'client') return fail('forbidden')
        if (typeof msg.item_id !== 'string' || !msg.item_id || msg.item_id.length > 128) return fail('bad_request')
        const through = msg.through_comment_at ?? 0
        if (!Number.isInteger(through) || through < 0) return fail('bad_request')
        try {
          markItemSeen(db, conn.userId, msg.item_id, through)
        } catch (err) {
          if (err.message === 'not_found') return fail('forbidden')
          throw err
        }
        break
      }
      case 'item_taken': {
        // The owning bridge took the user's reply or tap on an item into the
        // turn it is running (items.js takeTurnRequest): the item stops
        // reading "queued behind the turn". The conversation's current
        // state is fanned again so an open item view re-reads the item, as
        // it does on any session_status for its conversation. Silent when
        // nothing changed: a stale or foreign frame is never an error.
        if (conn.kind !== 'agent') return fail('forbidden')
        const ids = [msg.convo_id, msg.item_id, msg.comment_id]
        if (!ids.every((v) => typeof v === 'string' && v && v.length <= 128)) return fail('bad_request')
        // The clear and its status event commit together: a failed append
        // leaves the ask in place for the bridge's re-send. Fanned out only
        // once both are stored.
        const status = { userId: conn.userId, convoId: msg.convo_id, sender: `agent:${conn.name}`, type: 'session_status', payload: { state: 'running' } }
        const r = db.transaction(() => {
          const cleared = takeTurnRequest(db, {
            userId: conn.userId, deviceId: conn.deviceId,
            convoId: msg.convo_id, itemId: msg.item_id, commentId: msg.comment_id,
          })
          return cleared ? append(db, status) : null
        }).immediate()
        if (r && !r.duplicate) {
          fanOut(journalFrame({ seq: r.seq, convo_id: status.convoId, ts: r.ts, sender: status.sender, type: status.type, payload: status.payload }), { prevSessionState: 'running' })
          if (r.unarchived) sendArchiveFrame(hub, conn.userId, [r.unarchived], r.ts)
        }
        break
      }
      case 'convo_upsert': {
        if (conn.kind !== 'agent') return fail('forbidden')
        // parent_convo_id is optional; when present it must be a non-empty
        // string within the id length cap (a parent row need not exist yet —
        // ordering between a child's upsert and its parent's is not guaranteed,
        // so a dangling reference is stored as-is). Only agent connections
        // reach here, but validate defensively like every other agent input.
        if (msg.parent_convo_id != null && (
          typeof msg.parent_convo_id !== 'string'
          || msg.parent_convo_id.length === 0
          || msg.parent_convo_id.length > CONVO_ID_MAX_CHARS
        )) {
          return fail('bad_request', 'bad parent_convo_id')
        }
        // session_outcome is optional and, unlike session_state, is not
        // enumerated here — only shape-checked. An omitted outcome leaves any
        // previously recorded one untouched (COALESCE in upsertConversation).
        if (msg.session_outcome != null && (
          typeof msg.session_outcome !== 'string'
          || msg.session_outcome.length === 0
          || msg.session_outcome.length > SESSION_OUTCOME_MAX_CHARS
        )) {
          return fail('bad_request', 'bad session_outcome')
        }
        // agent_kind is optional and shape-only, like session_outcome — an
        // omitted kind leaves any previously recorded one untouched (COALESCE in
        // upsertConversation).
        if (msg.agent_kind != null && (
          typeof msg.agent_kind !== 'string'
          || msg.agent_kind.length === 0
          || msg.agent_kind.length > AGENT_KIND_MAX_CHARS
        )) {
          return fail('bad_request', 'bad agent_kind')
        }
        // background_until (optional): the epoch ms until which the agent's
        // background work keeps a waiting session showing as working. A
        // positive integer or absent; null and anything else are bad. Kept
        // only with 'waiting' (append), and never more than
        // BACKGROUND_LEASE_MAX_MS ahead, so no frame can pin it for long.
        if ('background_until' in msg && !(Number.isSafeInteger(msg.background_until) && msg.background_until > 0)) {
          return fail('bad_request', 'bad background_until')
        }
        // silent (optional): the status event this frame makes is
        // bookkeeping (a lease change, the end of a turn nobody asked for):
        // it carries the silent marker, so it never pushes or alerts.
        if ('silent' in msg && typeof msg.silent !== 'boolean') {
          return fail('bad_request', 'bad silent')
        }
        if (msg.summary != null && (typeof msg.summary !== 'string' || msg.summary.length > SUMMARY_MAX_CHARS)) {
          return fail('bad_request', 'bad summary')
        }
        // repo (spec 2026-09-23 tracker web/teams): absent = unchanged,
        // null = clear, string = canonical host/org/name from the bridge's
        // remote normalisation. Shape-checked here; upsertConversation
        // re-validates and would throw, so a bad string never reaches SQL.
        if (msg.repo !== undefined && msg.repo !== null && (
          typeof msg.repo !== 'string' || msg.repo.length > REPO_MAX || !parseRepo(msg.repo)
        )) {
          return fail('bad_request', 'bad repo')
        }
        // Room-upsert ownership gate (fix: convo_upsert takeover bypass). A
        // conversation with at least one convo_agents row (any state) is a
        // "room" — once participants have been drawn into its lifecycle,
        // ONLY the recorded owner may upsert it at all, joined guests and
        // uninvited strangers alike (a guest upsert would otherwise flap
        // session_state/title/summary the creator owns, or worse — with the
        // old code — become the recorded owner itself and cut the real
        // owner out of fan-out). A participant-less conversation keeps the
        // pre-existing last-writer-wins takeover (a re-paired bridge with a
        // new device id reclaiming its own sessions), and a conversation
        // with no recorded owner (legacy NULL rows) stays writable by
        // anyone. See docs/protocol.md "Agent delivery scoping". Scoped to
        // this user's own conversations: a foreign convo id must fall
        // through to upsertConversation's generic not-authorized rejection,
        // not this room-specific detail (which would tell another user's
        // agent that the id exists and is a populated room).
        const existingRoom = db.prepare('SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?').get(msg.convo_id, conn.userId)
        if (existingRoom && existingRoom.agent_device_id != null && existingRoom.agent_device_id !== conn.deviceId) {
          if (hasParticipants(db, msg.convo_id)) return fail('forbidden', 'only the room owner may upsert a room')
          // Private-owner takeover guard (spec: agent visibility & privacy,
          // final-review finding). A participant-less conversation normally
          // keeps the old last-writer-wins takeover (a re-paired bridge with
          // a new device id reclaiming its own sessions) — but when the
          // EXISTING owner is a private device, an ordinary caller must not
          // be able to silently reassign ownership of a conversation it has
          // no standing to touch. Reuses the exact same forbidden shape the
          // populated-room gate above already returns: that oracle class
          // (forbidden for something you can't touch, vs. a fresh id simply
          // creating) is an accepted trade-off there and is not a new one
          // here. A private caller is exempt (invisible, not blinded, same
          // rule as every other surface); the caller being the current
          // owner can't reach this branch at all (the outer condition above
          // already requires agent_device_id !== conn.deviceId).
          if (isPrivateDevice(db, existingRoom.agent_device_id) && !isPrivateDevice(db, conn.deviceId)) {
            return fail('forbidden', 'only the room owner may upsert a room')
          }
          // Coordinator takeover guard. The Coordinator's authority (consent
          // answers, session control, routines) follows the device recorded
          // on the conversation the user designated, so no other device may
          // take that conversation over while its owner still exists — not
          // even a private one. A re-paired Coordinator bridge gets it back
          // once the old device is revoked, or the user designates a new one.
          if (getCoordinatorConvoId(db, conn.userId) === msg.convo_id &&
              db.prepare('SELECT 1 FROM devices WHERE id=?').get(existingRoom.agent_device_id)) {
            return fail('forbidden', 'only the room owner may upsert a room')
          }
        }
        const privateTakeover = existingRoom && existingRoom.agent_device_id !== conn.deviceId && isPrivateDevice(db, conn.deviceId)
        const sharesBefore = privateTakeover ? snapshotMissionShares(db, db.prepare(`SELECT m.id FROM missions m
          LEFT JOIN projects p ON p.id = m.project_id
          WHERE m.user_id = @user AND (m.origin_convo_id = @convo OR p.origin_convo_id = @convo)
            AND ${missionHasShareSql('m')}`).all({ user: conn.userId, convo: msg.convo_id }).map(({ id }) => id)) : null
        const convo = upsertConversation(db, {
          id: msg.convo_id, ownerUserId: conn.userId,
          title: msg.title, sessionState: msg.session_state,
          agentDeviceId: conn.deviceId,
          parentConvoId: msg.parent_convo_id ?? null,
          sessionOutcome: msg.session_outcome ?? null,
          summary: msg.summary ?? null,
          agentKind: msg.agent_kind ?? null,
          kind: msg.kind,
          repo: msg.repo,
        })
        if (sharesBefore?.size) publishMissionShareDiff({ db, hub }, sharesBefore)
        // A framing box taking over the user's Coordinator conversation (a
        // re-paired bridge reclaiming it) makes it live without a hello of
        // its own after: the integration items waiting for one go to it now
        // (src/integration-owner.js). Nothing when it is not live.
        if (getCoordinatorConvoId(db, conn.userId) === msg.convo_id) {
          try {
            deliverReleased({ db, hub, waker }, coordinatorBoxSaidHello(db, conn.userId, conn.deviceId))
          } catch (err) {
            console.error('convo_upsert: releasing pending integration items failed', err)
          }
        }
        // A spawned child's first published title carries the session short
        // its spawn room's title has been waiting for (the room is minted
        // before the child exists). One indexed lookup for every titled
        // upsert; a retitle only when this convo is a started spawn's child
        // and the computed title actually changed. Best-effort: the child's
        // own upsert must land whatever happens to the room.
        if (msg.title != null) {
          try {
            refreshSpawnRoomTitle(db, hub, msg.convo_id)
          } catch (err) {
            console.error('convo_upsert: spawn room retitle failed', err)
          }
        }
        // Pinned desk chats: a new session on a pinned desk's box may be its
        // replacement — send the apps a fresh pin list carrying the "move pin
        // here?" hint. On creation and retitles only (the hint shows the
        // title); best-effort, the upsert itself has landed.
        if ((convo.prevSessionState === undefined || convo.metaChanged) && convo.parent_convo_id == null) {
          try {
            if (isSuccessorOfAPin(db, conn.userId, conn.deviceId, msg.convo_id)) sendPinsFrame(db, hub, conn.userId)
          } catch (err) {
            console.error('convo_upsert: pins hint failed', err)
          }
        }
        if (msg.session_state) {
          // prevSessionState is upsertConversation's read of the row BEFORE
          // this update — an in-memory hint only, so push.js can tell a
          // turn-finished transition (running -> waiting/done) from a
          // teardown of an already-idle session (waiting -> done). Never
          // stored or broadcast.
          appendAndFan({
            userId: conn.userId, convoId: msg.convo_id,
            sender: `agent:${conn.name}`, type: 'session_status',
            // session_outcome rides the status event so a live client learns
            // the terminal outcome without waiting for its next /snapshot.
            // Read back from the stored row rather than the frame, so the
            // event agrees with the snapshot even on a state-only upsert of a
            // conversation that already resolved. The key is omitted entirely
            // when there is no outcome, leaving every existing conversation's
            // payload byte-identical to before.
            // background_until and silent ride it the same way, only when
            // set: the lease on a waiting status (append stores it with the
            // event), and the silent marker that keeps bookkeeping from
            // reading as a turn finishing (push.js classify).
            payload: {
              state: msg.session_state,
              ...(convo.session_outcome ? { session_outcome: convo.session_outcome } : {}),
              ...(msg.session_state === 'waiting' && msg.background_until
                ? { background_until: Math.min(msg.background_until, Date.now() + BACKGROUND_LEASE_MAX_MS) }
                : {}),
              ...(msg.silent === true ? { silent: true } : {}),
            },
            pushHint: { prevSessionState: convo.prevSessionState },
          })
        }
        // Other devices learn renames live instead of only via /snapshot.
        // A reassignment is metadata too, even without a title. First
        // assignment needs no event of its own.
        // No event on an unchanged upsert or state-only update.
        if (convo.metaChanged || convo.kindChanged || convo.deviceChanged) {
          appendAndFan({
            userId: conn.userId, convoId: msg.convo_id,
            sender: `agent:${conn.name}`, type: 'convo_meta',
            // agent_device_id rides the meta event so a live client can show
            // which box owns a conversation the moment it appears, without
            // waiting for the next /snapshot. Use the recorded owner,
            // including when a guest upserts a shared room.
            // auto_title: the bridge's own title, which `title` replaces
            // with the mission's name while the session is on one
            // (src/convo-title.js) — apps can show it as a second line.
            payload: {
              title: convo.title,
              auto_title: convo.auto_title ?? null,
              parent_convo_id: convo.parent_convo_id ?? null,
              agent_device_id: convo.agent_device_id,
              ...(convo.deviceChanged ? { agent_device_name: convo.agent_device_name } : {}),
              // agent_kind rides the meta event so a live client marks a new
              // codex/claude conversation the moment it appears, without waiting
              // for the next /snapshot. Read back from the stored row (like
              // session_outcome on session_status) so it agrees with the
              // snapshot; omitted-null when the bridge sent no kind.
              agent_kind: convo.agent_kind ?? null,
              kind: convo.kind ?? null,
              repo: convo.repo ?? null,
              ...(convo.people_chat_session ? { people_chat_session: convo.people_chat_session } : {}),
            },
          })
        }
        // A changed summary is client-only live state: no journal event, no
        // last_seq movement, no replay. Catch-up is /snapshot's summary and
        // summary_updated_at.
        if (convo.summaryChanged) {
          try {
            hub.sendToClients(conn.userId, { kind: 'summary', convo_id: msg.convo_id, summary: convo.summary, summary_updated_at: convo.summary_updated_at })
          } catch (err) { console.error('summary: live frame failed (saved)', err) }
        }
        break
      }
      case 'publish': {
        if (conn.kind !== 'agent') return fail('forbidden')
        if (typeof msg.type !== 'string' || !AGENT_PUBLISH_TYPES.has(msg.type) || typeof msg.payload !== 'object' || msg.payload === null) return fail('bad_request')
        // The agent_chat consent card is minted only by the server's own
        // agent_invite/agent_join park path, which sanitises from_name/
        // topic/justification before append. A bare publish never runs that
        // sanitiser, so letting one through here would let any agent forge
        // an unsanitised, impersonating consent card into a room it manages.
        if (isClientOnlyEvent(msg.type, msg.payload)) return fail('bad_request', 'agent_chat consent cards are server-minted only')
        // finalize composes `fin:<ref>` idem keys internally — a raw publish
        // must not be able to collide with (or forge) one of those.
        if (typeof msg.idem_key === 'string' && msg.idem_key.startsWith('fin:')) {
          return fail('bad_request', 'idem_key prefix fin: is reserved')
        }
        const replyKey = settledReplyKey(msg)
        if (replyKey && conn.settledReplies?.has(replyKey)) break
        // Wrong-conversation tightening (spec: agent chat phase 2): an agent
        // device writes only into conversations it manages or has joined.
        // append() would reject a cross-USER convo anyway; this closes the
        // same-user cross-DEVICE hole with an explicit error frame.
        if (!authorizeAgentWrite(db, conn.userId, conn.deviceId, msg.convo_id)) {
          return fail('forbidden', 'not a participant of this conversation')
        }
        const publishRefusal = roomFileRefusal(msg.type, msg.convo_id)
        if (publishRefusal) return fail('bad_request', publishRefusal)
        const idemKey = msg.idem_key ? `agent:${conn.deviceId}:${msg.idem_key}` : null
        const messageRefusal = roomMessageRefusal(msg.type, idemKey)
        if (messageRefusal) return refuseRoomMessage(messageRefusal)
        const publishArgs = {
          userId: conn.userId, convoId: msg.convo_id,
          sender: `agent:${conn.name}`, type: msg.type, payload: msg.payload,
          blobRef: publishBlobRef(msg.type, msg),
          idemKey,
        }
        const published = appendAndFan(publishArgs)
        copyOut(publishArgs, published)
        // A room message names the session that wrote it and that session's
        // turn causes: kept when the Coordinator wrote it, or reached the
        // turn that did (src/cause-hops.js). Never fatal to the publish.
        if (!published.duplicate && ROOM_WAKE_PUBLISH_TYPES.has(msg.type) && msg.from_convo_id != null) {
          try {
            recordRoomPublish(db, { userId: conn.userId, deviceId: conn.deviceId, roomId: msg.convo_id, seq: published.seq, msg })
          } catch (err) {
            console.error(`publish: recording a room hop failed: ${err?.message || err}`)
          }
        }
        // The bridge's cancel of a queued item reply: the reply never reached
        // the agent, so no agent may read it any other way either. After the
        // append, so it runs only once the release itself is on record. A
        // republished release runs it again, a no-op once it is done; one that
        // failed is not remembered, so a repeat on this socket tries again.
        if (msg.type === 'prompt_reply') {
          try {
            const withdrawn = withdrawForQueuedCancel(db, { userId: conn.userId, deviceId: conn.deviceId, convoId: msg.convo_id, sender: publishArgs.sender, payload: msg.payload })
            // A shared mission's grantees lose its words too.
            const it = withdrawn && db.prepare('SELECT i.id, i.mission_id, i.consent, i.private FROM item_comments c JOIN items i ON i.id = c.item_id WHERE c.id=?').get(withdrawn)
            if (it?.mission_id && it.consent == null && !it.private) notifyGrantees({ db, hub }, it.mission_id, 'item', it.id)
            if (replyKey) rememberSettledReply(conn, replyKey)
          } catch (err) {
            console.error('ws: withdrawing a cancelled item reply failed', err)
          }
        }
        // After the append (which authorized the write): a message into a
        // room should also start any joined peer whose box is asleep. The
        // writer's own box is awake by definition. Additive, like the
        // client `send` path above — the publish is already answered.
        if (ROOM_WAKE_PUBLISH_TYPES.has(msg.type)) wakeConvoAgent(msg.convo_id, { exceptDeviceId: conn.deviceId })
        break
      }
      case 'stream': {
        if (conn.kind !== 'agent') return fail('forbidden')
        // Ownership check, matching every other agent write path (activity/
        // status/stream_append all call authorizeAgentWrite()). Previously omitted here
        // on the theory that sendEphemeral's own user-scoping made it inert —
        // but that only bounds the blast radius to the agent's own user; within
        // that user, a bridge could still spoof a live text overlay into a
        // conversation it does not own. Fail closed instead, uniformly.
        if (!authorizeAgentWrite(db, conn.userId, conn.deviceId, msg.convo_id)) return fail('forbidden')
        // Overlay text is bounded by the 1 MiB WS frame cap and is never
        // retained (transient, latest-wins in the coalescer), so no separate
        // byte cap is needed — but reject a non-string text/replace_text rather
        // than forwarding a mistyped frame verbatim to viewers.
        if (msg.text != null && typeof msg.text !== 'string') return fail('bad_request')
        if (msg.replace_text != null && typeof msg.replace_text !== 'string') return fail('bad_request')
        hub.sendEphemeral(conn.userId, msg.convo_id, {
          kind: 'ephemeral', convo_id: msg.convo_id, message_ref: msg.message_ref,
          text: msg.text, replace_text: msg.replace_text,
        }, () => agentTargetsFor(db, msg.convo_id))
        break
      }
      case 'stream_append': {
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!authorizeAgentWrite(db, conn.userId, conn.deviceId, msg.convo_id)) return fail('forbidden')
        if (typeof msg.message_ref !== 'string' || !msg.message_ref) return fail('bad_request')
        if (typeof msg.chunk !== 'string' || !Number.isInteger(msg.offset) || msg.offset < 0) return fail('bad_request')
        const r = toolStreams.append({
          userId: conn.userId, convoId: msg.convo_id, ref: msg.message_ref,
          offset: msg.offset, chunk: msg.chunk, meta: msg.meta,
          // Tag the buffer with this producer connection so a producer
          // disconnect (ws 'close' above) can cascade-close exactly the streams
          // it opened, emitting the terminal end{disconnected} frame.
          producer: conn,
        })
        if (r.status === 'need_meta') return fail('bad_request', 'meta required on buffer-creating frame')
        if (r.status === 'resync') {
          conn.ws.send(JSON.stringify({
            kind: 'control', op: 'stream_resync',
            convo_id: msg.convo_id, message_ref: msg.message_ref, have: r.have,
          }))
          break
        }
        if (r.status === 'duplicate') break
        for (const ev of r.evicted) notifyStale(db, hub, ev)
        hub.sendEphemeral(conn.userId, msg.convo_id, {
          kind: 'ephemeral', convo_id: msg.convo_id, message_ref: msg.message_ref,
          tool_stream: { event: 'append', offset: r.offset, chunk: r.accepted },
        }, () => agentTargetsFor(db, msg.convo_id))
        break
      }
      case 'activity': {
        // Same ownership stance as every other agent write path (append/
        // markRead/upsertConversation): missing or not-owned fails closed as
        // forbidden. Unlike those, this never touches the journal — it's
        // purely a hub.sendEphemeral fan-out, same delivery path as stream
        // (viewing-scoped, coalesced, never throws on a dead/slow socket).
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!ACTIVITY_STATES.has(msg.state)) return fail('bad_request')
        if (!authorizeAgentWrite(db, conn.userId, conn.deviceId, msg.convo_id)) return fail('forbidden')
        const detail = typeof msg.detail === 'string' ? msg.detail.slice(0, ACTIVITY_DETAIL_MAX_CHARS) : undefined
        // Cached for the catch-up on `viewing`; idle is the absence of an
        // entry. Remembered per agent connection so its close can clear it.
        if (msg.state === 'idle') {
          activityCache.delete(conn.userId, msg.convo_id)
          conn._activityConvos?.delete(msg.convo_id)
        }
        else {
          const entry = { state: msg.state, detail }
          activityCache.set(conn.userId, msg.convo_id, entry)
          ;(conn._activityConvos ??= new Map()).set(msg.convo_id, entry)
        }
        hub.sendEphemeral(conn.userId, msg.convo_id, {
          kind: 'ephemeral', convo_id: msg.convo_id,
          activity: { state: msg.state, detail },
        }, () => agentTargetsFor(db, msg.convo_id))
        break
      }
      case 'usage_tokens': {
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!recordUsageTokens(db, { userId: conn.userId, deviceId: conn.deviceId, frame: msg })) return fail('bad_request')
        break
      }
      case 'integrations_report': {
        if (conn.kind !== 'agent') return fail('forbidden')
        const report = sanitizeIntegrationsReport(msg)
        if (!report) return fail('bad_request')
        const reported_at = Date.now()
        if (storeBoxIntegrations(db, conn.userId, conn.deviceId, report, reported_at)) {
          hub.sendToClients(conn.userId, { kind: 'box_integrations', device_id: conn.deviceId, reported_at, ...report })
        }
        break
      }
      case 'box_status': {
        // A bridge's report about its OWN box (spec: 2026-09-21 "usage and
        // allowances live in the journal"): activity, usage limits, disk,
        // account. Persisted per device so every client — including one
        // that has never talked to this box, and while the box is asleep —
        // sees its last known state from /devices and /roster; fanned live
        // to the user's client sockets so an open picker updates. Not a
        // conversation event: nothing is appended or replayed. Same
        // sanitisers as the recent_folders capacity blocks, so a bridge
        // sends the one payload for both.
        if (conn.kind !== 'agent') return fail('forbidden')
        // `locked` (the box's locked mode) rides here too, kept on the
        // device row apart from the report: a report without it leaves it,
        // a malformed one is ignored. A valid `locked` alone is a report;
        // a frame with nothing valid in it is the bad_request it always was.
        const lockedOk = applyLocked()
        const status = sanitizeBoxStatus(msg)
        if (!status && lockedOk) break
        if (!status) return fail('bad_request', 'no valid status block')
        const reportedAt = Date.now()
        // A report carrying only `vitals` (the bridge's frequent load sample)
        // refreshes that block and keeps the stored usage, activity and disk
        // blocks and the stored reported_at (the vitals carry their own
        // sampled_at_ms, so older limits do not look freshly reported); the
        // clients get the merged row, since they replace the whole box row on
        // each box_status frame. Any other report replaces the row as before.
        let fan = { reported_at: reportedAt, ...status }
        if (Object.keys(status).every((k) => k === 'vitals')) {
          const prior = getDeviceStatus(db, conn.userId, conn.deviceId)
          mergeDeviceStatus(db, { userId: conn.userId, deviceId: conn.deviceId, status, reportedAt: prior ? prior.reported_at : reportedAt })
          fan = getDeviceStatus(db, conn.userId, conn.deviceId) || fan
        } else upsertDeviceStatus(db, { userId: conn.userId, deviceId: conn.deviceId, status, reportedAt })
        // The same reading, filed in the usage history (best effort: a
        // failed write must not cost the live report).
        try { recordBoxUsage(db, { userId: conn.userId, deviceId: conn.deviceId, status, now: reportedAt }) }
        catch (e) { console.warn(`box_status: usage history write failed: ${e.message}`) }
        try { reconcileBoxLoginNotices({ db, hub, pushPipeline }, { userId: conn.userId, deviceId: conn.deviceId, logins: status.logins }) }
        catch { console.warn('box_status: login notice update failed') }
        hub.sendToClients(conn.userId, { kind: 'box_status', device_id: conn.deviceId, ...fan })
        break
      }
      case 'session_control': {
        // Coordinator session control (src/session-control.js): validate,
        // prove the caller is the Coordinator, resolve the target's box,
        // ack, then — off this socket's message loop, because a wake can
        // take minutes — wake, issue the journal-originated RPC and relay
        // the reply to every socket of the caller's device. Not a room op,
        // not counted against the pending-ask cap: nothing awaits the user.
        if (conn.kind !== 'agent') return fail('forbidden')
        if (!conn.registered) return fail('not_ready')
        const v = validateSessionControl(msg)
        const failRpc = (code, detail, extra = {}) => conn.ws.send(JSON.stringify(
          { kind: 'control', op: 'error', code, ref: msg.op, ...(v.rid ? { request_id: v.rid } : {}), ...(detail ? { detail } : {}), ...extra }))
        if (!v.ok) return failRpc(v.code, v.detail)
        // When the request arrived: a carry-on to a user-only box rests on
        // a user event recent at this moment (and again after a wake).
        const arrivedAt = Date.now()
        const auth = authorizeSessionControl(db, conn, msg, { causes: v.causes, now: arrivedAt })
        if (auth.code) return failRpc(auth.code, auth.detail, { ...(auth.since != null ? { since: auth.since } : {}), ...(auth.why ? { why: auth.why } : {}) })
        const { target } = auth
        // Each op parks a wake waiter (minutes) and a broker entry; bound
        // them per connection so a looping Coordinator cannot stack them.
        if ((conn._sessionControlInflight || 0) >= SESSION_CONTROL_MAX_INFLIGHT) return failRpc('conflict', 'too many session_control requests in flight')
        const online = hub.connsOf(conn.userId).some((c) => c.deviceId === target.device_id && c.ws.readyState === 1)
        const waking = !online && wakeIfOffline(target.device_id)
        if (!online && !waking) return failRpc('agent_unreachable')
        conn.ws.send(JSON.stringify({ kind: 'session_control', event: 'sent', request_id: v.rid, ...(waking ? { target_waking: true } : {}) }))
        // The security log's coordinator_carry_on is recorded below, once the
        // carry-on has actually gone to the box: a refusal after the wait
        // sends nothing and records nothing.
        const recordCarryOnEvent = () => {
          if (v.params.action === 'carry_on') securityLog.record(conn.userId, 'coordinator_carry_on', { deviceId: conn.deviceId, target: convoTarget(msg.target_convo_id), decidedBy: 'coordinator' })
        }
        const fromName = sanitizePeerText(db.prepare('SELECT name FROM devices WHERE id=?').get(conn.deviceId)?.name || '', PEER_NAME_CAP) || 'coordinator'
        const params = { ...v.params, from_convo_id: msg.from_convo_id, from_name: fromName }
        // A carry-on is recorded before it is relayed, so the target's turn
        // can name it (src/cause-hops.js): an ask that turn makes is then
        // held to the Coordinator's own-ask rule. Without the record the
        // target stamps a bare carry_on, which that rule refuses.
        if (v.params.action === 'carry_on') {
          try {
            params.carry_on_id = recordCarryOn(db, { userId: conn.userId, fromConvoId: msg.from_convo_id, targetConvoId: msg.target_convo_id, causes: v.causes })
          } catch (err) {
            console.error(`session_control: recording a carry-on failed: ${err?.message || err}`)
          }
        }
        const rid = v.rid
        conn._sessionControlInflight = (conn._sessionControlInflight || 0) + 1
        void (async () => {
          let frame
          try {
            if (waking && spawnWakeWaitMs > 0) await hub.waitForDevice(conn.userId, target.device_id, spawnWakeWaitMs)
            // Locked, or the box protected, while it was being woken:
            // nothing is sent. Nor is a carry-on to a box that is user-only
            // now (made so meanwhile, or all along) unless its causes still
            // resolve to the user's own message or tap. The age of that
            // event is measured from when the request arrived, not from
            // now: the wake can take minutes, and the user's word was
            // recent when the Coordinator acted on it.
            const refusal = isPanicLocked(db, conn.userId) ? ACCOUNT_LOCKED
              : isProtectedDevice(db, conn.userId, target.device_id) ? 'protected_device'
                : carryOnUserOnlyRefused(db, conn, { deviceId: target.device_id, action: v.params.action, fromConvoId: msg.from_convo_id, causes: v.causes, at: arrivedAt }) ? 'user_only' : null
            let r
            if (refusal) r = { ok: false, error: { code: 'forbidden', detail: refusal } }
            else {
              // broker.issue hands the frame to the box's live socket at once
              // (none: agent_unreachable); recorded when it went.
              const live = hub.connsOf(conn.userId).some((c) => c.deviceId === target.device_id && c.ws.readyState === 1)
              const issued = broker.issue(hub, conn.userId, target.device_id, 'session_control', params, { timeoutMs: sessionControlTimeoutMs })
              if (live) recordCarryOnEvent()
              r = await issued
            }
            frame = sessionControlResultFrame(rid, r, refusal === 'user_only' ? WHY_CARRY_ON_USER_ONLY : null)
          } catch (err) {
            console.error(`session_control: ${err?.message || err}`)
            frame = sessionControlResultFrame(rid, { ok: false, error: { code: 'internal' } })
          } finally {
            conn._sessionControlInflight = Math.max(0, (conn._sessionControlInflight || 1) - 1)
          }
          hub.sendToDevice(conn.userId, conn.deviceId, frame)
        })()
        break
      }
      case 'status': {
        // Same ownership stance and delivery path as `activity`, with one
        // difference: the last status per convo is cached (bounded, memory
        // only) and replayed on `viewing`, so a client opening a convo gets
        // a populated header immediately instead of waiting for the next
        // turn end. The payload is opaque to the server — validated only as
        // a size-capped object, so the bridge can evolve the shape without
        // a server deploy.
        if (conn.kind !== 'agent') return fail('forbidden')
        // The box's locked mode, as on box_status: about the device, not the
        // conversation, so applied whatever the rest of the frame says.
        applyLocked()
        if (typeof msg.status !== 'object' || msg.status === null) return fail('bad_request')
        if (!authorizeAgentWrite(db, conn.userId, conn.deviceId, msg.convo_id)) return fail('forbidden')
        let encoded
        try { encoded = JSON.stringify(msg.status) } catch { return fail('bad_request') }
        if (Buffer.byteLength(encoded, 'utf8') > STATUS_MAX_BYTES) return fail('bad_request', 'status too large')
        statusCache.set(conn.userId, msg.convo_id, msg.status)
        // Persist the roster subset (spec 2026-09-29 coordinator session
        // control §1, src/convo-status.js). Best effort and never fatal to
        // the op: the conversation can vanish between the ownership check
        // and this write (FK), and a failed persist must not cost the live
        // header fan-out below.
        const reportedAt = Date.now()
        const persisted = sanitizeConvoStatus(msg.status, reportedAt)
        if (persisted) {
          try { upsertConvoStatus(db, { userId: conn.userId, convoId: msg.convo_id, status: persisted, reportedAt }) }
          catch (e) { console.warn(`status: persist failed for ${msg.convo_id}: ${e.message}`) }
          // Codex's weekly meters, for a box whose box_status carries none
          // (older bridges): see recordSessionUsage.
          try { recordSessionUsage(db, { userId: conn.userId, deviceId: conn.deviceId, status: persisted, now: reportedAt }) }
          catch (e) { console.warn(`status: usage history write failed: ${e.message}`) }
        }
        hub.sendEphemeral(conn.userId, msg.convo_id, {
          kind: 'ephemeral', convo_id: msg.convo_id, status: msg.status,
        }, () => agentTargetsFor(db, msg.convo_id))
        break
      }
      case 'finalize': {
        if (conn.kind !== 'agent') return fail('forbidden')
        // finalize's type is raw agent input just like publish's — without
        // the same whitelist it would be a bypass route for forging
        // server-generated types (session_status/read_marker/convo_meta).
        const type = msg.type || 'text'
        if (!AGENT_PUBLISH_TYPES.has(type)) return fail('bad_request')
        if (typeof msg.payload !== 'object' || msg.payload === null) return fail('bad_request')
        // Same server-only-mint rule as publish — see the comment there.
        if (isClientOnlyEvent(type, msg.payload)) return fail('bad_request', 'agent_chat consent cards are server-minted only')
        // Wrong-conversation tightening (spec: agent chat phase 2): an agent
        // device writes only into conversations it manages or has joined.
        // append() would reject a cross-USER convo anyway; this closes the
        // same-user cross-DEVICE hole with an explicit error frame.
        if (!authorizeAgentWrite(db, conn.userId, conn.deviceId, msg.convo_id)) {
          return fail('forbidden', 'not a participant of this conversation')
        }
        const finalizeRefusal = roomFileRefusal(type, msg.convo_id)
        if (finalizeRefusal) return fail('bad_request', finalizeRefusal)
        appendAndFan({
          userId: conn.userId, convoId: msg.convo_id,
          sender: `agent:${conn.name}`, type, payload: msg.payload,
          blobRef: publishBlobRef(type, msg),
          idemKey: `agent:${conn.deviceId}:fin:${msg.message_ref}`,
        })
        // Normal end-of-stream for a live tool-output overlay: the durable
        // event above retires the client's view (same message_ref in its
        // payload), so the buffer can go — no 'end' ephemeral needed. A no-op
        // for every finalize that never streamed.
        toolStreams.free(msg.convo_id, msg.message_ref)
        break
      }
      default:
        break
    }
  } catch (e) {
    if (/not authorized/.test(e.message)) return fail('forbidden')
    throw e
  }
}

export { journalFrame }
