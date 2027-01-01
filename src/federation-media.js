// Attachments of a read share across journals (docs/protocol.md "Shares
// across journals": attachments). An attachment never rides in an envelope:
// the snapshot and events name it, and the grantee's journal pulls its bytes
// with a signed `media.fetch` the first time someone opens it.
//
//   GET /federation/v1/media   header Matron-Federation: base64url(envelope)
//     envelope {v, from: grantee, to: owner, op: 'media.fetch', id, ts,
//               body: {grant: gr_…, media: <owner's blob id>}, sig}
//
// The owner's journal checks the envelope as for an op (pinned key, fresh,
// to a user here), then that the grant is live and given to that address
// under that key, and that the blob is attached to a comment its grantee
// view shows (the same sieve as a grantee on one journal: never a consent
// mirror, an owner-only item, an item from a private box, or a withdrawn
// reply). Read-only, so there is no receipt: a replay inside the freshness
// window reads the same bytes again.
//
// The grantee's journal keeps one fed_media row per attachment of its copy,
// with an id of its own (the shape of a blob id), so the apps read it from
// GET /media/:id like any attachment. The bytes are fetched on first read,
// checked against the sha256 the record carried, counted in the grantee's
// media quota (db.js userBlobBytes), and kept until the share ends there.
//
// The files of a people chat come the same way, with {chat, media} in the
// body (src/people-chat-files.js says who may have which). Two things differ:
// only the person's own app gets one, and only an app that says `?fetch=1`
// makes this journal fetch it, so that nothing is pulled because something
// was drawn.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseEnvelope, signEnvelope, verifyEnvelope, importPublicKey, newOpId } from './federation-envelope.js'
import { makeFederationLimiter } from './federation-inbound.js'
import { journalAllowed } from './federation-identity.js'
import { getGrantRaw } from './grants.js'
import { ORIGIN_SIEVE } from './missions.js'
import { SHARED_COMMENT_SIEVE } from './visibility.js'
import { userBlobBytes } from './db.js'
import { FILE_TIMEOUT_MS } from './federation-client.js'
import { pictureFromFile } from './image-size.js'
import { receiveToPath } from './media.js'
import { countBytes, fileForPeer, fileFromPeer, isMediaRef, uncountBytes, untilTomorrow } from './people-chat-files.js'

export const MEDIA_OP = 'media.fetch'
export const MEDIA_PATH = '/federation/v1/media'
export const MEDIA_HEADER = 'matron-federation'
export const SHA_HEADER = 'matron-media-sha256'
const HEADER_MAX = 8192
const fail = (code, more) => { throw Object.assign(new Error(code), more) }
const hostOf = (address) => address.slice(address.indexOf('@') + 1)
const nameOf = (address) => address.slice(0, address.indexOf('@'))
export { isMediaRef }

// What a journal that is sent a file may take of this one. `check`: how often
// it is looked at whether the file may still go. `idle`: without any progress.
// `total`: 50 MB at some 450 kbit/s, and about as slow as `idle` allows, since
// the system's own buffers take megabytes at a time. `streams`: files of
// people chats on their way to one journal at once. This journal asks for
// fewer than that, so two that are honest never meet the limit.
const LIMITS = { checkMs: 1000, idleMs: 30_000, totalMs: FILE_TIMEOUT_MS, streams: 6 }
const PULLS = 4

// The headers a blob is served with, on either journal (as http.js GET
// /media/:id): the type is the uploader's, so it is never sniffed or shown
// inline on this origin.
const blobHeaders = (contentType, size) => ({
  'content-type': contentType,
  'content-length': String(size),
  'cache-control': 'private, max-age=31536000, immutable',
  'x-content-type-options': 'nosniff',
  'content-disposition': 'attachment',
  // Should anything render it anyway, it runs with an opaque origin.
  'content-security-policy': 'sandbox',
})

