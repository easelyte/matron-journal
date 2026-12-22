// Consent card hold (src/consent-hold.js): with MATRON_CONSENT_CARD_HOLD_MS
// set, an ask the Coordinator may decide files its tracker mirror only when
// the hold runs out and the ask still waits; an ask it can never approve is
// filed at once, as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fleet, parkSpawn, parkInviteAsk, answer, settle } from './consent-fleet.js'
import { getSpawn } from '../src/spawns.js'
import { getTransfer } from '../src/transfers.js'
import { recordJoined } from '../src/participants.js'
import { createItem } from '../src/items.js'
import { releaseConsentHolds, consentHoldDue, consentHoldFiledAt, HOLD_FILING_ATTEMPTS_MAX, HOLD_SLOW_RETRY_EVERY, FILED_HOLD_KEEP_MS } from '../src/consent-hold.js'

const HOLD = 300000
const holds = (f) => f.s.db.prepare('SELECT kind, ask_key, due_at FROM consent_holds WHERE filed_at IS NULL ORDER BY kind').all()
const filedHolds = (f) => f.s.db.prepare('SELECT kind, ask_key FROM consent_holds WHERE filed_at IS NOT NULL ORDER BY kind').all()
const ctx = (f) => ({ db: f.s.db, hub: f.s.hub, waker: null })
const chatItemId = (f) => f.s.db.prepare("SELECT item_id FROM convo_agents WHERE convo_id='room' AND agent_device_id=?").get(f.targetDev.deviceId)?.item_id ?? null
const sendFile = async (f, scan = { verdict: 'clean', findings: [] }) => {
  recordJoined(f.s.db, { convoId: 'room', agentDeviceId: f.targetDev.deviceId, initiatorDeviceId: f.askerDev.deviceId })
  const created = await f.s.http('/transfers', {
    method: 'POST', token: f.askerDev.token,
    body: { room_id: 'room', from_convo_id: 'ask', name: 'notes.txt', size: 25, sha256: 'a'.repeat(64), content_type: 'text/plain', reason: 'the notes', scan },
  })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  return created.json
}

test('without a hold (the default) a spawn ask files its mirror at once and holds nothing', async (t) => {
  const f = await fleet(t)
  const id = await parkSpawn(f)
  assert.ok(getSpawn(f.s.db, id).item_id)
  assert.deepEqual(holds(f), [])
})

test('with a hold, a spawn ask the Coordinator may decide files no mirror; its answer within the hold drops the hold, and no mirror is ever filed', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  const before = Date.now()
  const id = await parkSpawn(f)
  assert.equal(getSpawn(f.s.db, id).item_id, null)
  const [h] = holds(f)
  assert.equal(h.kind, 'spawn'); assert.equal(h.ask_key, id)
  assert.ok(h.due_at >= before + HOLD && h.due_at <= Date.now() + HOLD)
  assert.equal(consentHoldDue(f.s.db, 'spawn', { spawnId: id }), h.due_at)
  const r = await answer(f, f.coordDev.token, { kind: 'spawn', id, decision: 'decline', reason: 'wrong box' })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: Date.now() + 2 * HOLD }), { filed: 0, dropped: 1 })
  assert.deepEqual(holds(f), [])
  assert.equal(getSpawn(f.s.db, id).item_id, null)
})

test('a held spawn ask still waiting when the hold runs out gets its mirror then, and not before', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  const id = await parkSpawn(f)
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: Date.now() + HOLD - 5000 }), { filed: 0, dropped: 0 })
  assert.equal(getSpawn(f.s.db, id).item_id, null)
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: Date.now() + HOLD + 1000 }), { filed: 1, dropped: 0 })
  const itemId = getSpawn(f.s.db, id).item_id
  assert.ok(itemId)
  const item = f.s.db.prepare('SELECT state, awaiting, consent FROM items WHERE id=?').get(itemId)
  assert.deepEqual({ ...item }, { state: 'open', awaiting: 'user', consent: 'spawn' })
  assert.deepEqual(holds(f), [])
})

