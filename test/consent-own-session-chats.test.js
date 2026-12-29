import test from 'node:test'
import assert from 'node:assert/strict'
import { getParticipant, inviteParticipant, answerInvite } from '../src/participants.js'
import { upsertConversation, append } from '../src/journal.js'
import { createUser, createAgent } from '../src/auth.js'
import { setDeviceConsentUserOnly } from '../src/db.js'
import { recordConsentDecision, coordinatorApprovalsSince, setConsentEnabled } from '../src/consent.js'
import { chatAsk, ownSessionChat } from '../src/consent-own-ask.js'
import { fleet, parkSpawn, parkInviteAsk, answer } from './consent-fleet.js'

// MATRON_COORDINATOR_OWN_SESSION_CHATS: the Coordinator may approve a chat
// ask between the user's own sessions on the user's own boxes without
// tracing its causes, under its own cap (src/consent-own-ask.js
// ownSessionChat). Everything else keeps the cause check.

const WINDOW = 24 * 60 * 60 * 1000
const decisions = (f) => f.s.db.prepare('SELECT kind, decision, cause_kind, cause_ref FROM consent_decisions ORDER BY id').all()
const chatId = (f) => `room/${f.targetDev.deviceId}`
const approveChat = (f) => answer(f, f.coordDev.token, { kind: 'chat', id: chatId(f), decision: 'approve', reason: 'own sessions' })
const stubVerifier = () => ({ enabled: true, verify: async () => ({ ok: true, approve: true, note: 'fine' }) })

// With the setting on an own-session chat ask is auto-approved as it is made
// (test/own-session-auto-approve.test.js). These tests are about the
// Coordinator's own answer to a card still waiting, so they park it with
// consent off (no auto-approval) and switch consent back on before answering.
const held = async (f, fn) => {
  setConsentEnabled(f.s.db, f.alice.id, false)
  try { await fn() } finally { setConsentEnabled(f.s.db, f.alice.id, true) }
}

