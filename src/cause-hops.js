// Asks the Coordinator had another session make. The guard on the
// Coordinator's own asks (src/consent-own-ask.js) holds an ask it made from
// its own conversation to a root the journal can vouch for. Without more, a
// Coordinator steered by an injected turn could step around it: tell another
// session to make the ask — by a carry-on (session_control) or a message in
// a room they share — and then approve that ask as "another agent's", which
// has no cause check. This module keeps what the journal needs to see such a
// relay, and resolveRelayedAsk holds an ask that came out of one to exactly
// the rule the Coordinator's own asks meet.
//
// Two kinds of HOP are recorded, both written by the journal itself at the
// moment it relays or stores the thing, never on a bridge's later say-so:
//  - every carry-on the Coordinator sends (`carry_on:<id>`): who sent it, to
//    which session, and the causes of the Coordinator's turn that sent it.
//    The target bridge is handed the id (`carry_on_id`) and names it as the
//    ref of the turn's `carry_on` cause;
//  - every room message the Coordinator posts (`room:<room>@<seq>`), with the
//    causes of the turn that posted it; and every room message ANOTHER
//    session posts in a turn that a Coordinator hop reached, with the keys of
//    the Coordinator hops behind it (its ORIGINS) — so a relay several hops
//    long (the Coordinator → session A → session B) still leads back to the
//    Coordinator, however many plain messages the chain passed through.
//  - every spawn the Coordinator asked for, once it has started
//    (`spawn:<id>`): the child conversation it started and the causes of
//    the Coordinator's turn that asked for it — the child's opening turn is
//    the task the Coordinator wrote. The child's bridge names the spawn on
//    that turn (`other`, ref `spawned:<id>`, the id relayed with the start
//    RPC). A spawn asked for by a session a Coordinator hop reached is kept
//    the same way with the origins behind it, so a spawn chain still leads
//    back.
// Room messages and spawns no Coordinator hop reached are not recorded at
// all: asks born of them are answered exactly as before.
//
// An ask's origins (originsOf) are the Coordinator hops its causes reach:
// a carry-on issued to the asking conversation, the Coordinator's or a relay
// row's messages in a room the asking conversation is in, and, through a
// spawn outcome, the causes of that conversation's own earlier ask. A cause
// that claims a Coordinator hop the journal cannot check — a carry-on with no
// usable ref, or one issued to another session; a room it is not in — is
// UNCHECKABLE: it can only make the ask stricter, never let it through. A
// room cause with no seq stands for every recorded message of that room in
// the 48 h before the ask, and each of them must resolve. A same-bridge room
// (no seqs) cites its message as `room:<room id>#<idem>`, the idem_key its
// bridge published it with (src/room-cite.js): the journal looks the message
// up under the citing conversation's device and, once it has a seq, reads the
// cite exactly as `room:<room id>@<seq>`, bar membership (same-bridge rooms
// have no participant rows, so reachedRoom decides, as for a bare cite). An
// idem that names no message reads as the bare cite of its room. This is no
// looser than before: a bridge can already cite any one message by seq; the
// idem form only lets a same-bridge room name its message precisely.
//
// Two things can hide a hop without claiming one: a walk cut short (a list
// the bridge truncated, a spawn chain past the depth limit, too many
// lookups), and a turn whose causes say nothing of where it came from (none
// at all, or only a reminder, a handoff or `other`, as when the harness
// starts a turn by itself). Neither can be told apart from an ordinary turn,
// so they count as UNCHECKABLE only for a session the Coordinator reached in
// the last 48 h (a carry-on sent to it, a relay it posted, a Coordinator hop
// in a room it is in), or when the walk had already found a hop. Every
// other session's asks are answered as before.
//
// The causes are peer data, as everywhere: a ref is only ever parsed, and
// every claim in it is looked up again, scoped to the asking user.
import { randomBytes } from 'node:crypto'
import { normalizeCauses, parseCauses, causesFromFrame } from './ask-causes.js'
import { resolveAskCause, isIntegrationItemCause, CAUSE_CHAIN_MAX_DEPTH, FUTURE_SLACK_MS, SELF_APPROVAL_USER_WINDOW_MS } from './ask-cause.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { participantConvoIds } from './participants.js'
import { getSpawn } from './spawns.js'
import { IDEM_ROOM_REF_RE, seqOfIdemCite } from './room-cite.js'

// How long a hop is kept. Far past every root window (48 h): a hop older
// than that can never lead to a root that still counts, and keeping it this
// long means a late delivery still finds the record rather than reading as
// a plain message.
export const HOP_TTL_MS = 14 * 24 * 60 * 60 * 1000
// Distinct Coordinator hops one ask may trace back to before it is refused
// as unchecked rather than resolved one by one.
export const ORIGINS_MAX = 8
// Lookups in one originsOf walk.
const ORIGIN_LOOKUPS_MAX = 32
// Recorded messages one room cause's span may hold (a read of a room takes
// in up to 200 messages). Many of them are relays that lead back to the same
// Coordinator hop, so this bounds the read, not the origins (ORIGINS_MAX
// counts those).
const ROOM_SPAN_ROWS_MAX = 200
// Rooms with recent hops checked for a session's membership; past it, the
// session counts as reached.
export const TOUCHED_ROOMS_MAX = 32
// Cause kinds that say nothing of where a turn's work came from.
const LINEAGE_HIDING = new Set(['other', 'reminder', 'handoff'])
// The origin that stands for a Coordinator hop the journal cannot check.
export const UNCHECKABLE = '?'

