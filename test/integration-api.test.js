import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent, authToken } from '../src/auth.js'
import { openDb } from '../src/db.js'
import { upsertConversation } from '../src/journal.js'
import { createItem } from '../src/items.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { FEED_HAS_EVENTS_SQL, setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'
import { makeIntegrationHandler } from '../src/integration-http.js'
import { moveItem } from './integration-fixtures.js'

// The integration routes (spec: integration identities §5.1 to §5.3, §6,
// §8.2, §8.3; AC 3, 4, 9, 10, 17, 22 and the refusals of AC 26).

const ALL = ['messages', 'notices', 'questions', 'update_own']
let ipSeq = 0
const freshIp = () => `192.0.2.${++ipSeq % 250 + 1}`
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms))

async function world(t, opts = {}) {
  const s = await startTestServer(opts)
  t.after(() => s.close())
  const alice = s.db.prepare("SELECT id FROM users WHERE name='alice'").get() ?? await createUser(s.db, 'alice', 'pw')
  let box = null
  if (!s.db.prepare("SELECT 1 FROM conversations WHERE id='coord'").get()) {
    box = createAgent(s.db, alice.id, 'box-a')
    upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
    setCoordinatorConvoId(s.db, alice.id, 'coord')
  }
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const integration = (slug = 'ci', displayName = 'CI', scopes = ALL) => {
    const token = newIntegrationToken()
    const integ = insertIntegration(s.db, { userId: alice.id, slug, displayName, scopes, tokenHash: hashIntegrationToken(token) })
    const call = (method, p, body = null) => s.http(p, { method, token, body, headers: { 'cf-connecting-ip': freshIp() } })
    return { ...integ, token, call, post: (p, body = {}) => call('POST', p, body) }
  }
  return { s, alice, box, integration }
}

const itemRow = (db, id) => db.prepare('SELECT * FROM items WHERE id=?').get(id)
const writes = (db, where = '1=1') => db.prepare(`SELECT * FROM integration_writes WHERE ${where} ORDER BY id`).all()

test('a message goes into its own feed, sieved, with the integration sender and source', async (t) => {
  const { s, integration } = await world(t)
  const ci = integration()
  const res = await ci.post('/integration/v1/messages', { text: 'Build **red**‮ on <script>x</script> ![img](https://example.com/a.png)' })
  assert.equal(res.status, 201)
  const ev = s.db.prepare('SELECT * FROM events WHERE seq=? AND convo_id=?').get(res.json.seq, ci.feedConvoId)
  assert.ok(ev)
  assert.equal(ev.sender, 'integration:CI')
  assert.equal(ev.type, 'text')
  const p = JSON.parse(ev.payload)
  assert.deepEqual(p.source, { type: 'integration', slug: 'ci', display_name: 'CI' })
  assert.ok(!p.body.includes('‮'), 'direction overrides stripped')
  assert.ok(p.body.includes('&lt;script>'), 'raw HTML shown as typed')
  assert.ok(!p.body.includes('!['), 'an image becomes a link')
  assert.equal(p.quiet, undefined)
  // The feed was announced by its first event, and the message is unread.
  const first = s.db.prepare('SELECT * FROM events WHERE convo_id=? ORDER BY seq LIMIT 1').get(ci.feedConvoId)
  assert.equal(first.type, 'convo_meta')
  assert.equal(JSON.parse(first.payload).system, `integration:${ci.deviceId}`)
  assert.equal(s.db.prepare('SELECT unread_count FROM conversations WHERE id=?').get(ci.feedConvoId).unread_count, 1)
  // An accepted write's audit row.
  const [w] = writes(s.db, "result='ok'")
  assert.equal(w.route, 'POST /integration/v1/messages')
  assert.equal(w.http_status, 201)
  assert.equal(w.event_seq, res.json.seq)
  // whoami
  const me = await ci.call('GET', '/integration/v1/whoami')
  assert.deepEqual(me.json, { slug: 'ci', display_name: 'CI', scopes: ALL })
  assert.equal(writes(s.db).length, 1, 'whoami is not recorded')
})

