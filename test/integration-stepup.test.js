import test from 'node:test'
import http from 'node:http'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createClientDevice } from '../src/auth.js'
import { setIntegrationsEnabled, setIntegrationLimit, postMessage } from '../src/integration-api.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { issueResetToken } from '../src/password-reset.js'
import { lockAccount } from '../src/panic-lock.js'
import { clearPanic } from '../src/panic.js'
import { integrationWhoOf } from '../src/integration-http.js'
import { authToken } from '../src/auth.js'
import { securityLogFor } from '../src/security-log.js'
import { runAdmin } from '../bin/matron-admin.js'
import {
  createSubject, scopesSubject, rotateSubject, confirmSubject, confirmIntegration, revokeIntegration, adminLogOf, ADMIN_CLI,
} from '../src/integration-manage.js'
import { signAccount, forgetApprovalFailures } from './approval-helpers.js'
import { attachKey, signingClient, TEST_PUBLIC_URL } from './integration-stepup-helpers.js'
import { base32Decode, hotp, totpStep } from '../src/two-factor.js'

// Integration tokens: a signed step-up to create one, widen its scopes,
// rotate it or re-confirm it; a password reset or signing out every other
// device revokes them all; a panic lock suspends them until the owner
// re-confirms each one.

let ipSeq = 0
const freshIp = () => `203.0.113.${++ipSeq % 250 + 1}`
const tick = () => new Promise((r) => setTimeout(r, 20))
const adminRows = (db, id) => db.prepare('SELECT * FROM integration_admin_log WHERE integration_device_id=? ORDER BY id').all(id)

async function world(t, { key = true, tokenKey } = {}) {
  const lines = []
  const s = await startTestServer({ publicUrl: TEST_PUBLIC_URL, ...(tokenKey ? { tokenKey } : {}), securityLog: { out: (l) => lines.push(JSON.parse(l)), file: null } })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'old-password')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const plain = (token) => (method, p, body = null) => s.http(p, { method, token, body, headers: { 'cf-connecting-ip': freshIp() } })
  const phoneKey = key ? attachKey(s.db, alice.id, phone.deviceId) : null
  const signed = signingClient(s, phone.token, phoneKey, plain(phone.token))
  return { s, alice, phone, phoneKey, plain, client: plain(phone.token), signed, lines }
}

// An integration made straight in the database, with a working token.
function mkIntegration(db, userId, slug, scopes = ['messages']) {
  const token = newIntegrationToken()
  const { deviceId } = insertIntegration(db, { userId, slug, displayName: slug.toUpperCase(), scopes, tokenHash: hashIntegrationToken(token) })
  return { id: deviceId, token }
}
const whoami = (s, token) => s.http('/integration/v1/whoami', { token, headers: { 'cf-connecting-ip': freshIp() } })
const post = (s, token, text = 'hi') => s.http('/integration/v1/messages', { method: 'POST', token, body: { text }, headers: { 'cf-connecting-ip': freshIp() } })

// --- 1. step-up -----------------------------------------------------------------

test('the subjects an app signs, pinned', () => {
  assert.deepEqual(createSubject('ci', ['messages', 'questions']), { op: 'integration_create', slug: 'ci', scopes: 'messages,questions' })
  assert.deepEqual(scopesSubject(7, ['notices']), { op: 'integration_scopes', integration: '7', scopes: 'notices' })
  assert.deepEqual(rotateSubject(7), { op: 'integration_rotate', integration: '7' })
  assert.deepEqual(confirmSubject(7), { op: 'integration_confirm', integration: '7' })
})

