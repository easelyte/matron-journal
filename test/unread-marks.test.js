import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append, markRead } from '../src/journal.js'
import { openDb } from '../src/db.js'
import { setMarkedUnread, unreadMarkChanges, clearOnRead, markVersion } from '../src/unread-marks.js'
import { startTestServer, makeWsClient } from './helpers.js'

// The user's unread total: the sum of their conversations' counts.
const unreadTotal = (db, userId) =>
  db.prepare('SELECT COALESCE(SUM(unread_count),0) AS n FROM conversations WHERE owner_user_id=?').get(userId).n

async function fleet(t) {
  const s = await startTestServer({})
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: box.deviceId })
  upsertConversation(s.db, { id: 'b1', ownerUserId: bob.id, title: 'B1' })
  const login = async (username, device_name) => (await s.http('/login', { method: 'POST', body: { username, password: 'pw', device_name } })).json.token
  const client = await login('alice', 'mac')
  const other = await login('alice', 'phone')
  const stranger = await login('bob', 'mac')
  return { s, alice, box, client, other, stranger }
}

const change = (marked_unread, unread_count = marked_unread ? 1 : 0) => ({ convo_id: 'c1', marked_unread, unread_count })
const post = (s, token, unread, convo_ids = ['c1']) => s.http('/unread-marks', { method: 'POST', token, body: { convo_ids, unread } })

test('unread marks: timestamp catch-up and durable clears', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const alice = await createUser(db, 'alice', 'pw')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'C1' })
  assert.deepEqual(unreadMarkChanges(db, alice.id), { changes: [], at: 0 })
  assert.deepEqual(setMarkedUnread(db, alice.id, ['c1'], true, { now: 100 }), [change(true)])
  assert.deepEqual(unreadMarkChanges(db, alice.id, 100), { changes: [change(true)], at: 100 })
  assert.deepEqual(clearOnRead(db, alice.id, 'c1', 200), change(false))
  assert.equal(clearOnRead(db, alice.id, 'c1', 300), null)
  assert.deepEqual(unreadMarkChanges(db, alice.id), { changes: [], at: 0 })
  assert.deepEqual(unreadMarkChanges(db, alice.id, 100), { changes: [change(false)], at: 200 })
})

test('unread marks: a clock stepping back cannot hide a change from since', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const alice = await createUser(db, 'alice', 'pw')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'C1' })
  setMarkedUnread(db, alice.id, ['c1'], true, { now: 2000 })
  const { at } = unreadMarkChanges(db, alice.id, 0)
  assert.equal(at, 2000)
  assert.deepEqual(clearOnRead(db, alice.id, 'c1', 1500), change(false))
  assert.deepEqual(unreadMarkChanges(db, alice.id, at).changes, [change(false)])
  assert.equal(markVersion(db, alice.id, 1500), 2000)
  assert.equal(markVersion(db, alice.id, 2500), 2500)
})

test('/unread-marks: ownership, idempotence, count and validation', async (t) => {
  const { s, alice, box, client } = await fleet(t)
  for (let i = 0; i < 2; i++) append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-a', type: 'text', payload: { body: 'hi' } })
  const count = () => s.db.prepare("SELECT unread_count FROM conversations WHERE id='c1'").get().unread_count
  assert.equal(count(), 2)
  assert.equal((await s.http('/unread-marks')).status, 401)
  assert.equal((await s.http('/unread-marks', { token: box.token })).status, 403)
  assert.equal((await post(s, box.token, true)).status, 403)
  for (const body of [{}, { convo_ids: [], unread: true }, { convo_ids: ['c1'], unread: 'yes' }, { convo_ids: [1], unread: true }, { convo_ids: Array(501).fill('c1'), unread: true }]) {
    assert.equal((await s.http('/unread-marks', { method: 'POST', token: client, body })).status, 400)
  }
  assert.equal((await s.http('/unread-marks?since=-1', { token: client })).status, 400)
  for (const q of ['', '%20', 'abc', '1.5']) assert.equal((await s.http('/unread-marks?since=' + q, { token: client })).status, 400)
  const r = await post(s, client, true, ['c1', 'c1', 'b1', 'missing'])
  assert.equal(r.status, 200)
  assert.deepEqual(r.json, { changes: [change(true, 2)] })
  assert.deepEqual((await post(s, client, true)).json, { changes: [] })
  assert.deepEqual((await s.http('/unread-marks', { token: client })).json.changes, [change(true, 2)])
  assert.equal(count(), 2)
  assert.deepEqual((await post(s, client, false)).json, { changes: [change(false, 2)] })
  assert.deepEqual((await post(s, client, false)).json, { changes: [] })
  assert.deepEqual((await s.http('/unread-marks', { token: client })).json.changes, [])
  assert.equal(count(), 2)
})

