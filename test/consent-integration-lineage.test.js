import test from 'node:test'
import assert from 'node:assert/strict'
import { getSpawn } from '../src/spawns.js'
import { getParticipant } from '../src/participants.js'
import { append, upsertConversation } from '../src/journal.js'
import { needsUserAnswer } from '../src/memory-proposals-http.js'
import { integrationInLineage, WHY_INTEGRATION_LINEAGE, resolveRelayedAsk, originsOf, recordRoomPublish, backfillLineageFlags } from '../src/cause-hops.js'
import { fleet, parkSpawn, parkInviteAsk, answer } from './consent-fleet.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db.js'
import { createAgent, createUser } from '../src/auth.js'
import { createItem } from '../src/items.js'
import { adoptDevice } from '../src/integration-manage.js'
import { setIntegrationsEnabled } from '../src/integration-api.js'
import { answerSpawnAsk, answerChatAsk } from '../src/consent-answer.js'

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
// An integration on the journal (any user's): only then can a lineage the
// journal cannot read in full hide one.
const haveIntegration = (f) => f.s.db.prepare("INSERT INTO devices(user_id, kind, name, token_hash, created_at) VALUES(?, 'integration', 'ci', ?, ?)")
  .run(f.alice.id, `integ-${Math.random()}`, Date.now())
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
  haveIntegration(f)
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
  haveIntegration(f)
  const db = f.s.db
  const userId = f.alice.id
  // A short, branching tree of spawns: each cites three others, five levels
  // deep (121 spawns). Its depth stays under the depth limit, so only the
  // lookup count can stop the walk; past the budget it cannot be ruled clean.
  const FAN = 3
  const LEVELS = 5
  const total = (FAN ** LEVELS - 1) / (FAN - 1)
  const firstLeaf = (FAN ** (LEVELS - 1) - 1) / (FAN - 1)
  const insert = db.prepare("INSERT INTO agent_spawn_requests(id, user_id, from_device_id, from_convo_id, target_device_id, workdir, task, state, causes, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
  for (let n = 0; n < total; n++) {
    const causes = n >= firstLeaf
      ? [userWords(f)]
      : Array.from({ length: FAN }, (_, k) => ({ kind: 'spawn_outcome', ref: `spawn:tree${FAN * n + 1 + k}` }))
    insert.run(`tree${n}`, userId, f.askerDev.deviceId, 'ask', f.targetDev.deviceId, '/w', 't', 'started', JSON.stringify(causes), Date.now())
  }
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'spawn_outcome', ref: 'spawn:tree0' }] }), true)
  // A subtree under the budget (40 spawns) stays clean.
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'spawn_outcome', ref: 'spawn:tree1' }] }), false)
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
  // Without one the setting approves it, as it is made.
  await parkInviteAsk(f, { causes: [userWords(f)] })
  assert.notEqual(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.equal(decisions(f).at(-1).decision, 'approve')
})

test('on a journal that never had an integration, a list it cannot read in full or a lineage it cannot follow to the end is no integration; an integration cause still is', async (t) => {
  const f = await fleet(t)
  autoStart(f)
  const db = f.s.db
  const userId = f.alice.id
  assert.equal(integrationInLineage(db, { userId, causes: manyCauses() }), false)
  assert.equal(integrationInLineage(db, { userId, causes: [integration] }), true)
  // Past the lookup budget.
  let prev = null
  for (let i = 0; i < 70; i++) {
    const causes = prev ? [{ kind: 'spawn_outcome', ref: `spawn:${prev}` }] : [userWords(f)]
    db.prepare("INSERT INTO agent_spawn_requests(id, user_id, from_device_id, from_convo_id, target_device_id, workdir, task, state, causes, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(`chain${i}`, userId, f.askerDev.deviceId, 'ask', f.targetDev.deviceId, '/w', 't', 'started', JSON.stringify(causes), Date.now())
    prev = `chain${i}`
  }
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'spawn_outcome', ref: `spawn:${prev}` }] }), false)
  // An unreadable publish leaves no integration mark.
  const msg = { from_convo_id: 'coord', causes: [{ kind: 'from_the_future', ref: 'x:1' }] }
  assert.equal(recordRoomPublish(db, { userId, deviceId: f.coordDev.deviceId, roomId: 'room', seq: 900, msg }), true)
  assert.equal(db.prepare("SELECT integration FROM cause_hops WHERE key='room:room@900'").get().integration, 0)
  // And the Coordinator may approve a spawn whose cause list was cut short.
  const id = await parkSpawn(f, { causes: manyCauses() })
  const r = await approve(f, 'spawn', id)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  // Once an integration exists, the same lineage is the user's.
  haveIntegration(f)
  assert.equal(integrationInLineage(db, { userId, causes: manyCauses() }), true)
})

