// Browser passkeys as a second, lower kind of approval key: enrolment by an
// enclave key, signing step-up taps, what a passkey may not sign, the
// signature counter and suspension, moving to a new sign-in, revoking, and
// the lockdown and panic rules.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { makeWsClient } from './helpers.js'
import {
  startWithKey, signIn, generateApprovalKey, signAccount, signTap, assertApproval, assertTap, enrolPasskey, enrolKeyByPassword, totpCode,
  forgetApprovalFailures, TEST_PASSWORD, TEST_WEB_ORIGIN, TEST_RP_ID,
} from './approval-helpers.js'
import { createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { hasActiveKey } from '../src/approval-keys.js'
import { announceApprovalKinds, forgetApprovalKinds } from '../src/approval-present.js'
import { parseWebOrigins, exactOrigin, validCredentialId } from '../src/approval-passkeys.js'
import { lockAccount } from '../src/panic-lock.js'

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms))
const keyRow = (s, keyId) => s.db.prepare('SELECT * FROM approval_keys WHERE key_id=?').get(keyId)
const notices = (s, userId) => s.db.prepare("SELECT title FROM items WHERE user_id=? AND kind='notice' ORDER BY rowid").all(userId).map((r) => r.title)
const failures = (s) => s.db.prepare('SELECT reason FROM approval_failures ORDER BY id').all().map((r) => r.reason)
const signedIn = async (s, token) => (await s.http('/approval-keys', { token })).status === 200
const refusedKind = (r, detail) => assert.deepEqual([r.status, r.json], [403, { error: 'key_kind_not_allowed', ...(detail && { detail }) }])

// alice: an enclave key on her phone, a browser signed in with a passkey, a
// box with one conversation.
async function world(t, opts = {}) {
  const base = await startWithKey(t, { webOrigins: TEST_WEB_ORIGIN, ...opts })
  const { s, alice } = base
  const phone = { token: base.token, key: base.key, deviceId: base.deviceId }
  const browser = createClientDevice(s.db, alice.id, 'browser', 'web')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: box.deviceId })
  const ask = async (extra = {}) => (await s.http('/items', { method: 'POST', token: box.token, body: { convo_id: 'c1', kind: 'question', title: 'Go?', body: 'b', actions: ['Yes', 'No'], step_up: true, ...extra } })).json.item
  const tap = (item, approval, token = browser.token, action = 'Yes') => s.http(`/items/${item.id}/comments`, { method: 'POST', token, body: { action, approval } })
  return { ...base, phone, browser, box, ask, tap }
}
async function withPasskey(t, opts = {}) {
  const w = await world(t, opts)
  const passkey = await enrolPasskey(w.s, { browser: w.browser, phone: w.phone, synced: opts.synced ?? false })
  return { ...w, passkey }
}

test('parseWebOrigins keeps exact https origins; a credential id is strict base64url', () => {
  const warned = []
  assert.deepEqual(parseWebOrigins('https://chat.example, https://chat.example https://b.example:8443 http://localhost:5173 http://plain.example https://x.example/path chat.example', (m) => warned.push(m)),
    ['https://chat.example', 'https://b.example:8443', 'http://localhost:5173'])
  assert.equal(warned.length, 3)
  assert.deepEqual(parseWebOrigins(undefined), [])
  assert.deepEqual(parseWebOrigins(['https://chat.example']), ['https://chat.example'])
  for (const bad of ['https://chat.example/', 'https://CHAT.example', 'https://chat.example:443', 'https://user@chat.example', 5, null]) assert.equal(exactOrigin(bad), null, String(bad))
  assert.equal(validCredentialId('AQID'), true)
  for (const bad of ['', 'AQID=', 'a+b/', 5, null, crypto.randomBytes(1024).toString('base64url')]) assert.equal(validCredentialId(bad), false)
})

test('passkeys are offered only when a web origin is configured', async (t) => {
  const off = await startWithKey(t)
  assert.deepEqual((await off.s.http('/approval-keys', { token: off.token })).json.kinds, ['enclave'])
  const browser = createClientDevice(off.s.db, off.alice.id, 'browser', 'web')
  const key = generateApprovalKey()
  const r = await off.s.http('/approval-keys/requests', { method: 'POST', token: browser.token, body: { public_key: key.publicKey, name: 'b', kind: 'passkey', credential_id: 'AQID', rp_id: TEST_RP_ID, origin: TEST_WEB_ORIGIN, synced: false } })
  assert.deepEqual([r.status, r.json], [409, { error: 'passkeys_disabled' }])
  const on = await world(t)
  assert.deepEqual((await on.s.http('/approval-keys', { token: on.token })).json.kinds, ['enclave', 'passkey'])
  assert.equal('kinds' in (await on.s.http('/approval-keys', { token: on.box.token })).json, false)
})