test('asking whether the feed was announced goes by conversation, not through all the owner\'s events', async (t) => {
  const { s } = await world(t)
  const plan = s.db.prepare(`EXPLAIN QUERY PLAN ${FEED_HAS_EVENTS_SQL}`).all('c', 1).map((r) => r.detail).join('; ')
  assert.match(plan, /idx_events_convo \(convo_id=\?\)/)
})

test('a message: scope, fields, size and level', async (t) => {
  const { s, integration } = await world(t)
  const noMsg = integration('nomsg', 'No Messages', ['notices'])
  const before = s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n
  const r1 = await noMsg.post('/integration/v1/messages', { text: 'hi' })
  assert.equal(r1.status, 403)
  assert.deepEqual(r1.json, { error: 'scope_missing', scopes: ['messages'] })
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, before, 'nothing stored')
  const ci = integration()
  // No sender of its own choosing, no other conversation.
  for (const field of ['sender', 'convo_id', 'type']) {
    const r = await ci.post('/integration/v1/messages', { text: 'hi', [field]: 'user:alice' })
    assert.equal(r.status, 400, field)
    assert.equal(r.json.error, 'field_not_allowed')
  }
  assert.equal((await ci.post('/integration/v1/messages', { text: 'x'.repeat(8 * 1024 + 1) })).status, 413)
  assert.equal((await ci.post('/integration/v1/messages', { text: '   ' })).status, 400)
  assert.equal((await ci.post('/integration/v1/messages', { text: 'hi', level: 'loud' })).status, 400)
  const quiet = await ci.post('/integration/v1/messages', { text: 'hi', level: 'quiet' })
  assert.equal(quiet.status, 201)
  assert.equal(JSON.parse(s.db.prepare('SELECT payload FROM events WHERE seq=?').get(quiet.json.seq).payload).quiet, true)
  // Each rejected call has a row of its own.
  assert.equal(writes(s.db, "result='rejected'").length, 7)
})

test('a client send into a feed answers feed_read_only; an agent cannot publish there', async (t) => {
  const { s, box, integration } = await world(t)
  const ci = integration()
  const phone = (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'alice-phone' } })).json
  const c = await makeWsClient(s.base, { token: phone.token, cursor: 0 })
  t.after(() => c.close())
  await c.waitFor((f) => f.op === 'hello_ok')
  c.send({ op: 'send', convo_id: ci.feedConvoId, type: 'text', payload: { body: 'hello?' } })
  const err = await c.waitFor((f) => f.op === 'error')
  assert.equal(err.code, 'feed_read_only')
  const a = await makeWsClient(s.base, { token: box.token, cursor: 0 })
  t.after(() => a.close())
  await a.waitFor((f) => f.op === 'hello_ok')
  a.send({ op: 'publish', convo_id: ci.feedConvoId, type: 'text', payload: { body: 'as integration' } })
  const aerr = await a.waitFor((f) => f.op === 'error')
  assert.equal(aerr.code, 'forbidden')
  await tick()
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM events WHERE convo_id=?').get(ci.feedConvoId).n, 0)
  // An agent's publish is always sent as agent:<its name>: no agent writes
  // an integration: sender anywhere.
  a.send({ op: 'publish', convo_id: 'coord', type: 'text', payload: { body: 'hi' }, sender: 'integration:CI' })
  await tick(150)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE sender LIKE 'integration:%'").get().n, 0)
})

