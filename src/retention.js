import fs from 'node:fs'
import path from 'node:path'
import { writeBlobSync } from './media.js'
import { insertBlob, getBlob, userBlobBytes } from './db.js'
import { isAudioAttachment } from './items.js'
import { snippetOf, MESSAGE_TYPES, appendAndBroadcast } from './journal.js'
import {
  LIVE_PHASES, getTransfer, setTransferState, deleteTransferFiles, forgetChunks, isTransferId,
  TRANSFER_DELIVERED_GRACE_MS, TRANSFER_EXPIRE_MS,
} from './transfers.js'
import { closeTransferConsentItem } from './transfer-consent.js'
import { codeSpan } from './consent-items.js'
import { previewPath, wantsPreview } from './media-preview.js'

const OFFLOAD_TYPE = 'tool_output'

// The offload and log-expiry passes are generators: each `yield` marks a
// point where the pass may hand the event loop back. The journal is one
// thread with a synchronous SQLite driver, so a pass that runs start to
// finish without yielding blocks every request and websocket for as long
// as it takes. The 6-hourly schedule (server.js) drives them with
// drainAsync; the exported run* functions keep their synchronous contract
// with drainSync, for the admin CLI, tests and the run-at-boot path.
export function drainSync(gen) {
  for (;;) {
    const r = gen.next()
    if (r.done) return r.value
  }
}

const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve))

// The item comments of one user that name each blob in their attachments,
// from one pass over that user's comments. The reaper and the voice-note
// expiry used to find them with a LIKE per blob, which reads every comment
// of the user each time: on 25 Nov 2026 the media reap took about 190 ms a
// blob that way, 3377 blobs in one stretch, and the journal answered
// nothing for 10 minutes. `holders(ref)` returns { id, created_at, atts }
// with `atts` parsed once and shared, so a caller that marks an entry and
// writes JSON.stringify(atts) back keeps the index and the row in step.
// Valid until the next yield (or a write by anyone else); rebuild after.
// `unreadable(ref)`: a comment whose attachments do not parse names the
// blob as text, which the LIKE probe would have caught; callers treat it
// as a holder they cannot rewrite.
export function commentsByBlob(db, userId) {
  const byRef = new Map()
  const bad = []
  const rows = db.prepare("SELECT id, created_at, attachments FROM item_comments WHERE user_id = ? AND attachments <> '[]'")
  for (const row of rows.iterate(userId)) {
    let atts
    try { atts = JSON.parse(row.attachments) } catch { atts = null }
    if (!Array.isArray(atts)) { bad.push(row.attachments); continue }
    const holder = { id: row.id, created_at: row.created_at, atts }
    const refs = new Set()
    for (const a of atts) if (a && typeof a.blob_ref === 'string' && a.blob_ref) refs.add(a.blob_ref)
    for (const ref of refs) {
      const list = byRef.get(ref)
      if (list) list.push(holder)
      else byRef.set(ref, [holder])
    }
  }
  return {
    holders: (ref) => byRef.get(ref) ?? [],
    unreadable: (ref) => bad.some((text) => text.includes(`"blob_ref":"${ref}"`)),
  }
}

// Runs `gen`, giving the event loop a turn (setImmediate: pending I/O and
// timers run first) at every yield. `shouldStop` is checked after each
// turn: when it returns true the generator is closed (its finally blocks
// run) and null is returned, so a server close() never leaves a pass
// writing to a closed DB handle. `onSlice(ms)` sees how long each
// uninterrupted stretch ran.
//
// A pass may yield a promise to wait for work off the loop (the media
// reaper making image previews): the promise is awaited and what it
// resolves to (null if it rejects) is the yield's value. Only a pass driven
// here may do that; drainSync waits for nothing.
export async function drainAsync(gen, { shouldStop = () => false, yieldFn = yieldToLoop, onSlice = () => {}, now = () => performance.now() } = {}) {
  let sent
  for (;;) {
    const start = now()
    const r = gen.next(sent)
    sent = undefined
    onSlice(now() - start)
    if (r.done) return r.value
    if (r.value && typeof r.value.then === 'function') sent = await Promise.resolve(r.value).catch(() => null)
    else await yieldFn()
    if (shouldStop()) {
      gen.return()
      return null
    }
  }
}

// Rows written per uninterrupted stretch by the offload and log-expiry
// passes (each row is a file write or unlink plus a transaction).
export const RETENTION_ROW_BATCH = 50
// Events rows read per stretch by the orphan-blob reference scan.
// 500, not more: on a cold page cache a 2000-row range took ~1 s.
export const ORPHAN_SCAN_BATCH_ROWS = 500
// Orphan blobs deleted per pass. The delete loop cannot yield (see
// reapOrphanBlobsPass), so a large first-run backlog is worked off over
// several passes, oldest first, instead of in one long stretch.
export const ORPHAN_MAX_DELETES_PER_PASS = 500

// Returns true for a payload that already has the offloaded shape
// ({type, snippet, blob_ref}) even though its row's `blob_ref` column is
// somehow still NULL. Rows land in that state only via a hand-edited DB or a
// hypothetical bug elsewhere — the `blob_ref IS NULL` scan predicate alone
// can't tell them apart from a genuinely-inline row, so this is a second,
// cheap, in-process guard against ever offloading an already-offloaded
// payload a second time (which would orphan the first blob and rewrite the
// row's payload to point at a fresh one that duplicates it).
function looksAlreadyOffloaded(payload) {
  return !!(payload && typeof payload === 'object' && typeof payload.blob_ref === 'string')
}

// Offloads `tool_output` event payloads older than `days` (by `ts`) that are
// still stored inline (`blob_ref IS NULL`) to blob files under `mediaDir`,
// replacing the row's payload with `{type, snippet, blob_ref}`. Idempotent:
// a row already offloaded (blob_ref set) is excluded by the scan query, and
// `looksAlreadyOffloaded` catches the pathological case above defensively.
//
// Per-row transactionality: the blob file is written to disk *before* the
// DB transaction that inserts its `blobs` row and updates the event row —
// writing to disk can't be folded into the SQLite transaction, so a crash
// between the two leaves an orphan blob file on disk with no DB row
// referencing it. That's acceptable for v1 (disk is cheap, nothing ever
// reads an orphan back) in exchange for the alternative being worse: an
// event row that references a blob_ref no `blobs` row or file backs.
export function runOffload(db, opts) {
  return drainSync(offloadPass(db, opts))
}

export function* offloadPass(db, { days = 30, mediaDir, batchSize = RETENTION_ROW_BATCH }) {
  const cutoff = Date.now() - days * 86400000
  const page = db.prepare(
    // No json filter here: live-log and tombstoned rows are skipped by the
    // loop below instead. A filter in SQL reads every one of those payloads
    // before it can return the first due row, and on a cold page cache that
    // one statement held the loop for 8 s on a 1.6 GB DB. Paging on the
    // index alone bounds each stretch to `batchSize` payload reads.
    // type is a literal, not a bound parameter: the partial index
    // idx_events_offload_pending is only usable when SQLite can see it.
    // Read in pages of `batchSize` on a (ts, rowid) cursor, in index order,
    // so one stretch never loads more than a page of payloads.
    "SELECT rowid AS rid, user_id, seq, ts, payload FROM events WHERE type='tool_output' AND ts<? AND blob_ref IS NULL " +
    // `ts >= ?` is the index lower bound (the OR alone is not one, and
    // every page would re-walk the skipped live-log rows before the cursor).
    'AND ts >= ? AND (ts > ? OR rowid > ?) ' +
    'ORDER BY ts, rowid LIMIT ?'
  )
  let offloaded = 0
  const update = db.prepare('UPDATE events SET payload=?, blob_ref=? WHERE user_id=? AND seq=?')

  // Each page is read after the previous yield and written before the next,
  // so no row changes between its read and its rewrite.
  let ts = Number.MIN_SAFE_INTEGER
  let rid = 0
  for (;;) {
    const rows = page.all(cutoff, ts, ts, rid, batchSize)
    if (rows.length === 0) break
    ts = rows[rows.length - 1].ts
    rid = rows[rows.length - 1].rid
    for (const row of rows) {
      let payload
      try {
        payload = JSON.parse(row.payload)
      } catch {
        payload = null // malformed JSON already in the row — snippetOf tolerates this
      }
      if (looksAlreadyOffloaded(payload)) continue

      // A live-log payload the TTL pass already tombstoned (`expired`), one in
      // the pre-purge shape (`blob_expired`) that the next TTL pass will
      // tombstone, or any other live-log row (`live_log`) — inline or not —
      // whose lifecycle belongs solely to runExpireLogs: re-blobbing any of
      // these would strand the snippet in a permanent blob and, for the
      // inline case, drop the `live_log` key so runExpireLogs can never select
      // the row again, permanently exempting it from the TTL purge.
      if (payload && (payload.expired || payload.blob_expired || payload.live_log)) continue

      const blob = writeBlobSync(mediaDir, Buffer.from(row.payload, 'utf8'))
      const snippet = snippetOf(OFFLOAD_TYPE, payload)
      const newPayload = JSON.stringify({ type: OFFLOAD_TYPE, snippet, blob_ref: blob.id })

      db.transaction(() => {
        insertBlob(db, {
          id: blob.id, ownerUserId: row.user_id, contentType: 'application/json',
          size: blob.size, sha256: blob.sha256, diskPath: blob.diskPath,
        })
        update.run(newPayload, blob.id, row.user_id, row.seq)
      })()
      offloaded += 1
    }
    yield
  }
  return { offloaded }
}

