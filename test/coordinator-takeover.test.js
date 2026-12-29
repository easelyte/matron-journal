import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { createAgent, createClientDevice, revokeDevice } from '../src/auth.js'
import { startTestServer, makeWsClient } from './helpers.js'
import { upsertConversation } from '../src/journal.js'
import { createItem, addComment, getItem } from '../src/items.js'
import { appendMarker } from '../src/items-http.js'
import { withdrawComment } from '../src/withdrawn-comments.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { runStaleAwaiting, reachableCoordinator, STALE_AWAITING_AFTER_MS, STALE_AWAITING_MAX_AGE_MS, STALE_AWAITING_PER_USER_CAP, STALE_AWAITING_SPARE_MS, STALE_AWAITING_NOTE } from '../src/stale-awaiting.js'
import { offerHandover } from '../src/item-handover.js'

// An item whose owner is gone for good goes to the user's Coordinator, when
// the journal can reach it, instead of back to the user; the user's words
// on it reach the Coordinator as item markers from the user. Anything short
// of gone (asleep, reaped, offline but known) is not moved.

const H = 3600000
const T0 = Date.parse('2026-12-01T09:00:00Z')
const LATER = T0 + STALE_AWAITING_AFTER_MS + H
const silent = { log() {}, error() {} }

// alice, an owner box `jade` and a Coordinator box `coord` (online), with
// the Coordinator conversation `coord-c` set.
function seed({ coordinator = true } = {}) {
  const db = openDb(':memory:')
  db.prepare("INSERT INTO users(name, password_hash, created_at) VALUES('alice','x',0)").run()
  const userId = db.prepare("SELECT id FROM users WHERE name='alice'").get().id
  const box = createAgent(db, userId, 'jade')
  const coord = createAgent(db, userId, 'coord')
  const phone = createClientDevice(db, userId, 'phone')
  const frames = []
  let connected = [coord.deviceId]
  const hub = {
    connsOf: () => connected.map((deviceId) => ({ deviceId, ws: { readyState: 1 } })),
    broadcastJournal: (_u, frame) => frames.push(frame),
    sendToClients() {},
    sendToDevice() {},
  }
  upsertConversation(db, { id: 'coord-c', ownerUserId: userId, title: 'Coordinator', sessionState: 'waiting', agentDeviceId: coord.deviceId })
  if (coordinator) setCoordinatorConvoId(db, userId, 'coord-c')
  const setOnline = (ids) => { connected = ids }
  return { db, userId, box, coord, phone, hub, frames, setOnline }
}

const convo = (s, id, deviceId, sessionState = 'done') =>
  upsertConversation(s.db, { id, ownerUserId: s.userId, title: id, sessionState, agentDeviceId: deviceId })

// An agent question in `convoId`, answered by the user at `replyAt`.
function answered(s, { convoId, box = s.box, replyAt = T0, reply = 'yes' }) {
  const { item } = createItem(s.db, { userId: s.userId, kind: 'question', title: 'q', originConvoId: convoId, originDeviceId: box.deviceId, createdBy: 'agent', now: replyAt - H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: s.phone.deviceId, body: reply, now: replyAt })
  assert.equal(getItem(s.db, s.userId, item.id).awaiting, 'agent')
  return item.id
}

const sweep = (s, now = LATER, waker = null) => runStaleAwaiting({ db: s.db, hub: s.hub, waker, log: silent }, now)
const lines = (s, id) => s.db.prepare("SELECT * FROM item_comments WHERE item_id=? AND kind='status' ORDER BY rowid").all(id)
const toCoord = (s) => s.frames.filter((f) => f.convo_id === 'coord-c' && f.type === 'item')

function fakeWaker() {
  const calls = []
  return { calls, waker: { enabled: true, wake: (name) => { calls.push(name); return true } } }
}

