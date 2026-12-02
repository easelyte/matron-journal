import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import sharp from 'sharp'
import { startTestServer } from './helpers.js'
import { createUser } from '../src/auth.js'
import { openDb, getBlob, insertBlob, userBlobBytes, getKeptPreview } from '../src/db.js'
import { upsertConversation, append } from '../src/journal.js'
import { createItem, addComment } from '../src/items.js'
import { writeBlobSync } from '../src/media.js'
import { makeMediaPreviews, previewPath, sweepPreviewsPass } from '../src/media-preview.js'
import { drainSync, drainAsync, reapMediaPass } from '../src/retention.js'
import { canReadBlob } from '../src/visibility.js'

// The quota reaper keeps the preview of an item-thread picture it deletes,
// so the thread still shows it at thumbnail size (src/retention.js).

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'matron-kept-preview-'))
}

// A picture that does not compress away: random pixels.
async function noisePng(width, height) {
  const raw = crypto.randomBytes(width * height * 3)
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer()
}

function seedPicture(db, mediaDir, userId, png, { width = 1100, height = 900 } = {}) {
  const blob = writeBlobSync(mediaDir, png)
  insertBlob(db, { id: blob.id, ownerUserId: userId, contentType: 'image/png', size: blob.size, sha256: blob.sha256, diskPath: blob.diskPath, width, height })
  return getBlob(db, blob.id)
}

function attachToItem(db, userId, blob, daysAgo = 10) {
  const it = createItem(db, { userId, kind: 'question', title: 'Which cover?', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const c = addComment(db, { userId, itemId: it.id, author: 'agent', deviceId: 1, body: '', attachments: [{ blob_ref: blob.id, mime: 'image/png', name: 'cover.png', size: blob.size, width: 1100, height: 900 }] }).comment
  db.prepare('UPDATE item_comments SET created_at=? WHERE id=?').run(Date.now() - daysAgo * 86400000, c.id)
  return { item: it, comment: c }
}

// A quota these pictures pass the reaper's 90% mark with, and their
// previews fit under its 70% target. With lowPct 36 the target is 40% of
// them: two pictures of a size both go.
const quotaFor = (...blobs) => Math.floor(blobs.reduce((n, b) => n + b.size, 0) / 0.9)

const entryOf = (db, comment) => JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(comment.id).attachments)[0]

async function fixture() {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const mediaDir = tmpDir()
  const previews = makeMediaPreviews({ mediaDir, log: { log() {}, warn() {} } })
  return { db, alice, mediaDir, previews }
}

test('the reaper makes and keeps the preview of an item-thread picture it deletes', async (t) => {
  const { db, alice, mediaDir, previews } = await fixture()
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }))
  const blob = seedPicture(db, mediaDir, alice.id, await noisePng(1100, 900))
  const { comment } = attachToItem(db, alice.id, blob)
  assert.ok(!fs.existsSync(previewPath(mediaDir, blob.id)), 'no preview yet: uploaded before previews existed')

  const r = await drainAsync(reapMediaPass(db, { quotaBytes: quotaFor(blob), mediaDir, ensurePreview: (b) => previews.ensure(b) }))

  const at = previewPath(mediaDir, blob.id)
  const kept = fs.statSync(at).size
  assert.ok(kept > 0 && kept < blob.size / 4, `preview ${kept} bytes vs original ${blob.size}`)
  assert.equal(getBlob(db, blob.id), undefined, 'the original is deleted')
  assert.ok(!fs.existsSync(blob.disk_path))
  assert.deepEqual(r, { reaped: 1, bytesFreed: blob.size - kept })
  const row = getKeptPreview(db, blob.id)
  assert.equal(row.owner_user_id, alice.id)
  assert.equal(row.size, kept)
  const entry = entryOf(db, comment)
  assert.equal(entry.expired, true)
  assert.equal(entry.preview_kept, true)
  assert.equal(entry.blob_ref, blob.id)
  assert.equal(userBlobBytes(db, alice.id), kept, 'the kept preview counts in the quota')

  // The preview sweep leaves it: it is the only copy left.
  assert.deepEqual(drainSync(sweepPreviewsPass(db, { mediaDir })), { removed: 0 })
  assert.ok(fs.existsSync(at))
})

test('without a way to wait (drainSync), the reaper keeps only previews already made', async (t) => {
  const { db, alice, mediaDir, previews } = await fixture()
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }))
  const made = seedPicture(db, mediaDir, alice.id, await noisePng(1100, 900))
  const notMade = seedPicture(db, mediaDir, alice.id, await noisePng(1100, 900))
  const a = attachToItem(db, alice.id, made, 20).comment
  const b = attachToItem(db, alice.id, notMade, 10).comment
  await previews.ensure(made)

  drainSync(reapMediaPass(db, { quotaBytes: quotaFor(made, notMade), lowPct: 36, mediaDir }))

  assert.equal(getBlob(db, made.id), undefined)
  assert.equal(getBlob(db, notMade.id), undefined)
  assert.ok(getKeptPreview(db, made.id))
  assert.equal(getKeptPreview(db, notMade.id), undefined)
  assert.equal(entryOf(db, a).preview_kept, true)
  assert.equal(entryOf(db, b).preview_kept, undefined)
  assert.equal(entryOf(db, b).expired, true)
})

