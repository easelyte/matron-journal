import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { append, upsertConversation } from '../src/journal.js'
import { createItem, addComment } from '../src/items.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { setNoticesEnabled } from '../src/settings.js'
import {
  validRanges, addSeenRanges, seenRanges, legacyReadAsSeen, markDeviceUsesRanges, markItemSeen,
  listUnseen, flagRefs, pruneFlags, validRef,
} from '../src/seen.js'
import { inNudgeHours, resolveNudgeTz, runUnseenNudge } from '../src/unseen-nudge.js'

async function world() {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const agent = createAgent(db, alice.id, 'box-a')
  const priv = createAgent(db, alice.id, 'priv-box')
  pinDevicePrivate(db, priv.deviceId, true)
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agent.deviceId })
  upsertConversation(db, { id: 'c2', ownerUserId: alice.id, title: 'C2', agentDeviceId: agent.deviceId })
  upsertConversation(db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: agent.deviceId })
  upsertConversation(db, { id: 'pc', ownerUserId: alice.id, title: 'Private', agentDeviceId: priv.deviceId })
  const say = (convoId, body, sender = 'agent:box-a', type = 'text', payload = null) =>
    append(db, { userId: alice.id, convoId, sender, type, payload: payload ?? { body, from: 'assistant' } }).seq
  const later = Date.now() + 3 * 3600000
  return { db, alice, agent, priv, say, later }
}

test('validRanges: shape, bounds, cap; empty is a registration', () => {
  assert.deepEqual(validRanges([]), [])
  assert.deepEqual(validRanges([[1, 1], [3, 9]]), [[1, 1], [3, 9]])
  for (const bad of [null, {}, [[0, 1]], [[2, 1]], [[1]], [[1, 2, 3]], [['1', 2]], [[1.5, 2]], Array(65).fill([1, 1])]) {
    assert.equal(validRanges(bad), null, JSON.stringify(bad).slice(0, 40))
  }
})

test('addSeenRanges: clips to the head, merges overlaps and gaps holding only other conversations', async () => {
  const { db, alice, say } = await world()
  const a = say('c1', 'one')
  const other = say('c2', 'elsewhere')
  const b = say('c1', 'two')
  const c = say('c1', 'three')
  addSeenRanges(db, alice.id, 'c1', [[a, a]])
  addSeenRanges(db, alice.id, 'c1', [[b, b]])
  // The gap between a and b holds only c2's event: one range.
  assert.deepEqual(seenRanges(db, alice.id, 'c1'), [[a, b]])
  addSeenRanges(db, alice.id, 'c1', [[c, c + 1000]])
  assert.deepEqual(seenRanges(db, alice.id, 'c1'), [[a, c]])
  assert.ok(other > a)
  assert.throws(() => addSeenRanges(db, alice.id, 'nope', [[1, 1]]), /not_found/)
})

test('addSeenRanges: an unseen message of the same conversation keeps two ranges apart', async () => {
  const { db, alice, say } = await world()
  const a = say('c1', 'one')
  say('c1', 'missed')
  const c = say('c1', 'three')
  addSeenRanges(db, alice.id, 'c1', [[a, a], [c, c]])
  assert.deepEqual(seenRanges(db, alice.id, 'c1'), [[a, a], [c, c]])
})

test('legacy fallback: a client read_marker counts as seen until the device reports ranges', async () => {
  const { db, alice, say } = await world()
  const client = createAgent(db, alice.id, 'phone') // any device id will do for the table
  const a = say('c1', 'one')
  assert.equal(legacyReadAsSeen(db, alice.id, 'c1', client.deviceId, a), true)
  assert.deepEqual(seenRanges(db, alice.id, 'c1'), [[1, a]])
  const b = say('c1', 'two')
  markDeviceUsesRanges(db, client.deviceId)
  assert.equal(legacyReadAsSeen(db, alice.id, 'c1', client.deviceId, b), false)
  assert.deepEqual(seenRanges(db, alice.id, 'c1'), [[1, a]])
})

