import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { pinDevicePrivate } from '../src/db.js'
import { signEnvelope, newOpId } from '../src/federation-envelope.js'
import { MEDIA_PATH, MEDIA_HEADER } from '../src/federation-media.js'
import { world, post, grantOf, incoming, offer } from './federation-world.js'

// When a box turns private the remote copy drops what it wrote, and the
// owner's media.fetch stops serving those attachments too.
const raw = async (s, path, headers = {}) => {
  const r = await fetch(s.base + path, { headers })
  return { status: r.status, body: Buffer.from(await r.arrayBuffer()) }
}

async function setup(t) {
  const w = await world(t)
  const phone = (await w.a.http('/login', post({ username: 'alice', password: 'pw', device_name: 'alice-phone-2' }))).json.token
  const box = createAgent(w.a.db, w.users.alice.id, 'shed-box')
  upsertConversation(w.a.db, { id: 'shed', ownerUserId: w.users.alice.id, title: 'Shed', agentDeviceId: box.deviceId })
  await w.a.http(`/missions/${w.mission.id}/join`, { token: box.token, ...post({ convo_id: 'shed' }) })
  const upload = async (bytes) => {
    const r = await fetch(w.a.base + '/media', { method: 'POST', headers: { authorization: `Bearer ${phone}`, 'content-type': 'text/plain' }, body: bytes })
    assert.equal(r.status, 200); return r.json()
  }
  const g = await offer(w)
  await w.phones.bob(`/grants/${incoming(w.b)[0].id}/answer`, post({ decision: 'approve' }))
  await w.settle()
  assert.equal(grantOf(w.a, g.id).state, 'active')
  const fetchMedia = (media) => {
    const env = signEnvelope({ from: 'bob@b.example', to: 'alice@a.example', op: 'media.fetch', id: newOpId(), body: { grant: g.id, media }, ts: Date.now() }, w.b.federation.key.privateKey)
    return raw(w.a, MEDIA_PATH, { [MEDIA_HEADER]: Buffer.from(JSON.stringify(env)).toString('base64url') })
  }
  return { w, g, box, upload, fetchMedia }
}

test('media.fetch refuses an attachment on a comment by an agent that has since turned private', async (t) => {
  const { w, box, upload, fetchMedia } = await setup(t)
  const q = (await w.aliceBox('/items', post({ convo_id: 'work', kind: 'question', title: 'Tomatoes or beans?' }))).json.item
  const bytes = Buffer.from('shed-box attachment (dummy)')
  const up = await upload(bytes)
  const c = await w.a.http(`/items/${q.id}/comments`, { token: box.token, ...post({ body: 'Beans, from the shed', attachments: [{ blob_ref: up.media_id, mime: 'text/plain', name: 'shed.txt', size: up.size }] }) })
  assert.ok(c.status < 300, JSON.stringify(c.json))
  await w.settle()
  const copy = () => JSON.stringify(w.b.db.prepare('SELECT * FROM fed_replica_items').all())
  const sent = () => w.a.db.prepare("SELECT body FROM fed_outbox WHERE op IN ('mission.snapshot','mission.event') AND state='sent'").all().map((r) => r.body).join('\n')
  assert.ok(sent().includes(up.media_id), 'blob ref crossed before the flip')
  assert.equal((await fetchMedia(up.media_id)).status, 200, 'served before the flip')
  pinDevicePrivate(w.a.db, box.deviceId, true)
  await w.settle()
  assert.ok(!copy().includes('Beans, from the shed'), 'comment withdrawn from remote copy')
  const after = await fetchMedia(up.media_id)
  assert.equal(after.status, 404)
})

test('media.fetch refuses attachments on a mission withheld because its origin box turned private', async (t) => {
  const { w, box, upload, fetchMedia } = await setup(t)
  const it = (await w.a.http('/items', { token: box.token, ...post({ convo_id: 'shed', kind: 'task', title: 'From the shed' }) })).json.item
  const bytes = Buffer.from('shed item attachment (dummy)')
  const up = await upload(bytes)
  const c = await w.a.http(`/items/${it.id}/comments`, { token: box.token, ...post({ convo_id: 'shed', body: 'plan', attachments: [{ blob_ref: up.media_id, mime: 'text/plain', name: 'p.txt', size: up.size }] }) })
  assert.ok(c.status < 300, JSON.stringify(c.json))
  await w.settle()
  assert.ok(w.a.db.prepare("SELECT body FROM fed_outbox WHERE op IN ('mission.snapshot','mission.event') AND state='sent'").all().map((r) => r.body).join('\n').includes(up.media_id), 'blob ref crossed')
  const origin = w.a.db.prepare("SELECT id FROM devices WHERE name='alice-box'").get().id
  pinDevicePrivate(w.a.db, origin, true)
  await w.settle()
  assert.equal(w.b.db.prepare('SELECT COUNT(*) AS n FROM fed_replica_items').get().n, 0, 'copy dropped')
  const after = await fetchMedia(up.media_id)
  assert.equal(after.status, 404)
})

test('an item a box filed, now in a shared session, keeps its attachments served after the box turns private', async (t) => {
  const { w, box, upload, fetchMedia } = await setup(t)
  const bytes = Buffer.from('item body attachment (dummy)')
  const up = await upload(bytes)
  const r = await w.a.http('/items', { token: box.token, ...post({ convo_id: 'shed', kind: 'task', title: 'Seed list', attachments: [{ blob_ref: up.media_id, mime: 'text/plain', name: 'seeds.txt', size: up.size }] }) })
  assert.ok(r.status < 300, JSON.stringify(r.json))
  // The item has since moved to alice-box's session (as an item hand-over
  // leaves it): its body row is still shed-box's.
  w.a.db.prepare("UPDATE items SET origin_convo_id='work' WHERE id=?").run(r.json.item.id)
  await w.settle()
  pinDevicePrivate(w.a.db, box.deviceId, true)
  await w.settle()
  // The item now belongs to a session that is not private, so it stays in
  // the copy with its attachment, and the bytes stay fetchable.
  assert.ok(JSON.stringify(w.b.db.prepare('SELECT * FROM fed_replica_items').all()).includes('Seed list'))
  const after = await fetchMedia(up.media_id)
  assert.equal(after.status, 200)
  assert.ok(after.body.equals(bytes))
})