function assertTakenOver(s, id, { from, reason }) {
  const item = getItem(s.db, s.userId, id)
  assert.equal(item.origin_convo_id, 'coord-c')
  assert.equal(item.origin_device_id, s.coord.deviceId)
  assert.equal(item.filed_convo_id, from)
  assert.equal(item.awaiting, 'agent', 'still waiting on an agent: the Coordinator now')
  assert.ok(s.db.prepare('SELECT turn_requested_at FROM items WHERE id=?').get(id).turn_requested_at, 'marked queued')
  const line = lines(s, id).at(-1)
  assert.equal(line.device_id, 0)
  assert.equal(line.author, 'agent')
  assert.match(line.body, /^\*\*Handed over\*\* to Coordinator \(coord\), your Coordinator: .* can't be reached/)
  const meta = JSON.parse(line.meta)
  assert.equal(meta.stale_owner, reason)
  assert.deepEqual(meta.handover, { id: null, stage: 'moved', by: 'journal', why: 'owner_unreachable', from_convo_id: from, to_convo_id: 'coord-c' })
  assert.ok(!lines(s, id).some((l) => l.body === STALE_AWAITING_NOTE), 'not handed back to the user')
}

function assertHandedBack(s, id, reason, owner = null) {
  const item = getItem(s.db, s.userId, id)
  assert.equal(item.awaiting, 'user')
  if (owner) assert.equal(item.origin_convo_id, owner)
  else assert.notEqual(item.origin_convo_id, 'coord-c')
  const line = lines(s, id).at(-1)
  assert.equal(line.body, STALE_AWAITING_NOTE)
  assert.equal(JSON.parse(line.meta).stale_owner, reason)
  // No words of the user's reach the Coordinator (an owner that IS the
  // Coordinator gets the hand-back's own marker).
  assert.equal(toCoord(s).filter((f) => f.payload.by === 'user').length, 0, 'nothing reaches the Coordinator')
}

// --- gone: taken over --------------------------------------------------------

test("a removed box (the apps' \"unknown box\"): the Coordinator takes the item and hears the user's reply", () => {
  const s = seed()
  convo(s, 'c1', s.box.deviceId)
  const id = answered(s, { convoId: 'c1', reply: 'hi' })
  revokeDevice(s.db, s.box.deviceId)
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS - 60000), 0, 'not before 12 h')
  assert.equal(sweep(s), 1)
  assertTakenOver(s, id, { from: 'c1', reason: 'box_gone' })
  const [m] = toCoord(s)
  assert.equal(m.sender, 'user:alice')
  assert.equal(m.payload.action, 'commented')
  assert.equal(m.payload.by, 'user')
  assert.equal(m.payload.comment.body, 'hi')
  assert.equal(m.payload.origin_convo_id, 'coord-c')
  assert.deepEqual(m.payload.taken_over, { why: 'owner_unreachable', reason: 'box_gone' }, 'the marker says why the item came here')
  // The old conversation's apps hear the move as a quiet marker, and no
  // text event lands there.
  const old = s.frames.filter((f) => f.convo_id === 'c1')
  assert.deepEqual(old.map((f) => [f.type, f.sender, f.payload.action]), [['item', 'journal', 'updated']])
  // Nothing left for a second pass.
  assert.equal(sweep(s, LATER + 2 * STALE_AWAITING_AFTER_MS), 0)
})

test('a missing, archived or finished owner conversation is gone: taken over', () => {
  const s = seed()
  s.setOnline([s.coord.deviceId, s.box.deviceId])
  const gone = answered(s, { convoId: 'nowhere' })
  convo(s, 'arch', s.box.deviceId, 'archived')
  const archived = answered(s, { convoId: 'arch' })
  convo(s, 'run', s.box.deviceId, 'done')
  s.db.prepare("UPDATE conversations SET session_outcome='completed' WHERE id='run'").run()
  const finished = answered(s, { convoId: 'run' })
  assert.equal(sweep(s), 3)
  assertTakenOver(s, gone, { from: 'nowhere', reason: 'gone' })
  assertTakenOver(s, archived, { from: 'arch', reason: 'archived' })
  assertTakenOver(s, finished, { from: 'run', reason: 'finished' })
  assert.equal(toCoord(s).filter((f) => f.payload.action === 'commented').length, 3)
  assert.equal(s.frames.filter((f) => f.convo_id === 'nowhere').length, 0, 'no marker into a conversation that is not there')
})