test('listUnseen: unseen agent text only; own messages, tool output and seen ones are left out', async () => {
  const { db, alice, say, later } = await world()
  const seen = say('c1', 'you saw this')
  say('c1', 'my own words', 'user:alice')
  say('c1', null, 'agent:box-a', 'tool_output', { text: 'ls' })
  const missed = say('c1', 'you missed this')
  addSeenRanges(db, alice.id, 'c1', [[seen, seen]])
  const { entries } = listUnseen(db, alice.id, { now: later, importance: 'all' })
  assert.deepEqual(entries.map((e) => e.ref), [`msg:c1:${missed}`])
  assert.equal(entries[0].snippet, 'you missed this')
  assert.equal(entries[0].convo_title, 'C1')
})

test('listUnseen: a no-op closing line is listed but not raised as final', async () => {
  const { db, alice, say, later } = await world()
  const room = [{ kind: 'room_message', ref: 'room:r1#4' }]
  const cases = [
    ['c1', { body: 'clear', from: 'assistant' }, []],
    ['c2', { body: 'I told the hub "clear" for this dandev1 bridge restart.', from: 'assistant', turn_causes: room }, []],
    ['pc', { body: 'Done, PR 140 is open and the tests pass.', from: 'assistant', turn_causes: [{ kind: 'user_message', ref: 'u1' }] }, ['final']],
  ]
  upsertConversation(db, { id: 'c3', ownerUserId: alice.id, title: 'C3' })
  cases.push(['c3', { body: 'x'.repeat(201), from: 'assistant', turn_causes: room }, ['final']])
  const seqs = cases.map(([convo, payload]) => say(convo, null, 'agent:ang', 'text', payload))
  for (const [convo] of cases) upsertConversation(db, { id: convo, ownerUserId: alice.id, sessionState: 'waiting' })
  const all = listUnseen(db, alice.id, { now: later, importance: 'all' }).entries
  cases.forEach(([convo, , reasons], i) => {
    assert.deepEqual(all.find((e) => e.ref === `msg:${convo}:${seqs[i]}`)?.reasons, reasons, convo)
  })
})

test('listUnseen: a line posted into an agent room is listed but never final', async () => {
  const { db, alice, say, later } = await world()
  const restart = 'Restarts of journal are coming. Nothing to reply.'
  const cases = [
    ['c1', { body: restart, from: 'agent', from_session: { convo_id: 'hub', title: 'Hub' } }, []],
    ['c2', { body: restart, from: 'agent' }, []],
    ['pc', { body: restart, from: 'assistant' }, ['final']],
  ]
  const seqs = cases.map(([convo, payload]) => say(convo, null, 'agent:ang', 'text', payload))
  for (const [convo] of cases) upsertConversation(db, { id: convo, ownerUserId: alice.id, sessionState: 'waiting' })
  const all = listUnseen(db, alice.id, { now: later, importance: 'all' }).entries
  cases.forEach(([convo, , reasons], i) => {
    assert.deepEqual(all.find((e) => e.ref === `msg:${convo}:${seqs[i]}`)?.reasons, reasons, convo)
  })
})

test('listUnseen: reasons — final message of a waiting session, unanswered prompt, failure', async () => {
  const { db, alice, say, later } = await world()
  say('c1', 'working on it')
  const last = say('c1', 'done, PR is up')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, sessionState: 'waiting' })
  const q = say('c2', null, 'agent:box-a', 'prompt', { question: 'Which box?' })
  const answered = say('c2', null, 'agent:box-a', 'prompt', { question: 'Old question' })
  say('c2', 'opal', 'user:alice')
  const open = say('c2', null, 'agent:box-a', 'prompt', { question: 'Deploy now?' })
  const failed = say('c2', null, 'journal', 'spawn_outcome', { request_id: 'r1', outcome: 'failed' })
  const important = listUnseen(db, alice.id, { now: later }).entries
  const byRef = Object.fromEntries(important.map((e) => [e.ref, e.reasons]))
  assert.deepEqual(byRef[`msg:c2:${open}`], ['prompt'])
  assert.deepEqual(byRef[`msg:c2:${failed}`], ['failure'])
  assert.deepEqual(byRef[`msg:c1:${last}`], ['final'])
  assert.equal(byRef[`msg:c2:${answered}`], undefined) // answered since (the user spoke after it)
  assert.equal(byRef[`msg:c2:${q}`], undefined) // also answered: the reply came after both
  assert.ok(important.every((e) => e.important))
  // 'all' adds the rest, important first.
  const all = listUnseen(db, alice.id, { now: later, importance: 'all' }).entries
  const firstOther = all.findIndex((e) => !e.important)
  assert.ok(firstOther > 0 && all.slice(firstOther).every((e) => !e.important))
  assert.ok(all.some((e) => e.snippet === 'working on it' && !e.important))
})

