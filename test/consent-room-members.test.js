import test from 'node:test'
import assert from 'node:assert/strict'
import { createUser, createAgent } from '../src/auth.js'
import { getParticipant, recordJoined } from '../src/participants.js'
import { setDeviceConsentUserOnly, setDeviceProtected, pinDevicePrivate } from '../src/db.js'
import { fleet, parkInviteAsk, pending, answer } from './consent-fleet.js'

// A chat ask brings a new session into a room, where it can talk to every
// box already there. So a user-only, protected or private box that is
// already a member takes part in the ask just as the asker and the invitee
// do: the Coordinator may not approve it, and the card waits for the user.

const id = (f) => `room/${f.targetDev.deviceId}`
const addMember = (f, name, state = 'joined') => {
  const dev = createAgent(f.s.db, f.alice.id, name)
  recordJoined(f.s.db, { convoId: 'room', agentDeviceId: dev.deviceId, initiatorDeviceId: f.askerDev.deviceId })
  if (state !== 'joined') f.s.db.prepare('UPDATE convo_agents SET state=? WHERE convo_id=? AND agent_device_id=?').run(state, 'room', dev.deviceId)
  return dev
}
const decisions = (f) => f.s.db.prepare('SELECT COUNT(*) c FROM consent_decisions').get().c

test('a user-only box already in the room: listed user_only, Coordinator approval refused 403 and the ask stays for the user', async (t) => {
  const f = await fleet(t)
  const desk = addMember(f, 'desk-box')
  setDeviceConsentUserOnly(f.s.db, desk.deviceId, true)
  await parkInviteAsk(f)
  assert.equal((await pending(f, f.coordDev.token)).json.pending.find((p) => p.id === id(f)).user_only, true)
  const r = await answer(f, f.coordDev.token, { kind: 'chat', id: id(f), decision: 'approve', reason: 'routine' })
  assert.deepEqual([r.status, r.json.detail], [403, 'user_only'])
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.equal(decisions(f), 0)
  // The user's own tap still approves it.
  const tap = await f.s.http('/agent-chat/answer', { method: 'POST', token: f.clientToken, body: { room_id: 'room', target_device_id: f.targetDev.deviceId, decision: 'approve' } })
  assert.equal(tap.status, 200)
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'invited')
})

test('a user-only box whose invite is approved and on its way counts as in the room', async (t) => {
  const f = await fleet(t)
  const desk = addMember(f, 'desk-box', 'invited')
  setDeviceConsentUserOnly(f.s.db, desk.deviceId, true)
  await parkInviteAsk(f)
  const r = await answer(f, f.coordDev.token, { kind: 'chat', id: id(f), decision: 'approve', reason: 'routine' })
  assert.deepEqual([r.status, r.json.detail], [403, 'user_only'])
})

test('a protected box already in the room: Coordinator approval refused 403 user_only', async (t) => {
  const f = await fleet(t)
  const desk = addMember(f, 'desk-box')
  setDeviceProtected(f.s.db, desk.deviceId, true)
  await parkInviteAsk(f)
  const r = await answer(f, f.coordDev.token, { kind: 'chat', id: id(f), decision: 'approve', reason: 'routine' })
  assert.deepEqual([r.status, r.json.detail], [403, 'user_only'])
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
})

test('a private box already in the room: the ask is hidden from an ordinary Coordinator and answering it is 404', async (t) => {
  const f = await fleet(t)
  const desk = addMember(f, 'desk-box')
  pinDevicePrivate(f.s.db, desk.deviceId, true)
  await parkInviteAsk(f)
  assert.equal((await pending(f, f.coordDev.token)).json.pending.some((p) => p.id === id(f)), false)
  const r = await answer(f, f.coordDev.token, { kind: 'chat', id: id(f), decision: 'approve', reason: 'routine' })
  assert.equal(r.status, 404)
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
})

test('a user-only box that has left the room no longer counts', async (t) => {
  const f = await fleet(t)
  const desk = addMember(f, 'desk-box', 'left')
  setDeviceConsentUserOnly(f.s.db, desk.deviceId, true)
  await parkInviteAsk(f)
  assert.equal('user_only' in (await pending(f, f.coordDev.token)).json.pending.find((p) => p.id === id(f)), false)
  const r = await answer(f, f.coordDev.token, { kind: 'chat', id: id(f), decision: 'approve', reason: 'routine' })
  assert.equal(r.status, 200)
})

test('ordinary boxes already in the room: unchanged, the Coordinator approves', async (t) => {
  const f = await fleet(t)
  addMember(f, 'box-c')
  addMember(f, 'box-d')
  await parkInviteAsk(f)
  assert.equal('user_only' in (await pending(f, f.coordDev.token)).json.pending.find((p) => p.id === id(f)), false)
  const r = await answer(f, f.coordDev.token, { kind: 'chat', id: id(f), decision: 'approve', reason: 'routine' })
  assert.equal(r.status, 200)
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'invited')
})

test('another person\'s box: its flags are theirs to apply, so the ask follows the usual rules here', async (t) => {
  const f = await fleet(t)
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const other = createAgent(f.s.db, bob.id, 'bob-box')
  setDeviceConsentUserOnly(f.s.db, other.deviceId, true)
  pinDevicePrivate(f.s.db, other.deviceId, true)
  recordJoined(f.s.db, { convoId: 'room', agentDeviceId: other.deviceId, initiatorDeviceId: f.askerDev.deviceId })
  await parkInviteAsk(f)
  const row = (await pending(f, f.coordDev.token)).json.pending.find((p) => p.id === id(f))
  assert.ok(row)
  assert.equal('user_only' in row, false)
  const r = await answer(f, f.coordDev.token, { kind: 'chat', id: id(f), decision: 'approve', reason: 'routine' })
  assert.equal(r.status, 200)
})

test('a room shared by sessions of one bridge (no participant rows): the room\'s box decides', async (t) => {
  const f = await fleet(t)
  // The room is the asker's own; its sessions share one device and no
  // participant rows exist until the invite below.
  setDeviceConsentUserOnly(f.s.db, f.askerDev.deviceId, true)
  await parkInviteAsk(f)
  const r = await answer(f, f.coordDev.token, { kind: 'chat', id: id(f), decision: 'approve', reason: 'routine' })
  assert.deepEqual([r.status, r.json.detail], [403, 'user_only'])
})