// For a file of a people chat, which another journal described: a picture is
// one by its bytes, with its size beside it, and anything else has no type.
function peerFileHeaders(file, size) {
  const picture = pictureFromFile(file)
  return { ...blobHeaders(picture?.mime ?? 'application/octet-stream', size),
    ...(picture ? { 'matron-media-width': String(picture.width), 'matron-media-height': String(picture.height) } : {}) }
}

// --- The owner's journal ----------------------------------------------------

// The blob `blobId`, if grant `g`'s grantee view shows a comment it is
// attached to: the same sieve as the snapshot (a mission whose origin box is
// private is withheld whole; comments by agents on private boxes and
// withdrawn replies never cross). null otherwise.
export function grantedBlob(db, g, blobId) {
  return db.prepare(`SELECT b.* FROM blobs b WHERE b.id = @id AND EXISTS (
      SELECT 1 FROM item_comments ic JOIN items i ON i.id = ic.item_id JOIN missions m ON m.id = i.mission_id
      WHERE i.mission_id = @m AND m.user_id = i.user_id AND i.user_id = b.owner_user_id AND i.consent IS NULL AND i.private = 0
        AND ic.withdrawn_at IS NULL AND ic.attachments LIKE '%"blob_ref":"' || @id || '"%'
        AND ${SHARED_COMMENT_SIEVE}
        AND ${ORIGIN_SIEVE}
        AND NOT EXISTS (SELECT 1 FROM conversations pc JOIN private_devices pd ON pd.id = pc.agent_device_id WHERE pc.id = i.origin_convo_id))`)
    .get({ id: blobId, m: g.subject_id }) ?? null
}

// The blob a grant's own journal may have, or {status, error}: the grant is
// live, theirs, and under the key that signed.
function blobOfGrant(db, { grant, media, from, to, key }) {
  const g = getGrantRaw(db, grant)
  const contact = g ? db.prepare('SELECT state, peer_journal_key FROM contacts WHERE id=?').get(g.contact_id) : null
  if (!g || g.state !== 'active' || g.subject_kind !== 'mission' || g.level === 'owner' || g.owner_name !== nameOf(to)
    || `${g.grantee_name}@${g.grantee_journal}` !== from || contact?.state !== 'active' || contact.peer_journal_key !== key) return { status: 403, error: 'not_shared' }
  const blob = grantedBlob(db, g, media)
  return blob ? { blob } : { status: 404, error: 'not_found' }
}