// The integrations' request audit (integration_writes, src/integration-api.js)
// is kept 90 days. Their idempotency keys (integration_idem) are kept a
// year: a retry with a key younger than that gets its first answer again,
// whatever became of the audit row; an older key is a new write. The
// management audit (integration_admin_log) is never pruned: a few rows per
// integration, and the history is the point.
export const INTEGRATION_WRITES_KEEP_DAYS = 90
export const INTEGRATION_IDEM_KEEP_DAYS = 365
// Rows deleted per uninterrupted stretch: plain row deletes, no files.
export const INTEGRATION_WRITES_BATCH = 500

export function runExpireIntegrationWrites(db, opts) {
  return drainSync(expireIntegrationWritesPass(db, opts))
}

// Deletes the rows of `table` older than `cutoff`, a page of `batchSize`
// at a time on a (ts, rowid) cursor in index order, yielding after each
// page, never one large delete. `onExpire(rowid, cutoff)`: run for each row
// just before it goes, in the same transaction. → the number deleted.
function* expireByTs(db, table, cutoff, batchSize, onExpire = null) {
  const page = db.prepare(`SELECT rowid AS rid, ts FROM ${table} WHERE ts < ? AND ts >= ? AND (ts > ? OR rowid > ?) ORDER BY ts, rowid LIMIT ?`)
  const del = db.prepare(`DELETE FROM ${table} WHERE rowid=? AND ts < ?`)
  let ts = Number.MIN_SAFE_INTEGER
  let rid = 0
  let expired = 0
  for (;;) {
    const rows = page.all(cutoff, ts, ts, rid, batchSize)
    if (rows.length === 0) break
    ts = rows[rows.length - 1].ts
    rid = rows[rows.length - 1].rid
    expired += db.transaction(() => rows.reduce((n, r) => { onExpire?.(r.rid, cutoff); return n + del.run(r.rid, cutoff).changes }, 0))()
    yield
  }
  return expired
}

// The request-audit rows older than `days` (idx_integration_writes_ts),
// then the idempotency keys older than `idemDays` (idx_integration_idem_ts).
// A filing's key is also on its item (items.idem_key,
// `integration:<device id>:<key>`, src/integration-api.js fileItem): it is
// cleared with the key's row, in the same transaction, or a later filing
// with the key would be answered with the old item and stored nothing.
// → {expired, expiredKeys}.
export function* expireIntegrationWritesPass(db, { days = INTEGRATION_WRITES_KEEP_DAYS, idemDays = INTEGRATION_IDEM_KEEP_DAYS, now = Date.now(), batchSize = INTEGRATION_WRITES_BATCH } = {}) {
  const expired = yield* expireByTs(db, 'integration_writes', now - days * 24 * 3600000, batchSize)
  const keyOf = db.prepare('SELECT integration_device_id AS deviceId, idem_key AS key FROM integration_idem WHERE rowid=? AND ts < ?')
  const freeItemKey = db.prepare('UPDATE items SET idem_key=NULL WHERE user_id=(SELECT user_id FROM integrations WHERE device_id=?) AND idem_key=?')
  const onExpire = (rid, cutoff) => {
    const k = keyOf.get(rid, cutoff)
    if (k) freeItemKey.run(k.deviceId, `integration:${k.deviceId}:${k.key}`)
  }
  const expiredKeys = yield* expireByTs(db, 'integration_idem', now - idemDays * 24 * 3600000, batchSize, onExpire)
  return { expired, expiredKeys }
}

// Purges tool output attached to live-streamed tool_output events older than
// `hours`.
// The full-log blob is deleted AND the payload is rewritten to a tombstone —
// command, exit code, and flags survive forever; the snippet does not. Only
// payloads marked live_log:true are touched; offload-created blobs and legacy
// viewer-era rows never carry that flag. json_extract keeps the 6-hourly scan
// from re-parsing every historical row: already-tombstoned rows (`expired`)
// and non-live-log rows are excluded in SQL (all payloads are server-written
// JSON, so json_valid guards nothing real but keeps a hand-edited row from
// erroring the whole query). Blob-row delete, payload rewrite, and the convo
// preview scrub share one transaction per row; file unlink happens after
// commit — a crash between the two leaves an orphan file (same stance as
// runOffload's write-before-commit, in the opposite direction).
export function runExpireLogs(db, opts) {
  return drainSync(expireLogsPass(db, opts))
}

export function* expireLogsPass(db, { hours = 24, mediaDir, batchSize = RETENTION_ROW_BATCH }) {
  const cutoff = Date.now() - hours * 3600000
  // Read in pages of `batchSize` on a (ts, rowid) cursor, in index order
  // (idx_events_logs_pending), so a large backlog never loads more than a
  // page of payloads in one stretch. The cursor, not "expired rows leave the
  // filter", is what advances: a row skipped below stays in the filter.
  // `ts >= ?` is the index lower bound (the OR alone is not one).
  const page = db.prepare(
    "SELECT rowid AS rid, ts, user_id, seq, convo_id, payload, blob_ref FROM events WHERE type='tool_output' AND ts<? " +
    "AND json_valid(payload) AND json_extract(payload,'$.live_log') AND json_extract(payload,'$.expired') IS NULL " +
    'AND ts >= ? AND (ts > ? OR rowid > ?) ORDER BY ts, rowid LIMIT ?'
  )

  let expired = 0
  // Guarded on the payload the scan read, as in offloadPass.
  const update = db.prepare('UPDATE events SET payload=?, blob_ref=NULL WHERE user_id=? AND seq=? AND payload=?')
  const deleteBlobRow = db.prepare('DELETE FROM blobs WHERE id=?')
  // `conversations.last_seq` is bumped by EVERY event append (read_marker,
  // session_status, ...), not just the ones that own the preview — only
  // MESSAGE_TYPES events ever write `snippet` (see append() in journal.js).
  // So "is this row the convo's latest event" (last_seq) is the wrong
  // ownership test; "is this row the convo's latest MESSAGE_TYPES event" is
  // the right one. A read_marker/session_status landing after a purged
  // tool_output — routine within the 24h TTL — must not suppress the scrub.
  const latestMessageSeq = db.prepare(
    `SELECT seq FROM events WHERE convo_id=? AND type IN (${MESSAGE_TYPES.map(() => '?').join(',')}) ORDER BY seq DESC LIMIT 1`
  )
  const updateConvoSnippet = db.prepare('UPDATE conversations SET snippet=? WHERE id=?')

  let ts = Number.MIN_SAFE_INTEGER
  let rid = 0
  for (;;) {
    const rows = page.all(cutoff, ts, ts, rid, batchSize)
    if (rows.length === 0) break
    ts = rows[rows.length - 1].ts
    rid = rows[rows.length - 1].rid
    for (const row of rows) {
      let payload
      try { payload = JSON.parse(row.payload) } catch { payload = null }
      if (!payload || payload.live_log !== true) continue // defense in depth; SQL already filters
      const blob = row.blob_ref ? getBlob(db, row.blob_ref) : null
      const deleteBlob = blob && !isInUse(db, blob.id)
      const tombstone = {
        message_ref: payload.message_ref,
        command: payload.command,
        exit_code: payload.exit_code,
        denied: payload.denied,
        truncated: payload.truncated,
        live_log: true,
        expired: true,
        blob_ref: null,
      }
      const done = db.transaction(() => {
        if (!update.run(JSON.stringify(tombstone), row.user_id, row.seq, row.payload).changes) return false
        if (deleteBlob) deleteBlobRow.run(blob.id)
        // Purged output must not linger in the conversation-list preview: if
        // this event is still the convo's latest MESSAGE_TYPES event, rewrite
        // the preview from the tombstone ($ <command>). A newer message-type
        // event owns the preview otherwise.
        const latest = latestMessageSeq.get(row.convo_id, ...MESSAGE_TYPES)
        if (latest && latest.seq === row.seq) {
          updateConvoSnippet.run(snippetOf('tool_output', tombstone), row.convo_id)
        }
        return true
      })()
      if (!done) continue
      if (deleteBlob) {
        try {
          fs.unlinkSync(blob.disk_path)
        } catch (err) {
          // ENOENT ("already gone") is the expected steady state — the DB row
          // is the source of truth and is already committed as purged. Any
          // other error (EACCES/EIO/...) means the bytes are still on disk
          // while the DB claims purged, which is worth surfacing loudly.
          if (err.code !== 'ENOENT') console.error(`retention: failed to unlink blob ${blob.id} at ${blob.disk_path}`, err)
        }
      }
      expired += 1
    }
    yield
  }
  return { expired }
}