export const WHY_RELAY_UNCHECKED = 'the ask was relayed from the Coordinator by a cause the journal cannot check'
export const whyRelayed = (key, why) => `relayed from the Coordinator (${key}): ${why}`

const CARRY_ON_REF_RE = /^carry_on:(co_[0-9a-f]{16})$/
// room:<room id>@<seq> or room:<room id>@<from>-<to>; a room id never holds
// an `@`. At most 15 digits per seq, so Number() is exact.
const ROOM_REF_RE = /^room:([^@]+)@([1-9][0-9]{0,14})(?:-([1-9][0-9]{0,14}))?$/
const BARE_ROOM_REF_RE = /^room:([^@]+)$/

export const roomHopKey = (roomId, seq) => `room:${roomId}@${seq}`

const prune = (db, now) => db.prepare('DELETE FROM cause_hops WHERE created_at < ?').run(now - HOP_TTL_MS)

// Every relay walk reads only these: a row kept just to mark an integration
// (no Coordinator origins, integration = 1) is no relay hop.
const REAL_HOP = '(integration=0 OR coordinator=1 OR origins IS NOT NULL)'

const getHop = (db, userId, key) => db.prepare('SELECT * FROM cause_hops WHERE user_id=? AND key=?').get(userId, key)

// Whether the lineage of a hop's causes holds an integration, worked out once
// when the hop is recorded and kept on its row (`integration`, with
// `lineage_checked` = 1), so a later scan reads the row instead of walking
// its whole lineage again. Every input to the answer is fixed by then (the
// hops it cites were recorded before it, a spawn's causes never change).
// The one input that can change later is whether a device is an integration:
// adopting an agent device makes the items it filed an integration's, so
// adoption works every stored answer out again (backfillLineageFlags).
const lineageFlag = (db, userId, causes, at, convoId = null) => (causes ? (integrationInLineage(db, { userId, causes, createdAt: at, convoId }) ? 1 : 0) : 0)

// A carry-on the Coordinator is sending: recorded before the journal relays
// it, so its id can travel with it. `causes` is the Coordinator turn's list
// (normalised, or null). → the id the target bridge cites.
export function recordCarryOn(db, { userId, fromConvoId, targetConvoId, causes, now = Date.now() }) {
  const id = `co_${randomBytes(8).toString('hex')}`
  prune(db, now)
  db.prepare(`INSERT INTO cause_hops(user_id, key, from_convo_id, to_convo_id, coordinator, causes, integration, lineage_checked, created_at)
    VALUES(?,?,?,?,1,?,?,1,?)`).run(userId, `carry_on:${id}`, fromConvoId, targetConvoId, causes ? JSON.stringify(causes) : null, lineageFlag(db, userId, causes, now, fromConvoId), now)
  return id
}

// Whether a frame's raw cause list names an integration outright, even
// when the list as a whole cannot be read.
const namesIntegration = (msg) => Array.isArray(msg?.causes) && msg.causes.some((c) => c && typeof c === 'object' && c.kind === 'integration')

// A message an agent published into a room, as its publish frame named it:
// the session that wrote it (`from_convo_id`, which must be a conversation of
// the publishing device's) and that session's turn causes. Recorded when it
// is the Coordinator's, when the Coordinator reached the turn that wrote it,
// or when the turn's lineage holds an integration or its cause list cannot
// be read (a marker row, `integration` = 1). Never throws for a bad frame: the message is already
// published, and a frame that cannot be attributed is simply not a hop.
export function recordRoomPublish(db, { userId, deviceId, roomId, seq, msg, now = Date.now() }) {
  const fromConvoId = msg.from_convo_id
  if (typeof fromConvoId !== 'string' || !fromConvoId || fromConvoId.length > 128 || fromConvoId === roomId) return false
  if (!Number.isSafeInteger(seq) || seq <= 0) return false
  const own = db.prepare('SELECT owner_user_id, agent_device_id FROM conversations WHERE id=?').get(fromConvoId)
  if (!own || own.owner_user_id !== userId || own.agent_device_id !== deviceId) return false
  const frame = causesFromFrame(msg)
  const key = roomHopKey(roomId, seq)
  if (getCoordinatorConvoId(db, userId) === fromConvoId) {
    prune(db, now)
    // An unusable list is stored as none: the hop then resolves to "no
    // cause" for the relay walks. It is flagged `integration` (the lineage
    // scan cannot rule it clean) while the journal has an integration
    // (unreadableMayHideIntegration), or when it names one outright
    // (namesIntegration). A readable list has its lineage checked now
    // (lineageFlag).
    db.prepare(`INSERT OR IGNORE INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, integration, lineage_checked, created_at)
      VALUES(?,?,?,?,?,1,?,?,1,?)`).run(userId, key, roomId, seq, fromConvoId, frame.ok && frame.causes ? JSON.stringify(frame.causes) : null, frame.ok ? lineageFlag(db, userId, frame.causes, now, fromConvoId) : (namesIntegration(msg) || unreadableMayHideIntegration(db) ? 1 : 0), now)
    return true
  }
  // An unusable list from another session cannot be read for the
  // Coordinator, so it stands for an unchecked one.
  const origins = frame.ok ? recordableOrigins(db, { userId, convoId: fromConvoId, causes: frame.causes, at: now }) : [UNCHECKABLE]
  // A turn with an integration in its lineage is recorded too, whether or
  // not the Coordinator reached it, flagged `integration` so a later ask
  // citing the message can be seen to descend from one (integrationInLineage).
  // With no Coordinator origins the row is a marker only: the relay walks
  // skip it (REAL_HOP), so which asks count as relayed does not change.
  // A list that cannot be read may hide an integration: it taints too.
  // (While the journal has an integration to hide: unreadableMayHideIntegration.)
  const tainted = !frame.ok ? namesIntegration(msg) || unreadableMayHideIntegration(db) : (frame.causes ? integrationInLineage(db, { userId, causes: frame.causes, createdAt: now, convoId: fromConvoId }) : false)
  if (origins.length === 0 && !tainted) return false
  prune(db, now)
  db.prepare(`INSERT OR IGNORE INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, origins, causes, integration, lineage_checked, created_at)
    VALUES(?,?,?,?,?,0,?,?,?,1,?)`).run(userId, key, roomId, seq, fromConvoId, origins.length ? JSON.stringify(origins) : null, frame.ok && frame.causes ? JSON.stringify(frame.causes) : null, tainted ? 1 : 0, now)
  return true
}

