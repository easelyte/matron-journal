import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import sharp from 'sharp'
import { startTestServer } from './helpers.js'
import { createUser } from '../src/auth.js'
import { makeMediaPreviews, previewPath, sweepPreviewsPass, wantsPreview, PREVIEW_MAX_SIDE } from '../src/media-preview.js'
import { drainSync } from '../src/retention.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'matron-preview-'))
}

async function loginToken(s, name, pw) {
  await createUser(s.db, name, pw)
  const r = await s.http('/login', { method: 'POST', body: { username: name, password: pw, device_name: 'x' } })
  return r.json.token
}

// A screenshot-sized PNG that does not compress away: random pixels.
async function noisePng(width, height) {
  const raw = crypto.randomBytes(width * height * 3)
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer()
}

async function upload(s, token, body, contentType) {
  const r = await fetch(s.base + '/media', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': contentType }, body,
  })
  assert.equal(r.status, 200)
  return r.json()
}

async function get(s, token, p) {
  const r = await fetch(s.base + p, { headers: { authorization: `Bearer ${token}` } })
  return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) }
}

async function server(t) {
  const dir = tmpDir()
  const s = await startTestServer({ dbPath: path.join(dir, 'test.db') })
  t.after(async () => {
    await s.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { s, mediaDir: path.join(dir, 'media') }
}

test('a large image has a downscaled WebP preview; the original is unchanged', async (t) => {
  const { s, mediaDir } = await server(t)
  const token = await loginToken(s, 'alice', 'pw')
  const png = await noisePng(1200, 1600)
  const up = await upload(s, token, png, 'image/png')
  assert.equal(up.width, 1200)
  assert.equal(up.height, 1600)

  // Made in the background after the upload.
  await s.mediaPreviews.idle()
  assert.ok(fs.existsSync(previewPath(mediaDir, up.media_id)))

  const preview = await get(s, token, `/media/${up.media_id}/preview`)
  assert.equal(preview.status, 200)
  assert.equal(preview.headers.get('content-type'), 'image/webp')
  assert.equal(preview.headers.get('x-matron-preview'), 'downscaled')
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(preview.headers.get('content-security-policy'), 'sandbox')
  assert.equal(Number(preview.headers.get('content-length')), preview.body.length)
  assert.ok(preview.body.length < png.length / 4, `preview ${preview.body.length} bytes vs original ${png.length}`)
  const meta = await sharp(preview.body).metadata()
  assert.equal(meta.format, 'webp')
  assert.equal(meta.height, PREVIEW_MAX_SIDE)
  assert.equal(meta.width, Math.round(1200 * PREVIEW_MAX_SIDE / 1600))

  const original = await get(s, token, `/media/${up.media_id}`)
  assert.equal(original.status, 200)
  assert.equal(original.headers.get('content-type'), 'image/png')
  assert.equal(original.headers.get('x-matron-preview'), null)
  assert.ok(original.body.equals(png))
})

test('a preview missing on disk is made when it is asked for (images uploaded before previews existed)', async (t) => {
  const { s, mediaDir } = await server(t)
  const token = await loginToken(s, 'alice', 'pw')
  const up = await upload(s, token, await noisePng(1100, 700), 'image/png')
  await s.mediaPreviews.idle()
  fs.rmSync(previewPath(mediaDir, up.media_id))

  const preview = await get(s, token, `/media/${up.media_id}/preview`)
  assert.equal(preview.status, 200)
  assert.equal(preview.headers.get('x-matron-preview'), 'downscaled')
  assert.equal((await sharp(preview.body).metadata()).width, PREVIEW_MAX_SIDE)
  assert.ok(fs.existsSync(previewPath(mediaDir, up.media_id)))
})

test('a small image, a non-image and an undecodable image are served as they are from the preview route', async (t) => {
  const { s, mediaDir } = await server(t)
  const token = await loginToken(s, 'alice', 'pw')
  const small = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#336699' } }).png().toBuffer()
  const text = Buffer.from('hello')
  // Labelled a PNG, heavy enough to want a preview, but not an image.
  const junk = crypto.randomBytes(400 * 1024)
  for (const [body, type] of [[small, 'image/png'], [text, 'text/plain'], [junk, 'image/png']]) {
    const up = await upload(s, token, body, type)
    await s.mediaPreviews.idle()
    const r = await get(s, token, `/media/${up.media_id}/preview`)
    assert.equal(r.status, 200, type)
    assert.equal(r.headers.get('content-type'), type)
    assert.equal(r.headers.get('x-matron-preview'), 'original')
    assert.ok(r.body.equals(body))
    assert.equal(fs.existsSync(previewPath(mediaDir, up.media_id)), false)
  }
})

test('the preview route keeps the original\'s read rule: unknown and other users\' blobs are 404', async (t) => {
  const { s } = await server(t)
  const alice = await loginToken(s, 'alice', 'pw')
  const bob = await loginToken(s, 'bob', 'pw')
  const up = await upload(s, alice, await noisePng(1200, 900), 'image/png')
  assert.equal((await get(s, bob, `/media/${up.media_id}/preview`)).status, 404)
  assert.equal((await get(s, alice, `/media/${'0'.repeat(32)}/preview`)).status, 404)
  const anon = await fetch(s.base + `/media/${up.media_id}/preview`)
  assert.equal(anon.status, 401)
})

test('an animated GIF keeps its frames: no preview is made', async (t) => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const frames = 3
  const raw = crypto.randomBytes(1200 * 1200 * frames * 4)
  const gif = await sharp(raw, { raw: { width: 1200, height: 1200 * frames, channels: 4, pageHeight: 1200 } }).gif().toBuffer()
  const diskPath = path.join(dir, 'anim')
  fs.writeFileSync(diskPath, gif)
  const previews = makeMediaPreviews({ mediaDir: dir, log: { warn() {}, log() {} } })
  const blob = { id: 'ab' + '0'.repeat(30), content_type: 'image/gif', size: gif.length, width: 1200, height: 1200, disk_path: diskPath }
  assert.equal(await previews.ensure(blob), null)
  assert.equal(fs.existsSync(previewPath(dir, blob.id)), false)
})

test('without sharp nothing is made and the caller serves the original', async (t) => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const diskPath = path.join(dir, 'big')
  fs.writeFileSync(diskPath, await noisePng(1200, 900))
  const lines = []
  const previews = makeMediaPreviews({ mediaDir: dir, loadSharp: async () => null, log: { warn() {}, log: (l) => lines.push(l) } })
  const blob = { id: 'cd' + '0'.repeat(30), content_type: 'image/png', size: fs.statSync(diskPath).size, width: 1200, height: 900, disk_path: diskPath }
  assert.equal(await previews.ensure(blob), null)
  assert.equal(await previews.ensure(blob), null)
  assert.equal(lines.length, 1)
})

