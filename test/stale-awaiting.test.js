import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, upsertDeviceStatus } from '../src/db.js'
import { createAgent } from '../src/auth.js'
import { startTestServer, makeWsClient } from './helpers.js'
import { upsertConversation } from '../src/journal.js'
import { createItem, addComment, getItem, updateItem } from '../src/items.js'
import { runStaleAwaiting, reachableCoordinator, resolveMaxAgeMs, resolveOfflineMs, heldByLabels, parseHoldLabels, STALE_AWAITING_AFTER_MS, STALE_AWAITING_INTERVAL_MS, STALE_AWAITING_MAX_AGE_MS, STALE_AWAITING_OFFLINE_MS, STALE_AWAITING_PER_USER_CAP, STALE_AWAITING_SPARE_MS, STALE_AWAITING_NOTE } from '../src/stale-awaiting.js'

// Items the user answered that wait on an agent which is not running go
// back to the user after 12 h of quiet; anything an agent is still at is
// left alone.

const H = 3600000
const T0 = Date.parse('2026-12-01T09:00:00Z')

function seed() {
  const db = openDb(':memory:')
  db.prepare("INSERT INTO users(name, password_hash, created_at) VALUES('alice','x',0)").run()
  const userId = db.prepare("SELECT id FROM users WHERE name='alice'").get().id
  const box = createAgent(db, userId, 'jade')
  const frames = []
  let connected = []
  const hub = {
    connsOf: () => connected.map((deviceId) => ({ deviceId, ws: { readyState: 1 } })),
    broadcastJournal: (_u, frame) => frames.push(frame),
    sendToClients() {},
    sendToDevice() {},
  }
  const setOnline = (ids) => { connected = ids }
  return { db, userId, box, hub, frames, setOnline }
}

function convo(db, userId, id, deviceId, sessionState) {
  upsertConversation(db, { id, ownerUserId: userId, title: id, sessionState, agentDeviceId: deviceId })
}

// An agent question the user replied to at `replyAt`, owned by `convoId`.
function answered(db, { userId, box, convoId, replyAt = T0 }) {
  const { item } = createItem(db, { userId, kind: 'question', title: 'q', originConvoId: convoId, originDeviceId: box.deviceId, createdBy: 'agent', now: replyAt - H })
  addComment(db, { userId, itemId: item.id, author: 'user', deviceId: 99, body: 'yes', now: replyAt })
  assert.equal(getItem(db, userId, item.id).awaiting, 'agent')
  return item.id
}

// The box's bridge last reported (box_status, a heartbeat every few minutes
// while it is connected) at `at`.
const reported = (s, at, deviceId = s.box.deviceId) => upsertDeviceStatus(s.db, { userId: s.userId, deviceId, status: {}, reportedAt: at })

const silent = { log() {}, error() {} }
const sweep = (s, now) => runStaleAwaiting({ db: s.db, hub: s.hub, log: silent }, now)

test('a reply to a session on an offline box goes back to the user after 12 h, with a note and a marker', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS - 60000), 0, 'not before 12 h')
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + 60000), 1)
  const item = getItem(s.db, s.userId, id)
  assert.equal(item.awaiting, 'user')
  assert.equal(item.state, 'open')
  const status = s.db.prepare("SELECT * FROM item_comments WHERE item_id=? AND kind='status' ORDER BY created_at DESC").get(id)
  assert.equal(status.body, STALE_AWAITING_NOTE)
  assert.equal(status.device_id, 0)
  assert.equal(JSON.parse(status.meta).stale_owner, 'offline')
  assert.equal(s.frames.length, 1)
  assert.equal(s.frames[0].payload.action, 'updated')
  assert.equal(s.frames[0].payload.awaiting, 'user')
  assert.equal(s.frames[0].sender, 'journal')
  // A second pass finds nothing to do.
  assert.equal(sweep(s, T0 + 2 * STALE_AWAITING_AFTER_MS), 0)
})

test('an offline box counts as not running; a running session on a live box is left alone', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'running')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const later = T0 + STALE_AWAITING_AFTER_MS + H
  s.setOnline([s.box.deviceId])
  assert.equal(sweep(s, later), 0, 'running on a connected box')
  s.setOnline([])
  assert.equal(sweep(s, later), 1, 'box offline')
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
})

