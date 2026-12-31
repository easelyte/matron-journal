import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent, createClientDevice, signOutOwnedDevice } from '../src/auth.js'
import { sanitizeIntegrationsReport, storeBoxIntegrations } from '../src/box-integrations.js'

const service = {
  id: 'notes', agent: 'claude', name: 'Notes', connected: true, checked_at: 1700000000000,
  when: 'per_chat', access: 'read', blocked: null,
}
const tool = { id: 'lookup', name: 'Lookup', description: 'Find notes', when: 'every_chat', needs_key: false }
const lists = { services: [service], tools: [tool] }
const empty = { services: [], tools: [] }
const report = (lists) => ({ op: 'integrations_report', v: 1, ...lists })
const liveFrames = (socket) => socket.frames.filter((f) => f.kind === 'box_integrations')

async function connect(t, s, token) {
  const ws = await makeWsClient(s.base, { token, cursor: null })
  t.after(() => ws.close())
  assert.equal((await ws.waitFor((f) => f.op === 'hello_ok')).features.integrations_v1, true)
  return ws
}

function sendForRefusal(socket, frame) {
  const offset = socket.frames.length
  socket.send(frame)
  return socket.waitFor((f) => f.op === 'error' && f.ref === frame.op && socket.frames.indexOf(f) >= offset)
}

test('owners can read their boxes and receive changes on every client socket', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const silent = createAgent(s.db, alice.id, 'box-b')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  const tablet = createClientDevice(s.db, alice.id, 'tablet')
  const bobPhone = createClientDevice(s.db, bob.id, 'phone')
  const bobBox = createAgent(s.db, bob.id, 'box-c')
  s.db.prepare('UPDATE devices SET private=1, protected=1 WHERE id=?').run(box.deviceId)
  const bridge = await connect(t, s, box.token)
  const otherBridge = await connect(t, s, silent.token)
  const client = await connect(t, s, phone.token)
  const secondClient = await connect(t, s, tablet.token)
  const outsider = await connect(t, s, bobPhone.token)
  const get = (token, path = '/box-integrations') => s.http(path, { token })
  const unreported = (d, name) => ({ device_id: d.deviceId, name, reported_at: null, ...empty })
  assert.deepEqual((await get(box.token)), { status: 403, json: { error: 'forbidden' } })
  assert.deepEqual((await get(phone.token)).json.boxes, [unreported(box, 'box-a'), unreported(silent, 'box-b')])
  const devs = (await get(phone.token, '/devices')).json.devices.filter((d) => d.kind === 'agent')
  assert.deepEqual(devs.map((d) => d.device_id), [box.deviceId, silent.deviceId])
  assert.equal(devs[0].protected, true)
  assert.equal((await sendForRefusal(client, report(lists))).code, 'forbidden')

  bridge.send({ ...report(lists), device_id: silent.deviceId, user_id: bob.id })
  const live = await client.waitFor((f) => f.kind === 'box_integrations')
  assert.ok(Number.isInteger(live.reported_at))
  assert.deepEqual(live, { kind: 'box_integrations', device_id: box.deviceId, reported_at: live.reported_at, ...lists })
  assert.deepEqual(await secondClient.waitFor((f) => f.kind === 'box_integrations'), live)
  const stored = { device_id: box.deviceId, name: 'box-a', reported_at: live.reported_at, ...lists }
  assert.deepEqual((await get(phone.token)).json, { boxes: [stored, unreported(silent, 'box-b')] })
  assert.deepEqual((await get(bobPhone.token)).json.boxes, [unreported(bobBox, 'box-c')])
  for (const [socket, code] of [[bridge, 'bad_request'], [otherBridge, 'bad_request'], [outsider, 'forbidden']]) {
    assert.equal((await sendForRefusal(socket, { op: 'integrations_report' })).code, code)
    assert.deepEqual(liveFrames(socket), [])
  }
  bridge.send({ op: 'box_status', disk: { free_bytes: 10, total_bytes: 100 } })
  await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual((await get(phone.token)).json.boxes[0], stored)
  assert.equal((await s.http('/box-integrations', { method: 'PUT', token: phone.token, body: report(empty) })).status, 404)
  assert.deepEqual((await get(phone.token)).json.boxes[0], stored)
})