export const spawnHopKey = (spawnId) => `spawn:${spawnId}`

// A spawn that has just started its child: recorded when the Coordinator
// asked for it, or when a Coordinator hop reached the turn that asked for
// it. `row` is the spawn row as stored (its causes the asking turn's), read
// before or after markStarted. Never throws: the child is already running,
// and a spawn that cannot be recorded is simply not a hop.
export function recordSpawnStart(db, { row, childConvoId, now = Date.now() }) {
  try {
    if (!row || typeof row.id !== 'string' || typeof childConvoId !== 'string' || !childConvoId) return false
    const key = spawnHopKey(row.id)
    if (getCoordinatorConvoId(db, row.user_id) === row.from_convo_id) {
      prune(db, now)
      db.prepare(`INSERT OR IGNORE INTO cause_hops(user_id, key, from_convo_id, to_convo_id, coordinator, causes, integration, lineage_checked, created_at)
        VALUES(?,?,?,?,1,?,?,1,?)`).run(row.user_id, key, row.from_convo_id, childConvoId, typeof row.causes === 'string' && row.causes ? row.causes : null, lineageFlag(db, row.user_id, parseCauses(row.causes), now, row.from_convo_id), now)
      return true
    }
    const origins = recordableOrigins(db, { userId: row.user_id, convoId: row.from_convo_id, causes: parseCauses(row.causes), at: row.created_at })
    if (origins.length === 0) return false
    prune(db, now)
    db.prepare(`INSERT OR IGNORE INTO cause_hops(user_id, key, from_convo_id, to_convo_id, coordinator, origins, causes, integration, lineage_checked, created_at)
      VALUES(?,?,?,?,0,?,?,?,1,?)`).run(row.user_id, key, row.from_convo_id, childConvoId, JSON.stringify(origins), typeof row.causes === 'string' && row.causes ? row.causes : null, lineageFlag(db, row.user_id, parseCauses(row.causes), now, row.from_convo_id), now)
    return true
  } catch (err) {
    console.error('recordSpawnStart failed', err)
    return false
  }
}

const isMember = (db, roomId, convoId) => typeof convoId === 'string' && participantConvoIds(db, roomId).includes(convoId)

// Whether a room's messages reached `convoId`. A same-bridge room has no
// participant rows (its bridge never sends the journal an invite), so there
// the journal cannot tell which of the box's sessions are in it; it counts
// every conversation of the room's own box when the room has no participant
// rows at all. That cannot let an ask through: a cited room only adds hops,
// each of which must resolve, and a cite with no seq never picks a user's
// root over a fire's (resolveRelayedAsk).
export function reachedRoom(db, userId, roomId, convoId) {
  if (isMember(db, roomId, convoId)) return true
  if (typeof convoId !== 'string' || !convoId) return false
  if (db.prepare('SELECT 1 FROM convo_agents WHERE convo_id=? LIMIT 1').get(roomId)) return false
  const room = db.prepare('SELECT owner_user_id, agent_device_id FROM conversations WHERE id=?').get(roomId)
  const convo = db.prepare('SELECT owner_user_id, agent_device_id FROM conversations WHERE id=?').get(convoId)
  if (!room || !convo || room.owner_user_id !== userId || convo.owner_user_id !== userId) return false
  return room.agent_device_id != null && room.agent_device_id === convo.agent_device_id
}

// The Coordinator hops a list of causes, cited by `convoId` at `at`, leads
// back to: a deduped list of hop keys, possibly holding UNCHECKABLE; empty
// when none. `at` bounds every hop (none recorded after it may be cited).
export function originsOf(db, args) {
  return collectOrigins(db, args).origins
}

