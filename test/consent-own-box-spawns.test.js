import test from 'node:test'
import assert from 'node:assert/strict'
import { getSpawn } from '../src/spawns.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { setDeviceConsentUserOnly } from '../src/db.js'
import { coordinatorApprovalsSince } from '../src/consent.js'
import { ownBoxSpawn } from '../src/consent-own-ask.js'
import { fleet, parkSpawn, answer, settle } from './consent-fleet.js'

// MATRON_COORDINATOR_OWN_BOX_SPAWNS: the Coordinator may approve a spawn
// onto the user's own boxes without tracing its causes, whoever asked and
// whatever started the ask (src/consent-own-ask.js ownBoxSpawn). The hard
// checks and the ordinary daily cap stay.

const WINDOW = 24 * 60 * 60 * 1000
const roomMessage = [{ kind: 'room_message', ref: 'room:elsewhere' }]
const integration = { kind: 'integration', ref: 'item:7@2026-11-02T10:00:00.000Z' }
const decisions = (f) => f.s.db.prepare('SELECT kind, ask_id, decision, cause_kind, cause_ref FROM consent_decisions ORDER BY id').all()
const approve = (f, id) => answer(f, f.coordDev.token, { kind: 'spawn', id, decision: 'approve', reason: 'own box' })
const ownSpawn = (f, rid, causes = roomMessage) => parkSpawn(f, { rid, from: 'coord', ws: f.coord, causes })
function autoStart(f) {
  f.target.ws.on('message', (d) => {
    const x = JSON.parse(d)
    if (x.kind === 'rpc' && x.request?.method === 'start') {
      f.target.send({ op: 'agent_response', request_id: x.request.request_id, to_device_id: 0, ok: true, result: { convo_id: `child-${x.request.request_id}` } })
    }
  })
}
const outcome = (f, id) => f.coord.waitFor((x) => x.kind === 'spawn' && x.event === 'outcome' && x.request_id === id)

test('off by default: the Coordinator\'s own spawn on a room message is refused', async (t) => {
  const f = await fleet(t)
  const id = await ownSpawn(f, 'q1')
  const r = await approve(f, id)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
})

test('on: the same ask is approved and the row names the setting', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  autoStart(f)
  const id = await ownSpawn(f, 'q1')
  const r = await approve(f, id)
  assert.equal(r.status, 200)
  await outcome(f, id)
  assert.deepEqual(decisions(f), [{ kind: 'spawn', ask_id: id, decision: 'approve', cause_kind: 'setting', cause_ref: 'own_box_spawns' }])
})

test('on: a spawn another session asked on a Coordinator room message is approved', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  autoStart(f)
  const id = await parkSpawn(f, { causes: roomMessage })
  assert.equal((await approve(f, id)).status, 200)
  await f.asker.waitFor((x) => x.kind === 'spawn' && x.event === 'outcome' && x.request_id === id)
  assert.deepEqual(decisions(f), [{ kind: 'spawn', ask_id: id, decision: 'approve', cause_kind: 'setting', cause_ref: 'own_box_spawns' }])
})

test('on: a user-only target is still 403 user_only', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1')
  setDeviceConsentUserOnly(f.s.db, f.targetDev.deviceId, true)
  const r = await approve(f, id)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'user_only')
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
})

test('on: an offline target is still 409 target_offline', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1')
  f.target.close()
  await settle()
  const r = await approve(f, id)
  assert.equal(r.status, 409)
  assert.equal(r.json.detail, 'target_offline')
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
})

test('on: an integration in the lineage is still refused', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1', [integration])
  const r = await approve(f, id)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'integration_ask')
  assert.deepEqual(decisions(f), [])
})

