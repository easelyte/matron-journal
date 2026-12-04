import test from 'node:test'
import assert from 'node:assert/strict'
import { getSpawn } from '../src/spawns.js'
import { getParticipant } from '../src/participants.js'
import { append } from '../src/journal.js'
import { needsUserAnswer } from '../src/memory-proposals-http.js'
import { integrationInLineage, WHY_INTEGRATION_LINEAGE, resolveRelayedAsk, originsOf } from '../src/cause-hops.js'
import { fleet, parkSpawn, parkInviteAsk, answer } from './consent-fleet.js'

// An ask with an integration cause anywhere in its lineage is the user's
// alone: the Coordinator's approval is refused, whoever made the ask and
// whatever the user has switched on (src/cause-hops.js integrationInLineage).

const integration = { kind: 'integration', ref: 'item:7@2026-11-02T10:00:00.000Z' }
const decisions = (f) => f.s.db.prepare('SELECT kind, ask_id, decision FROM consent_decisions ORDER BY id').all()
const approve = (f, kind, id) => answer(f, f.coordDev.token, { kind, id, decision: 'approve', reason: 'the session asked' })
const userWords = (f) => {
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'ask', sender: 'user:alice', type: 'text', payload: { body: 'start a helper on opal' } })
  return { kind: 'user_message', ref: `ask:${seq}` }
}
function autoStart(f) {
  f.target.ws.on('message', (d) => {
    const x = JSON.parse(d)
    if (x.kind === 'rpc' && x.request?.method === 'start') {
      f.target.send({ op: 'agent_response', request_id: x.request.request_id, to_device_id: 0, ok: true, result: { convo_id: `child-${x.request.request_id}` } })
    }
  })
}
function refused(r) {
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'integration_ask')
  assert.equal(r.json.why, WHY_INTEGRATION_LINEAGE)
}
const userApprovesSpawn = (f, id) => f.s.http('/agent-spawn/answer', { method: 'POST', token: f.clientToken, body: { request_id: id, decision: 'approve' } })

test('a spawn with an integration cause: the Coordinator is refused, the ask stays, the user can answer', async (t) => {
  const f = await fleet(t)
  autoStart(f)
  const id = await parkSpawn(f, { causes: [integration] })
  refused(await approve(f, 'spawn', id))
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
  assert.equal((await userApprovesSpawn(f, id)).status, 200)
})

test('a spawn whose causes mix an integration with the user\'s own words still goes to the user', async (t) => {
  const f = await fleet(t)
  const id = await parkSpawn(f, { causes: [userWords(f), integration] })
  refused(await approve(f, 'spawn', id))
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
})

test('a spawn with integration further down a spawn_outcome chain goes to the user', async (t) => {
  const f = await fleet(t)
  autoStart(f)
  const first = await parkSpawn(f, { rid: 'q1', causes: [integration] })
  assert.equal((await userApprovesSpawn(f, first)).status, 200)
  await f.asker.waitFor((x) => x.kind === 'spawn' && x.event === 'outcome' && x.request_id === first)
  assert.equal(getSpawn(f.s.db, first).state, 'started')
  const second = await parkSpawn(f, { rid: 'q2', causes: [{ kind: 'spawn_outcome', ref: `spawn:${first}` }] })
  const third = await parkSpawn(f, { rid: 'q3', causes: [userWords(f), { kind: 'spawn_outcome', ref: `spawn:${second}` }] })
  // The second spawn was never approved, so it has no outcome to follow; its own causes still lead on.
  refused(await approve(f, 'spawn', second))
  refused(await approve(f, 'spawn', third))
  assert.deepEqual(decisions(f), [])
})

test('a spawn with no integration anywhere is answered as before', async (t) => {
  const f = await fleet(t)
  autoStart(f)
  const first = await parkSpawn(f, { rid: 'q1', causes: [userWords(f)] })
  assert.equal((await userApprovesSpawn(f, first)).status, 200)
  await f.asker.waitFor((x) => x.kind === 'spawn' && x.event === 'outcome' && x.request_id === first)
  const second = await parkSpawn(f, { rid: 'q2', causes: [{ kind: 'spawn_outcome', ref: `spawn:${first}` }] })
  assert.equal((await approve(f, 'spawn', second)).status, 200)
})

test('a spawn the Coordinator had made by a carry-on whose turn had an integration cause goes to the user', async (t) => {
  const f = await fleet(t)
  f.coord.send({ op: 'session_control', request_id: 'co1', from_convo_id: 'coord', target_convo_id: 'ask', action: 'carry_on', message: 'start a helper on opal', causes: [integration] })
  const req = await f.asker.waitFor((x) => x.kind === 'rpc' && x.request?.method === 'session_control')
  f.asker.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { applied: 'now' } })
  await f.coord.waitFor((x) => x.kind === 'session_control' && x.event === 'result' && x.request_id === 'co1')
  const id = await parkSpawn(f, { causes: [{ kind: 'carry_on', ref: `carry_on:${req.request.params.carry_on_id}` }] })
  refused(await approve(f, 'spawn', id))
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
})

