import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, isClientOnlyEvent } from '../src/journal.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { setDeviceFeatures } from '../src/db.js'
import { createItem } from '../src/items.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'
import { moveItem } from './integration-fixtures.js'

// The safety net (spec: integration identities §5.2; AC 6, 7, 8, 13, 20):
// an integration's item is owned by its feed until the user replies or taps
// an action, which moves it to their live Coordinator in the same write; with
// no live Coordinator the reply waits as pending_owner, its marker held,
// until one is live. The integration's own updates reach no agent, wherever
// the item is.

const ALL = ['messages', 'notices', 'questions', 'update_own']
const FRAMING = ['integration_framing']
const SOURCE = { type: 'integration', slug: 'ci', display_name: 'CI' }
let ipSeq = 0
const freshIp = () => `198.51.100.${++ipSeq % 250 + 1}`
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms))

// alice, her Coordinator conversation 'coord' on box-a (framing unless
// `framing: false`), an integration with a real token, and her phone.
async function world(t, { framing = true, serverOpts = {}, fixture = null } = {}) {
  const s = await startTestServer(serverOpts)
  t.after(() => s.close())
  const db = s.db
  let alice = db.prepare("SELECT id FROM users WHERE name='alice'").get()
  if (fixture) s.fixture = fixture
  else {
    alice = await createUser(db, 'alice', 'pw')
    const box = createAgent(db, alice.id, 'box-a')
    upsertConversation(db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
    setCoordinatorConvoId(db, alice.id, 'coord')
    if (framing) setDeviceFeatures(db, box.deviceId, FRAMING)
    setIntegrationsEnabled(db, true)
    setIntegrationLimit(db, 'perMinute', 100000)
    const token = newIntegrationToken()
    const integ = insertIntegration(db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ALL, tokenHash: hashIntegrationToken(token) })
    const phone = (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'alice-phone' } })).json
    s.fixture = { box, token, integ, phone }
  }
  const { box, token, integ, phone } = s.fixture
  const integration = (method, p, body = null) => s.http(p, { method, token, body, headers: { 'cf-connecting-ip': freshIp() } })
  const file = async (body) => {
    const r = await integration('POST', '/integration/v1/items', body)
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json
  }
  const comment = (itemId, body) => s.http(`/items/${itemId}/comments`, { method: 'POST', token: phone.token, body })
  const row = (id) => db.prepare('SELECT * FROM items WHERE id=?').get(id)
  return { s, db, alice, box, token, integ, phone, integration, file, comment, row }
}

const bridge = async (w, features = FRAMING, token = w.box.token) => {
  const ws = await makeWsClient(w.s.base, { token, cursor: null, hello: features ? { features } : {} })
  await ws.waitFor((f) => f.op === 'hello_ok')
  return ws
}
const about = (frames, itemId) => frames.filter((f) => f.kind === 'journal' && f.payload?.item_id === itemId)
const lines = (db, itemId) => db.prepare("SELECT * FROM item_comments WHERE item_id=? AND device_id=0 ORDER BY rowid").all(itemId)
const held = (db) => db.prepare('SELECT * FROM integration_held_markers ORDER BY id').all()
// Every stored event that delivers comment `commentId`.
const eventsCarrying = (db, commentId) => db.prepare("SELECT * FROM events WHERE type IN ('item','text') AND payload LIKE ?").all(`%${commentId}%`)

