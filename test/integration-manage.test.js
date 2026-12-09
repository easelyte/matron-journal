import test from 'node:test'
import http from 'node:http'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'
import { hashIntegrationToken, insertIntegration } from '../src/integrations.js'
import { runAdmin } from '../bin/matron-admin.js'
import { adminLogOf, adminLogSummary, integrationView, createIntegration, adoptDevice, ADMIN_CLI } from '../src/integration-manage.js'
import { openDb } from '../src/db.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { feedSnippet } from '../src/journal.js'
import { revokeDevice } from '../src/auth.js'
import { attachKey, signingClient, TEST_PUBLIC_URL } from './integration-stepup-helpers.js'

// Managing integrations (spec: integration identities §6.1, §8.1, §8.2;
// AC 11, 21, 22, and the display_name rules of AC 5).

let ipSeq = 0
const freshIp = () => `198.51.100.${++ipSeq % 250 + 1}`

// The phone holds an approval key, and `client` (and `as` for a token with
// a key attached through `withKey`) signs what needs signing
// (test/integration-stepup-helpers.js).
async function world(t) {
  const lines = []
  const s = await startTestServer({ publicUrl: TEST_PUBLIC_URL, securityLog: { out: (l) => lines.push(JSON.parse(l)), file: null } })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const keys = new Map()
  const withKey = (device) => { keys.set(device.token, attachKey(s.db, alice.id, device.deviceId, { name: `key-${device.deviceId}` })); return device }
  withKey(phone)
  const plain = (token) => (method, p, body = null) => s.http(p, { method, token, body, headers: { 'cf-connecting-ip': freshIp() } })
  const as = (token) => signingClient(s, token, keys.get(token), plain(token))
  const client = as(phone.token)
  const create = async (body) => {
    const res = await client('POST', '/integrations', body)
    return res
  }
  return { s, alice, phone, client, as, plain, withKey, create, lines }
}

const adminLog = (db, id) => db.prepare('SELECT * FROM integration_admin_log WHERE integration_device_id=? ORDER BY id').all(id)
const tick = () => new Promise((r) => setTimeout(r, 20))
// The daily caps and today's counts are per UTC day, read from the real
// clock (the server has no clock seam for them): a test that counts them
// starts outside the last seconds of a UTC day, so its requests share one.
const DAY_MS = 24 * 3600000
async function oneUtcDay(margin = 10000) {
  const left = DAY_MS - (Date.now() % DAY_MS)
  if (left < margin) await new Promise((r) => setTimeout(r, left + 50))
}

test('create: defaults, token once, feed titled with the cleaned name, audit and security event', async (t) => {
  const { s, phone, client, as, create, lines } = await world(t)
  const res = await create({ slug: 'ci', display_name: '  Build   Bot ' })
  assert.equal(res.status, 201)
  const { integration: v, token } = res.json
  assert.match(token, /^mti_[0-9a-f]{64}$/)
  assert.equal(v.display_name, 'Build Bot')
  assert.deepEqual(v.scopes, ['messages', 'notices', 'update_own'])
  assert.equal(v.push_level, 'normal')
  assert.equal(v.caps, null)
  assert.equal(v.revoked, false)
  assert.equal(v.created_by_device_id, phone.deviceId)
  assert.equal(s.db.prepare('SELECT title FROM conversations WHERE id=?').get(v.feed_convo_id).title, 'Build Bot')
  const meta = s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta'").get(v.feed_convo_id)
  assert.equal(JSON.parse(meta.payload).system, `integration:${v.id}`)
  // The token works, and is shown nowhere again.
  const me = await as(token)('GET', '/integration/v1/whoami')
  assert.equal(me.status, 200)
  assert.equal(me.json.display_name, 'Build Bot')
  const got = await client('GET', `/integrations/${v.id}`)
  assert.equal(got.status, 200)
  assert.equal(got.json.token, undefined)
  // No notice without questions.
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM items WHERE origin_convo_id=?').get(v.feed_convo_id).n, 0)
  const [row] = adminLog(s.db, v.id)
  assert.equal(row.action, 'create')
  assert.equal(row.actor, 'client')
  assert.equal(row.actor_device_id, phone.deviceId)
  assert.ok(row.ip)
  assert.ok(!row.detail.includes(token.slice(4)) && !row.detail.includes(hashIntegrationToken(token)))
  await tick()
  const ev = lines.filter((l) => l.event === 'integration_created')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].device_id, phone.deviceId)
  assert.equal(ev[0].device_name, 'phone')
  assert.equal(ev[0].target, `integration:${v.id}:ci`)
  assert.equal(ev[0].decided_by, 'user')
  assert.ok(!JSON.stringify(lines).includes(token.slice(4)) && !JSON.stringify(lines).includes(hashIntegrationToken(token)))
})

test('create refusals: name, slug, scopes, caps, agents, integrations off', async (t) => {
  const { s, alice, as, create } = await world(t)
  for (const name of ['', '   ', 'x'.repeat(81), 'Bad<name>', 'emoji 🚀']) {
    const r = await create({ slug: 'a', display_name: name })
    assert.equal(r.status, 400, JSON.stringify(name))
    assert.equal(r.json.error, 'display_name_invalid')
  }
  // 80 after collapsing is fine, and format characters are stripped.
  assert.equal((await create({ slug: 'long', display_name: `${'a'.repeat(40)}    ${'b'.repeat(39)}` })).status, 201)
  assert.equal((await create({ slug: 'zw', display_name: 'Zero​Width' })).json.integration.display_name, 'ZeroWidth')
  assert.equal((await create({ slug: 'Bad', display_name: 'x' })).json.error, 'slug_invalid')
  assert.equal((await create({ slug: '-x', display_name: 'x' })).json.error, 'slug_invalid')
  assert.equal((await create({ slug: 'a'.repeat(33), display_name: 'x' })).json.error, 'slug_invalid')
  assert.equal((await create({ slug: 'journal', display_name: 'x' })).json.error, 'slug_reserved')
  assert.equal((await create({ slug: 'long', display_name: 'x' })).status, 409)
  assert.equal((await create({ slug: 'ok', display_name: 'x', scopes: ['tasks'] })).json.error, 'scopes_invalid')
  assert.equal((await create({ slug: 'ok', display_name: 'x', caps: { questions: 0 } })).json.error, 'caps_invalid')
  assert.equal((await create({ slug: 'ok', display_name: 'x', caps: { messages: 5 } })).json.error, 'caps_invalid')
  assert.equal((await create({ slug: 'ok', display_name: 'x', push_level: 'loud' })).json.error, 'push_level_invalid')
  const box = createAgent(s.db, alice.id, 'box-a')
  const agent = as(box.token)
  for (const [m, p] of [['GET', '/integrations'], ['POST', '/integrations'], ['GET', '/integrations/1/writes']]) {
    const r = await agent(m, p, m === 'POST' ? { slug: 'x', display_name: 'x' } : null)
    assert.equal(r.status, 403, `${m} ${p}`)
  }
  setIntegrationsEnabled(s.db, false)
  const off = await create({ slug: 'off', display_name: 'Off' })
  assert.equal(off.status, 403)
  assert.equal(off.json.error, 'integrations_disabled')
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM integrations WHERE slug='off'").get().n, 0)
})