// Recorded hops of a busy room, each checked when it was recorded.
function busyRoom(db, userId, n, now = Date.now()) {
  const ins = db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, integration, lineage_checked, created_at) VALUES(?,?,?,?,?,1,?,0,1,?)")
  for (let i = 1; i <= n; i++) {
    ins.run(userId, `room:busy@${i}`, 'busy', i, 'coord', JSON.stringify([{ kind: 'room_message', ref: 'room:busy' }]), now - (n - i) * 1000)
  }
}

test('a bare cite of a busy room reads its checked hops by their flags: neither the lookup budget nor the span cap turns it into an integration', async (t) => {
  const f = await fleet(t)
  haveIntegration(f)
  const db = f.s.db
  const userId = f.alice.id
  const bare = [{ kind: 'room_message', ref: 'room:busy' }]
  busyRoom(db, userId, 250)
  assert.equal(integrationInLineage(db, { userId, causes: bare, createdAt: Date.now() + 1 }), false)
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:busy@1-250' }] }), false)
  db.prepare("UPDATE cause_hops SET integration=1 WHERE key='room:busy@120'").run()
  assert.equal(integrationInLineage(db, { userId, causes: bare, createdAt: Date.now() + 1 }), true)
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:busy@119-121' }] }), true)
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:busy@200' }] }), false)
  // More than the cap of UNCHECKED rows still cannot be ruled clean.
  db.prepare('UPDATE cause_hops SET integration=0, lineage_checked=0').run()
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:busy@1-250' }] }), true)
})

test('a Coordinator hop records its lineage when it is published, and a scan trusts the record', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  const coordPublish = (seq, causes) => recordRoomPublish(db, { userId, deviceId: f.coordDev.deviceId, roomId: 'room', seq, msg: { from_convo_id: 'coord', causes } })
  assert.equal(coordPublish(11, [integration]), true)
  assert.equal(coordPublish(12, [{ kind: 'room_message', ref: 'room:room@11' }]), true)
  assert.equal(coordPublish(13, [userWords(f)]), true)
  const row = (seq) => ({ ...db.prepare('SELECT integration, lineage_checked FROM cause_hops WHERE key=?').get(`room:room@${seq}`) })
  assert.deepEqual(row(11), { integration: 1, lineage_checked: 1 })
  assert.deepEqual(row(12), { integration: 1, lineage_checked: 1 })
  assert.deepEqual(row(13), { integration: 0, lineage_checked: 1 })
  // The record is the answer: its causes are not walked again.
  db.prepare("UPDATE cause_hops SET causes=? WHERE key='room:room@13'").run(JSON.stringify([integration]))
  assert.equal(integrationInLineage(db, { userId, causes: [{ kind: 'room_message', ref: 'room:room@13' }] }), false)
})

test('backfillLineageFlags clears the marks a scan left when it ran out of lookups, and keeps the real ones', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  const now = Date.now()
  // A busy room of hops recorded before hops kept their answer, then a hop
  // citing it bare that a run-out scan marked, and the mark copied on. The
  // room takes this test's `now`: a clock reading of its own can put its last
  // hop in the same millisecond as the marked one, which then taints it.
  busyRoom(db, userId, 100, now)
  db.prepare('UPDATE cause_hops SET lineage_checked=0').run()
  const ins = db.prepare('INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, origins, causes, integration, created_at) VALUES(?,?,?,?,?,?,?,?,1,?)')
  ins.run(userId, 'room:busy@101', 'busy', 101, 'coord', 1, null, JSON.stringify([{ kind: 'room_message', ref: 'room:busy' }]), now + 1)
  ins.run(userId, 'room:other@1', 'other', 1, 'ask', 0, null, JSON.stringify([{ kind: 'room_message', ref: 'room:busy@101' }]), now + 2)
  ins.run(userId, 'room:other@2', 'other', 2, 'ask', 0, '["?"]', JSON.stringify([{ kind: 'room_message', ref: 'room:busy@101' }]), now + 3)
  // A real one: a hop whose turn had an integration cause.
  ins.run(userId, 'room:other@3', 'other', 3, 'ask', 0, null, JSON.stringify([integration]), now + 4)
  const r = backfillLineageFlags(db)
  assert.deepEqual(r, { checked: 103, cleared: 3, deleted: 1 })
  const flag = (key) => db.prepare('SELECT integration, lineage_checked FROM cause_hops WHERE key=?').get(key)
  assert.deepEqual({ ...flag('room:busy@101') }, { integration: 0, lineage_checked: 1 })
  assert.equal(flag('room:other@1'), undefined) // a clean marker row is not kept
  assert.deepEqual({ ...flag('room:other@2') }, { integration: 0, lineage_checked: 1 })
  assert.deepEqual({ ...flag('room:other@3') }, { integration: 1, lineage_checked: 1 })
})