test('a removed box with a stall still on record is gone, not paused', () => {
  const s = seed()
  convo(s, 'c1', s.box.deviceId)
  s.db.prepare("INSERT INTO conversation_status(convo_id, user_id, reported_at, status) VALUES('c1', ?, ?, ?)").run(s.userId, T0, JSON.stringify({ stall: { kind: 'usage_limit' } }))
  const id = answered(s, { convoId: 'c1' })
  revokeDevice(s.db, s.box.deviceId)
  assert.equal(sweep(s), 1)
  assertTakenOver(s, id, { from: 'c1', reason: 'box_gone' })
})

// --- not gone: never taken over ---------------------------------------------

test('an asleep box the journal can wake keeps its item; the Coordinator hears nothing', () => {
  const s = seed()
  const { calls, waker } = fakeWaker()
  convo(s, 'c1', s.box.deviceId)
  const id = answered(s, { convoId: 'c1' })
  assert.equal(sweep(s, LATER, waker), 0)
  assert.equal(sweep(s, T0 + 10 * STALE_AWAITING_AFTER_MS, waker), 0)
  assert.equal(getItem(s.db, s.userId, id).origin_convo_id, 'c1')
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'agent')
  assert.equal(toCoord(s).length, 0)
  assert.deepEqual(calls, [])
})

test('a reaped or idle session on a connected box keeps its item', () => {
  const s = seed()
  s.setOnline([s.coord.deviceId, s.box.deviceId])
  const ids = ['done', 'waiting'].map((state) => {
    convo(s, `c-${state}`, s.box.deviceId, state)
    return answered(s, { convoId: `c-${state}` })
  })
  assert.equal(sweep(s, T0 + 10 * STALE_AWAITING_AFTER_MS), 0)
  for (const id of ids) assert.equal(getItem(s.db, s.userId, id).awaiting, 'agent')
  assert.equal(toCoord(s).length, 0)
})

test('an offline box that is still paired but cannot be woken goes back to the user, not to the Coordinator', () => {
  const s = seed()
  convo(s, 'c1', s.box.deviceId)
  const id = answered(s, { convoId: 'c1' })
  // No waker at all.
  assert.equal(sweep(s), 1)
  assertHandedBack(s, id, 'offline')
  // And with a waker whose command refused the box (a shut laptop).
  const t = seed()
  const { waker } = fakeWaker()
  convo(t, 'c1', t.box.deviceId)
  const id2 = answered(t, { convoId: 'c1' })
  t.db.prepare('UPDATE devices SET wake_refused_at=? WHERE id=?').run(LATER - H, t.box.deviceId)
  assert.equal(sweep(t, LATER, waker), 1)
  assertHandedBack(t, id2, 'offline')
})

// --- no reachable Coordinator: today's behaviour ----------------------------

test('no Coordinator: a gone owner hands the item back to the user as before', () => {
  const s = seed({ coordinator: false })
  const id = answered(s, { convoId: 'nowhere' })
  assert.equal(sweep(s), 1)
  assertHandedBack(s, id, 'gone')
})

test('an unreachable Coordinator: the item goes back to the user', () => {
  const cases = {
    'its box is offline and cannot be woken': (s) => s.setOnline([]),
    'its box was removed': (s) => revokeDevice(s.db, s.coord.deviceId),
    'its conversation is archived': (s) => s.db.prepare("UPDATE conversations SET session_state='archived' WHERE id='coord-c'").run(),
    'its conversation is gone': (s) => s.db.prepare("UPDATE user_settings SET coordinator_convo_id='nowhere-c' WHERE user_id=?").run(s.userId),
  }
  for (const [name, breakIt] of Object.entries(cases)) {
    const s = seed()
    const id = answered(s, { convoId: 'nowhere' })
    breakIt(s)
    assert.equal(reachableCoordinator(s.db, s.hub, null, s.userId, LATER), null, name)
    assert.equal(sweep(s), 1, name)
    assertHandedBack(s, id, 'gone')
  }
})