test('questions: one For you notice per change that adds it, none for a repeated PATCH', async (t) => {
  const { s, client, create } = await world(t)
  const { integration: v } = (await create({ slug: 'gh', display_name: 'GitHub', scopes: ['messages', 'questions'] })).json
  const notices = () => s.db.prepare("SELECT * FROM items WHERE origin_convo_id=? AND kind='notice' ORDER BY created_at").all(v.feed_convo_id)
  let [n] = notices()
  assert.equal(notices().length, 1)
  assert.equal(n.title, 'GitHub can now ask you questions')
  assert.match(n.body, /Created from phone/)
  assert.equal(n.created_by, 'agent')
  assert.equal(n.origin_device_id, 0)
  assert.equal(n.filed_by_device_id, null)
  assert.equal(n.awaiting, 'user')
  assert.match(n.idem_key, new RegExp(`^integration-questions:${v.id}:\\d+$`))
  const marker = s.db.prepare("SELECT sender FROM events WHERE convo_id=? AND type='item'").get(v.feed_convo_id)
  assert.equal(marker.sender, 'journal')
  // The same PATCH again changes nothing and files nothing.
  for (let i = 0; i < 2; i++) assert.equal((await client('PATCH', `/integrations/${v.id}`, { scopes: ['messages', 'questions'] })).status, 200)
  assert.equal(notices().length, 1)
  assert.equal(adminLog(s.db, v.id).filter((r) => r.action === 'scopes').length, 0)
  // Narrow, then widen back to the same set: questions is added again, so
  // the user hears about it again.
  await client('PATCH', `/integrations/${v.id}`, { scopes: ['messages'] })
  assert.equal(notices().length, 1)
  await client('PATCH', `/integrations/${v.id}`, { scopes: ['questions', 'messages'] })
  assert.equal(notices().length, 2)
  await client('PATCH', `/integrations/${v.id}`, { scopes: ['questions', 'messages'] })
  assert.equal(notices().length, 2)
  // Widening to a new set with questions: one more.
  const { integration: w } = (await create({ slug: 'ci', display_name: 'CI' })).json
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM items WHERE origin_convo_id=?').get(w.feed_convo_id).n, 0)
  const r = await client('PATCH', `/integrations/${w.id}`, { scopes: ['messages', 'notices', 'questions', 'update_own'] })
  assert.equal(r.status, 200)
  n = s.db.prepare('SELECT * FROM items WHERE origin_convo_id=?').all(w.feed_convo_id)
  assert.equal(n.length, 1)
  assert.match(n[0].body, /Changed from phone/)
  await client('PATCH', `/integrations/${w.id}`, { scopes: ['messages', 'notices', 'questions', 'update_own'] })
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM items WHERE origin_convo_id=?').get(w.feed_convo_id).n, 1)
  // The notice reads as the journal's: no integration source.
  const read = await client('GET', `/items/${n[0].id}`)
  assert.equal(read.status, 200)
  assert.equal(read.json.item.source ?? null, null)
})

test('PATCH: rename retitles the feed in the same change; scopes, push level and caps; one audit row each', async (t) => {
  const { s, phone, client, create, lines } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI' })).json
  const r = await client('PATCH', `/integrations/${v.id}`, { display_name: '  Night   Build ', scopes: ['messages', 'notices', 'update_own', 'questions'], push_level: 'quiet', caps: { questions: 3 } })
  assert.equal(r.status, 200)
  assert.equal(r.json.integration.display_name, 'Night Build')
  assert.equal(r.json.integration.push_level, 'quiet')
  assert.deepEqual(r.json.integration.caps, { questions: 3 })
  assert.equal(s.db.prepare('SELECT title FROM conversations WHERE id=?').get(v.feed_convo_id).title, 'Night Build')
  const metas = s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta' ORDER BY seq").all(v.feed_convo_id).map((e) => JSON.parse(e.payload))
  assert.equal(metas.at(-1).title, 'Night Build')
  assert.deepEqual(adminLog(s.db, v.id).map((x) => x.action), ['create', 'rename', 'scopes', 'push_level', 'caps'])
  for (const x of adminLog(s.db, v.id)) assert.equal(x.actor_device_id, phone.deviceId)
  assert.deepEqual(JSON.parse(adminLog(s.db, v.id)[1].detail), { from: 'CI', to: 'Night Build' })
  // The token keeps working under the new name.
  const me = await s.http('/integration/v1/whoami', { token })
  assert.equal(me.json.display_name, 'Night Build')
  // Narrowing is no widening: no security event for it.
  await client('PATCH', `/integrations/${v.id}`, { scopes: ['messages'] })
  await tick()
  assert.equal(lines.filter((l) => l.event === 'integration_scopes_widened').length, 1)
  assert.equal(lines.find((l) => l.event === 'integration_scopes_widened').device_id, phone.deviceId)
  // Refusals.
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { display_name: 'a<b' })).json.error, 'display_name_invalid')
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { slug: 'x' })).json.error, 'slug_immutable')
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { token: 'x' })).json.error, 'field_not_allowed')
  assert.equal((await client('PATCH', '/integrations/999999', { push_level: 'normal' })).status, 404)
  setIntegrationsEnabled(s.db, false)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { push_level: 'normal' })).json.error, 'integrations_disabled')
})

