import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, appendAndBroadcast, append } from '../src/journal.js'
import { setDeviceFeatures, deviceFeatures } from '../src/db.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { insertIntegration } from '../src/integrations.js'
import { getItem, listComments, grantedItemsExport, insertComment, addComment } from '../src/items.js'
import { itemMarkerPayload, itemFallbackText } from '../src/items-marker.js'
import { WITHHELD_TEXT, FEDERATION_TEXT, readerOf, shapeEvent, liveShaper } from '../src/integration-text.js'
import { makeHub } from '../src/hub.js'
import { saveGithubIdentity } from '../src/github-accounts.js'
import { handoverPreview, applyHandover } from '../src/handover.js'
import { getGrantRaw } from '../src/grants.js'
import { wireItem, blobsOf, snapshotPages, eventBody } from '../src/federation-replica.js'
import { CANARY, hasCanary, fileIntegrationItem, moveItem } from './integration-fixtures.js'

// Integration text in the event stream and on the paths that copy items to
// other people: markers carry the tags, every delivery to an agent device
// (live, hello replay, history) is shaped as that device is now, and org
// peers, a mission hand-over and the federation wire never carry the text.

const SOURCE = { type: 'integration', slug: 'ci', display_name: 'CI' }
const FRAMING = ['integration_framing']
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms))

async function world(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId, repo: 'github.com/acme/app' })
  setCoordinatorConvoId(s.db, alice.id, 'coord')
  const login = async (name) => (await s.http('/login', { method: 'POST', body: { username: name, password: 'pw', device_name: `${name}-phone` } })).json
  const phone = await login('alice')
  const bobPhone = (await login('bob')).token
  const integ = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  // Moved to the Coordinator: the user's agent may read it.
  const moved = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id })
  moveItem(s.db, moved.item.id, 'coord', box.deviceId)
  // Still owned by the feed: no agent reads it.
  const feedOwned = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id })
  // The agent's own question on the same conversation.
  const own = (await s.http('/items', { method: 'POST', token: box.token, body: { kind: 'question', title: 'Which?', convo_id: 'coord', actions: ['A', 'B'] } })).json.item
  const frame = (on) => setDeviceFeatures(s.db, box.deviceId, on ? FRAMING : null)
  // A marker the journal writes on the Coordinator's conversation.
  const mark = (itemId, { comment = null, action = 'commented', extra = null } = {}) => appendAndBroadcast(s.db, s.hub, {
    userId: alice.id, convoId: 'coord', sender: 'journal', type: 'item',
    payload: itemMarkerPayload({ item: getItem(s.db, alice.id, itemId), action, by: 'agent', comment, extra }),
  })
  const comments = (itemId) => listComments(s.db, itemId)
  return { s, alice, bob, box, phone: phone.token, phoneDevice: phone.device_id, bobPhone, integ, moved, feedOwned, own, frame, mark, comments }
}

// Writes one of each event about the moved item, the feed-owned item and
// the agent's own item. → the seqs of the integration events on 'coord'.
// `ownerFrames: false` leaves the owner's box as it is (here: without the
// feature), so the user's reply is held for a live owner instead.
async function writeEvents(w, { ownerFrames = true } = {}) {
  // A tap that also carries the user's words, so its marker delivers the
  // comment (a bare tap's marker carries only chosen_action).
  w.s.db.prepare("UPDATE item_comments SET body='go ahead' WHERE id=?").run(w.moved.tap.id)
  const [integComment, tap] = w.comments(w.moved.item.id)
  w.mark(w.moved.item.id, { comment: integComment })
  w.mark(w.moved.item.id, { comment: tap })
  // The user's own reply, through the route: a marker and its fallback text.
  // Sent while the owner's box frames integration text, so the owner check
  // (src/integration-owner.js) delivers it there rather than holding it;
  // the box's features are put back as they were after.
  const features = deviceFeatures(w.s.db, w.box.deviceId)
  if (ownerFrames) w.frame(true)
  const reply = await w.s.http(`/items/${w.moved.item.id}/comments`, { method: 'POST', token: w.phone, body: { body: 'thanks' } })
  assert.equal(reply.status, 201)
  assert.equal(reply.json.forwarded, ownerFrames)
  setDeviceFeatures(w.s.db, w.box.deviceId, features)
  w.mark(w.feedOwned.item.id, { action: 'updated' })
  assert.equal((await w.s.http(`/items/${w.own.id}/comments`, { method: 'POST', token: w.phone, body: { action: 'A' } })).status, 201)
}