test('a passkey request: an allowed origin, its exact host as rp id, a credential id, and an enclave key behind it', async (t) => {
  const w = await world(t)
  const { s } = w
  const key = generateApprovalKey()
  const good = { public_key: key.publicKey, name: 'laptop browser', kind: 'passkey', credential_id: 'AQIDBA', rp_id: TEST_RP_ID, origin: TEST_WEB_ORIGIN, synced: false }
  const post = (body, token = w.browser.token) => s.http('/approval-keys/requests', { method: 'POST', token, body })
  assert.deepEqual((await post({ ...good, origin: 'https://evil.example', rp_id: 'evil.example' })).json, { error: 'origin_not_allowed' })
  assert.equal((await post({ ...good, origin: 'https://evil.example', rp_id: 'evil.example' })).status, 403)
  assert.deepEqual((await post({ ...good, rp_id: 'example' })).json, { error: 'bad_request', detail: 'rp_id' }, 'never a parent domain')
  for (const bad of [{ credential_id: 'not base64url!' }, { credential_id: undefined }, { synced: 'no' }, { synced: undefined }, { origin: 'https://chat.example/' }, { rp_id: 5 }, { kind: 'laser' }]) {
    assert.equal((await post({ ...good, ...bad })).status, 400, JSON.stringify(bad))
  }
  // Only a device that said it is a browser may ask for a passkey: not an app, not one that said nothing.
  for (const platform of ['macos', null]) {
    const app = createClientDevice(s.db, w.alice.id, 'app', platform)
    assert.deepEqual((await post(good, app.token)).json, { error: 'passkey_needs_browser' })
  }
  // A browser still cannot ask for an enclave key.
  assert.deepEqual((await post({ public_key: key.publicKey, name: 'x' })).json, { error: 'full_tier_from_browser' })
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM approval_key_requests').get().n, 0)

  const asked = await post(good)
  assert.equal(asked.status, 200)
  const listed = (await s.http('/approval-keys', { token: w.phone.token })).json.requests
  assert.equal(listed.length, 1)
  assert.deepEqual({ ...listed[0], created_at: 0, device: { ...listed[0].device, signed_in_at: 0 } }, {
    id: asked.json.id, key_id: key.keyId, name: 'laptop browser', created_at: 0, kind: 'passkey', rp_id: TEST_RP_ID, origin: TEST_WEB_ORIGIN, synced: false,
    device: { id: w.browser.deviceId, name: 'browser', platform: 'web', signed_in_at: 0 },
    subject: { op: 'enrol_key', key_id: key.keyId, kind: 'passkey', rp_id: TEST_RP_ID, origin: TEST_WEB_ORIGIN, credential_id_sha256: crypto.createHash('sha256').update('AQIDBA').digest('hex'), name: 'laptop browser', synced: 'false' },
  })
  // A box is not told about a passkey request.
  assert.deepEqual((await s.http('/approval-keys', { token: w.box.token })).json.requests, [])

  // With no enclave key on the account there is nothing to vouch for one.
  s.db.prepare('UPDATE approval_keys SET revoked_at=1 WHERE key_id=?').run(w.key.keyId)
  const other = generateApprovalKey()
  assert.deepEqual((await post({ ...good, public_key: other.publicKey, credential_id: 'BQYH' })).json, { error: 'native_key_required' })
})

test('only an enclave key approves a passkey, over the full subject; the passkey starts on the browser that asked', async (t) => {
  const w = await world(t)
  const { s, alice } = w
  const key = generateApprovalKey()
  const body = { public_key: key.publicKey, name: 'laptop browser', kind: 'passkey', credential_id: 'AQIDBA', rp_id: TEST_RP_ID, origin: TEST_WEB_ORIGIN, synced: true }
  const asked = await s.http('/approval-keys/requests', { method: 'POST', token: w.browser.token, body })
  const approve = (approval, token = w.phone.token) => s.http(`/approval-keys/requests/${asked.json.id}/approve`, { method: 'POST', token, body: { approval } })
  // An app that predates passkeys signs only {op, key_id}: a mismatch, never counted.
  const short = await approve(await signAccount(s, { token: w.phone.token, key: w.phone.key, subject: { op: 'enrol_key', key_id: key.keyId } }))
  assert.deepEqual([short.status, short.json], [400, { error: 'approval_invalid', reason: 'mismatch' }])
  const subject = (await s.http('/approval-keys', { token: w.phone.token })).json.requests[0].subject
  const done = await approve(await signAccount(s, { token: w.phone.token, key: w.phone.key, subject }))
  assert.equal(done.status, 200, JSON.stringify(done.json))
  assert.deepEqual({ ...done.json.key, created_at: 0 }, {
    key_id: key.keyId, public_key: key.publicKey, alg: 'ES256', name: 'laptop browser', device_id: w.browser.deviceId, enrolled_via: 'device', created_at: 0, revoked_at: null,
    kind: 'passkey', credential_id: 'AQIDBA', rp_id: TEST_RP_ID, origin: TEST_WEB_ORIGIN, synced: true, backed_up: false, suspended_at: null,
  })
  const row = keyRow(s, key.keyId)
  assert.deepEqual([row.kind, row.credential_id, row.backup_eligible, row.backed_up, row.sign_count, row.enrolled_by], ['passkey', 'AQIDBA', 1, 0, 0, w.key.keyId])
  assert.ok(notices(s, alice.id).includes(`Approval key added: laptop browser ${key.keyId.slice(0, 8)}`))
  assert.equal(hasActiveKey(s.db, alice.id), true)
  // The credential, like the key, is never enrolled twice.
  const again = await s.http('/approval-keys/requests', { method: 'POST', token: w.browser.token, body: { ...body, public_key: generateApprovalKey().publicKey } })
  assert.deepEqual([again.status, again.json], [409, { error: 'key_exists' }])

  // A passkey cannot approve a key, a passkey or an enclave one.
  const second = generateApprovalKey()
  const laptop = createClientDevice(s.db, alice.id, 'laptop', 'macos')
  const rq = await s.http('/approval-keys/requests', { method: 'POST', token: laptop.token, body: { public_key: second.publicKey, name: 'laptop' } })
  const byPasskey = await assertApproval(s, { token: w.browser.token, key, type: 'account', subject: { op: 'enrol_key', key_id: second.keyId }, webauthn: { flags: 0x0d } })
  refusedKind(await s.http(`/approval-keys/requests/${rq.json.id}/approve`, { method: 'POST', token: w.browser.token, body: { approval: byPasskey } }))
  assert.equal(keyRow(s, second.keyId), undefined)
})