test('create needs a signed step-up: none, the wrong subject or a replay make nothing', async (t) => {
  const { s, phone, phoneKey, client, signed, lines } = await world(t)
  const count = () => s.db.prepare('SELECT COUNT(*) n FROM integrations').get().n
  const bare = await client('POST', '/integrations', { slug: 'ci', display_name: 'CI' })
  assert.equal(bare.status, 403)
  assert.equal(bare.json.error, 'approval_required')
  assert.equal(bare.json.token, undefined)
  assert.equal(count(), 0)
  // Signed for other scopes than the body asks for.
  const wrong = await signAccount(s, { token: phone.token, key: phoneKey, subject: { op: 'integration_create', slug: 'ci', scopes: 'messages' } })
  const mism = await client('POST', '/integrations', { slug: 'ci', display_name: 'CI', scopes: ['messages', 'questions'], approval: wrong })
  assert.equal(mism.status, 400)
  assert.equal(mism.json.error, 'approval_invalid')
  assert.equal(mism.json.reason, 'mismatch')
  assert.equal(count(), 0)
  forgetApprovalFailures(s)
  // Signed right: made, with the default scopes in the subject.
  const approval = await signAccount(s, { token: phone.token, key: phoneKey, subject: { op: 'integration_create', slug: 'ci', scopes: 'messages,notices,update_own' } })
  const ok = await client('POST', '/integrations', { slug: 'ci', display_name: 'CI', approval })
  assert.equal(ok.status, 201, JSON.stringify(ok.json))
  assert.match(ok.json.token, /^mti_/)
  // The same statement again: its nonce is spent.
  const again = await client('POST', '/integrations', { slug: 'ci2', display_name: 'CI', approval })
  assert.equal(again.status, 400)
  assert.equal(again.json.reason, 'mismatch')
  assert.equal(count(), 1)
  // A refused create leaves its nonce unspent: a correct statement over a
  // taken slug is refused for the slug, and nothing else is written.
  forgetApprovalFailures(s)
  const taken = await signed('POST', '/integrations', { slug: 'ci', display_name: 'Again' })
  assert.equal(taken.status, 409)
  await tick()
  assert.ok(!JSON.stringify(lines).includes(ok.json.token.slice(4)), 'no token in the security log')
})

test('an account with no approval key cannot create an integration from an app', async (t) => {
  const { s, client } = await world(t, { key: false })
  const r = await client('POST', '/integrations', { slug: 'ci', display_name: 'CI' })
  assert.equal(r.status, 403)
  assert.equal(r.json.error, 'approval_required')
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM integrations').get().n, 0)
})

test('a key attached to another device does not sign for this one', async (t) => {
  const { s, alice, phone, client } = await world(t)
  const tablet = createClientDevice(s.db, alice.id, 'tablet')
  const tabletKey = attachKey(s.db, alice.id, tablet.deviceId, { name: 'tablet' })
  // The nonce is the phone's, the key the tablet's.
  const approval = await signAccount(s, { token: phone.token, key: tabletKey, subject: { op: 'integration_create', slug: 'ci', scopes: 'messages,notices,update_own' } })
  const r = await client('POST', '/integrations', { slug: 'ci', display_name: 'CI', approval })
  assert.equal(r.status, 400)
  assert.equal(r.json.error, 'approval_invalid')
  assert.equal(r.json.reason, 'wrong_device')
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM integrations').get().n, 0)
})

test('widening scopes needs a signature; narrowing, renaming, push level and caps do not', async (t) => {
  const { s, client, signed } = await world(t)
  const { integration: v } = (await signed('POST', '/integrations', { slug: 'ci', display_name: 'CI', scopes: ['messages', 'notices'] })).json
  const scopes = () => JSON.parse(s.db.prepare('SELECT scopes FROM integrations WHERE device_id=?').get(v.id).scopes)
  const widen = await client('PATCH', `/integrations/${v.id}`, { scopes: ['messages', 'notices', 'questions'] })
  assert.equal(widen.status, 403)
  assert.equal(widen.json.error, 'approval_required')
  assert.deepEqual(scopes(), ['messages', 'notices'])
  // A rename in the same body is refused with it: the change is one.
  const both = await client('PATCH', `/integrations/${v.id}`, { display_name: 'Renamed', scopes: ['messages', 'notices', 'questions'] })
  assert.equal(both.status, 403)
  assert.equal(s.db.prepare('SELECT display_name FROM integrations WHERE device_id=?').get(v.id).display_name, 'CI')
  // Swapping one scope for another adds one: signed too.
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { scopes: ['messages', 'update_own'] })).status, 403)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { scopes: ['messages'] })).status, 200)
  assert.equal((await client('PATCH', `/integrations/${v.id}`, { display_name: 'Renamed', push_level: 'quiet', caps: { notices: 3 } })).status, 200)
  const ok = await signed('PATCH', `/integrations/${v.id}`, { scopes: ['questions', 'messages'] })
  assert.equal(ok.status, 200, JSON.stringify(ok.json))
  assert.deepEqual(scopes(), ['messages', 'questions'])
})

test('rotate needs a signature: unsigned, the old token keeps working and no new one is shown', async (t) => {
  const { s, client, signed } = await world(t)
  const made = (await signed('POST', '/integrations', { slug: 'ci', display_name: 'CI' })).json
  const bare = await client('POST', `/integrations/${made.integration.id}/rotate`)
  assert.equal(bare.status, 403)
  assert.equal(bare.json.error, 'approval_required')
  assert.equal(bare.json.token, undefined)
  assert.equal((await whoami(s, made.token)).status, 200)
  const ok = await signed('POST', `/integrations/${made.integration.id}/rotate`)
  assert.equal(ok.status, 200)
  assert.equal((await whoami(s, made.token)).status, 401)
  assert.equal((await whoami(s, ok.json.token)).status, 200)
})

