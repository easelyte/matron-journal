// A revoked or signed-out box's open items go to the box that runs their
// conversation now; with no such box they stay, and the owner-box readers
// take the missing device as offline. Closed items are history and stay.
import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { createUser, createAgent, revokeDevice, revokeOwnedDevice, signOutOwnedDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { createItem, addComment, closeItem, getItem } from '../src/items.js'
import { runStaleAwaiting, STALE_AWAITING_AFTER_MS } from '../src/stale-awaiting.js'
import { liveOwnerDevice } from '../src/integration-owner.js'

const H = 3600000
const T0 = Date.parse('2026-12-01T09:00:00Z')

async function seed() {
  const db = openDb(':memory:')
  const u = await createUser(db, 'alice', 'pw')
  const a = createAgent(db, u.id, 'box-a')
  const b = createAgent(db, u.id, 'box-b')
  return { db, userId: u.id, a, b }
}

const convo = (db, userId, id, deviceId) => upsertConversation(db, { id, ownerUserId: userId, title: id, sessionState: 'done', agentDeviceId: deviceId })

const item = (s, convoId, deviceId, extra = {}) => createItem(s.db, {
  userId: s.userId, kind: 'question', title: 'q', originConvoId: convoId, originDeviceId: deviceId, createdBy: 'agent', now: T0 - H, ...extra,
}).item.id

const owner = (s, id) => s.db.prepare('SELECT origin_device_id FROM items WHERE id=?').get(id).origin_device_id

const removals = {
  revokeDevice: (s) => revokeDevice(s.db, s.a.deviceId),
  revokeOwnedDevice: (s) => assert.equal(revokeOwnedDevice(s.db, s.userId, s.a.deviceId), true),
  signOutOwnedDevice: (s) => assert.equal(signOutOwnedDevice(s.db, s.userId, s.a.deviceId), true),
}

for (const [name, remove] of Object.entries(removals)) {
  test(`${name}: an open item moves to the box that now runs its conversation`, async () => {
    const s = await seed()
    convo(s.db, s.userId, 'c1', s.a.deviceId)
    const id = item(s, 'c1', s.a.deviceId)
    // Box B took the conversation over (a later upsert from its bridge).
    convo(s.db, s.userId, 'c1', s.b.deviceId)
    const before = getItem(s.db, s.userId, id)
    remove(s)
    assert.equal(s.db.prepare('SELECT 1 FROM devices WHERE id=?').get(s.a.deviceId), undefined)
    const after = getItem(s.db, s.userId, id)
    assert.equal(after.origin_device_id, s.b.deviceId)
    assert.equal(after.origin_convo_id, 'c1', 'the conversation stays')
    assert.equal(after.updated_at, before.updated_at, 'bookkeeping, not an update')
    s.db.close()
  })
}

test('an open item whose conversation no other box runs stays, and the owner-box readers take its box as gone', async () => {
  const s = await seed()
  convo(s.db, s.userId, 'c1', s.a.deviceId)
  convo(s.db, s.userId, 'c2', s.a.deviceId)
  const stays = item(s, 'c1', s.a.deviceId)
  const moves = item(s, 'c2', s.a.deviceId)
  convo(s.db, s.userId, 'c2', s.b.deviceId)
  // The user answered: the item awaits the agent, a stale-awaiting candidate.
  addComment(s.db, { userId: s.userId, itemId: stays, author: 'user', deviceId: 99, body: 'yes', now: T0 })
  assert.equal(revokeOwnedDevice(s.db, s.userId, s.a.deviceId), true)
  assert.equal(owner(s, stays), s.a.deviceId, 'no other box: left alone')
  assert.equal(owner(s, moves), s.b.deviceId)

  // integration-owner: a conversation whose box is gone has no live owner.
  assert.equal(liveOwnerDevice(s.db, s.userId, 'c1'), null)
  // stale-awaiting: the box is gone (no Coordinator here, so the item goes
  // back to the user), whatever a waker could do.
  const frames = []
  const hub = { connsOf: () => [], broadcastJournal: (_u, f) => frames.push(f), sendToClients() {}, sendToDevice() {} }
  const errors = []
  const log = { log() {}, error: (m) => errors.push(m) }
  const n = runStaleAwaiting({ db: s.db, hub, waker: { enabled: true }, log }, T0 + STALE_AWAITING_AFTER_MS + H)
  assert.deepEqual(errors, [])
  assert.equal(n, 1)
  const back = getItem(s.db, s.userId, stays)
  assert.equal(back.awaiting, 'user')
  const status = s.db.prepare("SELECT meta FROM item_comments WHERE item_id=? AND kind='status' ORDER BY created_at DESC").get(stays)
  assert.equal(JSON.parse(status.meta).stale_owner, 'box_gone')
  s.db.close()
})

test('closed items and consent mirrors keep their device; only open items move', async () => {
  const s = await seed()
  convo(s.db, s.userId, 'c1', s.a.deviceId)
  const open = item(s, 'c1', s.a.deviceId)
  const closed = item(s, 'c1', s.a.deviceId)
  const consent = item(s, 'c1', s.a.deviceId, { consent: 'spawn' })
  closeItem(s.db, { userId: s.userId, itemId: closed, resolution: 'answered', author: 'agent', deviceId: s.a.deviceId })
  convo(s.db, s.userId, 'c1', s.b.deviceId)
  revokeDevice(s.db, s.a.deviceId)
  assert.equal(owner(s, open), s.b.deviceId)
  assert.equal(owner(s, closed), s.a.deviceId)
  assert.equal(owner(s, consent), s.a.deviceId)
  s.db.close()
})

test('an item does not move into a system conversation, to a client device, or to another user\'s box', async () => {
  const s = await seed()
  const phone = s.db.prepare("INSERT INTO devices(user_id, kind, name, token_hash, created_at) VALUES(?, 'client', 'phone', 'h-phone', 0) RETURNING id").get(s.userId).id
  const bob = await createUser(s.db, 'bob', 'pw')
  const bobBox = createAgent(s.db, bob.id, 'box-c')
  convo(s.db, s.userId, 'c1', s.a.deviceId)
  convo(s.db, s.userId, 'c2', s.a.deviceId)
  convo(s.db, s.userId, 'c3', s.a.deviceId)
  convo(s.db, s.userId, 'c4', s.a.deviceId)
  const toBox = item(s, 'c4', s.a.deviceId)
  const toClient = item(s, 'c1', s.a.deviceId)
  const toOther = item(s, 'c2', s.a.deviceId)
  const toSystem = item(s, 'c3', s.a.deviceId)
  convo(s.db, s.userId, 'c1', phone)
  convo(s.db, s.userId, 'c2', bobBox.deviceId)
  convo(s.db, s.userId, 'c3', s.b.deviceId)
  convo(s.db, s.userId, 'c4', s.b.deviceId)
  s.db.prepare("UPDATE conversations SET system='people' WHERE id='c3'").run()
  revokeDevice(s.db, s.a.deviceId)
  assert.equal(owner(s, toBox), s.b.deviceId)
  assert.equal(owner(s, toClient), s.a.deviceId)
  assert.equal(owner(s, toOther), s.a.deviceId)
  assert.equal(owner(s, toSystem), s.a.deviceId)
  s.db.close()
})