// GET /federation/v1/media. → true when the path was ours.
export function makeMediaHandler({ db, federation, limiter = makeFederationLimiter(), now = Date.now, log = console, limits = {} }) {
  const { checkMs, idleMs, totalMs, streams } = { ...LIMITS, ...limits }
  const going = new Map()
  // Sends the blob for as long as `allowed()`. → the bytes that were read for
  // it, which is all of them when it arrived.
  async function sendBlob(res, blob, allowed) {
    const file = fs.createReadStream(blob.disk_path)
    const began = Date.now()
    let [seen, moved] = [0, began]
    const timer = setInterval(() => {
      const at = Date.now()
      if (file.bytesRead !== seen) [seen, moved] = [file.bytesRead, at]
      let on = false
      try { on = at - moved < idleMs && at - began < totalMs && allowed() } catch { /* the database is closed */ }
      if (on) return
      file.destroy()
      // What the system still holds for the reader goes too.
      res.socket?.resetAndDestroy()
    }, checkMs)
    try { await pipeline(file, res) } catch { /* cut off, or they left */ } finally { clearInterval(timer) }
    return res.writableFinished ? blob.size : Math.min(file.bytesRead, blob.size)
  }
  const findPeer = db.prepare('SELECT host, key_pub, state FROM fed_peers WHERE host=?')
  const send = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'cache-control': 'no-store' })
    res.end(text)
  }
  return async function handleMedia(req, res, url) {
    if (url.pathname !== MEDIA_PATH) return false
    if (!federation?.enabled) { send(res, 404, { error: 'not_found' }); return true }
    if (req.method !== 'GET') { res.setHeader('allow', 'GET'); send(res, 405, { error: 'method_not_allowed' }); return true }
    let envelope
    try {
      const raw = req.headers[MEDIA_HEADER]
      if (typeof raw !== 'string' || raw.length > HEADER_MAX) fail('malformed')
      envelope = parseEnvelope(Buffer.from(raw, 'base64url'))
    } catch { send(res, 400, { error: 'malformed' }); return true }
    if (envelope.op !== MEDIA_OP) { send(res, 400, { error: 'unknown_op' }); return true }
    const { grant, chat, media } = envelope.body ?? {}
    if (typeof (grant ?? chat) !== 'string' || (grant !== undefined && chat !== undefined) || !isMediaRef(media)) { send(res, 400, { error: 'malformed' }); return true }
    if (hostOf(envelope.to) !== federation.host) { send(res, 403, { error: 'not_here' }); return true }
    const host = hostOf(envelope.from)
    const peer = journalAllowed(federation, host) ? findPeer.get(host) : null
    let error = null
    if (!peer || peer.state !== 'active') error = peer ? 'peer_refused' : 'unknown_journal'
    else {
      try { verifyEnvelope(envelope, importPublicKey(peer.key_pub), { now: now() }) } catch (err) { error = err }
    }
    // The limits of POST /federation/v1: a journal that proved its key from
    // its own bucket, anyone else from the strangers' one.
    // Attachments have a bucket of their own per peer, so opening a thread
    // full of pictures does not hold up that journal's ops, or the reverse.
    if (!(!error ? limiter.take(`media:${host}`) : limiter.takeStranger())) { res.setHeader('retry-after', '1'); send(res, 429, { error: 'rate_limited' }); return true }
    if (typeof error === 'string') { send(res, 403, { error }); return true }
    if (error) {
      if (error.message === 'stale') send(res, 401, { error: 'stale', clock: error.clock })
      else send(res, 403, { error: 'bad_signature' })
      return true
    }
    const asked = { grant, chat, media, from: envelope.from, to: envelope.to, key: peer.key_pub }
    const find = () => chat === undefined ? blobOfGrant(db, asked) : fileForPeer(db, asked)
    const { blob, userId, status, error: refused } = find()
    if (!blob) { send(res, status, { error: refused }); return true }
    let stat
    try { stat = await fs.promises.stat(blob.disk_path) } catch { stat = null }
    if (!stat || stat.size !== blob.size) {
      log.error?.(`federation: media ${blob.id} is unreadable or the wrong size on disk`)
      send(res, 500, { error: 'internal' })
      return true
    }
    const headers = { ...blobHeaders(blob.content_type, blob.size), [SHA_HEADER]: blob.sha256 }
    const allowed = () => !!find().blob
    if (chat === undefined) {
      res.writeHead(200, headers)
      await sendBlob(res, blob, allowed)
      return true
    }
    const open = going.get(host) ?? 0
    if (open >= streams) { res.setHeader('retry-after', '1'); send(res, 429, { error: 'rate_limited' }); return true }
    // All of it is set aside while it goes, so that many at once can't pass
    // the day's limit, and what didn't go is given back.
    const at = Date.now()
    const day = { userId, peer: envelope.from, way: 'out' }
    if (!countBytes(db, { ...day, bytes: blob.size }, at)) {
      res.setHeader('retry-after', String(untilTomorrow(at)))
      send(res, 429, { error: 'daily_limit' })
      return true
    }
    going.set(host, open + 1)
    let sent = 0
    try {
      res.writeHead(200, headers)
      sent = await sendBlob(res, blob, allowed)
    } finally {
      const left = going.get(host) - 1
      if (left) going.set(host, left); else going.delete(host)
      if (sent < blob.size && db.open) uncountBytes(db, { ...day, bytes: blob.size - sent }, at)
    }
    return true
  }
}

// --- The grantee's journal --------------------------------------------------

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i