test('caps set through POST and PATCH change only that integration', async (t) => {
  await oneUtcDay()
  const { s, client, as, create } = await world(t)
  const all = ['messages', 'notices', 'questions', 'update_own']
  const a = (await create({ slug: 'a', display_name: 'A', scopes: all, caps: { questions: 1 } })).json
  const b = (await create({ slug: 'b', display_name: 'B', scopes: all })).json
  const ask = (tok, i) => as(tok)('POST', '/integration/v1/items', { kind: 'question', title: `q${i}`, actions: ['Yes', 'No'] })
  assert.equal((await ask(a.token, 1)).status, 201)
  const over = await ask(a.token, 2)
  assert.equal(over.status, 429)
  assert.equal(over.json.daily_cap, 'questions')
  for (let i = 0; i < 3; i++) assert.equal((await ask(b.token, i)).status, 201)
  // Raised through PATCH: the next one goes in.
  assert.equal((await client('PATCH', `/integrations/${a.integration.id}`, { caps: { questions: 2, notices: 5 } })).status, 200)
  assert.equal((await ask(a.token, 3)).status, 201)
  assert.equal((await ask(a.token, 4)).status, 429)
  // Back to the journal's own caps.
  assert.equal((await client('PATCH', `/integrations/${a.integration.id}`, { caps: null })).json.integration.caps, null)
  assert.equal(s.db.prepare('SELECT caps FROM integrations WHERE device_id=?').get(a.integration.id).caps, null)
})

test('list and reads: last write, counts, request audit and management audit, user only', async (t) => {
  await oneUtcDay()
  const { s, alice, client, as, create } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI' })).json
  for (let i = 0; i < 3; i++) assert.equal((await as(token)('POST', '/integration/v1/messages', { text: `m${i}` })).status, 201)
  await as(token)('POST', '/integration/v1/items', { kind: 'question', title: 'q', actions: ['a'] }) // scope_missing: rejected
  const list = await client('GET', '/integrations')
  assert.equal(list.status, 200)
  const [row] = list.json.integrations
  assert.equal(row.id, v.id)
  assert.ok(row.last_write_at > 0)
  assert.equal(row.today.writes, 3)
  assert.equal(row.writes_today, 3)
  assert.equal(row.days.length, 1)
  assert.equal(row.days[0].writes, 3)
  const w = await client('GET', `/integrations/${v.id}/writes?limit=2`)
  assert.equal(w.status, 200)
  assert.equal(w.json.writes.length, 2)
  assert.equal(w.json.writes[0].result, 'rejected')
  assert.equal(w.json.writes[0].body_hash, undefined)
  const w2 = await client('GET', `/integrations/${v.id}/writes?limit=2&before=${w.json.next_before}`)
  assert.equal(w2.json.writes.length, 2)
  assert.ok(w2.json.writes[0].id < w.json.writes[1].id)
  assert.equal((await client('GET', `/integrations/${v.id}/writes?limit=x`)).status, 400)
  const log = await client('GET', `/integrations/${v.id}/admin-log`)
  assert.equal(log.json.entries[0].action, 'create')
  assert.equal(log.json.entries[0].detail.slug, 'ci')
  // Another user's integration is not there for them.
  const bob = await createUser(s.db, 'bob', 'pw')
  const bobPhone = createClientDevice(s.db, bob.id, 'bob-phone')
  for (const p of [`/integrations/${v.id}`, `/integrations/${v.id}/writes`, `/integrations/${v.id}/admin-log`]) {
    assert.equal((await as(bobPhone.token)('GET', p)).status, 404, p)
  }
  assert.deepEqual((await as(bobPhone.token)('GET', '/integrations')).json.integrations, [])
  assert.equal((await as(bobPhone.token)('DELETE', `/integrations/${v.id}`)).status, 404)
  assert.ok(alice)
})

test('rotate: a new token, the old one a bare 401; refused once revoked', async (t) => {
  const { s, phone, client, as, create, lines } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI' })).json
  const r = await client('POST', `/integrations/${v.id}/rotate`)
  assert.equal(r.status, 200)
  assert.match(r.json.token, /^mti_/)
  assert.notEqual(r.json.token, token)
  assert.equal((await as(r.json.token)('GET', '/integration/v1/whoami')).status, 200)
  const old = await as(token)('GET', '/integration/v1/whoami')
  assert.equal(old.status, 401)
  assert.equal(old.json.error, 'unauthenticated')
  const row = s.db.prepare('SELECT revoked_at, revoked_token_hash FROM integrations WHERE device_id=?').get(v.id)
  assert.equal(row.revoked_at, null)
  assert.equal(row.revoked_token_hash, null)
  await tick()
  const ev = lines.find((l) => l.event === 'integration_rotated')
  assert.equal(ev.device_id, phone.deviceId)
  assert.equal(ev.target, `integration:${v.id}:ci`)
  assert.ok(!JSON.stringify(lines).includes(r.json.token.slice(4)))
  assert.equal((await client('DELETE', `/integrations/${v.id}`)).status, 200)
  const again = await client('POST', `/integrations/${v.id}/rotate`)
  assert.equal(again.status, 409)
  assert.equal(again.json.error, 'integration_revoked')
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { display_name: 'X' })).json.error, 'integration_revoked')
  assert.equal((await client('DELETE', `/integrations/${v.id}`)).json.error, 'integration_revoked')
  assert.deepEqual(adminLog(s.db, v.id).map((x) => x.action), ['create', 'rotate', 'revoke'])
})