// Voice-note audio expiry (fourth retention pass): keep the transcript forever, delete the recording 7 days after a
// SUCCESSFUL transcription — long enough to replay or re-transcribe a
// garbled note, short enough that audio is not what fills the quota.
//
// Scope is item-thread voice notes: `audio/*` entries in
// item_comments.attachments whose `transcript` is a non-empty string. The
// clock is `transcribed_at` (stamped by setAttachmentTranscript /
// finishAttachmentTranscript), falling back to the comment's created_at for
// entries written before the stamp existed. Never touched: audio with no
// transcript, a pending or failed job, anything that is not audio (whatever
// keys it carries), and — like every pass here — a blob another user owns.
// Chat voice notes (file events) are covered when the journal transcribed
// them itself at upload (blob-transcripts.js, cloud transcriber): their
// clock is blobs.transcribed_at — see expireChatVoiceNotes below. One the
// origin bridge transcribed into its own turn has no journal transcript,
// so "after it's been transcribed" cannot be decided for it, and it stays.
//
// A blob several of the owner's comments name (the same note attached
// twice) goes only once every one of those entries is due; then all of
// them are rewritten in the same transaction as the blob-row delete. The
// entry keeps every field — `blob_ref` included, since the apps decode it
// as a required string — and gains `expired: true`; the file is unlinked
// after commit (ENOENT = already gone, the expected steady state on a
// re-run). The item's updated_at is NOT bumped: an expiry is housekeeping,
// not news.
export function runExpireVoiceNotes(db, { days = 7, now = Date.now() }) {
  if (!Number.isInteger(days) || days <= 0) {
    console.warn(`retention: voice-note TTL days=${JSON.stringify(days)} is invalid — voice-note expiry skipped`)
    return { expired: 0, bytesFreed: 0 }
  }
  const cutoff = now - days * 86400000
  // LIKE prefilters only; the parsed checks below are the rule.
  const rows = db.prepare(
    `SELECT id, user_id, created_at, attachments FROM item_comments
     WHERE attachments LIKE '%"mime":"audio/%' AND attachments LIKE '%"transcript":"%' ORDER BY created_at`
  ).all()
  // One index per user for the whole run: nothing else writes in between
  // (this pass does not yield), and its own writes go through the index.
  const indexes = new Map()
  const indexFor = (userId) => indexes.get(userId) ?? indexes.set(userId, commentsByBlob(db, userId)).get(userId)
  const update = db.prepare('UPDATE item_comments SET attachments=? WHERE id=?')
  const deleteBlobRow = db.prepare('DELETE FROM blobs WHERE id=?')

  const isDue = (a, commentCreatedAt) =>
    isAudioAttachment(a) && typeof a.blob_ref === 'string' && a.blob_ref && !a.expired &&
    typeof a.transcript === 'string' && a.transcript.trim() !== '' &&
    (Number.isInteger(a.transcribed_at) ? a.transcribed_at : commentCreatedAt) < cutoff
  const isLive = (a) => isAudioAttachment(a) && !a.expired

  let expired = 0
  let bytesFreed = 0
  const settled = new Set()
  for (const row of rows) {
    let atts
    try { atts = JSON.parse(row.attachments) } catch { continue }
    if (!Array.isArray(atts)) continue
    for (const a of atts) {
      if (!isDue(a, row.created_at) || settled.has(a.blob_ref)) continue
      const blobRef = a.blob_ref
      settled.add(blobRef)
      const blob = getBlob(db, blobRef)
      if (blob && (blob.owner_user_id !== row.user_id || isInUse(db, blobRef))) continue
      // Every comment of this user naming the blob: all due, or none go.
      const holders = []
      const index = indexFor(row.user_id)
      let allDue = !index.unreadable(blobRef)
      for (const h of allDue ? index.holders(blobRef) : []) {
        const mine = h.atts.filter((x) => x && x.blob_ref === blobRef && isLive(x))
        if (mine.some((x) => !isDue(x, h.created_at))) { allDue = false; break }
        if (mine.length) holders.push({ id: h.id, atts: h.atts, mine })
      }
      if (!allDue || !holders.length) continue
      db.transaction(() => {
        for (const h of holders) {
          for (const x of h.mine) x.expired = true
          update.run(JSON.stringify(h.atts), h.id)
          expired += h.mine.length
        }
        if (blob) {
          // The same recording sent in a chat too: its file/image events
          // become tombstones carrying the words, as the chat pass writes
          // them, rather than dangling refs to a deleted blob.
          // The words go along, but only the journal's own transcript of
          // the blob is stamped as such (said.js trusts nothing else): an
          // item attachment's transcript may be an agent's PATCH.
          const own = journalWordsOf(blob)
          tombstoneAttachmentEvents(db, blobRef, own ?? holders[0].mine[0].transcript, { byJournal: !!own })
          deleteBlobRow.run(blobRef)
        }
      })()
      if (blob) {
        try {
          fs.unlinkSync(blob.disk_path)
        } catch (err) {
          if (err.code !== 'ENOENT') console.error(`retention: failed to unlink voice-note blob ${blob.id} at ${blob.disk_path}`, err)
        }
        bytesFreed += blob.size
      }
    }
  }
  const chat = expireChatVoiceNotes(db, { cutoff })
  return { expired: expired + chat.expired, bytesFreed: bytesFreed + chat.bytesFreed }
}

// The chat half of runExpireVoiceNotes: an audio blob the journal
// transcribed at upload (transcript_status 'done', transcribed_at before the
// cutoff) that only its owner's file/image events name. Each such event is
// rewritten to the same tombstone the media reaper writes (payload kept,
// blob_ref null, expired:true) plus the transcript, so the words outlive the
// recording on the event too; then the blob row goes and the file is
// unlinked after commit. Never touched: a blob an item comment names (the
// item pass above owns it, by its own clock), one another user's event
// names, one no event names (an orphan is the reaper's), and anything not
// transcribed here.
function expireChatVoiceNotes(db, { cutoff }) {
  const due = db.prepare(
    `SELECT b.id, b.owner_user_id, b.disk_path, b.size, b.transcript FROM blobs b
     WHERE b.transcript_status = 'done' AND b.transcribed_at < ? AND b.content_type LIKE 'audio/%'
       AND EXISTS (SELECT 1 FROM events e WHERE e.blob_ref = b.id)
       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.blob_ref = b.id AND (e.user_id != b.owner_user_id OR e.type NOT IN ${ATTACHMENT_TYPES}))
       AND NOT EXISTS (SELECT 1 FROM item_comments ic WHERE ic.attachments LIKE '%"blob_ref":"' || b.id || '"%')
       AND ${notInUse(db)}
     ORDER BY b.transcribed_at`
  ).all(cutoff)
  const deleteBlobRow = db.prepare('DELETE FROM blobs WHERE id=?')
  let expired = 0
  let bytesFreed = 0
  for (const blob of due) {
    db.transaction(() => {
      expired += tombstoneAttachmentEvents(db, blob.id, blob.transcript, { byJournal: true })
      deleteBlobRow.run(blob.id)
    })()
    try {
      fs.unlinkSync(blob.disk_path)
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`retention: failed to unlink chat voice-note blob ${blob.id} at ${blob.disk_path}`, err)
    }
    bytesFreed += blob.size
  }
  return { expired, bytesFreed }
}

// Rewrites every file/image event naming an expiring voice-note blob to the
// reaper's tombstone (payload kept, blob_ref null, expired:true) plus the
// transcript. Returns how many events it rewrote. Runs inside the caller's
// transaction, before the blob row is deleted. `byJournal` says the words are
// the journal's own transcript of the blob (blobs.transcript): only then is
// the tombstone stamped `transcript_by: 'journal'`, the mark said.js requires
// before it vouches for an expired voice note as the user's words.
function tombstoneAttachmentEvents(db, blobRef, transcript, { byJournal = false } = {}) {
  const refs = db.prepare(`SELECT user_id, seq, payload FROM events WHERE blob_ref = ? AND type IN ${ATTACHMENT_TYPES}`).all(blobRef)
  const updateEvent = db.prepare('UPDATE events SET payload=?, blob_ref=NULL WHERE user_id=? AND seq=?')
  for (const ref of refs) {
    updateEvent.run(JSON.stringify(attachmentTombstone(ref.payload, transcript, byJournal)), ref.user_id, ref.seq)
  }
  return refs.length
}

// The one shape every attachment tombstone takes (voice-note expiry and the
// quota reaper alike): the event's payload kept, blob_ref null,
// expired:true, plus the words when there are any. `transcript_by` is never
// carried over from the payload: it is set here, to 'journal', only when the
// words are the journal's own transcript of the blob.
function attachmentTombstone(rawPayload, transcript, byJournal) {
  let payload
  try { payload = JSON.parse(rawPayload) } catch { payload = null }
  const words = typeof transcript === 'string' && transcript ? transcript : null
  const tombstone = {
    ...(payload && typeof payload === 'object' ? payload : {}),
    blob_ref: null,
    expired: true,
    ...(words ? { transcript: words } : {}),
  }
  delete tombstone.transcript_by
  if (words && byJournal) tombstone.transcript_by = 'journal'
  return tombstone
}

// The journal's own transcript of a blob, or null.
const journalWordsOf = (blob) =>
  blob && blob.transcript_status === 'done' && typeof blob.transcript === 'string' && blob.transcript.trim() ? blob.transcript : null

// What keeps a blob whatever else names it: it is an avatar now, or a file in
// a people chat. A later version lists those in `chat_files`, and leaves the
// table behind when an older one runs on its database again.
function notInUse(db) {
  const chatFiles = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_files'").get()
  return `b.id IS NOT (SELECT coordinator_avatar FROM user_settings WHERE user_id = b.owner_user_id)
  AND NOT EXISTS (SELECT 1 FROM devices WHERE avatar = b.id)${chatFiles ? `
  AND NOT EXISTS (SELECT 1 FROM chat_files WHERE blob_id = b.id)` : ''}`
}

function isInUse(db, blobId) {
  return !!db.prepare(`SELECT 1 FROM blobs b WHERE b.id = ? AND NOT (${notInUse(db)})`).get(blobId)
}