test('adopting an agent device as an integration works the stored answers out again', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  // A script on an ordinary agent device files an item; the Coordinator's turn answers it and posts in a room.
  const script = createAgent(db, userId, 'script-box')
  const { item } = createItem(db, { userId, kind: 'question', title: 'q', body: 'b', originConvoId: 'coord', originDeviceId: script.deviceId, createdBy: 'agent' })
  const reply = { kind: 'item_reply', ref: `item:${item.num}@2026-11-02T10:00:00.000Z` }
  assert.equal(recordRoomPublish(db, { userId, deviceId: f.coordDev.deviceId, roomId: 'room', seq: 31, msg: { from_convo_id: 'coord', causes: [reply] } }), true)
  // And a Coordinator turn whose list could not be read.
  assert.equal(recordRoomPublish(db, { userId, deviceId: f.coordDev.deviceId, roomId: 'room', seq: 32, msg: { from_convo_id: 'coord', causes: [{ kind: 'from_the_future', ref: 'x:1' }] } }), true)
  const cite = (seq) => [{ kind: 'room_message', ref: `room:room@${seq}` }]
  assert.equal(integrationInLineage(db, { userId, causes: cite(31) }), false)
  assert.equal(integrationInLineage(db, { userId, causes: cite(32) }), false)
  setIntegrationsEnabled(db, true)
  adoptDevice({ db }, script.deviceId, { slug: 'script' })
  assert.equal(integrationInLineage(db, { userId, causes: cite(31) }), true)
  assert.equal(integrationInLineage(db, { userId, causes: cite(32) }), true)
})

test('with no integration, a span past the unchecked-row cap is no integration and the scan goes on to the other causes', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  busyRoom(db, userId, 250)
  db.prepare('UPDATE cause_hops SET lineage_checked=0').run()
  const wide = { kind: 'room_message', ref: 'room:busy@1-250' }
  assert.equal(integrationInLineage(db, { userId, causes: [wide] }), false)
  assert.equal(integrationInLineage(db, { userId, causes: [wide, integration] }), true)
})

test('an unreadable list that names an integration outright is flagged even with no integration on the journal', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  const msg = (from) => ({ from_convo_id: from, causes: [integration, { kind: 'from_the_future', ref: 'x:1' }] })
  assert.equal(recordRoomPublish(db, { userId, deviceId: f.coordDev.deviceId, roomId: 'room', seq: 41, msg: msg('coord') }), true)
  assert.equal(recordRoomPublish(db, { userId, deviceId: f.askerDev.deviceId, roomId: 'room', seq: 42, msg: msg('ask') }), true)
  for (const seq of [41, 42]) assert.equal(db.prepare('SELECT integration FROM cause_hops WHERE key=?').get(`room:room@${seq}`).integration, 1)
})