// One attachment as it crossed (federation-replica.js readComment checks
// the rest): the local row for it, created on first sight. → the local id.
export function localMedia(d, incoming, a) {
  const mime = MIME.test(a.mime) ? a.mime.toLowerCase() : 'application/octet-stream'
  // Kept bytes stay bound to the hash they were checked against: a record
  // naming other bytes for the same media drops the copy, and the next read
  // pulls the new ones.
  const was = d.prepare('SELECT disk_path, sha256, size FROM fed_media WHERE fg_id=? AND ref=?').get(incoming.id, a.media)
  if (was?.disk_path && (was.sha256 !== a.sha256 || was.size !== a.size)) fs.rmSync(was.disk_path, { force: true })
  d.prepare(`INSERT INTO fed_media(id, fg_id, user_id, ref, mime, size, sha256, created_at) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(fg_id, ref) DO UPDATE SET mime=excluded.mime, size=excluded.size, sha256=excluded.sha256,
      disk_path = CASE WHEN fed_media.sha256 = excluded.sha256 AND fed_media.size = excluded.size THEN fed_media.disk_path END,
      fetched_at = CASE WHEN fed_media.sha256 = excluded.sha256 AND fed_media.size = excluded.size THEN fed_media.fetched_at END`)
    .run(crypto.randomBytes(16).toString('hex'), incoming.id, incoming.user_id, a.media, mime, a.size, a.sha256, Date.now())
  return d.prepare('SELECT id FROM fed_media WHERE fg_id=? AND ref=?').get(incoming.id, a.media).id
}

// What this person may read of other journals' files: an attachment of a copy
// (`live` by being found at all), or a file of a people chat.
function readable(db, userId, id) {
  const row = readableRow(db, userId, id)
  return row ? { ...row, live: true, ask: { grant: row.peer_grant_ref, media: row.ref } } : fileFromPeer(db, userId, id)
}

// A fed_media row the user may read now: their share is live, its contact
// too, and their copy still shows the attachment.
function readableRow(db, userId, id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return null
  return db.prepare(`SELECT f.*, g.peer_grant_ref, g.owner_name, g.peer_host FROM fed_media f
    JOIN fed_grants_in g ON g.id = f.fg_id AND g.state = 'active'
    JOIN contacts c ON c.id = g.contact_id AND c.state = 'active'
    WHERE f.id = @id AND f.user_id = @user AND g.user_id = @user
      AND EXISTS (SELECT 1 FROM fed_replica_items r WHERE r.fg_id = f.fg_id AND (r.comments LIKE '%"blob_ref":"' || f.id || '"%' OR r.attachments LIKE '%"blob_ref":"' || f.id || '"%'))`)
    .get({ id, user: userId }) ?? null
}

// What a download that was killed with the process left in `root`. Nothing is
// being downloaded yet.
function clearBroken(root) {
  const list = (dir) => { try { return fs.readdirSync(dir) } catch { return [] } }
  for (const dir of list(root)) {
    for (const name of list(path.join(root, dir))) if (name.endsWith('.tmp')) fs.rmSync(path.join(root, dir, name), { force: true })
  }
}

