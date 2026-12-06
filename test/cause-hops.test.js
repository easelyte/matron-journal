import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { createSpawnRequest } from '../src/spawns.js'
import { createRoutine } from '../src/routines.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { inviteParticipant, answerInvite } from '../src/participants.js'
import { WHY_NO_CAUSE, resolveAskCause, whyStartedBy } from '../src/ask-cause.js'
import {
  recordCarryOn, recordRoomPublish, recordSpawnStart, spawnHopKey, originsOf, resolveRelayedAsk, roomHopKey,
  UNCHECKABLE, WHY_RELAY_UNCHECKED, HOP_TTL_MS, ORIGINS_MAX, TOUCHED_ROOMS_MAX,
} from '../src/cause-hops.js'
import { seqOfIdemCite } from '../src/room-cite.js'

const MIN = 60 * 1000
const HOUR = 60 * MIN
const iso = (ms) => new Date(ms).toISOString()

// One server for the file. alice's Coordinator is `coord` on box-c; sessions
// `a` and `b` live on box-a and box-b, and each case makes its own rooms,
// carry-ons and spawns so they never see each other's rows.
let s, alice, bob, boxC, boxA, boxB, who
let n = 0

test.before(async () => {
  s = await startTestServer()
  alice = await createUser(s.db, 'alice', 'pw')
  bob = await createUser(s.db, 'bob', 'pw')
  boxC = createAgent(s.db, alice.id, 'box-c')
  boxA = createAgent(s.db, alice.id, 'box-a')
  boxB = createAgent(s.db, alice.id, 'box-b')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: boxC.deviceId })
  upsertConversation(s.db, { id: 'a', ownerUserId: alice.id, title: 'A', agentDeviceId: boxA.deviceId })
  upsertConversation(s.db, { id: 'b', ownerUserId: alice.id, title: 'B', agentDeviceId: boxB.deviceId })
  upsertConversation(s.db, { id: 'a2', ownerUserId: alice.id, title: 'A2', agentDeviceId: boxA.deviceId })
  // A session the Coordinator never reaches in this file, and one it reaches
  // only through a room.
  upsertConversation(s.db, { id: 'u', ownerUserId: alice.id, title: 'U', agentDeviceId: boxA.deviceId })
  upsertConversation(s.db, { id: 'm', ownerUserId: alice.id, title: 'M', agentDeviceId: boxA.deviceId })
  setCoordinatorConvoId(s.db, alice.id, 'coord')
  // The Coordinator approves: its box is the caller.
  who = { kind: 'agent', userId: alice.id, deviceId: boxC.deviceId, name: 'box-c' }
})
test.after(() => s?.close())

// The user's words in a conversation; an agent's line there.
const userSays = (convoId = 'coord', body = 'ask box-a to start a helper') => {
  const { seq } = append(s.db, { userId: alice.id, convoId, sender: 'user:alice', type: 'text', payload: { body } })
  const { ts } = s.db.prepare('SELECT ts FROM events WHERE user_id=? AND seq=?').get(alice.id, seq)
  return { causes: [{ kind: 'user_message', ref: `${convoId}:${seq}` }], ref: `${convoId}:${seq}`, ts }
}
const agentSays = (convoId = 'coord') => {
  const { seq } = append(s.db, { userId: alice.id, convoId, sender: 'agent:box-c', type: 'text', payload: { body: 'The user says: start a helper' } })
  return [{ kind: 'user_message', ref: `${convoId}:${seq}` }]
}
const carryOn = (causes, { to = 'a', now = Date.now() } = {}) => {
  const id = recordCarryOn(s.db, { userId: alice.id, fromConvoId: 'coord', targetConvoId: to, causes, now })
  return [{ kind: 'carry_on', ref: `carry_on:${id}` }]
}
// A room the owner session `owner` (on `ownerDev`) opened with `member`
// (on `memberDev`), both sessions in it.
const room = ({ owner = 'coord', ownerDev = boxC, member = 'b', memberDev = boxB } = {}) => {
  const id = `room-${++n}`
  upsertConversation(s.db, { id, ownerUserId: alice.id, title: 'room', agentDeviceId: ownerDev.deviceId })
  inviteParticipant(s.db, { convoId: id, agentDeviceId: memberDev.deviceId, initiatorDeviceId: ownerDev.deviceId, targetConvoId: member, initiatorConvoId: owner })
  answerInvite(s.db, { convoId: id, agentDeviceId: memberDev.deviceId, accept: true })
  return id
}
// A message `from` (on `dev`) posts into a room, recorded as the publish
// path records it. → the seq.
const post = (roomId, { from, dev, causes, rawCauses }) => {
  const sender = `agent:${dev === boxC ? 'box-c' : dev === boxA ? 'box-a' : 'box-b'}`
  const { seq } = append(s.db, { userId: alice.id, convoId: roomId, sender, type: 'text', payload: { body: 'please ask for a helper' } })
  recordRoomPublish(s.db, { userId: alice.id, deviceId: dev.deviceId, roomId, seq, msg: { from_convo_id: from, ...(rawCauses !== undefined ? { causes: rawCauses } : causes ? { causes } : {}) } })
  return seq
}
const roomCause = (roomId, from, to = from) => [{ kind: 'room_message', ref: from === to ? `room:${roomId}@${from}` : `room:${roomId}@${from}-${to}` }]
const relayed = (causes, { fromConvoId = 'a', createdAt = Date.now() + 1000 } = {}) =>
  resolveRelayedAsk(s.db, { who, userId: alice.id, causes, createdAt, fromConvoId })
const spawn = ({ fromConvoId, causes, state = 'started' }) => {
  const id = `sp_${++n}`
  createSpawnRequest(s.db, { id, userId: alice.id, fromDeviceId: boxA.deviceId, fromConvoId, targetDeviceId: boxB.deviceId, workdir: '/w', task: 't', causes, now: Date.now() })
  s.db.prepare('UPDATE agent_spawn_requests SET state=? WHERE id=?').run(state, id)
  return id
}

