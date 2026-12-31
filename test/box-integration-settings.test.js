import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent, createClientDevice, signOutOwnedDevice } from '../src/auth.js'
import { sanitizeIntegrationsReport } from '../src/box-integrations.js'
import { setIntegrationSetting } from '../src/box-integration-settings.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { setIntegrationsEnabled } from '../src/integration-api.js'
import { append, upsertConversation } from '../src/journal.js'

const FEATURE = 'integrations_settings_v1'
const service = {
  id: 'notes', agent: 'claude', name: 'Notes', connected: true, checked_at: 1700000000000,
  when: 'per_chat', access: 'read', blocked: null, settable: true,
}
const fixed = { ...service, id: 'files', name: 'Files', settable: undefined }
const report = (services, extra = {}) => ({ op: 'integrations_report', v: 1, services, tools: [], ...extra })
const path = (box, id = 'notes') => `/box-integrations/${box.deviceId}/services/${id}`
const frames = (w) => w.frames.filter((f) => f.kind === 'integrations_settings')
const rows = (s) => s.db.prepare('SELECT count(*) AS n FROM box_integration_settings').get().n

async function connect(t, s, token, { features, cursor = null } = {}) {
  const ws = await makeWsClient(s.base, { token, cursor, hello: features ? { features } : {} })
  t.after(() => ws.close())
  ws.hello = await ws.waitFor((f) => f.op === 'hello_ok')
  return ws
}

// A report is handled in order with the frames after it, so a refusal of a
// bad one proves everything sent before it has been stored.
async function sendReport(ws, frame) {
  const offset = ws.frames.length
  if (frame.v) ws.send(frame)
  ws.send({ op: 'integrations_report' })
  await ws.waitFor((f) => f.op === 'error' && ws.frames.indexOf(f) >= offset)
}

// A round trip on the socket: frames sent to it before this have arrived. A
// bad report is refused from either kind of device and changes nothing.
const drain = (ws) => sendReport(ws, { op: 'integrations_report' })

async function setup(t, services = [service, fixed]) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  const bridge = await connect(t, s, box.token, { features: [FEATURE] })
  await sendReport(bridge, report(services))
  const put = (body, { token = phone.token, url = path(box) } = {}) => s.http(url, { method: 'PUT', token, body })
  return { s, alice, box, phone, bridge, put }
}

const set = (when) => ({ agent: 'claude', when })
const settings = (rev, ...whens) => ({ rev, services: whens.map(([id, when]) => ({ id, agent: 'claude', when })) })
const record = (box, rev, ...whens) => ({ device_id: box.deviceId, ...settings(rev, ...whens) })

test('the report keeps settings_rev and settable; an old report is unchanged', () => {
  const clean = (msg) => sanitizeIntegrationsReport(msg)
  const got = clean(report([service], { settings_rev: 3 }))
  assert.equal(got.settings_rev, 3)
  assert.equal(got.services[0].settable, true)
  assert.equal(clean(report([], { settings_rev: null })).settings_rev, null)
  for (const settings_rev of [undefined, -1, 1.5, '3']) {
    assert.equal('settings_rev' in clean(report([], { settings_rev })), false)
  }
  for (const settable of [undefined, false, 'true', 1]) {
    assert.equal('settable' in clean(report([{ ...service, settable }])).services[0], false)
  }
})

test('the owner sets and unsets; rev grows only on a real change', async (t) => {
  const { s, box, phone, put } = await setup(t)
  assert.deepEqual(await put(set(null)), { status: 200, json: record(box, 0) })
  assert.equal(rows(s), 0)
  assert.deepEqual(await put(set('off')), { status: 200, json: record(box, 1, ['notes', 'off']) })
  assert.deepEqual((await put(set('off'))).json, record(box, 1, ['notes', 'off']))
  assert.deepEqual((await put(set('every_chat'))).json, record(box, 2, ['notes', 'every_chat']))
  const listed = (await s.http('/box-integrations', { token: phone.token })).json.boxes[0]
  assert.deepEqual(listed.settings, settings(2, ['notes', 'every_chat']))
  assert.deepEqual((await put(set(null))).json, record(box, 3))
  assert.deepEqual((await put(set(null))).json, record(box, 3))
})