test('an idle or reaped session on a connected box keeps its item, however long it has been quiet', () => {
  const s = seed()
  s.setOnline([s.box.deviceId])
  const ids = []
  for (const state of ['waiting', 'done']) {
    convo(s.db, s.userId, `c-${state}`, s.box.deviceId, state)
    ids.push(answered(s.db, { userId: s.userId, box: s.box, convoId: `c-${state}` }))
  }
  assert.equal(sweep(s, T0 + 10 * STALE_AWAITING_AFTER_MS), 0)
  for (const id of ids) assert.equal(getItem(s.db, s.userId, id).awaiting, 'agent')
})

test('an archived owner conversation counts as closed', () => {
  const s = seed()
  s.setOnline([s.box.deviceId])
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'archived')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + H), 1)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
})

test('hold labels: none by default; configured ones keep the item with the agent', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const later = T0 + STALE_AWAITING_AFTER_MS + H
  const label = (labels) => {
    const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
    s.db.prepare('UPDATE items SET labels=? WHERE id=?').run(JSON.stringify(labels), id)
    return id
  }
  const held = [label(['waiting-on-review']), label(['Parked']), label(['x', 'revisit:2026-12-07']), label(['revisit: soon'])]
  const due = label(['revisit:2026-11-30'])
  const other = label(['bug'])
  assert.equal(runStaleAwaiting({ db: s.db, hub: s.hub, perUserCap: 100, log: silent }, later), 6, 'no hold labels by default')
  for (const id of [...held, due, other]) s.db.prepare("UPDATE items SET awaiting='agent' WHERE id=?").run(id)
  const holdLabels = parseHoldLabels(' waiting-on-*, PARKED ,revisit:<date>,, ')
  // The hand-back above was activity: the clock starts again from it.
  assert.equal(runStaleAwaiting({ db: s.db, hub: s.hub, holdLabels, log: silent }, later + STALE_AWAITING_AFTER_MS + H), 2)
  for (const id of held) assert.equal(getItem(s.db, s.userId, id).awaiting, 'agent')
  assert.equal(getItem(s.db, s.userId, due).awaiting, 'user')
  assert.equal(getItem(s.db, s.userId, other).awaiting, 'user')
  // A bare revisit date holds to the end of that day; a bad one always holds.
  assert.equal(heldByLabels(['revisit:2026-12-07'], holdLabels, Date.parse('2026-12-07T23:00:00Z')), true)
  assert.equal(heldByLabels(['revisit:2026-12-07'], holdLabels, Date.parse('2026-12-08T00:01:00Z')), false)
  // A day that does not exist does not parse, so it holds rather than
  // rolling over (Date.parse reads 2026-02-30 as 2 March).
  assert.equal(heldByLabels(['revisit:2026-02-30'], holdLabels, T0), true)
  assert.equal(heldByLabels(['revisit:2026-13-01'], holdLabels, T0), true)
  assert.equal(heldByLabels(['revisit:2026-02-28'], holdLabels, T0), false)
  assert.equal(heldByLabels('["waiting-on-vendor"]', holdLabels, T0), true)
  assert.equal(heldByLabels(['waitingroom', 'parked-car', 'revisited'], holdLabels, T0), false)
  assert.deepEqual(parseHoldLabels(undefined), [])
  assert.deepEqual(parseHoldLabels(''), [])
})

test('a finished child run counts as gone even on a connected box; a plain done session does not', () => {
  const s = seed()
  s.setOnline([s.box.deviceId])
  convo(s.db, s.userId, 'run', s.box.deviceId, 'done')
  s.db.prepare("UPDATE conversations SET session_outcome='completed' WHERE id='run'").run()
  convo(s.db, s.userId, 'plain', s.box.deviceId, 'done')
  const run = answered(s.db, { userId: s.userId, box: s.box, convoId: 'run' })
  const plain = answered(s.db, { userId: s.userId, box: s.box, convoId: 'plain' })
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + H), 1)
  assert.equal(getItem(s.db, s.userId, run).awaiting, 'user')
  assert.equal(getItem(s.db, s.userId, plain).awaiting, 'agent')
  const status = s.db.prepare("SELECT meta FROM item_comments WHERE item_id=? AND kind='status'").get(run)
  assert.equal(JSON.parse(status.meta).stale_owner, 'finished')
})

