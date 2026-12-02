import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// Downscaled previews of image attachments (GET /media/:id/preview).
//
// A thread or a chat shows a picture in a box at most 280 points on a side,
// but a phone screenshot is several megabytes: every client downloaded the
// whole file just to draw a thumbnail of it, which is slow on a phone
// network and costs the app tens of megabytes of memory per picture. The
// journal makes one small WebP per large image instead, at most
// PREVIEW_MAX_SIDE pixels on its longer side, and the apps draw that inline
// and fetch the original only when the user opens the picture.
//
// A preview is a cache, not a blob: it has no row, counts against no quota
// and can be made again from the original at any time. It lives at
// <mediaDir>/previews/<id[0:2]>/<id>.webp, beside the blobs but outside
// their two-hex shard directories, so nothing that walks the blob store
// mistakes one for a blob. sweepPreviewsPass deletes the previews whose blob
// is gone (reaped, expired, deleted with its account), except those the
// media reaper kept for an item thread (kept_previews, src/retention.js):
// a kept preview is the only copy left of its picture, so it has a row and
// counts in the quota like a blob.
//
// It is made in the background after an image upload (schedule), so it is
// usually ready before anyone asks, and on demand when it is asked for and
// missing (ensure): images uploaded before previews existed get one the first
// time they are shown. An image that needs no preview (already small, or
// animated, whose frames a still would lose) or that cannot be decoded has
// none, and the route serves the original in its place.
//
// `sharp` is loaded on first use. Where it is missing or will not load (a
// platform without its prebuilt binary), nothing is made and the route
// always serves the original, which is what every client got before.

// The longer side of a preview, in pixels: a 280-point box on a 3x screen
// is 840, with some room for a wider box on a large screen.
export const PREVIEW_MAX_SIDE = 1024
// An image at or under PREVIEW_MAX_SIDE on both sides and this many bytes is
// served as it is: a preview would save little.
export const PREVIEW_MIN_BYTES = 256 * 1024
// WebP quality. Text in a screenshot stays readable at this size and
// quality; a preview is typically 50 to 200 KB.
const PREVIEW_QUALITY = 80
// Previews made at once. Each decodes a full-size image (a 12-megapixel
// photo is ~50 MB of pixels), so this bounds the memory as well as the CPU.
const MAX_CONCURRENT = 2
// Larger than this many pixels is not decoded at all (a decompression bomb
// declares a huge canvas in a small file): 100 megapixels.
const MAX_INPUT_PIXELS = 100_000_000
// Ids the journal tried and could not make a preview for, remembered so a
// thread that shows the same broken image is not decoded again on every
// open. Bounded; a restart forgets them, which is harmless. An image with
// no use for a preview (animated, or no smaller as a preview) is remembered
// for good. A failure is remembered only for RETRY_AFTER_MS: sharp reports
// a full or unwritable disk the same way as a file it cannot decode, as an
// Error with no errno code, so the two cannot be told apart, and previews
// must come back once the disk does. Retrying a broken image every few
// minutes costs one failed decode.
const MAX_REMEMBERED_FAILURES = 2000
const RETRY_AFTER_MS = 10 * 60 * 1000

// Formats the journal makes previews of. Others (SVG, PDF, TIFF, HEIC, which
// the stock sharp build cannot decode) are served as they are.
const PREVIEWABLE = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/avif'])

export const PREVIEW_CONTENT_TYPE = 'image/webp'

export function previewPath(mediaDir, id) {
  return path.join(mediaDir, 'previews', id.slice(0, 2), `${id}.webp`)
}

function mediaType(contentType) {
  return String(contentType || '').split(';')[0].trim().toLowerCase()
}

// Whether a blob is worth a preview at all, from its row alone (no I/O):
// an image in a format sharp reads, larger than a preview on either side or
// heavier than PREVIEW_MIN_BYTES. width/height are 0 when the journal could
// not size the image at upload; such an image is tried by its byte size.
export function wantsPreview(blob) {
  if (!blob || !PREVIEWABLE.has(mediaType(blob.content_type))) return false
  const w = Number(blob.width) || 0
  const h = Number(blob.height) || 0
  if (w > PREVIEW_MAX_SIDE || h > PREVIEW_MAX_SIDE) return true
  return Number(blob.size) > PREVIEW_MIN_BYTES
}

async function defaultLoadSharp() {
  try {
    const mod = await import('sharp')
    return mod.default ?? mod
  } catch {
    return null
  }
}