test('box, integration and other users\' tokens are refused; so are other devices and bad bodies', async (t) => {
  const { s, alice, box, phone, put } = await setup(t)
  const bob = await createUser(s.db, 'bob', 'pw')
  const bobPhone = createClientDevice(s.db, bob.id, 'phone')
  const token = newIntegrationToken()
  insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ['notices'], tokenHash: hashIntegrationToken(token) })
  setIntegrationsEnabled(s.db, true)
  assert.deepEqual(await put(set('off'), { token: box.token }), { status: 403, json: { error: 'forbidden' } })
  assert.deepEqual(await put(set('off'), { token }), { status: 403, json: { error: 'integration_route_forbidden' } })
  assert.deepEqual(await put(set('off'), { token: bobPhone.token }), { status: 404, json: { error: 'not_found' } })
  for (const deviceId of [phone.deviceId, 999999]) {
    assert.equal((await put(set('off'), { url: path({ deviceId }) })).status, 404)
  }
  for (const body of [{}, { agent: 'claude' }, { when: 'off' }, { agent: 'other', when: 'off' },
    set('sometimes'), { ...set('off'), extra: 1 }]) {
    assert.deepEqual(await put(body), { status: 400, json: { error: 'bad_request' } }, JSON.stringify(body))
  }
  assert.equal(rows(s), 0)
})

test('only what the last report marks settable can be set; a saved setting can still be turned off or removed', async (t) => {
  const { s, box, bridge, put } = await setup(t)
  const refused = { status: 409, json: { error: 'not_settable' } }
  assert.deepEqual(await put(set('off'), { url: path(box, 'files') }), refused)
  assert.deepEqual(await put(set(null), { url: path(box, 'files') }), refused)
  assert.deepEqual(await put(set('off'), { url: path(box, 'unlisted') }), refused)
  assert.deepEqual(await put({ agent: 'codex', when: 'off' }), refused)
  assert.equal(rows(s), 0)
  assert.equal((await put(set('every_chat'))).status, 200)
  await sendReport(bridge, report([{ ...service, settable: undefined }]))
  assert.deepEqual(await put(set('every_chat')), refused)
  assert.deepEqual(await put(set('per_chat')), refused)
  assert.deepEqual(await put({ agent: 'codex', when: 'off' }), refused)
  assert.deepEqual((await put(set('off'))).json, record(box, 2, ['notes', 'off']))
  assert.deepEqual((await put(set(null))).json, record(box, 3))
  assert.deepEqual(await put(set('off')), refused)
})

test('the frame reaches that box and the owner\'s apps only, on real changes, and no box without the feature', async (t) => {
  const { s, alice, box, phone, bridge, put } = await setup(t)
  const other = createAgent(s.db, alice.id, 'box-b')
  const old = createAgent(s.db, alice.id, 'box-c')
  const bob = await createUser(s.db, 'bob', 'pw')
  const bobPhone = createClientDevice(s.db, bob.id, 'phone')
  const otherWs = await connect(t, s, other.token, { features: [FEATURE] })
  const oldWs = await connect(t, s, old.token)
  await sendReport(oldWs, report([service]))
  const app = await connect(t, s, phone.token)
  const outsider = await connect(t, s, bobPhone.token)
  await put(set('off'))
  await put(set('off'))
  await put(set('off'), { url: path(old) })
  for (const ws of [bridge, app, otherWs, oldWs, outsider]) await drain(ws)
  const first = { kind: 'integrations_settings', ...record(box, 1, ['notes', 'off']) }
  assert.deepEqual(frames(bridge), [first])
  assert.deepEqual(frames(app), [first, { kind: 'integrations_settings', ...record(old, 1, ['notes', 'off']) }])
  for (const ws of [otherWs, oldWs, outsider]) assert.deepEqual(frames(ws), [])
})

