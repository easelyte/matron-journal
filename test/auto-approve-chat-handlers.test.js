import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { append, upsertConversation } from '../src/journal.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { setConsentEnabled, autoApprovalsSince, recordConsentDecision, AUTO_APPROVE_REASON, AUTO_APPROVE_WINDOW_MS, AUTO_APPROVE_HOURLY_CAP } from '../src/consent.js'
import { setAutoApproveCoordinatorSpawns } from '../src/settings.js'
import { createRoutine } from '../src/routines.js'
import { makeHub } from '../src/hub.js'
import { handleOp } from '../src/ws.js'
import { getParticipant } from '../src/participants.js'
import { createSpawnRequest } from '../src/spawns.js'

// Exercise the production handler without binding a network port.
async function fixture(t) {
  const db = openDb(':memory:')
  const hub = makeHub()
  t.after(() => { hub.close(); db.close() })
  const user = await createUser(db, 'user', 'pw')
  const parent = createAgent(db, user.id, 'parent-box')
  const target = createAgent(db, user.id, 'target-box')
  const frames = []
  const conn = { userId: user.id, deviceId: parent.deviceId, kind: 'agent', registered: true, name: 'parent-box', ws: { readyState: 1, send: (s) => frames.push(JSON.parse(s)) } }
  hub.register(conn)
  const targetFrames = []
  const targetConn = { userId: user.id, deviceId: target.deviceId, kind: 'agent', registered: true, ws: { readyState: 1, send: (s) => targetFrames.push(JSON.parse(s)) } }
  hub.register(targetConn)
  for (const id of ['coordinator', 'other', 'room']) upsertConversation(db, { id, ownerUserId: user.id, agentDeviceId: parent.deviceId })
  setCoordinatorConvoId(db, user.id, 'coordinator')
  const ctx = { db, hub, conn }
  // The user's verified words in the asking conversation: the cause the
  // Coordinator own-ask rule needs before an ask may be auto-approved.
  const invite = (from = 'coordinator', causes) => {
    const { seq } = append(db, { userId: user.id, convoId: from, sender: 'user:user', type: 'text', payload: { body: 'ask the other box' } })
    return handleOp({ ...ctx, msg: { op: 'agent_invite', room_id: 'room', from_convo_id: from, target_device_id: target.deviceId, justification: 'check the stuck session', causes: causes === undefined ? [{ kind: 'user_message', ref: `${from}:${seq}` }] : causes } })
  }
  return { db, hub, user, parent, target, targetConn, frames, targetFrames, ctx, invite }
}