test('a Coordinator on an asleep box the journal can wake is reachable: it takes the item and its box is woken', () => {
  const s = seed()
  s.setOnline([])
  const { calls, waker } = fakeWaker()
  const id = answered(s, { convoId: 'nowhere' })
  assert.equal(sweep(s, LATER, waker), 1)
  assertTakenOver(s, id, { from: 'nowhere', reason: 'gone' })
  assert.deepEqual(calls, ['coord'])
})

test('a Coordinator paused on a usage limit is reachable', () => {
  const s = seed()
  s.setOnline([])
  s.db.prepare("INSERT INTO conversation_status(convo_id, user_id, reported_at, status) VALUES('coord-c', ?, ?, ?)").run(s.userId, T0, JSON.stringify({ stall: { kind: 'usage_limit' } }))
  assert.deepEqual(reachableCoordinator(s.db, s.hub, null, s.userId, LATER), { convoId: 'coord-c', deviceId: s.coord.deviceId })
})

// --- items left to the old rule ---------------------------------------------

test("a private box's item never moves to an ordinary Coordinator, even after the box is removed", () => {
  const s = seed()
  pinDevicePrivate(s.db, s.box.deviceId, true)
  convo(s, 'c1', s.box.deviceId)
  const id = answered(s, { convoId: 'c1' })
  revokeDevice(s.db, s.box.deviceId)
  assert.equal(sweep(s), 1)
  assertHandedBack(s, id, 'box_gone')
})

test("an ordinary item never moves to a private box's Coordinator", () => {
  const s = seed()
  pinDevicePrivate(s.db, s.coord.deviceId, true)
  const id = answered(s, { convoId: 'nowhere' })
  assert.equal(sweep(s), 1)
  assertHandedBack(s, id, 'gone')
})

test("a gone conversation's item stays private when a private agent wrote in its thread", () => {
  const s = seed()
  const priv = createAgent(s.db, s.userId, 'vault')
  pinDevicePrivate(s.db, priv.deviceId, true)
  // Filed by the user from the phone, in a private box's conversation that
  // has since been deleted: only the thread still says it was private.
  const { item } = createItem(s.db, { userId: s.userId, kind: 'task', title: 't', originConvoId: 'nowhere', originDeviceId: s.phone.deviceId, createdBy: 'user', now: T0 - 2 * H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'agent', deviceId: priv.deviceId, body: 'private notes', now: T0 - H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: s.phone.deviceId, body: 'go on', now: T0 })
  assert.equal(sweep(s), 1)
  assertHandedBack(s, item.id, 'gone')
})

test('a protected Coordinator box, or a protected old box, never gets or gives an item this way', () => {
  const s = seed()
  s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(s.coord.deviceId)
  const id = answered(s, { convoId: 'nowhere' })
  assert.equal(sweep(s), 1)
  assertHandedBack(s, id, 'gone')
  const t = seed()
  t.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(t.box.deviceId)
  convo(t, 'arch', t.box.deviceId, 'archived')
  const id2 = answered(t, { convoId: 'arch' })
  assert.equal(sweep(t), 1)
  assertHandedBack(t, id2, 'archived')
})

test("an integration's item is left to the integration rules: handed back", () => {
  const s = seed()
  const feed = createAgent(s.db, s.userId, 'ci-feed')
  s.db.prepare("UPDATE devices SET kind='integration' WHERE id=?").run(feed.deviceId)
  const id = answered(s, { convoId: 'nowhere' })
  s.db.prepare('UPDATE items SET filed_by_device_id=? WHERE id=?').run(feed.deviceId, id)
  assert.equal(sweep(s), 1)
  assertHandedBack(s, id, 'gone')
})