const stored = (w, convoId = 'coord') => w.s.db.prepare('SELECT seq, type, payload FROM events WHERE convo_id=? ORDER BY seq').all(convoId)
  .map((e) => ({ ...e, payload: JSON.parse(e.payload) }))
const about = (events, itemId) => events.filter((e) => e.payload?.item_id === itemId)
const markers = (events, itemId) => about(events, itemId).filter((e) => e.type === 'item')

test('markers carry the item\'s tag and the delivered comment\'s, from the stored rows; ordinary markers are unchanged', async (t) => {
  const w = await world(t)
  await writeEvents(w)
  // A writer cannot put a tag on: it is dropped, and the real one derived.
  const fake = { type: 'integration', slug: 'evil', display_name: 'Evil' }
  w.mark(w.own.id, { action: 'updated', extra: { source: fake } })
  w.mark(w.moved.item.id, { action: 'updated', extra: { source: fake } })
  const events = stored(w)
  const [integMarker, tapMarker, replyMarker, updated] = markers(events, w.moved.item.id)
  for (const m of [integMarker, tapMarker, replyMarker, updated]) assert.deepEqual(m.payload.source, SOURCE)
  assert.deepEqual(integMarker.payload.comment.source, SOURCE, 'the integration\'s comment')
  assert.deepEqual(tapMarker.payload.comment.source, SOURCE, 'a tap copying its label')
  assert.equal(tapMarker.payload.comment.body, 'go ahead')
  assert.equal('source' in replyMarker.payload.comment, false, 'the user\'s own reply is untagged')
  const fallback = about(events, w.moved.item.id).find((e) => e.type === 'text')
  assert.equal(fallback.payload.fallback_for, 'item')
  assert.deepEqual(fallback.payload.source, SOURCE)
  assert.deepEqual(markers(events, w.feedOwned.item.id)[0].payload.source, SOURCE)
  for (const e of about(events, w.own.id)) {
    assert.equal('source' in e.payload, false, `${e.type} of an ordinary item`)
    if (e.payload.comment) assert.equal('source' in e.payload.comment, false)
  }
})