// Quota-pressure attachment reaper (third retention pass). Does nothing until
// a user's total blob footprint reaches highPct% of the per-user quota, then
// deletes, oldest first, (1) their orphan uploads older than the grace
// period and then (2) their attachment blobs (file/image events only) until
// the footprint is back under lowPct%. Age-based reaping was rejected on
// purpose: the per-chat media browser exists to surface old attachments, so
// media lives forever unless the disk ceiling is actually threatened.
//
// What is never a candidate:
//   - current Coordinator and box avatars, including when also attached;
//   - files of people chats, for as long as the chat's messages are kept;
//   - tool_output blobs (offload/live-log lifecycles own those, above) —
//     scoped precisely to tool_output references, NOT "any non-attachment
//     reference": ws.js passes msg.blob_ref through unvalidated on text
//     sends and agent publishes, so a broader exemption would let one stray
//     blob_ref on a text event pin a blob out of the reaper forever;
//   (Item-thread attachments — item_comments.attachments names the blob, no
//   event does — ARE candidates, interleaved with chat attachments by the
//   age of their oldest reference. An
//   entry is tombstoned in place: every field kept, blob_ref included since
//   the apps decode it as a required string, plus expired:true; the item's
//   updated_at is not bumped.)
//   - FRESH orphan blobs — an upload sits orphaned between POST /media and
//     the ws send or item comment that attaches it, so reaping it would
//     corrupt an in-flight attachment. Orphans older than orphanGraceMs (a
//     send that failed after its upload, a retried upload) are garbage no
//     client can reach and go first, with no tombstone to write;
//   - anything, when the un-reapable floor (tool_output blobs, current avatars,
//     fresh orphans and blobs only non-attachment events name)
//     alone keeps the user at or above the low-water target: reaping can
//     then never reach the target, so the pass must refuse and warn — with
//     the floor broken down so the operator knows what to raise or shorten —
//     rather than grind through every attachment the user owns, including
//     brand-new ones, tick after tick.
//
// Candidates are found through the events.blob_ref COLUMN (idx_events_blob_ref).
// ws.js publishBlobRef sets it for agent attachment publishes and db.js
// openDb backfilled the rows from before it did; without both, every
// agent-posted picture was invisible here and swelled the floor instead.
//
// Each reaped attachment's referencing events are rewritten to a tombstone —
// the original payload with blob_ref nulled and expired:true, so name/size/
// caption survive and clients can render "Expired" instead of a dead
// download. Same per-row transaction + unlink-after-commit stance as
// runExpireLogs (ENOENT is the expected steady state on a re-run after a
// crash between commit and unlink).
//
// An item-thread picture keeps its preview (src/media-preview.js): before a
// stretch, the reaper makes the missing previews of the pictures it is about
// to delete (only with `ensurePreview`, which needs drainAsync), and as it
// deletes each one it records the preview in kept_previews and marks the
// thread entries preview_kept:true. GET /media/:id/preview still serves it,
// so the thread shows the picture at thumbnail size instead of "Expired".
// A kept preview counts in the quota, and kept previews are the last thing
// the reaper drops, oldest first, when deleting every original is not
// enough. A picture only chat events name keeps nothing: its event loses
// its blob_ref, and the preview sweep deletes the cached preview.
//
// NOTE: clients that already synced an event never re-fetch it, so a live
// client learns a blob is gone from the 404 on GET /media, not from the
// tombstone — the tombstone serves fresh syncs and new devices.
// The reaper reads these through the partial index idx_events_media (db.js,
// INDEXED BY). Widen that index's WHERE with this list, or SQLite refuses the
// statements ("no query solution") and the reap fails.
const ATTACHMENT_TYPES = "('image','file')"
export const ORPHAN_GRACE_MS = 24 * 3600000
// Blob ids an item comment's attachments array names (items.js
// validateAttachments guarantees blob_ref is a non-empty string there).
// Use it only as `b.id NOT IN (SELECT blob_ref FROM item_refs)`: SQLite
// builds that list once per statement, with an index. A correlated
// `NOT EXISTS (SELECT 1 FROM item_refs r WHERE r.blob_ref = b.id)` instead
// re-ran the whole json_each scan of every item comment once per blob, so
// the reap's cost grew with comments × blobs; on 18 Dec 2026 one such
// statement held the event loop for 853 s. The IS NOT NULL matters:
// NOT IN against a list holding a NULL is never true.
const ITEM_REFS_CTE = "item_refs AS (SELECT DISTINCT json_extract(j.value, '$.blob_ref') AS blob_ref FROM item_comments ic, json_each(ic.attachments) j WHERE json_extract(j.value, '$.blob_ref') IS NOT NULL)"

// Blobs reaped per uninterrupted stretch. Each stretch starts by indexing
// the user's item comments once (commentsByBlob), so it costs one pass over
// them plus this many small transactions and unlinks.
export const REAP_SLICE = 25

// The synchronous form, for tests, the admin CLI and the run-at-boot path.
// The 6-hourly schedule drives reapMediaPass with drainAsync instead.
export function runReapMedia(db, opts) {
  return drainSync(reapMediaPass(db, opts))
}