test('filing: each row of the scope table, owned by the feed and awaiting the user', async (t) => {
  const { s, integration } = await world(t)
  const ci = integration()
  const notice = await ci.post('/integration/v1/items', { kind: 'notice', title: 'Backup done', body: 'All **good**', labels: ['backup'], links: [{ url: 'https://example.com/run/1', title: 'Run 1' }] })
  assert.equal(notice.status, 201)
  assert.deepEqual(Object.keys(notice.json).sort(), ['id', 'num'])
  const question = await ci.post('/integration/v1/items', { kind: 'question', title: 'Deploy to prod?', actions: ['Deploy', 'Wait'] })
  assert.equal(question.status, 201)
  for (const { json: { id } } of [notice, question]) {
    const row = itemRow(s.db, id)
    assert.equal(row.origin_convo_id, ci.feedConvoId)
    assert.equal(row.origin_device_id, ci.deviceId)
    assert.equal(row.awaiting, 'user')
    assert.equal(row.created_by, 'agent')
    assert.equal(row.filed_by_device_id, ci.deviceId)
    assert.equal(row.filed_convo_id, null)
    assert.equal(row.mission_id, null)
  }
  assert.deepEqual(JSON.parse(itemRow(s.db, question.json.id).actions), ['Deploy', 'Wait'])
  // The marker is in the feed, from the integration.
  const marker = s.db.prepare("SELECT * FROM events WHERE type='item' AND convo_id=? ORDER BY seq DESC LIMIT 1").get(ci.feedConvoId)
  assert.equal(marker.sender, 'integration:CI')
  assert.equal(JSON.parse(marker.payload).source.type, 'integration')
  // Without the scope: 403 naming it, nothing stored.
  const n = s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n
  const noQ = integration('noq', 'No Questions', ['notices'])
  const r = await noQ.post('/integration/v1/items', { kind: 'question', title: 'Q?', actions: ['Yes'] })
  assert.equal(r.status, 403)
  assert.deepEqual(r.json, { error: 'scope_missing', scopes: ['questions'] })
  const noN = integration('non', 'No Notices', ['questions'])
  const r2 = await noN.post('/integration/v1/items', { kind: 'notice', title: 'N' })
  assert.deepEqual(r2.json, { error: 'scope_missing', scopes: ['notices'] })
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, n)
})

test('filing refusals: kinds, notice actions and fields', async (t) => {
  const { s, integration } = await world(t)
  const ci = integration()
  const n = s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n
  const refuse = async (body, status, error) => {
    const r = await ci.post('/integration/v1/items', body)
    assert.equal(r.status, status, JSON.stringify(body))
    assert.equal(r.json.error, error, JSON.stringify(body))
  }
  await refuse({ kind: 'task', title: 'Fix it' }, 400, 'kind_not_allowed')
  await refuse({ kind: 'decision', title: 'Decided' }, 400, 'kind_not_allowed')
  await refuse({ kind: 'notice', title: 'N', actions: ['OK'] }, 400, 'notice_actions_not_allowed')
  await refuse({ kind: 'notice', title: 'N', mission: 'm_1' }, 400, 'field_not_allowed')
  await refuse({ kind: 'question', title: 'Q', actions: ['A', 'B'], multi_select: true }, 400, 'field_not_allowed')
  await refuse({ kind: 'question', title: 'Q', actions: ['A'], step_up: true }, 400, 'field_not_allowed')
  await refuse({ kind: 'question', title: 'Q', actions: ['A'], subject: { op: 'x' } }, 400, 'field_not_allowed')
  for (const field of ['awaiting', 'private', 'attachments', 'convo_id', 'created_by']) {
    await refuse({ kind: 'notice', title: 'N', [field]: 'user' }, 400, 'field_not_allowed')
  }
  await refuse({ kind: 'notice', title: 'N', links: [{ url: 'matron://item/1' }] }, 400, 'bad_request')
  await refuse({ kind: 'notice', title: 'x'.repeat(201) }, 413, 'too_large')
  await refuse({ kind: 'notice', title: 'N', body: 'x'.repeat(32769) }, 413, 'too_large')
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, n)
})