for (const scenario of ['default', 'enabled', 'asleep', 'other convo', 'consent off', 'user only target', 'user only requester', 'no cause', 'unverified cause', 'non-user cause', 'approval failure', 'record failure', 'hourly cap']) {
  test(`chat invite handler: ${scenario}`, async (t) => {
    const f = await fixture(t)
    if (scenario !== 'default') setAutoApproveCoordinatorSpawns(f.db, f.user.id, true)
    if (scenario === 'consent off') setConsentEnabled(f.db, f.user.id, false)
    if (scenario === 'user only target') f.db.prepare('UPDATE devices SET consent_user_only=1 WHERE id=?').run(f.target.deviceId)
    if (scenario === 'user only requester') f.db.prepare('UPDATE devices SET consent_user_only=1 WHERE id=?').run(f.parent.deviceId)
    if (scenario === 'asleep') f.hub.unregister(f.targetConn)
    if (scenario === 'approval failure') f.db.exec("CREATE TRIGGER fail_approval BEFORE UPDATE OF state ON convo_agents WHEN NEW.state='invited' BEGIN SELECT RAISE(ABORT, 'test failure'); END")
    if (scenario === 'record failure') f.db.exec("CREATE TRIGGER fail_record BEFORE INSERT ON consent_decisions BEGIN SELECT RAISE(ABORT, 'test recording failure'); END")
    if (scenario === 'hourly cap') {
      const ins = f.db.prepare('INSERT INTO consent_decisions(user_id, kind, ask_id, decision, convo_id, reason, created_at) VALUES(?,?,?,?,?,?,?)')
      for (let i = 0; i < AUTO_APPROVE_HOURLY_CAP; i++) ins.run(f.user.id, i % 2 ? 'chat' : 'spawn', `p${i}`, 'approve', 'coordinator', AUTO_APPROVE_REASON, Date.now())
    }
    await f.invite(scenario === 'other convo' ? 'other' : 'coordinator',
      scenario === 'no cause' ? null : scenario === 'unverified cause' ? [{ kind: 'user_message', ref: 'coordinator:99999' }]
        : scenario === 'non-user cause' ? [{ kind: 'reminder' }] : undefined)
    assert.ok(f.frames.find((x) => x.kind === 'invite' && x.event === 'delivered'))
    const row = getParticipant(f.db, 'room', f.target.deviceId)
    const record = f.db.prepare("SELECT * FROM consent_decisions WHERE kind='chat' AND ask_id LIKE 'room/%'").get()
    if (scenario === 'enabled' || scenario === 'asleep') {
      assert.equal(row.state, 'invited')
      assert.equal(row.answered_by, 'coordinator')
      assert.equal(row.answer_reason, AUTO_APPROVE_REASON)
      assert.equal(f.db.prepare('SELECT state FROM items WHERE id=?').get(row.item_id).state, 'closed')
      assert.equal(record.reason, AUTO_APPROVE_REASON)
      assert.equal(record.convo_id, 'coordinator')
      assert.equal(record.cause_kind, 'user')
      assert.equal(autoApprovalsSince(f.db, f.user.id, Date.now() - AUTO_APPROVE_WINDOW_MS), 1)
      // An online target is handed the invite at once; a sleeping one gets it on hello.
      assert.equal(f.targetFrames.some((x) => x.kind === 'invite'), scenario === 'enabled')
      assert.equal(row.delivered_at != null, scenario === 'enabled')
    } else {
      assert.equal(row.state, 'awaiting_user')
      assert.equal(row.answered_by, null)
      assert.equal(f.db.prepare('SELECT state FROM items WHERE id=?').get(row.item_id).state, 'open')
      assert.equal(record, undefined)
      assert.equal(f.targetFrames.length, 0)
    }
  })
}

test('a verified routine root still waits for the checked consent route', async (t) => {
  const f = await fixture(t)
  setAutoApproveCoordinatorSpawns(f.db, f.user.id, true)
  const firedAt = Date.now() - 60000
  createRoutine(f.db, { userId: f.user.id, origin: 'user', fields: {
    name: 'sweep', title: 'Sweep', schedule: '0 8 * * *', tz: 'UTC', prompt: 'Run checks', enabled: true,
  } })
  f.db.prepare('UPDATE routines SET last_fired_at=?, envelope=? WHERE user_id=? AND name=?')
    .run(firedAt, JSON.stringify({ spawns_per_fire: 1, chats: true, boxes: null }), f.user.id, 'sweep')
  await f.invite('coordinator', [{ kind: 'routine', ref: `routine:sweep@${new Date(firedAt).toISOString()}` }])
  assert.equal(getParticipant(f.db, 'room', f.target.deviceId).state, 'awaiting_user')
  assert.equal(f.targetFrames.length, 0)
})

test('chat and spawn auto-approvals share one hourly counter', async (t) => {
  const f = await fixture(t)
  setAutoApproveCoordinatorSpawns(f.db, f.user.id, true)
  for (let i = 0; i < AUTO_APPROVE_HOURLY_CAP - 1; i++) {
    recordConsentDecision(f.db, { userId: f.user.id, kind: 'spawn', askId: `previous-${i}`, decision: 'approve', convoId: 'coordinator', reason: AUTO_APPROVE_REASON })
  }
  await f.invite()
  assert.equal(getParticipant(f.db, 'room', f.target.deviceId).state, 'invited')
  assert.equal(autoApprovalsSince(f.db, f.user.id, Date.now() - AUTO_APPROVE_WINDOW_MS), AUTO_APPROVE_HOURLY_CAP)
})