test('a passkey signs a step-up tap the journal checks; the box reads it as an unsigned tap', async (t) => {
  const w = await withPasskey(t)
  const { s } = w
  const boxWs = await makeWsClient(s.base, { token: w.box.token, cursor: null })
  t.after(() => boxWs.close())
  await boxWs.waitFor((f) => f.op === 'hello_ok')
  const item = await w.ask()
  const approval = await assertTap(s, { token: w.browser.token, key: w.passkey, item, action: 'Yes', webauthn: { signCount: 7 } })
  const r = await w.tap(item, approval)
  assert.equal(r.status, 201, JSON.stringify(r.json))
  assert.deepEqual(r.json.comment.approval, approval, 'stored and returned to the app exactly as sent, webauthn included')
  assert.equal(keyRow(s, w.passkey.keyId).sign_count, 7)
  // The same assertion again (a retry after a lost answer) is a spent
  // nonce: it carries the counter just stored, and must not read as a
  // copied authenticator.
  const retry = await s.http(`/items/${(await w.ask()).id}/comments`, { method: 'POST', token: w.browser.token, body: { action: 'Yes', approval: { ...approval, statement: approval.statement } } })
  assert.notEqual(retry.status, 201)
  const { item: _i, ...st } = JSON.parse(approval.statement)
  const acct = await assertApproval(s, { token: w.browser.token, key: w.passkey, type: 'account', subject: { op: 'attach_key', key_id: w.passkey.keyId }, webauthn: { signCount: 8 } })
  assert.equal((await s.http('/approval-keys/attach', { method: 'POST', token: w.browser.token, body: { approval: acct } })).status, 200)
  const twice = await s.http('/approval-keys/attach', { method: 'POST', token: w.browser.token, body: { approval: acct } })
  assert.deepEqual([twice.status, twice.json], [400, { error: 'approval_invalid', reason: 'nonce' }])
  await wait()
  assert.equal(keyRow(s, w.passkey.keyId).suspended_at, null, 'a retry never suspends')
  assert.equal(keyRow(s, w.passkey.keyId).sign_count, 8)
  assert.equal(st.type, 'item_tap')
  // The box: the tap is there, with nothing to verify or to count as forged.
  const marker = await boxWs.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === r.json.comment.id)
  assert.equal(marker.payload.comment.action, 'Yes')
  assert.equal('signed' in marker.payload.comment, false)
  assert.equal('key_id' in marker.payload.comment, false)
  assert.equal(marker.approval_key_id, null, 'a passkey is never stamped on a frame')
  const read = (await s.http(`/items/${item.num}`, { token: w.box.token })).json.comments.find((c) => c.id === r.json.comment.id)
  assert.equal(read.approval, null)
  // A step-up tap with no approval is still refused.
  const bare = await s.http(`/items/${(await w.ask()).id}/comments`, { method: 'POST', token: w.browser.token, body: { action: 'Yes' } })
  assert.deepEqual([bare.status, bare.json], [403, { error: 'approval_required' }])
})

test('a protected or locked box that announces it checks passkeys gets the tap, signature and all, for as long as it announces', async (t) => {
  const w = await withPasskey(t)
  const { s } = w
  const subject = { op: 'protect_device', device: String(w.box.deviceId), on: 'true' }
  const protect = await signAccount(s, { token: w.phone.token, key: w.phone.key, subject })
  assert.equal((await s.http(`/devices/${w.box.deviceId}/protected`, { method: 'POST', token: w.phone.token, body: { on: true, approval: protect } })).status, 200)
  const passkeyTap = async (item) => w.tap(item, await assertTap(s, { token: w.browser.token, key: w.passkey, item, action: 'Yes' }))

  const before = await w.ask()
  refusedKind(await passkeyTap(before), 'box_lacks_passkey_support')

  // A connection that announces enclave keys only changes nothing.
  const older = {}
  announceApprovalKinds(s.db, w.box.deviceId, older, ['enclave'])
  refusedKind(await passkeyTap(before), 'box_lacks_passkey_support')
  forgetApprovalKinds(s.db, w.box.deviceId, older)

  const conn = {}
  announceApprovalKinds(s.db, w.box.deviceId, conn, ['enclave', 'passkey'])
  const tapped = await passkeyTap(before)
  assert.equal(tapped.status, 201, JSON.stringify(tapped.json))
  // The box reads the stored tap with everything its own check needs.
  const read = await s.http(`/items/${before.id}`, { token: w.box.token })
  const stored = read.json.comments.find((c) => c.id === tapped.json.comment.id)
  assert.deepEqual(Object.keys(stored.approval).sort(), ['signature', 'statement', 'webauthn'])
  assert.equal(JSON.parse(stored.approval.statement).key_id, w.passkey.keyId)

  // A box in locked mode, protected or not, is the same.
  s.db.prepare('UPDATE devices SET protected=0, locked=? WHERE id=?').run(JSON.stringify({ on: true, until: null, lockdown_until: null }), w.box.deviceId)
  assert.equal((await passkeyTap(await w.ask())).status, 201)

  // A secret view stays out whatever the box announces.
  const secret = await w.ask({ subject: { op: 'view_secret', box: 'box-a', secret: 's1' } })
  refusedKind(await passkeyTap(secret))

  // The capability ends with the connection: the next tap is refused, and
  // the stored one reads as unsigned.
  forgetApprovalKinds(s.db, w.box.deviceId, conn)
  refusedKind(await passkeyTap(await w.ask()), 'box_lacks_passkey_support')
  const again = await s.http(`/items/${before.id}`, { token: w.box.token })
  assert.equal(again.json.comments.find((c) => c.id === tapped.json.comment.id).approval, null)

  await wait()
  assert.deepEqual(failures(s), [], 'none of these is recorded or counted')
})