// `federation` the identity, `client` the outbound client. → {serve, purge}
export function makeReplicaMedia({ db, federation, client, mediaDir, mediaMaxBytes, quotaBytes = Infinity, now = Date.now, log = console }) {
  const inFlight = new Map()
  // Bytes being pulled, per user: pulls of different files at once count
  // against the quota together.
  const pending = new Map()
  const root = path.join(mediaDir, 'fed')
  clearBroken(root)

  // The files of people chats come from one journal a few at a time; the
  // rest wait here.
  const pulls = new Map()
  async function inTurn(host, pull) {
    const q = pulls.get(host) ?? { open: 0, waiting: [] }
    pulls.set(host, q)
    if (q.open >= PULLS) await new Promise((go) => q.waiting.push(go))
    else q.open++
    try { return await pull() } finally {
      const next = q.waiting.shift()
      if (next) next()
      else if (!--q.open) pulls.delete(host)
    }
  }

  // Writes the bytes to `finalPath`, at most as many as were announced.
  async function fetchBytes(row, finalPath) {
    const peer = db.prepare("SELECT base_url FROM fed_peers WHERE host=? AND state='active'").get(row.peer_host)
    if (!peer) fail('unreachable')
    const grantee = db.prepare('SELECT name FROM users WHERE id=?').get(row.user_id).name
    const envelope = signEnvelope({
      from: `${grantee}@${federation.host}`, to: `${row.owner_name}@${row.peer_host}`, op: MEDIA_OP, id: newOpId(now()),
      body: row.ask, ts: now(),
    }, federation.key.privateKey)
    const header = Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')
    const into = (stream) => {
      row.got = 0
      return receiveToPath(stream, {
        onBytes: (n) => { row.got += n },
        tmpPath: `${finalPath}.${crypto.randomBytes(4).toString('hex')}.tmp`, finalPath, maxBytes: row.size,
        accept: ({ size, sha256 }) => { if (size !== row.size || sha256 !== row.sha256) fail('mismatch') },
      })
    }
    const pull = async () => {
      try {
        return await client.request(new URL(MEDIA_PATH, peer.base_url).href, { headers: { [MEDIA_HEADER]: header }, into })
      } catch (err) {
        return fail(err.message === 'mismatch' || (row.got != null && err.code === 'too_large') ? 'mismatch' : err.syscall && err.path ? 'disk' : 'unreachable')
      }
    }
    const limited = (r) => {
      let error = null
      try { ({ error } = JSON.parse(r.body)) } catch { /* only busy */ }
      if (error === 'daily_limit') fail('daily_limit', { retryAfter: Math.min(86400, Math.max(1, Number(r.headers?.['retry-after']) || untilTomorrow())) })
    }
    let r = await pull()
    // Their journal's limits: wait as it asks (a second or two at most,
    // someone is waiting on this read) and try once more; still limited is
    // `busy`, which the reader can retry.
    if (r.status === 429) {
      limited(r)
      const wait = Math.min(2, Math.max(0, Number(r.headers?.['retry-after']) || 1))
      await new Promise((resolve) => setTimeout(resolve, wait * 1000))
      r = await pull()
      if (r.status === 429) { limited(r); fail('busy') }
    }
    if (r.status === 423) fail('busy')
    if (r.status === 404 || r.status === 403) fail('gone')
    if (r.status !== 200) fail('unreachable')
  }

  // Fetches and keeps the bytes of `row`, once however many readers ask.
  function cache(row) {
    if (inFlight.has(row.id)) return inFlight.get(row.id)
    const p = (async () => {
      const held = pending.get(row.user_id) ?? 0
      if (userBlobBytes(db, row.user_id) + held + row.size > quotaBytes) fail('quota_exceeded')
      if (row.size > mediaMaxBytes) fail('too_large')
      const day = { userId: row.user_id, peer: `${row.owner_name}@${row.peer_host}`, way: 'in', bytes: row.size }
      const at = now()
      if (row.chat && !countBytes(db, day, at)) fail('daily_limit', { retryAfter: untilTomorrow(at) })
      pending.set(row.user_id, held + row.size)
      try { return await keep(row) } catch (err) {
        if (row.chat && db.open) uncountBytes(db, { ...day, bytes: Math.max(0, row.size - (row.got ?? 0)) }, at)
        throw err
      } finally {
        const left = (pending.get(row.user_id) ?? 0) - row.size
        if (left > 0) pending.set(row.user_id, left); else pending.delete(row.user_id)
      }
    })().finally(() => inFlight.delete(row.id))
    inFlight.set(row.id, p)
    return p
  }

  async function keep(row) {
    const finalPath = path.join(root, row.id.slice(0, 2), row.id)
    await (row.chat ? inTurn(row.peer_host, () => fetchBytes(row, finalPath)) : fetchBytes(row, finalPath))
    // The share may have ended while the bytes were on their way.
    // So may the record, naming other bytes: keep these only if they are
    // still the ones it names.
    if (row.chat) {
      db.prepare(`INSERT INTO fed_media(id, fg_id, user_id, ref, mime, size, sha256, created_at) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO NOTHING`).run(row.id, row.fg_id, row.user_id, row.ref, row.mime, row.size, row.sha256, now())
    }
    const live = readable(db, row.user_id, row.id)?.live
    const kept = live && db.prepare('UPDATE fed_media SET disk_path=?, fetched_at=? WHERE id=? AND disk_path IS NULL AND sha256=? AND size=?')
      .run(finalPath, now(), row.id, row.sha256, row.size).changes
    if (!kept) { await fs.promises.unlink(finalPath).catch(() => {}); fail('gone') }
    return finalPath
  }

  // GET /media/:id for an attachment of a copy. → false when `id` is none
  // the user may read (the caller answers its usual 404). `fetch`: the app
  // asked for the bytes of a people chat's file, wherever they are.
  // `recheck` throws when the caller was signed out meanwhile.
  async function serve(req, res, who, id, { fetch = false, recheck = () => {} } = {}) {
    const row = readable(db, who.userId, id)
    if (!row || (row.chat && who.kind !== 'client')) return false
    let file = row.disk_path
    if (!file) {
      try {
        if (!row.live) fail('gone')
        if (row.chat && !fetch) fail('not_fetched')
        file = await cache(row)
      } catch (err) {
        const [status, error, retryAfter] = {
          quota_exceeded: [413, 'quota_exceeded'], too_large: [413, 'too_large'], gone: row.chat ? [410, 'gone'] : [404, 'not_found'], busy: [503, 'peer_busy', 5],
          not_fetched: [409, 'not_fetched'], daily_limit: [429, 'daily_limit', err.retryAfter], disk: [500, 'internal'], ...(row.chat ? { mismatch: [502, 'mismatch'] } : {}),
        }[err.message] ?? [502, 'peer_unreachable']
        if (status === 502 || status === 500) log.error?.(`federation: media ${row.id} from ${row.peer_host}: ${err.message}`)
        recheck()
        const text = JSON.stringify({ error: error })
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}) })
        res.end(text)
        return true
      }
      recheck()
    }
    let stat
    try { stat = await fs.promises.stat(file) } catch { stat = null }
    if (!stat || stat.size !== row.size) {
      // Gone from disk: forget it, and the next read fetches it again.
      db.prepare('UPDATE fed_media SET disk_path=NULL, fetched_at=NULL WHERE id=?').run(row.id)
      const text = JSON.stringify({ error: 'internal' })
      res.writeHead(500, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })
      res.end(text)
      return true
    }
    res.writeHead(200, row.chat ? peerFileHeaders(file, row.size) : blobHeaders(row.mime, row.size))
    await pipeline(fs.createReadStream(file), res).catch(() => {})
    return true
  }

  return { serve, purge: () => purgeReplicaMedia(db) }
}

// Drops every fed_media row whose share is no longer active here, or whose
// copy no longer shows it, and the bytes kept for it. A file of a people chat
// stays with the chat. → rows dropped.
export function purgeReplicaMedia(db) {
  const rows = db.prepare(`SELECT f.id, f.disk_path FROM fed_media f LEFT JOIN fed_grants_in g ON g.id = f.fg_id
    WHERE NOT EXISTS (SELECT 1 FROM chat_files c WHERE c.blob_id = f.id AND c.user_id = f.user_id)
      AND (g.id IS NULL OR g.state <> 'active' OR NOT EXISTS (SELECT 1 FROM fed_replica_items r WHERE r.fg_id = f.fg_id AND (r.comments LIKE '%"blob_ref":"' || f.id || '"%' OR r.attachments LIKE '%"blob_ref":"' || f.id || '"%')))`).all()
  for (const r of rows) {
    if (r.disk_path) { try { fs.unlinkSync(r.disk_path) } catch { /* already gone */ } }
    db.prepare('DELETE FROM fed_media WHERE id=?').run(r.id)
  }
  return rows.length
}