test('a failed send to the apps does not keep the frame from the box, nor the other way round', async (t) => {
  const { s, box, phone, bridge, put } = await setup(t)
  const app = await connect(t, s, phone.token)
  t.mock.method(console, 'error', () => {})
  const fail = () => { throw new Error('socket gone') }
  const apps = t.mock.method(s.hub, 'sendToClients', fail)
  assert.equal((await put(set('off'))).status, 200)
  apps.mock.restore()
  await drain(bridge)
  assert.deepEqual(frames(bridge), [{ kind: 'integrations_settings', ...record(box, 1, ['notes', 'off']) }])
  const boxes = t.mock.method(s.hub, 'sendToDevice', fail)
  assert.equal((await put(set('every_chat'))).status, 200)
  boxes.mock.restore()
  await drain(app)
  assert.deepEqual(frames(app), [{ kind: 'integrations_settings', ...record(box, 2, ['notes', 'every_chat']) }])
})

test('hello_ok carries the record to a box with the feature, and to nobody else', async (t) => {
  const { s, box, phone, bridge, put } = await setup(t)
  assert.equal(bridge.hello.features[FEATURE], true)
  assert.deepEqual(bridge.hello.integrations_settings, settings(0))
  await put(set('off'))
  const again = await connect(t, s, box.token, { features: [FEATURE] })
  assert.deepEqual(again.hello.integrations_settings, settings(1, ['notes', 'off']))
  const app = await connect(t, s, phone.token, { features: [FEATURE] })
  assert.equal(app.hello.features[FEATURE], true)
  assert.equal('integrations_settings' in app.hello, false)
  const old = await connect(t, s, box.token)
  assert.equal(FEATURE in old.hello.features, false)
  assert.equal('integrations_settings' in old.hello, false)
})

test('a change made while a box\'s replay yields reaches it once it is registered', async (t) => {
  const s = await startTestServer({ replayBackpressureBytes: 1 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'big', ownerUserId: alice.id })
  s.db.transaction(() => {
    for (let i = 0; i < 5000; i++) {
      append(s.db, { userId: alice.id, convoId: 'big', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
    }
  })()
  s.db.prepare('INSERT INTO box_integrations(device_id, user_id, report, reported_at) VALUES (?,?,?,1)')
    .run(box.deviceId, alice.id, JSON.stringify({ services: [service], tools: [] }))
  const ws = await connect(t, s, box.token, { features: [FEATURE], cursor: 0 })
  assert.equal(s.hub.connsOf(alice.id).length, 0, 'precondition: still replaying')
  setIntegrationSetting(s.db, alice.id, box.deviceId, { id: 'notes', agent: 'claude', when: 'off' })
  const live = await ws.waitFor((f) => f.kind === 'integrations_settings', 30000)
  assert.deepEqual(live, { kind: 'integrations_settings', ...record(box, 1, ['notes', 'off']) })
})

test('a report that only changes settings_rev is stored and sent live', async (t) => {
  const { s, phone, bridge } = await setup(t)
  const app = await connect(t, s, phone.token)
  await sendReport(bridge, report([service, fixed], { settings_rev: 1 }))
  const live = await app.waitFor((f) => f.kind === 'box_integrations')
  assert.equal(live.settings_rev, 1)
  assert.equal(live.services[0].settable, true)
  const listed = (await s.http('/box-integrations', { token: phone.token })).json.boxes[0]
  assert.equal(listed.settings_rev, 1)
  assert.equal(listed.services[0].settable, true)
})

test('removing a box, by revoke or sign-out, removes its settings', async (t) => {
  const { s, alice, box, phone, put } = await setup(t)
  await put(set('off'))
  assert.equal(rows(s), 1)
  assert.equal((await s.http(`/devices/${box.deviceId}/revoke`, { method: 'POST', token: phone.token })).status, 200)
  assert.equal(rows(s), 0)
  const second = createAgent(s.db, alice.id, 'box-b')
  s.db.prepare('INSERT INTO box_integration_settings(device_id, user_id, rev, services) VALUES (?,?,1,\'[]\')').run(second.deviceId, alice.id)
  assert.equal(signOutOwnedDevice(s.db, alice.id, second.deviceId), true)
  assert.equal(rows(s), 0)
})