// originsOf, plus whether a room cause with no seq gave any of the hops
// (`ambiguous`): such a cite stands for every recorded message of its room,
// so the turn may not have taken in all of them. resolveRelayedAsk takes the
// user's root before a routine's, which is right for hops a turn did take in
// together; for an ambiguous set it could set aside the fire the ask really
// came from, and with it the envelope and verifier.
function collectOrigins(db, { userId, convoId, causes, at }) {
  const out = new Set()
  const ctx = { userId, convoId, at, state: { lookups: 0, cut: false, ambiguous: false } }
  walk(db, ctx, causes, 0, out)
  const ambiguous = ctx.state.ambiguous
  if (out.size > ORIGINS_MAX) return { origins: [UNCHECKABLE], ambiguous }
  if (out.size > 0) {
    // A hop was found, and the cut may have hidden another that fails.
    if (ctx.state.cut) out.add(UNCHECKABLE)
    return { origins: [...out], ambiguous }
  }
  if ((ctx.state.cut || hidesLineage(causes)) && touchedByCoordinator(db, ctx)) return { origins: [UNCHECKABLE], ambiguous }
  return { origins: [], ambiguous }
}

// The origins a relay row or a spawn hop keeps. A row cannot be resolved
// when it is written (that needs the approving caller), and a later cite of
// it by seq would read its origins as hops the turn took in together; so an
// ambiguous set of more than one hop is kept as unchecked.
function recordableOrigins(db, args) {
  const { origins, ambiguous } = collectOrigins(db, args)
  return ambiguous && origins.length > 1 ? [UNCHECKABLE] : origins
}

function hidesLineage(causes) {
  const list = normalizeCauses(causes)
  return !list || list.every((c) => LINEAGE_HIDING.has(c.kind))
}

// Whether the Coordinator reached this conversation in the 48 h before `at`.
function touchedByCoordinator(db, { userId, convoId, at }) {
  if (typeof convoId !== 'string' || !convoId) return false
  const from = at - SELF_APPROVAL_USER_WINDOW_MS
  const to = at + FUTURE_SLACK_MS
  if (db.prepare('SELECT 1 FROM cause_hops WHERE user_id=? AND to_convo_id=? AND created_at BETWEEN ? AND ? LIMIT 1').get(userId, convoId, from, to)) return true
  if (db.prepare(`SELECT 1 FROM cause_hops WHERE user_id=? AND from_convo_id=? AND coordinator=0 AND ${REAL_HOP} AND created_at BETWEEN ? AND ? LIMIT 1`).get(userId, convoId, from, to)) return true
  const rooms = db.prepare(`SELECT DISTINCT room_id FROM cause_hops WHERE user_id=? AND room_id IS NOT NULL AND ${REAL_HOP} AND created_at BETWEEN ? AND ? LIMIT ?`)
    .all(userId, from, to, TOUCHED_ROOMS_MAX + 1)
  // More rooms than are checked: the unchecked ones may hold this session,
  // so it counts as reached, like every other bound here.
  if (rooms.length > TOUCHED_ROOMS_MAX) return true
  return rooms.some((r) => isMember(db, r.room_id, convoId))
}

function walk(db, ctx, causes, depth, out) {
  const list = normalizeCauses(causes)
  if (!list) return
  for (const cause of list) {
    if (out.has(UNCHECKABLE)) return
    if (++ctx.state.lookups > ORIGIN_LOOKUPS_MAX) { ctx.state.cut = true; return }
    switch (cause.kind) {
      case 'carry_on': carryOnOrigin(db, ctx, cause, out); break
      case 'room_message': roomOrigins(db, ctx, cause, out); break
      case 'spawn_outcome': spawnOrigins(db, ctx, cause, depth, out); break
      // A list the bridge had to cut short: the dropped causes may have
      // held a Coordinator hop. Or a spawned session's opening turn.
      case 'other':
        if (cause.ref === 'truncated') ctx.state.cut = true
        else spawnedOrigin(db, ctx, cause, out)
        break
      default: break
    }
  }
}

// Only the Coordinator sends carry-ons, so every one is a hop; it must be
// one the journal relayed to THIS conversation.
function carryOnOrigin(db, ctx, cause, out) {
  const m = typeof cause.ref === 'string' ? CARRY_ON_REF_RE.exec(cause.ref) : null
  const row = m ? getHop(db, ctx.userId, cause.ref) : null
  if (!row || row.to_convo_id !== ctx.convoId || row.created_at > ctx.at + FUTURE_SLACK_MS) { out.add(UNCHECKABLE); return }
  out.add(row.key)
}