test('listUnseen: age window, the Coordinator conversation, private conversations, flags', async () => {
  const { db, alice, say, later } = await world()
  setCoordinatorConvoId(db, alice.id, 'coord')
  const m = say('c1', 'hello')
  say('coord', 'status update')
  say('pc', 'private words')
  // Too fresh: inside older_than.
  assert.equal(listUnseen(db, alice.id, { importance: 'all' }).entries.length, 0)
  let refs = listUnseen(db, alice.id, { now: later, importance: 'all' }).entries.map((e) => e.ref)
  assert.ok(refs.includes(`msg:c1:${m}`)); assert.ok(refs.includes(`msg:pc:${m + 2}`))
  assert.ok(!refs.some((r) => r.startsWith('msg:coord:')))
  refs = listUnseen(db, alice.id, { now: later, importance: 'all', excludePrivateOwned: true }).entries.map((e) => e.ref)
  assert.ok(!refs.some((r) => r.startsWith('msg:pc:')))
  // Too old: outside since.
  assert.equal(listUnseen(db, alice.id, { now: later + 10 * 86400000, importance: 'all' }).entries.length, 0)
  flagRefs(db, alice.id, [`msg:c1:${m}`], 'coord')
  refs = listUnseen(db, alice.id, { now: later, importance: 'all' }).entries.map((e) => e.ref)
  assert.ok(!refs.includes(`msg:c1:${m}`))
  assert.ok(listUnseen(db, alice.id, { now: later, importance: 'all', includeFlagged: true }).entries.some((e) => e.ref === `msg:c1:${m}`))
  assert.equal(pruneFlags(db, 1000, Date.now() + 5000), 1)
})

test('listUnseen: sender = mine only, no items', async () => {
  const { db, alice, agent, say, later } = await world()
  say('c1', 'from box-a')
  say('c1', 'from a peer', 'agent:elm')
  createItem(db, { userId: alice.id, kind: 'question', title: 'Q?', originConvoId: 'c1', originDeviceId: agent.deviceId, createdBy: 'agent' })
  const { entries } = listUnseen(db, alice.id, { now: later, importance: 'all', convoId: 'c1', sender: 'agent:box-a' })
  assert.deepEqual(entries.map((e) => e.snippet), ['from box-a'])
})

test('listUnseen: items — awaiting the user until seen; new agent comments re-open; the user engaging counts (notices off)', async () => {
  const { db, alice, agent, later } = await world()
  setNoticesEnabled(db, alice.id, false)
  const t0 = Date.now()
  const { item } = createItem(db, { userId: alice.id, kind: 'question', title: 'Which option?', awaiting: 'user', originConvoId: 'c1', originDeviceId: agent.deviceId, createdBy: 'agent', now: t0 })
  let e = listUnseen(db, alice.id, { now: later }).entries.find((x) => x.kind === 'item')
  assert.equal(e.item_num, item.num); assert.deepEqual(e.reasons, ['awaiting_user', 'question']); assert.equal(e.ref, `item:${item.id}:${t0}`)
  markItemSeen(db, alice.id, item.id, 0)
  assert.equal(listUnseen(db, alice.id, { now: later }).entries.length, 0)
  addComment(db, { userId: alice.id, itemId: item.id, author: 'agent', deviceId: agent.deviceId, body: 'One more thing', now: t0 + 10 })
  e = listUnseen(db, alice.id, { now: later }).entries.find((x) => x.kind === 'item')
  assert.equal(e.ref, `item:${item.id}:${t0 + 10}`); assert.match(e.snippet, /One more thing/)
  addComment(db, { userId: alice.id, itemId: item.id, author: 'user', deviceId: agent.deviceId, body: 'ok', now: t0 + 20 })
  assert.equal(listUnseen(db, alice.id, { now: later }).entries.length, 0)
  assert.throws(() => markItemSeen(db, alice.id, 'it_nope', 0), /not_found/)
})

