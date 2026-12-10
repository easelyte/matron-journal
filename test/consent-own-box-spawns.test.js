import test from 'node:test'
import assert from 'node:assert/strict'
import { getSpawn } from '../src/spawns.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { inviteParticipant, answerInvite } from '../src/participants.js'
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
// The user's words in the Coordinator's conversation: a cause that checks out.
const userSays = (f, body = 'start a helper on opal') => {
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'coord', sender: 'user:alice', type: 'text', payload: { body } })
  return [{ kind: 'user_message', ref: `coord:${seq}` }]
}
// A spawn another session asked because the Coordinator spoke in a room: the
// Coordinator publishes (on no turn cause) and the asker's spawn cites that
// message, so the ask is genuinely relayed (src/cause-hops.js).
async function parkRelayed(f, rid = 'q1') {
  inviteParticipant(f.s.db, { convoId: 'room', agentDeviceId: f.coordDev.deviceId, initiatorDeviceId: f.askerDev.deviceId, targetConvoId: 'coord', initiatorConvoId: 'ask' })
  answerInvite(f.s.db, { convoId: 'room', agentDeviceId: f.coordDev.deviceId, accept: true })
  const before = f.s.db.prepare('SELECT MAX(seq) AS m FROM events').get().m ?? 0
  f.coord.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body: 'start a helper on opal' }, from_convo_id: 'coord' })
  let seq = null
  for (let i = 0; i < 50 && seq == null; i++) {
    seq = f.s.db.prepare("SELECT seq FROM events WHERE convo_id='room' AND seq>? ORDER BY seq DESC").get(before)?.seq ?? null
    if (seq == null) await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(seq, 'publish landed')
  return parkSpawn(f, { rid, causes: [{ kind: 'room_message', ref: `room:room@${seq}` }] })
}
// A refused approval leaves the ask for the user and writes no approval row.
const stays = (f, id) => {
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
}
const outcome = (f, id) => f.coord.waitFor((x) => x.kind === 'spawn' && x.event === 'outcome' && x.request_id === id)

test('off by default: the Coordinator\'s own spawn on a room message is refused', async (t) => {
  const f = await fleet(t)
  const id = await ownSpawn(f, 'q1')
  const r = await approve(f, id)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
  stays(f, id)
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

test('off: a genuinely relayed spawn (another session, on a Coordinator room message) is refused', async (t) => {
  const f = await fleet(t)
  const id = await parkRelayed(f)
  const r = await approve(f, id)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
  assert.match(r.json.why, /^relayed from the Coordinator/)
  stays(f, id)
})

test('off: an own spawn on the user\'s words still goes through on its normal cause row', async (t) => {
  const f = await fleet(t)
  autoStart(f)
  const said = userSays(f)
  const id = await ownSpawn(f, 'q1', said)
  assert.equal((await approve(f, id)).status, 200)
  await outcome(f, id)
  assert.deepEqual(decisions(f), [{ kind: 'spawn', ask_id: id, decision: 'approve', cause_kind: 'user', cause_ref: said[0].ref }])
})

test('on: a genuinely relayed spawn is approved, and the row names the setting', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  autoStart(f)
  const id = await parkRelayed(f)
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
  stays(f, id)
})

test('on: a user-only asking box is still 403 user_only', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1')
  setDeviceConsentUserOnly(f.s.db, f.coordDev.deviceId, true)
  const r = await approve(f, id)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'user_only')
  stays(f, id)
})

test('on: a protected target is still 403 user_only', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1')
  f.s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(f.targetDev.deviceId)
  const r = await approve(f, id)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'user_only')
  stays(f, id)
})

test('on: a private target is 404 to an ordinary Coordinator', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1')
  f.s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(f.targetDev.deviceId)
  assert.equal((await approve(f, id)).status, 404)
  stays(f, id)
})

test('on: an asking conversation of another user is not approved under the setting', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  autoStart(f)
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const bobDev = createAgent(f.s.db, bob.id, 'box-b')
  upsertConversation(f.s.db, { id: 'bobs', ownerUserId: bob.id, title: 'Bobs', agentDeviceId: bobDev.deviceId })
  const id = await ownSpawn(f, 'q1')
  // Built in the database: the bridge never lets a session name another
  // user's conversation, so the route cannot park such a row.
  f.s.db.prepare('UPDATE agent_spawn_requests SET from_convo_id=? WHERE id=?').run('bobs', id)
  // The ask is then no longer the Coordinator's own and not relayed, so the
  // ordinary path answers it with no cause; it is never the setting's.
  const r = await approve(f, id)
  assert.equal(r.status, 200)
  await outcome(f, id)
  assert.deepEqual(decisions(f), [{ kind: 'spawn', ask_id: id, decision: 'approve', cause_kind: null, cause_ref: null }])
  // The same ask with a cause the journal cannot vouch for, still asked by
  // the Coordinator: refused, so the setting did not widen anything.
  const own = await ownSpawn(f, 'q2')
  f.s.db.prepare('UPDATE agent_spawn_requests SET from_convo_id=? WHERE id=?').run('coord', own)
  assert.equal(ownBoxSpawn(f.s.db, { userId: f.alice.id, deviceId: f.coordDev.deviceId }, { ...getSpawn(f.s.db, own), from_convo_id: 'bobs' }), false)
})

test('on: an offline target is still 409 target_offline', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1')
  f.target.close()
  await settle()
  const r = await approve(f, id)
  assert.equal(r.status, 409)
  assert.equal(r.json.detail, 'target_offline')
  stays(f, id)
})

test('on: an integration in the lineage is still refused', async (t) => {
  const f = await fleet(t, { ownBoxSpawns: true })
  const id = await ownSpawn(f, 'q1', [integration])
  const r = await approve(f, id)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'integration_ask')
  stays(f, id)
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
  assert.equal(decisions(f).length, 1)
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