test('opening a database whose hops predate lineage_checked adds the column and works every hop out again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lineage-'))
  const file = path.join(dir, 'j.db')
  let db = openDb(file)
  db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, integration, created_at) VALUES(1, 'room:r@1', 'r', 1, 'c', 1, ?, 1, ?)")
    .run(JSON.stringify([{ kind: 'room_message', ref: 'room:r' }]), Date.now())
  db.exec('ALTER TABLE cause_hops DROP COLUMN lineage_checked')
  db.close()
  db = openDb(file)
  assert.deepEqual({ ...db.prepare("SELECT integration, lineage_checked FROM cause_hops WHERE key='room:r@1'").get() }, { integration: 0, lineage_checked: 1 })
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an idem room cite follows the one message it names; an unknown idem reads as the bare cite', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  const now = Date.now()
  // A convo on a device, and two messages of a room it published by idem.
  const dev = db.prepare("SELECT agent_device_id AS d FROM conversations WHERE owner_user_id=? AND agent_device_id IS NOT NULL LIMIT 1").get(userId).d
  const convo = db.prepare('SELECT id FROM conversations WHERE owner_user_id=? AND agent_device_id=? LIMIT 1').get(userId, dev).id
  upsertConversation(db, { id: 'idemroom', ownerUserId: userId, title: 'room', agentDeviceId: dev })
  const msg = (idem) => append(db, { userId, convoId: 'idemroom', sender: 'agent:x', type: 'text', payload: { body: 'x' }, idemKey: `agent:${dev}:${idem}` }).seq
  const flagged = msg('flagged-idem-01')
  const clean = msg('clean-idem-0001')
  const row = (seq, integ) => db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, origins, causes, integration, created_at) VALUES(?,?,?,?,?,0,NULL,NULL,?,?)")
    .run(userId, `room:idemroom@${seq}`, 'idemroom', seq, 'ask', integ, now - 1000)
  row(flagged, 1)
  row(clean, 0)
  const cite = (idem) => [{ kind: 'room_message', ref: `room:idemroom#${idem}` }]
  const lin = (causes, convoId) => integrationInLineage(db, { userId, causes, createdAt: now, convoId })
  assert.equal(lin([{ kind: 'room_message', ref: 'room:idemroom' }], convo), true)
  assert.equal(lin(cite('clean-idem-0001'), convo), false)
  assert.equal(lin(cite('flagged-idem-01'), convo), true)
  // Without the citing conversation the idem is tried across the user's devices.
  assert.equal(lin(cite('clean-idem-0001')), false)
  assert.equal(lin(cite('flagged-idem-01')), true)
  // Unknown idem: the bare cite of the room, which holds the flagged row.
  assert.equal(lin(cite('nosuchidem01'), convo), true)
})

test('adopting an agent device as an integration works the stored answers out again', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  // A script on an ordinary agent device files an item; the Coordinator's turn answers it and posts in a room.
  const script = createAgent(db, userId, 'script-box')
  const { item } = createItem(db, { userId, kind: 'question', title: 'q', body: 'b', originConvoId: 'coord', originDeviceId: script.deviceId, createdBy: 'agent' })
  const reply = { kind: 'item_reply', ref: `item:${item.num}@2026-11-02T10:00:00.000Z` }
  assert.equal(recordRoomPublish(db, { userId, deviceId: f.coordDev.deviceId, roomId: 'room', seq: 31, msg: { from_convo_id: 'coord', causes: [reply] } }), true)
  // And a Coordinator turn whose list could not be read.
  assert.equal(recordRoomPublish(db, { userId, deviceId: f.coordDev.deviceId, roomId: 'room', seq: 32, msg: { from_convo_id: 'coord', causes: [{ kind: 'from_the_future', ref: 'x:1' }] } }), true)
  const cite = (seq) => [{ kind: 'room_message', ref: `room:room@${seq}` }]
  assert.equal(integrationInLineage(db, { userId, causes: cite(31) }), false)
  assert.equal(integrationInLineage(db, { userId, causes: cite(32) }), false)
  setIntegrationsEnabled(db, true)
  adoptDevice({ db }, script.deviceId, { slug: 'script' })
  assert.equal(integrationInLineage(db, { userId, causes: cite(31) }), true)
  assert.equal(integrationInLineage(db, { userId, causes: cite(32) }), true)
})

test('adoption only raises stored flags: a flag whose source hop was pruned stands, and no row is deleted', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const userId = f.alice.id
  const now = Date.now()
  const ins = db.prepare('INSERT INTO cause_hops(user_id, key, from_convo_id, to_convo_id, coordinator, causes, integration, lineage_checked, created_at) VALUES(?,?,?,?,?,?,?,1,?)')
  // Carry-on X had an integration cause; carry-on R, ten days later, cites X
  // and was flagged from it. Then X is pruned.
  const x = 'carry_on:co_00000000000000aa'
  const r = 'carry_on:co_00000000000000bb'
  ins.run(userId, x, 'coord', 'ask', 1, JSON.stringify([integration]), 1, now - 20 * 86400000)
  ins.run(userId, r, 'coord', 'ask', 1, JSON.stringify([{ kind: 'carry_on', ref: x }]), 1, now - 10 * 86400000)
  // A clean marker row (no Coordinator, no origins).
  ins.run(userId, 'room:room@40', 'ask', null, 0, JSON.stringify([{ kind: 'user_message', ref: 'ask:1' }]), 0, now - 1000)
  db.prepare('DELETE FROM cause_hops WHERE key=?').run(x)
  const ask = [{ kind: 'carry_on', ref: r }]
  assert.equal(integrationInLineage(db, { userId, causes: ask }), true)
  setIntegrationsEnabled(db, true)
  const script = createAgent(db, userId, 'script-box')
  adoptDevice({ db }, script.deviceId, { slug: 'script' })
  assert.equal(integrationInLineage(db, { userId, causes: ask }), true, 'the flag stands')
  assert.equal(db.prepare('SELECT integration FROM cause_hops WHERE key=?').get(r).integration, 1)
  assert.ok(db.prepare('SELECT 1 FROM cause_hops WHERE key=?').get('room:room@40'), 'the marker row is kept')
})