test('reports clean rows, replace both lists, and refuse invalid envelopes', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  const bridge = await connect(t, s, box.token)
  const client = await connect(t, s, phone.token)
  const get = async () => (await s.http('/box-integrations', { token: phone.token })).json.boxes[0]
  const codex = {
    ...service, agent: 'codex', name: 'Codex', connected: null, checked_at: null,
    when: 'unknown', access: 'unknown', blocked: 'unknown',
  }
  const clipped = { ...tool, id: 'a'.repeat(64), name: '🍎'.repeat(80), description: 'd'.repeat(200), when: 'unknown', needs_key: true }
  bridge.send(report({
    services: [
      { ...service, id: 'bad\n' }, { ...service, name: '\u0000\u202e' },
      { ...service, name: ' No\u0085t\u202ee\u200fs ', extra: true },
      { ...service, name: 'Duplicate' }, { ...codex, when: 'future', access: 'future', blocked: 'future' },
      { ...service, id: 'bad-agent', agent: 'future' }, { ...service, id: 'bad-time', checked_at: -1 },
      { ...service, id: 'write', connected: false, access: 'write', blocked: 'agent_too_old', when: 'off' },
      { ...service, id: 'blocked', access: null, blocked: 'hooks_off' },
    ],
    tools: [
      null, { ...tool, id: 'x'.repeat(65) }, { ...tool, name: '' },
      { ...tool, name: 'Look\u0000up', description: 'Find\u2066 notes', extra: true },
      { ...tool, name: 'Duplicate' },
      { ...clipped, when: 'future', name: clipped.name + 'x', description: clipped.description + 'x' },
    ],
  }))
  const first = await client.waitFor((f) => f.kind === 'box_integrations')
  assert.deepEqual(first.services, [
    service, codex,
    { ...service, id: 'write', connected: false, access: 'write', blocked: 'agent_too_old', when: 'off' },
    { ...service, id: 'blocked', access: null, blocked: 'hooks_off' },
  ])
  assert.deepEqual(first.tools, [tool, clipped])
  const stored = await get()
  for (const frame of [
    { ...report(empty), v: 2 },
    { ...report(empty), v: '1' },
    report({ tools: [] }),
    report({ services: [] }),
    report({ services: {}, tools: [] }),
    report({ services: Array(65).fill(null), tools: [] }),
    report({ services: [], tools: Array(65).fill(null) }),
  ]) {
    assert.equal((await sendForRefusal(bridge, frame)).code, 'bad_request')
    assert.deepEqual(await get(), stored)
  }
  const maximum = {
    services: Array.from({ length: 64 }, (_, i) => ({ ...service, id: `notes-${i}` })),
    tools: Array.from({ length: 64 }, (_, i) => ({ ...tool, id: `lookup-${i}` })),
  }
  bridge.send(report(maximum))
  const second = await client.waitFor((f) => f.kind === 'box_integrations' && f !== first)
  assert.deepEqual(second, { ...first, reported_at: second.reported_at, ...maximum })
  bridge.send(report(empty))
  const third = await client.waitFor((f) => f.kind === 'box_integrations' && f !== first && f !== second)
  assert.deepEqual(third, { ...first, reported_at: third.reported_at, ...empty })
  assert.deepEqual(await get(), { device_id: box.deviceId, name: 'box-a', reported_at: third.reported_at, ...empty })
  assert.equal(liveFrames(client).length, 3)
})

test('identical sanitized reports only refresh the receipt time once a minute and stay quiet', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  const bridge = await connect(t, s, box.token)
  const client = await connect(t, s, phone.token)
  let receipt = 1700000000000
  assert.equal(storeBoxIntegrations(s.db, alice.id, box.deviceId, lists, receipt), true)
  const read = () => s.db.prepare('SELECT report, reported_at FROM box_integrations WHERE device_id=?').get(box.deviceId)
  const before = read()
  assert.equal(storeBoxIntegrations(s.db, alice.id, box.deviceId, lists, receipt + 59_999), false)
  assert.deepEqual(read(), before)
  assert.equal(storeBoxIntegrations(s.db, alice.id, box.deviceId, lists, receipt + 60_000), false)
  assert.deepEqual(read(), { ...before, reported_at: receipt + 60_000 })

  const repeat = report({ ...lists, services: [{ ...service, extra: true }] })
  bridge.send(repeat)
  assert.equal((await sendForRefusal(bridge, { op: 'integrations_report' })).code, 'bad_request')
  receipt = read().reported_at
  assert.ok(receipt > before.reported_at + 60_000)
  bridge.send(repeat)
  assert.equal((await sendForRefusal(bridge, { op: 'integrations_report' })).code, 'bad_request')
  assert.equal(read().reported_at, receipt)
  assert.equal((await sendForRefusal(client, { op: 'integrations_report' })).code, 'forbidden')
  assert.deepEqual(liveFrames(client), [])
})

test('revoking, signing out, and deleting the account remove reports', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  const bridge = await connect(t, s, box.token)
  const client = await connect(t, s, phone.token)
  bridge.send(report(lists))
  await client.waitFor((f) => f.kind === 'box_integrations')
  assert.deepEqual(await s.http(`/devices/${box.deviceId}/revoke`, { method: 'POST', token: phone.token }), { status: 200, json: { ok: true } })
  const count = () => s.db.prepare('SELECT count(*) AS n FROM box_integrations').get().n
  assert.equal(count(), 0)
  assert.deepEqual((await s.http('/box-integrations', { token: phone.token })).json.boxes, [])

  const signedOut = createAgent(s.db, alice.id, 'box-b')
  assert.equal(storeBoxIntegrations(s.db, alice.id, signedOut.deviceId, lists, Date.now()), true)
  assert.equal(signOutOwnedDevice(s.db, alice.id, signedOut.deviceId), true)
  assert.equal(count(), 0)

  const bob = await createUser(s.db, 'bob', 'pw')
  const other = createAgent(s.db, bob.id, 'box-c')
  assert.equal(storeBoxIntegrations(s.db, bob.id, other.deviceId, lists, Date.now()), true)
  s.db.transaction(() => {
    s.db.prepare('DELETE FROM devices WHERE user_id=?').run(bob.id)
    s.db.prepare('DELETE FROM users WHERE id=?').run(bob.id)
  })()
  assert.equal(count(), 0)
})

test('reports use the shared WebSocket frame size limit', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const bridge = await connect(t, s, box.token)
  const closed = once(bridge.ws, 'close')
  bridge.send({ ...report(lists), padding: 'x'.repeat(1024 * 1024) })
  assert.equal((await closed)[0], 1009)
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM box_integrations').get().n, 0)
})

test('a tool without a description is kept, with an empty text', () => {
  const report = { v: 1, services: [], tools: [{ ...tool, description: null }, { ...tool, id: 'other', description: 5 }] }
  assert.deepEqual(sanitizeIntegrationsReport(report).tools, [{ ...tool, description: '' }])
})
