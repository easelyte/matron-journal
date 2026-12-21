import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import Database from 'better-sqlite3'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { recordJoined } from '../src/participants.js'
import { getTransfer } from '../src/transfers.js'
import { getOwnBoxTransfersEnabled } from '../src/consent.js'
import { addOwnBoxTransfersSetting } from '../src/db.js'
import { recordCarryOn } from '../src/cause-hops.js'

// The user's switch "Let the Coordinator approve file transfers between my
// own boxes" (user_settings.coordinator_own_box_transfers, PUT /coordinator
// {own_box_transfers}): off by default; on, an unflagged transfer among the
// user's own boxes and sessions is approved by the Coordinator, its own
// sends included. Flagged files and anything involving another person stay
// the user's.

function addConvo(db, id, userId, deviceId, title = id) {
  db.prepare("INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, agent_device_id) VALUES(?,?,?,'running',?,?)")
    .run(id, userId, title, Date.now(), deviceId)
}

async function fleet(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-transfer-own-box-'))
  const s = await startTestServer({ dbPath: path.join(dir, 'test.db'), transferMaxBytes: 100, transferUserQuotaBytes: 1000, transferChunkBytes: 10 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const a = createAgent(s.db, alice.id, 'box-a')
  const b = createAgent(s.db, alice.id, 'box-b')
  const coord = createAgent(s.db, alice.id, 'coord-box')
  const bobBox = createAgent(s.db, bob.id, 'bob-box')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'phone' } })
  addConvo(s.db, 'room', alice.id, a.deviceId, 'Design review')
  addConvo(s.db, 'sess-a', alice.id, a.deviceId, 'Notes writer')
  addConvo(s.db, 'sess-b', alice.id, b.deviceId, 'Reviewer')
  addConvo(s.db, 'coord', alice.id, coord.deviceId, 'Coordinator')
  recordJoined(s.db, { convoId: 'room', agentDeviceId: b.deviceId, initiatorDeviceId: a.deviceId })
  const client = login.json.token
  assert.equal((await s.http('/coordinator', { method: 'PUT', token: client, body: { convo_id: 'coord' } })).status, 200)
  return { s, alice, bob, a, b, coord, bobBox, client }
}

const body = (over = {}) => ({
  room_id: 'room', from_convo_id: 'sess-a', name: 'notes.txt', size: 25, sha256: 'a'.repeat(64),
  content_type: 'text/plain', reason: 'the notes', scan: { verdict: 'clean', findings: [] }, ...over,
})
async function send(f, over = {}, token = f.a.token) {
  const r = await f.s.http('/transfers', { method: 'POST', token, body: body(over) })
  assert.equal(r.status, 201)
  return r.json.transfer_id
}
// A transfer the Coordinator sends from its own session into a room with box-a.
async function coordinatorSend(f, over = {}) {
  if (!f.s.db.prepare("SELECT 1 FROM conversations WHERE id='pair'").get()) {
    addConvo(f.s.db, 'pair', f.alice.id, f.a.deviceId, 'Pair')
    recordJoined(f.s.db, { convoId: 'pair', agentDeviceId: f.coord.deviceId, initiatorDeviceId: f.a.deviceId })
  }
  return send(f, { room_id: 'pair', from_convo_id: 'coord', ...over }, f.coord.token)
}
async function relayedSend(f, over = {}) {
  const coId = recordCarryOn(f.s.db, { userId: f.alice.id, fromConvoId: 'coord', targetConvoId: 'sess-a', causes: [{ kind: 'room_message', ref: 'room:elsewhere' }] })
  return send(f, { causes: [{ kind: 'carry_on', ref: `carry_on:${coId}` }], ...over })
}
const answer = (f, id) => f.s.http('/consent/answer', { method: 'POST', token: f.coord.token, body: { convo_id: 'coord', kind: 'transfer', id, decision: 'approve', reason: 'own boxes' } })
const setOwnBox = (f, on, token = f.client) => f.s.http('/coordinator', { method: 'PUT', token, body: { own_box_transfers: on } })
const decisions = (f) => f.s.db.prepare('SELECT kind, ask_id, decision, cause_kind, cause_ref FROM consent_decisions').all().map((x) => ({ ...x }))

test('switch: off by default; only the user\'s client sets it; the other switches are left alone', async (t) => {
  const f = await fleet(t)
  assert.equal(getOwnBoxTransfersEnabled(f.s.db, f.alice.id), false)
  assert.deepEqual((await f.s.http('/coordinator', { token: f.coord.token })).json, { convo_id: 'coord', consent: true, transfer_consent: false, own_box_transfers: false })
  assert.equal((await setOwnBox(f, true, f.coord.token)).status, 403)
  assert.equal((await setOwnBox(f, 'yes')).status, 400)
  assert.equal(getOwnBoxTransfersEnabled(f.s.db, f.alice.id), false)
  const on = await setOwnBox(f, true)
  assert.deepEqual(on.json, { convo_id: 'coord', consent: true, transfer_consent: false, own_box_transfers: true })
  const other = await f.s.http('/coordinator', { method: 'PUT', token: f.client, body: { consent: false } })
  assert.equal(other.json.own_box_transfers, true)
  assert.deepEqual((await setOwnBox(f, false)).json, { convo_id: 'coord', consent: false, transfer_consent: false, own_box_transfers: false })
})