test('revoke: integration_revoked on the next call, history and labels stay, feed marked revoked', async (t) => {
  const { s, phone, client, as, create, lines } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI', scopes: ['notices', 'update_own'] })).json
  const filed = await as(token)('POST', '/integration/v1/items', { kind: 'notice', title: 'deploy done' })
  assert.equal(filed.status, 201)
  const hash = s.db.prepare('SELECT token_hash FROM devices WHERE id=?').get(v.id).token_hash
  const r = await client('DELETE', `/integrations/${v.id}`)
  assert.equal(r.status, 200)
  assert.equal(r.json.integration.revoked, true)
  const dev = s.db.prepare('SELECT * FROM devices WHERE id=?').get(v.id)
  assert.match(dev.token_hash, new RegExp(`^revoked:${v.id}:[0-9a-f]+$`))
  assert.equal(dev.name, 'CI')
  assert.equal(dev.kind, 'integration')
  const row = s.db.prepare('SELECT * FROM integrations WHERE device_id=?').get(v.id)
  assert.equal(row.revoked_token_hash, hash)
  assert.ok(row.revoked_at > 0)
  const next = await as(token)('POST', '/integration/v1/messages', { text: 'x' })
  assert.equal(next.status, 401)
  assert.equal(next.json.error, 'integration_revoked')
  // The item keeps its label and reads as before.
  const item = await client('GET', `/items/${filed.json.id}`)
  assert.equal(item.status, 200)
  assert.deepEqual(item.json.item.source, { type: 'integration', slug: 'ci', display_name: 'CI' })
  // The feed: read-only, and marked revoked in the snapshot and live.
  const snap = await client('GET', '/snapshot')
  const feed = snap.json.conversations.find((c) => c.id === v.feed_convo_id)
  assert.equal(feed.integration_revoked, true)
  assert.ok(snap.json.conversations.filter((c) => c.id !== v.feed_convo_id).every((c) => c.integration_revoked === undefined))
  const meta = s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta' ORDER BY seq DESC").get(v.feed_convo_id)
  assert.equal(JSON.parse(meta.payload).integration_revoked, true)
  await tick()
  const ev = lines.find((l) => l.event === 'integration_revoked')
  assert.equal(ev.device_id, phone.deviceId)
  assert.ok(!JSON.stringify(lines).includes(hash))
})

test('remove: only after revoke; closes open feed items, archives the feed, frees the slug, keeps the row and its history readable', async (t) => {
  const { s, client, as, create } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI', scopes: ['notices', 'questions', 'update_own'] })).json
  const open = await as(token)('POST', '/integration/v1/items', { kind: 'question', title: 'ship?', actions: ['Yes'] })
  const done = await as(token)('POST', '/integration/v1/items', { kind: 'notice', title: 'old' })
  await as(token)('POST', `/integration/v1/items/${done.json.id}/close`, { resolution: 'done' })
  const live = await client('POST', `/integrations/${v.id}/remove`)
  assert.equal(live.status, 409)
  assert.equal(live.json.error, 'integration_live')
  assert.ok(s.db.prepare('SELECT 1 FROM integrations WHERE device_id=?').get(v.id))
  assert.equal((await client('DELETE', `/integrations/${v.id}`)).status, 200)
  const r = await client('POST', `/integrations/${v.id}/remove`)
  assert.equal(r.status, 200)
  // The For you notice about questions and the open question.
  assert.equal(r.json.closed, 2)
  const q = s.db.prepare('SELECT * FROM items WHERE id=?').get(open.json.id)
  assert.equal(q.state, 'closed')
  assert.equal(q.resolution, 'cancelled')
  assert.equal(s.db.prepare('SELECT resolution FROM items WHERE id=?').get(done.json.id).resolution, 'done')
  assert.ok(s.db.prepare('SELECT archived_at FROM convo_archive WHERE convo_id=?').get(v.feed_convo_id).archived_at > 0)
  const kept = s.db.prepare('SELECT slug, removed_at, revoked_token_hash FROM integrations WHERE device_id=?').get(v.id)
  assert.equal(kept.slug, null)
  assert.ok(kept.removed_at > 0)
  assert.equal(kept.revoked_token_hash, null)
  assert.equal(s.db.prepare('SELECT kind FROM devices WHERE id=?').get(v.id).kind, 'integration')
  // Its old token answers like an unknown one.
  const old = await as(token)('GET', '/integration/v1/whoami')
  assert.equal(old.status, 401)
  assert.notEqual(old.json?.error, 'integration_revoked')
  // Still listed and readable, marked removed, with no slug.
  const one = await client('GET', `/integrations/${v.id}`)
  assert.equal(one.status, 200)
  assert.equal(one.json.integration.removed, true)
  assert.equal(one.json.integration.removed_at, kept.removed_at)
  assert.equal(one.json.integration.slug, null)
  assert.equal(one.json.integration.revoked, true)
  const listed = (await client('GET', '/integrations')).json.integrations.find((x) => x.id === v.id)
  assert.equal(listed.removed, true)
  const log = await client('GET', `/integrations/${v.id}/admin-log`)
  assert.equal(log.status, 200)
  assert.deepEqual(log.json.entries.map((x) => x.action), ['remove', 'revoke', 'create'])
  assert.equal(log.json.next_before, null)
  assert.equal((await client('GET', `/integrations/${v.id}/writes`)).status, 200)
  // Nothing else can be done to it.
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { display_name: 'X' })).status, 404)
  assert.equal((await client('POST', `/integrations/${v.id}/rotate`)).status, 404)
  assert.equal((await client('DELETE', `/integrations/${v.id}`)).status, 404)
  assert.equal((await client('POST', `/integrations/${v.id}/remove`)).status, 404)
  // Its items now name the device, with no slug.
  const item = await client('GET', `/items/${open.json.id}`)
  assert.deepEqual(item.json.item.source, { type: 'integration', slug: null, display_name: 'CI', device_id: v.id })
  // The slug is free again, for a different author.
  const again = await client('POST', '/integrations', { slug: 'ci', display_name: 'CI' })
  assert.equal(again.status, 201)
  assert.notEqual(again.json.integration.id, v.id)
  // The management audit is kept.
  assert.deepEqual(adminLog(s.db, v.id).map((x) => x.action), ['create', 'revoke', 'remove'])
})

test('the device revoke paths refuse an integration and change nothing', async (t) => {
  const { s, client, create } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI' })).json
  const before = s.db.prepare('SELECT * FROM devices WHERE id=?').get(v.id)
  const r = await client('POST', `/devices/${v.id}/revoke`, {})
  assert.equal(r.status, 409)
  assert.equal(r.json.error, 'integration_device')
  await assert.rejects(runAdmin(s.db, ['device', 'revoke', String(v.id)], { securityLog: { record() {} } }), /use integration revoke/)
  assert.deepEqual(s.db.prepare('SELECT * FROM devices WHERE id=?').get(v.id), before)
  assert.equal((await s.http('/integration/v1/whoami', { token })).status, 200)
})