test('live fan-out: an agent without the feature gets withheld text, a framing one the text, tagged; ordinary events unchanged', async (t) => {
  const w = await world(t)
  const phoneWs = await makeWsClient(w.s.base, { token: w.phone, cursor: null })
  let boxWs = await makeWsClient(w.s.base, { token: w.box.token, cursor: null, hello: {} })
  await Promise.all([phoneWs.waitFor((f) => f.op === 'hello_ok'), boxWs.waitFor((f) => f.op === 'hello_ok')])
  t.after(() => { phoneWs.close(); boxWs.close() })
  // The box does not frame: the user's reply on the moved item is held
  // (pending_owner), and only the journal's two markers reach the box.
  await writeEvents(w, { ownerFrames: false })
  await settle()
  const boxGot = boxWs.journal()
  const phoneGot = phoneWs.journal()
  assert.equal(hasCanary(boxGot), false, 'no integration text reaches the old bridge')
  const boxMoved = about(boxGot, w.moved.item.id)
  assert.equal(boxMoved.length, 2, 'two markers; the reply is held, with no marker or fallback text')
  assert.equal(w.s.db.prepare('SELECT pending_owner FROM items WHERE id=?').get(w.moved.item.id).pending_owner, 1)
  for (const f of boxMoved) assert.deepEqual(f.payload.source, SOURCE)
  assert.equal(markers(boxGot, w.moved.item.id)[0].payload.title, WITHHELD_TEXT)
  assert.equal(markers(boxGot, w.moved.item.id)[0].payload.comment.body, WITHHELD_TEXT)
  assert.equal(about(boxGot, w.feedOwned.item.id).length, 0, 'a feed-owned item\'s marker reaches no agent')
  assert.ok(hasCanary(about(phoneGot, w.moved.item.id)), 'the app gets the text')
  assert.deepEqual(markers(phoneGot, w.moved.item.id)[0].payload.source, SOURCE)
  // The agent's own item: the same frame as the app's, untagged.
  const ownBox = markers(boxGot, w.own.id).at(-1)
  const ownPhone = markers(phoneGot, w.own.id).at(-1)
  assert.deepEqual(ownBox.payload, ownPhone.payload)
  assert.equal('source' in ownBox.payload, false)

  // Reconnected with the feature: live text, tagged.
  boxWs.close()
  boxWs = await makeWsClient(w.s.base, { token: w.box.token, cursor: null, hello: { features: FRAMING } })
  await boxWs.waitFor((f) => f.op === 'hello_ok')
  // That hello made the Coordinator live: the held reply is released to it,
  // framed, as the user's turn.
  const released = await boxWs.waitFor((f) => f.kind === 'journal' && f.payload?.item_id === w.moved.item.id)
  assert.equal(released.payload.comment.body, 'thanks')
  assert.equal(released.payload.integration_root, true)
  assert.equal(w.s.db.prepare('SELECT pending_owner FROM items WHERE id=?').get(w.moved.item.id).pending_owner, 0)
  boxWs.frames.length = 0
  const [integComment] = w.comments(w.moved.item.id)
  w.mark(w.moved.item.id, { comment: integComment })
  w.mark(w.feedOwned.item.id, { action: 'updated' })
  await settle()
  const framed = boxWs.journal()
  assert.equal(framed.length, 1, 'the feed-owned marker still reaches no agent')
  assert.ok(hasCanary(framed[0]))
  assert.deepEqual(framed[0].payload.source, SOURCE)
  assert.deepEqual(framed[0].payload.comment.source, SOURCE)
})

test('an integration\'s comment on an item it did not file: withheld from an old bridge, text and tag for the app, stored and live', async (t) => {
  const w = await world(t)
  const { s, alice, box } = w
  // A user's reply keeps the fallback's wire shape: only a comment with an
  // integration source is named (comment_id) in its fallback.
  assert.equal((await s.http(`/items/${w.own.id}/comments`, { method: 'POST', token: w.phone, body: { body: 'noted' } })).status, 201)
  const routeFallback = about(stored(w), w.own.id).filter((e) => e.type === 'text').at(-1)
  assert.equal('comment_id' in routeFallback.payload, false)
  assert.equal('source' in routeFallback.payload, false, 'the user\'s own words are untagged')
  // Today an integration only comments on its own items: this row is put in
  // directly, so the choke point is checked without relying on that.
  const integComment = insertComment(s.db, {
    itemId: w.own.id, userId: alice.id, author: 'agent', deviceId: w.integ.deviceId, kind: 'comment', body: `${CANARY} remark`,
    attachments: [], meta: null, idemKey: null, now: Date.now(),
  })
  s.db.prepare('UPDATE item_comments SET source_device_id=? WHERE id=?').run(w.integ.deviceId, integComment.id)
  w.mark(w.own.id, { comment: w.comments(w.own.id).find((c) => c.id === integComment.id) })
  const marker = markers(stored(w), w.own.id).at(-1)
  assert.equal(marker.payload.comment.id, integComment.id)
  assert.deepEqual(marker.payload.comment.source, SOURCE)
  assert.equal('source' in marker.payload, false, 'the item itself is the agent\'s')
  // Its old-client fallback, as items-http.js writes one after the marker.
  appendAndBroadcast(s.db, s.hub, {
    userId: alice.id, convoId: 'coord', sender: 'journal', type: 'text',
    payload: { body: itemFallbackText(marker.payload, { actor: 'CI' }), fallback_for: 'item', item_id: w.own.id, num: w.own.num, action: 'commented', comment_id: integComment.id, source: SOURCE },
  })
  const fallback = about(stored(w), w.own.id).filter((e) => e.type === 'text').at(-1)
  assert.ok(hasCanary(fallback.payload.body))
  const events = [{ ...marker, sender: 'journal' }, { ...fallback, sender: 'journal' }]
  const conns = { old: { kind: 'agent', userId: alice.id, deviceId: box.deviceId }, app: { kind: 'client', userId: alice.id, deviceId: w.phoneDevice } }
  const check = (who, [m, f]) => {
    if (who === 'old') {
      assert.equal(m.payload.comment.body, WITHHELD_TEXT)
      assert.equal(f.payload.body, WITHHELD_TEXT)
      assert.equal(hasCanary([m, f]), false)
    } else {
      assert.equal(m.payload.comment.body, `${CANARY} remark`)
      assert.ok(hasCanary(f.payload.body))
    }
    assert.deepEqual(m.payload.comment.source, SOURCE, who)
    assert.deepEqual(f.payload.source, SOURCE, who)
    assert.equal(m.payload.title, 'Which?', `${who}: the agent\'s own title stays`)
  }
  for (const [who, conn] of Object.entries(conns)) {
    // Stored: the history read's reader.
    const reader = readerOf(s.db, conn)
    check(who, events.map((e) => shapeEvent(reader, e)))
    // Live: the hub's per-device shaper.
    const live = events.map((e) => liveShaper(s.db, e))
    assert.ok(live.every((f) => typeof f === 'function'), 'the live path sees integration text in both')
    check(who, live.map((shape) => shape(conn)))
  }
  // And over the history route, for the old bridge.
  const old = (await s.http('/convo/coord/messages', { token: box.token })).json.events
  assert.equal(hasCanary(about(old, w.own.id)), false)
})

