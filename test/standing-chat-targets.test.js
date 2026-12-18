// Standing chat targets (src/standing-chat-targets.js): an invite from one of
// the user's own sessions to a listed box is approved by the journal at once,
// with no card, no tracker mirror and no Coordinator; any ask that fails a
// guard gets its card as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fleet, parkInviteAsk, settle } from './consent-fleet.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { upsertConversation, append } from '../src/journal.js'
import { HOP_TTL_MS, integrationInLineage } from '../src/cause-hops.js'
import { openDb } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { getParticipant } from '../src/participants.js'
import { coordinatorApprovalsSince } from '../src/consent.js'
import { parseStandingChatTargets, standingChatApprovalsSince, standingChatApproval } from '../src/standing-chat-targets.js'

const integration = { kind: 'integration', ref: 'item:7@2026-11-02T10:00:00.000Z' }
const cards = (f, room = 'room') => f.s.db.prepare("SELECT COUNT(*) c FROM events WHERE convo_id=? AND type='permission_request'").get(room).c
const mirrors = (f) => f.s.db.prepare("SELECT COUNT(*) c FROM items WHERE consent='chat'").get().c
const decisions = (f) => f.s.db.prepare('SELECT kind, decision, cause_kind, cause_ref, reason FROM consent_decisions ORDER BY id').all().map((r) => ({ ...r }))
const state = (f, room = 'room') => getParticipant(f.s.db, room, f.targetDev.deviceId)?.state

// A fleet whose target box ("opal") is a standing chat target.
async function standing(t, opts = {}) {
  const targets = new Set()
  const f = await fleet(t, { standingChatTargets: targets, ...opts })
  targets.add(f.targetDev.deviceId)
  return f
}
const expectCard = async (f, room = 'room') => {
  await settle()
  assert.equal(state(f, room), 'awaiting_user')
  assert.equal(cards(f, room), 1)
}

test('parseStandingChatTargets keeps positive integer ids and reports the rest', () => {
  const { targets, bad } = parseStandingChatTargets(' 12, 34,,abc,0,-5, 56 ')
  assert.deepEqual([...targets], [12, 34, 56])
  assert.deepEqual(bad, ['abc', '0', '-5'])
  assert.equal(parseStandingChatTargets(undefined).targets.size, 0)
  assert.equal(parseStandingChatTargets('').targets.size, 0)
})

test('off by default: an invite parks with its card and mirror, and nothing is approved', async (t) => {
  const f = await fleet(t)
  await parkInviteAsk(f)
  await expectCard(f)
  assert.equal(mirrors(f), 1)
  assert.deepEqual(decisions(f), [])
})

test('an invite to a standing target opens at once: no card, no mirror, one decision row naming the setting', async (t) => {
  const f = await standing(t)
  await parkInviteAsk(f)
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  assert.notEqual(state(f), 'awaiting_user')
  assert.equal(cards(f), 0)
  assert.equal(mirrors(f), 0)
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: 'setting', cause_ref: 'standing_chat_targets', reason: 'auto-approved (standing chat target)' }])
  // The room gets the audit event, with the cause.
  const ev = f.s.db.prepare("SELECT payload FROM events WHERE convo_id='room' AND type='consent_decision'").get()
  const p = JSON.parse(ev.payload)
  assert.deepEqual({ decision: p.decision, auto: p.auto, cause: p.cause }, { decision: 'approve', auto: true, cause: { kind: 'setting', ref: 'standing_chat_targets' } })
  // These are not the Coordinator's approvals: they use none of its cap.
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, 0), 0)
  assert.equal(standingChatApprovalsSince(f.s.db, f.alice.id, 0), 1)
})

test('an invite to a box that is not listed gets its card', async (t) => {
  const targets = new Set([999999])
  const f = await fleet(t, { standingChatTargets: targets })
  await parkInviteAsk(f)
  await expectCard(f)
})

test('a user-only, protected or private target keeps its card', async (t) => {
  for (const col of ['consent_user_only', 'protected', 'private']) {
    const f = await standing(t)
    f.s.db.prepare(`UPDATE devices SET ${col}=1 WHERE id=?`).run(f.targetDev.deviceId)
    if (col === 'private') f.s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(f.askerDev.deviceId)
    await parkInviteAsk(f)
    await expectCard(f)
    assert.deepEqual(decisions(f), [], col)
  }
})

test('a user-only asking box keeps the card too', async (t) => {
  const f = await standing(t)
  f.s.db.prepare('UPDATE devices SET consent_user_only=1 WHERE id=?').run(f.askerDev.deviceId)
  await parkInviteAsk(f)
  await expectCard(f)
})