test('a refused wake counts until the box is next seen, not only for a day', () => {
  const s = seed()
  const { calls, waker } = fakeWaker()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const later = T0 + 3 * 86400000
  // Refused two days before the sweep, box not seen since: still dead.
  s.db.prepare('UPDATE devices SET last_seen_at=?, wake_refused_at=? WHERE id=?').run(T0 - 2 * H, T0 - H, s.box.deviceId)
  const run = (now) => runStaleAwaiting({ db: s.db, hub: s.hub, waker, log: silent }, now)
  // Seen after the refusal: asleep again, kept.
  s.db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(T0, s.box.deviceId)
  assert.equal(run(later), 0)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'agent')
  s.db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(T0 - 2 * H, s.box.deviceId)
  assert.equal(run(later), 1)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
  assert.deepEqual(calls, [])
})

test('a missing owner conversation counts as gone', () => {
  const s = seed()
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'nowhere' })
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + H), 1)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
})

test('recent agent activity resets the clock', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  addComment(s.db, { userId: s.userId, itemId: id, author: 'agent', deviceId: s.box.deviceId, body: 'on it', now: T0 + 6 * H })
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + H), 0)
  assert.equal(sweep(s, T0 + 6 * H + STALE_AWAITING_AFTER_MS + H), 1)
})

test("an agent's own backlog task, never touched by the user, stays with the agent", () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const { item } = createItem(s.db, { userId: s.userId, kind: 'task', title: 't', originConvoId: 'c1', originDeviceId: s.box.deviceId, createdBy: 'agent', now: T0 })
  assert.equal(item.awaiting, 'agent')
  assert.equal(sweep(s, T0 + 10 * STALE_AWAITING_AFTER_MS), 0)
})

test('a task the user filed for a gone session comes back to them', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'archived')
  const { item } = createItem(s.db, { userId: s.userId, kind: 'task', title: 't', originConvoId: 'c1', originDeviceId: s.box.deviceId, createdBy: 'user', now: T0 })
  assert.equal(item.awaiting, 'agent')
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + H), 1)
})

test('closed items and items awaiting the user are left alone', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  updateItem(s.db, { userId: s.userId, itemId: id, fields: { awaiting: 'user' }, now: T0 })
  assert.equal(sweep(s, T0 + 10 * STALE_AWAITING_AFTER_MS), 0)
})

test('notices are created awaiting the user whatever the caller passes', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'running')
  const { item } = createItem(s.db, { userId: s.userId, kind: 'notice', title: 'n', awaiting: 'agent', originConvoId: 'c1', originDeviceId: s.box.deviceId, createdBy: 'agent', now: T0 })
  assert.equal(item.awaiting, 'user')
  const { item: none } = createItem(s.db, { userId: s.userId, kind: 'notice', title: 'n2', awaiting: null, originConvoId: 'c1', originDeviceId: s.box.deviceId, createdBy: 'agent', now: T0 })
  assert.equal(none.awaiting, 'user')
})

test("an agent's answer on a notice the user replied to puts it back with the user", () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'running')
  const { item } = createItem(s.db, { userId: s.userId, kind: 'notice', title: 'n', originConvoId: 'c1', originDeviceId: s.box.deviceId, createdBy: 'agent', now: T0 })
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'user', deviceId: 99, body: 'why?', now: T0 + 1 })
  assert.equal(getItem(s.db, s.userId, item.id).awaiting, 'agent')
  addComment(s.db, { userId: s.userId, itemId: item.id, author: 'agent', deviceId: s.box.deviceId, body: 'because', now: T0 + 2 })
  assert.equal(getItem(s.db, s.userId, item.id).awaiting, 'user')
  // A question keeps the old rule: a plain agent comment does not hand it back.
  const q = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  addComment(s.db, { userId: s.userId, itemId: q, author: 'agent', deviceId: s.box.deviceId, body: 'noted', now: T0 + 3 })
  assert.equal(getItem(s.db, s.userId, q).awaiting, 'agent')
})

test('a session stalled on a usage limit is paused, not gone', async () => {
  const { upsertConvoStatus } = await import('../src/convo-status.js')
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'waiting')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  upsertConvoStatus(s.db, { userId: s.userId, convoId: 'c1', status: { model: 'x', stall: { kind: 'usage_limit', resets_at: '2026-12-03T00:00:00Z' } }, reportedAt: T0 })
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + H), 0)
  upsertConvoStatus(s.db, { userId: s.userId, convoId: 'c1', status: { model: 'x' }, reportedAt: T0 + 1 })
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + H), 1)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
})