test('hello replay is shaped by the features that same hello stored', async (t) => {
  const w = await world(t)
  await writeEvents(w)
  const replay = async (hello) => {
    const ws = await makeWsClient(w.s.base, { token: w.box.token, cursor: 0, hello })
    await ws.waitFor((f) => f.op === 'hello_ok')
    await settle()
    ws.close()
    return ws.journal()
  }
  const framed = await replay({ features: FRAMING })
  assert.deepEqual(deviceFeatures(w.s.db, w.box.deviceId), FRAMING)
  assert.ok(hasCanary(about(framed, w.moved.item.id)), 'a framing bridge replays the text')
  for (const f of about(framed, w.moved.item.id)) assert.deepEqual(f.payload.source, SOURCE)
  assert.equal(about(framed, w.feedOwned.item.id).length, 0, 'a feed-owned item\'s marker is not replayed, framing or not')
  // The same bridge reconnects without the feature: that hello clears it,
  // and its own replay already withholds.
  const old = await replay({})
  assert.equal(deviceFeatures(w.s.db, w.box.deviceId), null)
  assert.equal(hasCanary(old), false)
  assert.equal(about(old, w.moved.item.id).length, 4)
  for (const f of about(old, w.moved.item.id)) assert.deepEqual(f.payload.source, SOURCE)
  assert.equal(about(old, w.feedOwned.item.id).length, 0)
  assert.ok(about(old, w.own.id).every((f) => !('source' in f.payload)))
})