test('an item whose owner is the Coordinator itself is not moved to it', () => {
  const s = seed()
  s.setOnline([])
  const id = answered(s, { convoId: 'coord-c', box: s.coord })
  // The Coordinator's box is offline and cannot be woken: unreachable.
  assert.equal(sweep(s), 1)
  assertHandedBack(s, id, 'offline', 'coord-c')
})

// --- what the Coordinator hears ---------------------------------------------

test("the user's replies since the owner last spoke, in order; a withdrawn one and the journal's lines left out", () => {
  const s = seed()
  const { item } = createItem(s.db, { userId: s.userId, kind: 'question', title: 'q', originConvoId: 'nowhere', originDeviceId: s.box.deviceId, createdBy: 'agent', now: T0 - 4 * H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: s.phone.deviceId, body: 'old', now: T0 - 3 * H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'agent', deviceId: s.box.deviceId, body: 'on it', now: T0 - 2 * H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: s.phone.deviceId, body: 'hi', now: T0 - H })
  const gone = addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: s.phone.deviceId, body: 'oops', now: T0 - H / 2 })
  withdrawComment(s.db, { userId: s.userId, itemId: item.id, commentId: gone.comment.id, now: T0 - H / 4 })
  // A journal line (an earlier hand-back) is not the owner speaking.
  s.db.prepare('UPDATE items SET awaiting=? WHERE id=?').run('user', item.id)
  s.db.prepare("INSERT INTO item_comments(id, item_id, user_id, author, device_id, kind, body, created_at) VALUES('jl', ?, ?, 'agent', 0, 'status', 'x', ?)").run(item.id, s.userId, T0 - H / 8)
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: s.phone.deviceId, body: "What's new", now: T0 })
  assert.equal(sweep(s), 1)
  const said = toCoord(s).map((f) => f.payload.comment?.body)
  assert.deepEqual(said, ['hi', "What's new"])
  // Each marker is followed by its old-client text, in the Coordinator's
  // conversation.
  assert.ok(s.frames.some((f) => f.convo_id === 'coord-c' && f.type === 'text' && f.sender === 'user:alice'))
})

test("when the owner spoke after the user, the user's last reply is what the Coordinator hears", () => {
  const s = seed()
  const id = answered(s, { convoId: 'nowhere', replyAt: T0 - H, reply: 'please do X' })
  addComment(s.db, { userId: s.userId, itemId: id, author: 'agent', deviceId: s.box.deviceId, body: 'half done', now: T0 })
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'agent')
  assert.equal(sweep(s), 1)
  assert.deepEqual(toCoord(s).map((f) => f.payload.comment?.body), ['please do X'])
})

test("another session's comment is not the owner answering: the user's replies around it are all delivered", () => {
  const s = seed()
  const other = createAgent(s.db, s.userId, 'onyx')
  convo(s, 'c1', s.box.deviceId)
  convo(s, 'side', other.deviceId, 'waiting')
  const id = answered(s, { convoId: 'c1', replyAt: T0 - 2 * H, reply: 'do X' })
  addComment(s.db, { userId: s.userId, itemId: id, author: 'agent', deviceId: other.deviceId, convoId: 'side', body: 'fyi', now: T0 - H })
  addComment(s.db, { userId: s.userId, itemId: id, author: 'user', deviceId: s.phone.deviceId, body: 'also Y', now: T0 })
  revokeDevice(s.db, s.box.deviceId)
  assert.equal(sweep(s), 1)
  assert.deepEqual(toCoord(s).map((f) => f.payload.comment?.body), ['do X', 'also Y'])
  // The owner's own comment, written in its conversation, does cut off.
  const t = seed()
  convo(t, 'c1', t.box.deviceId)
  const id2 = answered(t, { convoId: 'c1', replyAt: T0 - 2 * H, reply: 'do X' })
  addComment(t.db, { userId: t.userId, itemId: id2, author: 'agent', deviceId: t.box.deviceId, convoId: 'c1', body: 'done X', now: T0 - H })
  addComment(t.db, { userId: t.userId, itemId: id2, author: 'user', deviceId: t.phone.deviceId, body: 'also Y', now: T0 })
  revokeDevice(t.db, t.box.deviceId)
  assert.equal(sweep(t), 1)
  assert.deepEqual(toCoord(t).map((f) => f.payload.comment?.body), ['also Y'])
})

