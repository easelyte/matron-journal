import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { getBlob, openDb, pinDevicePrivate } from '../src/db.js'
import { append, upsertConversation } from '../src/journal.js'
import { drainSync, reapOrphanBlobsPass, runReapMedia, runReapOrphanBlobs } from '../src/retention.js'
import { makeWsClient, startTestServer } from './helpers.js'

const DAY = 24 * 60 * 60 * 1000

async function fleet(t) {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-box-avatar-'))
  const s = await startTestServer({ mediaDir })
  t.after(async () => {
    await s.close()
    fs.rmSync(mediaDir, { recursive: true, force: true })
  })
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const privateBox = createAgent(s.db, alice.id, 'box-b')
  pinDevicePrivate(s.db, privateBox.deviceId, true)
  const otherBox = createAgent(s.db, bob.id, 'box-c')
  const client = createClientDevice(s.db, alice.id, 'phone')
  const other = createClientDevice(s.db, bob.id, 'tablet')
  const put = (body, { token = client.token, id = box.deviceId } = {}) =>
    s.http(`/devices/${id}/avatar`, { method: 'PUT', token, body })
  const upload = async (type, bytes, token = client.token) => {
    const r = await fetch(s.base + '/media', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type }, body: bytes })
    assert.equal(r.status, 200)
    return (await r.json()).media_id
  }
  return { s, mediaDir, alice, box, privateBox, otherBox, client, other, put, upload }
}

test('box avatars validate the target, caller, and owned image', async (t) => {
  const { box, privateBox, otherBox, client, other, put, upload } = await fleet(t)
  assert.deepEqual(await put({ avatar: null }, { token: box.token }), { status: 403, json: { error: 'forbidden' } })
  for (const target of [{ id: otherBox.deviceId }, { id: 9999 }, { id: privateBox.deviceId, token: box.token }]) {
    assert.deepEqual(await put({ avatar: null }, target), { status: 404, json: { error: 'not_found' } })
  }
  assert.deepEqual(await put({ avatar: null }, { id: client.deviceId }), { status: 400, json: { error: 'not_agent_device' } })

  const largest = await upload('image/jpeg', Buffer.alloc(512 * 1024))
  const foreign = await upload('image/png', Buffer.from('png'), other.token)
  const wrongType = await upload('image/gif', Buffer.from('gif'))
  const oversized = await upload('image/webp', Buffer.alloc(512 * 1024 + 1))
  assert.deepEqual(await put({ avatar: largest }), { status: 200, json: { device_id: box.deviceId, avatar: largest } })
  for (const [body, error] of [
    [{}, 'invalid_box_avatar'],
    [{ avatar: '' }, 'invalid_box_avatar'],
    [{ avatar: 42 }, 'invalid_box_avatar'],
    [{ avatar: null, extra: true }, 'invalid_box_avatar'],
    [{ avatar: 'missing' }, 'box_avatar_not_found'],
    [{ avatar: foreign }, 'box_avatar_not_found'],
    [{ avatar: wrongType }, 'box_avatar_invalid_type'],
    [{ avatar: oversized }, 'box_avatar_too_large'],
  ]) {
    assert.deepEqual(await put(body), { status: 400, json: { error } })
  }
  assert.deepEqual(await put({ avatar: null }), { status: 200, json: { device_id: box.deviceId, avatar: null } })
})