test('a failed management audit insert fails the change with 500 and changes nothing', async (t) => {
  const { s, client, create } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI' })).json
  s.db.exec("CREATE TRIGGER fail_admin_log BEFORE INSERT ON integration_admin_log BEGIN SELECT RAISE(ABORT, 'forced'); END")
  const before = {
    integ: s.db.prepare('SELECT * FROM integrations WHERE device_id=?').get(v.id),
    dev: s.db.prepare('SELECT * FROM devices WHERE id=?').get(v.id),
    convo: s.db.prepare('SELECT title FROM conversations WHERE id=?').get(v.feed_convo_id),
    events: s.db.prepare('SELECT COUNT(*) n FROM events').get().n,
    items: s.db.prepare('SELECT COUNT(*) n FROM items').get().n,
    sec: s.db.prepare('SELECT COUNT(*) n FROM security_events').get().n,
  }
  const calls = [
    ['POST', '/integrations', { slug: 'gh', display_name: 'GitHub', scopes: ['questions'] }],
    ['PATCH', `/integrations/${v.id}`, { display_name: 'Renamed', scopes: ['questions'] }],
    ['POST', `/integrations/${v.id}/rotate`],
    ['DELETE', `/integrations/${v.id}`],
  ]
  for (const [m, p, body] of calls) assert.equal((await client(m, p, body ?? null)).status, 500, `${m} ${p}`)
  assert.deepEqual(s.db.prepare('SELECT * FROM integrations WHERE device_id=?').get(v.id), before.integ)
  assert.deepEqual(s.db.prepare('SELECT * FROM devices WHERE id=?').get(v.id), before.dev)
  assert.deepEqual(s.db.prepare('SELECT title FROM conversations WHERE id=?').get(v.feed_convo_id), before.convo)
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM integrations WHERE slug='gh'").get().n, 0)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM events').get().n, before.events)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM items').get().n, before.items)
  await tick()
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM security_events').get().n, before.sec)
  assert.equal((await s.http('/integration/v1/whoami', { token })).status, 200)
  // Remove, after a revoke that went through.
  s.db.exec('DROP TRIGGER fail_admin_log')
  assert.equal((await client('DELETE', `/integrations/${v.id}`)).status, 200)
  s.db.exec("CREATE TRIGGER fail_admin_log BEFORE INSERT ON integration_admin_log BEGIN SELECT RAISE(ABORT, 'forced'); END")
  assert.equal((await client('POST', `/integrations/${v.id}/remove`)).status, 500)
  assert.ok(s.db.prepare('SELECT 1 FROM integrations WHERE device_id=?').get(v.id))
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM convo_archive WHERE convo_id=?').get(v.feed_convo_id).n, 0)
})

test('the admin CLI: create, rename, scopes, rotate, revoke, remove, audited as admin_cli', async (t) => {
  const { s } = await world(t)
  const events = []
  const securityLog = { record: (userId, event, fields) => events.push({ event, ...fields }) }
  const run = (...argv) => runAdmin(s.db, ['integration', ...argv], { securityLog })
  const out = await run('create', 'alice', 'backups', 'Backups', '--scopes', 'messages,questions')
  const id = Number(out.split(' ')[0])
  const token = out.match(/token: (mti_[0-9a-f]+)/)[1]
  assert.equal((await s.http('/integration/v1/whoami', { token })).json.display_name, 'Backups')
  assert.match(await run('list', 'alice'), /slug=backups .*scopes=messages,questions .*live/)
  assert.match(await run('rename', String(id), 'Nightly  Backups'), /name="Nightly Backups"/)
  assert.match(await run('scopes', String(id), 'messages,notices,questions'), /scopes=messages,notices,questions/)
  const rotated = await run('rotate', String(id))
  assert.match(rotated, /token: mti_/)
  await assert.rejects(run('remove', String(id)), /refused: integration_live/)
  assert.match(await run('revoke', String(id)), /revoked/)
  assert.match(await run('remove', String(id)), /removed/)
  const log = adminLog(s.db, id)
  assert.deepEqual(log.map((x) => x.action), ['create', 'rename', 'scopes', 'rotate', 'revoke', 'remove'])
  for (const x of log) {
    assert.equal(x.actor, 'admin_cli')
    assert.equal(x.actor_device_id, null)
    assert.equal(x.ip, null)
  }
  assert.deepEqual(events.map((e) => e.event), ['integration_created', 'integration_scopes_widened', 'integration_rotated', 'integration_revoked'])
  for (const e of events) {
    assert.equal(e.decidedBy, 'admin_cli')
    assert.equal(e.deviceId, null)
  }
  const notice = s.db.prepare("SELECT body FROM items WHERE idem_key LIKE 'integration-questions:%'").get()
  assert.match(notice.body, /Created from the admin CLI/)
  await assert.rejects(run('create', 'alice', 'journal', 'X'), /refused: slug_reserved/)
})

test('the admin CLI refuses an unknown option on create and adopt instead of granting the default scopes', async (t) => {
  const { s } = await world(t)
  const run = (...argv) => runAdmin(s.db, ['integration', ...argv], { securityLog: { record() {} }, isConnected: () => false })
  await assert.rejects(run('create', 'alice', 'ci', 'CI', '--scope', 'messages'), /unknown option: --scope/)
  await assert.rejects(run('create', 'alice', 'ci', 'CI', '--quiet', 'extra'), /unknown option: extra/)
  await assert.rejects(run('create', 'alice', 'ci', 'CI', '--scopes', 'messages', '--scopes'), /--scopes needs a value/)
  await assert.rejects(run('create', 'alice', 'ci', 'CI', '--scopes', 'messages', '--scopes', 'notices'), /--scopes given twice/)
  const dev = createAgent(s.db, s.db.prepare("SELECT id FROM users WHERE name='alice'").get().id, 'cron')
  await assert.rejects(run('adopt', String(dev.deviceId), '--slug', 'cron', '--scope', 'notices'), /unknown option: --scope/)
  await assert.rejects(run('adopt', String(dev.deviceId), '--slug', 'cron', '--scopes'), /--scopes needs a value/)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM integrations').get().n, 0)
  assert.equal(s.db.prepare('SELECT kind FROM devices WHERE id=?').get(dev.deviceId).kind, 'agent')
  assert.match(await run('create', 'alice', 'ci', 'CI', '--quiet', '--scopes', 'notices'), /scopes=notices push=quiet/)
})