test('hello replay reads each batch afresh: an item moved off its feed between batches replays from then on', async (t) => {
  const w = await world(t)
  const { s, alice } = w
  w.mark(w.feedOwned.item.id, { action: 'updated' })
  // More than one replay batch (500 events) between the two markers.
  for (let i = 0; i < 520; i++) append(s.db, { userId: alice.id, convoId: 'coord', sender: 'journal', type: 'text', payload: { body: `filler ${i}` } })
  w.mark(w.feedOwned.item.id, { action: 'updated' })
  // The item moves while the replay yields between its first and second
  // batch: on the second read of the events.
  const prepare = s.db.prepare
  let reads = 0
  s.db.prepare = function (sql) {
    if (/^SELECT \* FROM events WHERE user_id=\? AND seq>\?/.test(sql) && ++reads === 2) moveItem(s.db, w.feedOwned.item.id, 'coord', w.box.deviceId)
    return prepare.call(this, sql)
  }
  t.after(() => { s.db.prepare = prepare })
  const ws = await makeWsClient(s.base, { token: w.box.token, cursor: 0, hello: {} })
  t.after(() => ws.close())
  await ws.waitFor((f) => f.op === 'hello_ok', 5000)
  // The marker written after the move is the last event, so once it is
  // here the replay has delivered everything before it.
  const itemId = w.feedOwned.item.id
  await ws.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload?.item_id === itemId, 5000)
  assert.ok(reads >= 2, 'the replay took more than one batch')
  const got = markers(ws.journal(), w.feedOwned.item.id)
  assert.equal(got.length, 1, 'the marker from before the move stays out, the one after it replays')
  assert.equal(got[0].payload.title, WITHHELD_TEXT)
})

test('history reads: shaped for the caller as its features are now', async (t) => {
  const w = await world(t)
  await writeEvents(w)
  const seq = markers(stored(w), w.moved.item.id)[0].seq
  const reads = async (token) => ({
    before: (await w.s.http('/convo/coord/messages', { token })).json,
    around: (await w.s.http(`/convo/coord/messages?around_seq=${seq}`, { token })).json,
  })
  const app = await reads(w.phone)
  assert.ok(hasCanary(app.before) && hasCanary(app.around))
  assert.deepEqual(markers(app.before.events, w.moved.item.id)[0].payload.source, SOURCE)
  w.frame(true)
  const framed = await reads(w.box.token)
  assert.ok(hasCanary(about(framed.before.events, w.moved.item.id)))
  assert.equal(about(framed.before.events, w.feedOwned.item.id).length, 0)
  assert.equal(about(framed.around.events, w.feedOwned.item.id).length, 0)
  w.frame(false)
  const old = await reads(w.box.token)
  assert.equal(hasCanary(old), false)
  assert.equal(about(old.before.events, w.moved.item.id).length, 4)
  assert.equal(markers(old.before.events, w.moved.item.id)[0].payload.title, WITHHELD_TEXT)
  assert.equal(about(old.before.events, w.feedOwned.item.id).length, 0)
  const ownApp = markers(app.before.events, w.own.id)
  assert.deepEqual(markers(old.before.events, w.own.id), ownApp, 'the agent\'s own item reads byte for byte as the app\'s')
})

test('hub: a shaped frame goes per agent device; every other frame is one string for all agents', () => {
  const hub = makeHub()
  const sent = (c) => c.ws.sent
  const conn = (kind, deviceId) => ({ kind, deviceId, userId: 1, ws: { readyState: 1, sent: [], send(s) { this.sent.push(s) } } })
  const a1 = conn('agent', 1); const a1b = conn('agent', 1); const a2 = conn('agent', 2); const app = conn('client', 9)
  for (const c of [a1, a1b, a2, app]) hub.register(c)
  const frame = { kind: 'journal', seq: 1, convo_id: 'c', sender: 'journal', type: 'item', payload: { title: 'raw' } }
  const calls = []
  hub.broadcastJournal(1, frame, null, null, (c) => { calls.push(c.deviceId); return c.deviceId === 1 ? { ...frame, payload: { title: 'shaped' } } : null })
  assert.deepEqual(sent(a1).map(JSON.parse).map((f) => f.payload.title), ['shaped'])
  assert.deepEqual(sent(a1b).map(JSON.parse).map((f) => f.payload.title), ['shaped'])
  assert.equal(sent(a2).length, 0, 'null: nothing for that device')
  assert.deepEqual(JSON.parse(sent(app)[0]), frame, 'apps get the frame as stored')
  for (const c of [a1, a1b, a2, app]) c.ws.sent.length = 0
  hub.broadcastJournal(1, frame)
  assert.equal(sent(a1)[0], sent(a2)[0])
  assert.deepEqual(JSON.parse(sent(a1)[0]), frame)
  for (const c of [a1, a1b, a2, app]) hub.unregister(c)
})