test('an integration anywhere in the ask\'s causes keeps the card', async (t) => {
  const f = await standing(t)
  await parkInviteAsk(f, { causes: [integration] })
  await expectCard(f)
  assert.deepEqual(decisions(f), [])
})

test('past the daily cap the next invite gets its card', async (t) => {
  const f = await standing(t, { standingChatDailyCap: 1 })
  upsertConversation(f.s.db, { id: 'room2', ownerUserId: f.alice.id, title: 'room2', agentDeviceId: f.askerDev.deviceId })
  await parkInviteAsk(f)
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  await parkInviteAsk(f, { room: 'room2' })
  await expectCard(f, 'room2')
  assert.equal(standingChatApprovalsSince(f.s.db, f.alice.id, 0), 1)
})

test('a room that already holds another user\'s box keeps the card', async (t) => {
  const f = await standing(t)
  const { createUser, createAgent } = await import('../src/auth.js')
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const bobDev = createAgent(f.s.db, bob.id, 'bob-box')
  f.s.db.prepare("INSERT INTO convo_agents(convo_id, agent_device_id, state, initiator_device_id, created_at) VALUES('room', ?, 'joined', ?, ?)").run(bobDev.deviceId, f.askerDev.deviceId, Date.now())
  await parkInviteAsk(f)
  await expectCard(f)
})

// A room message the ask cites: recent, or older than the journal keeps its
// hops. → its seq.
const roomMessage = (f, { old = false } = {}) => {
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'room', sender: 'agent:coord-box', type: 'text', payload: { body: 'please hand this on' } })
  if (old) f.s.db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - HOP_TTL_MS - 2 * 3600 * 1000, f.alice.id, seq)
  return seq
}
const haveIntegration = (f) => f.s.db.prepare("INSERT INTO devices(user_id, kind, name, token_hash, created_at) VALUES(?, 'integration', 'ci', ?, ?)").run(f.alice.id, `integ-${Math.random()}`, Date.now())

test('an old cited message with an integration behind it keeps the card, before and after its hop is pruned', async (t) => {
  for (const pruned of [false, true]) {
    const f = await standing(t)
    haveIntegration(f)
    const seq = roomMessage(f, { old: true })
    if (!pruned) {
      f.s.db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, integration, lineage_checked, created_at) VALUES(?,?,?,?,?,0,?,1,1,?)")
        .run(f.alice.id, `room:room@${seq}`, 'room', seq, 'ask', JSON.stringify([integration]), Date.now())
    }
    await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${seq}` }] })
    await expectCard(f)
    assert.deepEqual(decisions(f), [], pruned ? 'pruned' : 'kept')
  }
})

test('a recent cited message with a clean lineage still opens at once', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  const seq = roomMessage(f)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${seq}` }] })
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  assert.equal(cards(f), 0)
})

test('a range cite that starts on a recent seq of another room but spans an old message of this room keeps the card', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  upsertConversation(f.s.db, { id: 'other', ownerUserId: f.alice.id, title: 'other', agentDeviceId: f.askerDev.deviceId })
  const { seq: start } = append(f.s.db, { userId: f.alice.id, convoId: 'other', sender: 'agent:asker-box', type: 'text', payload: { body: 'elsewhere' } })
  const old = roomMessage(f, { old: true })
  const end = roomMessage(f)
  assert.ok(start < old && old < end)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${start}-${end}` }] })
  await expectCard(f)
})

test('a reversed range cite keeps the card', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  const a = roomMessage(f)
  const b = roomMessage(f)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${b}-${a}` }] })
  await expectCard(f)
})

test('with the Coordinator card hold on, a standing target still opens at once and leaves no hold behind', async (t) => {
  const f = await standing(t, { consentCardHoldMs: 300000 })
  await parkInviteAsk(f)
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  assert.equal(cards(f), 0)
  assert.equal(mirrors(f), 0)
  assert.equal(f.s.db.prepare('SELECT COUNT(*) c FROM consent_holds').get().c, 0)
})

test('a short range of recent clean messages still opens at once', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  const a = roomMessage(f)
  const b = roomMessage(f)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${a}-${b}` }] })
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  assert.equal(cards(f), 0)
})

test('a range cite spanning more room messages than the journal reads keeps the card', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  const first = roomMessage(f)
  let last = first
  for (let i = 0; i < 200; i++) last = roomMessage(f)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${first}-${last}` }] })
  await expectCard(f)
  // A span far wider than the room is read only as far as the cap, and still can't be ruled clean.
  assert.equal(integrationInLineage(f.s.db, { userId: f.alice.id, causes: [{ kind: 'room_message', ref: `room:room@${first}-999999999999999` }], createdAt: Date.now(), convoId: 'ask' }), true)
})