test('comments, close and reopen on its own items, even once moved; 403 on any other', async (t) => {
  const { s, alice, box, integration } = await world(t)
  const ci = integration()
  const filed = (await ci.post('/integration/v1/items', { kind: 'question', title: 'Tests failing', actions: ['Retry'] })).json
  const c = await ci.post(`/integration/v1/items/${filed.id}/comments`, { body: 'still <b>failing</b>' })
  assert.equal(c.status, 201)
  const comment = s.db.prepare('SELECT * FROM item_comments WHERE id=?').get(c.json.comment_id)
  assert.equal(comment.author, 'agent')
  assert.equal(comment.device_id, ci.deviceId)
  assert.equal(comment.source_device_id, ci.deviceId)
  assert.equal(comment.body, 'still &lt;b>failing&lt;/b>')
  // No buttons on a comment.
  const withActions = await ci.post(`/integration/v1/items/${filed.id}/comments`, { body: 'pick', actions: ['A'] })
  assert.equal(withActions.status, 400)
  assert.equal(withActions.json.error, 'field_not_allowed')
  // Moved to the Coordinator, it is still the integration's to update; the
  // owner stays.
  moveItem(s.db, filed.id, 'coord', box.deviceId)
  const closed = await ci.post(`/integration/v1/items/${filed.id}/close`, { resolution: 'done', comment: 'green again' })
  assert.equal(closed.status, 200)
  assert.equal(closed.json.state, 'closed')
  assert.equal(itemRow(s.db, filed.id).origin_convo_id, 'coord')
  const statusRow = s.db.prepare("SELECT * FROM item_comments WHERE item_id=? AND kind='status' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(filed.id)
  assert.equal(statusRow.author, 'agent')
  assert.equal(statusRow.source_device_id, ci.deviceId)
  assert.equal((await ci.post(`/integration/v1/items/${filed.id}/close`, { resolution: 'done' })).status, 409)
  for (const resolution of ['answered', 'decided', 'reversed']) {
    assert.equal((await ci.post(`/integration/v1/items/${filed.id}/close`, { resolution })).status, 400, resolution)
  }
  const reopened = await ci.post(`/integration/v1/items/${filed.id}/reopen`, { comment: 'red again' })
  assert.equal(reopened.status, 200)
  assert.equal(reopened.json.awaiting, 'user')
  assert.equal(itemRow(s.db, filed.id).origin_convo_id, 'coord')
  assert.equal((await ci.post(`/integration/v1/items/${filed.id}/reopen`, {})).status, 409)
  // Not its item: an agent's, the journal's own (no filer), another
  // integration's, a made-up id.
  const agentItem = createItem(s.db, { userId: alice.id, kind: 'task', title: 'Agent work', originConvoId: 'coord', originDeviceId: 1, createdBy: 'agent' }).item
  const journalItem = createItem(s.db, { userId: alice.id, kind: 'notice', title: 'Journal note', originConvoId: 'coord', originDeviceId: 0, createdBy: 'agent' }).item
  assert.equal(itemRow(s.db, journalItem.id).filed_by_device_id, null)
  const other = integration('other', 'Other')
  const othersItem = (await other.post('/integration/v1/items', { kind: 'notice', title: 'Theirs' })).json
  for (const id of [agentItem.id, journalItem.id, othersItem.id, 'it_nope']) {
    for (const [p, body] of [['comments', { body: 'x' }], ['close', { resolution: 'done' }], ['reopen', {}]]) {
      const r = await ci.post(`/integration/v1/items/${id}/${p}`, body)
      assert.equal(r.status, 403, `${id} ${p}`)
    }
  }
  // Without update_own: 403 scope_missing.
  const noUpdate = integration('noup', 'No Update', ['notices'])
  const mine = (await noUpdate.post('/integration/v1/items', { kind: 'notice', title: 'Mine' })).json
  const r = await noUpdate.post(`/integration/v1/items/${mine.id}/comments`, { body: 'x' })
  assert.deepEqual(r.json, { error: 'scope_missing', scopes: ['update_own'] })
})

test('filing, commenting, closing and reopening reach no agent', async (t) => {
  const { s, box, integration } = await world(t)
  const ci = integration()
  const a = await makeWsClient(s.base, { token: box.token, cursor: 0 })
  t.after(() => a.close())
  await a.waitFor((f) => f.op === 'hello_ok')
  const seen = a.journal().length
  await ci.post('/integration/v1/messages', { text: 'build failed' })
  const q = (await ci.post('/integration/v1/items', { kind: 'question', title: 'Retry?', actions: ['Retry'] })).json
  const n = (await ci.post('/integration/v1/items', { kind: 'notice', title: 'Heads up' })).json
  await ci.post(`/integration/v1/items/${q.id}/comments`, { body: 'more' })
  await ci.post(`/integration/v1/items/${n.id}/close`, { resolution: 'done' })
  await ci.post(`/integration/v1/items/${n.id}/reopen`, {})
  // Even on an item the Coordinator owns now.
  moveItem(s.db, q.id, 'coord', box.deviceId)
  await ci.post(`/integration/v1/items/${q.id}/comments`, { body: 'after the move' })
  await ci.post(`/integration/v1/items/${q.id}/close`, { resolution: 'cancelled' })
  await tick(200)
  assert.equal(a.journal().length, seen, JSON.stringify(a.journal().slice(seen)))
  // Nothing asked the Coordinator's box for a turn.
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM items WHERE turn_requested_at IS NOT NULL').get().n, 0)
  // No old-client fallback text for an integration write.
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE json_extract(payload, '$.fallback_for') = 'item'").get().n, 0)
})

test('idempotency: same key and body answers again, another body is a conflict, keys are per integration', async (t) => {
  const { s, integration } = await world(t)
  const ci = integration()
  const body = { kind: 'notice', title: 'Nightly backup', idem_key: 'run-123' }
  const first = await ci.post('/integration/v1/items', body)
  assert.equal(first.status, 201)
  const again = await ci.post('/integration/v1/items', { title: 'Nightly backup', idem_key: 'run-123', kind: 'notice' })
  assert.equal(again.status, 201)
  assert.deepEqual(again.json, first.json)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM items WHERE title='Nightly backup'").get().n, 1)
  const conflict = await ci.post('/integration/v1/items', { ...body, title: 'Something else' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.error, 'idem_key_conflict')
  // The same key on another route is another request too.
  assert.equal((await ci.post('/integration/v1/messages', { text: 'x', idem_key: 'run-123' })).status, 409)
  // A replay is answered before the scope check and the caps.
  s.db.prepare("UPDATE integrations SET scopes='[]' WHERE device_id=?").run(ci.deviceId)
  assert.equal((await ci.post('/integration/v1/items', body)).status, 201)
  // Another integration with the same key files its own.
  const other = integration('other', 'Other')
  const theirs = await other.post('/integration/v1/items', body)
  assert.equal(theirs.status, 201)
  assert.notEqual(theirs.json.id, first.json.id)
  // Messages replay too.
  const m1 = await other.post('/integration/v1/messages', { text: 'deploy done', idem_key: 'd-1' })
  const m2 = await other.post('/integration/v1/messages', { text: 'deploy done', idem_key: 'd-1' })
  assert.deepEqual(m2.json, m1.json)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE json_extract(payload, '$.body')='deploy done'").get().n, 1)
  const rows = writes(s.db, `integration_device_id=${ci.deviceId}`)
  assert.deepEqual(rows.map((r) => r.result), ['ok', 'replay', 'rejected', 'rejected', 'replay'])
})

test('an accepted write whose audit row cannot be written fails whole', async (t) => {
  const { s, integration } = await world(t)
  const ci = integration()
  const filed = (await ci.post('/integration/v1/items', { kind: 'notice', title: 'Before' })).json
  s.db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON integration_writes WHEN NEW.result='ok' BEGIN SELECT RAISE(ABORT, 'audit down'); END")
  const count = () => ({
    items: s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n,
    events: s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n,
    comments: s.db.prepare('SELECT COUNT(*) AS n FROM item_comments').get().n,
  })
  const before = count()
  const calls = [
    ['/integration/v1/messages', { text: 'hello' }],
    ['/integration/v1/items', { kind: 'notice', title: 'After' }],
    [`/integration/v1/items/${filed.id}/comments`, { body: 'x' }],
    [`/integration/v1/items/${filed.id}/close`, { resolution: 'done' }],
  ]
  for (const [p, body] of calls) assert.equal((await ci.post(p, body)).status, 500, p)
  assert.deepEqual(count(), before)
  assert.equal(itemRow(s.db, filed.id).state, 'open')
})

test('an accepted write whose item marker cannot be appended stores nothing', async (t) => {
  const { s, integration } = await world(t)
  const ci = integration()
  const filed = (await ci.post('/integration/v1/items', { kind: 'notice', title: 'Before' })).json
  const closed = (await ci.post('/integration/v1/items', { kind: 'notice', title: 'Closed' })).json
  assert.equal((await ci.post(`/integration/v1/items/${closed.id}/close`, { resolution: 'done' })).status, 200)
  s.db.exec("CREATE TRIGGER fail_marker BEFORE INSERT ON events WHEN NEW.type='item' BEGIN SELECT RAISE(ABORT, 'marker down'); END")
  const count = () => ({
    items: s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n,
    events: s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n,
    comments: s.db.prepare('SELECT COUNT(*) AS n FROM item_comments').get().n,
    writes: s.db.prepare("SELECT COUNT(*) AS n FROM integration_writes WHERE result='ok'").get().n,
  })
  const before = count()
  const calls = [
    ['/integration/v1/items', { kind: 'notice', title: 'After', idem_key: 'k-file' }],
    [`/integration/v1/items/${filed.id}/comments`, { body: 'x', idem_key: 'k-comment' }],
    [`/integration/v1/items/${filed.id}/close`, { resolution: 'done', idem_key: 'k-close' }],
    [`/integration/v1/items/${closed.id}/reopen`, { idem_key: 'k-reopen' }],
  ]
  for (const [p, body] of calls) assert.equal((await ci.post(p, body)).status, 500, p)
  assert.deepEqual(count(), before)
  assert.equal(itemRow(s.db, filed.id).state, 'open')
  assert.equal(itemRow(s.db, closed.id).state, 'closed')
  // Nothing was stored, so a retry is a fresh write, not a replay of a
  // success that never got its marker.
  s.db.exec('DROP TRIGGER fail_marker')
  const retry = await ci.post('/integration/v1/items', { kind: 'notice', title: 'After', idem_key: 'k-file' })
  assert.equal(retry.status, 201)
  assert.ok(s.db.prepare("SELECT 1 FROM events WHERE type='item' AND json_extract(payload, '$.item_id')=?").get(retry.json.id))
})

test('daily caps count a write on the UTC day it is accepted, not the day its request arrived', async (t) => {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  setIntegrationsEnabled(db, true)
  setIntegrationLimit(db, 'writes', 1)
  const token = newIntegrationToken()
  const integ = insertIntegration(db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ALL, tokenHash: hashIntegrationToken(token) })
  const midnight = Date.UTC(2026, 11, 6)
  let clock = midnight - 60000
  const handle = makeIntegrationHandler({ db, clock: () => clock })
  const server = http.createServer((req, res) => {
    handle(req, res, new URL(req.url, 'http://localhost'), authToken(db, token), {
      rejectEarly: (_req, r, status, body) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)) },
    }).catch((err) => { res.writeHead(500); res.end(String(err)) })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.close(); db.close() })
  // The day's one write, a minute before midnight.
  const send = (body, { flipAt = null } = {}) => new Promise((resolve, reject) => {
    const raw = JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/integration/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, retryAfter: res.headers['retry-after'], json: data ? JSON.parse(data) : null }))
    })
    req.on('error', reject)
    if (flipAt == null) return req.end(raw)
    // Half the body before midnight, the rest after it.
    req.write(raw.slice(0, 5))
    setTimeout(() => { clock = flipAt; req.end(raw.slice(5)) }, 100)
  })
  assert.equal((await send({ text: 'first' })).status, 201)
  // Over the cap on the old day.
  const over = await send({ text: 'refused' })
  assert.equal(over.status, 429)
  assert.equal(over.retryAfter, '60')
  // Arrives before midnight, accepted after it: the new day's first write.
  const late = await send({ text: 'second' }, { flipAt: midnight + 1000 })
  assert.equal(late.status, 201)
  const row = db.prepare("SELECT ts FROM integration_writes WHERE integration_device_id=? AND result='ok' ORDER BY id DESC LIMIT 1").get(integ.deviceId)
  assert.equal(row.ts, midnight + 1000)
  // And the new day's cap is now spent, with Retry-After to the next midnight.
  const next = await send({ text: 'third' })
  assert.equal(next.status, 429)
  assert.equal(next.retryAfter, String(24 * 60 * 60 - 1))
})