test('validRef', () => {
  for (const ok of ['msg:c1:12', 'msg:a:b:c:3', 'item:it_ab12:1759250000000']) assert.ok(validRef(ok), ok)
  for (const bad of ['msg:c1', 'msg::1', 'item:x', 'nope', 12, 'msg:c1:1x']) assert.ok(!validRef(bad), String(bad))
})

test('inNudgeHours: 07:00–22:00 in the nudge zone (Europe/London by default)', () => {
  assert.equal(inNudgeHours(Date.UTC(2026, 0, 15, 6, 59), 'Europe/London'), false) // GMT
  assert.equal(inNudgeHours(Date.UTC(2026, 0, 15, 7, 0), 'Europe/London'), true)
  assert.equal(inNudgeHours(Date.UTC(2026, 6, 15, 6, 0), 'Europe/London'), true) // 07:00 BST
  assert.equal(inNudgeHours(Date.UTC(2026, 6, 15, 21, 0), 'Europe/London'), false) // 22:00 BST
  assert.equal(inNudgeHours(Date.UTC(2026, 0, 15, 6, 59), 'Europe/Paris'), true) // 07:59 CET
  assert.equal(inNudgeHours(Date.UTC(2026, 0, 15, 21, 0), 'Europe/Paris'), false) // 22:00 CET
  assert.equal(resolveNudgeTz(undefined), 'Europe/London')
  assert.equal(resolveNudgeTz('America/New_York'), 'America/New_York')
})

test('runUnseenNudge reads zones together and checks daytime once per zone per pass', async (t) => {
  const { db, alice } = await world()
  setCoordinatorConvoId(db, alice.id, 'coord')
  const bob = await createUser(db, 'bob', 'pw')
  const box = createAgent(db, bob.id, 'box-a')
  upsertConversation(db, { id: 'work', ownerUserId: bob.id, title: 'Work', agentDeviceId: box.deviceId })
  setCoordinatorConvoId(db, bob.id, 'work')
  db.prepare("UPDATE users SET time_zone='UTC', time_zone_set_at=1").run()
  const prepare = t.mock.method(db, 'prepare')
  const format = t.mock.method(Intl, 'DateTimeFormat')
  const hub = { connsOf: () => [] }
  for (const hour of [1, 12]) await runUnseenNudge({ db, hub }, Date.UTC(2026, 0, 1, hour))
  const hours = format.mock.calls.filter((c) => c.arguments[1]?.hour)
  assert.equal(hours.length, 2)
  assert.equal(prepare.mock.calls.filter((c) => /\busers\b/i.test(c.arguments[0])).length, 2)
})

test('runUnseenNudge: once per entry, hourly at most, only when the Coordinator is connected', async () => {
  const { db, alice, agent, say } = await world()
  setCoordinatorConvoId(db, alice.id, 'coord')
  const last = say('c1', 'finished')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, sessionState: 'done' })
  const frames = []
  let connected = false
  const hub = {
    connsOf: () => (connected ? [{ deviceId: agent.deviceId, ws: { readyState: 1 } }] : []),
    sendToDevice: (userId, deviceId, frame) => frames.push({ deviceId, frame }),
  }
  // Pick a time 3 h after the message that falls inside UK waking hours.
  let now = Date.now() + 3 * 3600000
  while (!inNudgeHours(now)) now += 3600000
  assert.equal(await runUnseenNudge({ db, hub }, now), 0) // Coordinator offline: nothing recorded
  connected = true
  const night = ['UTC', 'Etc/GMT+8', 'Etc/GMT-8'].find((tz) => !inNudgeHours(now, tz))
  db.prepare('UPDATE users SET time_zone=?, time_zone_set_at=1 WHERE id=?').run(night, alice.id)
  assert.equal(await runUnseenNudge({ db, hub }, now), 0)
  db.prepare("UPDATE users SET time_zone='Europe/London', time_zone_set_at=NULL WHERE id=?").run(alice.id)
  assert.equal(await runUnseenNudge({ db, hub }, now), 1)
  assert.equal(frames[0].frame.kind, 'unseen'); assert.equal(frames[0].frame.count, 1)
  assert.equal(frames[0].frame.entries[0].ref, `msg:c1:${last}`)
  assert.equal(await runUnseenNudge({ db, hub }, now + 2 * 3600000), 0) // already covered (or out of hours)
  assert.equal(frames.length, 1)
})