test('what a passkey may not sign: a protected or locked box\'s item, a secret view, consent, account actions', async (t) => {
  const w = await withPasskey(t)
  const { s, alice } = w
  // A secret view: only the box verifies that tap.
  const secret = await w.ask({ subject: { op: 'view_secret', box: 'box-a', secret: 's1' } })
  refusedKind(await w.tap(secret, await assertTap(s, { token: w.browser.token, key: w.passkey, item: secret, action: 'Yes' })))
  // The enclave key may.
  assert.equal((await w.tap(secret, await signTap(s, { token: w.phone.token, key: w.phone.key, item: secret, action: 'Yes' }), w.phone.token)).status, 201)

  // An account action that widens access.
  const subject = { op: 'protect_device', device: String(w.box.deviceId), on: 'true' }
  const byPasskey = await assertApproval(s, { token: w.browser.token, key: w.passkey, type: 'account', subject })
  refusedKind(await s.http(`/devices/${w.box.deviceId}/protected`, { method: 'POST', token: w.browser.token, body: { on: true, approval: byPasskey } }))
  // The same nonce is unspent: a refusal of policy spends nothing.
  assert.equal(s.db.prepare('SELECT used_at FROM approval_nonces WHERE nonce=?').get(JSON.parse(byPasskey.statement).nonce).used_at, null)

  // Protect the box with the enclave key: its items now need the box's own check.
  const protect = await signAccount(s, { token: w.phone.token, key: w.phone.key, subject })
  assert.equal((await s.http(`/devices/${w.box.deviceId}/protected`, { method: 'POST', token: w.phone.token, body: { on: true, approval: protect } })).status, 200)
  const item = await w.ask()
  refusedKind(await w.tap(item, await assertTap(s, { token: w.browser.token, key: w.passkey, item, action: 'Yes' })), 'box_lacks_passkey_support')
  assert.equal((await w.tap(item, await signTap(s, { token: w.phone.token, key: w.phone.key, item, action: 'Yes' }), w.phone.token)).status, 201)
  // A box that reports locked mode, protected or not.
  s.db.prepare('UPDATE devices SET protected=0, locked=? WHERE id=?').run(JSON.stringify({ on: true, until: null, lockdown_until: null }), w.box.deviceId)
  const item2 = await w.ask()
  refusedKind(await w.tap(item2, await assertTap(s, { token: w.browser.token, key: w.passkey, item: item2, action: 'Yes' })), 'box_lacks_passkey_support')

  await wait()
  assert.deepEqual(failures(s), [], 'none of these is recorded or counted')
  assert.equal(await signedIn(s, w.browser.token), true)
  assert.equal(hasActiveKey(s.db, alice.id), true)
})