test('a chat ask with an integration cause, mixed with user words, or down a spawn_outcome chain goes to the user', async (t) => {
  const f = await fleet(t)
  autoStart(f)
  const key = `room/${f.targetDev.deviceId}`
  await parkInviteAsk(f, { causes: [integration] })
  refused(await approve(f, 'chat', key))
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  await answer(f, f.coordDev.token, { kind: 'chat', id: key, decision: 'decline', reason: 'not that' })

  await parkInviteAsk(f, { causes: [userWords(f), integration] })
  refused(await approve(f, 'chat', key))
  await answer(f, f.coordDev.token, { kind: 'chat', id: key, decision: 'decline', reason: 'not that' })

  const first = await parkSpawn(f, { rid: 'q1', causes: [integration] })
  assert.equal((await userApprovesSpawn(f, first)).status, 200)
  await f.asker.waitFor((x) => x.kind === 'spawn' && x.event === 'outcome' && x.request_id === first)
  await parkInviteAsk(f, { causes: [{ kind: 'spawn_outcome', ref: `spawn:${first}` }] })
  refused(await approve(f, 'chat', key))
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.deepEqual(decisions(f).filter((d) => d.decision === 'approve'), [])
})

test('a chat ask without an integration cause is answered as before', async (t) => {
  const f = await fleet(t)
  await parkInviteAsk(f, { causes: [userWords(f)] })
  assert.equal((await approve(f, 'chat', `room/${f.targetDev.deviceId}`)).status, 200)
})

test('a memory write with an integration cause waits for the user, mixed with user words or down a spawn_outcome chain', async (t) => {
  const f = await fleet(t)
  const who = { kind: 'agent', userId: f.alice.id, deviceId: f.askerDev.deviceId }
  const say = userWords(f)
  assert.equal(needsUserAnswer(f.s.db, who, { convoId: 'ask', causes: [say] }), null)
  assert.notEqual(needsUserAnswer(f.s.db, who, { convoId: 'ask', causes: [integration] }), null)
  assert.notEqual(needsUserAnswer(f.s.db, who, { convoId: 'ask', causes: [say, integration] }), null)
  const first = await parkSpawn(f, { causes: [integration] })
  assert.notEqual(needsUserAnswer(f.s.db, who, { convoId: 'ask', causes: [say, { kind: 'spawn_outcome', ref: `spawn:${first}` }] }), null)
})

test('integrationInLineage follows spawns, carry-ons and recorded room hops, and stays false for clean lineages', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  assert.equal(integrationInLineage(db, { userId, causes: null }), false)
  assert.equal(integrationInLineage(db, { userId, causes: [userWords(f)] }), false)
  assert.equal(integrationInLineage(db, { userId, causes: [integration] }), true)
  // A spawned session's opening turn leads back to the spawn's causes.
  const id = await parkSpawn(f, { causes: [integration] })
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'other', ref: `spawned:${id}` }] }), true)
  // Another user's spawn is not followed.
  assert.equal(integrationInLineage(db, { userId: userId + 1000, causes: [{ kind: 'other', ref: `spawned:${id}` }] }), false)
  // A recorded Coordinator room message whose turn had an integration cause.
  db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, created_at) VALUES(?,?,?,?,?,1,?,?)")
    .run(userId, 'room:room@5', 'room', 5, 'coord', JSON.stringify([integration]), Date.now())
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:room@3-6' }] }), true)
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:room@6' }] }), false)
})

// A room message another session publishes, with the causes of its turn.
async function publishAs(f, ws, fromConvo, causes, room = 'room') {
  const before = f.s.db.prepare('SELECT MAX(seq) AS m FROM events').get().m ?? 0
  ws.send({ op: 'publish', convo_id: room, type: 'text', payload: { body: 'for the other session' }, from_convo_id: fromConvo, ...(causes ? { causes } : {}) })
  for (let i = 0; i < 50; i++) {
    const row = f.s.db.prepare('SELECT seq FROM events WHERE convo_id=? AND seq>? ORDER BY seq DESC').get(room, before)
    if (row) return row.seq
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('publish did not land')
}
const manyCauses = () => [{ kind: 'user_message', ref: 'ask:1' }, { kind: 'other', ref: 'truncated' }]

test('a truncated cause list (other/truncated) counts as holding an integration, on the ask, on a spawn it cites and on a hop', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  assert.equal(integrationInLineage(db, { userId, causes: manyCauses() }), true)
  const id = await parkSpawn(f, { causes: manyCauses() })
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'spawn_outcome', ref: `spawn:${id}` }] }), true)
  db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, created_at) VALUES(?,?,?,?,?,1,?,?)")
    .run(userId, 'room:room@9', 'room', 9, 'coord', JSON.stringify(manyCauses()), Date.now())
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:room@9' }] }), true)
  // And the Coordinator is refused the ask.
  const ask = await parkSpawn(f, { rid: 'q9', causes: manyCauses() })
  refused(await approve(f, 'spawn', ask))
})