test("on an item the user filed, the owner box's comment with no conversation recorded is the owner answering", () => {
  const s = seed()
  convo(s, 'arch', s.box.deviceId, 'archived')
  const { item } = createItem(s.db, { userId: s.userId, kind: 'task', title: 't', originConvoId: 'arch', originDeviceId: s.phone.deviceId, createdBy: 'user', now: T0 - 3 * H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: s.phone.deviceId, body: 'do X', now: T0 - 2 * H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'agent', deviceId: s.box.deviceId, body: 'done X', now: T0 - H })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: s.phone.deviceId, body: 'also Y', now: T0 })
  assert.equal(sweep(s), 1)
  assert.deepEqual(toCoord(s).map((f) => f.payload.comment?.body), ['also Y'])
})

test('takeover keeps the zone of each reply and the original task', () => {
  const s = seed()
  convo(s, 'lane', s.box.deviceId)
  const { db, userId, phone } = s
  const mark = (item, action, comment, tz) => appendMarker(db, { kind: 'client', userId, deviceId: phone.deviceId, tz }, { item, action, comment })
  const task = createItem(db, { userId, kind: 'task', title: 'Check the list', originConvoId: 'lane', originDeviceId: phone.deviceId, createdBy: 'user', now: T0 })
  mark(task.item, 'created', null, 'Asia/Tokyo')
  const { item } = createItem(db, { userId, kind: 'question', title: 'Which list?', originConvoId: 'lane', originDeviceId: s.box.deviceId, createdBy: 'agent', now: T0 })
  for (const [body, tz] of [['The first one', 'UTC'], ['And the second', 'Europe/Berlin']]) {
    const reply = addComment(db, { userId, itemId: item.id, author: 'user', deviceId: phone.deviceId, body, now: T0 })
    mark(reply.item, 'commented', reply.comment, tz)
  }
  revokeDevice(db, s.box.deviceId)
  assert.equal(sweep(s), 2)
  const rows = db.prepare("SELECT payload, sent_tz FROM events WHERE convo_id='coord-c' AND type='item' ORDER BY seq").all()
  assert.equal(rows.find((r) => JSON.parse(r.payload).action === 'created').sent_tz, 'Asia/Tokyo')
  assert.deepEqual(rows.filter((r) => JSON.parse(r.payload).action === 'commented').map((r) => r.sent_tz), ['UTC', 'Europe/Berlin'])
})

test('a task the user filed and never commented on reaches the Coordinator as filed', () => {
  const s = seed()
  const { item } = createItem(s.db, { userId: s.userId, kind: 'task', title: 'do the thing', body: 'details', originConvoId: 'nowhere', originDeviceId: s.phone.deviceId, createdBy: 'user', now: T0 })
  assert.equal(getItem(s.db, s.userId, item.id).awaiting, 'agent')
  assert.equal(sweep(s), 1)
  const [m] = toCoord(s)
  assert.equal(m.payload.action, 'created')
  assert.equal(m.payload.by, 'user')
  assert.equal(m.sender, 'user:alice')
  assert.deepEqual(m.payload.taken_over, { why: 'owner_unreachable', reason: 'gone' })
})

test('an item handed over or answered since the sweep read it is left alone; a pending offer keeps it out', () => {
  const s = seed()
  s.setOnline([s.coord.deviceId, s.box.deviceId])
  convo(s, 'other', s.box.deviceId, 'waiting')
  const id = answered(s, { convoId: 'nowhere' })
  offerHandover(s.db, { userId: s.userId, itemId: id, toConvoId: 'other', offeredBy: 'user', offeredByDeviceId: s.phone.deviceId, now: T0 })
  assert.equal(sweep(s, LATER + H), 0, 'an offer in flight')
  assert.equal(toCoord(s).length, 0)
})

