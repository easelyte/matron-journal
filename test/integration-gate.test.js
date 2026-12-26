import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { createSource } from '../src/inbound.js'
import { lockAccount } from '../src/panic-lock.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken, INTEGRATION_TOKEN_PREFIX } from '../src/integrations.js'
import { setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'
import { INTEGRATION_ROUTES, allowlistedRoute } from '../src/integration-http.js'
import { ROUTES } from './integration-routes.fixture.js'

// The integration gate (spec: integration identities §4.1, §6, AC 2): an
// integration token reaches the six integration routes and nothing else.

const ALERT_TOKEN = 'alert_' + 'a'.repeat(40)
const FEED_TOKEN = 'feed_' + 'x'.repeat(40)
const PANIC_TOKEN = 'panic_' + 'p'.repeat(40)
let ipSeq = 0
const freshIp = () => `192.0.2.${++ipSeq % 250 + 1}`

// A path to call for a fixture pattern: every parameter and wildcard a
// plausible-looking segment.
const concrete = (p) => p.replace(/:[A-Za-z_]\w*/g, 'x1').replace(/\*$/, 'x1')

async function world(t, opts = {}) {
  const s = await startTestServer(opts)
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
  const token = newIntegrationToken()
  const integ = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ['messages', 'notices', 'questions', 'update_own'], tokenHash: hashIntegrationToken(token) })
  setIntegrationsEnabled(s.db, true)
  const call = (method, path, body = method === 'GET' || method === 'HEAD' ? null : {}, tok = token, headers = {}) =>
    s.http(path, { method, token: tok, body, headers: { 'cf-connecting-ip': freshIp(), ...headers } })
  const counts = () => ({
    events: s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n,
    items: s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n,
    comments: s.db.prepare('SELECT COUNT(*) AS n FROM item_comments').get().n,
    writes: s.db.prepare('SELECT COUNT(*) AS n FROM integration_writes').get().n,
  })
  return { s, alice, box, token, integ, call, counts }
}

// One valid call per §6 route, for the sweeps below.
const sixCalls = (itemId = 'it_none') => [
  ['POST', '/integration/v1/messages', { text: 'hello' }],
  ['POST', '/integration/v1/items', { kind: 'notice', title: 'Build failed' }],
  ['POST', `/integration/v1/items/${itemId}/comments`, { body: 'still failing' }],
  ['POST', `/integration/v1/items/${itemId}/close`, { resolution: 'done' }],
  ['POST', `/integration/v1/items/${itemId}/reopen`, {}],
  ['GET', '/integration/v1/whoami', null],
]

test('the token format: mti_ and 64 hex characters, hashed whole', () => {
  const t1 = newIntegrationToken()
  assert.match(t1, /^mti_[0-9a-f]{64}$/)
  assert.equal(t1.slice(0, 4), INTEGRATION_TOKEN_PREFIX)
  assert.notEqual(newIntegrationToken(), t1)
  assert.notEqual(hashIntegrationToken(t1), hashIntegrationToken(t1.slice(4)), 'the prefix is part of what is hashed')
})

test('INTEGRATION_ROUTES is the fixture\'s allowlist, and matches by segment', () => {
  const fixture = ROUTES.filter((r) => r.class === 'allowlisted').map((r) => `${r.method} ${r.path}`).sort()
  assert.deepEqual(INTEGRATION_ROUTES.map((r) => `${r.method} ${r.path}`).sort(), fixture)
  assert.ok(ROUTES.filter((r) => r.class === 'allowlisted').every((r) => !r.planned), 'the six routes exist now')
  assert.equal(allowlistedRoute('POST', '/integration/v1/items/it_1/close')?.path, '/integration/v1/items/:id/close')
  assert.equal(allowlistedRoute('POST', '/integration/v1/items//close'), null)
  assert.equal(allowlistedRoute('POST', '/integration/v1/items/it_1/close/x'), null)
  assert.equal(allowlistedRoute('GET', '/integration/v1/messages'), null)
  assert.equal(allowlistedRoute('POST', '/integration/v1/whoami'), null)
})

test('every gated route refuses an integration token', async (t) => {
  const w = await world(t)
  setIntegrationLimit(w.s.db, 'perMinute', 100000)
  const before = w.counts()
  const wrong = []
  for (const r of ROUTES.filter((x) => x.class === 'gated')) {
    const res = await w.call(r.method, concrete(r.path))
    const status = r.integrationNotFound ? 404 : 403
    const error = r.integrationNotFound ? 'not_found' : 'integration_route_forbidden'
    if (res.status !== status || (r.method !== 'HEAD' && res.json?.error !== error)) wrong.push(`${r.method} ${r.path}: ${res.status} ${JSON.stringify(res.json)}`)
  }
  assert.deepEqual(wrong, [])
  const after = w.counts()
  assert.equal(after.events, before.events)
  assert.equal(after.items, before.items)
  // Gate refusals collapse to one row per minute (two if the sweep crossed a minute).
  const rows = w.s.db.prepare("SELECT count FROM integration_writes WHERE result='forbidden'").all()
  assert.ok(rows.length >= 1 && rows.length <= 2, `rows: ${rows.length}`)
  assert.equal(rows.reduce((n, r) => n + r.count, 0), ROUTES.filter((x) => x.class === 'gated').length)
})