test('a bare room cite follows the room\'s recorded messages over the 48 h before the ask', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  const now = Date.now()
  const row = (seq, at, integ) => db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, origins, causes, integration, created_at) VALUES(?,?,?,?,?,0,NULL,NULL,?,?)")
    .run(userId, `room:room@${seq}`, 'room', seq, 'ask', integ, at)
  const bare = [{ kind: 'room_message', ref: 'room:room' }]
  assert.equal(integrationInLineage(db, { userId, causes: bare, createdAt: now }), false)
  row(3, now - 49 * 3600 * 1000, 1) // too old
  row(4, now + 3600 * 1000, 1) // after the ask
  assert.equal(integrationInLineage(db, { userId, causes: bare, createdAt: now }), false)
  row(5, now - 3600 * 1000, 1)
  assert.equal(integrationInLineage(db, { userId, causes: bare, createdAt: now }), true)
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:other' }], createdAt: now }), false)
  // Through the consent path: a spawn citing the bare room is the user's.
  const id = await parkSpawn(f, { causes: bare })
  refused(await approve(f, 'spawn', id))
})

test('an unrecorded-to-the-Coordinator room message from a session that took an integration tap: the ask citing it goes to the user, relay rules unchanged', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  // The asker's session ("ask") posts in its room on an integration cause; the Coordinator never reached it.
  const bad = await publishAs(f, f.asker, 'ask', [integration])
  const marker = db.prepare('SELECT coordinator, origins, integration FROM cause_hops WHERE key=?').get(`room:room@${bad}`)
  assert.deepEqual({ ...marker }, { coordinator: 0, origins: null, integration: 1 })
  const clean = await publishAs(f, f.asker, 'ask', [userWords(f)])
  assert.equal(db.prepare('SELECT 1 FROM cause_hops WHERE key=?').get(`room:room@${clean}`), undefined)
  const id = await parkSpawn(f, { rid: 'q1', causes: [{ kind: 'room_message', ref: `room:room@${bad}` }] })
  refused(await approve(f, 'spawn', id))
  assert.equal(getSpawn(db, id).state, 'awaiting_user')
  // The marker is no relay hop: the ask is not relayed, and the walks skip it.
  const relay = resolveRelayedAsk(db, { who: { userId: f.alice.id }, userId: f.alice.id, causes: [{ kind: 'room_message', ref: `room:room@${bad}` }], createdAt: Date.now(), fromConvoId: 'ask' })
  assert.deepEqual(relay, { relayed: false })
  assert.deepEqual(originsOf(db, { userId: f.alice.id, convoId: 'ask', causes: [{ kind: 'room_message', ref: 'room:room' }], at: Date.now() }), [])
})

test('a clean room-message lineage is still approved', async (t) => {
  const f = await fleet(t)
  autoStart(f)
  const seq = await publishAs(f, f.asker, 'ask', [userWords(f)])
  const id = await parkSpawn(f, { causes: [{ kind: 'room_message', ref: `room:room@${seq}` }, { kind: 'room_message', ref: 'room:room' }] })
  assert.equal((await approve(f, 'spawn', id)).status, 200)
})

test('the lookup budget counts every hop and spawn followed, not only the ask\'s own causes', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  // A chain of spawns, each citing the next: past the budget it cannot be ruled clean.
  let prev = null
  for (let i = 0; i < 70; i++) {
    const causes = prev ? [{ kind: 'spawn_outcome', ref: `spawn:${prev}` }] : [userWords(f)]
    db.prepare("INSERT INTO agent_spawn_requests(id, user_id, from_device_id, from_convo_id, target_device_id, workdir, task, state, causes, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(`chain${i}`, userId, f.askerDev.deviceId, 'ask', f.targetDev.deviceId, '/w', 't', 'started', JSON.stringify(causes), Date.now())
    prev = `chain${i}`
  }
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'spawn_outcome', ref: `spawn:${prev}` }] }), true)
  // A short clean chain stays clean.
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'spawn_outcome', ref: 'spawn:chain1' }] }), false)
})

test('with own-session chats on, an integration-caused chat ask is still 403 integration_ask', async (t) => {
  const f = await fleet(t, { ownSessionChats: true })
  const key = `room/${f.targetDev.deviceId}`
  await parkInviteAsk(f, { causes: [integration] })
  refused(await approve(f, 'chat', key))
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
  await answer(f, f.coordDev.token, { kind: 'chat', id: key, decision: 'decline', reason: 'not that' })
  await parkInviteAsk(f, { causes: [userWords(f), integration] })
  refused(await approve(f, 'chat', key))
  await answer(f, f.coordDev.token, { kind: 'chat', id: key, decision: 'decline', reason: 'not that' })
  // Without one the setting still approves it.
  await parkInviteAsk(f, { causes: [userWords(f)] })
  assert.equal((await approve(f, 'chat', key)).status, 200)
  assert.equal(decisions(f).at(-1).decision, 'approve')
})