test('filing, commenting, closing and reopening reach no agent and start no turn, whatever the Coordinator state', async (t) => {
  const w = await world(t)
  const ws = await bridge(w)
  t.after(() => ws.close())
  const q = await w.file({ kind: 'question', title: 'Deploy failed: retry?', actions: ['Retry', 'Skip'] })
  const n = await w.file({ kind: 'notice', title: 'Nightly backup done' })
  for (const it of [q, n]) {
    const r = w.row(it.id)
    assert.equal(r.origin_convo_id, w.integ.feedConvoId)
    assert.equal(r.origin_device_id, w.integ.deviceId)
    assert.equal(r.filed_by_device_id, w.integ.deviceId)
    assert.equal(r.filed_convo_id, null)
    assert.equal(r.awaiting, 'user')
    assert.equal(r.pending_owner, 0)
  }
  assert.equal((await w.integration('POST', `/integration/v1/items/${q.id}/comments`, { body: 'still failing' })).status, 201)
  assert.equal((await w.integration('POST', `/integration/v1/items/${n.id}/close`, { resolution: 'done' })).status, 200)
  assert.equal((await w.integration('POST', `/integration/v1/items/${n.id}/reopen`, {})).status, 200)
  await settle()
  assert.equal(about(ws.frames, q.id).length + about(ws.frames, n.id).length, 0)
  assert.equal(w.row(q.id).turn_requested_at, null)
  // Every Coordinator state: unset, a conversation with no agent, a box
  // without the feature.
  upsertConversation(w.db, { id: 'bare', ownerUserId: w.alice.id, title: 'No agent' })
  for (const state of [null, 'bare']) {
    setCoordinatorConvoId(w.db, w.alice.id, state)
    await w.file({ kind: 'question', title: `ask ${state}`, actions: ['Ok'] })
  }
  setCoordinatorConvoId(w.db, w.alice.id, 'coord')
  setDeviceFeatures(w.db, w.box.deviceId, null)
  await w.file({ kind: 'notice', title: 'one more' })
  // The Coordinator setter refuses a feed.
  const refused = await w.s.http('/coordinator', { method: 'PUT', token: w.phone.token, body: { convo_id: w.integ.feedConvoId } })
  assert.equal(refused.status, 400)
  assert.equal(refused.json.error, 'coordinator_not_agent')
})

test('a tap on a question\'s action moves it to the live Coordinator in the same write and is its turn, tagged as a tap and an integration root', async (t) => {
  const w = await world(t)
  const ws = await bridge(w)
  t.after(() => ws.close())
  const q = await w.file({ kind: 'question', title: 'Deploy failed: retry?', actions: ['Retry', 'Skip'] })
  const itemsBefore = w.db.prepare('SELECT COUNT(*) AS n FROM items').get().n
  const label = (await w.s.http(`/items/${q.id}`, { token: w.phone.token })).json.item
  assert.deepEqual(label.source, SOURCE, 'the "from" label names the integration before the move')
  assert.equal(label.device_name, null)
  const r = await w.comment(q.id, { action: 'Retry' })
  assert.equal(r.status, 201)
  assert.equal(r.json.forwarded, true)
  const row = w.row(q.id)
  assert.equal(row.origin_convo_id, 'coord')
  assert.equal(row.origin_device_id, w.box.deviceId)
  assert.equal(row.filed_convo_id, w.integ.feedConvoId, 'filed_convo_id set by the move')
  assert.equal(row.filed_by_device_id, w.integ.deviceId, 'the filer stays')
  assert.equal(row.pending_owner, 0)
  assert.ok(row.turn_requested_at > 0, 'queued as a turn')
  assert.equal(r.json.item.origin_convo_id, 'coord')
  // The handover line, by the journal (device 0), naming the integration.
  const [line] = lines(w.db, q.id)
  assert.equal(line.author, 'agent')
  assert.equal(line.kind, 'status')
  assert.ok(line.body.includes('CI'), line.body)
  const meta = JSON.parse(line.meta)
  assert.equal(meta.handover.stage, 'moved')
  assert.equal(meta.handover.from_convo_id, w.integ.feedConvoId)
  assert.equal(meta.handover.to_convo_id, 'coord')
  // The tap comment names the integration whose label it copies.
  const tap = w.db.prepare('SELECT * FROM item_comments WHERE id=?').get(r.json.comment.id)
  assert.equal(tap.author, 'user')
  assert.equal(tap.source_device_id, w.integ.deviceId)
  // No new item, and no comment copying integration text besides the tap.
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, itemsBefore)
  // The Coordinator's bridge hears the tap as its turn.
  const turn = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload?.item_id === q.id && f.payload.action === 'commented')
  assert.equal(turn.convo_id, 'coord')
  assert.equal(turn.payload.comment.action, 'Retry')
  assert.equal(turn.payload.tap, true)
  assert.equal(turn.payload.integration_root, true)
  assert.deepEqual(turn.payload.source, SOURCE)
  assert.deepEqual(turn.payload.comment.source, SOURCE)
  assert.equal(turn.payload.title, 'Deploy failed: retry?', 'a framing bridge gets the text, tagged')
  // After the move the label still names the integration.
  const after = (await w.s.http(`/items/${q.id}`, { token: w.phone.token })).json.item
  assert.deepEqual(after.source, SOURCE)
  assert.equal(after.device_name, null)
  assert.equal(after.filed_convo_id, w.integ.feedConvoId)
  // The Coordinator's box may read it now; a typed reply goes straight to it.
  assert.equal((await w.s.http(`/items/${q.id}`, { token: w.box.token })).status, 200)
  const again = await w.comment(q.id, { body: 'and tell me when it is green' })
  assert.equal(again.json.forwarded, true)
  assert.equal(lines(w.db, q.id).length, 1, 'no second move')
  const typed = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload?.comment?.id === again.json.comment.id)
  assert.equal(typed.payload.integration_root, true)
  assert.equal(typed.payload.tap, undefined, 'a typed reply is no tap')
  // A bridge that does not frame reads the tap's copied label (stored as
  // its body, the tap having no words of its own) as withheld; the user's
  // typed words stay theirs.
  setDeviceFeatures(w.db, w.box.deviceId, null)
  const unframed = (await w.s.http(`/items/${q.id}`, { token: w.box.token })).json
  const tapRead = unframed.comments.find((c) => c.id === r.json.comment.id)
  assert.equal(tapRead.body, '[withheld]')
  assert.equal(tapRead.action, '[withheld]')
  assert.equal(unframed.comments.find((c) => c.id === again.json.comment.id).body, 'and tell me when it is green')
  assert.equal(JSON.stringify(unframed).includes('Retry'), false)
})

