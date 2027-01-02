// GET /snapshot's chat list for a client: read in the journal's list read
// process, whole or only what changed since the version the client names
// (src/chat-list.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer } from './helpers.js'
import { openDb } from '../src/db.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation, append, markRead, snapshot } from '../src/journal.js'
import { createMission, joinMission } from '../src/missions.js'
import { createItem } from '../src/items.js'
import { setArchived } from '../src/archive.js'
import { inviteParticipant, answerInvite, leaveConvo } from '../src/participants.js'
import { createSearchReader } from '../src/search-reader.js'
import { readChatList, USERS_MAX } from '../src/chat-list.js'

const tmpDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-list-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'j.db')
}

// Alice's three chats on two boxes, and one of Bob's.
async function seed(db) {
  const alice = await createUser(db, 'alice', 'pw')
  const bob = await createUser(db, 'bob', 'pw')
  const phone = createClientDevice(db, alice.id, 'phone')
  const mac = createClientDevice(db, alice.id, 'mac')
  const bobPhone = createClientDevice(db, bob.id, 'phone')
  const boxA = createAgent(db, alice.id, 'box-a')
  const boxB = createAgent(db, alice.id, 'box-b')
  for (const id of ['a1', 'a2', 'a3']) upsertConversation(db, { id, ownerUserId: alice.id, title: `Chat ${id}`, agentDeviceId: boxA.deviceId })
  upsertConversation(db, { id: 'b1', ownerUserId: bob.id, title: 'Chat b1' })
  const say = (convoId, body, sender = 'agent:box-a') => append(db, { userId: alice.id, convoId, sender, type: 'text', payload: { body } })
  return { alice, bob, phone, mac, bobPhone, boxA, boxB, say }
}

const ids = (list) => list.conversations.map((c) => c.id)
// What readChatList returns, with its rows read back.
const parsed = ({ rows, ...rest }) => ({ conversations: JSON.parse(rows), ...rest })