test('org peers never read an integration-filed item; a contact on a granted mission still does', async (t) => {
  const w = await world(t)
  const { s, alice, bob } = w
  const link = (u, gid) => saveGithubIdentity(s.db, { userId: u.id, host: 'github.com', identity: { github_id: gid, login: u.name, scopes: ['github.com/acme'] }, token: `t${gid}`, now: 1 })
  link(alice, 1); link(bob, 2)
  const mission = (await s.http('/missions', { method: 'POST', token: w.box.token, body: { convo_id: 'coord', title: 'Launch', attach: false } })).json.mission
  s.db.prepare('UPDATE items SET mission_id=? WHERE id IN (?, ?)').run(mission.id, w.moved.item.id, w.own.id)
  const get = (p) => s.http(p, { token: w.bobPhone })
  const shared = (await get('/items?scope=shared')).json.items
  assert.ok(shared.some((i) => i.id === w.own.id), 'the org rule shares the agent\'s item')
  assert.equal(shared.some((i) => i.id === w.moved.item.id), false)
  assert.equal((await get(`/items/${w.moved.item.id}`)).status, 404)
  assert.equal((await get(`/items/${w.own.id}`)).status, 200)
  const detail = (await get(`/missions/${mission.id}`)).json
  assert.deepEqual(detail.items.map((i) => i.id), [w.own.id])
  const listed = (await get('/missions?scope=shared')).json
  const counts = listed.missions.find((m) => m.id === mission.id)
  assert.equal(counts.open_items, 1, 'counted like the list')
  assert.equal(counts.needs_you, 1, 'the agent\'s question only')
  assert.equal(hasCanary(shared) || hasCanary(detail), false)
  // A contact share of the same mission: the app sees it, tagged.
  const asked = await s.http('/contacts', { method: 'POST', token: w.phone, body: { user: 'bob' } })
  const theirs = (await s.http('/contacts', { token: w.bobPhone })).json.contacts[0]
  await s.http(`/contacts/${theirs.id}/answer`, { method: 'POST', token: w.bobPhone, body: { decision: 'approve' } })
  const now = Date.now()
  s.db.prepare(`INSERT INTO grants(id, owner_user_id, subject_kind, subject_id, contact_id, level, state, created_at, updated_at)
    VALUES('gr_read', ?, 'mission', ?, ?, 'read', 'active', ?, ?)`).run(alice.id, mission.id, asked.json.contact.id, now, now)
  const granted = await get(`/items/${w.moved.item.id}`)
  assert.equal(granted.status, 200)
  assert.equal(granted.json.item.shared_via, 'grant')
  assert.ok(hasCanary(granted.json.item))
  assert.deepEqual(granted.json.item.source, SOURCE)
})

test('a mission hand-over copies no integration-filed item and no integration comment', async (t) => {
  const w = await world(t)
  const { s, alice, bob } = w
  const mission = (await s.http('/missions', { method: 'POST', token: w.box.token, body: { convo_id: 'coord', title: 'Launch', attach: false } })).json.mission
  s.db.prepare('UPDATE items SET mission_id=? WHERE id IN (?, ?)').run(mission.id, w.moved.item.id, w.own.id)
  const preview = handoverPreview(s.db, { kind: 'mission', id: mission.id, ownerUserId: alice.id })
  assert.equal(preview.items, 1, 'only the agent\'s own item counts')
  const asked = await s.http('/contacts', { method: 'POST', token: w.phone, body: { user: 'bob' } })
  const theirs = (await s.http('/contacts', { token: w.bobPhone })).json.contacts[0]
  await s.http(`/contacts/${theirs.id}/answer`, { method: 'POST', token: w.bobPhone, body: { decision: 'approve' } })
  const now = Date.now()
  s.db.prepare(`INSERT INTO grants(id, owner_user_id, subject_kind, subject_id, contact_id, level, state, brief, created_at, updated_at)
    VALUES('gr_hand', ?, 'mission', ?, ?, 'owner', 'pending', 'Over to you.', ?, ?)`).run(alice.id, mission.id, asked.json.contact.id, now, now)
  const out = s.db.transaction(() => applyHandover(s.db, { g: getGrantRaw(s.db, 'gr_hand'), files: [] }))()
  assert.deepEqual(out.copies[0].items.map((x) => x.from), [w.own.id])
  const bobItems = s.db.prepare('SELECT * FROM items WHERE user_id=? AND mission_id=?').all(bob.id, out.copies[0].id)
  assert.equal(bobItems.length, 1)
  const bobComments = s.db.prepare('SELECT * FROM item_comments WHERE user_id=?').all(bob.id)
  assert.ok(bob.id)
  assert.equal(hasCanary(bobItems) || hasCanary(bobComments), false)
})

