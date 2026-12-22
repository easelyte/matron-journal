// A client says where it is signing in from (`platform`); the journal keeps
// it with the device and never changes it, and refuses a browser session's
// request for an enclave key.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { startWithKey, startApprovalServer, enableTwoFactor, totpCode, signIn, generateApprovalKey, TEST_PASSWORD } from './approval-helpers.js'
import { createUser, createClientDevice, createAgent } from '../src/auth.js'
import { parsePlatform, devicePlatform, PLATFORMS } from '../src/db.js'

const platformOf = (s, deviceId) => s.db.prepare('SELECT platform FROM devices WHERE id=?').get(deviceId).platform

test('parsePlatform takes the known names and nothing else', () => {
  for (const p of PLATFORMS) assert.equal(parsePlatform(p), p)
  for (const v of [undefined, null, '', 'Web', 'ios ', 'toaster', 5, {}, ['web']]) assert.equal(parsePlatform(v), null)
})

test('POST /login stores the declared platform; an unknown or absent one is none', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  await createUser(s.db, 'alice', TEST_PASSWORD)
  const login = (extra) => s.http('/login', { method: 'POST', body: { username: 'alice', password: TEST_PASSWORD, device_name: 'd', ...extra } })
  const web = await login({ platform: 'web' })
  assert.equal(web.status, 200)
  assert.equal(platformOf(s, web.json.device_id), 'web')
  assert.equal(platformOf(s, (await login({ platform: 'macos' })).json.device_id), 'macos')
  assert.equal(platformOf(s, (await login({})).json.device_id), null)
  assert.equal(platformOf(s, (await login({ platform: 'toaster' })).json.device_id), null)
  assert.equal(platformOf(s, (await login({ platform: { web: true } })).json.device_id), null)
  // The device list shows it to the account's apps.
  const list = (await s.http('/devices', { token: web.json.token })).json.devices
  assert.equal(list.find((d) => d.device_id === web.json.device_id).platform, 'web')
})

test('a two-factor sign-in keeps the platform declared with the password', async (t) => {
  const { s, alice, token } = await startApprovalServer(t)
  const { secret } = await enableTwoFactor(s, token)
  const first = await s.http('/login', { method: 'POST', body: { username: 'alice', password: TEST_PASSWORD, device_name: 'browser', platform: 'web' } })
  assert.equal(first.status, 401)
  // The code step cannot change it.
  const done = await s.http('/login/2fa', { method: 'POST', body: { ticket: first.json.two_factor_ticket, code: totpCode(s, alice.id, secret), platform: 'ios' } })
  assert.equal(done.status, 200, JSON.stringify(done.json))
  assert.equal(platformOf(s, done.json.device_id), 'web')
})

test('a device link keeps the platform the new device declared when it claimed the code', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', TEST_PASSWORD)
  const me = createClientDevice(s.db, alice.id, 'phone', 'ios')
  assert.equal(platformOf(s, me.deviceId), 'ios')
  const start = await s.http('/link/start', { method: 'POST', token: me.token, body: {} })
  const claim = await s.http('/link/claim', { method: 'POST', body: { link_code: start.json.link_code, device_name: 'browser', platform: 'web' } })
  assert.equal(claim.status, 200)
  await s.http('/link/approve', { method: 'POST', token: me.token, body: { link_code: start.json.link_code } })
  const poll = await s.http('/link/poll', { method: 'POST', body: { claim_token: claim.json.claim_token } })
  assert.equal(poll.status, 200, JSON.stringify(poll.json))
  assert.equal(platformOf(s, poll.json.device_id), 'web')
})

test('nothing changes a device\'s platform after sign-in; agents have none', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', TEST_PASSWORD)
  const web = createClientDevice(s.db, alice.id, 'browser', 'web')
  const r = await s.http(`/devices/${web.deviceId}/rename`, { method: 'POST', token: web.token, body: { name: 'renamed', platform: 'ios' } })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(s.db.prepare('SELECT name FROM devices WHERE id=?').get(web.deviceId).name, 'renamed')
  assert.equal(devicePlatform(s.db, web.deviceId), 'web')
  assert.equal(devicePlatform(s.db, createAgent(s.db, alice.id, 'box-a').deviceId), null)
  assert.equal(devicePlatform(s.db, 999999), null)
})

test('a browser session cannot ask for an enclave key; the request names the asking device', async (t) => {
  const w = await startWithKey(t)
  const { s, alice } = w
  const browser = createClientDevice(s.db, alice.id, 'browser', 'web')
  const key = generateApprovalKey()
  const refused = await s.http('/approval-keys/requests', { method: 'POST', token: browser.token, body: { public_key: key.publicKey, name: 'browser' } })
  assert.deepEqual([refused.status, refused.json], [403, { error: 'full_tier_from_browser' }])
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM approval_key_requests').get().n, 0)
  // Saying it is something else in the request changes nothing.
  const again = await s.http('/approval-keys/requests', { method: 'POST', token: browser.token, body: { public_key: key.publicKey, name: 'browser', platform: 'ios', kind: 'enclave' } })
  assert.equal(again.status, 403)

  // Nor enrol one with the password and a code: refused before either is
  // looked at, so a wrong password is neither told nor counted.
  for (const body of [{ password: TEST_PASSWORD, code: totpCode(s, alice.id, w.secret) }, { password: 'wrong', code: '000000' }]) {
    const direct = await s.http('/approval-keys', { method: 'POST', token: browser.token, body: { public_key: key.publicKey, name: 'browser', ...body } })
    assert.deepEqual([direct.status, direct.json], [403, { error: 'full_tier_from_browser' }])
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM approval_enrol_failures').get().n, 0)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM approval_keys WHERE key_id=?').get(key.keyId).n, 0)

  // An app's request is listed with the device as the journal knows it.
  const laptop = createClientDevice(s.db, alice.id, 'laptop', 'macos')
  const asked = await s.http('/approval-keys/requests', { method: 'POST', token: laptop.token, body: { public_key: key.publicKey, name: 'my laptop' } })
  assert.equal(asked.status, 200)
  const listed = (await s.http('/approval-keys', { token: w.token })).json.requests
  assert.equal(listed.length, 1)
  assert.deepEqual(listed[0].device, { id: laptop.deviceId, name: 'laptop', platform: 'macos', signed_in_at: s.db.prepare('SELECT created_at FROM devices WHERE id=?').get(laptop.deviceId).created_at })
  // A device that did not say (an app that predates the field) may still ask.
  const old = signIn(s, alice.id, 'old app')
  const other = generateApprovalKey()
  assert.equal((await s.http('/approval-keys/requests', { method: 'POST', token: old.token, body: { public_key: other.publicKey, name: 'old' } })).status, 200)
  // A box is not told about the asking device.
  const box = createAgent(s.db, alice.id, 'box-a')
  const forBox = (await s.http('/approval-keys', { token: box.token })).json.requests
  assert.equal(forBox.length, 2)
  assert.equal('device' in forBox[0], false)
})