test('a made-up path, or a §6 path with another method, is 403, not 404', async (t) => {
  const w = await world(t)
  for (const [method, path] of [['GET', '/nope'], ['POST', '/integration/v1/nope'], ['GET', '/integration/v1/messages'], ['DELETE', '/integration/v1/items'], ['GET', '/integration/v2/whoami']]) {
    const res = await w.call(method, path)
    assert.equal(res.status, 403, `${method} ${path}`)
    assert.equal(res.json.error, 'integration_route_forbidden', `${method} ${path}`)
  }
  // A device token on the same made-up path gets the ordinary 404.
  assert.equal((await w.s.http('/integration/v1/nope', { method: 'POST', token: w.box.token, body: {} })).status, 404)
})

test('a WebSocket hello with an integration token is refused and closed', async (t) => {
  const w = await world(t)
  const c = await makeWsClient(w.s.base, { token: w.token, cursor: 0 })
  const closed = new Promise((resolve) => c.ws.on('close', resolve))
  const err = await c.waitFor((f) => f.kind === 'control' && f.op === 'error')
  assert.equal(err.code, 'integration_route_forbidden')
  await closed
  assert.ok(!c.frames.some((f) => f.op === 'hello_ok'))
})

test('a revoked token gets 401 integration_revoked on any route, charged to the per-IP limiter', async (t) => {
  const w = await world(t)
  const { deviceId } = w.integ
  w.s.db.prepare('UPDATE integrations SET revoked_at=?, revoked_token_hash=? WHERE device_id=?').run(Date.now(), hashIntegrationToken(w.token), deviceId)
  w.s.db.prepare('UPDATE devices SET token_hash=? WHERE id=?').run(`revoked:${deviceId}:r`, deviceId)
  const writes = w.counts().writes
  const paths = [...ROUTES.filter((r) => r.class !== 'pre-auth').map((r) => [r.method, concrete(r.path)]), ['GET', '/nope']]
  for (const [method, path] of paths) {
    const res = await w.call(method, path)
    assert.equal(res.status, 401, `${method} ${path}`)
    if (method !== 'HEAD') assert.equal(res.json.error, 'integration_revoked', `${method} ${path}`)
  }
  assert.equal(w.counts().writes, writes, 'a 401 is not audited')
  // The per-IP budget (/login's, five a minute) is spent by five of them.
  const ip = '198.51.100.20'
  for (let i = 0; i < 5; i++) assert.equal((await w.call('GET', '/integration/v1/whoami', null, w.token, { 'cf-connecting-ip': ip })).status, 401)
  const login = await w.s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw' }, headers: { 'cf-connecting-ip': ip } })
  assert.equal(login.status, 429)
  // An unknown token with the prefix is charged too, and is a plain 401.
  const ip2 = '198.51.100.21'
  for (let i = 0; i < 5; i++) {
    const res = await w.call('GET', '/integration/v1/whoami', null, newIntegrationToken(), { 'cf-connecting-ip': ip2 })
    assert.equal(res.status, 401)
    assert.equal(res.json.error, 'unauthenticated')
  }
  assert.equal((await w.s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw' }, headers: { 'cf-connecting-ip': ip2 } })).status, 429)
})

test('with integrations_enabled off every §6 route answers 403 integrations_disabled', async (t) => {
  const w = await world(t)
  setIntegrationsEnabled(w.s.db, false)
  const before = w.counts()
  for (const [method, path, body] of sixCalls()) {
    const res = await w.call(method, path, body)
    assert.equal(res.status, 403, `${method} ${path}`)
    assert.equal(res.json.error, 'integrations_disabled', `${method} ${path}`)
  }
  const after = w.counts()
  assert.equal(after.events, before.events)
  assert.equal(after.items, before.items)
})

test('integrations are off by default', async (t) => {
  const w = await world(t)
  w.s.db.prepare("DELETE FROM journal_settings WHERE key='integrations_enabled'").run()
  const res = await w.call('GET', '/integration/v1/whoami')
  assert.equal(res.status, 403)
  assert.equal(res.json.error, 'integrations_disabled')
})

test('with a panic lock every §6 route answers 423 and stores nothing', async (t) => {
  const w = await world(t)
  const filed = await w.call('POST', '/integration/v1/items', { kind: 'notice', title: 'Disk almost full' })
  assert.equal(filed.status, 201)
  lockAccount({ db: w.s.db, hub: w.s.hub, securityLog: { record() {} } }, w.alice.id)
  const before = w.counts()
  for (const [method, path, body] of sixCalls(filed.json.id)) {
    const res = await w.call(method, path, body)
    assert.equal(res.status, 423, `${method} ${path}`)
    assert.equal(res.json.error, 'account_locked')
  }
  assert.deepEqual(w.counts(), before)
})

test('the per-minute limit counts every call and answers 429 before 403', async (t) => {
  const w = await world(t)
  for (let i = 0; i < 30; i++) assert.equal((await w.call('GET', '/integration/v1/whoami')).status, 200)
  for (let i = 0; i < 30; i++) assert.equal((await w.call('GET', '/forbidden-thing')).status, 403)
  // The 61st call, to a route the gate would refuse, is a 429.
  const res = await w.s.http('/forbidden-thing', { token: w.token, headers: { 'cf-connecting-ip': freshIp() } })
  assert.equal(res.status, 429)
  assert.equal(res.json.error, 'rate_limited')
  const raw = await fetch(`${w.s.base}/integration/v1/whoami`, { headers: { authorization: `Bearer ${w.token}` } })
  assert.equal(raw.status, 429)
  assert.ok(Number(raw.headers.get('retry-after')) >= 1)
  // An early refusal closes its connection and says so, so no client
  // reuses it (a reused one fails with a reset when the close lands first).
  assert.equal(raw.headers.get('connection'), 'close')
  // ...and while integrations are off, still 429 rather than 403.
  setIntegrationsEnabled(w.s.db, false)
  assert.equal((await w.call('GET', '/integration/v1/whoami')).status, 429)
  // The forbidden flood is one collapsed row (or two across a minute); the
  // 429s likewise.
  const forbidden = w.s.db.prepare("SELECT count FROM integration_writes WHERE result='forbidden'").all()
  assert.ok(forbidden.length <= 2)
  assert.equal(forbidden.reduce((n, r) => n + r.count, 0), 30)
  const limited = w.s.db.prepare("SELECT count FROM integration_writes WHERE result='limited'").all()
  assert.ok(limited.length <= 2)
  assert.equal(limited.reduce((n, r) => n + r.count, 0), 3)
  // One rate-limit notice in its feed, written by the journal.
  const notices = w.s.db.prepare("SELECT * FROM items WHERE idem_key LIKE 'ratelimit:%'").all()
  assert.equal(notices.length, 1)
  assert.equal(notices[0].origin_convo_id, w.integ.feedConvoId)
})

test('the per-minute limit is a journal setting', async (t) => {
  const w = await world(t)
  setIntegrationLimit(w.s.db, 'perMinute', 3)
  for (let i = 0; i < 3; i++) assert.equal((await w.call('GET', '/integration/v1/whoami')).status, 200)
  assert.equal((await w.call('GET', '/integration/v1/whoami')).status, 429)
})

test('pre-auth routes are unaffected by an integration token', async (t) => {
  // Every pre-auth feature on: a web directory, GitHub's web sign-in, the
  // webhook, an inbound source, the security feed and the panic token.
  // (With one off, its path falls through to device auth like any
  // unknown path, and an integration token is refused there.)
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-web-'))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const webDir = path.join(parent, 'web')
  fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Matron</title>')
  // The files the concrete paths below name.
  fs.writeFileSync(path.join(webDir, 'assets', 'x1'), 'x')
  fs.writeFileSync(path.join(webDir, 'x1'), 'x')
  const github = {
    enabled: true, webFlow: true, deviceFlow: false, host: 'github.com',
    authorizeUrl: (state) => `https://github.com/login/oauth/authorize?state=${state}`,
    exchangeCode: async () => ({ token: 'tok' }),
    fetchIdentity: async () => ({ github_id: 42, login: 'alice-example', scopes: [] }),
  }
  const w = await world(t, {
    webDir, github,
    alertWebhook: { token: ALERT_TOKEN, username: 'alice' },
    securityFeed: { token: FEED_TOKEN, account: 'alice' },
    panic: { token: PANIC_TOKEN, account: 'alice' },
  })
  createSource(w.s.db, w.alice.id, 'Scout')
  setIntegrationLimit(w.s.db, 'perMinute', 100000)
  const wrong = []
  for (const r of ROUTES.filter((x) => x.class === 'pre-auth')) {
    const res = await w.call(r.method, concrete(r.path))
    if (res.json?.error === 'integration_route_forbidden' || res.json?.error === 'integrations_disabled') wrong.push(`${r.method} ${r.path}: ${res.status}`)
  }
  assert.deepEqual(wrong, [])
  // The Alertmanager webhook takes the integration token for a wrong secret.
  assert.equal((await w.call('POST', '/alerts/alertmanager', { alerts: [] })).status, 401)
  // Sign-in ignores Authorization.
  const login = await w.s.http('/login', { method: 'POST', token: w.token, body: { username: 'alice', password: 'pw' }, headers: { 'cf-connecting-ip': freshIp() } })
  assert.equal(login.status, 200)
  assert.equal(w.s.db.prepare("SELECT COUNT(*) AS n FROM integration_writes WHERE result='forbidden'").get().n, 0)
})