test('listUnseen: a button answer (prompt_reply) answers a prompt; a read_marker does not', async () => {
  const { db, alice, say, later } = await world()
  const q = say('c1', null, 'agent:box-a', 'prompt', { question: 'Deploy?' })
  append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'read_marker', payload: { convo_id: 'c1', up_to_seq: q } })
  assert.ok(listUnseen(db, alice.id, { now: later }).entries.some((e) => e.ref === `msg:c1:${q}`))
  append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'prompt_reply', payload: { target_seq: q, choice: 'yes' } })
  assert.ok(!listUnseen(db, alice.id, { now: later, importance: 'all' }).entries.some((e) => e.ref === `msg:c1:${q}`))
})

test('listUnseen: "final" skips item fallback text; agent rooms are never important, even when the user is named', async () => {
  const { db, alice, agent, say, later } = await world()
  const last = say('c1', 'all done')
  say('c1', null, 'agent:box-a', 'text', { body: 'Q?', fallback_for: 'item' })
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, sessionState: 'waiting' })
  assert.deepEqual(listUnseen(db, alice.id, { now: later }).entries.find((e) => e.ref === `msg:c1:${last}`)?.reasons, ['final'])
  upsertConversation(db, { id: 'room', ownerUserId: alice.id, title: 'A ↔ B', agentDeviceId: agent.deviceId, sessionState: 'waiting' })
  db.prepare("INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, created_at) VALUES('room', ?, ?, 'joined', 0)").run(agent.deviceId, agent.deviceId)
  const plain = say('room', 'over to you, elm')
  const named = say('room', 'Alice approved this on alice-mac, over to you')
  const q = say('room', null, 'agent:box-a', 'prompt', { question: 'Alice, shall I?' })
  assert.deepEqual(listUnseen(db, alice.id, { now: later }).entries.filter((e) => e.convo_id === 'room'), [])
  const all = listUnseen(db, alice.id, { now: later, importance: 'all' }).entries.filter((e) => e.convo_id === 'room')
  assert.deepEqual(all.map((e) => [e.ref, e.reasons, e.important]), [[`msg:room:${q}`, [], false], [`msg:room:${named}`, [], false], [`msg:room:${plain}`, [], false]])
})

test('runUnseenNudge: an entry that becomes important after an earlier nudge is still nudged, once (notices off)', async () => {
  const { db, alice, agent, say } = await world()
  setNoticesEnabled(db, alice.id, false)
  setCoordinatorConvoId(db, alice.id, 'coord')
  say('c1', 'first')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, sessionState: 'done' })
  const { item } = createItem(db, { userId: alice.id, kind: 'task', title: 'Old task', awaiting: 'agent', originConvoId: 'c2', originDeviceId: agent.deviceId, createdBy: 'agent', now: Date.now() - 60000 })
  const frames = []
  const hub = { connsOf: () => [{ deviceId: agent.deviceId, ws: { readyState: 1 } }], sendToDevice: (u, d, f) => frames.push(f) }
  let now = Date.now() + 3 * 3600000
  while (!inNudgeHours(now) || !inNudgeHours(now + 2 * 3600000)) now += 3600000
  assert.equal(await runUnseenNudge({ db, hub }, now), 1)
  // The older task now waits on the user: important, older than what was nudged.
  db.prepare("UPDATE items SET awaiting='user' WHERE id=?").run(item.id)
  assert.equal(await runUnseenNudge({ db, hub }, now + 30 * 60000), 0) // within the hour
  assert.equal(await runUnseenNudge({ db, hub }, now + 2 * 3600000), 1)
  assert.deepEqual(frames[1].entries.map((e) => e.kind), ['item'])
  assert.equal(await runUnseenNudge({ db, hub }, now + 3 * 3600000), 0) // nothing new (or out of hours)
})

