import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { append, upsertConversation, agentTargetsFor, agentReplayCount, agentEventsAfter } from '../src/journal.js'
import { startTestServer, makeWsClient } from './helpers.js'

// One account with two boxes. box-a owns `own-a`, joined box-b's `room`,
// left `room-left`; `unowned` has no box (every agent gets it); `sys` is a
// system conversation (no agent gets it).
async function accountWithTwoBoxes() {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const a = createAgent(db, alice.id, 'box-a')
  const b = createAgent(db, alice.id, 'box-b')
  upsertConversation(db, { id: 'own-a', ownerUserId: alice.id, agentDeviceId: a.deviceId })
  upsertConversation(db, { id: 'own-b', ownerUserId: alice.id, agentDeviceId: b.deviceId })
  upsertConversation(db, { id: 'room', ownerUserId: alice.id, agentDeviceId: b.deviceId })
  upsertConversation(db, { id: 'room-left', ownerUserId: alice.id, agentDeviceId: b.deviceId })
  upsertConversation(db, { id: 'unowned', ownerUserId: alice.id })
  upsertConversation(db, { id: 'sys', ownerUserId: alice.id })
  db.prepare("UPDATE conversations SET system='x' WHERE id='sys'").run()
  const join = db.prepare('INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, created_at) VALUES(?,?,?,?,?)')
  join.run('room', a.deviceId, b.deviceId, 'joined', Date.now())
  join.run('room-left', a.deviceId, b.deviceId, 'left', Date.now())
  const add = (convoId, n) => {
    for (let i = 0; i < n; i++) append(db, { userId: alice.id, convoId, sender: 'user:alice', type: 'text', payload: { body: `${convoId} ${i}` } })
  }
  return { db, alice, a, b, add }
}

// What the replay loop itself sends box-a: agentTargetsFor per event.
function bruteForce(db, userId, deviceId, cursor) {
  return db.prepare('SELECT convo_id FROM events WHERE user_id=? AND seq>?').all(userId, cursor)
    .filter(({ convo_id }) => { const t = agentTargetsFor(db, convo_id); return t == null || t.has(deviceId) }).length
}

test('agentReplayCount counts exactly the events agentTargetsFor sends the box', async () => {
  const { db, alice, a, b, add } = await accountWithTwoBoxes()
  add('own-a', 3); add('own-b', 7); add('room', 2); add('room-left', 4); add('unowned', 1); add('sys', 5)
  add('own-b', 6); add('own-a', 2)
  const head = db.prepare('SELECT seq FROM user_seq WHERE user_id=?').get(alice.id).seq
  for (const device of [a, b]) {
    for (let cursor = 0; cursor <= head; cursor++) {
      const want = bruteForce(db, alice.id, device.deviceId, cursor)
      assert.equal(agentReplayCount(db, alice.id, device.deviceId, cursor, 1000), want, `device ${device.deviceId} cursor ${cursor}`)
    }
  }
})

test('agentReplayCount stops at cap + 1', async () => {
  const { db, alice, a, add } = await accountWithTwoBoxes()
  add('own-a', 4); add('room', 4); add('unowned', 4)
  for (const cap of [0, 1, 3, 4, 5, 11, 12, 50]) {
    assert.equal(agentReplayCount(db, alice.id, a.deviceId, 0, cap), Math.min(12, cap + 1), `cap ${cap}`)
  }
})

test('agentEventsAfter pages on the rows it read and parses only the kept ones', async () => {
  const { db, alice, add } = await accountWithTwoBoxes()
  add('own-b', 2); add('own-a', 1); add('own-b', 2) // seqs 1-2 b, 3 a, 4-5 b
  const keep = (id) => id === 'own-a'
  const first = agentEventsAfter(db, alice.id, 0, keep, 3)
  assert.deepEqual(first.events.map((e) => [e.seq, e.payload.body]), [[3, 'own-a 0']])
  assert.equal(first.next, 3)
  assert.equal(first.done, false)
  const second = agentEventsAfter(db, alice.id, first.next, keep, 3)
  assert.deepEqual(second.events, [])
  assert.equal(second.next, 5)
  assert.equal(second.done, true)
  const empty = agentEventsAfter(db, alice.id, 5, keep, 3)
  assert.deepEqual(empty, { events: [], next: 5, done: true })
})

