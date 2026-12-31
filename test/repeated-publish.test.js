import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'

// A bridge may send the same release thousands of times while its echo is on
// the way. Each repeat must cost next to nothing: no look at the events table.
async function setup(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const connect = async () => {
    const c = await makeWsClient(s.base, { token: box.token, cursor: null })
    await c.waitFor((f) => f.op === 'hello_ok')
    t.after(() => c.close())
    return c
  }
  const a = await connect()
  a.send({ op: 'convo_upsert', convo_id: 'c1', title: 'c1', session_state: 'running' })
  await a.waitFor((f) => f.kind === 'journal' && f.type === 'session_status')
  let lookups = 0
  const prepare = s.db.prepare.bind(s.db)
  s.db.prepare = (sql) => { if (/FROM events WHERE .*idem_key/.test(sql)) lookups += 1; return prepare(sql) }
  const stored = () => prepare("SELECT count(*) AS n FROM events WHERE type='prompt_reply'").get().n
  const release = (over = {}) => ({ op: 'publish', convo_id: 'c1', type: 'prompt_reply', idem_key: 'qr:1', payload: { kind: 'queued_release', prompt_id: 'p1', action: 'send', released: ['i1'] }, ...over })
  // Frames of one socket are handled in order, so this one's echo says every earlier one is done.
  let marks = 0
  const settled = async (c) => {
    const body = `mark ${marks += 1}`
    c.send({ op: 'publish', convo_id: 'c1', type: 'text', payload: { body } })
    await c.waitFor((f) => f.kind === 'journal' && f.type === 'text' && f.payload.body === body)
  }
  return { s, a, connect, stored, release, settled, lookups: () => lookups }
}

test('a release sent again on the same socket is dropped without a look at the events table', async (t) => {
  const { a, stored, release, settled, lookups } = await setup(t)
  for (let i = 0; i < 50; i++) a.send(release())
  await settled(a)
  assert.equal(stored(), 1)
  assert.equal(lookups(), 1)
})

test('another key, another conversation or another socket is not a repeat', async (t) => {
  const { a, connect, stored, release, settled, lookups } = await setup(t)
  a.send({ op: 'convo_upsert', convo_id: 'c2', title: 'c2', session_state: 'running' })
  a.send(release())
  a.send(release({ idem_key: 'qr:2' }))
  a.send(release({ convo_id: 'c2' }))
  await settled(a)
  assert.equal(stored(), 3)
  const b = await connect()
  b.send(release())
  await settled(b)
  assert.equal(stored(), 3, 'the stored key still makes it a duplicate')
  assert.equal(lookups(), 4)
})

test('the conversation and the key are told apart whatever characters they hold', async (t) => {
  const { a, stored, release, settled } = await setup(t)
  a.send({ op: 'convo_upsert', convo_id: 'c1\0x', title: 'odd', session_state: 'running' })
  a.send(release({ convo_id: 'c1', idem_key: 'x\0r' }))
  a.send(release({ convo_id: 'c1\0x', idem_key: 'r' }))
  await settled(a)
  assert.equal(stored(), 2)
})

test('a refused release is not remembered: it is stored once the conversation is there', async (t) => {
  const { a, stored, release, settled } = await setup(t)
  a.send(release({ convo_id: 'late' }))
  await a.waitFor((f) => f.op === 'error' && f.ref === 'publish')
  a.send({ op: 'convo_upsert', convo_id: 'late', title: 'late', session_state: 'running' })
  a.send(release({ convo_id: 'late' }))
  await settled(a)
  assert.equal(stored(), 1)
})