test('a picture only a chat event names keeps nothing, and the sweep deletes its cached preview', async (t) => {
  const { db, alice, mediaDir, previews } = await fixture()
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }))
  const blob = seedPicture(db, mediaDir, alice.id, await noisePng(1100, 900))
  const ev = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'image', payload: { blob_ref: blob.id, name: 'x.png', content_type: 'image/png', size: blob.size }, blobRef: blob.id })
  db.prepare('UPDATE events SET ts=?, blob_ref=? WHERE user_id=? AND seq=?').run(Date.now() - 10 * 86400000, blob.id, alice.id, ev.seq)
  await previews.ensure(blob)

  const r = await drainAsync(reapMediaPass(db, { quotaBytes: 1000, mediaDir, ensurePreview: (b) => previews.ensure(b) }))

  assert.deepEqual(r, { reaped: 1, bytesFreed: blob.size })
  assert.equal(getKeptPreview(db, blob.id), undefined)
  assert.deepEqual(drainSync(sweepPreviewsPass(db, { mediaDir })), { removed: 1 })
})

test('kept previews go last, oldest first, when deleting every original is not enough', async (t) => {
  const { db, alice, mediaDir, previews } = await fixture()
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }))
  const older = seedPicture(db, mediaDir, alice.id, await noisePng(1100, 900))
  const newer = seedPicture(db, mediaDir, alice.id, await noisePng(1100, 900))
  const a = attachToItem(db, alice.id, older, 20).comment
  const b = attachToItem(db, alice.id, newer, 10).comment
  const ensurePreview = (x) => previews.ensure(x)
  await drainAsync(reapMediaPass(db, { quotaBytes: quotaFor(older, newer), lowPct: 36, mediaDir, ensurePreview, now: 1000 }))
  assert.ok(getKeptPreview(db, older.id))
  assert.ok(getKeptPreview(db, newer.id))
  db.prepare('UPDATE kept_previews SET kept_at=? WHERE id=?').run(500, older.id)
  const olderSize = getKeptPreview(db, older.id).size
  const newerSize = getKeptPreview(db, newer.id).size

  // A quota the two previews together pass, and the newer one alone does not.
  const quota = Math.ceil((newerSize + 1) / 0.7)
  assert.ok(olderSize + newerSize >= quota * 0.9, 'fixture: both previews are over the high-water mark')
  const r = await drainAsync(reapMediaPass(db, { quotaBytes: quota, mediaDir, ensurePreview }))

  assert.deepEqual(r, { reaped: 1, bytesFreed: olderSize })
  assert.equal(getKeptPreview(db, older.id), undefined)
  assert.ok(!fs.existsSync(previewPath(mediaDir, older.id)))
  assert.equal(entryOf(db, a).preview_kept, undefined, 'the entry stops claiming a preview')
  assert.equal(entryOf(db, a).expired, true)
  assert.ok(getKeptPreview(db, newer.id))
  assert.equal(entryOf(db, b).preview_kept, true)
})

test('GET /media/:id/preview serves a kept preview under the read rule; the original is gone', async (t) => {
  const dir = tmpDir()
  const s = await startTestServer({ dbPath: path.join(dir, 'test.db') })
  t.after(async () => {
    await s.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const mediaDir = path.join(dir, 'media')
  const alice = await createUser(s.db, 'alice', 'pw')
  await createUser(s.db, 'bob', 'pw')
  const login = async (name) => (await s.http('/login', { method: 'POST', body: { username: name, password: 'pw', device_name: 'x' } })).json.token
  const aliceToken = await login('alice')
  const bobToken = await login('bob')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const blob = seedPicture(s.db, mediaDir, alice.id, await noisePng(1100, 900))
  attachToItem(s.db, alice.id, blob)
  await drainAsync(reapMediaPass(s.db, { quotaBytes: quotaFor(blob), mediaDir, ensurePreview: (b) => s.mediaPreviews.ensure(b) }))
  assert.ok(getKeptPreview(s.db, blob.id))

  const get = async (token, p) => {
    const r = await fetch(s.base + p, { headers: { authorization: `Bearer ${token}` } })
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) }
  }
  const preview = await get(aliceToken, `/media/${blob.id}/preview`)
  assert.equal(preview.status, 200)
  assert.equal(preview.headers.get('content-type'), 'image/webp')
  assert.equal(preview.headers.get('x-matron-preview'), 'downscaled')
  assert.equal(preview.headers.get('content-security-policy'), 'sandbox')
  assert.equal(Number(preview.headers.get('content-length')), preview.body.length)
  assert.equal((await sharp(preview.body).metadata()).format, 'webp')

  assert.equal((await get(aliceToken, `/media/${blob.id}`)).status, 404, 'the original is gone')
  assert.equal((await get(bobToken, `/media/${blob.id}/preview`)).status, 404, 'not bob\'s')
  assert.equal(canReadBlob(s.db, alice.id, blob.id), false, 'the owner reads by ownership, not the shared rule')
})