test('federation: an integration item crosses as placeholders only, with no tag and no device ids', async (t) => {
  const w = await world(t)
  const { s } = w
  const mission = (await s.http('/missions', { method: 'POST', token: w.box.token, body: { convo_id: 'coord', title: 'Launch', attach: false } })).json.mission
  s.db.prepare('UPDATE items SET mission_id=? WHERE id IN (?, ?)').run(mission.id, w.moved.item.id, w.own.id)
  const exported = grantedItemsExport(s.db, mission.id)
  const x = exported.find((e) => e.item.id === w.moved.item.id)
  assert.equal(x.item.title, FEDERATION_TEXT)
  assert.equal(x.item.body, FEDERATION_TEXT)
  assert.deepEqual(x.item.labels, [FEDERATION_TEXT])
  assert.deepEqual(x.item.links, [])
  assert.equal('source' in x.item, false)
  const [integComment, tap] = x.comments
  assert.equal(integComment.body, FEDERATION_TEXT)
  assert.equal(tap.meta.action, FEDERATION_TEXT)
  for (const c of x.comments) assert.equal('source' in c, false)
  assert.equal(hasCanary(exported), false)
  const wire = wireItem(x, blobsOf(s.db))
  assert.equal(wire.title, FEDERATION_TEXT)
  assert.equal(wire.comments.find((c) => c.ref === integComment.id).body, FEDERATION_TEXT)
  assert.deepEqual([wire.kind, wire.state, wire.num], ['question', 'open', w.moved.item.num])
  const text = JSON.stringify(wire)
  for (const k of ['source', 'filed_by_device_id', 'device_id', 'source_device_id', 'origin_device_id']) assert.equal(text.includes(`"${k}"`), false, k)
  assert.equal(hasCanary(wire), false)
  // The agent's own item crosses as before.
  const ownWire = wireItem(exported.find((e) => e.item.id === w.own.id), blobsOf(s.db))
  assert.equal(ownWire.title, 'Which?')
  // Every path that feeds the wire.
  const g = { id: 'gr_fed', subject_id: mission.id, sent_at: null }
  const pages = snapshotPages(s.db, g, 'sn_test')
  assert.equal(hasCanary(pages), false)
  assert.ok(pages.some((p) => p.items.some((i) => i.ref === w.moved.item.id && i.title === FEDERATION_TEXT)))
  const ev = eventBody(s.db, g, 'item', w.moved.item.id)
  assert.equal(ev.record.title, FEDERATION_TEXT)
  assert.equal(hasCanary(ev), false)
})