test('a failed security event fails create, scope widening, rotate and revoke with 500 and changes nothing', async (t) => {
  const { s, client, create, lines } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI' })).json
  await tick()
  s.db.exec("CREATE TRIGGER fail_security BEFORE INSERT ON security_events BEGIN SELECT RAISE(ABORT, 'forced'); END")
  const before = {
    integ: s.db.prepare('SELECT * FROM integrations WHERE device_id=?').get(v.id),
    dev: s.db.prepare('SELECT * FROM devices WHERE id=?').get(v.id),
    admin: adminLog(s.db, v.id).length,
    integrations: s.db.prepare('SELECT COUNT(*) n FROM integrations').get().n,
    events: s.db.prepare('SELECT COUNT(*) n FROM events').get().n,
    lines: lines.length,
  }
  const calls = [
    ['POST', '/integrations', { slug: 'gh', display_name: 'GitHub' }],
    ['PATCH', `/integrations/${v.id}`, { scopes: ['messages', 'notices', 'update_own', 'questions'] }],
    ['POST', `/integrations/${v.id}/rotate`],
    ['DELETE', `/integrations/${v.id}`],
  ]
  for (const [m, p, body] of calls) assert.equal((await client(m, p, body ?? null)).status, 500, `${m} ${p}`)
  assert.deepEqual(s.db.prepare('SELECT * FROM integrations WHERE device_id=?').get(v.id), before.integ)
  assert.deepEqual(s.db.prepare('SELECT * FROM devices WHERE id=?').get(v.id), before.dev)
  assert.equal(adminLog(s.db, v.id).length, before.admin)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM integrations').get().n, before.integrations)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM events').get().n, before.events)
  assert.equal((await s.http('/integration/v1/whoami', { token })).status, 200)
  // A change with no security event (a rename) still goes through.
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { display_name: 'Renamed' })).status, 200)
  await tick()
  assert.equal(lines.length, before.lines)
  s.db.exec('DROP TRIGGER fail_security')
  assert.equal((await client('DELETE', `/integrations/${v.id}`)).status, 200)
  await tick()
  assert.deepEqual(lines.slice(before.lines).map((l) => l.event), ['integration_revoked'])
})

test('audit pages: next_before only when another row exists, for both audits', async (t) => {
  const { client, as, create } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI' })).json
  for (let i = 0; i < 4; i++) assert.equal((await as(token)('POST', '/integration/v1/messages', { text: `m${i}` })).status, 201)
  for (const name of ['A', 'B', 'C']) assert.equal((await client('PATCH', `/integrations/${v.id}`, { display_name: name })).status, 200)
  // 4 request-audit rows and 4 management-audit rows (create + 3 renames).
  for (const [p, key] of [['writes', 'writes'], ['admin-log', 'entries']]) {
    const get = async (q) => (await client('GET', `/integrations/${v.id}/${p}?${q}`)).json
    const full = await get('limit=4')
    assert.equal(full[key].length, 4, p)
    assert.equal(full.next_before, null, `${p}: exactly one full page is the last`)
    const over = await get('limit=5')
    assert.equal(over[key].length, 4, p)
    assert.equal(over.next_before, null, p)
    const first = await get('limit=2')
    assert.equal(first[key].length, 2, p)
    assert.equal(first.next_before, first[key][1].id, p)
    const last = await get(`limit=2&before=${first.next_before}`)
    assert.equal(last[key].length, 2, p)
    assert.equal(last.next_before, null, `${p}: a full terminal page has no cursor`)
    const empty = await get(`limit=2&before=${last[key][1].id}`)
    assert.deepEqual(empty[key], [], p)
    assert.equal(empty.next_before, null, p)
  }
})

test('the admin CLI refuses an option given without its value, and switches integrations on and off', async (t) => {
  const { s } = await world(t)
  const securityLog = { record() {} }
  const run = (...argv) => runAdmin(s.db, argv, { securityLog })
  const count = () => s.db.prepare('SELECT COUNT(*) n FROM integrations').get().n
  await assert.rejects(run('integration', 'create', 'alice', 'ci', 'CI', '--scopes'), /--scopes needs a value/)
  await assert.rejects(run('integration', 'create', 'alice', 'ci', 'CI', '--scopes', '--quiet'), /--scopes needs a value/)
  await assert.rejects(run('integration', 'create', 'alice', 'ci', '--scopes', 'messages'), /Usage|usage/)
  assert.equal(count(), 0, 'nothing created')
  // Left out on purpose: the defaults.
  assert.match(await run('integration', 'create', 'alice', 'ci', 'CI'), /scopes=messages,notices,update_own/)
  const agent = createAgent(s.db, s.db.prepare("SELECT id FROM users WHERE name='alice'").get().id, 'box-a')
  for (const argv of [['--slug', 'bot', '--scopes'], ['--slug', 'bot', '--name'], ['--slug']]) {
    await assert.rejects(run('integration', 'adopt', String(agent.deviceId), ...argv), /needs a value/, argv.join(' '))
  }
  assert.equal(s.db.prepare('SELECT kind FROM devices WHERE id=?').get(agent.deviceId).kind, 'agent')

  assert.equal(await run('integrations', 'status'), 'integrations are enabled')
  assert.equal(await run('integrations', 'disable'), 'integrations are disabled')
  assert.equal(s.db.prepare("SELECT value FROM journal_settings WHERE key='integrations_enabled'").get().value, '0')
  await assert.rejects(run('integration', 'create', 'alice', 'gh', 'GitHub'), /refused: integrations_disabled/)
  assert.equal(await run('integrations', 'status'), 'integrations are disabled')
  assert.equal(await run('integrations', 'enable'), 'integrations are enabled')
  assert.equal(s.db.prepare("SELECT value FROM journal_settings WHERE key='integrations_enabled'").get().value, '1')
  await assert.rejects(run('integrations', 'on'), /Usage|usage/)
  await assert.rejects(run('integrations'), /Usage|usage/)
})