test('without `since` a client gets exactly the list it always got', async (t) => {
  const s = await startTestServer({ dbPath: tmpDb(t) })
  t.after(() => s.close())
  const w = await seed(s.db)
  w.say('a2', 'A "quoted" line\nand emoji 🎉 \u2028')
  const res = await fetch(`${s.base}/snapshot`, { headers: { authorization: `Bearer ${w.phone.token}` } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/json')
  assert.equal(await res.text(), JSON.stringify({ ...snapshot(s.db, w.alice.id), coordinator_convo_id: null, pins: [] }))
})

test('an empty `since` gets the whole list and its version; that version then gets only what changed', async (t) => {
  const s = await startTestServer({ dbPath: tmpDb(t) })
  t.after(() => s.close())
  const w = await seed(s.db)
  const get = async (since, token = w.phone.token) => {
    const r = await s.http(`/snapshot?since=${encodeURIComponent(since)}`, { token })
    assert.equal(r.status, 200)
    return r.json
  }
  const first = await get('')
  assert.deepEqual(ids(first).sort(), ['a1', 'a2', 'a3'])
  assert.match(first.list_version, /^[\w-]{12}\.1$/)
  assert.equal('partial' in first, false)

  const same = await get(first.list_version)
  assert.deepEqual(same.conversations, [])
  assert.equal(same.partial, true)
  assert.equal(same.list_version, first.list_version)
  assert.deepEqual(same.agents, first.agents)
  assert.deepEqual([same.seq, same.coordinator_convo_id, same.pins], [first.seq, null, []])

  w.say('a2', 'hello')
  const second = await get(first.list_version)
  const whole = (await s.http('/snapshot', { token: w.phone.token })).json
  assert.deepEqual(second.conversations, whole.conversations.filter((c) => c.id === 'a2'))
  assert.equal(second.seq, whole.seq)
  assert.notEqual(second.list_version, first.list_version)

  // A second device on an older version gets everything since that one.
  w.say('a3', 'hello')
  assert.deepEqual(ids(await get(second.list_version)), ['a3'])
  assert.deepEqual(ids(await get(first.list_version, w.mac.token)).sort(), ['a2', 'a3'])

  // Versions this journal didn't give this user: the whole list.
  const newest = (await get('')).list_version
  const [name, n] = newest.split('.')
  for (const since of ['x', `${name}.${Number(n) + 1}`, `${name}.0`, `${name}.01`, `${name}.`, name, `AAAAAAAAAAAA.${n}`, `${newest} `, 'y'.repeat(2000)]) {
    const r = await get(since)
    assert.deepEqual([ids(r).sort(), 'partial' in r, r.list_version], [['a1', 'a2', 'a3'], false, newest], since)
  }
  const bobs = await get(newest, w.bobPhone.token)
  assert.deepEqual([ids(bobs), 'partial' in bobs], [['b1'], false])
  assert.notEqual(bobs.list_version.split('.')[0], name)
})

test('every kind of change to a row sends that row, and no other', async () => {
  const db = openDb(':memory:')
  const { alice, boxA, boxB, say } = await seed(db)
  say('a1', 'one'); say('a2', 'one'); say('a3', 'one')
  // a3 is an integration's feed.
  const ci = createAgent(db, alice.id, 'ci')
  db.prepare("UPDATE conversations SET system='integration:ci' WHERE id='a3'").run()
  db.prepare("INSERT INTO integrations(device_id, user_id, display_name, feed_convo_id, created_at) VALUES(?,?,'CI','a3',1)").run(ci.deviceId, alice.id)
  const mission = createMission(db, { userId: alice.id, deviceId: boxA.deviceId, createdBy: 'agent', convoId: 'a1', title: 'Landing page' }).mission
  let { list_version: version } = readChatList(db, alice.id, { since: '' })
  const changed = (what, want, change) => {
    change()
    const got = parsed(readChatList(db, alice.id, { since: version }))
    assert.equal(got.partial, true, what)
    assert.deepEqual(ids(got).sort(), want, what)
    const now = JSON.parse(JSON.stringify(snapshot(db, alice.id).conversations))
    for (const c of got.conversations) assert.deepEqual(c, now.find((x) => x.id === c.id), what)
    version = got.list_version
    assert.equal(readChatList(db, alice.id, { since: version }).rows, '[]', `${what}, then nothing`)
  }
  const room = { convoId: 'a2', agentDeviceId: boxB.deviceId }
  changed('a message', ['a2'], () => say('a2', 'two'))
  changed('read', ['a2'], () => markRead(db, alice.id, 'a2', null))
  changed('a rename', ['a1'], () => upsertConversation(db, { id: 'a1', ownerUserId: alice.id, title: 'New name', agentDeviceId: boxA.deviceId }))
  changed('a session state', ['a1'], () => upsertConversation(db, { id: 'a1', ownerUserId: alice.id, sessionState: 'done', agentDeviceId: boxA.deviceId }))
  changed('archived', ['a1'], () => setArchived(db, alice.id, ['a1'], true))
  changed('unarchived', ['a1'], () => setArchived(db, alice.id, ['a1'], false))
  changed('on a mission', ['a2'], () => joinMission(db, { userId: alice.id, missionId: mission.id, convoId: 'a2' }))
  changed('a room', ['a2'], () => inviteParticipant(db, { ...room, initiatorDeviceId: boxA.deviceId, initiatorConvoId: 'a1', targetConvoId: 'a3' }))
  changed('a room member', ['a2'], () => answerInvite(db, { ...room, accept: true }))
  changed('a member gone', ['a2'], () => leaveConvo(db, room))
  changed('an integration revoked', ['a3'], () => db.prepare('UPDATE integrations SET revoked_at=2 WHERE device_id=?').run(ci.deviceId))
  changed('two at once', ['a1', 'a2'], () => { say('a1', 'x'); say('a2', 'x') })
  changed('a new chat', ['a4'], () => upsertConversation(db, { id: 'a4', ownerUserId: alice.id, title: 'Chat a4', agentDeviceId: boxA.deviceId }))
  changed('an item, which is not in the list', [], () => createItem(db, { userId: alice.id, kind: 'task', title: 'T', createdBy: 'agent', originConvoId: 'a1', originDeviceId: boxA.deviceId }))
  db.close()
})

test('a chat that is gone: every older version gets the whole list again', async () => {
  const db = openDb(':memory:')
  const { alice } = await seed(db)
  const before = readChatList(db, alice.id, { since: '' }).list_version
  db.prepare("DELETE FROM conversations WHERE id='a1'").run()
  // One gone and one new leaves as many as before.
  upsertConversation(db, { id: 'a4', ownerUserId: alice.id, title: 'Chat a4' })
  const after = parsed(readChatList(db, alice.id, { since: before }))
  assert.deepEqual([ids(after).sort(), 'partial' in after], [['a2', 'a3', 'a4'], false])
  assert.notEqual(after.list_version.split('.')[0], before.split('.')[0])
  assert.equal(readChatList(db, alice.id, { since: after.list_version }).rows, '[]')
  db.close()
})

test('a user with no chats, and more users than are remembered', async () => {
  const db = openDb(':memory:')
  const { alice } = await seed(db)
  const nobody = readChatList(db, 999, { since: '' })
  assert.deepEqual([nobody.rows, 'partial' in nobody], ['[]', false])
  assert.equal(readChatList(db, 999, { since: nobody.list_version }).partial, true)
  const version = readChatList(db, alice.id, { since: '' }).list_version
  for (let i = 1; i < USERS_MAX; i++) readChatList(db, 1000 + i, { since: '' })
  assert.equal(readChatList(db, alice.id, { since: version }).partial, true, 'used last, so kept')
  for (let i = 0; i < USERS_MAX; i++) readChatList(db, 2000 + i, { since: '' })
  const again = readChatList(db, alice.id, { since: version })
  assert.equal('partial' in again, false, 'dropped, so the whole list')
  assert.notEqual(again.list_version, version)
  db.close()
})

test('the list is read outside the main connection, and a new process starts a new version', async (t) => {
  const file = tmpDb(t)
  const db = openDb(file)
  const { alice, say } = await seed(db)
  const noMain = { prepare() { throw new Error('the read ran on the main connection') } }
  const one = createSearchReader({ db: noMain, dbPath: file, label: 'list read' })
  const two = createSearchReader({ db: noMain, dbPath: file, label: 'list read' })
  t.after(async () => { await Promise.all([one.close(), two.close()]); db.close() })
  const first = await one.chatList(alice.id, { since: '' })
  assert.deepEqual(JSON.parse(first.rows), JSON.parse(JSON.stringify(snapshot(db, alice.id).conversations)))
  say('a1', 'hello')
  assert.deepEqual(ids(parsed(await one.chatList(alice.id, { since: first.list_version }))), ['a1'])
  const other = parsed(await two.chatList(alice.id, { since: first.list_version }))
  assert.deepEqual([ids(other).sort(), 'partial' in other], [['a1', 'a2', 'a3'], false])
})

test('an agent is not served by the list read process, and its `since` is ignored', async (t) => {
  const s = await startTestServer({ listReader: { chatList: async () => { throw new Error('asked for an agent') }, close: async () => {} } })
  t.after(() => s.close())
  const w = await seed(s.db)
  w.say('a1', 'hello')
  const plain = await s.http('/snapshot', { token: w.boxA.token })
  const since = await s.http('/snapshot?since=', { token: w.boxA.token })
  assert.equal(plain.status, 200)
  assert.deepEqual(since.json, plain.json)
  assert.deepEqual(Object.keys(since.json), ['conversations', 'agents', 'seq', 'coordinator_convo_id'])
  assert.ok(since.json.conversations.every((c) => c.snippet === null))
})

test('when the list read process cannot answer, the journal sends the whole list itself', async (t) => {
  for (const error of ['search_unavailable', 'search_busy']) {
    const s = await startTestServer({ listReader: { chatList: async () => { throw Object.assign(new Error(error), { statusCode: 503, body: { error } }) }, close: async () => {} } })
    t.after(() => s.close())
    const w = await seed(s.db)
    const r = await s.http('/snapshot?since=AAAAAAAAAAAA.1', { token: w.phone.token })
    assert.equal(r.status, 200)
    assert.deepEqual(ids(r.json).sort(), ['a1', 'a2', 'a3'])
    assert.deepEqual(Object.keys(r.json), ['conversations', 'agents', 'seq', 'coordinator_convo_id', 'pins'])
  }
})

test('the journal answers an item thread while a chat list is being read; a phone signed out meanwhile gets 401', async (t) => {
  let finish
  const held = new Promise((resolve) => { finish = resolve })
  const s = await startTestServer({ listReader: { chatList: async () => { await held; return { rows: '[]', agents: [], seq: 0 } }, close: async () => {} } })
  t.after(() => s.close())
  const w = await seed(s.db)
  const item = createItem(s.db, { userId: w.alice.id, kind: 'task', title: 'T', createdBy: 'agent', originConvoId: 'a1', originDeviceId: w.boxA.deviceId })
  const lists = [w.phone, w.mac].map((d) => s.http('/snapshot', { token: d.token }))
  assert.equal((await s.http(`/items/${(item.item ?? item).id}`, { token: w.phone.token })).status, 200)
  s.db.prepare('DELETE FROM devices WHERE id=?').run(w.mac.deviceId)
  finish()
  assert.deepEqual((await Promise.all(lists)).map((r) => r.status), [200, 401])
})