test('the admin CLI needs no signature', async (t) => {
  const { s } = await world(t, { key: false })
  const out = await runAdmin(s.db, ['integration', 'create', 'alice', 'ci', 'CI', '--scopes', 'messages'], { securityLog: { record: () => {} } })
  assert.match(out, /token: mti_/)
})

// --- 2. reset and sign-out-everywhere revoke ------------------------------------------

test('a password reset by email link revokes every integration of the account', async (t) => {
  const { s, alice, lines } = await world(t, { key: false })
  const a = mkIntegration(s.db, alice.id, 'ci')
  const b = mkIntegration(s.db, alice.id, 'gh')
  const bob = await createUser(s.db, 'bob', 'pw')
  const theirs = mkIntegration(s.db, bob.id, 'ci')
  assert.equal((await whoami(s, a.token)).status, 200)
  const token = issueResetToken(s.db, alice.id)
  const r = await s.http('/password/reset', { method: 'POST', body: { token, new_password: 'a-new-password' } })
  assert.equal(r.status, 200)
  assert.equal(r.json.integrations_revoked, 2)
  for (const x of [a, b]) {
    const call = await whoami(s, x.token)
    assert.equal(call.status, 401)
    assert.equal(call.json.error, 'integration_revoked')
    const last = adminRows(s.db, x.id).at(-1)
    assert.equal(last.action, 'revoke')
    assert.equal(last.actor, 'journal')
    assert.deepEqual(JSON.parse(last.detail), { reason: 'password_reset' })
  }
  assert.equal(adminLogOf(s.db, a.id).entries[0].summary, 'Revoked by a password reset')
  assert.equal((await whoami(s, theirs.token)).status, 200, 'another account is untouched')
  await tick()
  const ev = lines.filter((l) => l.event === 'integration_revoked')
  assert.equal(ev.length, 2)
  assert.ok(ev.every((l) => l.decided_by === 'journal' && l.device_id === null))
  for (const x of [a, b]) assert.ok(!JSON.stringify(lines).includes(x.token.slice(4)))
})

test('a password change that signs out every other device revokes the integrations; one that does not, keeps them', async (t) => {
  const { s, alice, phone, client } = await world(t, { key: false })
  const a = mkIntegration(s.db, alice.id, 'ci')
  const keep = await client('POST', '/password', { old_password: 'old-password', new_password: 'second-password' })
  assert.equal(keep.status, 200, JSON.stringify(keep.json))
  assert.equal(keep.json.integrations_revoked, undefined)
  assert.equal((await whoami(s, a.token)).status, 200)
  const all = await client('POST', '/password', { old_password: 'second-password', new_password: 'third-password', sign_out_others: true })
  assert.equal(all.status, 200, JSON.stringify(all.json))
  assert.equal(all.json.integrations_revoked, 1)
  assert.equal((await whoami(s, a.token)).json.error, 'integration_revoked')
  const last = adminRows(s.db, a.id).at(-1)
  assert.equal(last.actor, 'client')
  assert.equal(last.actor_device_id, phone.deviceId)
  assert.deepEqual(JSON.parse(last.detail), { reason: 'sign_out_everywhere' })
  assert.equal(adminLogOf(s.db, a.id).entries[0].summary, 'Revoked when every other device was signed out')
})

test('turning two-factor on with sign_out_others revokes the integrations', async (t) => {
  const { s, alice, client } = await world(t, { key: false, tokenKey: 'ab'.repeat(32) })
  const a = mkIntegration(s.db, alice.id, 'ci')
  const st = await client('POST', '/2fa/setup', { password: 'old-password' })
  assert.equal(st.status, 200, JSON.stringify(st.json))
  const en = await client('POST', '/2fa/enable', { code: hotp(base32Decode(st.json.secret), totpStep()), sign_out_others: true })
  assert.equal(en.status, 200, JSON.stringify(en.json))
  assert.equal(en.json.integrations_revoked, 1)
  assert.equal((await whoami(s, a.token)).json.error, 'integration_revoked')
})

// --- 3. the panic lock suspends --------------------------------------------------------