test('the user answering on the card during the hold drops it with nothing filed', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  const id = await parkSpawn(f)
  const r = await f.s.http('/agent-spawn/answer', { method: 'POST', token: f.clientToken, body: { request_id: id, decision: 'deny' } })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.notEqual(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: Date.now() + 2 * HOLD }), { filed: 0, dropped: 1 })
  assert.equal(getSpawn(f.s.db, id).item_id, null)
})

test('a spawn ask the Coordinator can never approve is filed at once: Coordinator offline, switch off, or a user-only box', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  f.s.db.prepare('UPDATE devices SET consent_user_only=1 WHERE id=?').run(f.targetDev.deviceId)
  assert.ok(getSpawn(f.s.db, await parkSpawn(f, { rid: 'u1' })).item_id, 'user-only target')
  f.s.db.prepare('UPDATE devices SET consent_user_only=0 WHERE id=?').run(f.targetDev.deviceId)
  assert.equal((await f.s.http('/coordinator', { method: 'PUT', token: f.clientToken, body: { consent: false } })).status, 200)
  assert.ok(getSpawn(f.s.db, await parkSpawn(f, { rid: 'u2' })).item_id, 'switch off')
  assert.equal((await f.s.http('/coordinator', { method: 'PUT', token: f.clientToken, body: { consent: true } })).status, 200)
  f.coord.close()
  await settle()
  assert.ok(getSpawn(f.s.db, await parkSpawn(f, { rid: 'u3' })).item_id, 'Coordinator offline')
  assert.deepEqual(holds(f), [])
})

test('a held chat ask is filed early when the Coordinator goes offline before the hold runs out', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  await parkInviteAsk(f)
  assert.equal(chatItemId(f), null)
  assert.equal(holds(f).length, 1)
  assert.deepEqual(releaseConsentHolds(ctx(f)), { filed: 0, dropped: 0 })
  f.coord.close()
  await settle()
  assert.deepEqual(releaseConsentHolds(ctx(f)), { filed: 1, dropped: 0 })
  assert.ok(chatItemId(f))
  assert.deepEqual(holds(f), [])
})

test('a clean file the Coordinator may decide is held (no item_id in the reply); a flagged one is filed at once', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  const clean = await sendFile(f)
  assert.equal(clean.item_id, null)
  assert.equal(clean.card, 'held', 'the reply says the card is held, not failed')
  assert.equal(getTransfer(f.s.db, clean.transfer_id).item_id, null)
  assert.deepEqual(holds(f).map((h) => [h.kind, h.ask_key]), [['transfer', clean.transfer_id]])
  const flagged = await sendFile(f, { verdict: 'flagged', findings: [{ kind: 'aws_key', line: 3 }] })
  assert.ok(flagged.item_id)
  assert.equal(flagged.card, 'filed')
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: Date.now() + HOLD + 1000 }), { filed: 1, dropped: 0 })
  assert.ok(getTransfer(f.s.db, clean.transfer_id).item_id)
})

test('a Coordinator set on a child conversation can decide nothing, so its cards are filed at once', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  f.s.db.prepare("UPDATE conversations SET parent_convo_id='ask' WHERE id='coord'").run()
  assert.ok(getSpawn(f.s.db, await parkSpawn(f)).item_id)
  assert.deepEqual(holds(f), [])
})

