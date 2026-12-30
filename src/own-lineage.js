// Whether an ask traces back only to the user's own sessions. The setting
// that lets a chat between the user's own sessions open without a card
// (src/consent-own-ask.js ownSessionChat) skips the check on WHAT started the
// ask, but not on WHO: words of another person, or of their agent, may never
// open a chat by themselves. traceAsk answers own only when everything
// that led to the ask is the user's own, however many sessions it passed
// through, and false for anything it cannot check.
//
// The causes are what the asking bridge stamped on the turn
// (src/ask-causes.js); every ref is looked up again here, scoped to the user:
//  - a room message counts when the room is the user's, the citing session is
//    in it, no other person is or ever was (roomHasPerson), and every message
//    it cites is the user's own, the journal's, or an agent's whose own turn
//    was found clean when it was posted (recordPostLineage);
//  - a user message in the session itself, a reply or tap on an item it owns,
//    and a routine count when the journal has them on record;
//  - a spawn outcome, a spawned session's opening turn and a carry-on stand
//    for the causes of the turn that made them;
//  - a turn that does not say where its work came from (no causes, `other`, a
//    reminder, a handoff, an alert) counts only when the session has had
//    nothing to do with another person (touchedByPerson);
//  - a ref that names nothing on record, a carry-on without one, a list cut
//    short, and a chain too long to follow never count.
// An integration is no person: src/cause-hops.js refuses those separately.
import { normalizeCauses, parseCauses, causesFromFrame } from './ask-causes.js'
import { FUTURE_SLACK_MS, SELF_APPROVAL_USER_WINDOW_MS } from './ask-cause.js'
import { HOP_TTL_MS, TOUCHED_ROOMS_MAX, reachedRoom } from './cause-hops.js'
import { participantConvoIds } from './participants.js'
import { getSpawn } from './spawns.js'
import { getRoutine } from './routines.js'
import { parseCitation } from './said.js'
import { MESSAGE_TYPES_SQL } from './message-types.js'
import { IDEM_ROOM_REF_RE, seqOfIdemCite } from './room-cite.js'