test('a structural failure of the assertion counts like a bad signature: two sign the browser out', async (t) => {
  const w = await withPasskey(t)
  const { s, alice } = w
  const invalid = (r, reason, detail) => assert.deepEqual([r.status, r.json], [400, { error: 'approval_invalid', reason, ...(detail && { detail }) }])
  const cases = [
    [{ origin: 'https://evil.example' }, 'webauthn', 'origin'],
    [{ rpId: 'evil.example' }, 'webauthn', 'rp_id'],
    [{ flags: 0x01 }, 'webauthn', 'flags'],
    [{ flags: 0x04 }, 'webauthn', 'flags'],
    [{ flags: 0x0d }, 'webauthn', 'backup_eligible'],
    [{ clientData: { type: 'webauthn.create' } }, 'webauthn', 'type'],
    [{ clientData: { crossOrigin: true } }, 'webauthn', 'cross_origin'],
    [{ clientData: { topOrigin: TEST_WEB_ORIGIN } }, 'webauthn', 'cross_origin'],
    [{ clientData: { challenge: 'AAAA' } }, 'webauthn', 'challenge'],
  ]
  for (const [webauthn, reason, detail] of cases) {
    const item = await w.ask()
    invalid(await w.tap(item, await assertTap(s, { token: w.browser.token, key: w.passkey, item, action: 'Yes', webauthn })), reason, detail)
    await wait(20)
    forgetApprovalFailures(s)
  }
  // The shapes: a passkey with no webauthn, a malformed one, an enclave key with one.
  const item = await w.ask()
  const good = await assertTap(s, { token: w.browser.token, key: w.passkey, item, action: 'Yes' })
  invalid(await w.tap(item, { statement: good.statement, signature: good.signature }), 'bad_statement')
  await wait(20); forgetApprovalFailures(s)
  invalid(await w.tap(item, { ...good, webauthn: { ...good.webauthn, extra: 'x' } }), 'bad_statement')
  await wait(20); forgetApprovalFailures(s)
  invalid(await w.tap(item, { ...good, extra: 1 }), 'bad_statement')
  await wait(20); forgetApprovalFailures(s)
  const byPhone = await signTap(s, { token: w.phone.token, key: w.phone.key, item, action: 'Yes' })
  invalid(await w.tap(item, { ...byPhone, webauthn: good.webauthn }, w.phone.token), 'bad_statement')
  await wait(20); forgetApprovalFailures(s)
  // A signature by another key over the right bytes.
  const forged = await assertTap(s, { token: w.browser.token, key: { ...generateApprovalKey(), keyId: w.passkey.keyId }, item, action: 'Yes' })
  invalid(await w.tap(item, forged), 'signature')
  await wait(20); forgetApprovalFailures(s)
  // crossOrigin false is what every browser writes, and it passes.
  assert.equal((await w.tap(item, good)).status, 201)

  // Two counted failures within ten minutes: signed out, the passkey kept, detached.
  for (let i = 0; i < 2; i++) {
    const it = await w.ask()
    invalid(await w.tap(it, await assertTap(s, { token: w.browser.token, key: w.passkey, item: it, action: 'Yes', webauthn: { origin: 'https://evil.example' } })), 'webauthn', 'origin')
    await wait(20)
  }
  assert.equal(await signedIn(s, w.browser.token), false)
  const row = keyRow(s, w.passkey.keyId)
  assert.deepEqual([row.revoked_at, row.device_id], [null, null])
  assert.ok(notices(s, alice.id).some((n) => n === 'Signed out browser: invalid approval signatures'))
})

test('the signature counter: 0 and 0 is no counter; a counter that does not go up suspends the passkey until an enclave key confirms it', async (t) => {
  const w = await withPasskey(t)
  const { s, alice } = w
  const tapWith = async (signCount, extra = {}) => {
    const item = await w.ask()
    return w.tap(item, await assertTap(s, { token: w.browser.token, key: w.passkey, item, action: 'Yes', webauthn: { signCount, ...extra } }))
  }
  // No counter (as synced passkeys report): never suspends.
  for (let i = 0; i < 3; i++) assert.equal((await tapWith(0)).status, 201)
  assert.equal(keyRow(s, w.passkey.keyId).suspended_at, null)
  assert.equal((await tapWith(5)).status, 201)
  assert.equal((await tapWith(9)).status, 201)
  assert.equal(keyRow(s, w.passkey.keyId).sign_count, 9)

  // It falls: refused, suspended, not counted, the nonce unspent.
  const fell = await tapWith(4)
  assert.deepEqual([fell.status, fell.json], [403, { error: 'key_suspended' }])
  await wait()
  const row = keyRow(s, w.passkey.keyId)
  assert.equal(typeof row.suspended_at, 'number')
  assert.deepEqual([row.sign_count, row.pending_sign_count], [9, 4])
  assert.deepEqual(failures(s), [])
  assert.ok(notices(s, alice.id).includes(`Passkey suspended: laptop browser ${w.passkey.keyId.slice(0, 8)}`))
  const listed = (await s.http('/approval-keys', { token: w.phone.token })).json.keys.find((k) => k.key_id === w.passkey.keyId)
  assert.equal(listed.suspended_at, row.suspended_at)
  // Every tap is refused while it lasts, a perfectly good one included.
  const good = await tapWith(50)
  assert.deepEqual([good.status, good.json], [403, { error: 'key_suspended' }])
  assert.equal(await signedIn(s, w.browser.token), true)

  // Who can lift it: not the passkey, not the password and a code; an enclave key.
  const confirm = (body, token) => s.http(`/approval-keys/${w.passkey.keyId}/confirm`, { method: 'POST', token, body })
  const subject = { op: 'confirm_key', key_id: w.passkey.keyId }
  const self = await confirm({ approval: await assertApproval(s, { token: w.browser.token, key: w.passkey, type: 'account', subject, webauthn: { signCount: 60 } }) }, w.browser.token)
  assert.deepEqual([self.status, self.json], [403, { error: 'key_suspended' }])
  const pw = await confirm({ password: TEST_PASSWORD, code: totpCode(s, alice.id, w.secret) }, w.phone.token)
  assert.deepEqual([pw.status, pw.json], [403, { error: 'approval_required' }])
  assert.equal((await confirm({ approval: await signAccount(s, { token: w.phone.token, key: w.phone.key, subject: { op: 'confirm_key', key_id: w.key.keyId } }) }, w.phone.token)).status, 400)
  const lifted = await confirm({ approval: await signAccount(s, { token: w.phone.token, key: w.phone.key, subject }) }, w.phone.token)
  assert.equal(lifted.status, 200, JSON.stringify(lifted.json))
  assert.equal(lifted.json.key.suspended_at, null)
  const after = keyRow(s, w.passkey.keyId)
  assert.deepEqual([after.suspended_at, after.sign_count, after.pending_sign_count], [null, 4, null], 'the asserted counter is the new one')
  assert.equal((await tapWith(5)).status, 201)
  // Nothing to confirm now; and an enclave key has no suspension.
  const again = await confirm({ approval: await signAccount(s, { token: w.phone.token, key: w.phone.key, subject }) }, w.phone.token)
  assert.deepEqual([again.status, again.json], [409, { error: 'conflict' }])
  assert.equal((await s.http(`/approval-keys/${w.key.keyId}/confirm`, { method: 'POST', token: w.phone.token, body: {} })).status, 404)

  // A non-zero counter that stays the same is one that did not go up.
  const same = await tapWith(5)
  assert.deepEqual([same.status, same.json], [403, { error: 'key_suspended' }])
  await wait()
  assert.equal(typeof keyRow(s, w.passkey.keyId).suspended_at, 'number')
  // Removing it is the other way out.
  const gone = await s.http(`/approval-keys/${w.passkey.keyId}/revoke`, { method: 'POST', token: w.phone.token, body: { approval: await signAccount(s, { token: w.phone.token, key: w.phone.key, subject: { op: 'revoke_key', key_id: w.passkey.keyId } }) } })
  assert.equal(gone.status, 200)
})

