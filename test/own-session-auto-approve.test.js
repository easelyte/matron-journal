import test from 'node:test'
import assert from 'node:assert/strict'
import { getParticipant } from '../src/participants.js'
import { append, upsertConversation } from '../src/journal.js'
import { createUser, createAgent } from '../src/auth.js'
import { setDeviceConsentUserOnly } from '../src/db.js'
import { setConsentEnabled, recordConsentDecision, autoApprovalsSince, AUTO_APPROVE_REASON, AUTO_APPROVE_OWN_SESSION_REASON, AUTO_APPROVE_WINDOW_MS, AUTO_APPROVE_HOURLY_CAP } from '../src/consent.js'
import { releaseConsentHolds } from '../src/consent-hold.js'
import { fleet, parkInviteAsk, settle } from './consent-fleet.js'

// MATRON_COORDINATOR_OWN_SESSION_CHATS=1: a chat ask between the user's own
// sessions on their own non-private boxes is approved as it is made,
// whatever started it, and leaves the Coordinator no card to answer.

const decisions = (f) => f.s.db.prepare("SELECT kind, decision, reason, cause_kind, cause_ref FROM consent_decisions WHERE kind='chat' ORDER BY id").all()
const state = (f) => getParticipant(f.s.db, 'room', f.targetDev.deviceId).state
const integration = { kind: 'integration', ref: 'item:7@2026-11-02T10:00:00.000Z' }
const awaiting = async (f) => {
  assert.equal(state(f), 'awaiting_user')
  assert.deepEqual(decisions(f), [])
}
const approvedAuto = (f) => {
  assert.notEqual(state(f), 'awaiting_user')
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', reason: AUTO_APPROVE_OWN_SESSION_REASON, cause_kind: 'setting', cause_ref: 'own_session_chats' }])
}
const opts = { ownSessionChats: true }

test('an own-session chat ask is approved when it is made', async (t) => {
  const f = await fleet(t, opts)
  await parkInviteAsk(f)
  approvedAuto(f)
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).answered_by, 'coordinator')
  assert.equal(autoApprovalsSince(f.s.db, f.alice.id, Date.now() - AUTO_APPROVE_WINDOW_MS), 1)
})