test('listUnseen (notices on, the default): an open item awaiting the user is in For you, not raised again; its conversation\'s last message is not "final"', async () => {
  const { db, alice, agent, say, later } = await world()
  say('c1', 'Done — filed a notice about the blocker')
  say('c2', 'Done — nothing filed')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, sessionState: 'done' })
  upsertConversation(db, { id: 'c2', ownerUserId: alice.id, sessionState: 'done' })
  const t0 = Date.now()
  createItem(db, { userId: alice.id, kind: 'notice', title: 'Blocker: deploy key expired', originConvoId: 'c1', originDeviceId: agent.deviceId, createdBy: 'agent', now: t0 })
  const important = listUnseen(db, alice.id, { now: later }).entries
  assert.deepEqual(important.map((e) => [e.kind, e.convo_id, e.reasons]), [['message', 'c2', ['final']]])
  // The switch off: both are raised exactly as before the kind existed.
  setNoticesEnabled(db, alice.id, false)
  const before = listUnseen(db, alice.id, { now: later }).entries
  assert.equal(before.filter((e) => e.kind === 'item').length, 1)
  assert.equal(before.filter((e) => e.kind === 'message').length, 2)
})

test('listUnseen: prompts and permission asks are still raised while an item covers their conversation', async () => {
  const { db, alice, agent, say, later } = await world()
  say('c1', null, 'agent:box-a', 'prompt', { question: 'Allow?', options: ['Yes', 'No'] })
  createItem(db, { userId: alice.id, kind: 'notice', title: 'FYI', originConvoId: 'c1', originDeviceId: agent.deviceId, createdBy: 'agent', now: Date.now() })
  assert.deepEqual(listUnseen(db, alice.id, { now: later }).entries.map((e) => e.reasons), [['prompt']])
})

test('listUnseen: a prompt the bridge settled itself (prompt_reply naming its prompt_id or seq, any sender) is answered; a non-blocking card never counts', async () => {
  const { db, alice, say, later } = await world()
  say('c1', null, 'agent:box-a', 'prompt', { kind: 'queued_release', prompt_id: 'pr_1', question: 'Send this queued message now, or cancel it?', actions: [] })
  say('c1', null, 'agent:box-a', 'prompt_reply', { kind: 'queued_release', prompt_id: 'pr_1', action: 'send', released: ['pr_1::0'] })
  const bySeq = say('c2', null, 'agent:box-a', 'prompt', { question: 'Pick one', options: ['A', 'B'] })
  say('c2', null, 'agent:box-a', 'prompt_reply', { target_seq: bySeq, choice: 'A' })
  say('coord', null, 'agent:box-a', 'prompt', { question: 'The agent set itself reminder #3 for 18:00', options: ['Send now', 'Cancel'], prompt_id: 'timer_3_1', blocking: false })
  say('pc', null, 'agent:priv-box', 'prompt', { kind: 'queued_release', prompt_id: 'pr_2', question: 'Still waiting?', actions: [] })
  // A reply naming the same prompt_id in another conversation settles nothing here.
  say('c1', null, 'agent:box-a', 'prompt_reply', { kind: 'queued_release', prompt_id: 'pr_2', action: 'send', released: [] })
  assert.deepEqual(listUnseen(db, alice.id, { now: later }).entries.map((e) => [e.convo_id, e.reasons]), [['pc', ['prompt']]])
})

test('listUnseen: a silent event is never listed, and the message before it stays the "final" one', async () => {
  const { db, alice, say, later } = await world()
  const last = say('c1', 'Done, I will check the build again at 18:00')
  say('c1', null, 'agent:box-a', 'prompt', { question: 'The agent set itself reminder #3 for 18:00', options: ['Send now', 'Cancel'], prompt_id: 'timer_3_1', blocking: false, silent: true })
  say('c2', 'Timer cancelled', 'agent:box-a', 'text', { body: 'Timer cancelled', from: 'assistant', silent: true })
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, sessionState: 'waiting' })
  const all = listUnseen(db, alice.id, { now: later, importance: 'all' }).entries
  assert.deepEqual(all.map((e) => [e.convo_id, e.seq, e.reasons]), [['c1', last, ['final']]])
  // Only a strict true is silent.
  say('c2', 'Hello', 'agent:box-a', 'text', { body: 'Hello', from: 'assistant', silent: 'yes' })
  assert.equal(listUnseen(db, alice.id, { now: later, importance: 'all' }).entries.filter((e) => e.convo_id === 'c2').length, 1)
})