// A generator like offloadPass: it yields between users and after every
// `sliceSize` reaped blobs, so the journal answers while a big reap runs.
// It used to be one synchronous call; on 25 Nov 2026 it reaped 3377 blobs
// in a 638 s stretch and the journal answered nothing for 10 minutes.
// Everything a stretch acts on is re-read after the yield before it: the
// blob row (getBlob), the events naming it (refs) and the comments naming
// it (the index is rebuilt). Each blob is still its own transaction, so a
// restart part-way keeps what was done and the next pass carries on.
export function* reapMediaPass(db, { quotaBytes, highPct = 90, lowPct = 70, orphanGraceMs = ORPHAN_GRACE_MS, now = Date.now(), sliceSize = REAP_SLICE, mediaDir = null, ensurePreview = null }) {
  // This pass deletes user data; a nonsense quota must disable it loudly,
  // never run it. (quotaBytes=0 would make high=target=0: every user with
  // any blob selected, and `used <= target` unreachable.)
  if (!Number.isInteger(quotaBytes) || quotaBytes <= 0) {
    console.warn(`retention: media reap quotaBytes=${JSON.stringify(quotaBytes)} is invalid — media reap skipped`)
    return { reaped: 0, bytesFreed: 0 }
  }
  const high = Math.floor(quotaBytes * highPct / 100)
  const target = Math.floor(quotaBytes * lowPct / 100)
  // The same total as userBlobBytes (db.js): the user's blobs plus the
  // attachments kept for their copies of missions shared from other
  // journals, plus the previews kept of reaped pictures.
  const users = db.prepare(
    `SELECT userId, SUM(size) AS bytes FROM (
       SELECT owner_user_id AS userId, size FROM blobs
       UNION ALL SELECT user_id, size FROM fed_media WHERE disk_path IS NOT NULL
       UNION ALL SELECT owner_user_id, size FROM kept_previews)
     GROUP BY userId HAVING bytes >= ?`
  ).all(high)
  const keptPreviews = db.prepare('SELECT id, size FROM kept_previews WHERE owner_user_id = ? ORDER BY kept_at ASC, id ASC')
  const keepPreview = db.prepare('INSERT OR REPLACE INTO kept_previews(id, owner_user_id, size, kept_at) VALUES (?, ?, ?, ?)')
  const dropPreview = db.prepare('DELETE FROM kept_previews WHERE id=?')
  // The size of the preview this blob would keep, or 0: only a picture an
  // item thread names keeps one, and only one made already.
  const keptSize = (blobRef) => {
    if (!mediaDir || !index.holders(blobRef).length) return 0
    try { return fs.statSync(previewPath(mediaDir, blobRef)).size } catch { return 0 }
  }
  // Kept copies of shared attachments go first, least recently pulled
  // first: the owner's journal still has them, so the next read pulls them
  // again and nothing is lost.
  const kept = db.prepare('SELECT id, size, disk_path FROM fed_media WHERE user_id = ? AND disk_path IS NOT NULL ORDER BY fetched_at ASC')
  const forget = db.prepare('UPDATE fed_media SET disk_path=NULL, fetched_at=NULL WHERE id=? AND disk_path=?')

  // Driven from the small side, the attachment events (idx_events_media),
  // each looking its blob up by id. Both are spelled out (INDEXED BY, CROSS
  // JOIN) because the planner, left to choose, walked every event the user
  // has: 60 s and more on a large journal. e.user_id = owner keeps a (practically
  // unguessable) cross-user blob_ref from influencing reap order for a blob
  // its owner never attached.
  const candidates = db.prepare(
    `SELECT b.id AS blobRef, MIN(e.ts) AS oldestTs, b.size AS size
     FROM events e INDEXED BY idx_events_media
       CROSS JOIN blobs b ON b.id = e.blob_ref AND b.owner_user_id = e.user_id
     WHERE e.user_id = ? AND e.type IN ${ATTACHMENT_TYPES}
       AND ${notInUse(db)}
       AND NOT EXISTS (SELECT 1 FROM events x WHERE x.blob_ref = b.id AND x.type = 'tool_output')
     GROUP BY b.id
     ORDER BY oldestTs ASC`
  )
  // Item-thread attachments: the blob's oldest comment, via one json_each
  // pass over the owner's comments (item_comments is small: ~10k rows, ms).
  // Entries already tombstoned (expired) name a deleted blob and fall out of
  // the join by themselves. CROSS JOIN keeps `refs` on the outside: the other
  // way round walked the whole list once per blob the user owns.
  const itemCandidates = db.prepare(
    `WITH refs AS (
       SELECT json_extract(j.value, '$.blob_ref') AS blob_ref, MIN(ic.created_at) AS ts
       FROM item_comments ic, json_each(ic.attachments) j
       WHERE ic.user_id = ? AND json_extract(j.value, '$.expired') IS NULL
       GROUP BY 1)
     SELECT b.id AS blobRef, r.ts AS oldestTs, b.size AS size
     FROM refs r CROSS JOIN blobs b ON b.id = r.blob_ref
     WHERE b.owner_user_id = ?
       AND ${notInUse(db)}
       AND NOT EXISTS (SELECT 1 FROM events x WHERE x.blob_ref = b.id AND x.type = 'tool_output')`
  )
  const updateComment = db.prepare('UPDATE item_comments SET attachments=? WHERE id=?')
  // Orphans past the grace period: no event names the blob in its column
  // and no item comment names it in its attachments. The events probe is
  // the partial idx_events_blob_ref; the item list is built once per
  // statement run (see ITEM_REFS_CTE).
  const orphans = db.prepare(
    `WITH ${ITEM_REFS_CTE}
     SELECT b.id AS blobRef, b.size AS size
     FROM blobs b
     WHERE b.owner_user_id = ? AND b.created_at < ?
       AND ${notInUse(db)}
       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.blob_ref = b.id)
       AND b.id NOT IN (SELECT blob_ref FROM item_refs)
     ORDER BY b.created_at ASC`
  )
  // Floor breakdown for the refusal warning only (index probes per blob the
  // user owns; never on the hot path). A blob an event names, and no
  // attachment event does, counts as a tool log (one an item comment names too,
  // only when a tool log names it): that way round it needs the
  // indexes and the few attachment events. Asking each event for its type
  // fetched every tool log's row, 40 s of disk reads on a large journal when
  // they were not cached.
  const floorParts = db.prepare(
    `WITH ${ITEM_REFS_CTE}
     SELECT
       COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM events e WHERE e.blob_ref = b.id)
                          AND b.id NOT IN (SELECT m.blob_ref FROM events m INDEXED BY idx_events_media
                                           WHERE m.type IN ${ATTACHMENT_TYPES} AND m.blob_ref IS NOT NULL)
                          AND (b.id NOT IN (SELECT blob_ref FROM item_refs)
                               OR EXISTS (SELECT 1 FROM events t WHERE t.blob_ref = b.id AND t.type = 'tool_output')) THEN b.size END), 0) AS toolBytes,
       COALESCE(SUM(CASE WHEN b.created_at >= ? AND ${notInUse(db)} AND NOT EXISTS (SELECT 1 FROM events e WHERE e.blob_ref = b.id)
                          AND b.id NOT IN (SELECT blob_ref FROM item_refs) THEN b.size END), 0) AS freshBytes
     FROM blobs b WHERE b.owner_user_id = ?`
  )
  const refs = db.prepare(
    `SELECT user_id, seq, payload FROM events WHERE blob_ref = ? AND user_id = ? AND type IN ${ATTACHMENT_TYPES}`
  )
  const updateEvent = db.prepare('UPDATE events SET payload=?, blob_ref=NULL WHERE user_id=? AND seq=?')
  const deleteBlobRow = db.prepare('DELETE FROM blobs WHERE id=?')

  let reaped = 0
  let bytesFreed = 0
  const graceCutoff = now - orphanGraceMs
  // The user's comments by blob, built at most once per stretch: null after
  // every yield, because comments may have been added or changed meanwhile.
  let index = null
  let inSlice = 0
  // Call after each blob reaped; true when the stretch is full and the
  // caller must yield (then the index is stale).
  const sliceFull = () => {
    inSlice += 1
    if (inSlice < sliceSize) return false
    inSlice = 0
    index = null
    return true
  }
  for (const user of users) {
    if (reaped > 0) yield
    // On every turn, not only after a yield: a turn that built the index and
    // reaped nothing would hand this user the previous one's comments.
    index = null
    inSlice = 0
    // The total as it is now: the one read above may predate a yield, and
    // bytes that went since then must not be reaped again.
    const held = userBlobBytes(db, user.userId)
    if (held < high) continue
    // Kept copies go even when the rest cannot get the user under target:
    // dropping them loses nothing.
    let used = held
    for (const copy of kept.all(user.userId)) {
      if (used <= target) break
      if (!forget.run(copy.id, copy.disk_path).changes) {
        // Gone or forgotten by someone else while this pass yielded (the
        // replica purge): it no longer counts, so it must not keep `used`
        // high and push the reap into the user's own blobs. A copy that was
        // pulled again to a new path still counts.
        const now = db.prepare('SELECT disk_path FROM fed_media WHERE id=?').get(copy.id)
        if (!now || now.disk_path == null) used -= copy.size
        continue
      }
      try {
        fs.unlinkSync(copy.disk_path)
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`retention: failed to unlink shared attachment copy ${copy.id} at ${copy.disk_path}`, err)
      }
      used -= copy.size
      bytesFreed += copy.size
      reaped += 1
      if (sliceFull()) yield
    }
    if (used <= target) continue
    // The total and the three lists are read in one stretch, with no yield
    // between them or before the decision below: an upload or a late attach
    // in between would be counted twice, or not at all, and files that should
    // stay would go. The total again, because dropping copies may have yielded.
    used = userBlobBytes(db, user.userId)
    const garbage = orphans.all(user.userId, graceCutoff)
    // One list, oldest reference first, a blob once (a blob both a chat
    // event and an item comment name keeps its older timestamp).
    const byBlob = new Map()
    for (const c of [...candidates.all(user.userId), ...itemCandidates.all(user.userId, user.userId)]) {
      const prev = byBlob.get(c.blobRef)
      if (!prev || c.oldestTs < prev.oldestTs) byBlob.set(c.blobRef, c)
    }
    const cands = [...byBlob.values()].sort((a, b) => a.oldestTs - b.oldestTs)
    const keptList = keptPreviews.all(user.userId)
    // Kept previews can go only where the reaper knows the media dir.
    const reapable = garbage.reduce((n, c) => n + c.size, 0) + cands.reduce((n, c) => n + c.size, 0) +
      (mediaDir ? keptList.reduce((n, k) => n + k.size, 0) : 0)
    if (used <= target) continue
    if (used - reapable >= target) {
      const floor = used - reapable
      // Nothing is deleted for this user any more: the read below only fills
      // in the warning, so it can be a stretch of its own.
      yield
      index = null
      inSlice = 0
      const parts = floorParts.get(graceCutoff, user.userId)
      // The parts are what is there now, after the yield, not a split of the
      // floor: uploads since the decision are in them. The remainder is the
      // floor less those parts, so never less than nothing.
      const neither = Math.max(0, floor - parts.toolBytes - parts.freshBytes)
      console.warn(
        `retention: user ${user.userId} holds ${used} blob bytes but ${floor} are un-reapable ` +
        `(now: ${parts.toolBytes} in tool logs or named only by other non-attachment events, ` +
        `${parts.freshBytes} in uploads under ${Math.round(orphanGraceMs / 3600000)}h old; ${neither} of the un-reapable bytes in neither) ` +
        '— media reap skipped; raise the quota or shorten tool-log retention'
      )
      continue
    }
    for (const orphan of garbage) {
      if (used <= target) break
      const blob = getBlob(db, orphan.blobRef)
      if (!blob) { used -= orphan.size; continue }
      if (isInUse(db, blob.id)) continue
      // Re-check under the row delete: an orphan may have been attached
      // between the candidate query and now (the grace period makes this a
      // late attach of a day-old upload, not the normal in-flight window —
      // still, never delete a blob a row now names).
      const attached = db.prepare('SELECT 1 FROM events WHERE blob_ref = ? LIMIT 1').get(blob.id)
      if (attached) continue
      // Since this pass yields, an item comment may have attached it too.
      index ??= commentsByBlob(db, user.userId)
      if (index.holders(blob.id).length || index.unreadable(blob.id)) continue
      deleteBlobRow.run(blob.id)
      try {
        fs.unlinkSync(blob.disk_path)
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`retention: failed to unlink orphan blob ${blob.id} at ${blob.disk_path}`, err)
      }
      used -= orphan.size
      bytesFreed += orphan.size
      reaped += 1
      if (sliceFull()) yield
    }
    // Cands before this index have had their previews made.
    let readyUpTo = 0
    for (let i = 0; i < cands.length; i++) {
      const cand = cands[i]
      if (used <= target) break
      if (ensurePreview && mediaDir && i >= readyUpTo) {
        // The previews of the pictures this stretch will delete, made all
        // at once off the loop, before any of them goes. Only as far down
        // the list as the user's excess reaches.
        index ??= commentsByBlob(db, user.userId)
        const missing = []
        let left = used
        let j = i
        for (; j < cands.length && j < i + sliceSize && left > target; j++) {
          left -= cands[j].size
          const b = index.holders(cands[j].blobRef).length ? getBlob(db, cands[j].blobRef) : null
          if (b && wantsPreview(b) && !fs.existsSync(previewPath(mediaDir, b.id))) missing.push(b)
        }
        readyUpTo = j
        if (missing.length) {
          yield Promise.all(missing.map((b) => ensurePreview(b)))
          // Others wrote while the previews were made.
          index = null
          inSlice = 0
        }
      }
      const blob = getBlob(db, cand.blobRef)
      if (!blob) {
        // Row vanished since the candidate query — its bytes are already
        // free, so account for them or the loop over-reaps by that amount.
        used -= cand.size
        continue
      }
      if (isInUse(db, blob.id)) continue
      index ??= commentsByBlob(db, user.userId)
      // A comment whose attachments do not parse names it: keep the blob,
      // and its readable holders keep their references too.
      if (index.unreadable(cand.blobRef)) continue
      const keep = keptSize(cand.blobRef)
      db.transaction(() => {
        // A voice note the journal transcribed keeps its words (stamped, so
        // said.js can still vouch for them; it takes audio only); everything
        // else is the bare tombstone, with any payload-supplied
        // transcript_by dropped. A reaped video's words go along too; its
        // segments do not.
        const words = journalWordsOf(blob)
        for (const ref of refs.all(cand.blobRef, user.userId)) {
          let payload
          try { payload = JSON.parse(ref.payload) } catch { payload = null }
          const prior = payload && typeof payload.transcript === 'string' ? payload.transcript : null
          updateEvent.run(JSON.stringify(attachmentTombstone(ref.payload, words ?? prior, !!words)), ref.user_id, ref.seq)
        }
        for (const h of index.holders(cand.blobRef)) {
          let changed = false
          for (const a of h.atts) {
            if (a && a.blob_ref === cand.blobRef && !a.expired) {
              a.expired = true
              if (keep) a.preview_kept = true
              changed = true
            }
          }
          if (changed) updateComment.run(JSON.stringify(h.atts), h.id)
        }
        deleteBlobRow.run(cand.blobRef)
        if (keep) keepPreview.run(cand.blobRef, user.userId, keep, now)
      })()
      try {
        fs.unlinkSync(blob.disk_path)
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`retention: failed to unlink reaped blob ${blob.id} at ${blob.disk_path}`, err)
      }
      used -= cand.size - keep
      bytesFreed += cand.size - keep
      reaped += 1
      if (sliceFull()) yield
    }
    // Every original gone and still over: the kept previews go too, oldest
    // first, and their thread entries stop claiming one.
    if (used > target && mediaDir) {
      for (const k of keptPreviews.all(user.userId)) {
        if (used <= target) break
        index ??= commentsByBlob(db, user.userId)
        db.transaction(() => {
          for (const h of index.holders(k.id)) {
            let changed = false
            for (const a of h.atts) {
              if (a && a.blob_ref === k.id && a.preview_kept) { delete a.preview_kept; changed = true }
            }
            if (changed) updateComment.run(JSON.stringify(h.atts), h.id)
          }
          dropPreview.run(k.id)
        })()
        try {
          fs.unlinkSync(previewPath(mediaDir, k.id))
        } catch (err) {
          if (err.code !== 'ENOENT') console.error(`retention: failed to unlink kept preview ${k.id}`, err)
        }
        used -= k.size
        bytesFreed += k.size
        reaped += 1
        if (sliceFull()) yield
      }
    }
  }
  return { reaped, bytesFreed }
}