const DEPTH_MAX = 8
const LOOKUPS_MAX = 64
// Messages one room cause may span (a read takes in at most 200).
const SPAN_ROWS_MAX = 200
const PERSON_ROOMS_MAX = 256
const ROOM_REF_RE = /^room:([^@#]+)(?:@([1-9][0-9]{0,14})(?:-([1-9][0-9]{0,14}))?)?$/
const SPAWN_REF_RE = /^(spawn|spawned):([A-Za-z0-9-]{1,64})$/
const CARRY_ON_REF_RE = /^carry_on:co_[0-9a-f]{16}$/
const ITEM_REF_RE = /^item:([1-9][0-9]{0,14})@(.+)$/
const ROUTINE_REF_RE = /^routine:([^@]+)@/

// Whether another person, or their agent, is or ever was in a room, whatever
// state that ended in. A room that is not the user's counts as one.
export function roomHasPerson(db, userId, roomId) {
  const room = db.prepare('SELECT owner_user_id, agent_device_id FROM conversations WHERE id=?').get(roomId)
  if (!room || room.owner_user_id !== userId) return true
  if (db.prepare('SELECT 1 FROM person_rooms WHERE owner_room_id=? OR guest_room_id=? LIMIT 1').get(roomId, roomId)) return true
  if (db.prepare('SELECT 1 FROM fed_rooms WHERE room_id=? LIMIT 1').get(roomId)) return true
  const foreign = 'NOT EXISTS (SELECT 1 FROM devices d WHERE d.id=? AND d.user_id=?)'
  if (room.agent_device_id != null && db.prepare(`SELECT 1 WHERE ${foreign}`).get(room.agent_device_id, userId)) return true
  return !!db.prepare('SELECT 1 FROM convo_agents a LEFT JOIN devices d ON d.id=a.agent_device_id WHERE a.convo_id=? AND d.user_id IS NOT ? LIMIT 1').get(roomId, userId)
}

// `person`: the walk met words of another person (not only something it could
// not check). `routines`: every routine met on the way, whose limits the
// caller may have to keep.
const newState = (at) => ({ at, lookups: 0, touched: new Map(), person: false, routines: [] })
const overBudget = (st, depth) => ++st.lookups > LOOKUPS_MAX || depth > DEPTH_MAX

// Whether a session has been reached by another person: it is or was in a
// room with one, a person wrote on an item it owns, another session passed on a
// person's words in a room it is in during the last 48 h, or it was started
// by a turn that does not trace to the user alone. Only posts known to carry
// a person's words count there: were posts of unclear origin to count too,
// one session in contact with a person would soon mark every session it
// shares a room with, and all of theirs.
function touchedByPerson(db, userId, convoId, depth, st) {
  if (typeof convoId !== 'string' || !convoId) return true
  if (st.touched.has(convoId)) return st.touched.get(convoId)
  // A chain that leads back here is judged by its other links.
  st.touched.set(convoId, false)
  const out = readTouched(db, userId, convoId, depth, st)
  st.touched.set(convoId, out)
  return out
}

function readTouched(db, userId, convoId, depth, st) {
  if (overBudget(st, depth)) return true
  const convo = db.prepare('SELECT owner_user_id FROM conversations WHERE id=?').get(convoId)
  if (!convo || convo.owner_user_id !== userId) return true
  // In direct contact: a post from a turn that names no cause may carry the
  // person's words, so it is kept as one that does. Not so for a session only
  // reached through another's post, or the mark would never stop spreading.
  const met = () => { st.person = true; return true }
  if (db.prepare('SELECT 1 FROM fed_rooms WHERE convo_id=? LIMIT 1').get(convoId)) return met()
  if (db.prepare('SELECT 1 FROM person_rooms WHERE owner_convo_id=? OR guest_convo_id=? LIMIT 1').get(convoId, convoId)) return met()
  const rooms = db.prepare(`
    SELECT room_id AS id FROM fed_rooms WHERE user_id=? AND room_id IS NOT NULL
    UNION SELECT owner_room_id FROM person_rooms WHERE owner_user_id=?
    UNION SELECT guest_room_id FROM person_rooms WHERE guest_user_id=? AND guest_room_id IS NOT NULL
    UNION SELECT a.convo_id FROM convo_agents a JOIN conversations c ON c.id=a.convo_id
      LEFT JOIN devices d ON d.id=a.agent_device_id WHERE c.owner_user_id=? AND d.user_id IS NOT ?
    LIMIT ?`).all(userId, userId, userId, userId, userId, PERSON_ROOMS_MAX + 1)
  if (rooms.length > PERSON_ROOMS_MAX) return true
  // A session that left keeps its row, which participantConvoIds skips, until
  // its box is asked again for another session (room_past_sessions).
  const row = db.prepare(`SELECT 1 FROM convo_agents WHERE convo_id=@room AND (target_convo_id=@convo OR initiator_convo_id=@convo)
    UNION ALL SELECT 1 FROM room_past_sessions WHERE room_id=@room AND convo_id=@convo LIMIT 1`)
  if (rooms.some((r) => r.id === convoId || row.get({ room: r.id, convo: convoId }) || participantConvoIds(db, r.id).includes(convoId))) return met()
  if (db.prepare(`SELECT 1 FROM items i WHERE i.origin_convo_id=? AND (i.contributor_name IS NOT NULL OR EXISTS (
    SELECT 1 FROM item_comments m WHERE m.item_id=i.id AND m.author='agent' AND json_valid(m.meta) AND json_extract(m.meta,'$.contributor') IS NOT NULL)) LIMIT 1`).get(convoId)) return met()
  const passedOn = db.prepare('SELECT DISTINCT room_id FROM room_post_lineage WHERE user_id=? AND person=1 AND created_at BETWEEN ? AND ? LIMIT ?')
    .all(userId, st.at - SELF_APPROVAL_USER_WINDOW_MS, st.at + FUTURE_SLACK_MS, TOUCHED_ROOMS_MAX + 1)
  if (passedOn.length > TOUCHED_ROOMS_MAX || passedOn.some((r) => reachedRoom(db, userId, r.room_id, convoId))) return true
  const spawns = db.prepare('SELECT from_convo_id, causes, user_id FROM agent_spawn_requests WHERE child_convo_id=?').all(convoId)
  return spawns.some((s) => s.user_id !== userId || !scan(db, userId, s.from_convo_id, s.causes, depth + 1, st))
}

// Every message a room cause cites, clean. A cite that names no message on
// record never is: a bare room, or an idem whose publish has not landed (a
// same-bridge room hands a message over before the journal has it), could
// otherwise borrow an older message's answer.
function ownRoomMessages(db, userId, convoId, ref, st) {
  const m = ROOM_REF_RE.exec(ref)
  const idem = m ? null : IDEM_ROOM_REF_RE.exec(ref)
  const roomId = (m ?? idem)?.[1]
  if (!roomId) return false
  if (roomHasPerson(db, userId, roomId)) { st.person = true; return false }
  if (!reachedRoom(db, userId, roomId, convoId)) return false
  const from = idem ? seqOfIdemCite(db, { userId, roomId, idem: idem[2], convoId }) : m[2] && Number(m[2])
  if (from == null) return false
  const to = m?.[3] ? Number(m[3]) : from
  const rows = db.prepare(`SELECT e.sender, p.own, p.person, p.routines FROM events e LEFT JOIN room_post_lineage p ON p.room_id=e.convo_id AND p.seq=e.seq
    WHERE e.convo_id=? AND e.user_id=? AND e.seq BETWEEN ? AND ? AND e.type IN (${MESSAGE_TYPES_SQL}) ORDER BY e.seq DESC LIMIT ?`)
    .all(roomId, userId, from, to, SPAN_ROWS_MAX + 1)
  if (rows.some((r) => r.person === 1 || (typeof r.sender === 'string' && r.sender.startsWith('person:')))) st.person = true
  if (rows.length === 0 || rows.length > SPAN_ROWS_MAX) return false
  // The routines behind a post bind whatever it leads to, as they are now.
  for (const id of new Set(rows.flatMap((r) => (r.routines ? JSON.parse(r.routines) : [])))) {
    const routine = getRoutine(db, userId, id)
    if (!routine) return false
    st.routines.push(routine)
  }
  return rows.every((r) => r.sender === 'journal' || (typeof r.sender === 'string' && r.sender.startsWith('user:')) || r.own === 1)
}

// The user's words in the session itself, or on an item it owns: what they
// said elsewhere did not start its turn (src/ask-cause.js holds the same).
function ownUserMessage(db, userId, convoId, ref) {
  const c = parseCitation(ref)
  if (!c || c.convoId !== convoId || roomHasPerson(db, userId, convoId)) return false
  const row = db.prepare('SELECT sender FROM events WHERE convo_id=? AND seq=? AND user_id=?').get(c.convoId, c.seq, userId)
  return typeof row?.sender === 'string' && row.sender.startsWith('user:')
}

function ownItemAnswer(db, userId, convoId, ref) {
  const m = ITEM_REF_RE.exec(ref)
  const at = m ? Date.parse(m[2]) : NaN
  if (!Number.isSafeInteger(at)) return false
  return !!db.prepare(`SELECT 1 FROM items i JOIN item_comments c ON c.item_id=i.id
    WHERE i.user_id=? AND i.num=? AND i.origin_convo_id=? AND c.user_id=? AND c.created_at=? AND c.author='user' AND c.kind='comment' LIMIT 1`).get(userId, Number(m[1]), convoId, userId, at)
}

// `causes` as stored: a list, its text, or null for a turn that named none.
function scan(db, userId, convoId, causes, depth, st) {
  if (overBudget(st, depth)) return false
  if (causes == null) return !touchedByPerson(db, userId, convoId, depth, st)
  const list = typeof causes === 'string' ? parseCauses(causes) : normalizeCauses(causes)
  // Every cause is read, so a person's words behind a later one are seen too.
  return !!list && list.map((cause) => ownCause(db, userId, convoId, cause, depth, st)).every(Boolean)
}

function ownCause(db, userId, convoId, cause, depth, st) {
  if (++st.lookups > LOOKUPS_MAX) return false
  const ref = typeof cause.ref === 'string' ? cause.ref : ''
  switch (cause.kind) {
    case 'room_message': return ownRoomMessages(db, userId, convoId, ref, st)
    case 'user_message': return ownUserMessage(db, userId, convoId, ref)
    case 'item_reply':
    case 'item_tap': return ownItemAnswer(db, userId, convoId, ref)
    case 'routine': {
      const m = ROUTINE_REF_RE.exec(ref)
      const routine = m && getRoutine(db, userId, m[1])
      if (routine) st.routines.push(routine)
      return !!routine
    }
    case 'integration': return true
    case 'spawn_outcome':
    case 'other': {
      if (ref === 'truncated') return false
      const m = SPAWN_REF_RE.exec(ref)
      if (!m) return cause.kind === 'other' && !touchedByPerson(db, userId, convoId, depth, st)
      const row = getSpawn(db, m[2])
      if (!row || row.user_id !== userId || (m[1] === 'spawn' ? row.from_convo_id : row.child_convo_id) !== convoId) return false
      return scan(db, userId, row.from_convo_id, row.causes, depth + 1, st)
    }
    case 'carry_on': {
      const row = CARRY_ON_REF_RE.test(ref) ? db.prepare('SELECT from_convo_id, to_convo_id, causes FROM cause_hops WHERE user_id=? AND key=?').get(userId, ref) : null
      return !!row && row.to_convo_id === convoId && scan(db, userId, row.from_convo_id, row.causes, depth + 1, st)
    }
    case 'reminder':
    case 'handoff':
    case 'alert': return !touchedByPerson(db, userId, convoId, depth, st)
    default: return false
  }
}

// How the ask `convoId` made at `at` on `causes` (the row's text, a list or
// null) came about → { own, person, routines }. own: true only when it traces
// to the user's own sessions alone.
export function traceAsk(db, { userId, convoId, causes, at }) {
  const st = newState(at)
  let own = false
  try {
    own = typeof convoId === 'string' && !!convoId && Number.isSafeInteger(at) && scan(db, userId, convoId, causes, 0, st)
  } catch (err) {
    console.error('traceAsk failed', err)
  }
  return { own: own && !st.person, person: st.person, routines: st.routines }
}

// An agent's message in a room, as its publish frame named it: whether the
// turn that wrote it traced to the user alone. Worked out as it is posted, so
// a later ask citing the message reads one row however long the chain behind
// it is. A message with no row (one whose frame named no session of the
// posting device, or posted before this was kept) never counts as clean.
export function recordPostLineage(db, { userId, deviceId, roomId, seq, msg, now = Date.now() }) {
  const convoId = msg.from_convo_id
  if (typeof convoId !== 'string' || !convoId || convoId === roomId || !Number.isSafeInteger(seq) || seq <= 0) return false
  const from = db.prepare('SELECT owner_user_id, agent_device_id FROM conversations WHERE id=?').get(convoId)
  if (!from || from.owner_user_id !== userId || from.agent_device_id !== deviceId) return false
  const frame = causesFromFrame(msg)
  // An unreadable list, or a room with another person in it: never clean.
  const t = frame.ok ? traceAsk(db, { userId, convoId, causes: frame.causes, at: now }) : { own: false, person: false, routines: [] }
  const own = t.own && !roomHasPerson(db, userId, roomId)
  db.prepare('DELETE FROM room_post_lineage WHERE created_at < ?').run(now - HOP_TTL_MS)
  const routines = [...new Set(t.routines.map((r) => r.id))]
  db.prepare('INSERT OR IGNORE INTO room_post_lineage(room_id, seq, user_id, from_convo_id, own, person, routines, created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(roomId, seq, userId, convoId, own ? 1 : 0, t.person ? 1 : 0, routines.length ? JSON.stringify(routines) : null, now)
  return true
}
