import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { append } from '../src/journal.js'
import { classify } from '../src/push.js'

// A waiting session whose agent still has background work running carries a
// lease, `background_until` (epoch ms): on the session_status event and, while
// it has not run out, on its /snapshot row. Only a waiting status keeps it;
// any other status, or a waiting one without it, clears it.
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
  const stored = (id) => s.db.prepare('SELECT background_until FROM conversations WHERE id=?').get(id).background_until
  return { s, alice, agent, client, nextStatus, row, stored }
}

test('the lease rides a waiting status and the snapshot, and clears with the next state', async (t) => {
  const { agent, nextStatus, row, stored } = await setup(t)
  const until = Date.now() + 10 * 60 * 1000

  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', title: 'task', session_state: 'running' })
  assert.deepEqual((await nextStatus('sess-1')).payload, { state: 'running' })

  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting' })
  assert.deepEqual((await nextStatus('sess-1')).payload, { state: 'waiting' })
  assert.ok(!('background_until' in await row('sess-1')))

  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting', background_until: until, silent: true })
  assert.deepEqual((await nextStatus('sess-1')).payload, { state: 'waiting', background_until: until, silent: true })
  assert.equal((await row('sess-1')).background_until, until)
  assert.equal(stored('sess-1'), until)

  // A state-less upsert (a rename) leaves it alone.
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', title: 'renamed' })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(stored('sess-1'), until)

  // The work is gone: waiting without a lease clears it.
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting', silent: true })
  assert.deepEqual((await nextStatus('sess-1')).payload, { state: 'waiting', silent: true })
  assert.ok(!('background_until' in await row('sess-1')))
  assert.equal(stored('sess-1'), null)

  // A new turn clears it too, and so does the session ending.
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting', background_until: until })
  await nextStatus('sess-1')
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'running' })
  assert.ok(!('background_until' in (await nextStatus('sess-1')).payload))
  assert.equal(stored('sess-1'), null)
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'waiting', background_until: until })
  await nextStatus('sess-1')
  agent.send({ op: 'convo_upsert', convo_id: 'sess-1', session_state: 'done', background_until: until })
  assert.ok(!('background_until' in (await nextStatus('sess-1')).payload))
  assert.equal(stored('sess-1'), null)
})

test('a lease that ran out leaves the snapshot; one too far ahead is capped at an hour', async (t) => {
  const { agent, nextStatus, row, stored } = await setup(t)
  agent.send({ op: 'convo_upsert', convo_id: 'old', title: 'x', session_state: 'waiting', background_until: Date.now() - 1000 })
  await nextStatus('old')
  assert.ok(!('background_until' in await row('old')))

  const far = Date.now() + 24 * 3600 * 1000
  agent.send({ op: 'convo_upsert', convo_id: 'far', title: 'y', session_state: 'waiting', background_until: far })
  const status = await nextStatus('far')
  assert.ok(status.payload.background_until <= Date.now() + 3600 * 1000)
  assert.equal(stored('far'), status.payload.background_until)
})

test('null, strings and non-positive leases, and a non-boolean silent, are bad_request', async (t) => {
  const { agent, stored } = await setup(t)
  for (const [i, bad] of [{ background_until: null }, { background_until: '123' }, { background_until: 0 }, { background_until: 1.5 }, { silent: 'yes' }].entries()) {
    agent.send({ op: 'convo_upsert', convo_id: `bad-${i}`, title: 'z', session_state: 'waiting', ...bad })
    await agent.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'bad_request' && f.ref === 'convo_upsert' && !f._seen && (f._seen = true))
    assert.throws(() => stored(`bad-${i}`)) // rejected whole: never created
  }
})

test('a silent running -> waiting is not a turn finishing; a plain one still is', () => {
  assert.equal(classify('session_status', { state: 'waiting', silent: true }, 'agent:box', 'running'), null)
  assert.equal(classify('session_status', { state: 'waiting', background_until: 1, silent: true }, 'agent:box', 'waiting'), null)
  assert.equal(classify('session_status', { state: 'waiting' }, 'agent:box', 'running')?.kind, 'done')
})

test('a status event the journal appends itself clears the lease', async (t) => {
  const { s, alice, agent, nextStatus, stored } = await setup(t)
  agent.send({ op: 'convo_upsert', convo_id: 'sess-5', title: 'w', session_state: 'waiting', background_until: Date.now() + 60000 })
  await nextStatus('sess-5')
  assert.ok(stored('sess-5') > 0)
  append(s.db, { userId: alice.id, convoId: 'sess-5', sender: 'journal', type: 'session_status', payload: { state: 'archived' } })
  assert.equal(stored('sess-5'), null)
})
