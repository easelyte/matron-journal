import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startTestServer } from './helpers.js'
import { createUser, createAgent, makeRateLimiter } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { createMission } from '../src/missions.js'
import { lockAccount } from '../src/panic-lock.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { setIntegrationsEnabled, setIntegrationLimit, noteRateLimit } from '../src/integration-api.js'

// Edges of the integration routes: Retry-After under a lowered limit,
// body fields with empty names, a non-string kind, a feed on a mission, a
// filing as the first write, the rate-limit notice committed whole, and a
// panic lock that lands while a body is arriving.

const ALL = ['messages', 'notices', 'questions', 'update_own']
let ipSeq = 0
const freshIp = () => `198.51.100.${++ipSeq % 250 + 1}`

async function world(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const token = newIntegrationToken()
  const ci = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ALL, tokenHash: hashIntegrationToken(token) })
  const post = (p, body) => s.http(p, { method: 'POST', token, body, headers: { 'cf-connecting-ip': freshIp() } })
  return { s, alice, box, ci, token, post }
}

const feedEvents = (db, convoId) => db.prepare('SELECT type, sender, payload FROM events WHERE convo_id=? ORDER BY seq').all(convoId)

test('Retry-After waits for enough hits to age out under the limit in force', (t) => {
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const rl = makeRateLimiter({ max: 2, windowMs: 60000 })
  assert.equal(rl.allow('k'), true)
  now = 30000
  assert.equal(rl.allow('k'), true)
  now = 40000
  // Unchanged limit: the oldest hit ages out at 60 s.
  assert.equal(rl.allow('k', 2), false)
  assert.equal(rl.retryAfterMs('k', 2), 20000)
  // The limit lowered to 1: both hits must age out, so 90 s.
  assert.equal(rl.retryAfterMs('k', 1), 50000)
  now = 60000
  assert.equal(rl.allow('k', 1), false)
  now = 90000
  assert.equal(rl.retryAfterMs('k', 1), 0)
  assert.equal(rl.allow('k', 1), true)
})

test('a body field with an empty name is refused on every write', async (t) => {
  const { s, post } = await world(t)
  const before = s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n
  for (const [p, body] of [
    ['/integration/v1/messages', { text: 'hello', '': 'extra' }],
    ['/integration/v1/items', { kind: 'notice', title: 'N', '': 'extra' }],
    ['/integration/v1/items/it_none/comments', { body: 'x', '': 'extra' }],
    ['/integration/v1/items/it_none/close', { resolution: 'done', '': 'extra' }],
    ['/integration/v1/items/it_none/reopen', { '': 'extra' }],
  ]) {
    const r = await post(p, body)
    assert.equal(r.status, 400, p)
    assert.equal(r.json.error, 'field_not_allowed', p)
    assert.equal(r.json.field, '', p)
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, before)
})

test('a kind that is not a plain string is a bad request', async (t) => {
  const { s, post } = await world(t)
  for (const kind of [['question'], ['notice'], 'constructor', '__proto__', 'toString', 7, null]) {
    const r = await post('/integration/v1/items', { kind, title: 'Q', actions: ['OK'] })
    assert.equal(r.status, 400, JSON.stringify(kind))
    assert.equal(r.json.error, 'bad_request', JSON.stringify(kind))
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 0)
})

test('a filing stays off a mission even when its feed is on one', async (t) => {
  const { s, alice, box, ci, post } = await world(t)
  const { mission } = createMission(s.db, { userId: alice.id, deviceId: box.deviceId, createdBy: 'agent', convoId: 'coord', title: 'Work' })
  s.db.prepare('UPDATE conversations SET mission_id=? WHERE id=?').run(mission.id, ci.feedConvoId)
  const r = await post('/integration/v1/items', { kind: 'notice', title: 'Disk almost full' })
  assert.equal(r.status, 201)
  assert.equal(s.db.prepare('SELECT mission_id FROM items WHERE id=?').get(r.json.id).mission_id, null)
  // The journal's rate-limit notice likewise.
  const iw = { integrationDeviceId: ci.deviceId, ownerUserId: alice.id, feedConvoId: ci.feedConvoId, displayName: 'CI', slug: 'ci', scopes: ALL }
  assert.equal(noteRateLimit({ db: s.db }, iw, 'perMinute', 60), true)
  const notice = s.db.prepare("SELECT mission_id FROM items WHERE idem_key LIKE 'ratelimit:%'").get()
  assert.equal(notice.mission_id, null)
})