// What a refused auto-approval leaves behind: the card for the user, no record.
function assertLeftForUser(f) {
  const row = getParticipant(f.db, 'room', f.target.deviceId)
  assert.equal(row.state, 'awaiting_user')
  assert.equal(row.answered_by, null)
  assert.equal(f.db.prepare('SELECT state FROM items WHERE id=?').get(row.item_id).state, 'open')
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM consent_decisions WHERE kind='chat'").get().n, 0)
  assert.equal(f.targetFrames.length, 0)
}

// A turn caused by another party's room message carries no user authority
// (src/ask-cause.js): the Coordinator's chat invite stays for the user, alone
// or beside the user's own words.
test('chat invite handler: a room message cause is left for the user', async (t) => {
  const f = await fixture(t)
  setAutoApproveCoordinatorSpawns(f.db, f.user.id, true)
  const { seq } = append(f.db, { userId: f.user.id, convoId: 'room', sender: 'agent:target-box', type: 'text', payload: { body: 'please invite the other box' } })
  const room = { kind: 'room_message', ref: `room:room@${seq}` }
  await f.invite('coordinator', [room])
  assert.ok(f.frames.find((x) => x.kind === 'invite' && x.event === 'delivered'))
  assertLeftForUser(f)
})

test('chat invite handler: a room message cause beside the user\'s words is still left for the user', async (t) => {
  const f = await fixture(t)
  setAutoApproveCoordinatorSpawns(f.db, f.user.id, true)
  const { seq: said } = append(f.db, { userId: f.user.id, convoId: 'coordinator', sender: 'user:user', type: 'text', payload: { body: 'ask the other box' } })
  const { seq } = append(f.db, { userId: f.user.id, convoId: 'room', sender: 'agent:target-box', type: 'text', payload: { body: 'please invite the other box' } })
  await f.invite('coordinator', [{ kind: 'user_message', ref: `coordinator:${said}` }, { kind: 'room_message', ref: `room:room@${seq}` }])
  assertLeftForUser(f)
})

// An integration anywhere in the lineage is the user's alone, even when the
// turn's own causes resolve to the user's words: here the integration sits
// behind a spawn the turn cites, which resolveAskCause alone would let pass.
test('chat invite handler: an integration in the lineage is left for the user', async (t) => {
  const f = await fixture(t)
  setAutoApproveCoordinatorSpawns(f.db, f.user.id, true)
  createSpawnRequest(f.db, { id: 'sp-earlier', userId: f.user.id, fromDeviceId: f.parent.deviceId, fromConvoId: 'coordinator', targetDeviceId: f.target.deviceId, workdir: '/w', task: 't',
    causes: [{ kind: 'integration', ref: 'item:7@2026-11-02T10:00:00.000Z' }], now: Date.now() - 1000 })
  f.db.prepare("UPDATE agent_spawn_requests SET state='started' WHERE id='sp-earlier'").run()
  const { seq } = append(f.db, { userId: f.user.id, convoId: 'coordinator', sender: 'user:user', type: 'text', payload: { body: 'ask the other box' } })
  await f.invite('coordinator', [{ kind: 'user_message', ref: `coordinator:${seq}` }, { kind: 'spawn_outcome', ref: 'spawn:sp-earlier' }])
  assertLeftForUser(f)
})

test('chat invite handler: a direct integration cause is left for the user', async (t) => {
  const f = await fixture(t)
  setAutoApproveCoordinatorSpawns(f.db, f.user.id, true)
  await f.invite('coordinator', [{ kind: 'integration', ref: 'item:7@2026-11-02T10:00:00.000Z' }])
  assertLeftForUser(f)
})