test('addSeenRanges: a silent event in the gap between two ranges does not keep them apart', async () => {
  const { db, alice, say } = await world()
  const a = say('c1', 'one')
  say('c1', null, 'agent:box-a', 'prompt', { question: 'Reminder set', options: ['Send now', 'Cancel'], blocking: false, silent: true })
  const b = say('c1', 'two')
  addSeenRanges(db, alice.id, 'c1', [[a, a]])
  addSeenRanges(db, alice.id, 'c1', [[b, b]])
  assert.deepEqual(seenRanges(db, alice.id, 'c1'), [[a, b]])
})

test('listUnseen: a reply naming a prompt by seq settles it only in the prompt\'s own conversation', async () => {
  const { db, alice, say, later } = await world()
  const q = say('c1', null, 'agent:box-a', 'prompt', { question: 'Pick one', options: ['A', 'B'] })
  say('c2', null, 'agent:box-a', 'prompt_reply', { target_seq: q, choice: 'A' })
  assert.deepEqual(listUnseen(db, alice.id, { now: later }).entries.map((e) => [e.convo_id, e.seq, e.reasons]), [['c1', q, ['prompt']]])
})

// Every statement execution listUnseen makes, with the plan SQLite picks
// for it: a statement run twice is listed twice.
function plansOf(db, run) {
  const runs = []
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => {
    const stmt = prepare(sql)
    for (const m of ['all', 'get', 'iterate', 'run']) {
      const exec = stmt[m].bind(stmt)
      stmt[m] = (...args) => { runs.push(sql); return exec(...args) }
    }
    return stmt
  }
  try { run() } finally { db.prepare = prepare }
  const plans = new Map()
  const planOf = (sql) => {
    if (!plans.has(sql)) plans.set(sql, prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.match(/\?/g) ?? []).map(() => 1)).map((r) => r.detail).join('; '))
    return plans.get(sql)
  }
  return runs.map((sql) => ({ sql, plan: planOf(sql) }))
}
// Walks every event the user has in the window, across all conversations:
// the user's (user_id, seq) key. The binary-search probe for the window's
// first seq (firstSeqAtOrAfter) reads one row per step and is exempt.
const PROBE = /WHERE user_id=\? AND seq>=\? ORDER BY seq LIMIT 1$/
const walksWindow = ({ sql, plan }) => /sqlite_autoindex_events_1 \(user_id=\? AND seq>\?\)/.test(plan) && !PROBE.test(sql.trim())
const convoScoped = ({ sql }) => /FROM events\b.*\bconvo_id=\?/s.test(sql)

test('listUnseen: one conversation reads only that conversation; a full listing walks the window once', async () => {
  const { db, alice, say, later } = await world()
  say('c1', null, 'agent:box-a', 'prompt', { question: 'Allow?', options: ['Yes', 'No'] })
  say('c1', 'done')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, sessionState: 'waiting' })
  const one = plansOf(db, () => listUnseen(db, alice.id, { now: later, convoId: 'c1', sender: 'agent:box-a', importance: 'all' }))
  assert.deepEqual(one.filter(walksWindow).map((s) => s.plan), [])
  // The per-conversation lookups (newest user and other message, prompt
  // replies) ran, and every read of one conversation's events used its index.
  assert.ok(one.filter(convoScoped).length >= 3, one.map((s) => s.sql).join('\n---\n'))
  assert.deepEqual(one.filter(convoScoped).filter((s) => !/idx_events_convo/.test(s.plan)).map((s) => s.plan), [])
  const all = plansOf(db, () => listUnseen(db, alice.id, { now: later, importance: 'all' }))
  assert.equal(all.filter(walksWindow).length, 1, all.filter(walksWindow).map((s) => s.sql).join('\n---\n'))
  assert.deepEqual(all.filter(convoScoped).filter((s) => !/idx_events_convo/.test(s.plan)).map((s) => s.plan), [])
})