test("a contributor's item is left alone: their session is not ours to see", () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  s.db.prepare('UPDATE items SET contributor_user_id=? WHERE id=?').run(s.userId, id)
  assert.equal(sweep(s, T0 + 10 * STALE_AWAITING_AFTER_MS), 0)
})

function fakeWaker() {
  const calls = []
  return { calls, waker: { enabled: true, wake: (name) => { calls.push(name); return true } } }
}

test('an offline box the journal can wake is only asleep: kept, and the sweep does not wake it', () => {
  const s = seed()
  const { calls, waker } = fakeWaker()
  const run = (now) => runStaleAwaiting({ db: s.db, hub: s.hub, waker, log: silent }, now)
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const asleep = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const mac = createAgent(s.db, s.userId, 'mac')
  s.db.prepare('UPDATE devices SET wake_refused_at=? WHERE id=?').run(T0, mac.deviceId)
  convo(s.db, s.userId, 'c2', mac.deviceId, 'waiting')
  const refused = answered(s.db, { userId: s.userId, box: mac, convoId: 'c2' })
  assert.equal(run(T0 + STALE_AWAITING_AFTER_MS + H), 1, 'only the box whose wake was refused')
  assert.equal(run(T0 + 5 * STALE_AWAITING_AFTER_MS), 0)
  assert.deepEqual(calls, [])
  assert.equal(getItem(s.db, s.userId, asleep).awaiting, 'agent')
  assert.equal(getItem(s.db, s.userId, refused).awaiting, 'user')
})

test('a PATCH to awaiting agent on a notice lands as user; on a question it is kept', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'running')
  const { item: n } = createItem(s.db, { userId: s.userId, kind: 'notice', title: 'n', originConvoId: 'c1', originDeviceId: s.box.deviceId, createdBy: 'agent', now: T0 })
  assert.equal(updateItem(s.db, { userId: s.userId, itemId: n.id, fields: { awaiting: 'agent' }, now: T0 + 1 }).awaiting, 'user')
  assert.equal(updateItem(s.db, { userId: s.userId, itemId: n.id, fields: { awaiting: null }, now: T0 + 2 }).awaiting, null)
  const { item: q } = createItem(s.db, { userId: s.userId, kind: 'question', title: 'q', originConvoId: 'c1', originDeviceId: s.box.deviceId, createdBy: 'agent', now: T0 })
  assert.equal(updateItem(s.db, { userId: s.userId, itemId: q.id, fields: { awaiting: 'agent' }, now: T0 + 3 }).awaiting, 'agent')
})

test('at most 5 items go back to one user per pass, newest first', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const ids = []
  for (let k = 0; k < 7; k++) ids.push(answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1', replyAt: T0 + k * 60000 }))
  const later = T0 + STALE_AWAITING_AFTER_MS + H
  assert.equal(sweep(s, later), 5)
  const back = ids.filter((id) => getItem(s.db, s.userId, id).awaiting === 'user')
  assert.deepEqual(back, ids.slice(2), 'the five most recently active')
  assert.equal(sweep(s, later + 15 * 60000), 2, 'the rest on the next pass')
})

test('items in their last day before the age limit all go back in one pass, whatever the cap, and leave the cap to the others', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const now = T0 + STALE_AWAITING_MAX_AGE_MS
  const many = (n, replyAt) => Array.from({ length: n }, () => answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1', replyAt }))
  const past = many(1, T0 - 1)
  const lastDay = [...many(4, T0), ...many(4, T0 + STALE_AWAITING_SPARE_MS)]
  const earlier = many(STALE_AWAITING_PER_USER_CAP + 2, T0 + STALE_AWAITING_SPARE_MS + 1)
  const back = (ids) => ids.filter((id) => getItem(s.db, s.userId, id).awaiting === 'user').length
  assert.equal(sweep(s, now), lastDay.length + STALE_AWAITING_PER_USER_CAP)
  assert.equal(back(lastDay), lastDay.length, 'every one in its last day')
  assert.equal(back(earlier), STALE_AWAITING_PER_USER_CAP, 'the others still a few at a time')
  assert.equal(back(past), 0, 'past the limit: left alone')
})