test('a passkey that is backed up after enrolment still signs, is recorded, and the account is told once', async (t) => {
  const w = await withPasskey(t, { synced: true })
  const { s, alice } = w
  const tapWith = async (flags) => {
    const item = await w.ask()
    return w.tap(item, await assertTap(s, { token: w.browser.token, key: w.passkey, item, action: 'Yes', webauthn: { flags } }))
  }
  assert.equal((await tapWith(0x0d)).status, 201)
  assert.equal(keyRow(s, w.passkey.keyId).backed_up, 0)
  assert.equal((await tapWith(0x1d)).status, 201)
  assert.equal((await tapWith(0x1d)).status, 201)
  await wait()
  assert.equal(keyRow(s, w.passkey.keyId).backed_up, 1)
  const title = `Passkey now backed up: laptop browser ${w.passkey.keyId.slice(0, 8)}`
  assert.equal(notices(s, alice.id).filter((n) => n === title).length, 1)
  const listed = (await s.http('/approval-keys', { token: w.phone.token })).json.keys.find((k) => k.key_id === w.passkey.keyId)
  assert.deepEqual([listed.synced, listed.backed_up], [true, true])
})

test('after a new sign-in a passkey moves only when an enclave key approves, naming the passkey and the device', async (t) => {
  const w = await withPasskey(t)
  const { s, alice } = w
  const again = createClientDevice(s.db, alice.id, 'browser again', 'web')
  const own = { op: 'attach_key', key_id: w.passkey.keyId }
  const asked = await s.http('/approval-keys/attach', { method: 'POST', token: again.token, body: { approval: await assertApproval(s, { token: again.token, key: w.passkey, type: 'account', subject: own, webauthn: { signCount: 3 } }) } })
  assert.equal(asked.status, 202, JSON.stringify(asked.json))
  assert.match(asked.json.attach_request.id, /^ar_[0-9a-f]{24}$/)
  assert.equal(keyRow(s, w.passkey.keyId).device_id, w.browser.deviceId, 'its own signature moves nothing')
  assert.ok(notices(s, alice.id).includes(`Approve passkey on browser again: laptop browser ${w.passkey.keyId.slice(0, 8)}`))
  // Until then it signs nothing from the new sign-in.
  const item = await w.ask()
  const early = await w.tap(item, await assertTap(s, { token: again.token, key: w.passkey, item, action: 'Yes', webauthn: { signCount: 4 } }), again.token)
  assert.deepEqual([early.status, early.json], [400, { error: 'approval_invalid', reason: 'wrong_device' }])
  await wait(20); forgetApprovalFailures(s)

  const listed = (await s.http('/approval-keys', { token: w.phone.token })).json.attach_requests
  assert.equal(listed.length, 1)
  assert.deepEqual({ ...listed[0], created_at: 0, device: { ...listed[0].device, signed_in_at: 0 } }, {
    id: asked.json.attach_request.id, key_id: w.passkey.keyId, name: 'laptop browser', origin: TEST_WEB_ORIGIN, created_at: 0,
    device: { id: again.deviceId, name: 'browser again', platform: 'web', signed_in_at: 0 },
    subject: { op: 'attach_key', key_id: w.passkey.keyId, device: String(again.deviceId) },
  })
  assert.equal('attach_requests' in (await s.http('/approval-keys', { token: w.box.token })).json, false)
  const approve = (approval, token = w.phone.token) => s.http(`/approval-keys/attach-requests/${asked.json.attach_request.id}/approve`, { method: 'POST', token, body: { approval } })
  // A tap with no signature is nothing; the short subject is a mismatch; a passkey cannot approve.
  assert.deepEqual((await approve(undefined)).json, { error: 'approval_required' })
  assert.deepEqual((await approve(await signAccount(s, { token: w.phone.token, key: w.phone.key, subject: own }))).json, { error: 'approval_invalid', reason: 'mismatch' })
  refusedKind(await approve(await assertApproval(s, { token: w.browser.token, key: w.passkey, type: 'account', subject: listed[0].subject, webauthn: { signCount: 5 } }), w.browser.token))
  const done = await approve(await signAccount(s, { token: w.phone.token, key: w.phone.key, subject: listed[0].subject }))
  assert.equal(done.status, 200, JSON.stringify(done.json))
  assert.equal(keyRow(s, w.passkey.keyId).device_id, again.deviceId)
  assert.deepEqual((await s.http('/approval-keys', { token: w.phone.token })).json.attach_requests, [])
  assert.equal((await approve(await signAccount(s, { token: w.phone.token, key: w.phone.key, subject: listed[0].subject }))).status, 404)
  assert.equal((await w.tap(item, await assertTap(s, { token: again.token, key: w.passkey, item, action: 'Yes', webauthn: { signCount: 6 } }), again.token)).status, 201)
  // Already on this device: an attach is a no-op, with no request.
  const noop = await s.http('/approval-keys/attach', { method: 'POST', token: again.token, body: { approval: await assertApproval(s, { token: again.token, key: w.passkey, type: 'account', subject: own, webauthn: { signCount: 7 } }) } })
  assert.equal(noop.status, 200)
  assert.equal(notices(s, alice.id).filter((n) => n.startsWith('Approval key attached: laptop browser')).length, 0, 'no enclave-style attach notice for a passkey')
  // A later ask from the same browser is announced again.
  s.db.prepare('UPDATE approval_keys SET device_id=? WHERE key_id=?').run(w.browser.deviceId, w.passkey.keyId)
  const askTitle = `Approve passkey on browser again: laptop browser ${w.passkey.keyId.slice(0, 8)}`
  const before = notices(s, alice.id).filter((n) => n === askTitle).length
  const second = await s.http('/approval-keys/attach', { method: 'POST', token: again.token, body: { approval: await assertApproval(s, { token: again.token, key: w.passkey, type: 'account', subject: own, webauthn: { signCount: 20 } }) } })
  assert.equal(second.status, 202)
  assert.equal(notices(s, alice.id).filter((n) => n === askTitle).length, before + 1)
  s.db.prepare('UPDATE approval_keys SET device_id=? WHERE key_id=?').run(again.deviceId, w.passkey.keyId)
  s.db.prepare('DELETE FROM approval_attach_requests').run()
  // A passkey never moves to a device that is not a browser.
  const app = createClientDevice(s.db, alice.id, 'mac app', 'macos')
  const toApp = await s.http('/approval-keys/attach', { method: 'POST', token: app.token, body: { approval: await assertApproval(s, { token: app.token, key: w.passkey, type: 'account', subject: own, webauthn: { signCount: 25 } }) } })
  assert.deepEqual([toApp.status, toApp.json], [403, { error: 'passkey_needs_browser' }])
  // A request dies with the sign-in that made it.
  const third = createClientDevice(s.db, alice.id, 'third', 'web')
  await s.http('/approval-keys/attach', { method: 'POST', token: third.token, body: { approval: await assertApproval(s, { token: third.token, key: w.passkey, type: 'account', subject: own, webauthn: { signCount: 30 } }) } })
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM approval_attach_requests').get().n, 1)
  s.db.prepare('DELETE FROM devices WHERE id=?').run(third.deviceId)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM approval_attach_requests').get().n, 0)
  // An enclave key still attaches on its own signature, as before.
  const phone2 = signIn(s, alice.id, 'phone again')
  const moved = await s.http('/approval-keys/attach', { method: 'POST', token: phone2.token, body: { approval: await signAccount(s, { token: phone2.token, key: w.phone.key, subject: { op: 'attach_key', key_id: w.key.keyId } }) } })
  assert.equal(moved.status, 200)
  assert.equal(keyRow(s, w.key.keyId).device_id, phone2.deviceId)
})

