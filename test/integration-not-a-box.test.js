import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { insertIntegration } from '../src/integrations.js'

// An integration is a device of its own kind, never a box: every box list
// selects kind = 'agent', and the two routes that list every device leave
// integrations out explicitly (they get their own list).

async function fleet(t) {
  const s = await startTestServer({ spawnFoldersTimeoutMs: 200 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const boxA = createAgent(s.db, alice.id, 'box-a')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'phone' } })
  const integ = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  return { s, alice, boxA, clientToken: login.json.token, integ }
}

test('an integration is absent from /roster, /devices, /metrics and the snapshot agents', async (t) => {
  const { s, boxA, clientToken, integ } = await fleet(t)
  const ids = (list) => list.map((d) => d.device_id)
  for (const token of [clientToken, boxA.token]) {
    const roster = await s.http('/roster', { token })
    assert.equal(roster.status, 200)
    assert.ok(ids(roster.json.agents).includes(boxA.deviceId))
    assert.equal(ids(roster.json.agents).includes(integ.deviceId), false)
    const snap = await s.http('/snapshot', { token })
    assert.equal(snap.status, 200)
    assert.ok(ids(snap.json.agents).includes(boxA.deviceId))
    assert.equal(ids(snap.json.agents).includes(integ.deviceId), false)
    const metrics = await s.http('/metrics', { token })
    assert.equal(metrics.status, 200)
    assert.ok(ids(metrics.json.user.devices).includes(boxA.deviceId))
    assert.equal(ids(metrics.json.user.devices).includes(integ.deviceId), false)
  }
  const devs = await s.http('/devices', { token: clientToken })
  assert.equal(devs.status, 200)
  assert.ok(ids(devs.json.devices).includes(boxA.deviceId))
  assert.equal(ids(devs.json.devices).includes(integ.deviceId), false)
  assert.equal(devs.json.devices.some((d) => d.kind === 'integration'), false)
})

test('an integration is not a spawn target', async (t) => {
  const { s, boxA, integ } = await fleet(t)
  const box = await makeWsClient(s.base, { token: boxA.token, cursor: null })
  t.after(() => box.close())
  await box.waitFor((f) => f.op === 'hello_ok')
  box.waitFor((x) => x.kind === 'rpc' && x.request?.method === 'recent_folders').then((req) => {
    box.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [] } })
  }).catch(() => {})
  box.send({ op: 'spawn_targets', request_id: 't1' })
  const reply = await box.waitFor((x) => x.kind === 'spawn' && x.event === 'targets')
  const ids = reply.boxes.map((b) => b.device_id)
  assert.ok(ids.includes(boxA.deviceId))
  assert.equal(ids.includes(integ.deviceId), false)
})