// A chat ask another session made on a room message of the Coordinator's
// (carrying `causes`, none by default): relayed. Under the setting it is
// approvable all the same; with the setting off it is held to the own-ask rule.
async function parkUntraced(f, causes) {
  inviteParticipant(f.s.db, { convoId: 'room', agentDeviceId: f.coordDev.deviceId, initiatorDeviceId: f.askerDev.deviceId, targetConvoId: 'coord', initiatorConvoId: 'ask' })
  answerInvite(f.s.db, { convoId: 'room', agentDeviceId: f.coordDev.deviceId, accept: true })
  const before = f.s.db.prepare('SELECT MAX(seq) AS m FROM events').get().m ?? 0
  f.coord.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body: 'open a room with opal' }, from_convo_id: 'coord', ...(causes ? { causes } : {}) })
  let seq = null
  for (let i = 0; i < 50 && seq == null; i++) {
    seq = f.s.db.prepare("SELECT seq FROM events WHERE convo_id='room' AND seq>? ORDER BY seq DESC").get(before)?.seq ?? null
    if (seq == null) await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(seq, 'publish landed')
  await held(f, () => parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${seq}` }] }))
}

// A chat ask the Coordinator had no hand in: no cause of its own.
const parkPlain = (f) => held(f, () => parkInviteAsk(f))

test('off by default: an untraceable chat between own sessions is still refused', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier() })
  await parkUntraced(f)
  const r = await approveChat(f)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
})

test('any value but 1 is off', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: false })
  await parkUntraced(f)
  assert.equal((await approveChat(f)).status, 403)
})

test('on: a chat between own sessions the Coordinator had no hand in is approved and the row names the setting', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  await parkPlain(f)
  const r = await approveChat(f)
  assert.equal(r.status, 200)
  assert.notEqual(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: 'setting', cause_ref: 'own_session_chats' }])
})

test('off by default: the same plain chat is approved as before, with no cause recorded', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier() })
  await parkPlain(f)
  assert.equal((await approveChat(f)).status, 200)
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: null, cause_ref: null }])
})

test('on: an untraceable chat the Coordinator relayed (a room message with no turn cause) is approved on the setting', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  await parkUntraced(f)
  const r = await approveChat(f)
  assert.equal(r.status, 200)
  assert.notEqual(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: 'setting', cause_ref: 'own_session_chats' }])
})

test('on: a chat asked on a Coordinator room message whose root is another room message is approved on the setting', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  upsertConversation(f.s.db, { id: 'elsewhere', ownerUserId: f.alice.id, title: 'e', agentDeviceId: f.coordDev.deviceId })
  const hello = append(f.s.db, { userId: f.alice.id, convoId: 'elsewhere', sender: 'user:alice', type: 'text', payload: { body: 'hello' } })
  await parkUntraced(f, [{ kind: 'room_message', ref: `room:elsewhere@${hello.seq}` }])
  assert.equal((await approveChat(f)).status, 200)
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: 'setting', cause_ref: 'own_session_chats' }])
})

test('on: a relayed chat whose root is the user\'s words is approved on the setting too', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'coord', sender: 'user:alice', type: 'text', payload: { body: 'have the other session open a room with opal' } })
  await parkUntraced(f, [{ kind: 'user_message', ref: `coord:${seq}` }])
  assert.equal((await approveChat(f)).status, 200)
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: 'setting', cause_ref: 'own_session_chats' }])
})

test('on: a chat with an integration cause in its lineage is still refused, whatever the setting', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  await parkInviteAsk(f, { causes: [{ kind: 'integration', ref: 'item:7@2026-11-02T10:00:00.000Z' }] })
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  const r = await approveChat(f)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'integration_ask')
  assert.deepEqual(decisions(f), [])
})

test('on: a target box of another user is not own-session: still the cause check, the ask stays', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  await parkUntraced(f)
  const bob = await createUser(f.s.db, 'bob', 'pw')
  f.s.db.prepare('UPDATE devices SET user_id=? WHERE id=?').run(bob.id, f.targetDev.deviceId)
  const r = await approveChat(f)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
})

test('on: a user-only box is refused 403 user_only', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  await parkUntraced(f)
  setDeviceConsentUserOnly(f.s.db, f.targetDev.deviceId, true)
  const r = await approveChat(f)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'user_only')
  assert.deepEqual(decisions(f), [])
})

test('on: the Coordinator\'s own chat ask on a cause that names nothing still goes through verification', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  f.s.db.prepare("UPDATE conversations SET agent_device_id=? WHERE id='room'").run(f.coordDev.deviceId)
  await parkInviteAsk(f, { ws: f.coord, room: 'room', from: 'coord', causes: [{ kind: 'room_message', ref: 'room:elsewhere' }] })
  const r = await approveChat(f)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
  assert.deepEqual(decisions(f), [])
})

test('on: a room with another person (person room) or across journals is refused', async (t) => {
  for (const kind of ['person', 'federated']) {
    const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
    await parkUntraced(f)
    const bob = await createUser(f.s.db, 'bob', 'pw')
    if (kind === 'person') {
      f.s.db.prepare(`INSERT INTO person_rooms(id, owner_user_id, owner_room_id, owner_device_id, guest_user_id, state, created_at, updated_at) VALUES('pr_1', ?, 'room', ?, ?, 'joined', 1, 1)`).run(f.alice.id, f.askerDev.deviceId, bob.id)
    } else {
      f.s.db.prepare(`INSERT INTO fed_rooms(id, user_id, role, contact_id, peer_host, peer_name, ref, room_id, state, created_at, updated_at) VALUES('fr_1', ?, 'owner', 'c1', 'peer.example', 'p', 'r1', 'room', 'joined', 1, 1)`).run(f.alice.id)
    }
    const r = await approveChat(f)
    assert.equal(r.status, 403, kind)
    assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user', kind)
    assert.deepEqual(decisions(f), [], kind)
  }
})

test('on: the own-session cap is 409 own_session_cap, the ask stays', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true, ownSessionChatDailyCap: 2 })
  await parkPlain(f)
  for (let i = 0; i < 2; i++) recordConsentDecision(f.s.db, { userId: f.alice.id, kind: 'chat', askId: `x${i}`, decision: 'approve', convoId: 'coord', reason: 'r', causeKind: 'setting', causeRef: 'own_session_chats' })
  const r = await approveChat(f)
  assert.equal(r.status, 409)
  assert.deepEqual(r.json, { error: 'conflict', detail: 'own_session_cap', cap: 2 })
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.equal(decisions(f).length, 2)
})

test('on: cap 0 is no cap', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true, ownSessionChatDailyCap: 0 })
  await parkPlain(f)
  for (let i = 0; i < 300; i++) recordConsentDecision(f.s.db, { userId: f.alice.id, kind: 'chat', askId: `x${i}`, decision: 'approve', convoId: 'coord', reason: 'r', causeKind: 'setting', causeRef: 'own_session_chats' })
  assert.equal((await approveChat(f)).status, 200)
})

test('own-session approvals do not use up the daily cap of 20', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true })
  f.target.ws.on('message', (d) => {
    const x = JSON.parse(d)
    if (x.kind === 'rpc' && x.request?.method === 'start') f.target.send({ op: 'agent_response', request_id: x.request.request_id, to_device_id: 0, ok: true, result: { convo_id: `child-${x.request.request_id}` } })
  })
  for (let i = 0; i < 20; i++) recordConsentDecision(f.s.db, { userId: f.alice.id, kind: 'chat', askId: `x${i}`, decision: 'approve', convoId: 'coord', reason: 'r', causeKind: 'setting', causeRef: 'own_session_chats' })
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW), 0)
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW, { kind: 'own_session' }), 20)
  const id = await parkSpawn(f)
  assert.equal((await answer(f, f.coordDev.token, { kind: 'spawn', id, decision: 'approve', reason: 'ok' })).status, 200)
  // A chat approved the ordinary way counts toward the daily cap; own-session rows do not.
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW), 1)
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW, { kind: 'own_session' }), 20)
})

test('the default count includes rows with no cause and other settings', async (t) => {
  const f = await fleet(t)
  const rec = (askId, causeKind, causeRef) => recordConsentDecision(f.s.db, { userId: f.alice.id, kind: 'chat', askId, decision: 'approve', convoId: 'coord', reason: 'r', causeKind, causeRef })
  rec('a', null, null); rec('b', 'setting', 'transfer_consent'); rec('c', 'user', 'coord:1'); rec('d', 'setting', 'own_session_chats')
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW), 3)
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW, { kind: 'own_session' }), 1)
})

// The guards of ownSessionChat itself, one at a time, on the ask as the
// route builds it. user-only and private boxes are refused earlier or by the
// route's own filters too; the check is repeated here and proven alone.
test('ownSessionChat: each guard refuses alone', async (t) => {
  const f = await fleet(t)
  const who = { userId: f.alice.id, deviceId: f.coordDev.deviceId }
  const key = { roomId: 'room', targetDeviceId: f.targetDev.deviceId }
  const park = () => {
    f.s.db.prepare('DELETE FROM convo_agents').run()
    f.s.db.prepare(`INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, initiator_convo_id, state, created_at) VALUES('room', ?, ?, 'ask', 'awaiting_user', 1)`).run(f.targetDev.deviceId, f.askerDev.deviceId)
  }
  const ask = () => chatAsk(f.s.db, who, { convo_id: 'coord' }, key)
  const run = (mutate, restore) => { mutate(); const v = ownSessionChat(f.s.db, who, ask()); restore?.(); return v }
  park()
  assert.equal(ownSessionChat(f.s.db, who, ask()), true, 'baseline')
  assert.equal(ownSessionChat(f.s.db, who, null), false, 'no ask')
  assert.equal(ownSessionChat(f.s.db, who, { ...ask(), own: true }), true, 'the Coordinator\'s own ask')
  assert.equal(ownSessionChat(f.s.db, who, { ...ask(), own: undefined }), false, 'an ask that does not say whose it is')
  for (const [name, dev] of [['target', f.targetDev], ['initiator', f.askerDev]]) {
    assert.equal(run(() => setDeviceConsentUserOnly(f.s.db, dev.deviceId, true), () => setDeviceConsentUserOnly(f.s.db, dev.deviceId, false)), false, `user-only ${name}`)
    assert.equal(run(() => f.s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(dev.deviceId), () => f.s.db.prepare('UPDATE devices SET private=0 WHERE id=?').run(dev.deviceId)), false, `private ${name}`)
  }
  assert.equal(run(() => f.s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(f.targetDev.deviceId), () => f.s.db.prepare('UPDATE devices SET protected=0 WHERE id=?').run(f.targetDev.deviceId)), false, 'protected')
  // A private room box (the room's owner device).
  assert.equal(run(() => f.s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(f.askerDev.deviceId), () => f.s.db.prepare('UPDATE devices SET private=0 WHERE id=?').run(f.askerDev.deviceId)), false, 'private room box')
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const bobBox = createAgent(f.s.db, bob.id, 'box-b')
  assert.equal(run(() => f.s.db.prepare('UPDATE convo_agents SET initiator_device_id=?').run(bobBox.deviceId), park), false, 'initiator of another user')
  assert.equal(run(() => f.s.db.prepare('UPDATE devices SET user_id=? WHERE id=?').run(bob.id, f.targetDev.deviceId), () => f.s.db.prepare('UPDATE devices SET user_id=? WHERE id=?').run(f.alice.id, f.targetDev.deviceId)), false, 'target of another user')
  assert.equal(run(() => f.s.db.prepare("UPDATE conversations SET agent_device_id=? WHERE id='room'").run(bobBox.deviceId), () => f.s.db.prepare("UPDATE conversations SET agent_device_id=? WHERE id='room'").run(f.askerDev.deviceId)), false, 'room box of another user')
  // The ask as built while the room was still the user's, checked after it is not.
  const built = ask()
  f.s.db.prepare("UPDATE conversations SET owner_user_id=? WHERE id='room'").run(bob.id)
  assert.equal(ownSessionChat(f.s.db, who, built), false, 'room of another user')
  f.s.db.prepare("UPDATE conversations SET owner_user_id=? WHERE id='room'").run(f.alice.id)
  upsertConversation(f.s.db, { id: 'theirs', ownerUserId: bob.id, title: 't', agentDeviceId: bobBox.deviceId })
  assert.equal(run(() => f.s.db.prepare("UPDATE convo_agents SET initiator_convo_id='theirs'").run(), park), false, 'initiator convo of another user')
  assert.equal(run(() => f.s.db.prepare("UPDATE convo_agents SET target_convo_id='theirs'").run(), park), false, 'target convo of another user')
  f.s.db.prepare(`INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, created_at) VALUES('room', ?, ?, 'joined', 1)`).run(bobBox.deviceId, f.askerDev.deviceId)
  assert.equal(ownSessionChat(f.s.db, who, ask()), false, 'another user\'s box in the room')
  f.s.db.prepare('DELETE FROM convo_agents WHERE agent_device_id=?').run(bobBox.deviceId)
  assert.equal(ownSessionChat(f.s.db, who, ask()), true, 'baseline again')
})

// MATRON_COORDINATOR_OWN_SESSION_CHATS_RELAYED: on top of the setting above,
// a chat the Coordinator relayed qualifies too, unless the relay traces to
// the user's words or tap (approved on that root, as before).
test('relayed on: an untraceable chat the Coordinator caused is approved on the setting, and the row says relayed', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true, ownSessionChatsRelayed: true })
  await parkUntraced(f)
  const r = await approveChat(f)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.notEqual(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: 'setting', cause_ref: 'own_session_chats_relayed' }])
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW, { kind: 'own_session' }), 1, 'counts in the own-session cap')
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, Date.now() - WINDOW), 0, 'not in the daily cap')
})

test('relayed on: a relayed chat whose root is the user\'s words is still approved on that root', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: true, ownSessionChatsRelayed: true })
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'coord', sender: 'user:alice', type: 'text', payload: { body: 'have the other session open a room with opal' } })
  await parkUntraced(f, [{ kind: 'user_message', ref: `coord:${seq}` }])
  assert.equal((await approveChat(f)).status, 200)
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: 'user', cause_ref: `coord:${seq}` }])
})

test('relayed on, own-session chats off: nothing changes, the relayed chat is refused', async (t) => {
  const f = await fleet(t, { verifier: stubVerifier(), ownSessionChats: false, ownSessionChatsRelayed: true })
  await parkUntraced(f)
  const r = await approveChat(f)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
})

test('relayed on: a user-only box is still refused, and the Coordinator\'s own chat ask still goes through verification', async (t) => {
  const f = await fleet(t, { verifier: { enabled: true, verify: async () => ({ ok: true, approve: false, note: 'no' }) }, ownSessionChats: true, ownSessionChatsRelayed: true })
  await parkUntraced(f)
  setDeviceConsentUserOnly(f.s.db, f.targetDev.deviceId, true)
  const r = await approveChat(f)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'user_only')
})