test('a failed preview is tried again after a while, not straight away', async (t) => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const diskPath = path.join(dir, 'big')
  fs.writeFileSync(diskPath, await noisePng(1200, 900))
  // The previews dir is a file: mkdir fails with ENOTDIR, as on a full or
  // broken disk.
  const mediaDir = path.join(dir, 'media')
  fs.mkdirSync(mediaDir)
  fs.writeFileSync(path.join(mediaDir, 'previews'), '')
  let clock = 1_000_000
  const quiet = { warn() {}, log() {} }
  const previews = makeMediaPreviews({ mediaDir, log: quiet, now: () => clock })
  const blob = { id: 'aa' + '1'.repeat(30), content_type: 'image/png', size: fs.statSync(diskPath).size, width: 1200, height: 900, disk_path: diskPath }
  assert.equal(await previews.ensure(blob), null)
  fs.rmSync(path.join(mediaDir, 'previews'))
  assert.equal(await previews.ensure(blob), null, 'not straight away')
  clock += 11 * 60 * 1000
  assert.equal(await previews.ensure(blob), previewPath(mediaDir, blob.id), 'once the wait is over')

  // sharp reports a failed write as an Error with no errno code, like a
  // decode error: it is tried again too.
  const other = { ...blob, id: 'cc' + '1'.repeat(30) }
  let writes = 0
  const failingWrite = async () => (file, opts) => {
    const real = sharp(file, opts)
    const toFile = real.toFile.bind(real)
    real.toFile = async (out) => {
      writes += 1
      if (writes === 1) throw new Error('vips: write failed')
      return toFile(out)
    }
    return real
  }
  const flaky = makeMediaPreviews({ mediaDir, log: quiet, now: () => clock, loadSharp: failingWrite })
  assert.equal(await flaky.ensure(other), null)
  assert.equal(await flaky.ensure(other), null, 'not straight away')
  clock += 11 * 60 * 1000
  assert.equal(await flaky.ensure(other), previewPath(mediaDir, other.id))
  assert.equal(writes, 2)

  // An undecodable file is tried again only after the wait.
  const junkPath = path.join(dir, 'junk')
  fs.writeFileSync(junkPath, crypto.randomBytes(400 * 1024))
  const junk = { id: 'bb' + '1'.repeat(30), content_type: 'image/png', size: 400 * 1024, width: 0, height: 0, disk_path: junkPath }
  let decodes = 0
  const counting = makeMediaPreviews({ mediaDir, log: quiet, now: () => clock, loadSharp: async () => (...a) => { decodes += 1; return sharp(...a) } })
  assert.equal(await counting.ensure(junk), null)
  assert.equal(await counting.ensure(junk), null)
  assert.equal(decodes, 1)
  clock += 11 * 60 * 1000
  assert.equal(await counting.ensure(junk), null)
  assert.equal(decodes, 2)
})