test('revoking: a passkey removes passkeys only; the last enclave key takes every passkey with it, and says so', async (t) => {
  const w = await withPasskey(t)
  const { s, alice } = w
  const browser2 = createClientDevice(s.db, alice.id, 'tablet browser', 'web')
  const passkey2 = await enrolPasskey(s, { browser: browser2, phone: w.phone, name: 'tablet browser' })
  const revoke = (keyId, body, token) => s.http(`/approval-keys/${keyId}/revoke`, { method: 'POST', token, body })
  const sub = (keyId) => ({ op: 'revoke_key', key_id: keyId })
  // A passkey cannot remove an enclave key.
  refusedKind(await revoke(w.key.keyId, { approval: await assertApproval(s, { token: w.browser.token, key: w.passkey, type: 'account', subject: sub(w.key.keyId), webauthn: { signCount: 1 } }) }, w.browser.token))
  assert.equal(keyRow(s, w.key.keyId).revoked_at, null)
  // It can remove another passkey, and itself.
  const other = await revoke(passkey2.keyId, { approval: await assertApproval(s, { token: w.browser.token, key: w.passkey, type: 'account', subject: sub(passkey2.keyId), webauthn: { signCount: 2 } }) }, w.browser.token)
  assert.equal(other.status, 200, JSON.stringify(other.json))
  assert.equal('revoked_passkeys' in other.json, false)
  assert.equal(typeof keyRow(s, passkey2.keyId).revoked_at, 'number')

  // A second enclave key: removing one of two takes no passkey.
  const laptop = createClientDevice(s.db, alice.id, 'laptop', 'macos')
  const laptopKey = await enrolKeyByPassword(s, { token: laptop.token, userId: alice.id, secret: w.secret, name: 'laptop' })
  const keysNow = async () => (await s.http('/approval-keys', { token: w.phone.token })).json.keys
  assert.equal((await keysNow()).some((k) => 'revokes_passkeys' in k), false)
  const one = await revoke(laptopKey.keyId, { approval: await signAccount(s, { token: w.phone.token, key: w.phone.key, subject: sub(laptopKey.keyId) }) }, w.phone.token)
  assert.equal(one.status, 200)
  assert.equal(keyRow(s, w.passkey.keyId).revoked_at, null)
  // Now the phone's is the last: the list says what would go with it.
  assert.deepEqual((await keysNow()).find((k) => k.key_id === w.key.keyId).revokes_passkeys, [w.passkey.keyId])
  // By password and a code, the path that always works.
  const last = await revoke(w.key.keyId, { password: TEST_PASSWORD, code: totpCode(s, alice.id, w.secret) }, w.phone.token)
  assert.equal(last.status, 200, JSON.stringify(last.json))
  assert.deepEqual(last.json.revoked_passkeys, [w.passkey.keyId])
  const pk = keyRow(s, w.passkey.keyId)
  assert.equal(typeof pk.revoked_at, 'number')
  assert.equal(pk.device_id, null)
  assert.equal(hasActiveKey(s.db, alice.id), false)
  assert.ok(notices(s, alice.id).includes(`Passkey removed: laptop browser ${w.passkey.keyId.slice(0, 8)}`))
  // A revoked passkey signs nothing, and its credential can never come back.
  const item = await w.ask()
  assert.equal(item.step_up, false, 'the account has no key: step-up is off again')
  const back = await s.http('/approval-keys/requests', { method: 'POST', token: w.browser.token, body: { public_key: generateApprovalKey().publicKey, name: 'x', kind: 'passkey', credential_id: w.passkey.credentialId, rp_id: TEST_RP_ID, origin: TEST_WEB_ORIGIN, synced: false } })
  assert.equal(back.status, 409)
})