function roomOrigins(db, ctx, cause, out) {
  const ref = typeof cause.ref === 'string' ? cause.ref : ''
  let m = ROOM_REF_RE.exec(ref)
  let viaIdem = false
  let idemRoom = null
  if (!m) {
    const i = IDEM_ROOM_REF_RE.exec(ref)
    if (i) {
      idemRoom = i[1]
      // The lookup counts against the budget like any other.
      if (++ctx.state.lookups > ORIGIN_LOOKUPS_MAX) { ctx.state.cut = true; return }
      const seq = seqOfIdemCite(db, { userId: ctx.userId, roomId: i[1], idem: i[2], convoId: ctx.convoId })
      if (seq != null) { m = [ref, i[1], String(seq)]; viaIdem = true }
    }
  }
  let roomId
  let rows
  if (!m) {
    // No seq (a same-bridge room's direct hand-off, or a bridge that
    // predates seqs): there is no telling which message it was, so it
    // stands for EVERY recorded message of that room in the window before
    // the ask. The cause was one of them (or none, as before), and each
    // must resolve: never looser than naming the message would be.
    // (An idem that named no message lands here too, as its room's bare cite.)
    const bare = idemRoom != null ? [ref, idemRoom] : BARE_ROOM_REF_RE.exec(ref)
    if (!bare) return
    roomId = bare[1]
    rows = db.prepare(`SELECT key, coordinator, origins FROM cause_hops
      WHERE user_id=? AND room_id=? AND seq IS NOT NULL AND ${REAL_HOP} AND created_at BETWEEN ? AND ? ORDER BY seq LIMIT ?`)
      // A message posted after the ask cannot have caused it: no slack here.
      .all(ctx.userId, roomId, ctx.at - SELF_APPROVAL_USER_WINDOW_MS, ctx.at, ROOM_SPAN_ROWS_MAX + 1)
  } else {
    roomId = m[1]
    const from = Number(m[2])
    const to = m[3] ? Number(m[3]) : from
    if (to < from) { out.add(UNCHECKABLE); return }
    rows = db.prepare(`SELECT key, coordinator, origins FROM cause_hops
      WHERE user_id=? AND room_id=? AND seq BETWEEN ? AND ? AND ${REAL_HOP} AND created_at <= ? ORDER BY seq LIMIT ?`)
      .all(ctx.userId, roomId, from, to, ctx.at + FUTURE_SLACK_MS, ROOM_SPAN_ROWS_MAX + 1)
  }
  if (rows.length === 0) return
  // The messages reached this conversation only if it is in the room.
  const inRoom = m && !viaIdem ? isMember(db, roomId, ctx.convoId) : reachedRoom(db, ctx.userId, roomId, ctx.convoId)
  if (rows.length > ROOM_SPAN_ROWS_MAX || !inRoom) { out.add(UNCHECKABLE); return }
  const found = new Set()
  for (const row of rows) {
    if (row.coordinator === 1) { found.add(row.key); continue }
    let origins = null
    try { origins = JSON.parse(row.origins) } catch { origins = null }
    if (!Array.isArray(origins) || origins.length === 0) { found.add(UNCHECKABLE); continue }
    for (const k of origins) found.add(typeof k === 'string' ? k : UNCHECKABLE)
  }
  // A bare cite gathers hops the turn may never have taken in: see
  // `ambiguous` in collectOrigins.
  if (!m && found.size > 0) ctx.state.ambiguous = true
  for (const k of found) out.add(k)
}

// The opening turn of a spawned session (`spawned:<id>`): the spawn's hop,
// when one was recorded; it must be the spawn that started THIS
// conversation. No hop means no Coordinator hand in the spawn.
const SPAWNED_REF_RE = /^spawned:([A-Za-z0-9-]{1,64})$/
function spawnedOrigin(db, ctx, cause, out) {
  const m = typeof cause.ref === 'string' ? SPAWNED_REF_RE.exec(cause.ref) : null
  if (!m) return
  const row = getHop(db, ctx.userId, spawnHopKey(m[1]))
  if (!row) return
  if (row.to_convo_id !== ctx.convoId || row.created_at > ctx.at + FUTURE_SLACK_MS) { out.add(UNCHECKABLE); return }
  if (row.coordinator === 1) { out.add(row.key); return }
  let origins = null
  try { origins = JSON.parse(row.origins) } catch { origins = null }
  if (!Array.isArray(origins) || origins.length === 0) { out.add(UNCHECKABLE); return }
  for (const k of origins) out.add(typeof k === 'string' ? k : UNCHECKABLE)
}

// A spawn this conversation asked for: its own causes, a hop deeper. A spawn
// that is not this conversation's is no relay of the Coordinator's.
function spawnOrigins(db, ctx, cause, depth, out) {
  const m = typeof cause.ref === 'string' ? /^spawn:(.+)$/.exec(cause.ref) : null
  const row = m ? getSpawn(db, m[1]) : null
  if (!row || row.user_id !== ctx.userId || row.from_convo_id !== ctx.convoId) return
  if (depth + 1 > CAUSE_CHAIN_MAX_DEPTH) { ctx.state.cut = true; return }
  walk(db, ctx, parseCauses(row.causes), depth + 1, out)
}

// Whether an ask another session made was relayed from the Coordinator, and
// if so whether it stands:
//   { relayed: false }                       no Coordinator hop behind it —
//                                            answered exactly as before;
//   { relayed: true, ok: true, root }        every hop resolves (root as
//                                            resolveAskCause's; the user's
//                                            or an item's before a routine's);
//   { relayed: true, ok: false, why }        refused, for the user.
// An ok verdict has `wholeRoom: true` when the cause was a room cite with no seq.
// Each Coordinator hop is resolved as an ask of the Coordinator's own would
// be, from the conversation that sent it, against the causes of the turn
// that sent it, with every window measured from THIS ask's time.
export function resolveRelayedAsk(db, { who, userId, causes, createdAt, fromConvoId }) {
  if (!Number.isSafeInteger(createdAt)) return { relayed: true, ok: false, why: 'the ask has no creation time' }
  const { origins, ambiguous } = collectOrigins(db, { userId, convoId: fromConvoId, causes, at: createdAt })
  if (origins.length === 0) return { relayed: false }
  if (origins.includes(UNCHECKABLE)) return { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED }
  let userRoot = null
  let routineRoot = null
  for (const key of origins) {
    const row = getHop(db, userId, key)
    if (!row || row.coordinator !== 1) return { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED }
    const r = resolveAskCause(db, { who, userId, causes: parseCauses(row.causes), createdAt, fromConvoId: row.from_convo_id })
    if (!r.ok) return { relayed: true, ok: false, why: whyRelayed(key, r.why) }
    if (r.root.kind === 'routine') routineRoot ??= r.root
    else userRoot ??= r.root
  }
  // An ambiguous set (a room cause with no seq) may hold hops the turn never
  // took in: with a fire among several, the ask may be that fire's, so it is
  // not answered on another hop's root.
  if (ambiguous && routineRoot && origins.length > 1) return { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED }
  // `wholeRoom`: the cite named a room, not a message, so the root is that of
  // a recorded message that may not be the one that caused the ask.
  return { relayed: true, ok: true, root: userRoot ?? routineRoot, ...(ambiguous ? { wholeRoom: true } : {}) }
}