// The whole account moved far past the valve while box-a slept, but only a
// few of those events are box-a's.
async function sleptThroughABusyDay(t, { own }) {
  const s = await startTestServer({ maxReplay: 5 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const a = createAgent(s.db, alice.id, 'box-a')
  const b = createAgent(s.db, alice.id, 'box-b')
  upsertConversation(s.db, { id: 'own-a', ownerUserId: alice.id, agentDeviceId: a.deviceId })
  upsertConversation(s.db, { id: 'own-b', ownerUserId: alice.id, agentDeviceId: b.deviceId })
  const add = (convoId, n) => {
    for (let i = 0; i < n; i++) append(s.db, { userId: alice.id, convoId, sender: 'user:alice', type: 'text', payload: { body: `${convoId} ${i}` } })
  }
  add('own-b', 20); add('own-a', own); add('own-b', 20)
  return { s, alice, a }
}

test('replay: a box behind by more than the valve on the account, but not on its own conversations, replays them', { timeout: 5000 }, async (t) => {
  const { s, alice, a } = await sleptThroughABusyDay(t, { own: 3 })
  const c = await makeWsClient(s.base, { token: a.token, cursor: 0 })
  t.after(() => c.close())
  await c.waitFor((f) => f.kind === 'journal' && f.seq === 23)
  assert.deepEqual(c.journal().map((f) => [f.seq, f.convo_id]), [[21, 'own-a'], [22, 'own-a'], [23, 'own-a']])
  assert.equal(c.frames.some((f) => f.op === 'snapshot_required'), false)
  assert.equal(s.hub.connsOf(alice.id).length, 1)
})

test('replay: a box with more of its own events than the valve still gets snapshot_required, and it is logged', { timeout: 5000 }, async (t) => {
  const { s, alice, a } = await sleptThroughABusyDay(t, { own: 6 })
  const warn = t.mock.method(console, 'warn', () => {})
  const c = await makeWsClient(s.base, { token: a.token, cursor: 0 })
  const code = await new Promise((resolve) => c.ws.once('close', resolve))
  assert.deepEqual(c.frames.map((f) => f.op), ['hello_ok', 'snapshot_required'])
  assert.equal(code, 4009)
  assert.equal(s.hub.connsOf(alice.id).length, 0)
  const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((l) => l.startsWith('ws: snapshot_required'))
  assert.deepEqual(lines, [`ws: snapshot_required user=${alice.id} device=${a.deviceId} kind=agent sync=everything cursor=0 head=46 gap=>5 valve=5`])
})

test('replay: a client over the valve is logged with its exact gap and a lowered ceiling', { timeout: 5000 }, async (t) => {
  const { s, alice } = await sleptThroughABusyDay(t, { own: 0 })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const warn = t.mock.method(console, 'warn', () => {})
  for (const [cursor, hello] of [[0, {}], [37, { max_replay: 2 }]]) {
    const c = await makeWsClient(s.base, { token: login.json.token, cursor, hello })
    await new Promise((resolve) => c.ws.once('close', resolve))
  }
  const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((l) => l.startsWith('ws: snapshot_required'))
  assert.deepEqual(lines, [
    `ws: snapshot_required user=${alice.id} device=${login.json.device_id} kind=client sync=everything cursor=0 head=40 gap=40 valve=5`,
    `ws: snapshot_required user=${alice.id} device=${login.json.device_id} kind=client sync=everything cursor=37 head=40 gap=3 valve=2 (client max_replay)`,
  ])
})