test('list and single GET carry writes_today and last_write_at (null before any write)', async (t) => {
  await oneUtcDay()
  const { client, as, create } = await world(t)
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI' })).json
  assert.equal(v.writes_today, 0)
  assert.equal(v.last_write_at, null)
  const before = Date.now()
  for (let i = 0; i < 2; i++) assert.equal((await as(token)('POST', '/integration/v1/messages', { text: `m${i}` })).status, 201)
  await as(token)('POST', '/integration/v1/items', { kind: 'question', title: 'q', actions: ['a'] }) // rejected: not counted
  const [row] = (await client('GET', '/integrations')).json.integrations
  const one = (await client('GET', `/integrations/${v.id}`)).json.integration
  for (const x of [row, one]) {
    assert.equal(x.writes_today, 2)
    assert.equal(x.writes_today, x.today.writes)
    assert.equal(typeof x.last_write_at, 'number')
    assert.ok(x.last_write_at >= before)
  }
})

test('admin-log: a plain-English summary per action, the acting device name, detail kept', async (t) => {
  const { s, alice, phone, client, as, withKey, create } = await world(t)
  const { integration: v } = (await create({ slug: 'ci', display_name: 'CI' })).json
  const tablet = withKey(createClientDevice(s.db, alice.id, 'tablet'))
  const other = as(tablet.token)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { display_name: 'GitHub' })).status, 200)
  assert.equal((await other('PATCH', `/integrations/${v.id}`, { scopes: ['messages', 'notices', 'update_own', 'questions'] })).status, 200)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { scopes: ['messages', 'questions'] })).status, 200)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { push_level: 'quiet' })).status, 200)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { caps: { questions: 3 } })).status, 200)
  assert.equal((await client('POST', `/integrations/${v.id}/rotate`)).status, 200)
  assert.equal((await client('DELETE', `/integrations/${v.id}`)).status, 200)
  // The tablet is gone: its row names no device any more.
  revokeDevice(s.db, tablet.deviceId)
  const log = await client('GET', `/integrations/${v.id}/admin-log`)
  assert.equal(log.status, 200)
  assert.deepEqual(log.json.entries.map((r) => r.summary).slice(0, 2), ['Revoked', 'Token rotated'])
  assert.equal(log.json.entries.at(-3).actor_device_name, null)
  // Removed (the HTTP log is gone with the integration; the rows stay).
  await runAdmin(s.db, ['integration', 'remove', String(v.id)], { securityLog: { record: () => {} } })
  const rows = [...adminLogOf(s.db, v.id).entries].reverse()
  assert.deepEqual(rows.map((r) => r.summary), [
    'Created with messages, notices, update_own',
    'Renamed from CI to GitHub',
    'Scopes: added questions',
    'Scopes: removed notices, update_own',
    'Push level: quiet',
    'Caps changed',
    'Token rotated',
    'Revoked',
    'Removed',
  ])
  assert.deepEqual(rows.map((r) => r.actor_device_name), ['phone', 'phone', null, 'phone', 'phone', 'phone', 'phone', 'phone', null])
  assert.equal(rows[2].actor, 'client')
  assert.equal(rows[2].actor_device_id, tablet.deviceId)
  assert.equal(rows[8].actor, 'admin_cli')
  assert.equal(rows[0].actor_device_id, phone.deviceId)
  assert.deepEqual(rows[1].detail, { from: 'CI', to: 'GitHub' })
  assert.ok(!JSON.stringify(rows).match(/mti_|[0-9a-f]{64}/))
})

test('admin-log: adopt reads "Adopted from a device", by the admin CLI with no device name', async (t) => {
  const { s, alice } = await world(t)
  const dev = createAgent(s.db, alice.id, 'cron-script')
  await runAdmin(s.db, ['integration', 'adopt', String(dev.deviceId), '--slug', 'cron'], { securityLog: { record: () => {} }, isConnected: () => false })
  const [row] = adminLogOf(s.db, dev.deviceId).entries
  assert.equal(row.summary, 'Adopted from a device')
  assert.equal(row.actor, 'admin_cli')
  assert.equal(row.actor_device_name, null)
  assert.equal(row.detail.slug, 'cron')
})

test('adminLogSummary: scope changes both ways, an empty create, an unknown action', () => {
  assert.equal(adminLogSummary('scopes', { from: ['messages'], to: ['notices'] }), 'Scopes: added notices; removed messages')
  assert.equal(adminLogSummary('create', { scopes: [] }), 'Created with no scopes')
  assert.equal(adminLogSummary('push_level', { from: 'quiet', to: 'normal' }), 'Push level: normal')
  assert.equal(adminLogSummary('later', null), 'later')
})

test("a feed's preview line names the integration: a message and a filed question, never a box", async (t) => {
  const { s, alice, client, as, create } = await world(t)
  createAgent(s.db, alice.id, 'box-a')
  const { integration: v, token } = (await create({ slug: 'ci', display_name: 'CI', scopes: ['messages', 'questions'] })).json
  const snippet = async () => (await client('GET', '/snapshot')).json.conversations.find((c) => c.id === v.feed_convo_id).snippet
  assert.equal((await as(token)('POST', '/integration/v1/messages', { text: 'build green' })).status, 201)
  assert.equal(await snippet(), 'CI: build green')
  assert.equal((await as(token)('POST', '/integration/v1/items', { kind: 'question', title: 'Deploy now?', actions: ['Yes', 'No'] })).status, 201)
  assert.equal(await snippet(), 'CI: Deploy now?')
  // Renamed: the next line uses the new name.
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { display_name: 'GitHub' })).status, 200)
  assert.equal(await snippet(), 'CI: Deploy now?')
  assert.equal((await as(token)('POST', '/integration/v1/items', { kind: 'question', title: 'Merge?', actions: ['Yes'] })).status, 201)
  const line = await snippet()
  assert.equal(line, 'GitHub: Merge?')
  assert.ok(!/box-a|asked:/.test(line))
})