// An ask with an `integration` cause ANYWHERE in its lineage is the user's
// alone to answer: the Coordinator never approves it, however the ask got to
// the Coordinator and whichever setting is on. LINEAGE_HIDING does not cover
// this (it only decides when a turn that says nothing counts as reached by
// the Coordinator), so the consent path asks this directly.
//
// The lineage is every cause of the ask and, followed from them, the causes
// of: a spawn the ask cites (`spawn_outcome`, or a spawned session's opening
// turn), a carry-on the Coordinator sent, and the recorded room messages a
// room cause spans (and the Coordinator hops behind those). A reply or tap
// on an item an integration filed counts as an integration cause at every
// depth. A lineage that cannot be followed to the end (too deep, too many
// lookups, a room span too wide) or a cause list that cannot be read in full
// (cut short as `other`/`truncated`, or unreadable on a room publish) counts
// as holding one: the ask stays with the user. Those can only hide an
// integration when there is one to hide, so they count only while this
// journal has an integration device (any user's). On a journal that never
// had one, they would only turn every busy room's lineage into an
// integration's. An `integration` cause itself always counts.
export const WHY_INTEGRATION_LINEAGE = 'an integration is in the ask\'s lineage; the user alone answers it'

// The Coordinator's approval of an ask is refused when an integration is in
// its lineage, or when its asking device (`askerDeviceId`) has since been
// adopted as an integration (src/integration-manage.js adoptDevice): its
// causes predate that and cannot say so. Read inside the approval's own
// transaction (src/consent-answer.js guardedApprove), so an adoption from
// another process cannot commit between the check and the claim.
// `causes` is the row's raw text. → the 403 refusal, or null.
export function integrationAskRefusal(db, { userId, causes, createdAt, convoId = null, askerDeviceId = null }) {
  const adopted = Number.isInteger(askerDeviceId) && !!db.prepare("SELECT 1 FROM devices WHERE id=? AND kind='integration'").get(askerDeviceId)
  if (!adopted && !integrationInLineage(db, { userId, causes: parseCauses(causes), createdAt, convoId })) return null
  return { ok: false, status: 403, body: { error: 'forbidden', detail: 'integration_ask', why: WHY_INTEGRATION_LINEAGE } }
}
const LINEAGE_DEPTH_MAX = 8
const LINEAGE_LOOKUPS_MAX = 64

// Whether a lineage the journal cannot follow to the end, or a cause list
// it cannot read in full, may hide an integration: only while one exists.
export const unreadableMayHideIntegration = (db) => !!db.prepare("SELECT 1 FROM devices WHERE kind='integration' LIMIT 1").get()

// `convoId`: the conversation whose turn the causes are (the one that cites
// them), when the caller has it; an idem room cite is looked up under its
// device (src/room-cite.js). Without it the idem is looked up across the
// user's agent devices.
export function integrationInLineage(db, { userId, causes, createdAt = Date.now(), convoId = null }) {
  const st = { lookups: 0, seen: new Set(), createdAt: Number.isSafeInteger(createdAt) ? createdAt : Date.now(), hidden: null, convoId }
  try {
    return scanLineage(db, userId, causes, 0, st)
  } catch (err) {
    console.error('integrationInLineage failed', err)
    return true
  }
}

// Every hop and spawn followed counts, at any depth; past the limit the
// lineage cannot be ruled clean.
const spend = (st) => ++st.lookups > LINEAGE_LOOKUPS_MAX
// What a lineage that cannot be ruled clean counts as: holding an
// integration while one exists (unreadableMayHideIntegration), read once
// per scan.
const unknown = (db, st) => (st.hidden ??= unreadableMayHideIntegration(db))

function scanHop(db, userId, key, depth, st) {
  if (st.seen.has(key)) return false
  st.seen.add(key)
  if (spend(st)) return unknown(db, st)
  const row = getHop(db, userId, key)
  if (!row) return false
  if (row.integration === 1) return true
  // Checked when it was recorded: its flag is the whole answer.
  if (row.lineage_checked === 1) return false
  if (scanUnder(db, userId, row.from_convo_id, parseCauses(row.causes), depth + 1, st)) return true
  let origins = null
  try { origins = JSON.parse(row.origins) } catch { origins = null }
  return Array.isArray(origins) && origins.some((k) => typeof k === 'string' && k !== UNCHECKABLE && scanHop(db, userId, k, depth + 1, st))
}

function scanSpawn(db, userId, id, depth, st) {
  const key = spawnHopKey(id)
  if (st.seen.has(key)) return false
  st.seen.add(key)
  if (spend(st)) return unknown(db, st)
  const row = getSpawn(db, id)
  if (!row || row.user_id !== userId) return false
  return scanUnder(db, userId, row.from_convo_id, parseCauses(row.causes), depth + 1, st)
}