test('daily caps: 20 questions and 50 notices a UTC day, messages unaffected, per-integration overrides', async (t) => {
  const { s, integration } = await world(t)
  const ci = integration()
  for (let i = 0; i < 20; i++) assert.equal((await ci.post('/integration/v1/items', { kind: 'question', title: `Q${i}`, actions: ['OK'] })).status, 201)
  const q21 = await fetch(`${s.base}/integration/v1/items`, { method: 'POST', headers: { authorization: `Bearer ${ci.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'question', title: 'Q20', actions: ['OK'] }) })
  assert.equal(q21.status, 429)
  assert.deepEqual(await q21.json(), { error: 'daily_cap', daily_cap: 'questions' })
  assert.ok(Number(q21.headers.get('retry-after')) >= 1)
  for (let i = 0; i < 50; i++) assert.equal((await ci.post('/integration/v1/items', { kind: 'notice', title: `N${i}` })).status, 201)
  const n51 = await ci.post('/integration/v1/items', { kind: 'notice', title: 'N50' })
  assert.equal(n51.status, 429)
  assert.equal(n51.json.daily_cap, 'notices')
  assert.equal((await ci.post('/integration/v1/messages', { text: 'still talking' })).status, 201)
  // A reopen counts as a filing.
  const someQ = s.db.prepare("SELECT id FROM items WHERE filed_by_device_id=? AND kind='question' LIMIT 1").get(ci.deviceId).id
  assert.equal((await ci.post(`/integration/v1/items/${someQ}/close`, { resolution: 'done' })).status, 200)
  const reopen = await ci.post(`/integration/v1/items/${someQ}/reopen`, {})
  assert.equal(reopen.status, 429)
  assert.equal(reopen.json.daily_cap, 'questions')
  // One integration's override changes only its own caps.
  const big = integration('big', 'Big')
  s.db.prepare("UPDATE integrations SET caps='{\"questions\":2}' WHERE device_id=?").run(big.deviceId)
  assert.equal((await big.post('/integration/v1/items', { kind: 'question', title: 'B1', actions: ['OK'] })).status, 201)
  assert.equal((await big.post('/integration/v1/items', { kind: 'question', title: 'B2', actions: ['OK'] })).status, 201)
  assert.equal((await big.post('/integration/v1/items', { kind: 'question', title: 'B3', actions: ['OK'] })).status, 429)
  const fresh = integration('fresh', 'Fresh')
  assert.equal((await fresh.post('/integration/v1/items', { kind: 'question', title: 'F1', actions: ['OK'] })).status, 201)
  // At most one rate-limit notice per integration and UTC day, the journal's.
  const notices = s.db.prepare("SELECT * FROM items WHERE idem_key LIKE 'ratelimit:%' ORDER BY created_at").all()
  assert.deepEqual(notices.map((r) => r.idem_key).sort(), [`ratelimit:${big.deviceId}:${new Date().toISOString().slice(0, 10)}`, `ratelimit:${ci.deviceId}:${new Date().toISOString().slice(0, 10)}`].sort())
  for (const r of notices) {
    assert.equal(r.kind, 'notice')
    assert.equal(r.created_by, 'agent')
    assert.equal(r.origin_device_id, 0)
    assert.equal(r.filed_by_device_id, null)
    assert.equal(JSON.parse(r.actions).length, 1, 'the Seen button alone')
  }
  const ciNotice = notices.find((r) => r.idem_key.startsWith(`ratelimit:${ci.deviceId}:`))
  assert.equal(ciNotice.origin_convo_id, ci.feedConvoId)
  assert.match(ciNotice.title, /^CI hit its rate limit$/)
  assert.match(ciNotice.body, /20 questions/)
  const marker = s.db.prepare("SELECT sender FROM events WHERE type='item' AND json_extract(payload, '$.item_id')=?").get(ciNotice.id)
  assert.equal(marker.sender, 'journal')
  // The notice is no integration's to update.
  assert.equal((await ci.post(`/integration/v1/items/${ciNotice.id}/close`, { resolution: 'done' })).status, 403)
  // 429s are collapsed.
  assert.ok(writes(s.db, `integration_device_id=${ci.deviceId} AND result='limited'`).length <= 2)
})

test('the writes cap is a journal setting, and the caps hold across a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-integ-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'journal.db')
  const one = await world(t, { dbPath })
  const ci = one.integration()
  setIntegrationLimit(one.s.db, 'writes', 3)
  for (let i = 0; i < 3; i++) assert.equal((await ci.post('/integration/v1/messages', { text: `m${i}` })).status, 201)
  const over = await ci.post('/integration/v1/messages', { text: 'm3' })
  assert.equal(over.status, 429)
  assert.equal(over.json.daily_cap, 'writes')
  await one.s.close()
  const two = await world(t, { dbPath })
  const again = await two.s.http('/integration/v1/messages', { method: 'POST', token: ci.token, body: { text: 'm4' }, headers: { 'cf-connecting-ip': freshIp() } })
  assert.equal(again.status, 429)
  assert.equal(again.json.daily_cap, 'writes')
})
