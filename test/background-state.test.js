import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { append } from '../src/journal.js'

// A waiting session whose agent still has background work running (a
// background subagent or command its last turn started) carries
// `background: true`: on the session_status event and on its /snapshot row.
// It qualifies the 'waiting' state it arrives with, and any other state
// frame, or a waiting one without it, clears it.
async function setup(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const ag = createAgent(s.db, alice.id, 'box-2')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const agent = await makeWsClient(s.base, { token: ag.token, cursor: null })
  const client = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  await agent.waitFor((f) => f.op === 'hello_ok')
  await client.waitFor((f) => f.op === 'hello_ok')
  t.after(() => { agent.close(); client.close() })
  const statuses = (id) => client.frames.filter((f) => f.kind === 'journal' && f.convo_id === id && f.type === 'session_status')
  const nextStatus = async (id) => {
    const before = statuses(id).length
    await client.waitFor(() => statuses(id).length > before)
    return statuses(id).at(-1)
  }
  const row = async (id) => (await s.http('/snapshot', { token: login.json.token })).json.conversations.find((c) => c.id === id)
  const stored = (id) => s.db.prepare('SELECT background FROM conversations WHERE id=?').get(id).background
  return { s, alice, agent, client, nextStatus, row, stored }
}

test('background rides a waiting status and the snapshot, and clears with the next state', async (t) => {
  const { agent, nextStatus, row, stored } = await setup(t)

  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', title: 'task', session_state: 'running' })
  const running = await nextStatus('sess-1')
  assert.ok(!('background' in running.payload))

  // Turn ended, plain waiting: no key on the event or the row.
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting' })
  const plain = await nextStatus('sess-1')
  assert.deepEqual(plain.payload, { state: 'waiting' })
  assert.ok(!('background' in await row('sess-1')))

  // Background work outlives the turn.
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting', background: true })
  const bg = await nextStatus('sess-1')
  assert.deepEqual(bg.payload, { state: 'waiting', background: true })
  assert.equal((await row('sess-1')).background, true)
  assert.equal(stored('sess-1'), 1)

  // A state-less upsert (a rename) leaves it alone.
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', title: 'renamed' })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(stored('sess-1'), 1)

  // The work is gone: waiting without the flag clears it.
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting' })
  const cleared = await nextStatus('sess-1')
  assert.deepEqual(cleared.payload, { state: 'waiting' })
  assert.ok(!('background' in await row('sess-1')))
  assert.equal(stored('sess-1'), 0)

  // A new turn clears it too, and so does the session ending.
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting', background: true })
  await nextStatus('sess-1')
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'running' })
  assert.ok(!('background' in (await nextStatus('sess-1')).payload))
  assert.equal(stored('sess-1'), 0)
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting', background: true })
  await nextStatus('sess-1')
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'done' })
  assert.ok(!('background' in (await nextStatus('sess-1')).payload))
  assert.equal(stored('sess-1'), 0)
})

test('only a waiting state keeps background, and a new conversation can start with it', async (t) => {
  const { agent, nextStatus, row, stored } = await setup(t)

  agent.send({ op: 'convo_upsert', convo_id: 'sess-2', title: 'x', session_state: 'running', background: true })
  assert.ok(!('background' in (await nextStatus('sess-2')).payload))
  assert.equal(stored('sess-2'), 0)
  assert.ok(!('background' in await row('sess-2')))

  agent.send({ op: 'convo_upsert', convo_id: 'sess-3', title: 'y', session_state: 'waiting', background: true })
  assert.equal((await nextStatus('sess-3')).payload.background, true)
  assert.equal((await row('sess-3')).background, true)
})

test('a non-boolean background is a bad_request', async (t) => {
  const { agent, stored } = await setup(t)
  agent.send({ op: 'convo_upsert', convo_id: 'sess-4', title: 'z', session_state: 'waiting', background: 'yes' })
  await agent.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'bad_request' && f.ref === 'convo_upsert')
  // Rejected whole: the conversation was never created.
  assert.throws(() => stored('sess-4'))
})

test('a status event the journal appends itself follows the same rule', async (t) => {
  const { s, alice, agent, nextStatus, stored } = await setup(t)
  agent.send({ op: 'convo_upsert', convo_id: 'sess-5', title: 'w', session_state: 'waiting', background: true })
  await nextStatus('sess-5')
  assert.equal(stored('sess-5'), 1)
  append(s.db, { userId: alice.id, convoId: 'sess-5', sender: 'journal', type: 'session_status', payload: { state: 'archived' } })
  assert.equal(stored('sess-5'), 0)
})