// Orphan-blob reaper, a scheduled companion to runReapMedia. runReapMedia
// only removes orphans (past ORPHAN_GRACE_MS) for a user who is over the
// quota high-water mark. This pass runs every tick regardless of quota, with a longer
// grace and a broader reference check, so a blob NOTHING references does not
// live forever for a user who stays under quota: an upload whose ws send never happened, an item
// attachment abandoned mid-compose, the blob half of a crashed offload. Blob
// ids are random (media.js), not content-addressed, so an unreferenced blob
// can never be re-attached by content — only by an id a client or agent
// already holds, which is what the grace window is for: an upload sits
// orphaned between POST /media and the send / item POST that attaches it, so
// only blobs older than `graceMs` are candidates.
//
// "Referenced" is deliberately broad — a false "orphan" deletes user data:
//   - events.blob_ref (attachments, offloaded / live-log tool_output);
//   - any `blob_ref` string anywhere inside an event payload, even with the
//     column NULL: agent publishes that carry blob_ref only in the payload
//     land that way (file and image rows without the column exist), and item
//     markers mirror comment attachments under payload.comment.attachments;
//   - item_comments.attachments (item bodies ride on a synthetic body
//     comment, so this covers both);
//   - user_settings.coordinator_avatar and devices.avatar.
// References are matched across users on purpose: any reference anywhere
// keeps the blob.
//
// Each reaped blob: re-check the column reference, stage the file aside,
// delete the row in its own transaction (restoring the file if that fails),
// unlink the staged file, and log one evidence line. A disk_path outside
// `mediaDir` is never unlinked and its row is left alone.
//
// The payload scan reads every event that mentions a blob_ref (on a large
// journal, most of the events table), so it runs in rowid ranges of `scanBatchRows` with
// a yield after each. A row written while the scan is paused is not lost:
// a new event gets a rowid above the table's max at insert time, and the
// scan tracks the lowest max it has seen (`floor`). Once the ranges are
// done, the rows above `floor`, the item comments (~10k rows), and the
// current avatars are read and every delete happens in that same stretch,
// so no ws handler can attach a candidate between the last read and the
// delete. A row an update rewrote mid-scan can only lose references (the
// passes that rewrite payloads tombstone them), which keeps a blob, never
// deletes one: offload's new blobs are fresh, far inside the grace window.
//
// The pass is off unless MATRON_ORPHAN_BLOB_GRACE_HOURS is set (server.js); a
// grace of a week or more is sensible, not 24h: the web client's outbox keeps a pending attachment's blob_ref in
// IndexedDB and resends it on reconnect, so an upload whose send failed can
// legitimately be attached days later (a tab closed over a weekend).
export function runReapOrphanBlobs(db, opts) {
  return drainSync(reapOrphanBlobsPass(db, opts))
}

export function* reapOrphanBlobsPass(db, { graceMs, mediaDir, now = Date.now(), scanBatchRows = ORPHAN_SCAN_BATCH_ROWS, maxDeletes = ORPHAN_MAX_DELETES_PER_PASS } = {}) {
  if (!Number.isFinite(graceMs) || graceMs <= 0) {
    console.warn(`retention: orphan-blob graceMs=${JSON.stringify(graceMs)} is invalid — orphan-blob reap skipped`)
    return { reaped: 0, bytesFreed: 0 }
  }
  if (typeof mediaDir !== 'string' || !mediaDir) {
    console.warn('retention: orphan-blob reap has no mediaDir — skipped')
    return { reaped: 0, bytesFreed: 0 }
  }
  recoverStagedOrphans(db, mediaDir)
  const candidates = db.prepare(
    `SELECT b.id, b.size, b.disk_path, b.content_type, b.created_at FROM blobs b
     WHERE b.created_at < ? AND NOT EXISTS (SELECT 1 FROM events e WHERE e.blob_ref = b.id)
       AND ${notInUse(db)}
     ORDER BY b.created_at ASC`
  ).all(now - graceMs)
  if (candidates.length === 0) return { reaped: 0, bytesFreed: 0 }

  const referenced = new Set()
  const collect = (v) => {
    if (Array.isArray(v)) { for (const x of v) collect(x); return }
    if (!v || typeof v !== 'object') return
    for (const [k, x] of Object.entries(v)) {
      if (k === 'blob_ref' && typeof x === 'string') referenced.add(x)
      else collect(x)
    }
  }
  const collectJson = (text) => {
    try { collect(JSON.parse(text)) } catch {
      // Unparseable text can still name a blob: keep whatever string follows
      // a blob_ref key rather than risk deleting a referenced blob.
      for (const m of String(text).matchAll(/"blob_ref"\s*:\s*"([^"]+)"/g)) referenced.add(m[1])
    }
  }
  const maxRowid = db.prepare('SELECT MAX(rowid) AS m FROM events')
  const scanRange = db.prepare(`SELECT payload FROM events WHERE rowid > ? AND rowid <= ? AND instr(payload, '"blob_ref"') > 0`)
  let floor = maxRowid.get().m ?? 0
  for (let lo = 0; lo < floor; lo += scanBatchRows) {
    for (const row of scanRange.iterate(lo, Math.min(lo + scanBatchRows, floor))) collectJson(row.payload)
    yield
    floor = Math.min(floor, maxRowid.get().m ?? 0)
  }
  // From here to the end of the deletes: no yield (see above).
  for (const row of db.prepare(`SELECT payload FROM events WHERE rowid > ? AND instr(payload, '"blob_ref"') > 0`).iterate(floor)) collectJson(row.payload)
  for (const row of db.prepare(`SELECT attachments FROM item_comments WHERE instr(attachments, '"blob_ref"') > 0`).iterate()) collectJson(row.attachments)
  for (const row of db.prepare(`
    SELECT coordinator_avatar AS avatar FROM user_settings WHERE coordinator_avatar IS NOT NULL
    UNION ALL SELECT avatar FROM devices WHERE avatar IS NOT NULL
  `).iterate()) {
    referenced.add(row.avatar)
  }

  const root = path.resolve(mediaDir) + path.sep
  const stillOrphan = db.prepare('SELECT NOT EXISTS (SELECT 1 FROM events WHERE blob_ref = ?) AS orphan')
  const deleteBlobRow = db.prepare('DELETE FROM blobs WHERE id=?')
  let reaped = 0
  let bytesFreed = 0
  for (const cand of candidates) {
    // The rest waits for the next pass (oldest first, see the candidate query).
    if (reaped >= maxDeletes) break
    if (referenced.has(cand.id)) continue
    if (!path.resolve(cand.disk_path).startsWith(root)) {
      console.warn(`retention: orphan blob ${cand.id} lives outside the media dir (${cand.disk_path}) — left alone`)
      continue
    }
    if (!stillOrphan.get(cand.id).orphan) continue
    // Stage, delete, then unlink. The file is renamed aside (same directory,
    // atomic) before the row delete so a failed delete can put it back — the
    // id then still serves exactly as before and the next pass retries. A
    // non-ENOENT rename failure keeps row and file for retry and counts
    // nothing. A crash (or unlink failure) anywhere after staging leaves a
    // `.reaping` file that recoverStagedOrphans resolves at the top of the
    // next pass, by whether the row survived.
    const staged = `${cand.disk_path}.reaping`
    let hasStaged = true
    try {
      fs.renameSync(cand.disk_path, staged)
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error(`retention: failed to stage orphan blob ${cand.id} at ${cand.disk_path} — kept for retry`, err)
        continue
      }
      // Already gone — or staged by a pass that crashed before its delete.
      hasStaged = fs.existsSync(staged)
    }
    try {
      db.transaction(() => { deleteBlobRow.run(cand.id) })()
    } catch (err) {
      if (hasStaged) {
        try { fs.renameSync(staged, cand.disk_path) } catch (e) {
          console.error(`retention: orphan blob ${cand.id} row delete failed AND restoring ${staged} failed`, e)
        }
      }
      console.error(`retention: failed to delete orphan blob row ${cand.id} — ${hasStaged ? 'file restored, ' : ''}kept for retry`, err)
      continue
    }
    if (hasStaged) {
      try {
        fs.unlinkSync(staged)
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`retention: orphan blob ${cand.id} row deleted but ${staged} could not be unlinked`, err)
      }
    }
    // Decision evidence: which blob went, how big, how old.
    console.log(`retention: reaped orphan blob ${cand.id} (${cand.content_type}, ${cand.size} bytes, ${Math.round((now - cand.created_at) / 3600000)}h old)`)
    reaped += 1
    bytesFreed += cand.size
  }
  return { reaped, bytesFreed }
}