test('box avatar reads, downloads, and live changes stay scoped to the user', async (t) => {
  const { s, box, privateBox, otherBox, client, other, put, upload } = await fleet(t)
  const connect = async (token) => {
    const ws = await makeWsClient(s.base, { token, cursor: null })
    t.after(() => ws.close())
    return { ws, hello: await ws.waitFor((f) => f.op === 'hello_ok') }
  }
  const { ws, hello } = await connect(client.token)
  const bridge = await connect(box.token)
  const stranger = await connect(other.token)
  const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#334455' } }).png().toBuffer()
  const avatar = await upload('image/png', image)
  const deviceId = privateBox.deviceId
  assert.deepEqual(hello.agents, [
    { device_id: box.deviceId, name: 'box-a', tag_char: null, avatar: null },
    { device_id: deviceId, name: 'box-b', tag_char: null, avatar: null, private: true },
  ])
  assert.equal(bridge.hello.agents, undefined)
  assert.deepEqual(stranger.hello.agents, [{ device_id: otherBox.deviceId, name: 'box-c', tag_char: null, avatar: null }])
  const set = await put({ avatar }, { id: deviceId })
  assert.deepEqual(set, { status: 200, json: { device_id: deviceId, avatar } })
  assert.deepEqual(await ws.waitFor((f) => f.kind === 'box_avatar'), { kind: 'box_avatar', ...set.json })

  const next = await connect(client.token)
  assert.equal(next.hello.seq, hello.seq, 'the change takes no journal sequence')
  const selected = hello.agents.map((d) => d.device_id === deviceId ? { ...d, avatar } : d)
  assert.deepEqual(next.hello.agents, selected)
  const list = (await s.http('/devices', { token: client.token })).json.devices
  assert.equal(list.find((d) => d.device_id === deviceId).avatar, avatar)
  assert.equal(list.find((d) => d.device_id === box.deviceId).avatar, null)
  assert.equal('avatar' in list.find((d) => d.kind === 'client'), false)
  assert.deepEqual((await s.http('/snapshot', { token: client.token })).json.agents, selected)
  assert.equal((await s.http('/roster', { token: client.token })).json.agents.find((d) => d.device_id === deviceId).avatar, avatar)
  for (const [route, key] of [['/roster', 'agents'], ['/snapshot', 'agents']]) {
    const r = await s.http(route, { token: box.token })
    assert.deepEqual(r.json[key].map((d) => d.device_id), [box.deviceId])
    assert.equal(r.json[key].some((d) => 'private' in d), false)
  }

  for (const [token, status] of [[client.token, 200], [other.token, 404]]) {
    const r = await fetch(`${s.base}/media/${avatar}`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(r.status, status)
    const bytes = Buffer.from(await r.arrayBuffer())
    if (status === 200) assert.deepEqual(bytes, image)
  }

  const renamed = await s.http(`/devices/${deviceId}/rename`, { method: 'POST', token: client.token, body: { name: 'box-d' } })
  assert.equal(renamed.json.device.avatar, avatar)
  assert.equal((await ws.waitFor((f) => f.kind === 'device_meta')).avatar, avatar)
  await put({ avatar }, { id: deviceId })
  await put({ avatar: null }, { id: deviceId })
  for (const w of [ws, next.ws]) {
    assert.deepEqual(await w.waitFor((f) => f.kind === 'box_avatar' && f.avatar === null), { kind: 'box_avatar', device_id: deviceId, avatar: null })
  }
  assert.equal(ws.frames.filter((f) => f.kind === 'box_avatar').length, 2)
  assert.equal(bridge.ws.frames.some((f) => f.kind === 'box_avatar'), false)
  assert.equal(stranger.ws.frames.some((f) => f.kind === 'box_avatar'), false)
})

test('orphan cleanup protects a new box avatar during a paused scan and releases former avatars', async (t) => {
  const { s, mediaDir, alice, box, client, put, upload } = await fleet(t)
  const first = await upload('image/png', Buffer.from('first'))
  const second = await upload('image/png', Buffer.from('second'))
  const paths = [first, second].map((id) => getBlob(s.db, id).disk_path)
  s.db.prepare('UPDATE blobs SET created_at=?').run(Date.now() - 3 * DAY)
  await put({ avatar: first })
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  append(s.db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'text', payload: { body: 'Hello' } })
  const opts = { graceMs: DAY, mediaDir, scanBatchRows: 1 }
  const pass = reapOrphanBlobsPass(s.db, opts)
  assert.equal(pass.next().done, false)
  await put({ avatar: second })
  assert.equal(drainSync(pass).reaped, 0)
  assert.equal(runReapOrphanBlobs(s.db, opts).reaped, 1)
  assert.equal(getBlob(s.db, first), undefined)
  assert.equal(fs.existsSync(paths[0]), false)
  assert.ok(getBlob(s.db, second))
  assert.ok(fs.existsSync(paths[1]))

  await put({ avatar: null })
  assert.equal(runReapOrphanBlobs(s.db, opts).reaped, 1)
  assert.equal(getBlob(s.db, second), undefined)
  assert.equal(fs.existsSync(paths[1]), false)

  const third = await upload('image/png', Buffer.from('third'))
  s.db.prepare('UPDATE blobs SET created_at=? WHERE id=?').run(Date.now() - 3 * DAY, third)
  await put({ avatar: third })
  const revoked = await s.http(`/devices/${box.deviceId}/revoke`, { method: 'POST', token: client.token })
  assert.equal(revoked.status, 200)
  assert.equal(runReapOrphanBlobs(s.db, opts).reaped, 1)
  assert.equal(getBlob(s.db, third), undefined)
})

test('quota retention protects a box avatar also used as a chat attachment', async (t) => {
  const { s, alice, put, upload } = await fleet(t)
  const avatar = await upload('image/png', Buffer.alloc(500))
  const ordinary = await upload('image/png', Buffer.alloc(500))
  s.db.prepare('UPDATE blobs SET created_at=?').run(Date.now() - 3 * DAY)
  await put({ avatar })
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  append(s.db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'image', payload: { blob_ref: avatar }, blobRef: avatar })
  assert.deepEqual(runReapMedia(s.db, { quotaBytes: 1000 }), { reaped: 1, bytesFreed: 500 })
  assert.ok(getBlob(s.db, avatar))
  assert.equal(getBlob(s.db, ordinary), undefined)
})

test('the avatar migration preserves an existing device and can run twice', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-box-avatar-migration-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'journal.db')
  const before = openDb(file)
  const alice = await createUser(before, 'alice', 'pw')
  const box = createAgent(before, alice.id, 'box-a')
  before.close()
  const raw = new Database(file)
  raw.exec('DROP INDEX idx_devices_avatar; ALTER TABLE devices DROP COLUMN avatar')
  raw.close()
  for (let i = 0; i < 2; i++) {
    const db = openDb(file)
    try {
      assert.deepEqual(db.prepare('SELECT name, avatar FROM devices WHERE id=?').get(box.deviceId), { name: 'box-a', avatar: null })
    } finally { db.close() }
  }
})
