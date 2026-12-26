import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent, revokeDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { setDeviceFeatures, pinDevicePrivate } from '../src/db.js'
import { getComment, createItem, closeItem } from '../src/items.js'
import { adoptDevice } from '../src/integration-manage.js'
import { offerHandover, pendingHandover } from '../src/item-handover.js'
import { withdrawComment } from '../src/withdrawn-comments.js'
import { emitTranscriptionMarker } from '../src/items-http.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'

// The owner rules at their edges (spec: integration identities §5.2): a
// pointer change wakes the box it releases to, says where replies go, keeps
// a private Coordinator's threads private and settles open offers; held
// replies go out in order, without the withdrawn ones and with their
// old-client text; a takeover by upsert releases; a held reply's transcript
// waits for it.

const ALL = ['messages', 'notices', 'questions', 'update_own']
const FRAMING = ['integration_framing']
let ipSeq = 0
const freshIp = () => `203.0.113.${++ipSeq % 250 + 1}`

// alice with Coordinator 'coord' on box-a (framing unless told otherwise),
// a second conversation 'coord2' on box-b, an integration and her phone.
async function world(t, { framing = true, framingB = true, coordinator = 'coord', serverOpts = {} } = {}) {
  const s = await startTestServer(serverOpts)
  t.after(() => s.close())
  const db = s.db
  const alice = await createUser(db, 'alice', 'pw')
  const box = createAgent(db, alice.id, 'box-a')
  const boxB = createAgent(db, alice.id, 'box-b')
  upsertConversation(db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
  upsertConversation(db, { id: 'coord2', ownerUserId: alice.id, title: 'Coordinator 2', agentDeviceId: boxB.deviceId })
  if (coordinator) setCoordinatorConvoId(db, alice.id, coordinator)
  if (framing) setDeviceFeatures(db, box.deviceId, FRAMING)
  if (framingB) setDeviceFeatures(db, boxB.deviceId, FRAMING)
  setIntegrationsEnabled(db, true)
  setIntegrationLimit(db, 'perMinute', 100000)
  const token = newIntegrationToken()
  const integ = insertIntegration(db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ALL, tokenHash: hashIntegrationToken(token) })
  const phone = (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'alice-phone' } })).json
  const file = async (body) => {
    const r = await s.http('/integration/v1/items', { method: 'POST', token, body, headers: { 'cf-connecting-ip': freshIp() } })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json
  }
  const comment = (itemId, body) => s.http(`/items/${itemId}/comments`, { method: 'POST', token: phone.token, body })
  const point = (convoId) => s.http('/coordinator', { method: 'PUT', token: phone.token, body: { convo_id: convoId } })
  const row = (id) => db.prepare('SELECT * FROM items WHERE id=?').get(id)
  const held = () => db.prepare('SELECT * FROM integration_held_markers ORDER BY id').all()
  const lastLine = (itemId) => db.prepare('SELECT * FROM item_comments WHERE item_id=? AND device_id=0 ORDER BY rowid DESC LIMIT 1').get(itemId)
  const markersIn = (convoId) => db.prepare("SELECT * FROM events WHERE convo_id=? AND type='item' ORDER BY seq").all(convoId).map((e) => ({ ...e, p: JSON.parse(e.payload) }))
  return { s, db, alice, box, boxB, integ, phone, file, comment, point, row, held, lastLine, markersIn }
}

test('a pointer change over HTTP that releases held replies wakes the new Coordinator\'s box', async (t) => {
  const wakes = []
  const w = await world(t, { coordinator: null, serverOpts: { waker: { enabled: true, wake: (name) => { wakes.push(name); return true } } } })
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  const reply = await w.s.http(`/items/${q.id}/comments`, {
    method: 'POST', token: w.phone.token, body: { body: 'yes' }, headers: { 'X-Matron-Time-Zone': 'Asia/Tokyo' },
  })
  assert.equal(reply.json.forwarded, false)
  assert.equal(w.held().length, 1)
  assert.equal(JSON.parse(w.held()[0].payload).sent_tz, 'Asia/Tokyo')
  assert.equal((await w.point('coord2')).status, 200)
  const released = w.db.prepare("SELECT type, sent_tz FROM events WHERE convo_id='coord2' AND sender='user:alice' AND type IN ('item', 'text') ORDER BY seq").all()
  assert.deepEqual(released, [{ type: 'item', sent_tz: 'Asia/Tokyo' }, { type: 'text', sent_tz: 'Asia/Tokyo' }])
  assert.equal(w.held().length, 0)
  assert.ok(wakes.includes('box-b'), `woke ${JSON.stringify(wakes)}`)
})