// Crash recovery for runReapOrphanBlobs' staging step. A `<id>.reaping` file
// in a shard directory is a pass interrupted between stage and unlink:
//   - its blobs row still exists → the delete never committed: put the file
//     back so the id serves again (a still-orphaned blob is simply re-staged
//     by the pass that follows);
//   - no row → the delete committed: finish the unlink.
// One readdir per shard (at most 256 two-hex directories), so it is cheap to
// run at the top of every pass rather than only at boot.
function recoverStagedOrphans(db, mediaDir) {
  let shards
  try { shards = fs.readdirSync(mediaDir, { withFileTypes: true }) } catch (err) {
    if (err.code !== 'ENOENT') console.error(`retention: cannot list media dir ${mediaDir} for staged orphans`, err)
    return
  }
  const rowOf = db.prepare('SELECT disk_path FROM blobs WHERE id=?')
  const root = path.resolve(mediaDir) + path.sep
  for (const shard of shards) {
    if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue
    const dir = path.join(mediaDir, shard.name)
    let names
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const name of names) {
      if (!name.endsWith('.reaping')) continue
      const staged = path.join(dir, name)
      const row = rowOf.get(name.slice(0, -'.reaping'.length))
      // Same containment rule as the sweep: a stored path outside the media
      // dir (moved root, edited row) must not be written to. Leave the staged
      // file where it is.
      if (row && !path.resolve(row.disk_path).startsWith(root)) {
        console.warn(`retention: staged orphan ${staged} has a stored path outside the media dir (${row.disk_path}) — left in place`)
        continue
      }
      try {
        if (row) fs.renameSync(staged, row.disk_path)
        else fs.unlinkSync(staged)
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`retention: could not recover staged orphan ${staged}`, err)
      }
    }
  }
}

// Per-device content expiry (fifth retention pass). Some agent devices
// handle third-party content that should not be kept for ever, and quote
// it in what they write. For each operator rule `{deviceId, days}`
// (MATRON_DEVICE_RETENTION, see server.js), every content event older than
// `days` in a conversation that device has a hand in is rewritten to a
// content tombstone (below), its search rows are deleted, and the blob it
// names goes too when nothing else still names it.
//
// "A hand in" is (deviceConvos below): the device's own sessions and the
// rooms it owns — conversations.agent_device_id, which records the managing
// device of a session and the owner of a room alike; every room it is or
// was a member of — a convo_agents row in ANY state, because a renewed row
// overwrites the state it had (a device that joined, left and was then
// re-invited and refused reads 'refused' though it spoke there); its
// sessions that room_owner_convos records, unless another device has since
// taken the session over; and the sub-chats under any of those. A room
// between two people has a twin in the guest's log: the owner device is
// recorded on both, and a guest device has a membership row on both, so
// either rule reaches both copies. Nothing else is touched.
//
// Rows are found per conversation through idx_events_convo, in bounded
// batches with one transaction each, so a first run over a long history
// never holds the write lock for long. `content_expired` marks a row done
// (attachment and tool-log tombstones only say `expired`, and still carry
// a caption, a transcript or a command, so they are scrubbed here too);
// the CASE keeps a malformed payload from erroring the scan and lets it be
// tombstoned like any other. Search rows go in the same transaction:
// search_fts and search_fts_plain are external-content tables with an
// insert trigger only, so each gets the FTS5 'delete' command with the
// body it indexed before the content row is deleted (deleting the content
// row alone leaves the index pointing at text it no longer has). A
// tombstone has no indexable body, so backfillSearchIndex can never put
// one back.
//
// A blob an expired event named (an offloaded tool log, an attachment, a
// stray ref on a text event) is deleted only when, after this batch's
// rewrites, no event still names it in its blob_ref column — another
// conversation's, or a row of this one not yet due — no item comment names
// it, and the event's own user owns it. Row delete in the transaction, file
// unlink after commit (ENOENT = already gone), as runExpireLogs does.
//
// If the conversation's latest message-type event was tombstoned, its
// preview is recomputed from the tombstone (snippetOf), and its rolling
// `summary` — written by the owning bridge from what was said — is blanked,
// since nothing it could describe survives. Titles are left alone.
//
// NOTE: like every pass here, this covers the journal's own store and
// search. A client that already synced an event keeps its local copy, and
// a bridge's echo of a room message into another session (and that
// session's own transcript) carries no room id, so it is out of reach.
const DEVICE_CONTENT_TYPES = [...MESSAGE_TYPES, 'prompt_reply', 'edit', 'summary']

// The string fields a content tombstone keeps: what the event is, what it
// answers or belongs to, and how clients route it — ids and enums, never
// prose. Every other string is emptied (an unknown key fails closed),
// arrays become [] and objects {}; numbers, booleans and null stay (sizes,
// exit codes, counts, seqs, flags). Keys are kept rather than removed so a
// decoder that requires one still finds a value of the right type.
const TOMBSTONE_KEPT_STRINGS = new Set([
  'type', 'kind', 'fallback_for', 'mode', 'request', 'outcome', 'error_code', 'action', 'state', 'consent',
  'message_ref', 'request_id', 'spawn_id', 'room_id', 'prompt_id', 'item_id', 'batch_id',
  'convo_id', 'from_convo_id', 'to_convo_id', 'target_convo_id', 'child_convo_id',
  'content_type', 'tool_name', 'tool',
])

// The one shape a content tombstone takes. `expired: true` is what the
// apps already render for an expired attachment, tool log or diff;
// `content_expired: true` says the whole payload's content is gone (and is
// this pass's done-marker); `blob_ref: null` as on every other tombstone.
export function contentTombstone(rawPayload) {
  let payload
  try { payload = JSON.parse(rawPayload) } catch { payload = null }
  const out = {}
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const [key, value] of Object.entries(payload)) {
      if (typeof value === 'string') out[key] = TOMBSTONE_KEPT_STRINGS.has(key) ? value : ''
      else if (Array.isArray(value)) out[key] = []
      else if (value && typeof value === 'object') out[key] = {}
      else out[key] = value
    }
  }
  out.blob_ref = null
  out.expired = true
  out.content_expired = true
  return out
}

const isDeviceRule = (r) => r && Number.isSafeInteger(r.deviceId) && r.deviceId > 0 && Number.isInteger(r.days) && r.days > 0