test('a Seen tap on a notice closes it and moves nothing; a typed reply on a notice moves it', async (t) => {
  const w = await world(t)
  const ws = await bridge(w)
  t.after(() => ws.close())
  const seen = await w.file({ kind: 'notice', title: 'Nightly backup done' })
  const r = await w.s.http(`/items/${seen.id}/comments`, { method: 'POST', token: w.phone.token, headers: { 'x-matron-item-kinds': 'notice' }, body: { action: 'Seen' } })
  assert.equal(r.status, 201)
  assert.equal(r.json.forwarded, undefined)
  const row = w.row(seen.id)
  assert.equal(row.state, 'closed')
  assert.equal(row.origin_convo_id, w.integ.feedConvoId)
  assert.equal(row.filed_convo_id, null)
  assert.equal(lines(w.db, seen.id).length, 0)
  const typed = await w.file({ kind: 'notice', title: 'Disk 91% full' })
  const reply = await w.comment(typed.id, { body: 'clean up the old snapshots' })
  assert.equal(reply.json.forwarded, true)
  assert.equal(w.row(typed.id).origin_convo_id, 'coord')
  await settle()
  assert.equal(about(ws.frames, seen.id).length, 0, 'the Seen close reaches no agent')
  assert.ok(about(ws.frames, typed.id).some((f) => f.payload.comment?.id === reply.json.comment.id))
})