test('takeovers count towards the per-user cap with hand-backs', () => {
  const s = seed()
  const ids = []
  for (let i = 0; i < 7; i++) ids.push(answered(s, { convoId: `gone-${i}`, replyAt: T0 + i * 60000 }))
  assert.equal(sweep(s, LATER + H), 5)
  assert.equal(ids.filter((id) => getItem(s.db, s.userId, id).origin_convo_id === 'coord-c').length, 5)
  assert.equal(sweep(s, LATER + 2 * H), 2)
})

// --- end to end: the Coordinator's bridge hears the reply, and the next one --

test("end to end: the Coordinator's box receives the user's reply as a turn, and the user's next reply goes there too", async (t) => {
  const s = await startTestServer({ staleAwaiting: false })
  t.after(() => s.close())
  s.db.prepare("INSERT INTO users(name, password_hash, created_at) VALUES('alice','x',0)").run()
  const userId = s.db.prepare("SELECT id FROM users WHERE name='alice'").get().id
  const phone = createClientDevice(s.db, userId, 'phone')
  const coord = createAgent(s.db, userId, 'coord')
  const gone = createAgent(s.db, userId, 'jade')
  upsertConversation(s.db, { id: 'coord-c', ownerUserId: userId, title: 'Coordinator', sessionState: 'waiting', agentDeviceId: coord.deviceId })
  upsertConversation(s.db, { id: 'lane', ownerUserId: userId, title: 'Lane', sessionState: 'waiting', agentDeviceId: gone.deviceId })
  setCoordinatorConvoId(s.db, userId, 'coord-c')
  const now = Date.now()
  const { item } = createItem(s.db, { userId, kind: 'question', title: 'ship it?', originConvoId: 'lane', originDeviceId: gone.deviceId, createdBy: 'agent', now: now - 14 * H })
  addComment(s.db, { userId, itemId: item.id, author: 'user', deviceId: phone.deviceId, body: 'hi', now: now - 13 * H })
  revokeDevice(s.db, gone.deviceId)
  const c = await makeWsClient(s.base, { token: coord.token, cursor: 0 })
  t.after(() => c.close())
  await c.waitFor((f) => f.op === 'hello_ok')
  assert.equal(runStaleAwaiting({ db: s.db, hub: s.hub, log: silent }, now), 1)
  const turn = await c.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.convo_id === 'coord-c' && f.payload.action === 'commented')
  assert.equal(turn.sender, 'user:alice')
  assert.equal(turn.payload.comment.body, 'hi')
  // The user's next reply, through the ordinary route, goes to the new owner.
  const r = await s.http(`/items/${item.id}/comments`, { method: 'POST', token: phone.token, body: { body: "What's new" } })
  assert.equal(r.status, 201)
  const next = await c.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.body === "What's new")
  assert.equal(next.convo_id, 'coord-c')
  assert.equal(next.sender, 'user:alice')
  assert.equal(turn.payload.taken_over?.why, 'owner_unreachable', 'the takeover turn says why the item came here')
  assert.equal(next.payload.taken_over, undefined, 'a later reply is an ordinary one')
})

test('items in their last day before the age limit are all taken over in one pass, on top of the cap', () => {
  const s = seed()
  convo(s, 'c1', s.box.deviceId, 'archived')
  const n = STALE_AWAITING_PER_USER_CAP + 2
  const many = (replyAt) => Array.from({ length: n }, () => answered(s, { convoId: 'c1', replyAt }))
  const lastDay = many(T0)
  const earlier = many(T0 + STALE_AWAITING_SPARE_MS + 1)
  assert.equal(sweep(s, T0 + STALE_AWAITING_MAX_AGE_MS), n + STALE_AWAITING_PER_USER_CAP)
  for (const id of lastDay) assertTakenOver(s, id, { from: 'c1', reason: 'archived' })
  assert.equal(earlier.filter((id) => getItem(s.db, s.userId, id).origin_convo_id === 'coord-c').length, STALE_AWAITING_PER_USER_CAP)
})