export function makeMediaPreviews({ mediaDir, loadSharp = defaultLoadSharp, maxConcurrent = MAX_CONCURRENT, log = console, now = Date.now } = {}) {
  let sharpPromise = null
  const sharp = () => (sharpPromise ??= loadSharp().then((s) => {
    if (!s) log.log?.('media previews off: sharp is not installed — images are served at full size')
    return s
  }))
  // id -> when it may be tried again (Infinity: never).
  const failed = new Map()
  const remember = (id, until = Infinity) => {
    failed.delete(id)
    failed.set(id, until)
    if (failed.size > MAX_REMEMBERED_FAILURES) failed.delete(failed.keys().next().value)
  }
  const gaveUp = (id) => {
    const until = failed.get(id)
    if (until === undefined) return false
    if (now() < until) return true
    failed.delete(id)
    return false
  }
  const inFlight = new Map()
  let running = 0
  const waiting = []
  const slot = () => new Promise((resolve) => {
    if (running < maxConcurrent) { running += 1; resolve() } else waiting.push(resolve)
  })
  const release = () => {
    const next = waiting.shift()
    if (next) next()
    else running -= 1
  }

  async function make(blob) {
    const s = await sharp()
    if (!s) return null
    const out = previewPath(mediaDir, blob.id)
    await slot()
    try {
      // Another request made it while this one waited for a slot.
      if (fs.existsSync(out)) return out
      const input = s(blob.disk_path, { limitInputPixels: MAX_INPUT_PIXELS, animated: false, failOn: 'error' })
      const meta = await input.metadata()
      // An animated GIF or WebP keeps its frames: the original is the preview.
      if ((meta.pages ?? 1) > 1) { remember(blob.id); return null }
      const tmp = `${out}.${crypto.randomBytes(4).toString('hex')}.tmp`
      await fs.promises.mkdir(path.dirname(out), { recursive: true })
      try {
        const info = await input
          .rotate() // upright by its EXIF orientation, as the apps draw it
          .resize({ width: PREVIEW_MAX_SIDE, height: PREVIEW_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: PREVIEW_QUALITY })
          .toFile(tmp)
        // A preview no smaller than its original saves nothing.
        if (info.size >= Number(blob.size)) {
          await fs.promises.unlink(tmp).catch(() => {})
          remember(blob.id)
          return null
        }
        await fs.promises.rename(tmp, out)
        return out
      } catch (e) {
        await fs.promises.unlink(tmp).catch(() => {})
        throw e
      }
    } catch (e) {
      remember(blob.id, now() + RETRY_AFTER_MS)
      log.warn?.(`media: no preview for blob ${blob.id} (${mediaType(blob.content_type)}): ${e?.message ?? e}`)
      return null
    } finally {
      release()
    }
  }

  // The preview's path, made now if it is missing, or null when the blob
  // has none (the caller serves the original). Never throws.
  async function ensure(blob) {
    if (!wantsPreview(blob) || gaveUp(blob.id)) return null
    const out = previewPath(mediaDir, blob.id)
    if (fs.existsSync(out)) return out
    let pending = inFlight.get(blob.id)
    if (!pending) {
      pending = make(blob).finally(() => inFlight.delete(blob.id))
      inFlight.set(blob.id, pending)
    }
    return pending
  }

  // Makes the preview in the background (after an upload). Fire and forget.
  function schedule(blob) {
    if (!wantsPreview(blob)) return
    ensure(blob).catch(() => {})
  }

  // Resolves once every preview being made has settled (tests, shutdown).
  async function idle() {
    while (inFlight.size) await Promise.allSettled([...inFlight.values()])
  }

  return { ensure, schedule, idle, path: (id) => previewPath(mediaDir, id) }
}

// Deletes the previews whose blob no longer exists, and temp files left by a
// crash mid-write. A retention pass: it yields after every shard directory
// (at most 256), so the journal answers while it runs.
export function* sweepPreviewsPass(db, { mediaDir, now = Date.now(), tmpGraceMs = 3600000 } = {}) {
  let removed = 0
  const root = path.join(mediaDir, 'previews')
  let shards
  try { shards = fs.readdirSync(root, { withFileTypes: true }) } catch (err) {
    if (err.code !== 'ENOENT') console.error(`retention: cannot list previews dir ${root}`, err)
    return { removed }
  }
  const exists = db.prepare('SELECT 1 FROM blobs WHERE id=?')
  // The preview of a picture the reaper deleted, kept for its item thread.
  const kept = db.prepare('SELECT 1 FROM kept_previews WHERE id=?')
  for (const shard of shards) {
    if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue
    const dir = path.join(root, shard.name)
    let names
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const name of names) {
      const file = path.join(dir, name)
      let gone = false
      if (name.endsWith('.tmp')) {
        try { gone = now - fs.statSync(file).mtimeMs > tmpGraceMs } catch { continue }
      } else if (name.endsWith('.webp')) {
        const id = name.slice(0, -'.webp'.length)
        gone = !exists.get(id) && !kept.get(id)
      }
      if (!gone) continue
      try {
        fs.unlinkSync(file)
        removed += 1
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`retention: could not delete preview ${file}`, err)
      }
    }
    yield
  }
  return { removed }
}