test('no live Coordinator: the reply is stored, the item waits as pending_owner with its marker held, across a restart, until the box says hello with the feature', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-net-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'journal.db')
  const w = await world(t, { framing: false, serverOpts: { dbPath } })
  const old = await bridge(w, null)
  const client = await makeWsClient(w.s.base, { token: w.phone.token, cursor: null })
  await client.waitFor((f) => f.op === 'hello_ok')
  const a = await w.file({ kind: 'question', title: 'First?', actions: ['Yes', 'No'] })
  const b = await w.file({ kind: 'notice', title: 'Second' })
  const r1 = await w.comment(a.id, { action: 'Yes' })
  const r2 = await w.comment(b.id, { body: 'look into it' })
  const r3 = await w.comment(a.id, { body: 'and the other one too' })
  for (const r of [r1, r2, r3]) {
    assert.equal(r.status, 201)
    assert.equal(r.json.forwarded, false)
    assert.equal(r.json.reason, 'no_live_owner')
  }
  for (const it of [a, b]) {
    const row = w.row(it.id)
    assert.equal(row.pending_owner, 1)
    assert.equal(row.origin_convo_id, w.integ.feedConvoId, 'the owner stays the feed')
    assert.equal(row.awaiting, 'agent', 'the user\'s reply hands the ball on, as ever')
    assert.equal(row.turn_requested_at, null, 'no turn asked of anyone')
  }
  // The user's words are stored; their markers are held, never appended.
  assert.equal(held(w.db).length, 3)
  for (const r of [r1, r2, r3]) assert.equal(eventsCarrying(w.db, r.json.comment.id).length, 0)
  await settle()
  for (const it of [a, b]) {
    assert.equal(about(old.frames, it.id).filter((f) => f.payload.action === 'commented').length, 0)
    assert.equal(about(client.frames, it.id).filter((f) => f.payload.action === 'commented').length, 0, 'never broadcast')
  }
  old.close()
  client.close()
  await w.s.close()

  // A restart keeps them.
  const w2 = await world(t, { serverOpts: { dbPath }, fixture: w.s.fixture })
  assert.equal(held(w2.db).length, 3)
  const replay = await makeWsClient(w2.s.base, { token: w.phone.token, cursor: 0 })
  await replay.waitFor((f) => f.op === 'hello_ok')
  await settle()
  assert.equal(replay.frames.filter((f) => f.kind === 'journal' && [r1, r2, r3].some((r) => f.payload?.comment?.id === r.json.comment.id)).length, 0, 'never replayed')
  replay.close()

  // The Coordinator's bridge says hello with the feature: both items move
  // there, the flags clear and the held markers go out in order.
  const live = await bridge(w2, FRAMING, w.box.token)
  t.after(() => live.close())
  const ids = [r1, r2, r3].map((r) => r.json.comment.id)
  for (const id of ids) await live.waitFor((f) => f.kind === 'journal' && f.payload?.comment?.id === id)
  // The order the socket received them in, not the order waited for.
  const got = live.frames.filter((f) => f.kind === 'journal' && ids.includes(f.payload?.comment?.id))
  assert.deepEqual(got.map((f) => f.payload.comment.id), ids, 'received in the order they were held')
  assert.ok(got[0].seq < got[1].seq && got[1].seq < got[2].seq, 'stored in the order they were held')
  for (const f of got) {
    assert.equal(f.convo_id, 'coord')
    assert.equal(f.payload.integration_root, true)
    assert.equal(f.payload.origin_convo_id, 'coord', 'rebuilt as the item is now')
  }
  assert.equal(got[0].payload.tap, true)
  assert.equal(got[1].payload.tap, undefined)
  for (const it of [a, b]) {
    const row = w2.row(it.id)
    assert.equal(row.pending_owner, 0)
    assert.equal(row.origin_convo_id, 'coord')
    assert.equal(row.filed_convo_id, w.integ.feedConvoId)
    assert.equal(lines(w2.db, it.id).length, 1)
  }
  assert.equal(held(w2.db).length, 0)
})

test('setting a live Coordinator releases the pending items; the owner check moves an item off an owner that no longer frames', async (t) => {
  const w = await world(t, { framing: false })
  const a = await w.file({ kind: 'question', title: 'Rotate the key?', actions: ['Rotate', 'Later'] })
  const tap = await w.comment(a.id, { action: 'Rotate' })
  assert.equal(tap.json.forwarded, false)
  // A second box, framing, and a conversation on it.
  const boxB = createAgent(w.db, w.alice.id, 'box-b')
  setDeviceFeatures(w.db, boxB.deviceId, FRAMING)
  upsertConversation(w.db, { id: 'coord2', ownerUserId: w.alice.id, title: 'Coordinator 2', agentDeviceId: boxB.deviceId })
  const ws = await bridge(w, FRAMING, boxB.token)
  t.after(() => ws.close())
  const put = await w.s.http('/coordinator', { method: 'PUT', token: w.phone.token, body: { convo_id: 'coord2' } })
  assert.equal(put.status, 200)
  const row = w.row(a.id)
  assert.equal(row.origin_convo_id, 'coord2')
  assert.equal(row.origin_device_id, boxB.deviceId)
  assert.equal(row.pending_owner, 0)
  assert.equal(held(w.db).length, 0)
  const turn = await ws.waitFor((f) => f.kind === 'journal' && f.payload?.comment?.id === tap.json.comment.id)
  assert.equal(turn.payload.tap, true)

  // The owner check: the item sits with a session whose box does not frame
  // (box-a); the next reply moves it to the live Coordinator.
  moveItem(w.db, a.id, 'coord', w.box.deviceId)
  const reply = await w.comment(a.id, { body: 'did it work?' })
  assert.equal(reply.json.forwarded, true)
  assert.equal(w.row(a.id).origin_convo_id, 'coord2')
  // That Coordinator's bridge drops the feature, and none is live: the
  // item waits where it is.
  setDeviceFeatures(w.db, boxB.deviceId, null)
  const later = await w.comment(a.id, { body: 'still there?' })
  assert.equal(later.json.forwarded, false)
  assert.equal(w.row(a.id).origin_convo_id, 'coord2', 'the owner stays put')
  assert.equal(w.row(a.id).pending_owner, 1)
  assert.equal(eventsCarrying(w.db, later.json.comment.id).length, 0)
})