// Who led to the ask does matter: test/own-session-lineage.test.js.
test('it does not matter what of the user\'s own caused the ask: a room message, a user message, none', async (t) => {
  const f = await fleet(t, opts)
  upsertConversation(f.s.db, { id: 'elsewhere', ownerUserId: f.alice.id, title: 'e', agentDeviceId: f.askerDev.deviceId })
  const hello = append(f.s.db, { userId: f.alice.id, convoId: 'elsewhere', sender: 'user:alice', type: 'text', payload: { body: 'hello' } })
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'ask', sender: 'user:alice', type: 'text', payload: { body: 'talk to opal' } })
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:elsewhere@${hello.seq}` }] })
  approvedAuto(f)
  f.s.db.prepare('DELETE FROM consent_decisions').run()
  f.s.db.prepare('DELETE FROM convo_agents').run()
  await parkInviteAsk(f, { causes: [{ kind: 'user_message', ref: `ask:${seq}` }] })
  approvedAuto(f)
})

test('off: the ask waits for the user', async (t) => {
  const f = await fleet(t)
  await parkInviteAsk(f)
  await awaiting(f)
})

test('the Coordinator off, or its consent switch off: the ask waits', async (t) => {
  const f = await fleet(t, opts)
  setConsentEnabled(f.s.db, f.alice.id, false)
  await parkInviteAsk(f)
  await awaiting(f)
  setConsentEnabled(f.s.db, f.alice.id, true)
  f.s.db.prepare('DELETE FROM convo_agents').run()
  f.s.db.prepare('UPDATE user_settings SET coordinator_convo_id=NULL WHERE user_id=?').run(f.alice.id)
  await parkInviteAsk(f)
  await awaiting(f)
})

test('a user-only or private box on either side: the ask waits', async (t) => {
  for (const [col, dev] of [['consent_user_only', 'targetDev'], ['consent_user_only', 'askerDev'], ['private', 'targetDev'], ['private', 'askerDev']]) {
    const f = await fleet(t, opts)
    if (col === 'consent_user_only') setDeviceConsentUserOnly(f.s.db, f[dev].deviceId, true)
    else f.s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(f[dev].deviceId)
    await parkInviteAsk(f).catch(() => {})
    await settle()
    const row = getParticipant(f.s.db, 'room', f.targetDev.deviceId)
    assert.ok(!row || row.state === 'awaiting_user', `${col} ${dev}`)
    assert.deepEqual(decisions(f), [], `${col} ${dev}`)
  }
})

test('another person or journal in the room: the ask waits', async (t) => {
  const f = await fleet(t, opts)
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const bobBox = createAgent(f.s.db, bob.id, 'box-b')
  f.s.db.prepare(`INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, created_at) VALUES('room', ?, ?, 'joined', 1)`).run(bobBox.deviceId, f.askerDev.deviceId)
  await parkInviteAsk(f)
  await awaiting(f)
  const g = await fleet(t, opts)
  g.s.db.prepare(`INSERT INTO fed_rooms(id, user_id, role, contact_id, peer_host, peer_name, ref, room_id, state, created_at, updated_at) VALUES('fr_1', ?, 'owner', 'c1', 'peer.example', 'p', 'r1', 'room', 'joined', 1, 1)`).run(g.alice.id)
  await parkInviteAsk(g).catch(() => {})
  await settle()
  assert.ok(getParticipant(g.s.db, 'room', g.targetDev.deviceId)?.state !== 'invited')
  assert.deepEqual(decisions(g), [])
})

test('an integration in the lineage: the ask waits', async (t) => {
  const f = await fleet(t, opts)
  await parkInviteAsk(f, { causes: [integration] })
  await awaiting(f)
})

test('the Coordinator\'s own chat ask on a cause that names nothing waits on its own rules', async (t) => {
  const f = await fleet(t, opts)
  f.s.db.prepare("UPDATE conversations SET agent_device_id=? WHERE id='room'").run(f.coordDev.deviceId)
  await parkInviteAsk(f, { ws: f.coord, room: 'room', from: 'coord', causes: [{ kind: 'room_message', ref: 'room:elsewhere' }] })
  await awaiting(f)
})

test('an ask with no asking conversation waits', async (t) => {
  const f = await fleet(t, opts)
  await parkInviteAsk(f, { from: null })
  await awaiting(f)
})

test('past the own-session daily cap: the ask waits; cap 0 is no cap', async (t) => {
  const rec = (f, n) => { for (let i = 0; i < n; i++) recordConsentDecision(f.s.db, { userId: f.alice.id, kind: 'chat', askId: `x${i}`, decision: 'approve', convoId: 'coord', reason: 'r', causeKind: 'setting', causeRef: 'own_session_chats' }) }
  const f = await fleet(t, { ...opts, ownSessionChatDailyCap: 2 })
  rec(f, 2)
  await parkInviteAsk(f)
  assert.equal(state(f), 'awaiting_user')
  assert.equal(decisions(f).length, 2)
  const g = await fleet(t, { ...opts, ownSessionChatDailyCap: 0 })
  rec(g, 300)
  await parkInviteAsk(g)
  assert.notEqual(state(g), 'awaiting_user')
})

test('past the shared hourly cap: the ask waits; own-session approvals count toward it', async (t) => {
  const f = await fleet(t, opts)
  for (let i = 0; i < AUTO_APPROVE_HOURLY_CAP; i++) recordConsentDecision(f.s.db, { userId: f.alice.id, kind: i % 2 ? 'chat' : 'spawn', askId: `p${i}`, decision: 'approve', convoId: 'coord', reason: i % 3 ? AUTO_APPROVE_REASON : AUTO_APPROVE_OWN_SESSION_REASON })
  await parkInviteAsk(f)
  assert.equal(state(f), 'awaiting_user')
  assert.equal(f.s.db.prepare("SELECT COUNT(*) c FROM consent_decisions WHERE ask_id LIKE 'room/%'").get().c, 0)
})

test('a failure leaves the card for the user', async (t) => {
  const f = await fleet(t, opts)
  f.s.db.exec("CREATE TRIGGER fail_approval BEFORE UPDATE OF state ON convo_agents WHEN NEW.state='invited' BEGIN SELECT RAISE(ABORT, 'test failure'); END")
  await parkInviteAsk(f)
  await awaiting(f)
})

// Upstream's consent-card hold must not delay an own-session chat: it is
// approved at invite time, and no mirror item or hold is left behind.
test('with a consent-card hold set, an own-session chat is still approved at once and leaves no hold or mirror item', async (t) => {
  const f = await fleet(t, { ...opts, consentCardHoldMs: 60000 })
  await parkInviteAsk(f)
  approvedAuto(f)
  await settle()
  // The ask no longer waits: the next sweep drops its hold and files nothing.
  assert.deepEqual(releaseConsentHolds({ db: f.s.db, hub: f.s.hub, waker: null }, { now: Date.now() + 120000 }), { filed: 0, dropped: 1 })
  assert.deepEqual(f.s.db.prepare('SELECT kind FROM consent_holds').all(), [])
})