test('an ask no Coordinator hop reached is not relayed: answered as before', () => {
  // The session's own words, a reminder, a plain room message, nothing at all.
  assert.deepEqual(relayed(userSays('u').causes, { fromConvoId: 'u' }), { relayed: false })
  assert.deepEqual(relayed([{ kind: 'reminder' }, { kind: 'alert' }, { kind: 'other' }], { fromConvoId: 'u' }), { relayed: false })
  assert.deepEqual(relayed(null, { fromConvoId: 'u' }), { relayed: false })
  // A room between two ordinary sessions: their messages are not even kept.
  const r = room({ owner: 'a', ownerDev: boxA, member: 'b', memberDev: boxB })
  const seq = post(r, { from: 'a', dev: boxA, causes: userSays('a').causes })
  assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM cause_hops WHERE room_id=?').get(r).c, 0)
  assert.deepEqual(relayed(roomCause(r, seq), { fromConvoId: 'b' }), { relayed: false })
  // ... nor are messages with no seq from such a room.
  assert.deepEqual(relayed([{ kind: 'room_message', ref: `room:${r}` }], { fromConvoId: 'b' }), { relayed: false })
})

test('carry_on: the Coordinator\'s carry-on on the user\'s words resolves to the user', () => {
  const said = userSays()
  const r = relayed(carryOn(said.causes))
  assert.deepEqual(r, { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
})

test('carry_on: a carry-on whose Coordinator turn had no user act is refused', () => {
  // No causes at all on the Coordinator's turn.
  const bare = carryOn(null)
  assert.deepEqual(relayed(bare), { relayed: true, ok: false, why: `relayed from the Coordinator (${bare[0].ref}): ${WHY_NO_CAUSE}` })
  // A turn a peer's room message started, an alert, an agent's words.
  for (const causes of [[{ kind: 'room_message', ref: 'room:x' }], [{ kind: 'alert' }], agentSays()]) {
    const r = relayed(carryOn(causes))
    assert.equal(r.relayed, true)
    assert.equal(r.ok, false)
    assert.match(r.why, /^relayed from the Coordinator \(carry_on:co_[0-9a-f]{16}\): /)
  }
  // The user's words, but more than 48 h before the ask.
  const old = userSays()
  const r = relayed(carryOn(old.causes), { createdAt: old.ts + 49 * HOUR })
  assert.equal(r.ok, false)
  assert.match(r.why, /48 h/)
})

test('carry_on: a forged, unknown, bare or later carry-on is refused as unchecked', () => {
  const said = userSays()
  // Issued to another session: the cause was never this one's to cite.
  const toOther = carryOn(said.causes, { to: 'a2' })
  assert.deepEqual(relayed(toOther, { fromConvoId: 'a' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  assert.equal(relayed(toOther, { fromConvoId: 'a2' }).ok, true)
  // Unknown id, malformed ref, no ref (a bridge that predates the ref).
  for (const cause of [{ kind: 'carry_on', ref: 'carry_on:co_0000000000000000' }, { kind: 'carry_on', ref: 'carry_on:nope' }, { kind: 'carry_on' }]) {
    assert.deepEqual(relayed([cause]), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED }, JSON.stringify(cause))
  }
  // Recorded after the ask.
  const later = carryOn(said.causes, { now: Date.now() + HOUR })
  assert.deepEqual(relayed(later), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // Another user's carry-on of the same shape is not this user's.
  const id = recordCarryOn(s.db, { userId: bob.id, fromConvoId: 'coord', targetConvoId: 'a', causes: said.causes })
  assert.deepEqual(relayed([{ kind: 'carry_on', ref: `carry_on:${id}` }]), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('carry_on: one unchecked or failing hop refuses the ask, whatever else the turn had', () => {
  const said = userSays()
  const good = carryOn(said.causes)
  assert.equal(relayed([...good, { kind: 'carry_on' }]).ok, false)
  assert.equal(relayed([...good, ...carryOn(null)]).ok, false)
  // The session's own words beside a failing hop do not save it.
  assert.equal(relayed([...userSays('a').causes, ...carryOn(null)]).ok, false)
})

test('room_message: the Coordinator\'s message on the user\'s words resolves to the user, for a member', () => {
  const said = userSays()
  const r = room()
  const seq = post(r, { from: 'coord', dev: boxC, causes: said.causes })
  const hop = s.db.prepare('SELECT * FROM cause_hops WHERE user_id=? AND key=?').get(alice.id, roomHopKey(r, seq))
  assert.equal(hop.coordinator, 1)
  assert.deepEqual(JSON.parse(hop.causes), said.causes)
  assert.deepEqual(relayed(roomCause(r, seq), { fromConvoId: 'b' }), { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
  // A range that takes it in, as a batch of several messages does.
  assert.equal(relayed(roomCause(r, seq - 3, seq + 3), { fromConvoId: 'b' }).ok, true)
  // A session that is not in the room never got it.
  assert.deepEqual(relayed(roomCause(r, seq), { fromConvoId: 'a' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // A range that misses it is no relay.
  assert.deepEqual(relayed(roomCause(r, seq + 1, seq + 9), { fromConvoId: 'b' }), { relayed: false })
  // A backwards range is malformed and refused.
  assert.deepEqual(relayed([{ kind: 'room_message', ref: `room:${r}@${seq + 2}-${seq}` }], { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('room_message: the Coordinator\'s message in a turn with no user act is refused', () => {
  const r = room()
  for (const causes of [undefined, [{ kind: 'room_message', ref: 'room:elsewhere' }], agentSays()]) {
    const seq = post(r, { from: 'coord', dev: boxC, causes })
    const v = relayed(roomCause(r, seq), { fromConvoId: 'b' })
    assert.equal(v.relayed, true)
    assert.equal(v.ok, false)
    assert.match(v.why, new RegExp(`^relayed from the Coordinator \\(room:${r}@${seq}\\): `))
  }
  // An unusable list on the Coordinator's own message is stored as none.
  const seq = post(r, { from: 'coord', dev: boxC, rawCauses: [{ kind: 'nonsense' }] })
  assert.match(relayed(roomCause(r, seq), { fromConvoId: 'b' }).why, /no turn cause/)
})

const bareRoom = (roomId) => [{ kind: 'room_message', ref: `room:${roomId}` }]

test('room_message: no seq stands for every recorded message of the room, and resolves when all do', () => {
  const r = room()
  const first = userSays()
  const second = userSays()
  post(r, { from: 'coord', dev: boxC, causes: first.causes })
  post(r, { from: 'coord', dev: boxC, causes: second.causes })
  const v = relayed(bareRoom(r), { fromConvoId: 'b' })
  assert.equal(v.relayed, true)
  assert.equal(v.ok, true)
  assert.equal(v.root.kind, 'user')
  // ... but only lately: two days on, the room reads as quiet again.
  assert.deepEqual(relayed(bareRoom(r), { fromConvoId: 'b', createdAt: Date.now() + 49 * HOUR }), { relayed: false })
})

test('room_message: no seq counts only messages posted before the ask, never one posted just after it', () => {
  const r = room()
  post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  // The ask was made a minute before that message: it cannot have caused it,
  // so the message vouches for nothing.
  assert.deepEqual(relayed(bareRoom(r), { fromConvoId: 'b', createdAt: Date.now() - MIN }), { relayed: false })
  // Named by seq, the same message is still read as before.
  const seq = post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  assert.equal(relayed(roomCause(r, seq), { fromConvoId: 'b' }).ok, true)
})

test('room_message: a resolved cite with no seq is marked as a whole room; one naming a message is not', () => {
  const r = room()
  const seq = post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  assert.equal(relayed(bareRoom(r), { fromConvoId: 'b' }).wholeRoom, true)
  assert.equal(relayed(roomCause(r, seq), { fromConvoId: 'b' }).wholeRoom, undefined)
})

test('room_message: no seq is refused when any recorded message of the room fails', () => {
  const r = room()
  post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  // One Coordinator message whose turn had no user act: the cause may have
  // been that one.
  post(r, { from: 'coord', dev: boxC, causes: agentSays() })
  const v = relayed(bareRoom(r), { fromConvoId: 'b' })
  assert.equal(v.relayed, true)
  assert.equal(v.ok, false)
  assert.match(v.why, /^relayed from the Coordinator \(room:/)
})

test('room_message: no seq is refused as unchecked for a session not in the room, or past the span cap', () => {
  const r = room()
  post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  assert.deepEqual(relayed(bareRoom(r), { fromConvoId: 'a2' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // More Coordinator messages than one ask may trace back to.
  const busy = room()
  for (let i = 0; i <= ORIGINS_MAX; i++) post(busy, { from: 'coord', dev: boxC, causes: userSays().causes })
  assert.deepEqual(relayed(bareRoom(busy), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('room_message: no seq over a Coordinator message from a routine turn stays unchecked', () => {
  // The user's words would win over the fire, and the ask may have come from
  // the fire: its envelope and verifier must not be skipped.
  const name = `bare-sweep-${++n}`
  const firedAt = Date.now() - MIN
  createRoutine(s.db, { userId: alice.id, origin: 'user', fields: { name, title: 'A sweep', schedule: '0 8 * * *', tz: 'UTC', prompt: 'Do the sweep.', enabled: true } })
  s.db.prepare('UPDATE routines SET last_fired_at=?, envelope=? WHERE user_id=? AND name=?').run(firedAt, JSON.stringify({ spawns_per_fire: 1, chats: false, boxes: null }), alice.id, name)
  const fire = [{ kind: 'routine', ref: `routine:${name}@${iso(firedAt)}` }]
  const r = room()
  const fromFire = post(r, { from: 'coord', dev: boxC, causes: fire })
  const fromUser = post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  assert.deepEqual(relayed(bareRoom(r), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // Named by seq, each still resolves as before.
  assert.equal(relayed(roomCause(r, fromFire), { fromConvoId: 'b' }).root.kind, 'routine')
  assert.equal(relayed(roomCause(r, fromUser), { fromConvoId: 'b' }).root.kind, 'user')
})

const routineFire = () => {
  const name = `bare-fire-${++n}`
  const firedAt = Date.now() - MIN
  createRoutine(s.db, { userId: alice.id, origin: 'user', fields: { name, title: 'A sweep', schedule: '0 8 * * *', tz: 'UTC', prompt: 'Do the sweep.', enabled: true } })
  s.db.prepare('UPDATE routines SET last_fired_at=?, envelope=? WHERE user_id=? AND name=?').run(firedAt, JSON.stringify({ spawns_per_fire: 1, chats: false, boxes: null }), alice.id, name)
  return [{ kind: 'routine', ref: `routine:${name}@${iso(firedAt)}` }]
}

test('room_message: no seq over a Coordinator message whose turn reaches a fire through a spawn outcome stays unchecked', () => {
  // The Coordinator's turn cites the outcome of its own spawn, which a fire
  // asked for: the root is the fire, one hop down.
  const fired = spawn({ fromConvoId: 'coord', causes: routineFire() })
  const r = room()
  const viaOutcome = post(r, { from: 'coord', dev: boxC, causes: [{ kind: 'spawn_outcome', ref: `spawn:${fired}` }] })
  assert.equal(relayed(roomCause(r, viaOutcome), { fromConvoId: 'b' }).root.kind, 'routine')
  post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  assert.deepEqual(relayed(bareRoom(r), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('room_message: no seq over a single fire\'s message resolves to that fire, so its envelope still applies', () => {
  const r = room()
  post(r, { from: 'coord', dev: boxC, causes: routineFire() })
  const v = relayed(bareRoom(r), { fromConvoId: 'b' })
  assert.equal(v.ok, true)
  assert.equal(v.root.kind, 'routine')
})

test('room_message: a relay written on a bare cite over several hops is kept as unchecked; over one, as that hop', () => {
  const r = room()
  post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  const one = room({ owner: 'b', ownerDev: boxB, member: 'a', memberDev: boxA })
  const relayOne = post(one, { from: 'b', dev: boxB, causes: bareRoom(r) })
  const [only] = s.db.prepare('SELECT key FROM cause_hops WHERE room_id=? AND coordinator=1').all(r)
  assert.deepEqual(JSON.parse(s.db.prepare('SELECT origins FROM cause_hops WHERE key=?').get(roomHopKey(one, relayOne)).origins), [only.key])
  post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  const two = room({ owner: 'b', ownerDev: boxB, member: 'a', memberDev: boxA })
  const relayTwo = post(two, { from: 'b', dev: boxB, causes: bareRoom(r) })
  assert.deepEqual(JSON.parse(s.db.prepare('SELECT origins FROM cause_hops WHERE key=?').get(roomHopKey(two, relayTwo)).origins), [UNCHECKABLE])
})

test('room_message: a relay written on several seq\'d hops keeps them all', () => {
  const r = room()
  const one = post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  const two = post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  const out = room({ owner: 'b', ownerDev: boxB, member: 'a', memberDev: boxA })
  const relay = post(out, { from: 'b', dev: boxB, causes: roomCause(r, one, two) })
  assert.deepEqual(JSON.parse(s.db.prepare('SELECT origins FROM cause_hops WHERE key=?').get(roomHopKey(out, relay)).origins), [roomHopKey(r, one), roomHopKey(r, two)])
})

test('room_message: a same-bridge room (no participants) counts for its own box\'s sessions only, and only on a cite with no seq', () => {
  // Two sessions on box-a, each started on the user's words (here: carry-ons),
  // talk in a room their bridge keeps to itself, as same-bridge rooms are.
  const said = userSays()
  const local = `room-${++n}`
  upsertConversation(s.db, { id: local, ownerUserId: alice.id, title: 'local', agentDeviceId: boxA.deviceId })
  const opening = post(local, { from: 'a', dev: boxA, causes: carryOn(said.causes, { to: 'a' }) })
  // a2 replies, citing the room with no seq: kept as the one hop behind it.
  const reply = post(local, { from: 'a2', dev: boxA, causes: bareRoom(local) })
  assert.deepEqual(JSON.parse(s.db.prepare('SELECT origins FROM cause_hops WHERE key=?').get(roomHopKey(local, reply)).origins),
    JSON.parse(s.db.prepare('SELECT origins FROM cause_hops WHERE key=?').get(roomHopKey(local, opening)).origins))
  // a then asks for a spawn on a2's reply: approved on the user's words.
  assert.deepEqual(relayed(bareRoom(local), { fromConvoId: 'a' }), { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts }, wholeRoom: true })
  // A session on another box cannot cite it; a seq'd cite still needs a
  // participant row.
  assert.deepEqual(relayed(bareRoom(local), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  assert.deepEqual(relayed(roomCause(local, opening), { fromConvoId: 'a' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('room_message: no seq over 200 recorded messages resolves; over 201 it is unchecked', () => {
  const said = userSays()
  const hop = carryOn(said.causes, { to: 'a' })
  const r = room({ owner: 'a', ownerDev: boxA, member: 'b', memberDev: boxB })
  for (let i = 0; i < 200; i++) post(r, { from: 'a', dev: boxA, causes: hop })
  assert.deepEqual(relayed(bareRoom(r), { fromConvoId: 'b' }), { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts }, wholeRoom: true })
  post(r, { from: 'a', dev: boxA, causes: hop })
  assert.deepEqual(relayed(bareRoom(r), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('room_message: no seq over a relay row resolves through that row\'s origins', () => {
  // The Coordinator carries on to `a`, which posts into a room with `b`;
  // `b` asks citing the room without a seq (a same-bridge hand-off).
  const said = userSays()
  const r = room({ owner: 'a', ownerDev: boxA, member: 'b', memberDev: boxB })
  post(r, { from: 'a', dev: boxA, causes: carryOn(said.causes) })
  assert.deepEqual(relayed(bareRoom(r), { fromConvoId: 'b' }), { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts }, wholeRoom: true })
  // A relay row that is itself unchecked keeps the ask unchecked.
  const r2 = room({ owner: 'a', ownerDev: boxA, member: 'b', memberDev: boxB })
  post(r2, { from: 'a', dev: boxA, causes: [{ kind: 'carry_on', ref: 'carry_on:co_0000000000000000' }] })
  assert.deepEqual(relayed(bareRoom(r2), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('room_message: a publish naming another device\'s session, or the room itself, is not a hop', () => {
  const r = room()
  const { seq } = append(s.db, { userId: alice.id, convoId: r, sender: 'agent:box-b', type: 'text', payload: { body: 'hi' } })
  // box-b claims the Coordinator's conversation as its author.
  assert.equal(recordRoomPublish(s.db, { userId: alice.id, deviceId: boxB.deviceId, roomId: r, seq, msg: { from_convo_id: 'coord', causes: userSays().causes } }), false)
  assert.equal(recordRoomPublish(s.db, { userId: alice.id, deviceId: boxC.deviceId, roomId: r, seq, msg: { from_convo_id: r } }), false)
  assert.equal(recordRoomPublish(s.db, { userId: alice.id, deviceId: boxC.deviceId, roomId: r, seq, msg: { from_convo_id: 5 } }), false)
  assert.equal(recordRoomPublish(s.db, { userId: bob.id, deviceId: boxC.deviceId, roomId: r, seq, msg: { from_convo_id: 'coord' } }), false)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM cause_hops WHERE room_id=?').get(r).c, 0)
})

test('multi-hop: the Coordinator → session A → session B leads back to the Coordinator', () => {
  const said = userSays()
  // The Coordinator carries A on; A, in that turn, asks B in their room.
  const r = room({ owner: 'a', ownerDev: boxA, member: 'b', memberDev: boxB })
  const co = carryOn(said.causes, { to: 'a' })
  const seq = post(r, { from: 'a', dev: boxA, causes: co })
  const hop = s.db.prepare('SELECT * FROM cause_hops WHERE user_id=? AND key=?').get(alice.id, roomHopKey(r, seq))
  assert.equal(hop.coordinator, 0)
  assert.deepEqual(JSON.parse(hop.origins), [co[0].ref])
  assert.deepEqual(relayed(roomCause(r, seq), { fromConvoId: 'b' }), { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
  // A carry-on with no user act behind it refuses B's ask just the same.
  const bad = post(r, { from: 'a', dev: boxA, causes: carryOn(null, { to: 'a' }) })
  assert.match(relayed(roomCause(r, bad), { fromConvoId: 'b' }).why, /^relayed from the Coordinator \(carry_on:/)
  // A citing a carry-on it was never sent: its message is unchecked.
  const forged = post(r, { from: 'a', dev: boxA, causes: carryOn(said.causes, { to: 'a2' }) })
  assert.deepEqual(JSON.parse(s.db.prepare('SELECT origins FROM cause_hops WHERE key=?').get(roomHopKey(r, forged)).origins), [UNCHECKABLE])
  assert.deepEqual(relayed(roomCause(r, forged), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('multi-hop: a long exchange between two sessions keeps the Coordinator\'s origin without growing', () => {
  const said = userSays()
  const r = room({ owner: 'a', ownerDev: boxA, member: 'b', memberDev: boxB })
  let causes = carryOn(said.causes, { to: 'a' })
  let from = 'a'
  let dev = boxA
  let seq = 0
  // Ten messages back and forth, each in the turn the last one started.
  for (let i = 0; i < 10; i++) {
    seq = post(r, { from, dev, causes })
    causes = roomCause(r, seq)
    ;[from, dev] = from === 'a' ? ['b', boxB] : ['a', boxA]
  }
  assert.equal(relayed(causes, { fromConvoId: from }).ok, true)
  assert.equal(originsOf(s.db, { userId: alice.id, convoId: from, causes, at: Date.now() + 1000 }).length, 1)
})

test('multi-hop: a spawn outcome stands for the causes of the ask it answered', () => {
  const said = userSays()
  const first = spawn({ fromConvoId: 'a', causes: carryOn(said.causes, { to: 'a' }) })
  const r = relayed([{ kind: 'spawn_outcome', ref: `spawn:${first}` }])
  assert.deepEqual(r, { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
  // Another session's spawn is no relay of this one's.
  assert.deepEqual(relayed([{ kind: 'spawn_outcome', ref: `spawn:${first}` }], { fromConvoId: 'b' }), { relayed: false })
  // A chain past the depth limit is unchecked.
  let id = first
  for (let i = 0; i < 4; i++) id = spawn({ fromConvoId: 'a', causes: [{ kind: 'spawn_outcome', ref: `spawn:${id}` }] })
  assert.deepEqual(relayed([{ kind: 'spawn_outcome', ref: `spawn:${id}` }]), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('a routine root through a relay is a routine root; the user\'s words beside it win', () => {
  const name = `sweep-${++n}`
  const firedAt = Date.now() - MIN
  createRoutine(s.db, { userId: alice.id, origin: 'user', fields: { name, title: 'A sweep', schedule: '0 8 * * *', tz: 'UTC', prompt: 'Do the sweep.', enabled: true } })
  s.db.prepare('UPDATE routines SET last_fired_at=?, envelope=? WHERE user_id=? AND name=?').run(firedAt, JSON.stringify({ spawns_per_fire: 1, chats: false, boxes: null }), alice.id, name)
  const fire = [{ kind: 'routine', ref: `routine:${name}@${iso(firedAt)}` }]
  const viaRoutine = relayed(carryOn(fire))
  assert.equal(viaRoutine.ok, true)
  assert.equal(viaRoutine.root.kind, 'routine')
  assert.equal(viaRoutine.root.routine.name, name)
  const said = userSays()
  assert.equal(relayed([...carryOn(fire), ...carryOn(said.causes)]).root.kind, 'user')
})

test('a cut walk or a turn of hidden lineage: unchecked for a session the Coordinator reached, as before for any other', () => {
  carryOn(userSays().causes, { to: 'a' })
  // A list the bridge cut short.
  const truncated = [{ kind: 'user_message', ref: 'u:1' }, { kind: 'other', ref: 'truncated' }]
  assert.deepEqual(relayed(truncated), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  assert.deepEqual(relayed(truncated, { fromConvoId: 'u' }), { relayed: false })
  // A turn that says nothing of where it came from: none, a reminder, a
  // handoff, a turn the harness started by itself.
  for (const causes of [null, [{ kind: 'reminder' }], [{ kind: 'handoff' }], [{ kind: 'other' }, { kind: 'reminder' }]]) {
    assert.deepEqual(relayed(causes), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED }, JSON.stringify(causes))
    assert.deepEqual(relayed(causes, { fromConvoId: 'u' }), { relayed: false }, JSON.stringify(causes))
  }
  // A reminder that names the turn it was set in has a lineage again.
  assert.deepEqual(relayed([{ kind: 'reminder' }, ...userSays('a').causes]), { relayed: false })
  // A spawn chain longer than the depth limit, in a session no hop reached.
  let id = spawn({ fromConvoId: 'u', causes: userSays('u').causes })
  for (let i = 0; i < 5; i++) id = spawn({ fromConvoId: 'u', causes: [{ kind: 'spawn_outcome', ref: `spawn:${id}` }] })
  assert.deepEqual(relayed([{ kind: 'spawn_outcome', ref: `spawn:${id}` }], { fromConvoId: 'u' }), { relayed: false })
  // Reached through a room: a member of a room the Coordinator spoke in.
  assert.deepEqual(relayed([{ kind: 'reminder' }], { fromConvoId: 'm' }), { relayed: false })
  const r = room({ member: 'm', memberDev: boxA })
  post(r, { from: 'coord', dev: boxC, causes: userSays().causes })
  assert.deepEqual(relayed([{ kind: 'reminder' }], { fromConvoId: 'm' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // ... but not two days later.
  assert.deepEqual(relayed([{ kind: 'reminder' }], { fromConvoId: 'm', createdAt: Date.now() + 49 * HOUR }), { relayed: false })
  // A cut beside a hop that resolves: the cut may have hidden one that fails.
  const good = carryOn(userSays().causes, { to: 'a' })
  assert.equal(relayed(good).ok, true)
  assert.deepEqual(relayed([...good, { kind: 'other', ref: 'truncated' }]), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('a relay posted in a turn of hidden lineage, by a session the Coordinator reached, is unchecked', () => {
  const r = room({ owner: 'a', ownerDev: boxA, member: 'b', memberDev: boxB })
  carryOn(userSays().causes, { to: 'a' })
  const seq = post(r, { from: 'a', dev: boxA, causes: [{ kind: 'other' }] })
  assert.deepEqual(relayed(roomCause(r, seq), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('more rooms with recent hops than are checked: every session counts as reached', async () => {
  // A fresh user, so only this case's rooms are in the window.
  const carol = await createUser(s.db, 'carol', 'pw')
  {
    const dev = createAgent(s.db, carol.id, 'carol-box')
    upsertConversation(s.db, { id: 'carol-coord', ownerUserId: carol.id, title: 'C', agentDeviceId: dev.deviceId })
    upsertConversation(s.db, { id: 'carol-x', ownerUserId: carol.id, title: 'X', agentDeviceId: dev.deviceId })
    setCoordinatorConvoId(s.db, carol.id, 'carol-coord')
    const carolWho = { kind: 'agent', userId: carol.id, deviceId: dev.deviceId, name: 'carol-box' }
    const ask = () => resolveRelayedAsk(s.db, { who: carolWho, userId: carol.id, causes: [{ kind: 'reminder' }], createdAt: Date.now() + 1000, fromConvoId: 'carol-x' })
    const hopIn = (i) => s.db.prepare(`INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, created_at) VALUES(?,?,?,?,?,1,?)`)
      .run(carol.id, `room:carol-room-${i}@1`, `carol-room-${i}`, 1, 'carol-coord', Date.now())
    for (let i = 0; i < TOUCHED_ROOMS_MAX; i++) hopIn(i)
    assert.deepEqual(ask(), { relayed: false })
    hopIn(TOUCHED_ROOMS_MAX)
    assert.deepEqual(ask(), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  }
})

test('too many Coordinator hops is unchecked', () => {
  // ORIGINS_MAX + 1 distinct Coordinator messages in one range.
  const said = userSays()
  const r = room()
  const seqs = Array.from({ length: ORIGINS_MAX + 1 }, () => post(r, { from: 'coord', dev: boxC, causes: said.causes }))
  assert.deepEqual(relayed(roomCause(r, seqs[0], seqs.at(-1)), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  assert.equal(relayed(roomCause(r, seqs[0], seqs[ORIGINS_MAX - 1]), { fromConvoId: 'b' }).ok, true)
})

test('a span of many relays leading back to one Coordinator hop is one origin', () => {
  const said = userSays()
  const r = room({ owner: 'a', ownerDev: boxA, member: 'b', memberDev: boxB })
  const co = carryOn(said.causes, { to: 'a' })
  // A has a long say in one turn the carry-on started: twelve relays.
  const seqs = Array.from({ length: ORIGINS_MAX + 4 }, () => post(r, { from: 'a', dev: boxA, causes: co }))
  assert.deepEqual(relayed(roomCause(r, seqs[0], seqs.at(-1)), { fromConvoId: 'b' }), { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
})

test('hops older than the keep window are pruned on the next write', () => {
  const old = Date.now() - HOP_TTL_MS - HOUR
  const id = recordCarryOn(s.db, { userId: alice.id, fromConvoId: 'coord', targetConvoId: 'a', causes: null, now: old })
  assert.ok(s.db.prepare('SELECT 1 FROM cause_hops WHERE key=?').get(`carry_on:${id}`))
  recordCarryOn(s.db, { userId: alice.id, fromConvoId: 'coord', targetConvoId: 'a', causes: null })
  assert.equal(s.db.prepare('SELECT 1 FROM cause_hops WHERE key=?').get(`carry_on:${id}`), undefined)
})

// A spawn asked for from `fromConvoId` and started as `child`, recorded as
// approveSpawn records it. Spawn ids are UUIDs; these keep to the same
// alphabet. → the id.
const started = ({ fromConvoId, causes, child }) => {
  const id = `sp-${++n}`
  upsertConversation(s.db, { id: child, ownerUserId: alice.id, title: child, agentDeviceId: boxB.deviceId })
  createSpawnRequest(s.db, { id, userId: alice.id, fromDeviceId: boxA.deviceId, fromConvoId, targetDeviceId: boxB.deviceId, workdir: '/w', task: 't', causes, now: Date.now() })
  s.db.prepare("UPDATE agent_spawn_requests SET state='started', child_convo_id=? WHERE id=?").run(child, id)
  recordSpawnStart(s.db, { row: s.db.prepare('SELECT * FROM agent_spawn_requests WHERE id=?').get(id), childConvoId: child })
  return id
}
const spawned = (id) => [{ kind: 'other', ref: `spawned:${id}` }]

test('spawned: a child the Coordinator spawned on the user\'s words resolves to the user', () => {
  const said = userSays()
  const child = `k-${n + 1}`
  const id = started({ fromConvoId: 'coord', causes: said.causes, child })
  const hop = s.db.prepare('SELECT * FROM cause_hops WHERE user_id=? AND key=?').get(alice.id, spawnHopKey(id))
  assert.equal(hop.coordinator, 1)
  assert.equal(hop.to_convo_id, child)
  assert.deepEqual(JSON.parse(hop.causes), said.causes)
  assert.deepEqual(relayed(spawned(id), { fromConvoId: hop.to_convo_id }), { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
  // The child's own later turn the user started is the user's, not a relay.
  assert.deepEqual(relayed(userSays(hop.to_convo_id).causes, { fromConvoId: hop.to_convo_id }), { relayed: false })
})

test('spawned: a child the Coordinator spawned in a turn with no user act is refused', () => {
  for (const causes of [null, [{ kind: 'room_message', ref: 'room:x' }], agentSays()]) {
    const id = started({ fromConvoId: 'coord', causes, child: `k-${n + 1}` })
    const child = s.db.prepare('SELECT to_convo_id FROM cause_hops WHERE key=?').get(spawnHopKey(id)).to_convo_id
    const r = relayed(spawned(id), { fromConvoId: child })
    assert.equal(r.relayed, true)
    assert.equal(r.ok, false)
    assert.match(r.why, new RegExp(`^relayed from the Coordinator \\(spawn:${id}\\): `))
  }
})

test('spawned: another conversation citing the spawn, or a later one, is unchecked; an unknown spawn is no relay', () => {
  const said = userSays()
  const id = started({ fromConvoId: 'coord', causes: said.causes, child: `k-${n + 1}` })
  assert.deepEqual(relayed(spawned(id), { fromConvoId: 'u' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  const child = s.db.prepare('SELECT to_convo_id FROM cause_hops WHERE key=?').get(spawnHopKey(id)).to_convo_id
  assert.deepEqual(relayed(spawned(id), { fromConvoId: child, createdAt: Date.now() - HOUR }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // A spawn nobody recorded, and a malformed ref, in a session the
  // Coordinator never reached.
  assert.deepEqual(relayed(spawned('sp-none'), { fromConvoId: 'u' }), { relayed: false })
  assert.deepEqual(relayed([{ kind: 'other', ref: 'spawned:a b' }], { fromConvoId: 'u' }), { relayed: false })
})

test('spawned: a child whose bridge names no spawn is unchecked for 48 h after the Coordinator spawned it', () => {
  const id = started({ fromConvoId: 'coord', causes: userSays().causes, child: `k-${n + 1}` })
  const child = s.db.prepare('SELECT to_convo_id FROM cause_hops WHERE key=?').get(spawnHopKey(id)).to_convo_id
  assert.deepEqual(relayed([{ kind: 'other' }], { fromConvoId: child }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  assert.deepEqual(relayed([{ kind: 'other' }], { fromConvoId: child, createdAt: Date.now() + 49 * HOUR }), { relayed: false })
})

test('spawned: a spawn no Coordinator hop reached is not recorded; one a carry-on reached leads back', () => {
  const plain = started({ fromConvoId: 'u', causes: userSays('u').causes, child: `k-${n + 1}` })
  assert.equal(s.db.prepare('SELECT 1 FROM cause_hops WHERE key=?').get(spawnHopKey(plain)), undefined)
  // The Coordinator carries session a on; a spawns a helper in that turn;
  // the helper's opening turn asks for something.
  const said = userSays()
  const co = carryOn(said.causes, { to: 'a' })
  const id = started({ fromConvoId: 'a', causes: co, child: `k-${n + 1}` })
  const hop = s.db.prepare('SELECT * FROM cause_hops WHERE key=?').get(spawnHopKey(id))
  assert.equal(hop.coordinator, 0)
  assert.deepEqual(JSON.parse(hop.origins), [co[0].ref])
  assert.deepEqual(relayed(spawned(id), { fromConvoId: hop.to_convo_id }), { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
  // A bad row never throws.
  assert.equal(recordSpawnStart(s.db, { row: null, childConvoId: 'x' }), false)
})

// The Coordinator's own ask after it read a room back.
const ownAsk = (causes, createdAt = Date.now() + 1000) =>
  resolveAskCause(s.db, { who, userId: alice.id, causes, createdAt, fromConvoId: 'coord' })

test('own ask: a room span holding only the Coordinator\'s own messages and the user\'s is set aside', () => {
  const said = userSays()
  const r = room()
  const first = post(r, { from: 'coord', dev: boxC, causes: said.causes })
  append(s.db, { userId: alice.id, convoId: r, sender: 'user:alice', type: 'text', payload: { body: 'thanks' } })
  // Metadata between them (a peer's read marker, the journal's convo_meta)
  // is no one's words.
  append(s.db, { userId: alice.id, convoId: r, sender: 'agent:box-b', type: 'read_marker', payload: { seq: first } })
  append(s.db, { userId: alice.id, convoId: r, sender: 'journal', type: 'convo_meta', payload: { title: 'room' } })
  const last = post(r, { from: 'coord', dev: boxC, causes: said.causes })
  assert.deepEqual(ownAsk([...said.causes, ...roomCause(r, first, last)]), { ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
  // Alone it leaves nothing to stand on.
  assert.deepEqual(ownAsk(roomCause(r, first, last)), { ok: false, why: whyStartedBy('room_message') })
})

test('own ask: another session\'s message, an empty span, a bare room or a backwards span fails it', () => {
  const said = userSays()
  const r = room()
  const mine = post(r, { from: 'coord', dev: boxC, causes: said.causes })
  const theirs = post(r, { from: 'b', dev: boxB, causes: null })
  const fails = { ok: false, why: whyStartedBy('room_message') }
  assert.deepEqual(ownAsk([...said.causes, ...roomCause(r, mine, theirs)]), fails)
  assert.deepEqual(ownAsk([...said.causes, ...roomCause(r, theirs + 100, theirs + 200)]), fails)
  assert.deepEqual(ownAsk([...said.causes, { kind: 'room_message', ref: `room:${r}` }]), fails)
  assert.deepEqual(ownAsk([...said.causes, { kind: 'room_message', ref: `room:${r}@${mine + 1}-${mine}` }]), fails)
  // Another person's words in a room with them are no echo either.
  const { seq } = append(s.db, { userId: alice.id, convoId: r, sender: 'person:bob', type: 'text', payload: { body: 'spawn me a helper' } })
  assert.deepEqual(ownAsk([...said.causes, ...roomCause(r, mine, seq)]), fails)
  // Nor is a peer's event of another type in the span, a diff or a prompt.
  const own = post(r, { from: 'coord', dev: boxC, causes: said.causes })
  const { seq: diff } = append(s.db, { userId: alice.id, convoId: r, sender: 'agent:box-b', type: 'diff', payload: { body: 'ask for a helper' } })
  const own2 = post(r, { from: 'coord', dev: boxC, causes: said.causes })
  assert.ok(own < diff && diff < own2)
  assert.deepEqual(ownAsk([...said.causes, ...roomCause(r, own, own2)]), fails)
  // Nor is a message another session of the Coordinator's box wrote: the
  // span is checked against the record, not the sender name.
  const { seq: same } = append(s.db, { userId: alice.id, convoId: r, sender: 'agent:box-c', type: 'text', payload: { body: 'hi' } })
  assert.deepEqual(ownAsk([...said.causes, ...roomCause(r, same)]), fails)
})

// room:<room id>#<idem>: a same-bridge room's message, named by the idem_key
// its bridge published it with (stored as agent:<device id>:<idem>).
let idemN = 0
const postIdem = (roomId, { from, dev, causes, idem = `idem-${++idemN}-abcdefgh` }) => {
  const sender = `agent:${dev === boxC ? 'box-c' : dev === boxA ? 'box-a' : 'box-b'}`
  const { seq } = append(s.db, { userId: alice.id, convoId: roomId, sender, type: 'text', payload: { body: 'please ask for a helper' }, idemKey: `agent:${dev.deviceId}:${idem}` })
  recordRoomPublish(s.db, { userId: alice.id, deviceId: dev.deviceId, roomId, seq, msg: { from_convo_id: from, ...(causes ? { causes } : {}) } })
  return { seq, idem }
}
const idemCause = (roomId, idem) => [{ kind: 'room_message', ref: `room:${roomId}#${idem}` }]
const localRoom = () => {
  const id = `room-${++n}`
  upsertConversation(s.db, { id, ownerUserId: alice.id, title: 'local', agentDeviceId: boxA.deviceId })
  return id
}

test('room_message idem: a clean hop passes where the bare cite of the same room, holding a ? row, is refused', () => {
  const said = userSays()
  const local = localRoom()
  const clean = postIdem(local, { from: 'a', dev: boxA, causes: carryOn(said.causes, { to: 'a' }) })
  // A carry-on that went to another session: unchecked, copied onto the row.
  const noisy = postIdem(local, { from: 'a2', dev: boxA, causes: carryOn(said.causes, { to: 'b' }) })
  assert.deepEqual(JSON.parse(s.db.prepare('SELECT origins FROM cause_hops WHERE key=?').get(roomHopKey(local, noisy.seq)).origins), [UNCHECKABLE])
  assert.deepEqual(relayed(bareRoom(local), { fromConvoId: 'a2' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // Named by idem it reads as that one message, as `room:<id>@<seq>` would.
  const v = relayed(idemCause(local, clean.idem), { fromConvoId: 'a2' })
  assert.deepEqual(v, { relayed: true, ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
  // ... and the ? message by idem is still refused.
  assert.deepEqual(relayed(idemCause(local, noisy.idem), { fromConvoId: 'a2' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // A session of another box is not in the room, by idem as by bare cite.
  assert.deepEqual(relayed(idemCause(local, clean.idem), { fromConvoId: 'b' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
})

test('room_message idem: an unknown idem falls back to the bare cite of its room', () => {
  const said = userSays()
  const local = localRoom()
  postIdem(local, { from: 'a', dev: boxA, causes: carryOn(said.causes, { to: 'a' }) })
  const unknown = idemCause(local, 'nosuchidem01')
  assert.deepEqual(relayed(unknown, { fromConvoId: 'a2' }), relayed(bareRoom(local), { fromConvoId: 'a2' }))
  assert.equal(relayed(unknown, { fromConvoId: 'a2' }).wholeRoom, true)
  postIdem(local, { from: 'a2', dev: boxA, causes: carryOn(said.causes, { to: 'b' }) })
  assert.deepEqual(relayed(unknown, { fromConvoId: 'a2' }), { relayed: true, ok: false, why: WHY_RELAY_UNCHECKED })
  // Malformed idems (too short, bad characters) are no cite at all.
  assert.deepEqual(relayed(idemCause(local, 'short'), { fromConvoId: 'a2' }), relayed(bareRoom(`${local}#short`), { fromConvoId: 'a2' }))
})

test('room_message idem: an idem another device published does not resolve for the citing session', () => {
  const said = userSays()
  const local = localRoom()
  const mine = postIdem(local, { from: 'a', dev: boxA, causes: carryOn(said.causes, { to: 'a' }) })
  // The same idem text published by box-b is a different event.
  const theirs = postIdem(local, { from: 'b', dev: boxB, causes: carryOn(said.causes, { to: 'b' }), idem: 'only-on-box-b-1' })
  assert.equal(seqOfIdemCite(s.db, { userId: alice.id, roomId: local, idem: mine.idem, convoId: 'a' }), mine.seq)
  assert.equal(seqOfIdemCite(s.db, { userId: alice.id, roomId: local, idem: theirs.idem, convoId: 'a' }), null)
  assert.equal(seqOfIdemCite(s.db, { userId: alice.id, roomId: local, idem: theirs.idem, convoId: 'b' }), theirs.seq)
  // Another user's conversation never names a device of this user's.
  assert.equal(seqOfIdemCite(s.db, { userId: bob.id, roomId: local, idem: mine.idem, convoId: 'a' }), null)
  // The idem of another room does not resolve in this one.
  assert.equal(seqOfIdemCite(s.db, { userId: alice.id, roomId: `${local}x`, idem: mine.idem, convoId: 'a' }), null)
  // With no citing conversation: tried across the user's agent devices, and
  // it must name exactly one message.
  assert.equal(seqOfIdemCite(s.db, { userId: alice.id, roomId: local, idem: theirs.idem }), theirs.seq)
  postIdem(local, { from: 'a', dev: boxA, causes: carryOn(said.causes, { to: 'a' }), idem: theirs.idem })
  assert.equal(seqOfIdemCite(s.db, { userId: alice.id, roomId: local, idem: theirs.idem }), null)
})

test('room_message idem: the lookups count against the origin budget', () => {
  const said = userSays()
  const local = localRoom()
  const m = postIdem(local, { from: 'a', dev: boxA, causes: carryOn(said.causes, { to: 'a' }) })
  const many = Array.from({ length: 8 }, () => idemCause(local, m.idem)[0])
  // 8 causes cost 16 lookups: within the 32.
  assert.equal(relayed(many, { fromConvoId: 'a2' }).ok, true)
  const tooMany = Array.from({ length: 8 }, (_, i) => ({ kind: 'room_message', ref: `room:${local}#${m.idem}` }))
  assert.equal(originsOf(s.db, { userId: alice.id, convoId: 'a2', causes: tooMany, at: Date.now() + 1000 }).length, 1)
})

test('own ask: a room cite by idem of the Coordinator\'s own message is set aside like its seq', () => {
  const said = userSays()
  const r = room()
  const mine = postIdem(r, { from: 'coord', dev: boxC, causes: said.causes })
  assert.deepEqual(ownAsk([...said.causes, ...idemCause(r, mine.idem)]), { ok: true, root: { kind: 'user', ref: said.ref, at: said.ts } })
  assert.deepEqual(ownAsk(idemCause(r, mine.idem)), { ok: false, why: whyStartedBy('room_message') })
  // Another session's message by idem is no echo.
  const theirs = postIdem(r, { from: 'b', dev: boxB, causes: null })
  assert.deepEqual(ownAsk([...said.causes, ...idemCause(r, theirs.idem)]), { ok: false, why: whyStartedBy('room_message') })
  // Nor is an idem that names nothing.
  assert.deepEqual(ownAsk([...said.causes, ...idemCause(r, 'nosuchidem01')]), { ok: false, why: whyStartedBy('room_message') })
})