test('revoking the device that holds the last enclave key takes the passkeys too', async (t) => {
  const w = await withPasskey(t)
  const { s, alice } = w
  const laptop = signIn(s, alice.id, 'laptop')
  const r = await s.http(`/devices/${w.phone.deviceId}/revoke`, { method: 'POST', token: laptop.token, body: { password: TEST_PASSWORD, code: totpCode(s, alice.id, w.secret) } })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(typeof keyRow(s, w.key.keyId).revoked_at, 'number')
  assert.equal(typeof keyRow(s, w.passkey.keyId).revoked_at, 'number')
  const titles = notices(s, alice.id)
  assert.ok(titles.includes(`Approval key removed: phone ${w.key.keyId.slice(0, 8)}`))
  assert.ok(titles.includes(`Approval key removed: laptop browser ${w.passkey.keyId.slice(0, 8)}`))
})

test('a panic lock signs a passkey\'s browser out; only an enclave key\'s device is frozen', async (t) => {
  const w = await withPasskey(t)
  const { s, alice } = w
  // Both keys old enough to count under the lock.
  s.db.prepare('UPDATE approval_keys SET created_at=? WHERE user_id=?').run(Date.now() - 3 * 24 * 60 * 60000, alice.id)
  const r = lockAccount({ db: s.db, hub: s.hub, securityLog: { record() {} } }, alice.id, { source: 'test' })
  assert.equal(r.devicesFrozen, 1)
  assert.ok(s.db.prepare('SELECT 1 FROM devices WHERE id=?').get(w.phone.deviceId), 'the phone is frozen, not signed out')
  assert.equal(s.db.prepare('SELECT 1 FROM devices WHERE id=?').get(w.browser.deviceId), undefined, 'the browser is signed out')
  const pk = keyRow(s, w.passkey.keyId)
  assert.deepEqual([pk.revoked_at, pk.device_id], [null, null], 'its passkey stays enrolled, detached')
})

test('only three places let a passkey sign: an item tap, its own attach, the revoke of a passkey', async () => {
  const fs = await import('node:fs')
  const src = new URL('../src/', import.meta.url)
  const hits = []
  for (const f of fs.readdirSync(src).filter((n) => n.endsWith('.js'))) {
    const text = fs.readFileSync(new URL(f, src), 'utf8')
    for (const m of text.matchAll(/\{[^{}\n]*\bpasskey: [^{}\n]*\}\)/g)) hits.push(`${f}: ${m[0]}`)
  }
  assert.deepEqual(hits.sort(), [
    "approval-keys-http.js: { anyDevice: true, passkey: true })",
    "approval-keys-http.js: { passkey: target.kind === KIND_PASSKEY })",
    'items-http.js: { passkey: passkeyMayTap(ctx.db, row, subject) })',
  ])
  // Consent, spawn, invite and transfer answers never pass the option, so a passkey's statement is refused there.
  for (const f of ['consent-answer.js', 'consent-http.js', 'spawns.js', 'invite-delivery.js', 'transfer-consent.js', 'ws.js']) {
    assert.equal(/passkey:/.test(fs.readFileSync(new URL(f, src), 'utf8')), false, f)
  }
})