test('off: a Coordinator send and a relayed send stay the user\'s (own_ask_unverified)', async (t) => {
  const f = await fleet(t)
  for (const id of [await coordinatorSend(f), await relayedSend(f)]) {
    const r = await answer(f, id)
    assert.equal(r.status, 403)
    assert.equal(r.json.detail, 'own_ask_unverified')
    assert.equal(getTransfer(f.s.db, id).consent, 'awaiting_user')
  }
  assert.deepEqual(decisions(f), [])
})

test('on: the Coordinator approves a transfer between the user\'s own boxes, and the decision names the setting', async (t) => {
  const f = await fleet(t)
  assert.equal((await setOwnBox(f, true)).status, 200)
  const id = await send(f)
  assert.equal((await answer(f, id)).status, 200)
  assert.equal(getTransfer(f.s.db, id).consent, 'approved')
  assert.deepEqual(decisions(f), [{ kind: 'transfer', ask_id: id, decision: 'approve', cause_kind: 'setting', cause_ref: 'own_box_transfers' }])
})

test('on: a file the Coordinator sends itself is approved, and so is one it had another session send', async (t) => {
  const f = await fleet(t)
  await setOwnBox(f, true)
  const own = await coordinatorSend(f)
  const relayed = await relayedSend(f, { name: 'relayed.txt', sha256: 'c'.repeat(64) })
  assert.equal((await answer(f, own)).status, 200)
  assert.equal((await answer(f, relayed)).status, 200)
  assert.deepEqual(decisions(f).map((d) => d.cause_ref), ['own_box_transfers', 'own_box_transfers'])
})

test('on: a flagged file is still the user\'s, the Coordinator\'s own send included', async (t) => {
  const f = await fleet(t)
  await setOwnBox(f, true)
  const scan = { verdict: 'flagged', findings: [{ kind: 'aws_key', line: 3 }] }
  for (const id of [await send(f, { scan }), await coordinatorSend(f, { scan, name: 'k.txt', sha256: 'd'.repeat(64) })]) {
    assert.deepEqual((await answer(f, id)).json, { error: 'forbidden', detail: 'secret_scan_flagged' })
    assert.equal(getTransfer(f.s.db, id).consent, 'awaiting_user')
  }
  assert.deepEqual(decisions(f), [])
})

test('on: a user-only box is still the user\'s', async (t) => {
  const f = await fleet(t)
  await setOwnBox(f, true)
  const id = await coordinatorSend(f)
  f.s.db.prepare('UPDATE devices SET consent_user_only=1 WHERE id=?').run(f.a.deviceId)
  assert.deepEqual((await answer(f, id)).json, { error: 'forbidden', detail: 'user_only' })
})

test('on: a transfer that reaches another person is never covered', async (t) => {
  const f = await fleet(t)
  await setOwnBox(f, true)
  const shared = await coordinatorSend(f)
  const toBob = await coordinatorSend(f, { name: 'b.txt', sha256: 'e'.repeat(64) })
  const twin = await coordinatorSend(f, { name: 't.txt', sha256: 'f'.repeat(64) })
  // The receiving box turns out to be another user's.
  f.s.db.prepare('UPDATE transfers SET recipient_device_id=? WHERE id=?').run(f.bobBox.deviceId, toBob)
  assert.equal((await answer(f, toBob)).status, 403)
  // A person room (the guest twin of a link) is refused too.
  f.s.db.prepare(`INSERT INTO person_rooms(id, owner_user_id, owner_room_id, owner_device_id, guest_user_id, state, created_at, updated_at)
    VALUES('pr1', ?, 'pair', ?, ?, 'joined', 1, 1)`).run(f.alice.id, f.a.deviceId, f.bob.id)
  assert.equal((await answer(f, twin)).status, 403)
  // Another user's agent joins the room after the file was sent.
  f.s.db.prepare("DELETE FROM person_rooms WHERE id='pr1'").run()
  recordJoined(f.s.db, { convoId: 'pair', agentDeviceId: f.bobBox.deviceId, initiatorDeviceId: f.a.deviceId })
  const r = await answer(f, shared)
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
  for (const id of [shared, toBob, twin]) assert.equal(getTransfer(f.s.db, id).consent, 'awaiting_user')
  assert.deepEqual(decisions(f), [])
})

test('on, then off again: the Coordinator\'s own send is the user\'s once more', async (t) => {
  const f = await fleet(t)
  await setOwnBox(f, true)
  await setOwnBox(f, false)
  assert.equal((await answer(f, await coordinatorSend(f))).status, 403)
})

test('migration: an existing user_settings table gains coordinator_own_box_transfers, off, rows kept, idempotent', () => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE user_settings(user_id INTEGER PRIMARY KEY, coordinator_consent INTEGER NOT NULL DEFAULT 1, updated_at INTEGER)')
  db.prepare('INSERT INTO user_settings(user_id, coordinator_consent, updated_at) VALUES(1, 1, 5)').run()
  addOwnBoxTransfersSetting(db)
  addOwnBoxTransfersSetting(db)
  assert.deepEqual({ ...db.prepare('SELECT user_id, coordinator_consent, coordinator_own_box_transfers FROM user_settings').get() }, { user_id: 1, coordinator_consent: 1, coordinator_own_box_transfers: 0 })
})