test('on: the ordinary daily cap applies and these approvals count in it', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true, consentDailyCap: 1 })
  autoStart(f)
  const a = await ownSpawn(f, 'q1')
  const b = await ownSpawn(f, 'q2')
  assert.equal((await approve(f, a)).status, 200)
  await outcome(f, a)
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW), 1)
  const r = await approve(f, b)
  assert.equal(r.status, 409)
  assert.equal(r.json.detail, 'daily_cap')
  assert.equal(getSpawn(f.s.db, b).state, 'awaiting_user')
})

test('on: a decline is unaffected', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1')
  const r = await answer(f, f.coordDev.token, { kind: 'spawn', id, decision: 'decline', reason: 'no' })
  assert.equal(r.status, 200)
  assert.notEqual(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.deepEqual(decisions(f).map((d) => [d.decision, d.cause_kind]), [['decline', null]])
})

test('on: a foreign or private box, or a foreign conversation, falls through to the cause check', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const bobDev = createAgent(f.s.db, bob.id, 'box-b')
  upsertConversation(f.s.db, { id: 'bobs', ownerUserId: bob.id, title: 'Bobs', agentDeviceId: bobDev.deviceId })
  const id = await ownSpawn(f, 'q1')
  const who = { userId: f.alice.id, deviceId: f.coordDev.deviceId }
  const row = () => getSpawn(f.s.db, id)
  assert.equal(ownBoxSpawn(f.s.db, who, row()), true)
  const tweak = (sql, args, undo) => {
    f.s.db.prepare(sql).run(...args)
    const got = ownBoxSpawn(f.s.db, who, row())
    f.s.db.prepare(undo.sql).run(...undo.args)
    return got
  }
  assert.equal(tweak('UPDATE devices SET user_id=? WHERE id=?', [bob.id, f.targetDev.deviceId], { sql: 'UPDATE devices SET user_id=? WHERE id=?', args: [f.alice.id, f.targetDev.deviceId] }), false, 'foreign target')
  assert.equal(tweak('UPDATE devices SET private=1 WHERE id=?', [f.targetDev.deviceId], { sql: 'UPDATE devices SET private=0 WHERE id=?', args: [f.targetDev.deviceId] }), false, 'private target')
  assert.equal(tweak('UPDATE agent_spawn_requests SET from_device_id=? WHERE id=?', [bobDev.deviceId, id], { sql: 'UPDATE agent_spawn_requests SET from_device_id=? WHERE id=?', args: [f.coordDev.deviceId, id] }), false, 'foreign asking box')
  assert.equal(tweak('UPDATE agent_spawn_requests SET from_convo_id=? WHERE id=?', ['bobs', id], { sql: 'UPDATE agent_spawn_requests SET from_convo_id=? WHERE id=?', args: ['coord', id] }), false, 'foreign asking conversation')
  assert.equal(tweak('UPDATE devices SET consent_user_only=1 WHERE id=?', [f.coordDev.deviceId], { sql: 'UPDATE devices SET consent_user_only=0 WHERE id=?', args: [f.coordDev.deviceId] }), false, 'user-only asking box')
  assert.equal(tweak('UPDATE devices SET protected=1 WHERE id=?', [f.targetDev.deviceId], { sql: 'UPDATE devices SET protected=0 WHERE id=?', args: [f.targetDev.deviceId] }), false, 'protected target')
  assert.equal(tweak('UPDATE devices SET private=1 WHERE id=?', [f.coordDev.deviceId], { sql: 'UPDATE devices SET private=0 WHERE id=?', args: [f.coordDev.deviceId] }), false, 'private asking box')
  assert.equal(tweak("UPDATE agent_spawn_requests SET state='approved' WHERE id=?", [id], { sql: "UPDATE agent_spawn_requests SET state='awaiting_user' WHERE id=?", args: [id] }), false, 'not awaiting')
  assert.equal(ownBoxSpawn(f.s.db, who, row()), true)
  // A private target: the ordinary Coordinator never sees the ask at all.
  f.s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(f.targetDev.deviceId)
  assert.equal((await approve(f, id)).status, 404)
})