test('a pointer change to a box that does not frame says replies wait there', async (t) => {
  const w = await world(t, { framingB: false })
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'on it' })).json.forwarded, true)
  assert.equal((await w.point('coord2')).status, 200)
  assert.equal(w.row(q.id).origin_convo_id, 'coord2')
  assert.match(w.lastLine(q.id).body, /Replies wait until .*Coordinator 2.* can take them\.$/)
  // ...and when it frames, the line for the next move says they go there.
  assert.equal((await w.point('coord')).status, 200)
  assert.match(w.lastLine(q.id).body, /Replies now go to .*Coordinator.*\.$/)
})

test('no automatic move takes an item from a private Coordinator to an ordinary one', async (t) => {
  const w = await world(t)
  pinDevicePrivate(w.db, w.box.deviceId, true)
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'on it' })).json.forwarded, true)
  assert.equal(w.row(q.id).origin_convo_id, 'coord', 'filed to the private Coordinator')
  // The pointer moves to an ordinary Coordinator: the item stays.
  assert.equal((await w.point('coord2')).status, 200)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  // The next reply waits rather than moving the thread into view.
  const r = await w.comment(q.id, { body: 'still there?' })
  assert.equal(r.json.forwarded, false)
  assert.equal(w.row(q.id).pending_owner, 1)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  assert.equal(w.markersIn('coord2').filter((e) => e.p.item_id === q.id).length, 0)
  // Back to the private Coordinator: it is delivered there.
  assert.equal((await w.point('coord')).status, 200)
  assert.equal(w.row(q.id).pending_owner, 0)
  assert.equal(w.held().length, 0)
  assert.ok(w.markersIn('coord').some((e) => e.p.comment?.id === r.json.comment.id))
})

test('a move into a private Coordinator leaves the old conversation a marker that names no destination', async (t) => {
  const w = await world(t)
  pinDevicePrivate(w.db, w.boxB.deviceId, true)
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'on it' })).json.forwarded, true)
  assert.equal((await w.point('coord2')).status, 200)
  assert.equal(w.row(q.id).origin_convo_id, 'coord2')
  const m = w.markersIn('coord').filter((e) => e.p.item_id === q.id && e.p.action === 'updated').at(-1)
  assert.equal(m.p.origin_convo_id, null)
  assert.equal(m.p.origin_convo_title, null)
  assert.equal(m.p.comment.body, '**Moved** to another conversation.')
  assert.ok(!m.payload.includes('coord2') && !m.payload.includes('Coordinator 2') && !m.payload.includes('box-b'))
  // The thread itself, readable only where the item now is, says where.
  assert.match(w.lastLine(q.id).body, /Coordinator 2/)
})

test('an automatic move withdraws an open handover offer, and awaiting is left alone', async (t) => {
  const w = await world(t)
  const boxC = createAgent(w.db, w.alice.id, 'box-c')
  upsertConversation(w.db, { id: 'other', ownerUserId: w.alice.id, title: 'Other', agentDeviceId: boxC.deviceId })
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'on it' })).json.forwarded, true)
  offerHandover(w.db, { userId: w.alice.id, itemId: q.id, toConvoId: 'other', offeredBy: 'owner', offeredByDeviceId: w.box.deviceId, offeredByConvoId: 'coord' })
  assert.ok(pendingHandover(w.db, q.id))
  const awaitingBefore = w.row(q.id).awaiting
  // Away and back again: the offer must not come back to life with A.
  assert.equal((await w.point('coord2')).status, 200)
  assert.equal(pendingHandover(w.db, q.id), null)
  assert.equal(w.db.prepare('SELECT state FROM item_handovers WHERE item_id=?').get(q.id).state, 'withdrawn')
  assert.match(w.lastLine(q.id).body, /The handover offer to .*Other.* is off\./)
  assert.equal(w.row(q.id).awaiting, awaitingBefore)
  assert.equal((await w.point('coord')).status, 200)
  assert.equal(pendingHandover(w.db, q.id), null)
})

