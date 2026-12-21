import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { recordJoined } from '../src/participants.js'
import { getTransfer } from '../src/transfers.js'

// A typed reply on a file transfer's consent card (items-http.js
// replyReachesAsker / readByNoOne): it reaches the session that sent the
// file while that session is live, and the user's Coordinator when it is not.
// It used to be stored and heard by nobody.

const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms))

function addConvo(db, id, userId, deviceId, title = id, state = 'running') {
  db.prepare('INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, agent_device_id) VALUES(?,?,?,?,?,?)')
    .run(id, userId, title, state, Date.now(), deviceId)
}

async function fleet(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-transfer-reply-'))
  const s = await startTestServer({ dbPath: path.join(dir, 'test.db'), transferMaxBytes: 100, transferUserQuotaBytes: 1000, transferChunkBytes: 10 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const a = createAgent(s.db, alice.id, 'box-a')
  const b = createAgent(s.db, alice.id, 'box-b')
  const coord = createAgent(s.db, alice.id, 'coord-box')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'phone' } })
  addConvo(s.db, 'room', alice.id, a.deviceId, 'Design review')
  addConvo(s.db, 'sess-a', alice.id, a.deviceId, 'Notes writer')
  addConvo(s.db, 'sess-b', alice.id, b.deviceId, 'Reviewer')
  addConvo(s.db, 'coord', alice.id, coord.deviceId, 'Coordinator')
  recordJoined(s.db, { convoId: 'room', agentDeviceId: b.deviceId, initiatorDeviceId: a.deviceId })
  const client = login.json.token
  assert.equal((await s.http('/coordinator', { method: 'PUT', token: client, body: { convo_id: 'coord' } })).status, 200)
  return { s, alice, a, b, coord, client }
}

async function createTransfer(f, over = {}) {
  const r = await f.s.http('/transfers', {
    method: 'POST', token: f.a.token,
    body: { room_id: 'room', from_convo_id: 'sess-a', name: 'notes.txt', size: 25, sha256: 'a'.repeat(64), content_type: 'text/plain', reason: 'the notes', scan: { verdict: 'clean', findings: [] }, ...over },
  })
  assert.equal(r.status, 201)
  return getTransfer(f.s.db, r.json.transfer_id)
}

const reply = (f, itemId, body) => f.s.http(`/items/${itemId}/comments`, { method: 'POST', token: f.client, body: { body } })
// The item markers carrying a comment, in one conversation.
const commentMarkers = (f, convo) => f.s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='item' ORDER BY seq").all(convo)
  .map((e) => JSON.parse(e.payload)).filter((p) => p.action === 'commented' && p.consent === undefined)
const coordTasks = (f) => f.s.db.prepare("SELECT * FROM items WHERE user_id=? AND origin_convo_id='coord' AND consent IS NULL").all(f.alice.id)

test('a typed reply on a transfer card reaches the sending session as an ordinary marker', async (t) => {
  const f = await fleet(t)
  const row = await createTransfer(f)
  const r = await reply(f, row.item_id, 'Should be auto approve')
  assert.equal(r.status, 201)
  await settle()
  const markers = commentMarkers(f, 'sess-a')
  assert.equal(markers.length, 1)
  assert.equal(markers[0].comment.body, 'Should be auto approve')
  // Not client-only: no `consent` stamp, so the sender's bridge hears it.
  assert.equal(markers[0].consent, undefined)
  // Nothing went to the Coordinator, and the card still waits for its answer.
  assert.equal(coordTasks(f).length, 0)
  assert.equal(getTransfer(f.s.db, row.id).consent, 'awaiting_user')
})

test('a reply on a card whose sender is the Coordinator reaches the Coordinator directly', async (t) => {
  const f = await fleet(t)
  addConvo(f.s.db, 'pair', f.alice.id, f.a.deviceId, 'Pair')
  recordJoined(f.s.db, { convoId: 'pair', agentDeviceId: f.coord.deviceId, initiatorDeviceId: f.a.deviceId })
  const made = await f.s.http('/transfers', {
    method: 'POST', token: f.coord.token,
    body: { room_id: 'pair', from_convo_id: 'coord', name: 'c.txt', size: 5, sha256: 'b'.repeat(64), content_type: 'text/plain', scan: { verdict: 'clean', findings: [] } },
  })
  assert.equal(made.status, 201)
  const row = getTransfer(f.s.db, made.json.transfer_id)
  assert.equal((await reply(f, row.item_id, 'ok to send')).status, 201)
  await settle()
  assert.equal(commentMarkers(f, 'coord').length, 1)
  assert.equal(coordTasks(f).length, 0)
})

test('with the sending session ended, the reply goes to the Coordinator as the user\'s task, and the card says so', async (t) => {
  const f = await fleet(t)
  const row = await createTransfer(f)
  f.s.db.prepare("UPDATE conversations SET session_state='done' WHERE id='sess-a'").run()
  assert.equal((await reply(f, row.item_id, 'Should be auto approve')).status, 201)
  await settle()
  assert.equal(commentMarkers(f, 'sess-a').length, 0)
  const [task] = coordTasks(f)
  assert.ok(task, 'a task in the Coordinator conversation')
  assert.equal(task.created_by, 'user')
  assert.match(task.title, /^Reply on a card: /)
  const thread = (await f.s.http(`/items/${row.item_id}`, { token: f.client })).json
  assert.match(thread.comments.at(-1).body, /^Sent to your Coordinator/)
})

test('a sending device that no longer runs the conversation counts as no live sender', async (t) => {
  const f = await fleet(t)
  const row = await createTransfer(f)
  f.s.db.prepare("UPDATE conversations SET agent_device_id=? WHERE id='sess-a'").run(f.b.deviceId)
  assert.equal((await reply(f, row.item_id, 'hello')).status, 201)
  await settle()
  assert.equal(commentMarkers(f, 'sess-a').length, 0)
  assert.equal(coordTasks(f).length, 1)
})

test('a tap on the card is its answer and is never forwarded as a reply', async (t) => {
  const f = await fleet(t)
  const row = await createTransfer(f)
  f.s.db.prepare("UPDATE conversations SET session_state='done' WHERE id='sess-a'").run()
  const r = await f.s.http(`/items/${row.item_id}/comments`, { method: 'POST', token: f.client, body: { action: 'Decline' } })
  assert.equal(r.status, 200)
  await settle()
  assert.equal(coordTasks(f).length, 0)
})