test('concurrent asks for one preview make it once', async (t) => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const diskPath = path.join(dir, 'big')
  fs.writeFileSync(diskPath, await noisePng(1500, 1000))
  let loads = 0
  let made = 0
  const previews = makeMediaPreviews({
    mediaDir: dir,
    loadSharp: async () => { loads += 1; return (...args) => { made += 1; return sharp(...args) } },
  })
  const blob = { id: 'ef' + '0'.repeat(30), content_type: 'image/png', size: fs.statSync(diskPath).size, width: 1500, height: 1000, disk_path: diskPath }
  const outs = await Promise.all([previews.ensure(blob), previews.ensure(blob), previews.ensure(blob)])
  assert.deepEqual(outs, [previewPath(dir, blob.id), previewPath(dir, blob.id), previewPath(dir, blob.id)])
  assert.equal(loads, 1)
  assert.equal(made, 1)
})

test('wantsPreview: formats sharp reads, larger than a preview or heavier than the floor', () => {
  const b = (o) => ({ content_type: 'image/png', size: 1000, width: 100, height: 100, ...o })
  assert.equal(wantsPreview(b({})), false)
  assert.equal(wantsPreview(b({ width: PREVIEW_MAX_SIDE + 1 })), true)
  assert.equal(wantsPreview(b({ height: PREVIEW_MAX_SIDE + 1 })), true)
  assert.equal(wantsPreview(b({ size: 300 * 1024 })), true)
  assert.equal(wantsPreview(b({ width: 0, height: 0, size: 300 * 1024 })), true)
  assert.equal(wantsPreview(b({ content_type: 'image/jpeg; charset=binary', width: 4000 })), true)
  assert.equal(wantsPreview(b({ content_type: 'image/svg+xml', width: 4000 })), false)
  assert.equal(wantsPreview(b({ content_type: 'image/heic', width: 4000 })), false)
  assert.equal(wantsPreview(b({ content_type: 'application/pdf', width: 4000 })), false)
  assert.equal(wantsPreview(null), false)
})

test('the retention sweep deletes previews whose blob is gone and stale temp files, and keeps the rest', async (t) => {
  const { s, mediaDir } = await server(t)
  const token = await loginToken(s, 'alice', 'pw')
  const kept = await upload(s, token, await noisePng(1200, 900), 'image/png')
  const gone = await upload(s, token, await noisePng(1200, 900), 'image/png')
  await s.mediaPreviews.idle()
  s.db.prepare('DELETE FROM blobs WHERE id=?').run(gone.media_id)
  const shard = path.dirname(previewPath(mediaDir, kept.media_id))
  const staleTmp = path.join(shard, 'x.tmp')
  const freshTmp = path.join(shard, 'y.tmp')
  fs.writeFileSync(staleTmp, '')
  fs.writeFileSync(freshTmp, '')
  const old = new Date(Date.now() - 2 * 3600000)
  fs.utimesSync(staleTmp, old, old)

  const r = drainSync(sweepPreviewsPass(s.db, { mediaDir }))
  assert.equal(r.removed, 2)
  assert.ok(fs.existsSync(previewPath(mediaDir, kept.media_id)))
  assert.equal(fs.existsSync(previewPath(mediaDir, gone.media_id)), false)
  assert.equal(fs.existsSync(staleTmp), false)
  assert.ok(fs.existsSync(freshTmp))
  // No previews dir at all is fine.
  assert.deepEqual(drainSync(sweepPreviewsPass(s.db, { mediaDir: path.join(mediaDir, 'nowhere') })), { removed: 0 })
})