test('a reply withdrawn while held is dropped at release: no marker, no turn', async (t) => {
  const w = await world(t, { coordinator: null })
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  const r = await w.comment(q.id, { body: 'oops, not this' })
  assert.equal(r.json.forwarded, false)
  withdrawComment(w.db, { userId: w.alice.id, itemId: q.id, commentId: r.json.comment.id })
  assert.equal((await w.point('coord')).status, 200)
  assert.equal(w.held().length, 0)
  assert.equal(w.row(q.id).pending_owner, 0)
  assert.equal(w.row(q.id).turn_requested_at, null, 'no turn')
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM events WHERE convo_id='coord' AND payload LIKE ?").get(`%${r.json.comment.id}%`).n, 0)
})

test('a reply while a framing Coordinator has not yet released goes out after the earlier held ones, in order', async (t) => {
  const w = await world(t, { framing: false })
  const a = await w.file({ kind: 'question', title: 'A?', actions: ['Ok'] })
  const b = await w.file({ kind: 'question', title: 'B?', actions: ['Ok'] })
  const r1 = await w.comment(a.id, { body: 'first' })
  const r2 = await w.comment(b.id, { body: 'second' })
  assert.equal(r1.json.forwarded, false)
  assert.equal(r2.json.forwarded, false)
  // The box declares framing (its hello stored the features) but nothing
  // has released yet, as while its replay runs.
  setDeviceFeatures(w.db, w.box.deviceId, FRAMING)
  const r3 = await w.comment(b.id, { body: 'third' })
  assert.equal(r3.json.forwarded, true)
  const order = w.markersIn('coord').filter((e) => e.p.comment && [r1, r2, r3].some((r) => r.json.comment.id === e.p.comment.id)).map((e) => e.p.comment.id)
  assert.deepEqual(order, [r1, r2, r3].map((r) => r.json.comment.id))
  assert.equal(w.held().length, 0)
  assert.equal(w.row(a.id).pending_owner, 0)
  assert.ok(w.row(a.id).turn_requested_at != null, 'the other item released is a turn too')
  // Each released ask names the last reply released on its item, which a
  // bridge that steers that reply may then clear (item_taken).
  assert.equal(w.row(a.id).turn_request_comment_id, r1.json.comment.id)
  assert.equal(w.row(b.id).turn_request_comment_id, r3.json.comment.id)
})

test('a framing box that takes over the Coordinator conversation by upsert gets the waiting items', async (t) => {
  const w = await world(t, { framing: false })
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'yes' })).json.forwarded, false)
  // The old box is revoked; a re-paired one (framing, said hello before it
  // owned the conversation) reclaims 'coord'.
  revokeDevice(w.db, w.box.deviceId)
  const fresh = createAgent(w.db, w.alice.id, 'box-a2')
  const ws = await makeWsClient(w.s.base, { token: fresh.token, cursor: null, hello: { features: FRAMING } })
  t.after(() => ws.close())
  await ws.waitFor((f) => f.op === 'hello_ok')
  assert.equal(w.held().length, 1, 'not its conversation yet: nothing released')
  ws.send({ op: 'convo_upsert', convo_id: 'coord', title: 'Coordinator' })
  await ws.waitFor((f) => f.kind === 'journal' && f.payload?.item_id === q.id && f.payload?.comment?.body === 'yes')
  assert.equal(w.held().length, 0)
  assert.equal(w.row(q.id).pending_owner, 0)
  assert.equal(w.row(q.id).origin_device_id, fresh.deviceId)
})

test('an item already in the Coordinator conversation takes the new box as owner when released', async (t) => {
  const w = await world(t, { framing: false })
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'yes' })).json.forwarded, false)
  // Pending, but already filed in the Coordinator conversation under the old box.
  w.db.prepare("UPDATE items SET origin_convo_id='coord', origin_device_id=? WHERE id=?").run(w.box.deviceId, q.id)
  revokeDevice(w.db, w.box.deviceId)
  const fresh = createAgent(w.db, w.alice.id, 'box-a3')
  const ws = await makeWsClient(w.s.base, { token: fresh.token, cursor: null, hello: { features: FRAMING } })
  t.after(() => ws.close())
  await ws.waitFor((f) => f.op === 'hello_ok')
  ws.send({ op: 'convo_upsert', convo_id: 'coord', title: 'Coordinator' })
  await ws.waitFor((f) => f.kind === 'journal' && f.payload?.item_id === q.id && f.payload?.comment?.body === 'yes')
  assert.equal(w.row(q.id).pending_owner, 0)
  assert.equal(w.row(q.id).origin_device_id, fresh.deviceId)
})