test('changing the Coordinator moves its open integration items with it; clearing it leaves them', async (t) => {
  const w = await world(t)
  const open = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  const closed = await w.file({ kind: 'question', title: 'Old one', actions: ['Ok'] })
  for (const it of [open, closed]) assert.equal((await w.comment(it.id, { body: 'on it' })).json.forwarded, true)
  assert.equal((await w.s.http(`/items/${closed.id}/close`, { method: 'POST', token: w.phone.token, body: { resolution: 'done' } })).status, 200)
  // An agent's own item in the old Coordinator stays.
  const own = createItem(w.db, { userId: w.alice.id, kind: 'task', title: 'Mine', originConvoId: 'coord', originDeviceId: w.box.deviceId, createdBy: 'agent' }).item
  // box-b frames: what keeps a cleared Coordinator's items from replies
  // is the cleared pointer, not a box that cannot read them.
  const boxB = createAgent(w.db, w.alice.id, 'box-b')
  setDeviceFeatures(w.db, boxB.deviceId, FRAMING)
  upsertConversation(w.db, { id: 'coord2', ownerUserId: w.alice.id, title: 'Coordinator 2', agentDeviceId: boxB.deviceId })
  assert.equal((await w.s.http('/coordinator', { method: 'PUT', token: w.phone.token, body: { convo_id: 'coord2' } })).status, 200)
  assert.equal(w.row(open.id).origin_convo_id, 'coord2')
  assert.equal(w.row(open.id).origin_device_id, boxB.deviceId)
  assert.equal(w.row(open.id).filed_convo_id, w.integ.feedConvoId, 'still the feed: the first move set it')
  assert.equal(JSON.parse(lines(w.db, open.id).at(-1).meta).handover.why, 'coordinator_changed')
  assert.equal(w.row(closed.id).origin_convo_id, 'coord', 'a closed item stays')
  assert.equal(w.row(own.id).origin_convo_id, 'coord', 'an agent\'s item stays')
  assert.equal((await w.s.http('/coordinator', { method: 'PUT', token: w.phone.token, body: { convo_id: null } })).status, 200)
  assert.equal(w.row(open.id).origin_convo_id, 'coord2', 'cleared: they stay')
  // The next reply has no live owner: no Coordinator, though the former
  // one's box still frames. Stored, held, and nothing reaches coord2.
  const hello = await w.comment(open.id, { body: 'hello?' })
  assert.equal(hello.json.forwarded, false)
  assert.equal(hello.json.reason, 'no_live_owner')
  assert.equal(w.row(open.id).pending_owner, 1)
  assert.equal(w.row(open.id).origin_convo_id, 'coord2', 'the owner stays put')
  assert.equal(eventsCarrying(w.db, hello.json.comment.id).length, 0)
  assert.equal(held(w.db).length, 1)
  // A Coordinator again (box-a, which frames): the waiting item goes to the
  // current one, not back to the session it sat with.
  assert.equal((await w.s.http('/coordinator', { method: 'PUT', token: w.phone.token, body: { convo_id: 'coord' } })).status, 200)
  assert.equal(w.row(open.id).origin_convo_id, 'coord')
  assert.equal(w.row(open.id).pending_owner, 0)
  assert.equal(held(w.db).length, 0)
  const released = eventsCarrying(w.db, hello.json.comment.id).filter((e) => e.convo_id === 'coord')
  // The marker, then the old-client text, as on immediate delivery.
  assert.deepEqual(released.map((e) => e.type), ['item', 'text'])
  assert.equal(JSON.parse(released[1].payload).fallback_for, 'item')
  // An item sitting with any other session, however able its box (one the
  // Coordinator handed it to, say), goes to the live Coordinator on the
  // user's next reply: only the live Coordinator keeps it.
  moveItem(w.db, open.id, 'coord2', boxB.deviceId)
  const back = await w.comment(open.id, { body: 'and now?' })
  assert.equal(back.json.forwarded, true)
  assert.equal(w.row(open.id).origin_convo_id, 'coord')
  assert.equal(eventsCarrying(w.db, back.json.comment.id).filter((e) => e.type === 'item').map((e) => e.convo_id).join(), 'coord')
})