test('a panic lock suspends every live integration; the clear does not lift it; a signed confirm does', async (t) => {
  const { s, alice, lines } = await world(t, { key: false })
  const a = mkIntegration(s.db, alice.id, 'ci')
  const gone = mkIntegration(s.db, alice.id, 'old')
  await runAdmin(s.db, ['integration', 'revoke', String(gone.id)], { securityLog: { record: () => {} } })
  const before = adminRows(s.db, gone.id).length
  lockAccount({ db: s.db, hub: s.hub, securityLog: securityLogFor(s.db) }, alice.id, { source: 'watcher' })
  assert.equal((await whoami(s, a.token)).status, 423)
  const row = s.db.prepare('SELECT suspended_at, suspended_reason FROM integrations WHERE device_id=?').get(a.id)
  assert.ok(row.suspended_at)
  assert.equal(row.suspended_reason, 'panic_lock')
  assert.equal(adminRows(s.db, gone.id).length, before, 'a revoked integration is not suspended')
  const sus = adminRows(s.db, a.id).at(-1)
  assert.equal(sus.action, 'suspend')
  assert.equal(sus.actor, 'journal')
  // Locking again changes nothing.
  lockAccount({ db: s.db, hub: s.hub, securityLog: { record() {} } }, alice.id, {})
  assert.equal(adminRows(s.db, a.id).filter((r) => r.action === 'suspend').length, 1)
  // Confirm is refused while the lock holds.
  assert.throws(() => confirmIntegration({ db: s.db }, alice.id, a.id, ADMIN_CLI), (e) => e.status === 423 && e.code === 'account_locked')

  // Cleared: the lock is gone, the suspension is not.
  assert.ok(clearPanic(s.db, alice.id))
  const after = await whoami(s, a.token)
  assert.equal(after.status, 403)
  assert.equal(after.json.error, 'integration_suspended')
  const wrote = await post(s, a.token)
  assert.equal(wrote.status, 403)
  assert.equal(wrote.json.error, 'integration_suspended')

  // Signed in again (the lock signed the phone out), with a key.
  const phone2 = createClientDevice(s.db, alice.id, 'phone')
  const key2 = attachKey(s.db, alice.id, phone2.deviceId, { name: 'phone2' })
  const view = await s.http(`/integrations/${a.id}`, { token: phone2.token })
  assert.equal(view.json.integration.suspended, true)
  assert.equal(view.json.integration.suspended_reason, 'panic_lock')
  const bare = await s.http(`/integrations/${a.id}/confirm`, { method: 'POST', token: phone2.token, body: {} })
  assert.equal(bare.status, 403)
  assert.equal(bare.json.error, 'approval_required')
  const approval = await signAccount(s, { token: phone2.token, key: key2, subject: { op: 'integration_confirm', integration: String(a.id) } })
  const ok = await s.http(`/integrations/${a.id}/confirm`, { method: 'POST', token: phone2.token, body: { approval } })
  assert.equal(ok.status, 200, JSON.stringify(ok.json))
  assert.equal(ok.json.integration.suspended, false)
  assert.equal((await whoami(s, a.token)).status, 200)
  assert.equal((await post(s, a.token)).status, 201)
  assert.deepEqual(adminLogOf(s.db, a.id).entries.slice(0, 2).map((e) => e.summary), ['Re-confirmed', 'Suspended by the panic lock'])
  // Not suspended any more: confirming again is a 409.
  const twice = await signed2(s, phone2, key2, a.id)
  assert.equal(twice.status, 409)
  assert.equal(twice.json.error, 'integration_not_suspended')
  await tick()
  const ev = (name) => lines.filter((l) => l.event === name)
  assert.equal(ev('integration_suspended').length, 1)
  assert.equal(ev('integration_suspended')[0].decided_by, 'journal')
  assert.equal(ev('integration_suspended')[0].target, `integration:${a.id}:ci`)
  assert.equal(ev('integration_confirmed').length, 1)
  assert.equal(ev('integration_confirmed')[0].device_id, phone2.deviceId)
  assert.ok(!JSON.stringify(lines).includes(a.token.slice(4)))
})

async function signed2(s, device, key, id) {
  const approval = await signAccount(s, { token: device.token, key, subject: { op: 'integration_confirm', integration: String(id) } })
  return s.http(`/integrations/${id}/confirm`, { method: 'POST', token: device.token, body: { approval } })
}