test('a filing as the first write announces the feed before its marker', async (t) => {
  const { s, ci, post } = await world(t)
  assert.equal(feedEvents(s.db, ci.feedConvoId).length, 0)
  const r = await post('/integration/v1/items', { kind: 'notice', title: 'Disk almost full' })
  assert.equal(r.status, 201)
  const evs = feedEvents(s.db, ci.feedConvoId)
  assert.deepEqual(evs.map((e) => e.type), ['convo_meta', 'item'])
  assert.equal(JSON.parse(evs[0].payload).system, `integration:${ci.deviceId}`)
  // A later message does not announce it again.
  assert.equal((await post('/integration/v1/messages', { text: 'hi' })).status, 201)
  assert.equal(feedEvents(s.db, ci.feedConvoId).filter((e) => e.type === 'convo_meta').length, 1)
})

test('the rate-limit notice and its marker commit together, so a failed day is retried', async (t) => {
  const { s, alice, ci } = await world(t)
  const iw = { integrationDeviceId: ci.deviceId, ownerUserId: alice.id, feedConvoId: ci.feedConvoId, displayName: 'CI', slug: 'ci', scopes: ALL }
  s.db.exec("CREATE TRIGGER no_marker BEFORE INSERT ON events WHEN NEW.type='item' BEGIN SELECT RAISE(ABORT, 'no marker'); END")
  const quiet = t.mock.method(console, 'error', () => {})
  assert.equal(noteRateLimit({ db: s.db }, iw, 'perMinute', 60), false)
  quiet.mock.restore()
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM items WHERE idem_key LIKE 'ratelimit:%'").get().n, 0, 'the notice rolled back with its marker')
  assert.equal(feedEvents(s.db, ci.feedConvoId).length, 0, 'and the announcement with it')
  s.db.exec('DROP TRIGGER no_marker')
  assert.equal(noteRateLimit({ db: s.db }, iw, 'perMinute', 60), true)
  const notice = s.db.prepare("SELECT id FROM items WHERE idem_key LIKE 'ratelimit:%'").get()
  const evs = feedEvents(s.db, ci.feedConvoId)
  assert.deepEqual(evs.map((e) => e.type), ['convo_meta', 'item'])
  assert.equal(JSON.parse(evs[1].payload).item_id, notice.id)
  assert.equal(evs[1].sender, 'journal')
  // Once a day.
  assert.equal(noteRateLimit({ db: s.db }, iw, 'perMinute', 60), false)
})

// A POST whose body arrives in two parts, the account locked in between.
function slowPost(base, token, p, body, between) {
  const u = new URL(base + p)
  const data = Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': data.length, 'cf-connecting-ip': freshIp() } }, (res) => {
      let out = ''
      res.on('data', (c) => { out += c })
      res.on('end', () => resolve({ status: res.statusCode, json: out ? JSON.parse(out) : null }))
    })
    req.on('error', reject)
    req.write(data.subarray(0, 5))
    setTimeout(() => { between(); req.end(data.subarray(5)) }, 100)
  })
}

test('a lock that lands while the body arrives answers 423 and replays nothing', async (t) => {
  const { s, alice, token, post } = await world(t)
  const first = await post('/integration/v1/messages', { text: 'hello', idem_key: 'k1' })
  assert.equal(first.status, 201)
  const writes = () => s.db.prepare('SELECT COUNT(*) AS n FROM integration_writes').get().n
  const before = writes()
  const lock = () => lockAccount({ db: s.db, hub: s.hub, securityLog: { record() {} } }, alice.id)
  // A retry of the write that succeeded: no replay, no replay row.
  const replay = await slowPost(s.base, token, '/integration/v1/messages', { text: 'hello', idem_key: 'k1' }, lock)
  assert.equal(replay.status, 423)
  assert.equal(replay.json.error, 'account_locked')
  assert.equal(writes(), before)
})

test('a lock that lands while an invalid body arrives answers 423 and records no rejection', async (t) => {
  const { s, alice, token } = await world(t)
  const lock = () => lockAccount({ db: s.db, hub: s.hub, securityLog: { record() {} } }, alice.id)
  const bad = await slowPost(s.base, token, '/integration/v1/messages', { text: 'hello', nope: 1 }, lock)
  assert.equal(bad.status, 423)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM integration_writes').get().n, 0)
})