test('unread marks: live frames, hello opt-in and read marker clearing', async (t) => {
  const { s, alice, box, client, other, stranger } = await fleet(t)
  setMarkedUnread(s.db, alice.id, ['c1'], true, { now: 100 })
  const connect = async (token, hello = {}) => {
    const ws = await makeWsClient(s.base, { token, hello })
    t.after(() => ws.close())
    await ws.waitFor((f) => f.op === 'hello_ok')
    return ws
  }
  const mac = await connect(client, { unread_marks_since: 0 })
  assert.deepEqual(mac.frames.find((f) => f.op === 'hello_ok').unread_marks, { changes: [change(true)], at: 100 })
  const phone = await connect(other)
  assert.equal(phone.frames.find((f) => f.op === 'hello_ok').unread_marks, undefined)
  const bob = await connect(stranger, { unread_marks_since: 0 })
  assert.deepEqual(bob.frames.find((f) => f.op === 'hello_ok').unread_marks.changes, [])
  const bridge = await connect(box.token, { unread_marks_since: 0 })
  assert.equal(bridge.frames.find((f) => f.op === 'hello_ok').unread_marks, undefined)
  await post(s, client, false)
  assert.deepEqual((await phone.waitFor((f) => f.kind === 'unread_marks' && !f.changes[0].marked_unread)).changes, [change(false)])
  await post(s, client, true)
  const marked = await phone.waitFor((f) => f.kind === 'unread_marks' && f.changes[0].marked_unread)
  assert.deepEqual(marked.changes, [change(true)])
  bridge.send({ op: 'read_marker', convo_id: 'c1' })
  await mac.waitFor((f) => f.type === 'read_marker')
  assert.deepEqual((await s.http('/unread-marks', { token: client })).json.changes, [change(true)])
  assert.equal(unreadTotal(s.db, alice.id), 1)
  append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-a', type: 'text', payload: { body: 'hi' } })
  assert.equal(unreadTotal(s.db, alice.id), 1)
  phone.frames.length = 0
  mac.frames.length = 0
  mac.send({ op: 'read_marker', convo_id: 'c1' })
  const cleared = await phone.waitFor((f) => f.kind === 'unread_marks')
  assert.deepEqual(cleared.changes, [change(false)])
  assert.equal(unreadTotal(s.db, alice.id), 0)
  assert.deepEqual((await s.http('/unread-marks?since=' + marked.at, { token: client })).json, { changes: [change(false)], at: cleared.at })
  assert.deepEqual((await s.http('/unread-marks', { token: client })).json.changes, [])
  assert.equal(bob.frames.some((f) => f.kind === 'unread_marks'), false)
  assert.equal(bridge.frames.some((f) => f.kind === 'unread_marks'), false)
})

test('pure: mark contribution, bridge/client reads and badge', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const alice = await createUser(db, 'alice', 'pw')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id })
  const count = () => db.prepare("SELECT unread_count FROM conversations WHERE id='c1'").get().unread_count
  const bumped = () => db.prepare("SELECT bumped FROM convo_unread_marks WHERE convo_id='c1'").get().bumped
  const mark = (value) => setMarkedUnread(db, alice.id, ['c1'], value)
  const message = (sender = 'agent:box-a', payload = { body: 'hi' }) => append(db, { userId: alice.id, convoId: 'c1', sender, type: 'text', payload })
  assert.deepEqual(mark(true), [change(true)])
  assert.equal(count(), 1)
  assert.equal(bumped(), 1)
  assert.equal(unreadTotal(db, alice.id), 1)
  assert.deepEqual(mark(false), [change(false)])
  assert.equal(count(), 0)
  assert.equal(bumped(), 0)
  assert.equal(unreadTotal(db, alice.id), 0)
  message()
  message()
  assert.deepEqual(mark(true), [change(true, 2)])
  assert.equal(bumped(), 0)
  assert.deepEqual(mark(false), [change(false, 2)])
  assert.equal(count(), 2)
  markRead(db, alice.id, 'c1', null)
  mark(true)
  message('user:alice')
  message('agent:box-a', { body: 'quiet', silent: true })
  append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-a', type: 'tool_output', payload: { command: 'make' } })
  assert.equal(count(), 1)
  assert.equal(bumped(), 1)
  markRead(db, alice.id, 'c1', null, 'agent:box-a')
  assert.equal(count(), 1)
  assert.deepEqual(unreadMarkChanges(db, alice.id).changes, [change(true)])
  message()
  assert.equal(count(), 1)
  assert.equal(bumped(), 0)
  message()
  assert.equal(count(), 2)
  markRead(db, alice.id, 'c1', null, 'agent:box-a')
  assert.equal(count(), 1)
  assert.equal(bumped(), 1)
  message()
  assert.equal(count(), 1)
  assert.deepEqual(markRead(db, alice.id, 'c1', null).unreadMarkChange, change(false))
  assert.equal(count(), 0)
  assert.equal(unreadTotal(db, alice.id), 0)
  assert.deepEqual(unreadMarkChanges(db, alice.id).changes, [])

  upsertConversation(db, { id: 'child', ownerUserId: alice.id, parentConvoId: 'c1' })
  assert.deepEqual(setMarkedUnread(db, alice.id, ['child'], true), [])
  assert.deepEqual(unreadMarkChanges(db, alice.id, 0).changes.filter((c) => c.convo_id === 'child'), [])
  markRead(db, alice.id, 'child', null, 'agent:box-a')
  assert.equal(unreadTotal(db, alice.id), 0)
  // A sub-chat mark stored before marks were refused can still be cleared.
  db.prepare("INSERT INTO convo_unread_marks(user_id, convo_id, marked_at, updated_at, bumped) VALUES(?, 'child', 1, 1, 0)").run(alice.id)
  assert.deepEqual(setMarkedUnread(db, alice.id, ['child'], false), [{ convo_id: 'child', marked_unread: false, unread_count: 0 }])
})

test('/unread-marks: marking and unmarking never call the push pipeline', async (t) => {
  const { s, client } = await fleet(t)
  const appendPush = t.mock.method(s.pushPipeline, 'onAppend')
  assert.equal((await post(s, client, true)).status, 200)
  assert.equal((await post(s, client, false)).status, 200)
  assert.equal(appendPush.mock.callCount(), 0)
})