test('the last day follows a configured age limit', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const n = STALE_AWAITING_PER_USER_CAP + 2
  for (let k = 0; k < n; k++) answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const maxAgeMs = 3 * 86400000
  const run = (now) => {
    s.db.exec('SAVEPOINT probe')
    const moved = runStaleAwaiting({ db: s.db, hub: s.hub, maxAgeMs, log: silent }, now)
    s.db.exec('ROLLBACK TO probe; RELEASE probe')
    return moved
  }
  const lastDay = T0 + maxAgeMs - STALE_AWAITING_SPARE_MS
  assert.equal(run(lastDay - 1), STALE_AWAITING_PER_USER_CAP)
  assert.equal(run(lastDay), n)
})

test('a hold label still keeps an item in its last day', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  s.db.prepare('UPDATE items SET labels=? WHERE id=?').run(JSON.stringify(['parked']), id)
  const run = (holdLabels) => runStaleAwaiting({ db: s.db, hub: s.hub, holdLabels, log: silent }, T0 + STALE_AWAITING_MAX_AGE_MS - H)
  assert.equal(run(parseHoldLabels('parked')), 0)
  assert.equal(run([]), 1)
})

test('items last active more than 14 days ago are left alone; the limit is configurable', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const old = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1', replyAt: T0 })
  const now = T0 + 15 * 86400000
  assert.equal(sweep(s, now), 0)
  assert.equal(getItem(s.db, s.userId, old).awaiting, 'agent')
  assert.equal(runStaleAwaiting({ db: s.db, hub: s.hub, maxAgeMs: 30 * 86400000, log: silent }, now), 1)
  assert.equal(resolveMaxAgeMs('30'), 30 * 86400000)
  assert.equal(resolveMaxAgeMs(undefined), 14 * 86400000)
})

test('an agent hello stamps last_seen_at at once, so an earlier refused wake stops counting', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  s.db.prepare("INSERT INTO users(name, password_hash, created_at) VALUES('alice','x',0)").run()
  const userId = s.db.prepare("SELECT id FROM users WHERE name='alice'").get().id
  const box = createAgent(s.db, userId, 'jade')
  // Seen ten minutes ago, refused five minutes ago: touchDevice alone would
  // not refresh last_seen_at for another 50 minutes.
  const now = Date.now()
  s.db.prepare('UPDATE devices SET last_seen_at=?, wake_refused_at=? WHERE id=?').run(now - 600000, now - 300000, box.deviceId)
  const c = await makeWsClient(s.base, { token: box.token, cursor: 0 })
  t.after(() => c.close())
  await c.waitFor((f) => f.op === 'hello_ok')
  const dev = s.db.prepare('SELECT last_seen_at, wake_refused_at FROM devices WHERE id=?').get(box.deviceId)
  assert.ok(dev.last_seen_at > dev.wake_refused_at)
})

test('a refused wake counts for its first day even if the box was seen since; after that, seen since means asleep', () => {
  const s = seed()
  const { calls, waker } = fakeWaker()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const at = T0 + STALE_AWAITING_AFTER_MS + H
  const run = (now) => runStaleAwaiting({ db: s.db, hub: s.hub, waker, log: silent }, now)
  // Past the refusal window, seen after the refusal: asleep, kept.
  s.db.prepare('UPDATE devices SET wake_refused_at=?, last_seen_at=? WHERE id=?').run(at - 26 * H, at - 25 * H, s.box.deviceId)
  assert.equal(run(at), 0)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'agent')
  // Refused, said hello and disconnected, all inside the window: wakes
  // still honour the refusal, so nothing would start the box. Back to the user.
  s.db.prepare('UPDATE devices SET wake_refused_at=?, last_seen_at=? WHERE id=?').run(at - 3 * H, at - 2 * H, s.box.deviceId)
  assert.equal(run(at), 1)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
  assert.deepEqual(calls, [])
})

test('a box offline only overnight keeps its items; one unseen for a day hands them back', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const seen = T0 + 8 * H
  reported(s, seen)
  assert.equal(sweep(s, T0 + STALE_AWAITING_AFTER_MS + H), 0, 'quiet for 13 h, offline for 5')
  assert.equal(sweep(s, seen + STALE_AWAITING_OFFLINE_MS - 60000), 0, 'offline for just under a day')
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'agent')
  assert.equal(sweep(s, seen + STALE_AWAITING_OFFLINE_MS), 1, 'offline for a day')
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
})

