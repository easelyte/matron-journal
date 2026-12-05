import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, setFcmRegistration, setWebPushSubscription, setApnsRegistration } from '../src/db.js'
import { createUser, createClientDevice, authToken } from '../src/auth.js'
import { makeHub } from '../src/hub.js'
import { makePushPipeline, classify } from '../src/push.js'
import { setNotifyPrefs, NOTIFY_EVENTS } from '../src/notify.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { postMessage, setIntegrationsEnabled } from '../src/integration-api.js'
import { integrationWhoOf } from '../src/integration-http.js'

// Push for integration messages (spec: integration identities §7, AC 14):
// a quiet integration's message, or one sent with level 'quiet', sends no
// push on any transport and stays unread.

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setup(t) {
  const db = openDb(':memory:')
  const hub = makeHub()
  const alice = await createUser(db, 'alice', 'pw')
  setNotifyPrefs(db, alice.id, { mode: 'custom', events: Object.fromEntries(NOTIFY_EVENTS.map((k) => [k, true])) })
  const phone = createClientDevice(db, alice.id, 'android')
  setFcmRegistration(db, phone.deviceId, { token: 'fcm-token-alice-phone-0001' })
  const browser = createClientDevice(db, alice.id, 'browser')
  setWebPushSubscription(db, browser.deviceId, { endpoint: 'https://push.example.com/alice', p256dh: 'p', auth: 'a' })
  const fcm = []
  const web = []
  const fcmClient = { send: async (o) => { fcm.push(o); return { status: 200, reason: null } }, close() {} }
  const webPushClient = { send: async (o) => { web.push(o); return { status: 201 } }, close() {} }
  const pushPipeline = makePushPipeline({ db, hub, fcmClient, webPushClient, coalesceMs: 20 })
  t.after(() => { pushPipeline.close(); hub.close(); db.close() })
  setIntegrationsEnabled(db, true)
  const integration = (slug, pushLevel = 'normal') => {
    const token = newIntegrationToken()
    const integ = insertIntegration(db, { userId: alice.id, slug, displayName: slug.toUpperCase(), scopes: ['messages'], tokenHash: hashIntegrationToken(token) })
    db.prepare('UPDATE integrations SET push_level=? WHERE device_id=?').run(pushLevel, integ.deviceId)
    return { ...integ, iw: integrationWhoOf(authToken(db, token)) }
  }
  const post = (integ, input) => postMessage({ db, hub, pushPipeline }, integ.iw, input, { route: 'POST /integration/v1/messages' })
  const unread = (integ) => db.prepare('SELECT unread_count FROM conversations WHERE id=?').get(integ.feedConvoId).unread_count
  return { db, fcm, web, integration, post, unread }
}

test('a normal integration message pushes on both transports', async (t) => {
  const s = await setup(t)
  const ci = s.integration('ci')
  assert.equal(s.post(ci, { text: 'build failed' }).status, 201)
  await pause(150)
  assert.equal(s.fcm.length, 1)
  assert.equal(s.web.length, 1)
  assert.equal(s.unread(ci), 1)
})

test('a quiet integration, or a message sent quiet, pushes nothing and stays unread', async (t) => {
  const s = await setup(t)
  const quiet = s.integration('backups', 'quiet')
  assert.equal(s.post(quiet, { text: 'backup done' }).status, 201)
  const ci = s.integration('ci')
  assert.equal(s.post(ci, { text: 'lint warnings', level: 'quiet' }).status, 201)
  // A message cannot raise a quiet integration's level.
  assert.equal(s.post(quiet, { text: 'backup done again', level: 'normal' }).status, 201)
  await pause(150)
  assert.equal(s.fcm.length, 0)
  assert.equal(s.web.length, 0)
  assert.equal(s.unread(quiet), 2)
  assert.equal(s.unread(ci), 1)
})

test('APNs with background wakes on: a quiet message sends neither an alert nor a wake', async (t) => {
  const db = openDb(':memory:')
  const hub = makeHub()
  const alice = await createUser(db, 'alice', 'pw')
  setNotifyPrefs(db, alice.id, { mode: 'custom', events: Object.fromEntries(NOTIFY_EVENTS.map((k) => [k, true])) })
  const phone = createClientDevice(db, alice.id, 'iphone')
  setApnsRegistration(db, phone.deviceId, { apnsToken: 'apns-token-alice-phone', apnsEnv: 'prod' })
  const apns = []
  const apnsClient = { send: async (o) => { apns.push(o); return { status: 200, reason: null } }, close() {} }
  const pushPipeline = makePushPipeline({ db, hub, apnsClient, coalesceMs: 20, backgroundWakeMs: 1 })
  t.after(() => { pushPipeline.close(); hub.close(); db.close() })
  setIntegrationsEnabled(db, true)
  const integration = (slug, pushLevel) => {
    const token = newIntegrationToken()
    const integ = insertIntegration(db, { userId: alice.id, slug, displayName: slug.toUpperCase(), scopes: ['messages'], tokenHash: hashIntegrationToken(token) })
    db.prepare('UPDATE integrations SET push_level=? WHERE device_id=?').run(pushLevel, integ.deviceId)
    return integrationWhoOf(authToken(db, token))
  }
  const post = (iw, input) => postMessage({ db, hub, pushPipeline }, iw, input, { route: 'POST /integration/v1/messages' })
  const quiet = integration('backups', 'quiet')
  const ci = integration('ci', 'normal')
  assert.equal(post(quiet, { text: 'backup done' }).status, 201)
  assert.equal(post(ci, { text: 'lint warnings', level: 'quiet' }).status, 201)
  await pause(150)
  assert.deepEqual(apns, [], 'no alert and no background wake')
  // The same pipeline does wake (and alert) for a normal message.
  assert.equal(post(ci, { text: 'build failed' }).status, 201)
  await pause(150)
  assert.ok(apns.some((o) => o.pushType === 'background'), 'a normal message wakes the phone')
  assert.ok(apns.some((o) => o.pushType !== 'background'), 'and alerts it')
})

test('classify: quiet is honoured on an integration sender only, and is not silent', () => {
  assert.equal(classify('text', { body: 'x', quiet: true }, 'integration:CI'), null)
  assert.ok(classify('text', { body: 'x' }, 'integration:CI'))
  assert.ok(classify('text', { body: 'x', quiet: true }, 'agent:box-a'), 'no other writer mutes itself this way')
  assert.ok(classify('text', { body: 'x', quiet: 'yes' }, 'integration:CI'))
})
