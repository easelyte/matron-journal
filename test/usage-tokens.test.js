import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { recordUsageTokens, readUsageTokens, pruneUsageTokens } from '../src/usage-tokens.js'

const D = 86400000
const now = Date.UTC(2026, 11, 6, 12)
async function setup(t) {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const user = await createUser(db, 'alice', 'pw')
  const a = createAgent(db, user.id, 'main')
  const b = createAgent(db, user.id, 'other')
  const put = (dev, turn_id, ts = now) => recordUsageTokens(db, { userId: user.id, deviceId: dev.deviceId, now,
    frame: { turn_id, convo_id: 'c', agent: 'claude', ts, models: [{ model: 'opus', inputTokens: 10,
      outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 5, costUSD: 1 }] } })
  const read = () => readUsageTokens(db, user.id, { now })
  return { db, a, b, put, read }
}
test('dedupe on resend', async t => {
  const { a, put, read } = await setup(t)
  assert.equal(put(a, 'turn'), true)
  assert.equal(put(a, 'turn'), true)
  assert.deepEqual(read().by_model_7d, [{ model: 'opus', tokens: 20, cost_usd: 1 }])
})
test('seven-day aggregation across boxes and retention', async t => {
  const { db, a, b, put, read } = await setup(t)
  put(a, 'a'); put(b, 'b', now - 6 * D); put(b, 'old', now - 7 * D)
  assert.deepEqual(read().by_model_7d, [{ model: 'opus', tokens: 40, cost_usd: 2 }])
  assert.equal(read().by_machine_7d.length, 2)
  pruneUsageTokens(db, now + 91 * D)
  assert.equal(db.prepare('SELECT count(*) n FROM usage_tokens').get().n, 0)
})
test('agent frames reach authenticated GET route', async t => {
  const s = await startTestServer()
  t.after(() => s.close())
  const user = await createUser(s.db, 'alice', 'pw')
  const agent = createAgent(s.db, user.id, 'box')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'web' } })
  const ws = await makeWsClient(s.base, { token: agent.token, cursor: null })
  t.after(() => ws.close())
  await ws.waitFor(f => f.op === 'hello_ok')
  const frame = { op: 'usage_tokens', agent: 'codex', convo_id: 'c', turn_id: 't', ts: Date.now(),
    models: [{ model: 'gpt', inputTokens: 3, outputTokens: 4, cacheReadInputTokens: 1, cacheCreationInputTokens: 0 }] }
  ws.send(frame); ws.send(frame)
  ws.send({ op: 'usage_tokens' })
  await ws.waitFor(f => f.op === 'error')
  ws.close()
  const result = await s.http('/usage/tokens', { token: login.json.token })
  assert.deepEqual(result.json, {
    by_model_7d: [{ model: 'gpt', tokens: 8, cost_usd: 0 }],
    by_machine_7d: [{ machine: 'box', tokens: 8, cost_usd: 0 }],
    by_day_machine_model: [{ day: new Date(frame.ts).toISOString().slice(0, 10), machine: 'box', model: 'gpt', tokens: 8, cost_usd: 0 }],
  })
  const removed = await s.http('/usage/tokens', { method: 'POST', token: login.json.token, body: {} })
  assert.equal(removed.status, 404)
})