test('a held reply\'s transcript sends no marker until the reply is released', async (t) => {
  const w = await world(t, { coordinator: null })
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  const r = await w.comment(q.id, { body: 'voice' })
  assert.equal(r.json.forwarded, false)
  const before = w.db.prepare('SELECT MAX(seq) AS s FROM events').get().s
  const ctx = { db: w.db, hub: w.s.hub, pushPipeline: { onAppend() {} }, waker: null }
  const settled = { item: w.row(q.id), comment: getComment(w.db, r.json.comment.id), failed: false, userId: w.alice.id, deviceId: w.phone.device_id }
  emitTranscriptionMarker(ctx, { ...settled, item: { ...settled.item, origin_convo_id: w.row(q.id).origin_convo_id } })
  assert.equal(w.db.prepare('SELECT MAX(seq) AS s FROM events').get().s, before, 'nothing written while held')
  // Released: a later transcript follows the reply to its new owner.
  assert.equal((await w.point('coord')).status, 200)
  const after = w.db.prepare('SELECT MAX(seq) AS s FROM events').get().s
  // The job read the item before the release moved it: the stale copy
  // still names the old conversation, and the marker must not go there.
  emitTranscriptionMarker(ctx, settled)
  const ev = w.db.prepare('SELECT * FROM events WHERE seq > ? AND type=\'item\'').all(after)
  assert.equal(ev.length, 1)
  assert.equal(ev[0].convo_id, 'coord')
})

test('a reply on an item already in the Coordinator conversation makes the box that took it over its owner', async (t) => {
  const w = await world(t)
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'first' })).json.forwarded, true)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  assert.equal(w.row(q.id).origin_device_id, w.box.deviceId)
  // Box A is revoked; a new framing box takes the Coordinator conversation.
  revokeDevice(w.db, w.box.deviceId)
  const fresh = createAgent(w.db, w.alice.id, 'box-a2')
  const ws = await makeWsClient(w.s.base, { token: fresh.token, cursor: null, hello: { features: FRAMING } })
  t.after(() => ws.close())
  await ws.waitFor((f) => f.op === 'hello_ok')
  ws.send({ op: 'convo_upsert', convo_id: 'coord', title: 'Coordinator' })
  const owner = () => w.db.prepare("SELECT agent_device_id FROM conversations WHERE id='coord'").get().agent_device_id
  for (let i = 0; i < 100 && owner() !== fresh.deviceId; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(owner(), fresh.deviceId)
  assert.equal(w.row(q.id).origin_device_id, w.box.deviceId, 'nothing pending: the takeover alone moves nothing')
  assert.equal((await w.comment(q.id, { body: 'second' })).json.forwarded, true)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  assert.equal(w.row(q.id).origin_device_id, fresh.deviceId)
})

test('a pointer change to a conversation whose box was revoked moves nothing', async (t) => {
  const w = await world(t)
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'on it' })).json.forwarded, true)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  revokeDevice(w.db, w.boxB.deviceId) // coord2 still names box-b
  assert.equal((await w.point('coord2')).status, 200)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  assert.equal(w.row(q.id).origin_device_id, w.box.deviceId)
})

test('a closed item\'s held replies wait until it is reopened', async (t) => {
  const w = await world(t, { coordinator: null })
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'yes' })).json.forwarded, false)
  w.db.prepare("UPDATE items SET state='closed' WHERE id=?").run(q.id)
  assert.equal((await w.point('coord')).status, 200)
  assert.equal(w.row(q.id).pending_owner, 1, 'closed: not released')
  assert.equal(w.held().length, 1)
  w.db.prepare("UPDATE items SET state='open' WHERE id=?").run(q.id)
  assert.equal((await w.point('coord2')).status, 200)
  assert.equal(w.row(q.id).pending_owner, 0)
  assert.equal(w.held().length, 0)
})