test('a reader that gets placeholders: the fallback keeps a user\'s own words, a tap on an agent\'s follow-up is the agent\'s, a signed tap loses its statement', async (t) => {
  const w = await world(t)
  const { s, alice, box, moved } = w
  const id = moved.item.id
  const oldBridge = () => readerOf(s.db, { kind: 'agent', userId: alice.id, deviceId: box.deviceId })
  const fallbackOf = (commentId) => about(stored(w), id).filter((e) => e.type === 'text' && e.payload.comment_id === commentId).at(-1)
  // The writes are made while the Coordinator's bridge frames, so a reply
  // is delivered to it at once (only a framing bridge owns an integration's
  // item); the reads below are an old bridge's, made with framing off.
  const post = async (token, body) => {
    w.frame(true)
    try { return await s.http(`/items/${id}/comments`, { method: 'POST', token, body }) } finally { w.frame(false) }
  }
  // A tap with words of its own: the old client still reads the words.
  const words = await post(w.phone, { action: 'No', body: 'Please wait until Monday' })
  assert.equal(words.status, 201)
  const wordsFb = shapeEvent(oldBridge(), fallbackOf(words.json.comment.id))
  assert.match(wordsFb.payload.body, /Please wait until Monday/)
  // Read again after the title is edited: the line is read by its own
  // shape, not the title as it is now, so the words stay and the old title
  // is still withheld.
  s.db.prepare('UPDATE items SET title=? WHERE id=?').run('A new title', id)
  const renamed = shapeEvent(oldBridge(), fallbackOf(words.json.comment.id))
  assert.match(renamed.payload.body, /Please wait until Monday/)
  assert.equal(hasCanary(renamed), false)
  assert.ok(wordsFb.payload.body.includes(`"${WITHHELD_TEXT}"`), 'the title is withheld')
  assert.equal(hasCanary(wordsFb), false)
  // A tap whose words are only the copied label: withheld.
  const bare = await post(w.phone, { action: `${CANARY} yes` })
  assert.equal(bare.status, 201)
  assert.equal(hasCanary(shapeEvent(oldBridge(), fallbackOf(bare.json.comment.id))), false)
  // The Coordinator asks a follow-up with its own buttons; the user taps one.
  const ask = await post(box.token, { body: 'Ship now?', actions: ['Ship', 'Hold'] })
  assert.equal(ask.status, 201)
  const tap = await post(w.phone, { action: 'Ship', reply_to: ask.json.comment.id })
  assert.equal(tap.status, 201)
  assert.equal(s.db.prepare('SELECT source_device_id FROM item_comments WHERE id=?').get(tap.json.comment.id).source_device_id, null)
  // Stored before the tap path stamped taps, or not: the label is the agent's either way.
  s.db.prepare('UPDATE item_comments SET source_device_id=NULL WHERE id=?').run(tap.json.comment.id)
  const read = (await s.http(`/items/${id}`, { token: box.token })).json
  const tapRead = read.comments.find((c) => c.id === tap.json.comment.id)
  assert.equal(tapRead.action, 'Ship')
  assert.equal('source' in tapRead, false, 'no false integration tag')
  const tapMarker = about(stored(w), id).filter((e) => e.type === 'item' && e.payload.comment?.id === tap.json.comment.id).at(-1)
  assert.equal(shapeEvent(oldBridge(), tapMarker).payload.comment.action, 'Ship')
  // A signed tap on the integration's own button: its statement names the label.
  s.db.prepare("INSERT INTO approval_keys(user_id, key_id, public_key, alg, name, enrolled_via, created_at) VALUES(?,'k1','pk','ES256','phone','password',1)").run(alice.id)
  const signed = addComment(s.db, {
    userId: alice.id, itemId: id, author: 'user', deviceId: w.phoneDevice, action: 'No',
    approve: () => ({ statement: JSON.stringify({ op: 'tap', action: `${CANARY} No`, key_id: 'k1' }), signature: 'sig' }),
  }).comment
  const after = (await s.http(`/items/${id}`, { token: box.token })).json
  assert.equal(after.comments.find((c) => c.id === signed.id).approval, null)
  assert.equal(hasCanary(after), false)
  {
    w.frame(true)
    const framed = (await s.http(`/items/${id}`, { token: box.token })).json
    assert.ok(framed.comments.find((c) => c.id === signed.id).approval.statement.includes(CANARY), 'a framing bridge keeps the statement')
    w.frame(false)
  }
  const app = (await s.http(`/items/${id}`, { token: w.phone })).json
  assert.ok(app.comments.find((c) => c.id === signed.id).approval.statement.includes(CANARY))
})