test('the offline grace is for offline boxes only: an archived chat or a removed box still counts at once', () => {
  const s = seed()
  const now = T0 + STALE_AWAITING_AFTER_MS + H
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'archived')
  const archived = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const old = createAgent(s.db, s.userId, 'mac')
  convo(s.db, s.userId, 'c2', old.deviceId, 'done')
  const removed = answered(s.db, { userId: s.userId, box: old, convoId: 'c2' })
  reported(s, now - H)
  reported(s, now - H, old.deviceId)
  s.db.prepare('DELETE FROM devices WHERE id=?').run(old.deviceId)
  assert.equal(sweep(s, now), 2)
  for (const id of [archived, removed]) assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
})

test('a short time offline does not make the Coordinator reachable for a takeover', () => {
  const s = seed()
  const now = T0 + STALE_AWAITING_AFTER_MS + H
  convo(s.db, s.userId, 'coord', s.box.deviceId, 'done')
  reported(s, now - H)
  s.db.prepare('INSERT INTO user_settings(user_id, coordinator_convo_id, updated_at) VALUES(?,?,?)').run(s.userId, 'coord', now)
  assert.equal(reachableCoordinator(s.db, s.hub, null, s.userId, now), null)
  s.setOnline([s.box.deviceId])
  assert.deepEqual(reachableCoordinator(s.db, s.hub, null, s.userId, now), { convoId: 'coord', deviceId: s.box.deviceId })
})

test('the offline time is configurable in hours; 0 counts a box as unreachable at once', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const now = T0 + STALE_AWAITING_AFTER_MS + H
  reported(s, now - 2 * H)
  assert.equal(runStaleAwaiting({ db: s.db, hub: s.hub, offlineMs: 3 * H, log: silent }, now), 0)
  // 0 is at once even when the journal's clock went back after the report.
  reported(s, now + H)
  assert.equal(runStaleAwaiting({ db: s.db, hub: s.hub, offlineMs: 0, log: silent }, now), 1)
  assert.equal(resolveOfflineMs('48'), 48 * H)
  assert.equal(resolveOfflineMs('0'), 0)
  assert.equal(resolveOfflineMs(undefined), STALE_AWAITING_OFFLINE_MS)
  assert.equal(resolveOfflineMs('soon'), STALE_AWAITING_OFFLINE_MS)
  assert.equal(resolveOfflineMs('-1'), STALE_AWAITING_OFFLINE_MS)
})

test('calls with the box\'s token do not count as the box being here: only its bridge\'s own report does', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const now = T0 + STALE_AWAITING_AFTER_MS + H
  // A script on the box still calls the journal; its bridge never reported.
  s.db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(now - 60000, s.box.deviceId)
  assert.equal(sweep(s, now), 1)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
})

test('an item close to the age limit is not kept for its box: it goes back while the sweep still sees it', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const id = answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' })
  const limit = T0 + STALE_AWAITING_MAX_AGE_MS
  // The wait ends a day before the limit: kept. A minute later: not.
  const seen = limit - STALE_AWAITING_OFFLINE_MS - 24 * H
  reported(s, seen)
  assert.equal(sweep(s, seen + H), 0)
  reported(s, seen + 60000)
  assert.equal(sweep(s, seen + H), 1)
  assert.equal(getItem(s.db, s.userId, id).awaiting, 'user')
})

test('a backlog kept for its box as long as allowed all goes back before the age limit, a few per sweep', () => {
  const s = seed()
  convo(s.db, s.userId, 'c1', s.box.deviceId, 'done')
  const ids = Array.from({ length: 2 * STALE_AWAITING_PER_USER_CAP + 1 }, () => answered(s.db, { userId: s.userId, box: s.box, convoId: 'c1' }))
  const limit = T0 + STALE_AWAITING_MAX_AGE_MS
  // The latest report that still keeps them, to the minute.
  let seen = limit - STALE_AWAITING_OFFLINE_MS
  for (;; seen -= 60000) {
    reported(s, seen)
    s.db.exec('SAVEPOINT probe')
    const moved = sweep(s, seen + 1)
    s.db.exec('ROLLBACK TO probe; RELEASE probe')
    if (!moved) break
  }
  for (let t = seen + STALE_AWAITING_OFFLINE_MS; t < limit; t += STALE_AWAITING_INTERVAL_MS) sweep(s, t)
  assert.deepEqual(ids.filter((id) => getItem(s.db, s.userId, id).awaiting !== 'user'), [])
})