test('adoption works out again the stored answers of the adopted device\'s user only', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  const bob = await createUser(db, 'bob', 'pw')
  // A hop of each user whose list could not be read (stored as none): the
  // adopted pass counts it as holding an integration.
  const ins = db.prepare("INSERT INTO cause_hops(user_id, key, from_convo_id, coordinator, causes, integration, lineage_checked, created_at) VALUES(?, 'carry_on:co_00000000000000cc', 'coord', 1, NULL, 0, 1, ?)")
  ins.run(f.alice.id, Date.now())
  ins.run(bob.id, Date.now())
  const flagOf = (u) => db.prepare("SELECT integration FROM cause_hops WHERE user_id=? AND key='carry_on:co_00000000000000cc'").get(u).integration
  setIntegrationsEnabled(db, true)
  adoptDevice({ db }, createAgent(db, f.alice.id, 'script-box').deviceId, { slug: 'script' })
  assert.equal(flagOf(f.alice.id), 1)
  assert.equal(flagOf(bob.id), 0, 'another user\'s hops are untouched')
})

test('adoption by a caller that passes no security log still records its event, through the database\'s own', async (t) => {
  const f = await fleet(t)
  const db = f.s.db
  setIntegrationsEnabled(db, true)
  const script = createAgent(db, f.alice.id, 'script-box')
  adoptDevice({ db }, script.deviceId, { slug: 'script' })
  const row = db.prepare("SELECT target, decided_by FROM security_events WHERE event='integration_created'").get()
  assert.deepEqual({ ...row }, { target: `integration:${script.deviceId}:script`, decided_by: 'admin_cli' })
})

test('a spawn or chat ask made by a device since adopted as an integration goes to the user, whatever its causes', async (t) => {
  const f = await fleet(t)
  const spawnId = await parkSpawn(f, { causes: [userWords(f)] })
  await parkInviteAsk(f, { causes: [userWords(f)] })
  // The asking device becomes an integration (adoption's change to its row).
  f.s.db.prepare("UPDATE devices SET kind='integration' WHERE id=?").run(f.askerDev.deviceId)
  refused(await approve(f, 'spawn', spawnId))
  assert.equal(getSpawn(f.s.db, spawnId).state, 'awaiting_user')
  refused(await approve(f, 'chat', `room/${f.targetDev.deviceId}`))
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
})

test('the approval transaction itself refuses a Coordinator approval of an ask whose device is now an integration', async (t) => {
  // The route checks first, but an adoption from another process can commit
  // between that check and the claim: the claim's own transaction checks again.
  const f = await fleet(t)
  const spawnId = await parkSpawn(f, { causes: [userWords(f)] })
  await parkInviteAsk(f, { causes: [userWords(f)] })
  f.s.db.prepare("UPDATE devices SET kind='integration' WHERE id=?").run(f.askerDev.deviceId)
  const ctx = { db: f.s.db, hub: { sendToDevice() {}, sendToClients() {}, broadcast() {} } }
  const decidedBy = { kind: 'coordinator', deviceId: f.coordDev.deviceId, convoId: 'coord', reason: 'ok' }
  const s = answerSpawnAsk(ctx, { userId: f.alice.id, requestId: spawnId, decision: 'approve', decidedBy })
  assert.equal(s.status, 403); assert.equal(s.body.detail, 'integration_ask')
  assert.equal(getSpawn(f.s.db, spawnId).state, 'awaiting_user')
  const c = answerChatAsk(ctx, { userId: f.alice.id, roomId: 'room', targetDeviceId: f.targetDev.deviceId, decision: 'approve', decidedBy })
  assert.equal(c.status, 403); assert.equal(c.body.detail, 'integration_ask')
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
})
