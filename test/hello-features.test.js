// An agent's hello may carry `features`: stored per device, replaced on every
// hello, cleared when absent, ignored when malformed or from a client.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { parseFeatures, deviceFeatures } from '../src/db.js'

test('parseFeatures: arrays of short [a-z0-9_] strings only', () => {
  assert.deepEqual(parseFeatures(['integration_framing']), ['integration_framing'])
  assert.deepEqual(parseFeatures([]), [])
  assert.equal(parseFeatures(undefined), null)
  assert.equal(parseFeatures('integration_framing'), null)
  assert.equal(parseFeatures(['Bad-Name']), null)
  assert.equal(parseFeatures([1]), null)
  assert.equal(parseFeatures(['a'.repeat(65)]), null)
  assert.deepEqual(parseFeatures(['a'.repeat(64)]), ['a'.repeat(64)])
  assert.equal(parseFeatures(Array.from({ length: 17 }, (_, i) => `f${i}`)), null)
  assert.equal(parseFeatures(Array.from({ length: 16 }, (_, i) => `f${i}`)).length, 16)
})

test('hello features: stored, replaced, cleared; bad input ignored; clients ignored', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw-alice-123456!')
  const box = createAgent(s.db, alice.id, 'box-a')
  const hello = async (token, hello) => {
    const w = await makeWsClient(s.base, { token, cursor: null, hello })
    await w.waitFor((f) => f.op === 'hello_ok')
    return w
  }
  const feats = () => deviceFeatures(s.db, box.deviceId)
  let w = await hello(box.token, { features: ['integration_framing', 'docs'] })
  assert.deepEqual(feats(), ['integration_framing', 'docs'])
  assert.deepEqual(w.frames.find((f) => f.op === 'hello_ok').features, { integrations_v1: true, docs: true })
  w.close()
  w = await hello(box.token, { features: ['other_thing'] })
  assert.deepEqual(feats(), ['other_thing'], 'replaced')
  assert.deepEqual(w.frames.find((f) => f.op === 'hello_ok').features, { integrations_v1: true })
  w.close()
  w = await hello(box.token, { features: 'nope' })
  assert.equal(feats(), null, 'malformed is ignored and leaves none stored')
  w.close()
  w = await hello(box.token, { features: ['integration_framing'] })
  w.close()
  w = await hello(box.token, {})
  assert.equal(feats(), null, 'absent clears')
  w.close()
  const phone = createClientDevice(s.db, alice.id, 'phone')
  w = await hello(phone.token, { features: ['integration_framing', 'project_suggestions_v1', 'chat_labels_v1', 'project_emoji_v1'] })
  assert.equal(deviceFeatures(s.db, phone.deviceId), null, 'client ignored')
  assert.deepEqual(w.frames.find((f) => f.op === 'hello_ok').features, { integrations_v1: true, project_suggestions_v1: true, chat_labels_v1: true, project_emoji_v1: true })
  w.close()
})