test('a reply whose marker cannot be written is not stored: no comment, no move, an error, and never forwarded', async (t) => {
  const w = await world(t)
  const q = await w.file({ kind: 'question', title: 'Ship it?', actions: ['Ship'] })
  const commentsBefore = w.db.prepare('SELECT COUNT(*) AS n FROM item_comments WHERE item_id=?').get(q.id).n
  // The reply's marker, in the Coordinator's conversation, fails to append.
  w.db.exec(`CREATE TEMP TRIGGER fail_marker BEFORE INSERT ON events
    WHEN NEW.type='item' AND NEW.convo_id='coord' AND NEW.payload LIKE '%"action":"commented"%'
    BEGIN SELECT RAISE(ABORT, 'marker append failed'); END`)
  const reply = (body) => w.s.http(`/items/${q.id}/comments`, { method: 'POST', token: w.phone.token, headers: { 'idempotency-key': 'r1' }, body })
  const r = await reply({ body: 'yes, ship it' })
  assert.ok(r.status >= 500, `an error answer, got ${r.status}`)
  assert.notEqual(r.json?.forwarded, true)
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM item_comments WHERE item_id=?').get(q.id).n, commentsBefore, 'no comment, no move line')
  const row = w.row(q.id)
  assert.equal(row.origin_convo_id, w.integ.feedConvoId, 'not moved')
  assert.equal(row.filed_convo_id, null)
  assert.equal(row.awaiting, 'user')
  assert.equal(row.pending_owner, 0)
  assert.equal(held(w.db).length, 0)
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='item' AND payload LIKE ? AND payload LIKE '%\"action\":\"updated\"%'").get(`%${q.id}%`).n, 0, 'no move marker either')
  // The retry, once the marker can be written, is the first write.
  w.db.exec('DROP TRIGGER fail_marker')
  const again = await reply({ body: 'yes, ship it' })
  assert.equal(again.status, 201)
  assert.equal(again.json.forwarded, true)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  assert.equal(eventsCarrying(w.db, again.json.comment.id).filter((e) => e.type === 'item' && e.convo_id === 'coord').length, 1)
})

test('a retried reply says what became of it, from what is stored: waiting before the release, forwarded after', async (t) => {
  const w = await world(t, { framing: false })
  const q = await w.file({ kind: 'question', title: 'Rotate the key?', actions: ['Rotate', 'Later'] })
  const tap = () => w.s.http(`/items/${q.id}/comments`, { method: 'POST', token: w.phone.token, headers: { 'idempotency-key': 'tap-1' }, body: { action: 'Rotate' } })
  const first = await tap()
  assert.equal(first.status, 201)
  assert.equal(first.json.forwarded, false)
  assert.equal(first.json.reason, 'no_live_owner')
  const retry = await tap()
  assert.equal(retry.status, 200)
  assert.equal(retry.json.comment.id, first.json.comment.id)
  assert.equal(retry.json.forwarded, false)
  assert.equal(retry.json.reason, 'no_live_owner')
  assert.equal(held(w.db).length, 1, 'the retry holds nothing more')
  assert.equal(w.row(q.id).origin_convo_id, w.integ.feedConvoId)
  // The Coordinator's box says hello with the feature: released.
  const ws = await bridge(w)
  t.after(() => ws.close())
  await ws.waitFor((f) => f.kind === 'journal' && f.payload?.comment?.id === first.json.comment.id)
  const after = await tap()
  assert.equal(after.status, 200)
  assert.equal(after.json.forwarded, true)
  assert.equal(after.json.reason, undefined)
  await settle()
  assert.equal(eventsCarrying(w.db, first.json.comment.id).filter((e) => e.type === 'item').length, 1, 'delivered once')
  assert.equal(lines(w.db, q.id).length, 1, 'moved once')
  // A Seen tap's retry is no reply: it says nothing about forwarding.
  const n = await w.file({ kind: 'notice', title: 'Backup done' })
  const seen = () => w.s.http(`/items/${n.id}/comments`, { method: 'POST', token: w.phone.token, headers: { 'idempotency-key': 'seen-1', 'x-matron-item-kinds': 'notice' }, body: { action: 'Seen' } })
  assert.equal((await seen()).json.forwarded, undefined)
  assert.equal((await seen()).json.forwarded, undefined)
})

