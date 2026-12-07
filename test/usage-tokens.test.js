import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, pinDevicePrivate } from '../src/db.js'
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
  const read = options => readUsageTokens(db, user.id, { now, ...options })
  return { db, user, a, b, put, read }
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
  const day = new Date(frame.ts).toISOString().slice(0, 10)
  const result = await s.http('/usage/tokens', { token: login.json.token })
  assert.deepEqual(result.json, {
    by_model_7d: [{ model: 'gpt', tokens: 8, cost_usd: 0 }],
    by_machine_7d: [{ machine: 'box', tokens: 8, cost_usd: 0 }],
    by_day_machine_model: [{ day, machine: 'box', model: 'gpt', tokens: 8, cost_usd: 0 }],
    range: { from: new Date(frame.ts - 6 * D).toISOString().slice(0, 10), to: day },
    rows: [{ day, machine: 'box', account: null, agent: 'codex', model: 'gpt',
      input_tokens: 3, output_tokens: 4, cache_read: 1, cache_create: 0,
      tokens: 8, cost_usd: 0, unknown_cost: 1 }],
  })
  const removed = await s.http('/usage/tokens', { method: 'POST', token: login.json.token, body: {} })
  assert.equal(removed.status, 404)
})

test('range groups by account and agent, sums token types and counts missing costs', async t => {
  const { db, user, a, put, read } = await setup(t)
  const ts = now - 8 * D
  const day = new Date(ts).toISOString().slice(0, 10)
  const add = (turn_id, account, agent, costUSD) => assert.equal(recordUsageTokens(db, {
    userId: user.id, deviceId: a.deviceId, now,
    frame: { turn_id, convo_id: 'c', account, agent, ts, models: [{ model: 'opus',
      inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 5, costUSD }] }
  }), true)
  add('a', 'alice', 'claude', 2)
  add('b', 'alice', 'claude', undefined)
  add('c', 'alice', 'claude', 0)
  add('d', 'bob', 'claude', undefined)
  add('e', 'alice', 'codex', 1)
  add('f', undefined, 'claude', undefined)
  put(a, 'later')
  put(a, 'earlier', ts - D)
  const result = read({ from: day, to: day })
  assert.deepEqual(result.range, { from: day, to: day })
  assert.deepEqual(result.rows[0], { day, machine: 'main', account: 'alice', agent: 'claude', model: 'opus',
    input_tokens: 30, output_tokens: 6, cache_read: 9, cache_create: 15, tokens: 60, cost_usd: 2, unknown_cost: 1 })
  assert.deepEqual(result.rows.slice(1).map(r => [r.account, r.agent, r.tokens, r.cost_usd, r.unknown_cost]),
    [[null, 'claude', 20, 0, 1], ['alice', 'codex', 20, 1, 0], ['bob', 'claude', 20, 0, 1]])
  assert.deepEqual(result.by_model_7d, [{ model: 'opus', tokens: 120, cost_usd: 3 }])
  assert.deepEqual(result.by_machine_7d, [{ machine: 'main', tokens: 120, cost_usd: 3 }])
  assert.deepEqual(result.by_day_machine_model, [{ day, machine: 'main', model: 'opus', tokens: 120, cost_usd: 3 }])
  assert.deepEqual(read({ from: day, to: '2026-12-06' }).rows.map(r => r.day),
    [day, day, day, day, '2026-12-06'])
})

test('GET range validation and ordinary-agent privacy', async t => {
  const s = await startTestServer()
  t.after(() => s.close())
  const user = await createUser(s.db, 'alice', 'pw')
  const pub = createAgent(s.db, user.id, 'box-a')
  const priv = createAgent(s.db, user.id, 'box-b')
  pinDevicePrivate(s.db, priv.deviceId, true)
  const now = Date.now()
  const day = offset => new Date(now + offset * D).toISOString().slice(0, 10)
  for (const dev of [pub, priv]) {
    assert.equal(recordUsageTokens(s.db, { userId: user.id, deviceId: dev.deviceId, now,
      frame: { turn_id: 't', convo_id: 'c', agent: 'claude', ts: now - 8 * D,
        models: [{ model: 'opus', inputTokens: 10, outputTokens: 2,
          cacheReadInputTokens: 3, cacheCreationInputTokens: 5, costUSD: 1 }] } }), true)
  }
  const get = (query, token = pub.token) => s.http('/usage/tokens' + query, { token })
  const query = `?from=${day(-8)}&to=${day(-8)}`
  const result = await get(query)
  assert.equal(result.status, 200)
  assert.deepEqual(result.json.range, { from: day(-8), to: day(-8) })
  assert.deepEqual(result.json.rows.map(r => r.machine), ['box-a'])
  assert.deepEqual(result.json.by_day_machine_model, [{ day: day(-8), machine: 'box-a', model: 'opus', tokens: 20, cost_usd: 1 }])
  assert.deepEqual(result.json.by_model_7d, [{ model: 'opus', tokens: 20, cost_usd: 1 }])
  assert.deepEqual(result.json.by_machine_7d, [{ machine: 'box-a', tokens: 20, cost_usd: 1 }])
  assert.equal((await get(query, priv.token)).json.rows.length, 2)
  assert.deepEqual((await get('')).json.rows, [])
  for (const query of [
    `?from=${day(0)}`, `?to=${day(0)}`, `?from=&to=${day(0)}`,
    `?from=${day(0)}T00:00:00Z&to=${day(0)}`,
    '?from=2026-02-30&to=2026-03-01',
    `?from=${day(0)}&to=${day(-1)}`,
    `?from=${day(-90)}&to=${day(2)}`,
    `?from=${day(-91)}&to=${day(0)}`,
  ]) {
    const response = await get(query)
    assert.equal(response.status, 400, query)
    assert.deepEqual(response.json, { error: 'bad_request' })
  }
  assert.equal((await get(`?from=${day(-90)}&to=${day(1)}`)).status, 200)
})