// scanLineage of causes that belong to another conversation's turn (a hop's
// or a spawn's): an idem room cite in them names a message of THAT
// conversation's device.
function scanUnder(db, userId, convoId, causes, depth, st) {
  const saved = st.convoId
  st.convoId = typeof convoId === 'string' && convoId ? convoId : null
  try { return scanLineage(db, userId, causes, depth, st) } finally { st.convoId = saved }
}

// The recorded hops a room cause stands for: the span it names, or, with no
// seq, every recorded message of that room in the 48 h before the ask (as
// roomOrigins reads a bare cite; an idem cite is the span of the seq it
// resolves to, or the bare cite when it resolves to none). Marker rows count here. Only the rows that
// can change the answer are read: whether any is flagged, and the ones whose
// lineage was not checked when they were recorded (lineageFlag), which the
// scan still follows. → { flagged, unchecked: [keys] }, or null when more
// than ROOM_SPAN_ROWS_MAX of them are unchecked. A busy room whose messages
// were all checked costs one lookup, however many there are.
// Whether a lineage that runs through the room's messages in seqs from..to
// can not be ruled clean by their hops: true when any of them is old enough
// that its hop may have been pruned (prune: created_at before now -
// HOP_TTL_MS; a margin of an hour covers the gap between a message and its
// hop being written), or when the span holds more than ROOM_SPAN_ROWS_MAX
// of the room's events, which are then not read at all. The read is pinned
// to the (convo_id, seq) index and stops after ROOM_SPAN_ROWS_MAX + 1 rows
// of the room, however wide the cited span. A room the user does not own
// holds none of their messages or hops, and is not read at all. A
// single-message cite reads one row.
const PRUNE_MARGIN_MS = 60 * 60 * 1000
function citedBeforeKeepWindow(db, userId, roomId, from, to) {
  if (!db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?').get(roomId, userId)) return false
  const rows = db.prepare('SELECT user_id, ts FROM events INDEXED BY idx_events_convo WHERE convo_id=? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT ?')
    .all(roomId, from, to, ROOM_SPAN_ROWS_MAX + 1)
  if (rows.length > ROOM_SPAN_ROWS_MAX) return true
  const cutoff = Date.now() - HOP_TTL_MS + PRUNE_MARGIN_MS
  return rows.some((r) => r.user_id === userId && r.ts < cutoff)
}

function roomHops(db, userId, ref, st) {
  let m = ROOM_REF_RE.exec(ref)
  let bare = null
  if (!m) {
    const i = IDEM_ROOM_REF_RE.exec(ref)
    if (i) {
      // A lookup of its own (counted); an idem that names no message is the
      // bare cite of its room.
      if (spend(st)) return null
      const seq = seqOfIdemCite(db, { userId, roomId: i[1], idem: i[2], convoId: st.convoId })
      if (seq != null) m = [ref, i[1], String(seq)]
      else bare = [ref, i[1]]
    } else bare = BARE_ROOM_REF_RE.exec(ref)
  }
  if (!m && !bare) return { flagged: false, unchecked: [] }
  // A reversed span names no message to read: unchecked, as roomOrigins
  // reads it.
  if (m && m[3] != null && Number(m[3]) < Number(m[2])) return null
  const [where, args] = m
    ? ['user_id=? AND room_id=? AND seq BETWEEN ? AND ?', [userId, m[1], Number(m[2]), Number(m[3] ?? m[2])]]
    : ['user_id=? AND room_id=? AND seq IS NOT NULL AND created_at BETWEEN ? AND ?', [userId, bare[1], st.createdAt - SELF_APPROVAL_USER_WINDOW_MS, st.createdAt]]
  if (db.prepare(`SELECT 1 FROM cause_hops WHERE ${where} AND integration=1 LIMIT 1`).get(...args)) return { flagged: true, unchecked: [] }
  // An explicit cite that spans a message older than the keep window: its
  // hop, and any integration flag on it, may have been pruned, so the
  // lineage cannot be ruled clean. A hop recorded from now on that cites one
  // is flagged the same way (lineageFlag runs this scan). (A bare cite reads only the last 48 h, well inside it.)
  if (m && citedBeforeKeepWindow(db, userId, m[1], Number(m[2]), Number(m[3] ?? m[2]))) return null
  const rows = db.prepare(`SELECT key FROM cause_hops WHERE ${where} AND lineage_checked=0 ORDER BY seq LIMIT ?`).all(...args, ROOM_SPAN_ROWS_MAX + 1)
  return rows.length > ROOM_SPAN_ROWS_MAX ? null : { flagged: false, unchecked: rows.map((r) => r.key) }
}

function scanLineage(db, userId, causes, depth, st) {
  const list = normalizeCauses(causes)
  if (!list) return false
  // A list the bridge cut short (`other`/`truncated`) may have dropped an
  // integration cause: at any depth it counts as holding one.
  if (list.some((c) => c.kind === 'integration')) return true
  if (list.some((c) => c.kind === 'other' && c.ref === 'truncated') && unknown(db, st)) return true
  if (depth > LINEAGE_DEPTH_MAX) return unknown(db, st)
  for (const cause of list) {
    const ref = typeof cause.ref === 'string' ? cause.ref : ''
    let hit = false
    if (cause.kind === 'spawn_outcome' || cause.kind === 'other') {
      const m = /^(?:spawn|spawned):([A-Za-z0-9-]{1,64})$/.exec(ref)
      if (m) hit = scanSpawn(db, userId, m[1], depth, st)
    } else if (cause.kind === 'carry_on') {
      if (CARRY_ON_REF_RE.test(ref)) hit = scanHop(db, userId, ref, depth, st)
    } else if (cause.kind === 'item_reply' || cause.kind === 'item_tap') {
      // A reply or tap on an item an integration filed (src/ask-cause.js).
      if (spend(st)) return unknown(db, st)
      hit = isIntegrationItemCause(db, userId, cause)
    } else if (cause.kind === 'room_message') {
      if (spend(st)) return unknown(db, st)
      // One lookup for the cite (roomHops): a row checked when it was
      // recorded is read from its flag, and only an unchecked one is
      // followed (and counted), so a busy room's 48 h of messages does not
      // run the budget out, which would read as an integration.
      const hops = roomHops(db, userId, ref, st)
      if (hops === null) {
        if (unknown(db, st)) return true
        continue
      }
      if (hops.flagged) return true
      hit = hops.unchecked.some((k) => scanHop(db, userId, k, depth, st))
    }
    if (hit) return true
  }
  return false
}

// Works out `integration` again for every recorded hop, oldest first, and
// marks each checked (lineageFlag). Run once, when the column arrives: it
// clears the marks a scan left when it ran out of lookups on a busy room
// (which read as an integration and were then copied onto every later
// message citing that room), and fills in the answer for rows recorded
// before hops kept one. A row whose cause list could not be read (stored as
// none, flagged) keeps its flag while the journal has an integration
// (unreadableMayHideIntegration). A marker row (another session's message, no
// Coordinator origins) that turns out clean is deleted: it is a row the
// journal would not have kept.
// `adopted`: run again whenever an existing agent device becomes an
// integration (adoptDevice, src/integration-manage.js). The items it filed turn into an
// integration's at once, and lists that could not be read may now hide it,
// so every stored answer is worked out again; a row stored with no causes
// cannot tell an unreadable list from an empty one, and counts as holding
// one. Adoption only adds an integration, so it only raises flags: a flag
// stands even when the hop it came from has since been pruned (a missing
// hop reads as clean), and no row is deleted. `userId`: only that user's
// hops (adoption touches the adopted device's user alone).
// → { checked, cleared, deleted }.
export function backfillLineageFlags(db, { adopted = false, userId = null, raiseOnly = false } = {}) {
  if (raiseOnly) return raiseLineageFlags(db)
  const rows = userId == null
    ? db.prepare('SELECT user_id, key, coordinator, origins, causes, integration, from_convo_id, created_at FROM cause_hops ORDER BY created_at, rowid').all()
    : db.prepare('SELECT user_id, key, coordinator, origins, causes, integration, from_convo_id, created_at FROM cause_hops WHERE user_id=? ORDER BY created_at, rowid').all(userId)
  const set = db.prepare('UPDATE cause_hops SET integration=?, lineage_checked=1 WHERE user_id=? AND key=?')
  const del = db.prepare('DELETE FROM cause_hops WHERE user_id=? AND key=?')
  const out = { checked: 0, cleared: 0, deleted: 0 }
  const hidden = adopted || unreadableMayHideIntegration(db)
  db.transaction(() => {
    for (const r of rows) {
      const causes = parseCauses(r.causes)
      // When it was recorded the row was not yet in the table: a bare cite of
      // its own room must not find it, old flag and all.
      set.run(0, r.user_id, r.key)
      let flag = r.causes == null ? (adopted || (r.integration === 1 && hidden) ? 1 : 0) : lineageFlag(db, r.user_id, causes, r.created_at, r.from_convo_id)
      if (adopted && r.integration === 1) flag = 1
      if (flag === 0 && r.integration === 1) out.cleared++
      if (!adopted && flag === 0 && r.coordinator === 0 && r.origins == null) { del.run(r.user_id, r.key); out.deleted++; continue }
      set.run(flag, r.user_id, r.key)
      out.checked++
    }
  })()
  return out
}

// Works every stored "clean" answer out again under the rules in force now,
// and raises the flag of any that no longer reads clean; never lowers one
// and never deletes a row. For a rule that only makes lineages count as
// holding an integration more often (a cite of a message older than the
// keep window, above): a row recorded before the rule read clean through a
// cite the rule now refuses, and would otherwise keep that answer for as
// long as it is kept. Oldest first, so a raised row is read by the rows
// recorded after it. A row stored with no causes is left as it is. →
// { checked, raised }.
function raiseLineageFlags(db) {
  const rows = db.prepare('SELECT user_id, key, causes, from_convo_id, created_at FROM cause_hops WHERE integration=0 AND causes IS NOT NULL ORDER BY created_at, rowid').all()
  const raise = db.prepare('UPDATE cause_hops SET integration=1, lineage_checked=1 WHERE user_id=? AND key=?')
  const out = { checked: 0, raised: 0 }
  db.transaction(() => {
    for (const r of rows) {
      out.checked++
      if (lineageFlag(db, r.user_id, parseCauses(r.causes), r.created_at, r.from_convo_id) === 1) {
        raise.run(r.user_id, r.key)
        out.raised++
      }
    }
  })()
  return out
}