test('a filing that fails keeps its hold: retried every sweep up to the limit, then every few sweeps, never given up while the ask waits', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  const id = await parkSpawn(f)
  // Break the stored card so the filing throws inside its own guard.
  const stored = f.s.db.prepare('SELECT args FROM consent_holds WHERE ask_key=?').get(id).args
  f.s.db.prepare("UPDATE consent_holds SET args=json_set(args, '$.args.card', NULL) WHERE ask_key=?").run(id)
  const later = Date.now() + HOLD + 1000
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: later }), { filed: 0, dropped: 0 })
  assert.equal(holds(f).length, 1)
  assert.equal(f.s.db.prepare('SELECT attempts FROM consent_holds').get().attempts, 1)
  for (let i = 1; i < HOLD_FILING_ATTEMPTS_MAX + 3; i += 1) releaseConsentHolds(ctx(f), { now: later })
  assert.equal(holds(f).length, 1, 'still held past the fast retries')
  assert.equal(getSpawn(f.s.db, id).item_id, null)
  // The filing recovers: a later slow retry files the mirror.
  f.s.db.prepare('UPDATE consent_holds SET args=? WHERE ask_key=?').run(stored, id)
  let filed = 0
  for (let i = 0; i < HOLD_SLOW_RETRY_EVERY && !filed; i += 1) filed = releaseConsentHolds(ctx(f), { now: later }).filed
  assert.equal(filed, 1)
  assert.ok(getSpawn(f.s.db, id).item_id)
  assert.deepEqual(holds(f), [])
  // A restart between a committed filing and the hold's update: the next
  // sweep sees the mirror and only marks the hold filed.
  const id2 = await parkSpawn(f, { rid: 'q2' })
  f.s.db.prepare("UPDATE agent_spawn_requests SET item_id='it_already' WHERE id=?").run(id2)
  f.s.db.prepare("UPDATE consent_holds SET args=json_set(args, '$.args.card', NULL) WHERE ask_key=?").run(id2)
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: later }), { filed: 1, dropped: 0 })
  assert.deepEqual(holds(f), [])
})

test('a filed hold keeps its row, marked filed, for a while: consentHoldDue no longer sees it, consentHoldFiledAt does, and the sweep removes it later', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  const id = await parkSpawn(f)
  const at = Date.now() + HOLD + 1000
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: at }), { filed: 1, dropped: 0 })
  assert.equal(consentHoldDue(f.s.db, 'spawn', { spawnId: id }), null)
  assert.equal(consentHoldFiledAt(f.s.db, 'spawn', { spawnId: id }), at)
  assert.deepEqual(filedHolds(f).map((h) => h.ask_key), [id])
  releaseConsentHolds(ctx(f), { now: at + FILED_HOLD_KEEP_MS - 1 })
  assert.equal(filedHolds(f).length, 1)
  releaseConsentHolds(ctx(f), { now: at + FILED_HOLD_KEEP_MS + 1 })
  assert.equal(filedHolds(f).length, 0)
  assert.equal(consentHoldFiledAt(f.s.db, 'spawn', { spawnId: id }), null)
})

test('a filed hold goes as soon as its ask stops waiting', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  const id = await parkSpawn(f)
  const at = Date.now() + HOLD + 1000
  releaseConsentHolds(ctx(f), { now: at })
  assert.equal(filedHolds(f).length, 1)
  releaseConsentHolds(ctx(f), { now: at + 60000 })
  assert.equal(filedHolds(f).length, 1, 'still waiting: kept')
  const r = await f.s.http('/agent-spawn/answer', { method: 'POST', token: f.clientToken, body: { request_id: id, decision: 'deny' } })
  assert.equal(r.status, 200)
  releaseConsentHolds(ctx(f), { now: at + 120000 })
  assert.equal(filedHolds(f).length, 0)
})

test('a renewed chat ask whose row still names the old, closed mirror is not taken as filed: a failed filing keeps its hold', async (t) => {
  const f = await fleet(t, { consentCardHoldMs: HOLD })
  await parkInviteAsk(f)
  // The row still points at a closed mirror of an earlier ask.
  const { item } = createItem(f.s.db, { userId: f.alice.id, kind: 'question', title: 'old ask', createdBy: 'agent', originConvoId: 'room', originDeviceId: f.askerDev.deviceId })
  f.s.db.prepare("UPDATE items SET state='closed' WHERE id=?").run(item.id)
  f.s.db.prepare("UPDATE convo_agents SET item_id=? WHERE convo_id='room' AND agent_device_id=?").run(item.id, f.targetDev.deviceId)
  f.s.db.prepare("UPDATE consent_holds SET args=json_set(args, '$.args.card', NULL)").run()
  assert.deepEqual(releaseConsentHolds(ctx(f), { now: Date.now() + HOLD + 1000 }), { filed: 0, dropped: 0 })
  assert.equal(holds(f).length, 1)
})