// Sends the headers of an agent's write, runs `between`, then the body.
async function slowWrite(w, method, path, payload, between) {
  const body = JSON.stringify(payload)
  const { request } = await import('node:http')
  const u = new URL(w.s.base)
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path, method,
      headers: { authorization: `Bearer ${w.box.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (r) => {
      let data = ''
      r.on('data', (c) => { data += c })
      r.on('end', () => resolve({ status: r.statusCode, data }))
    })
    req.on('error', reject)
    req.flushHeaders()
    setTimeout(async () => {
      try { await between(); req.end(body) } catch (err) { reject(err) }
    }, 100)
  })
}

test('an agent\'s edit of an item that moves into a private conversation while its body is read answers 404', async (t) => {
  const w = await world(t)
  pinDevicePrivate(w.db, w.boxB.deviceId, true)
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'on it' })).json.forwarded, true)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  const res = await slowWrite(w, 'PATCH', `/items/${q.id}`, { title: 'Renamed' }, async () => {
    assert.equal((await w.point('coord2')).status, 200)
    assert.equal(w.row(q.id).origin_convo_id, 'coord2')
  })
  assert.equal(res.status, 404, res.data)
  assert.ok(!res.data.includes('coord2') && !res.data.includes('Coordinator 2'))
  assert.equal(w.row(q.id).title, 'Merge it?')
})

test('an agent\'s comment on an item that moves into a private conversation while its body is read answers 404', async (t) => {
  const w = await world(t)
  pinDevicePrivate(w.db, w.boxB.deviceId, true)
  const q = await w.file({ kind: 'question', title: 'Merge it?', actions: ['Merge'] })
  assert.equal((await w.comment(q.id, { body: 'on it' })).json.forwarded, true)
  assert.equal(w.row(q.id).origin_convo_id, 'coord')
  const body = JSON.stringify({ body: 'looking' })
  const { request } = await import('node:http')
  const u = new URL(w.s.base)
  const res = await new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: `/items/${q.id}/comments`, method: 'POST',
      headers: { authorization: `Bearer ${w.box.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (r) => {
      let data = ''
      r.on('data', (c) => { data += c })
      r.on('end', () => resolve({ status: r.statusCode, data }))
    })
    req.on('error', reject)
    // Headers first; the item moves to the private Coordinator before the body arrives.
    req.flushHeaders()
    setTimeout(async () => {
      try {
        assert.equal((await w.point('coord2')).status, 200)
        assert.equal(w.row(q.id).origin_convo_id, 'coord2')
        req.end(body)
      } catch (err) { reject(err) }
    }, 100)
  })
  assert.equal(res.status, 404, res.data)
  assert.ok(!res.data.includes('coord2') && !res.data.includes('Coordinator 2'))
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM item_comments WHERE item_id=? AND body='looking'").get(q.id).n, 0)
})

test('a reply reopening another device\'s closed item in an adopted feed reaches the Coordinator, or waits for one; its filer stays', async (t) => {
  for (const coordinator of ['coord', null]) {
    await t.test(coordinator ? 'with a live Coordinator' : 'with none', async (t) => {
      const w = await world(t, { coordinator })
      const script = createAgent(w.db, w.alice.id, 'script-box')
      upsertConversation(w.db, { id: 'c-script', ownerUserId: w.alice.id, title: 'Backups', agentDeviceId: script.deviceId })
      const phoneId = w.db.prepare("SELECT id FROM devices WHERE name='alice-phone'").get().id
      const q = createItem(w.db, { userId: w.alice.id, kind: 'question', title: 'keep old backups?', awaiting: 'agent', originConvoId: 'c-script', originDeviceId: phoneId, createdBy: 'user' }).item
      closeItem(w.db, { userId: w.alice.id, itemId: q.id, resolution: 'answered', author: 'user', deviceId: phoneId })
      adoptDevice({ db: w.db, hub: w.s.hub }, script.deviceId, { slug: 'backups' })
      const r = await w.comment(q.id, { body: 'actually, ask me again' })
      assert.equal(r.status, 201, JSON.stringify(r.json))
      const row = w.row(q.id)
      assert.equal(row.state, 'open')
      assert.equal(row.filed_by_device_id, phoneId)
      if (coordinator) {
        assert.equal(r.json.forwarded, true)
        assert.equal(row.origin_convo_id, 'coord')
        assert.ok(w.markersIn('coord').some((e) => e.p.comment?.id === r.json.comment.id))
      } else {
        assert.equal(r.json.forwarded, false)
        assert.equal(row.pending_owner, 1)
        assert.equal(w.held().length, 1)
        // A Coordinator set later takes it, with the held reply.
        assert.equal((await w.point('coord')).status, 200)
        assert.equal(w.row(q.id).origin_convo_id, 'coord')
        assert.equal(w.held().length, 0)
      }
    })
  }
})