test('feedSnippet: only an integration sender in an integration feed, only messages and filings', () => {
  const feed = { system: 'integration:7' }
  assert.equal(feedSnippet(feed, 'integration:CI', 'text', { body: 'hi' }), 'CI: hi')
  assert.equal(feedSnippet(feed, 'integration:CI', 'item', { action: 'created', kind: 'notice', title: 'Disk full' }), 'CI: Disk full')
  assert.equal(feedSnippet(feed, 'integration:CI', 'item', { action: 'reopened', kind: 'notice', title: 'Disk full' }), 'CI: Disk full')
  assert.equal(feedSnippet(feed, 'integration:CI', 'item', { action: 'commented', title: 'Disk full' }), null)
  assert.equal(feedSnippet(feed, 'journal', 'item', { action: 'created', title: 'x' }), null)
  assert.equal(feedSnippet({ system: null }, 'integration:CI', 'text', { body: 'hi' }), null)
  assert.equal(feedSnippet(feed, 'integration:CI', 'text', { body: 'x'.repeat(300) }).length, 120)
})

// A slow body is a window: the device can be signed out while it arrives.
function slowSend(s, method, p, token, body, midBody) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body)
    const req = http.request(s.base + p, {
      method, agent: false,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cf-connecting-ip': freshIp() },
    }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, json: data ? JSON.parse(data) : null }))
    })
    req.on('error', reject)
    const half = Math.floor(text.length / 2)
    req.write(text.slice(0, half))
    setTimeout(() => { midBody(); req.end(text.slice(half)) }, 50)
  })
}

test('create and change: a device signed out while the body arrives writes nothing', async (t) => {
  const { s, alice, create } = await world(t)
  const { integration: v } = (await create({ slug: 'ci', display_name: 'CI' })).json
  const other = createClientDevice(s.db, alice.id, 'laptop')
  const made = await slowSend(s, 'POST', '/integrations', other.token, { slug: 'gh', display_name: 'GitHub' }, () => revokeDevice(s.db, other.deviceId))
  assert.equal(made.status, 401)
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM integrations WHERE slug='gh'").get().n, 0)
  const third = createClientDevice(s.db, alice.id, 'tablet')
  const changed = await slowSend(s, 'PATCH', `/integrations/${v.id}`, third.token, { display_name: 'Renamed' }, () => revokeDevice(s.db, third.deviceId))
  assert.equal(changed.status, 401)
  assert.equal(s.db.prepare('SELECT display_name FROM integrations WHERE device_id=?').get(v.id).display_name, 'CI')
})

test('the view reads its activity from one snapshot: a write committed by another connection midway shows in all of it or none', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integ-view-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const a = openDb(path.join(dir, 'j.db'))
  const b = openDb(path.join(dir, 'j.db'))
  t.after(() => { a.close(); b.close() })
  const alice = await createUser(a, 'alice', 'pw')
  const { deviceId } = insertIntegration(a, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ['messages'] })
  const row = a.prepare('SELECT * FROM integrations WHERE device_id=?').get(deviceId)
  const now = Date.now()
  // The server (connection b) commits the first accepted write right
  // after the view's first read.
  let fired = false
  const racing = new Proxy(a, {
    get(target, k) {
      if (k !== 'prepare') { const v = target[k]; return typeof v === 'function' ? v.bind(target) : v }
      return (sql) => {
        const st = target.prepare(sql)
        if (!sql.includes('MAX(ts)')) return st
        return {
          get: (...args) => {
            const r = st.get(...args)
            if (!fired) {
              fired = true
              b.prepare("INSERT INTO integration_writes(integration_device_id, ts, route, http_status, result) VALUES(?, ?, 'POST /integration/v1/messages', 201, 'ok')").run(deviceId, now)
            }
            return r
          },
        }
      }
    },
  })
  const v = integrationView(racing, row, now)
  assert.ok(fired)
  assert.deepEqual([v.last_write_at, v.writes_today, v.days.length], [null, 0, 0])
  assert.equal(integrationView(a, row, now).writes_today, 1)
})

test('create and adopt read the enable switch inside their transaction: a disable committed just before it is honoured', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integ-switch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const a = openDb(path.join(dir, 'j.db'))
  const b = openDb(path.join(dir, 'j.db'))
  t.after(() => { a.close(); b.close() })
  const alice = await createUser(a, 'alice', 'pw')
  const script = createAgent(a, alice.id, 'cron')
  // The admin CLI (connection b) disables integrations right as the
  // change's transaction begins.
  const racing = new Proxy(a, {
    get(target, k) {
      if (k === 'transaction') return (fn) => { const tx = target.transaction(fn); return (...x) => { setIntegrationsEnabled(b, false); return tx(...x) } }
      const v = target[k]
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  for (const run of [
    () => createIntegration({ db: racing }, alice.id, { slug: 'ci', display_name: 'CI' }, ADMIN_CLI),
    () => adoptDevice({ db: racing }, script.deviceId, { slug: 'cron' }),
  ]) {
    setIntegrationsEnabled(a, true)
    assert.throws(run, (e) => e.code === 'integrations_disabled')
  }
  assert.equal(a.prepare('SELECT COUNT(*) n FROM integrations').get().n, 0)
  assert.equal(a.prepare('SELECT kind FROM devices WHERE id=?').get(script.deviceId).kind, 'agent')
})

test('PATCH caps: the same caps in another key order change nothing; a changed cap still does', async (t) => {
  const { s, client, create } = await world(t)
  const { integration: v } = (await create({ slug: 'ci', display_name: 'CI', caps: { questions: 3, notices: 5 } })).json
  // A row stored before caps were kept in one order.
  s.db.prepare('UPDATE integrations SET caps=? WHERE device_id=?').run('{"notices":5,"questions":3}', v.id)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { caps: { questions: 3, notices: 5 } })).status, 200)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { caps: { notices: 5, questions: 3 } })).status, 200)
  assert.deepEqual(adminLog(s.db, v.id).map((x) => x.action), ['create'])
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { caps: { notices: 5, questions: 4 } })).status, 200)
  assert.deepEqual(adminLog(s.db, v.id).map((x) => x.action), ['create', 'caps'])
  assert.equal(s.db.prepare('SELECT caps FROM integrations WHERE device_id=?').get(v.id).caps, '{"questions":4,"notices":5}')
})