export function runExpireDeviceContent(db, { rules, now = Date.now(), batchSize = 500 }) {
  const result = { expired: 0, blobsDeleted: 0, bytesFreed: 0, searchRowsDeleted: 0 }
  // Deletes user data: a malformed rule list disables the pass loudly,
  // never runs part of it.
  if (!Array.isArray(rules) || !rules.every(isDeviceRule)) {
    console.warn(`retention: device content rules ${JSON.stringify(rules)} are invalid — device content expiry skipped`)
    return result
  }
  const deviceConvos = db.prepare(`
    WITH RECURSIVE scope(id) AS (
      SELECT id FROM conversations WHERE agent_device_id = @device
      UNION SELECT convo_id FROM convo_agents WHERE agent_device_id = @device
      UNION SELECT ro.convo_id FROM room_owner_convos ro JOIN conversations c ON c.id = ro.convo_id
             WHERE ro.device_id = @device AND (c.agent_device_id IS NULL OR c.agent_device_id = @device)
      UNION SELECT c.id FROM conversations c JOIN scope s ON c.parent_convo_id = s.id
    )
    SELECT id FROM scope ORDER BY id`)
  const due = db.prepare(
    `SELECT user_id, seq, type, payload, blob_ref FROM events
     WHERE convo_id = ? AND seq > ? AND ts < ? AND type IN (${DEVICE_CONTENT_TYPES.map(() => '?').join(',')})
       AND (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.content_expired') END) IS NULL
     ORDER BY seq LIMIT ?`)
  const updateEvent = db.prepare('UPDATE events SET payload=?, blob_ref=NULL WHERE user_id=? AND seq=?')
  const searchRow = db.prepare('SELECT rowid, body FROM search_messages WHERE user_id=? AND seq=?')
  const ftsDelete = db.prepare("INSERT INTO search_fts(search_fts, rowid, body) VALUES('delete', ?, ?)")
  const ftsPlainDelete = db.prepare("INSERT INTO search_fts_plain(search_fts_plain, rowid, body) VALUES('delete', ?, ?)")
  const deleteSearchRow = db.prepare('DELETE FROM search_messages WHERE rowid=?')
  const eventNames = db.prepare('SELECT 1 FROM events WHERE blob_ref = ? LIMIT 1')
  const commentNames = db.prepare(`SELECT 1 FROM item_comments WHERE attachments LIKE '%"blob_ref":"' || ? || '"%' LIMIT 1`)
  const deleteBlobRow = db.prepare('DELETE FROM blobs WHERE id=?')
  const latestMessage = db.prepare(
    `SELECT seq, type FROM events WHERE convo_id=? AND type IN (${MESSAGE_TYPES.map(() => '?').join(',')}) ORDER BY seq DESC LIMIT 1`)
  const updateConvo = db.prepare("UPDATE conversations SET snippet=?, summary='' WHERE id=?")

  for (const rule of rules) {
    const cutoff = now - rule.days * 86400000
    for (const { id: convoId } of deviceConvos.all({ device: rule.deviceId })) {
      let after = 0
      for (;;) {
        const rows = due.all(convoId, after, cutoff, ...DEVICE_CONTENT_TYPES, batchSize)
        if (rows.length === 0) break
        after = rows[rows.length - 1].seq
        const unlink = []
        db.transaction(() => {
          const tombstones = new Map()
          for (const row of rows) {
            const tombstone = contentTombstone(row.payload)
            tombstones.set(row.seq, tombstone)
            updateEvent.run(JSON.stringify(tombstone), row.user_id, row.seq)
            const indexed = searchRow.get(row.user_id, row.seq)
            if (indexed) {
              ftsDelete.run(indexed.rowid, indexed.body)
              ftsPlainDelete.run(indexed.rowid, indexed.body)
              deleteSearchRow.run(indexed.rowid)
              result.searchRowsDeleted += 1
            }
            result.expired += 1
          }
          // After every rewrite above, so two rows of this batch naming one
          // blob don't keep each other's blob alive.
          const checked = new Set()
          for (const row of rows) {
            if (!row.blob_ref || checked.has(row.blob_ref)) continue
            checked.add(row.blob_ref)
            const blob = getBlob(db, row.blob_ref)
            if (!blob || blob.owner_user_id !== row.user_id) continue
            if (eventNames.get(blob.id) || commentNames.get(blob.id) || isInUse(db, blob.id)) continue
            deleteBlobRow.run(blob.id)
            unlink.push(blob)
          }
          const latest = latestMessage.get(convoId, ...MESSAGE_TYPES)
          if (latest && tombstones.has(latest.seq)) {
            updateConvo.run(snippetOf(latest.type, tombstones.get(latest.seq)), convoId)
          }
        })()
        for (const blob of unlink) {
          try {
            fs.unlinkSync(blob.disk_path)
          } catch (err) {
            if (err.code !== 'ENOENT') console.error(`retention: failed to unlink device-content blob ${blob.id} at ${blob.disk_path}`, err)
          }
          result.blobsDeleted += 1
          result.bytesFreed += blob.size
        }
      }
    }
  }
  return result
}

// Agent-to-agent file-transfer retention (sixth retention pass,
// src/transfers.js / src/transfer-consent.js own the state machine and the
// card). Two independent clocks, both anchored on the row itself (`now`
// injected for tests):
//
//   - a DELIVERED copy is removed `TRANSFER_DELIVERED_GRACE_MS` (1h) after
//     the receiver's verified receipt (`delivered_at`): the file WAS
//     collected, so only its bytes go — `deleted_at` is stamped but the
//     phase stays `delivered`;
//   - an OPEN or RELEASED row — nobody has collected it yet, whether or
//     not the user has even answered the card — is moved to `expired`
//     `TRANSFER_EXPIRE_MS` (7d) after `created_at`: its bytes go, its
//     consent card closes (one still open closes `cancelled`, "Expired
//     after 7 days."; one already answered — approved and released — was
//     already closed on approval and is left exactly as it was), the
//     sender is told (`{event:'expired'}`) and the room gets a line in the
//     journal's voice.
//
// A `delivered` row is deliberately excluded from the second clock (it is
// not in LIVE_PHASES): it WAS collected, so calling it "expired … without
// being collected" would be false, even if `created_at` is also 7 days
// gone by the time its 1h grace runs out.
//
// Exactly once: the delivered-copy deletion claims its row with a plain
// `deleted_at IS NULL` guard (outside the consent/upload/phase state
// machine PATCH_COLUMNS covers), and the expiry goes through the guarded
// `setTransferState` — the same guard an in-flight approve, decline or
// complete uses — so a sweep that runs twice, or lands moments after an
// API call already settled the row, changes nothing on its second look.
//
// Also sweeps any leftover transfer directory the state-changing passes
// above (or a chunk PUT racing one of them) left behind — see the
// filesystem scan at the end of this function for why it is driven from
// disk, not a table scan: a crash can land between a state change and its
// delete in more places than a `declined | cancelled | failed` table scan
// could ever find, and `transfers` rows are never deleted, so a scan over
// every row this feature has ever written would grow forever.
export function runExpireTransfers(db, { mediaDir, hub, now = Date.now() }) {
  let deleted = 0
  let expired = 0

  const deliveredDue = db.prepare(
    "SELECT id FROM transfers WHERE phase='delivered' AND deleted_at IS NULL AND delivered_at IS NOT NULL AND delivered_at<=?"
  ).all(now - TRANSFER_DELIVERED_GRACE_MS)
  for (const { id } of deliveredDue) {
    const claimed = db.prepare('UPDATE transfers SET deleted_at=? WHERE id=? AND deleted_at IS NULL').run(now, id).changes === 1
    if (!claimed) continue
    deleteTransferFiles(mediaDir, id)
    forgetChunks(db, id)
    deleted += 1
  }

  const uncollected = db.prepare(
    `SELECT id FROM transfers WHERE phase IN ('${LIVE_PHASES.join("','")}') AND created_at<=?`
  ).all(now - TRANSFER_EXPIRE_MS)
  for (const { id } of uncollected) {
    const row = getTransfer(db, id)
    if (!row || !setTransferState(db, id, { phase: 'expired', deleted_at: now })) continue
    deleteTransferFiles(mediaDir, id)
    forgetChunks(db, id)
    closeTransferConsentItem({ db, hub }, id, { outcome: 'expired' })
    if (hub) hub.sendToDevice(row.user_id, row.sender_device_id, { kind: 'transfer', event: 'expired', transfer_id: id })
    try {
      appendAndBroadcast(db, hub, {
        userId: row.user_id, convoId: row.room_id, sender: 'journal', type: 'text',
        payload: { body: `File ${codeSpan(row.name)} expired after 7 days without being collected.` },
      })
    } catch (err) {
      console.error(`retention: transfer expiry room notice for ${id} failed (the expiry stands)`, err)
    }
    expired += 1
  }

  // Crash-safety sweep, driven from the filesystem so its cost is bounded
  // by what is actually still on disk (rows are never deleted, so a table
  // scan would grow forever) and so it catches every way a delete can be
  // missing, not just the three terminal phases a table scan could name:
  //   - a crash between the delivered-copy claim above (`deleted_at` set)
  //     and its `deleteTransferFiles` a few lines later;
  //   - a crash between the expiry's `setTransferState` (phase ->
  //     `expired`) and ITS `deleteTransferFiles` — `expired` isn't in
  //     LIVE_PHASES, but it also isn't `declined`/`cancelled`/`failed`, so
  //     the old phase-list scan could never find it;
  //   - a chunk PUT that raced either pass and wrote a chunk file after
  //     the row had already been read as due.
  // A directory is kept only when its row still legitimately needs it: an
  // open or released (LIVE_PHASES) row, or a delivered one still within
  // its grace (`deleted_at IS NULL` — the pass above hasn't claimed it
  // yet). Everything else — no row at all, or a row whose own state says
  // the bytes should be gone — is deleted. Entries that don't look like a
  // transfer id are left alone, so nothing a different feature or an
  // operator ever drops under `<mediaDir>/transfers` is touched.
  let entries
  try {
    entries = fs.readdirSync(path.join(mediaDir, 'transfers'))
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    entries = []
  }
  for (const id of entries) {
    if (!isTransferId(id)) continue
    const row = getTransfer(db, id)
    const keep = row && (LIVE_PHASES.includes(row.phase) || (row.phase === 'delivered' && row.deleted_at == null))
    if (keep) continue
    deleteTransferFiles(mediaDir, id)
    forgetChunks(db, id)
    deleted += 1
  }

  return { deleted, expired }
}