test('a write already past the gate is refused once its integration is suspended', async (t) => {
  const { s, alice } = await world(t, { key: false })
  const a = mkIntegration(s.db, alice.id, 'ci')
  // The caller as the gate saw it, before the suspension.
  const iw = integrationWhoOf(authToken(s.db, a.token))
  assert.equal(iw.suspended, false)
  s.db.prepare("UPDATE integrations SET suspended_at=?, suspended_reason='panic_lock' WHERE device_id=?").run(Date.now(), a.id)
  const out = postMessage({ db: s.db, hub: null, clock: Date.now }, iw, { text: 'hi' }, { route: 'POST /integration/v1/messages', ip: null, idemKey: null, bytes: null })
  assert.equal(out.status, 403)
  assert.equal(out.body.error, 'integration_suspended')
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE convo_id=(SELECT feed_convo_id FROM integrations WHERE device_id=?) AND type='text'").get(a.id).n, 0)
})

test('a reset revokes a suspended integration outright', async (t) => {
  const { s, alice } = await world(t, { key: false })
  const a = mkIntegration(s.db, alice.id, 'ci')
  lockAccount({ db: s.db, hub: s.hub, securityLog: { record() {} } }, alice.id, {})
  clearPanic(s.db, alice.id)
  const token = issueResetToken(s.db, alice.id)
  const r = await s.http('/password/reset', { method: 'POST', body: { token, new_password: 'a-new-password' } })
  assert.equal(r.json.integrations_revoked, 1)
  const row = s.db.prepare('SELECT revoked_at, suspended_at FROM integrations WHERE device_id=?').get(a.id)
  assert.ok(row.revoked_at)
  assert.equal(row.suspended_at, null)
  assert.equal((await whoami(s, a.token)).json.error, 'integration_revoked')
})

test('the admin CLI shows a suspension and can lift it', async (t) => {
  const { s, alice } = await world(t, { key: false })
  const a = mkIntegration(s.db, alice.id, 'ci')
  const cli = (...args) => runAdmin(s.db, ['integration', ...args], { securityLog: { record: () => {} } })
  lockAccount({ db: s.db, hub: s.hub, securityLog: { record() {} } }, alice.id, {})
  await assert.rejects(cli('confirm', String(a.id)), /account_locked/)
  clearPanic(s.db, alice.id)
  assert.match(await cli('list', 'alice'), / suspended last_write_at/)
  assert.match(await cli('confirm', String(a.id)), / live last_write_at/)
  assert.equal((await whoami(s, a.token)).status, 200)
  const last = adminRows(s.db, a.id).at(-1)
  assert.equal(last.action, 'confirm')
  assert.equal(last.actor, 'admin_cli')
})

// A POST whose body arrives in two parts, `between` run in the gap.
function slowPost(s, token, p, body, between) {
  const u = new URL(s.base + p)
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

test('a suspension that lands while the body arrives answers 403 and replays nothing', async (t) => {
  const { s, alice } = await world(t, { key: false })
  const a = mkIntegration(s.db, alice.id, 'ci')
  const first = await s.http('/integration/v1/messages', { method: 'POST', token: a.token, body: { text: 'hello', idem_key: 'k1' }, headers: { 'cf-connecting-ip': freshIp() } })
  assert.equal(first.status, 201)
  const writes = () => s.db.prepare('SELECT COUNT(*) AS n FROM integration_writes').get().n
  const before = writes()
  const suspend = () => s.db.prepare("UPDATE integrations SET suspended_at=?, suspended_reason='panic_lock' WHERE device_id=?").run(Date.now(), a.id)
  const replay = await slowPost(s, a.token, '/integration/v1/messages', { text: 'hello', idem_key: 'k1' }, suspend)
  assert.equal(replay.status, 403)
  assert.equal(replay.json.error, 'integration_suspended')
  assert.equal(writes(), before)
})

test('a revocation that lands while the body arrives, or once a write is past the gate, writes nothing', async (t) => {
  const { s, alice } = await world(t, { key: false })
  const a = mkIntegration(s.db, alice.id, 'ci')
  const feed = s.db.prepare('SELECT feed_convo_id FROM integrations WHERE device_id=?').get(a.id).feed_convo_id
  const texts = () => s.db.prepare("SELECT COUNT(*) n FROM events WHERE convo_id=? AND type='text'").get(feed).n
  const iw = integrationWhoOf(authToken(s.db, a.token))
  const slow = await slowPost(s, a.token, '/integration/v1/messages', { text: 'late' }, () => revokeIntegration({ db: s.db }, alice.id, a.id, ADMIN_CLI))
  assert.equal(slow.status, 401)
  assert.equal(slow.json.error, 'integration_revoked')
  const out = postMessage({ db: s.db, hub: null, clock: Date.now }, iw, { text: 'later' }, { route: 'POST /integration/v1/messages', ip: null, idemKey: null, bytes: null })
  assert.equal(out.status, 401)
  assert.equal(out.body.error, 'integration_revoked')
  assert.equal(texts(), 0)
})