test('opening a database whose clean hops predate the keep-window rule raises the ones that cite an old message', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-window-'))
  const file = path.join(dir, 'j.db')
  let db = openDb(file)
  const alice = await createUser(db, 'alice', 'pw')
  const dev = createAgent(db, alice.id, 'box-a')
  db.prepare("INSERT INTO devices(user_id, kind, name, token_hash, created_at) VALUES(?, 'integration', 'ci', 'integ-hash', ?)").run(alice.id, Date.now())
  upsertConversation(db, { id: 'room', ownerUserId: alice.id, title: 'room', agentDeviceId: dev.deviceId })
  const msg = () => append(db, { userId: alice.id, convoId: 'room', sender: 'agent:box-a', type: 'text', payload: { body: 'hi' } }).seq
  const oldSeq = msg()
  db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - HOP_TTL_MS - 2 * 3600 * 1000, alice.id, oldSeq)
  const recentSeq = msg()
  const bSeq = msg()
  const cSeq = msg()
  // B cited the old message and C a recent one; both were stored clean and checked.
  const ins = db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, integration, lineage_checked, created_at) VALUES(?,?,?,?,'room',1,?,0,1,?)")
  ins.run(alice.id, `room:room@${bSeq}`, 'room', bSeq, JSON.stringify([{ kind: 'room_message', ref: `room:room@${oldSeq}` }]), Date.now())
  ins.run(alice.id, `room:room@${cSeq}`, 'room', cSeq, JSON.stringify([{ kind: 'room_message', ref: `room:room@${recentSeq}` }]), Date.now())
  const cites = (seq) => integrationInLineage(db, { userId: alice.id, causes: [{ kind: 'room_message', ref: `room:room@${seq}` }], createdAt: Date.now(), convoId: 'room' })
  assert.equal(cites(bSeq), false, 'before the upgrade, B reads clean')
  db.exec('ALTER TABLE cause_hops DROP COLUMN keep_window_checked')
  db.close()
  db = openDb(file)
  const flag = (seq) => ({ ...db.prepare('SELECT integration, lineage_checked FROM cause_hops WHERE key=?').get(`room:room@${seq}`) })
  assert.deepEqual(flag(bSeq), { integration: 1, lineage_checked: 1 })
  assert.deepEqual(flag(cSeq), { integration: 0, lineage_checked: 1 })
  assert.equal(cites(bSeq), true)
  assert.equal(cites(cSeq), false)
  // An invite to a standing target that cites B gets no standing approval; one citing C does.
  const target = createAgent(db, alice.id, 'box-b')
  const targets = new Set([target.deviceId])
  const invite = (room, seq) => {
    upsertConversation(db, { id: room, ownerUserId: alice.id, title: room, agentDeviceId: dev.deviceId })
    db.prepare("INSERT INTO convo_agents(convo_id, agent_device_id, state, initiator_device_id, causes, created_at) VALUES(?, ?, 'awaiting_user', ?, ?, ?)")
      .run(room, target.deviceId, dev.deviceId, JSON.stringify([{ kind: 'room_message', ref: `room:room@${seq}` }]), Date.now())
    return standingChatApproval(db, { userId: alice.id, roomId: room, targetDeviceId: target.deviceId, targets })
  }
  assert.equal(invite('ask-b', bSeq), false)
  assert.equal(invite('ask-c', cSeq), true)
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the old-cite lookup reads the room index, stops at the cap, and skips a room the user does not own', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  const plan = f.s.db.prepare("EXPLAIN QUERY PLAN SELECT user_id, ts FROM events INDEXED BY idx_events_convo WHERE convo_id='room' AND seq BETWEEN 1 AND 999999999999999 ORDER BY seq LIMIT 201").all()
  assert.ok(plan.some((r) => /idx_events_convo/.test(r.detail)), JSON.stringify(plan))
  assert.ok(!plan.some((r) => /TEMP B-TREE/.test(r.detail)), 'no sort: the index order is the seq order')
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const bobDev = createAgent(f.s.db, bob.id, 'bob-box')
  upsertConversation(f.s.db, { id: 'bobs', ownerUserId: bob.id, title: 'bobs', agentDeviceId: bobDev.deviceId })
  for (let i = 0; i < 201; i++) append(f.s.db, { userId: bob.id, convoId: 'bobs', sender: 'agent:bob-box', type: 'text', payload: { body: 'x' } })
  f.s.db.prepare('UPDATE events SET ts=? WHERE user_id=?').run(Date.now() - HOP_TTL_MS - 2 * 3600 * 1000, bob.id)
  // Bob's room holds none of Alice's messages: neither its old events nor its size count against her cite.
  assert.equal(integrationInLineage(f.s.db, { userId: f.alice.id, causes: [{ kind: 'room_message', ref: 'room:bobs@1-999999999999999' }], createdAt: Date.now(), convoId: 'ask' }), false)
})