test('update_own after the move: the integration comments, closes and reopens, the owner stays and no agent hears it', async (t) => {
  const w = await world(t)
  const ws = await bridge(w)
  t.after(() => ws.close())
  const q = await w.file({ kind: 'question', title: 'Flaky test?', actions: ['Quarantine'] })
  await w.comment(q.id, { action: 'Quarantine' })
  await ws.waitFor((f) => f.kind === 'journal' && f.payload?.item_id === q.id && f.payload.action === 'commented')
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  w.db.prepare('UPDATE items SET turn_requested_at=NULL WHERE id=?').run(q.id)
  ws.frames.length = 0
  const seqBefore = w.db.prepare("SELECT MAX(seq) AS s FROM events WHERE convo_id='coord'").get().s
  assert.equal((await w.integration('POST', `/integration/v1/items/${q.id}/comments`, { body: 'quarantined in run 42' })).status, 201)
  assert.equal((await w.integration('POST', `/integration/v1/items/${q.id}/close`, { resolution: 'done', comment: 'green again' })).status, 200)
  const reopened = await w.integration('POST', `/integration/v1/items/${q.id}/reopen`, { comment: 'red again' })
  assert.equal(reopened.status, 200)
  assert.equal(reopened.json.awaiting, 'user')
  await settle()
  const row = w.row(q.id)
  assert.equal(row.origin_convo_id, 'coord', 'the owner is unchanged')
  assert.equal(row.awaiting, 'user', 'a reopen awaits the user again')
  assert.equal(row.turn_requested_at, null, 'no turn asked')
  assert.equal(about(ws.frames, q.id).length, 0, 'no marker reaches the Coordinator\'s bridge')
  // Its markers sit in the Coordinator's conversation, client-only, with no
  // old-client fallback text.
  const events = w.db.prepare("SELECT * FROM events WHERE convo_id='coord' AND seq>?").all(seqBefore)
  assert.deepEqual(events.map((e) => e.type), ['item', 'item', 'item'])
  for (const e of events) {
    assert.ok(e.sender.startsWith('integration:'))
    assert.equal(isClientOnlyEvent(e.type, JSON.parse(e.payload), e.sender), true)
  }
  // Read on the box's next read, tagged.
  const read = (await w.s.http(`/items/${q.id}`, { token: w.box.token })).json
  const own = read.comments.filter((c) => c.source && c.author === 'agent')
  assert.ok(own.some((c) => c.body === 'quarantined in run 42'))
  // Not its item: 403, also for one filed by no device.
  const other = createItem(w.db, { userId: w.alice.id, kind: 'question', title: 'Not yours', originConvoId: 'coord', originDeviceId: w.box.deviceId, createdBy: 'agent' }).item
  w.db.prepare('UPDATE items SET filed_by_device_id=NULL WHERE id=?').run(other.id)
  assert.equal((await w.integration('POST', `/integration/v1/items/${other.id}/comments`, { body: 'x' })).status, 403)
})

test('an item marker\'s client-only rule keys on the stored sender, not the payload', () => {
  const payload = { item_id: 'it_x', title: 't', action: 'commented' }
  assert.equal(isClientOnlyEvent('item', payload, 'integration:CI'), true)
  assert.equal(isClientOnlyEvent('item', { ...payload, source: SOURCE }, 'journal'), false)
  assert.equal(isClientOnlyEvent('item', payload, 'user:alice'), false)
  assert.equal(isClientOnlyEvent('text', { body: 'hi' }, 'integration:CI'), false, 'feed messages are kept from agents by their feed')
})
