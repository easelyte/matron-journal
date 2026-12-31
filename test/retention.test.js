import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { openDb, getBlob, insertBlob } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append, markRead } from '../src/journal.js'
import { drainSync, runOffload, runExpireLogs, runReapMedia, reapMediaPass, commentsByBlob, runExpireVoiceNotes, runExpireDeviceContent, contentTombstone } from '../src/retention.js'
import { resolveReapPcts, resolveDeviceRetention } from '../src/server.js'
import { searchMessages, searchRecent, backfillSearchIndex } from '../src/search.js'
import { writeBlobSync, resolveMediaDir } from '../src/media.js'
import { createItem, addComment, setAttachmentTranscript, finishAttachmentTranscript, listComments } from '../src/items.js'
import { setCoordinatorAvatar } from '../src/settings.js'

function tmpMediaDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'matron-retention-'))
}

async function setup() {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id })
  return { db, alice }
}

function backdate(db, seq, userId, daysAgo) {
  const ts = Date.now() - daysAgo * 86400000
  db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(ts, userId, seq)
  return ts
}

test('runOffload moves an old tool_output payload to a blob, leaves {type,snippet,blob_ref}, is idempotent on re-run', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const payload = { snippet: 'ran tests', truncated: true, tool_name: 'bash', output: 'x'.repeat(5000) }
  const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload })
  backdate(db, r.seq, alice.id, 40) // 40 days old, past the 30-day default window

  const result = runOffload(db, { days: 30, mediaDir })
  assert.equal(result.offloaded, 1)

  const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  assert.ok(row.blob_ref)
  const stored = JSON.parse(row.payload)
  assert.deepEqual(Object.keys(stored).sort(), ['blob_ref', 'snippet', 'type'])
  assert.equal(stored.type, 'tool_output')
  assert.equal(stored.blob_ref, row.blob_ref)

  const blob = getBlob(db, row.blob_ref)
  assert.ok(blob)
  assert.equal(blob.owner_user_id, alice.id)
  assert.equal(blob.content_type, 'application/json')
  const onDisk = JSON.parse(fs.readFileSync(blob.disk_path, 'utf8'))
  assert.deepEqual(onDisk, payload)

  // second run: no-op (idempotent) — the row is already offloaded (blob_ref set)
  const again = runOffload(db, { days: 30, mediaDir })
  assert.equal(again.offloaded, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM blobs').get().n, 1)
  const rowAfter = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  assert.deepEqual(rowAfter, row)
})

test('runOffload skips tool_output events within the retention window', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: 'recent' } })
  backdate(db, r.seq, alice.id, 5) // only 5 days old
  const result = runOffload(db, { days: 30, mediaDir })
  assert.equal(result.offloaded, 0)
  const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  assert.equal(row.blob_ref, null)
})

test('runOffload never touches non-tool_output types, even when old', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'text', payload: { body: 'old message' } })
  backdate(db, r.seq, alice.id, 400)
  const result = runOffload(db, { days: 30, mediaDir })
  assert.equal(result.offloaded, 0)
  const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  assert.equal(row.blob_ref, null)
  assert.equal(JSON.parse(row.payload).body, 'old message')
})

test('runOffload does not double-process a row whose payload already looks offloaded (defensive idempotency)', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: 'weird' } })
  backdate(db, r.seq, alice.id, 90)
  // Simulate a row whose payload already has the offloaded shape but whose
  // blob_ref column was never set (hand-edited row / hypothetical bug
  // elsewhere) — offload must not create a second, orphaned blob for it.
  db.prepare('UPDATE events SET payload=? WHERE user_id=? AND seq=?')
    .run(JSON.stringify({ type: 'tool_output', snippet: 'weird', blob_ref: 'deadbeef' }), alice.id, r.seq)

  const result = runOffload(db, { days: 30, mediaDir })
  assert.equal(result.offloaded, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM blobs').get().n, 0, 'a second blob was created for an already-offloaded-shaped payload')
})

test('server.js retention: runs at boot, offloads old tool_output rows, retrievable via GET /media', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-retention-boot-'))
  const dbPath = path.join(dir, 'test.db')
  const preDb = openDb(dbPath)
  const alice = await createUser(preDb, 'alice', 'pw')
  upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
  const payload = { snippet: 'boot offload', body: 'x'.repeat(200) }
  const r = append(preDb, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload })
  preDb.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 40 * 86400000, alice.id, r.seq)
  preDb.close()

  const s = await startTestServer({ dbPath, retentionDays: 30 })
  t.after(() => s.close())
  const row = s.db.prepare('SELECT payload, blob_ref FROM events WHERE seq=?').get(r.seq)
  assert.ok(row.blob_ref, 'boot-time retention run did not offload the old row')
  assert.deepEqual(JSON.parse(row.payload), { type: 'tool_output', snippet: 'boot offload', blob_ref: row.blob_ref })

  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'x' } })
  const dl = await fetch(s.base + `/media/${row.blob_ref}`, { headers: { authorization: `Bearer ${login.json.token}` } })
  assert.equal(dl.status, 200)
  assert.equal(dl.headers.get('content-type'), 'application/json')
  const fetched = JSON.parse(await dl.text())
  assert.deepEqual(fetched, payload)
})

test('MATRON_RETENTION_DAYS=0 (retentionDays: 0) disables retention — no offload at boot', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-retention-disabled-'))
  const dbPath = path.join(dir, 'test.db')
  const preDb = openDb(dbPath)
  const alice = await createUser(preDb, 'alice', 'pw')
  upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
  const r = append(preDb, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: 'x' } })
  preDb.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 400 * 86400000, alice.id, r.seq)
  preDb.close()

  const s = await startTestServer({ dbPath, retentionDays: 0 })
  t.after(() => s.close())
  const row = s.db.prepare('SELECT blob_ref FROM events WHERE seq=?').get(r.seq)
  assert.equal(row.blob_ref, null)
})

test('an invalid retentionDays override (negative/non-integer) disables retention — it must NOT compute a future cutoff and offload everything', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  for (const badDays of [-5, 1.5, 'abc']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-retention-badopt-'))
    const dbPath = path.join(dir, 'test.db')
    const preDb = openDb(dbPath)
    const alice = await createUser(preDb, 'alice', 'pw')
    upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
    // A RECENT row: with days=-5 the cutoff lands 5 days in the future, so a
    // buggy pass-through would offload even this brand-new payload.
    const r = append(preDb, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: 'fresh' } })
    preDb.close()

    const mute = t.mock.method(console, 'warn', () => {}) // expected one disabled-log line; keep output clean
    const s = await startTestServer({ dbPath, retentionDays: badDays })
    const row = s.db.prepare('SELECT blob_ref FROM events WHERE seq=?').get(r.seq)
    await s.close()
    mute.mock.restore()
    assert.equal(row.blob_ref, null, `retentionDays=${JSON.stringify(badDays)} must disable retention, not offload`)
  }
})

test('default retention (no override, no env) is enabled at 30 days', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-retention-default-'))
  const dbPath = path.join(dir, 'test.db')
  const preDb = openDb(dbPath)
  const alice = await createUser(preDb, 'alice', 'pw')
  upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
  const r = append(preDb, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: 'x' } })
  preDb.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 40 * 86400000, alice.id, r.seq)
  preDb.close()

  delete process.env.MATRON_RETENTION_DAYS
  const s = await startTestServer({ dbPath })
  t.after(() => s.close())
  const row = s.db.prepare('SELECT blob_ref FROM events WHERE seq=?').get(r.seq)
  assert.ok(row.blob_ref, 'default (unset env) retention did not offload a 40-day-old row against the 30-day default')
})

// helper: append a finalized live-log tool_output event whose blob exists on disk
function seedLiveLog(db, mediaDir, { userId, convoId, ts, content = 'full log bytes' }) {
  const blob = writeBlobSync(mediaDir, Buffer.from(content, 'utf8'))
  insertBlob(db, { id: blob.id, ownerUserId: userId, contentType: 'text/plain', size: blob.size, sha256: blob.sha256, diskPath: blob.diskPath })
  const payload = { message_ref: 'tu-x', command: 'make', exit_code: 0, denied: false, truncated: false, snippet: 'tail', blob_ref: blob.id, live_log: true }
  const r = append(db, { userId, convoId, sender: 'agent:box-2', type: 'tool_output', payload, blobRef: blob.id })
  db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(ts, userId, r.seq)
  return { blob, seq: r.seq }
}

test('runExpireLogs deletes old live_log blobs, rewrites payload, NULLs the column', async () => {
  const { db, alice } = await setup()
  const userId = alice.id
  const convoId = 'c1'
  const mediaDir = tmpMediaDir()
  const old = seedLiveLog(db, mediaDir, { userId, convoId, ts: Date.now() - 48 * 3600000 })
  const fresh = seedLiveLog(db, mediaDir, { userId, convoId, ts: Date.now() - 1 * 3600000 })

  const r = runExpireLogs(db, { hours: 24, mediaDir })
  assert.equal(r.expired, 1)

  const oldRow = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(userId, old.seq)
  assert.equal(oldRow.blob_ref, null)
  const p = JSON.parse(oldRow.payload)
  assert.deepEqual(p, {
    message_ref: 'tu-x', command: 'make', exit_code: 0, denied: false,
    truncated: false, live_log: true, expired: true, blob_ref: null,
  }) // snippet and blob_expired keys gone, everything else carried verbatim
  assert.equal(getBlob(db, old.blob.id), undefined)
  assert.equal(fs.existsSync(old.blob.diskPath), false)

  // the fresh one is untouched
  const freshRow = db.prepare('SELECT blob_ref FROM events WHERE user_id=? AND seq=?').get(userId, fresh.seq)
  assert.equal(freshRow.blob_ref, fresh.blob.id)
  assert.equal(fs.existsSync(fresh.blob.diskPath), true)

  // idempotent: second run finds nothing
  assert.equal(runExpireLogs(db, { hours: 24, mediaDir }).expired, 0)
})

test('runOffload skips expired tombstones (no pointless re-blob at 30d)', async () => {
  const { db, alice } = await setup()
  const userId = alice.id
  const convoId = 'c1'
  const mediaDir = tmpMediaDir()
  const old = seedLiveLog(db, mediaDir, { userId, convoId, ts: Date.now() - 40 * 86400000 })
  runExpireLogs(db, { hours: 24, mediaDir })
  const r = runOffload(db, { days: 30, mediaDir })
  assert.equal(r.offloaded, 0)
  const row = db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(userId, old.seq)
  assert.equal(JSON.parse(row.payload).expired, true) // untouched tombstone
})

test('runOffload skips a pre-upgrade blob_expired payload (disabled-TTL window where the row is already snippet-purged but not yet migrated)', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const payload = {
    message_ref: 'tu-pre', command: 'npm ci', exit_code: 1, denied: false,
    truncated: false, snippet: 'old tail', blob_ref: null, blob_expired: true, live_log: true,
  }
  const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-2', type: 'tool_output', payload })
  backdate(db, r.seq, alice.id, 40) // past the 30-day offload window

  const before = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  const result = runOffload(db, { days: 30, mediaDir })
  assert.equal(result.offloaded, 0)
  const after = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  assert.deepEqual(after, before, 'blob_expired payload must be left untouched by offload')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM blobs').get().n, 0)
})

test('runOffload skips an inline live_log row (blob_ref column NULL, never offloaded) — live_log rows are governed solely by the TTL pass; runExpireLogs then tombstones it', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // Simulates an empty-output finalize / failed media upload: a live_log
  // payload that landed inline (blob_ref column NULL) and, via a disabled
  // TTL window or a long outage, reached the 30-day offload cutoff without
  // ever being tombstoned. Offload must not re-blob it (that would strand
  // the snippet in a permanent blob and drop the live_log key, exempting
  // the row from runExpireLogs forever) — only runExpireLogs may touch it.
  const payload = {
    message_ref: 'tu-inline', command: 'echo hi', exit_code: 0, denied: false,
    truncated: false, snippet: '', blob_ref: null, live_log: true,
  }
  const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-2', type: 'tool_output', payload })
  backdate(db, r.seq, alice.id, 40) // past the 30-day offload window

  const before = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  const offloadResult = runOffload(db, { days: 30, mediaDir })
  assert.equal(offloadResult.offloaded, 0)
  const after = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  assert.deepEqual(after, before, 'inline live_log payload must be left untouched by offload')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM blobs').get().n, 0)

  const expireResult = runExpireLogs(db, { hours: 24, mediaDir })
  assert.equal(expireResult.expired, 1, 'runExpireLogs must still be able to tombstone the row offload skipped')
  const tombstoned = JSON.parse(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq).payload)
  assert.equal(tombstoned.expired, true)
  assert.equal(tombstoned.blob_ref, null)
})

test('runExpireLogs tombstones a pre-upgrade blob_expired row (snippet purged, no blob to delete)', async () => {
  const { db, alice } = await setup()
  const payload = {
    message_ref: 'tu-pre', command: 'npm ci', exit_code: 1, denied: false,
    truncated: false, snippet: 'old tail', blob_ref: null, blob_expired: true, live_log: true,
  }
  const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-2', type: 'tool_output', payload })
  db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 48 * 3600000, alice.id, r.seq)

  assert.equal(runExpireLogs(db, { hours: 24, mediaDir: tmpMediaDir() }).expired, 1)
  const row = db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, r.seq)
  assert.deepEqual(JSON.parse(row.payload), {
    message_ref: 'tu-pre', command: 'npm ci', exit_code: 1, denied: false,
    truncated: false, live_log: true, expired: true, blob_ref: null,
  })
})

test('runExpireLogs scrubs the convo preview when the purged event is the latest', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  seedLiveLog(db, mediaDir, { userId: alice.id, convoId: 'c1', ts: Date.now() - 48 * 3600000 })
  assert.equal(db.prepare('SELECT snippet FROM conversations WHERE id=?').get('c1').snippet, 'tail')

  runExpireLogs(db, { hours: 24, mediaDir })
  assert.equal(db.prepare('SELECT snippet FROM conversations WHERE id=?').get('c1').snippet, '$ make')
})

test('runExpireLogs leaves the convo preview alone when a newer message exists', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  seedLiveLog(db, mediaDir, { userId: alice.id, convoId: 'c1', ts: Date.now() - 48 * 3600000 })
  append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'text', payload: { body: 'newer message' } })

  runExpireLogs(db, { hours: 24, mediaDir })
  assert.equal(db.prepare('SELECT snippet FROM conversations WHERE id=?').get('c1').snippet, 'newer message')
})

test('runExpireLogs scrubs the preview even when a read_marker bumped last_seq after the purged event (read_marker never owns the preview)', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  seedLiveLog(db, mediaDir, { userId: alice.id, convoId: 'c1', ts: Date.now() - 48 * 3600000 })
  // markRead appends a read_marker event, which bumps conversations.last_seq
  // but is not a MESSAGE_TYPES type, so it never writes conversations.snippet.
  // A last_seq-based ownership check would wrongly see the purged tool_output
  // as "not latest" and skip the scrub, leaving the purged snippet forever.
  markRead(db, alice.id, 'c1', null, 'user:alice')

  runExpireLogs(db, { hours: 24, mediaDir })
  assert.equal(db.prepare('SELECT snippet FROM conversations WHERE id=?').get('c1').snippet, '$ make')
})

test('runExpireLogs never touches offload-created blobs (no live_log flag)', async () => {
  const { db, alice } = await setup()
  const userId = alice.id
  const convoId = 'c1'
  const mediaDir = tmpMediaDir()
  // an inline tool_output old enough for offload, which creates a NON-live_log blob
  const r0 = append(db, { userId, convoId, sender: 'agent:box-2', type: 'tool_output', payload: { snippet: 'big', body: 'B'.repeat(500) } })
  db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 40 * 86400000, userId, r0.seq)
  runOffload(db, { days: 30, mediaDir })
  assert.equal(runExpireLogs(db, { hours: 24, mediaDir }).expired, 0)
})

test('MATRON_TOOL_LOG_TTL_HOURS=0 (toolLogTtlHours: 0) disables the TTL pass — an old live_log row is not tombstoned at boot', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-ttl-disabled-'))
  const dbPath = path.join(dir, 'test.db')
  const mediaDir = resolveMediaDir(dbPath)
  const preDb = openDb(dbPath)
  const alice = await createUser(preDb, 'alice', 'pw')
  upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
  const seeded = seedLiveLog(preDb, mediaDir, { userId: alice.id, convoId: 'c1', ts: Date.now() - 48 * 3600000 })
  preDb.close()

  const s = await startTestServer({ dbPath, toolLogTtlHours: 0 })
  t.after(() => s.close())
  const row = s.db.prepare('SELECT payload, blob_ref FROM events WHERE seq=?').get(seeded.seq)
  assert.equal(row.blob_ref, seeded.blob.id, 'TTL disabled must not tombstone the row')
  assert.equal(JSON.parse(row.payload).expired, undefined)
})

test('an invalid toolLogTtlHours override (negative/non-integer) disables the TTL pass — it must NOT compute a future cutoff and tombstone everything', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  for (const badHours of [-5, 1.5, 'abc']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-ttl-badopt-'))
    const dbPath = path.join(dir, 'test.db')
    const mediaDir = resolveMediaDir(dbPath)
    const preDb = openDb(dbPath)
    const alice = await createUser(preDb, 'alice', 'pw')
    upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
    // A RECENT row: with hours=-5 the cutoff lands 5 hours in the future, so
    // a buggy pass-through would tombstone even this brand-new payload.
    const seeded = seedLiveLog(preDb, mediaDir, { userId: alice.id, convoId: 'c1', ts: Date.now() })
    preDb.close()

    const mute = t.mock.method(console, 'warn', () => {}) // expected one disabled-log line; keep output clean
    const s = await startTestServer({ dbPath, toolLogTtlHours: badHours })
    const row = s.db.prepare('SELECT payload, blob_ref FROM events WHERE seq=?').get(seeded.seq)
    await s.close()
    mute.mock.restore()
    assert.equal(row.blob_ref, seeded.blob.id, `toolLogTtlHours=${JSON.stringify(badHours)} must disable the TTL pass, not tombstone`)
    assert.equal(JSON.parse(row.payload).expired, undefined)
  }
})

test('default TTL (no override, no env) is enabled at 24h — an old live_log row IS tombstoned at boot', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-ttl-default-'))
  const dbPath = path.join(dir, 'test.db')
  const mediaDir = resolveMediaDir(dbPath)
  const preDb = openDb(dbPath)
  const alice = await createUser(preDb, 'alice', 'pw')
  upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
  const seeded = seedLiveLog(preDb, mediaDir, { userId: alice.id, convoId: 'c1', ts: Date.now() - 48 * 3600000 })
  preDb.close()

  delete process.env.MATRON_TOOL_LOG_TTL_HOURS
  const s = await startTestServer({ dbPath })
  t.after(() => s.close())
  const row = s.db.prepare('SELECT payload, blob_ref FROM events WHERE seq=?').get(seeded.seq)
  assert.equal(row.blob_ref, null, 'default (unset env) TTL did not tombstone a 48h-old row against the 24h default')
  assert.equal(JSON.parse(row.payload).expired, true)
})

// ---------------------------------------------------------------------------
// runReapMedia — quota-pressure attachment reaper
// ---------------------------------------------------------------------------

// Writes bytes to a fresh blob file under mediaDir and inserts its blobs
// row — the disk + row half of every reap fixture. seedAttachment layers a
// referencing event on top; reapFixture's blob B stays here, never attached
// to any event.
function seedBlob(db, mediaDir, { userId, bytes, contentType = 'application/pdf', fill = 1 }) {
  const blob = writeBlobSync(mediaDir, Buffer.alloc(bytes, fill))
  insertBlob(db, {
    id: blob.id, ownerUserId: userId, contentType,
    size: blob.size, sha256: blob.sha256, diskPath: blob.diskPath,
  })
  return blob
}

// Seeds a real blob on disk + its blobs row + a file/image event referencing
// it (both events.blob_ref and payload.blob_ref, mirroring ws.js sends).
function seedAttachment(db, mediaDir, { userId, convoId = 'c1', type = 'file', name = 'doc.pdf', bytes = 100, daysAgo = 0, caption }) {
  const blob = seedBlob(db, mediaDir, { userId, bytes, contentType: 'application/pdf' })
  const payload = { blob_ref: blob.id, name, content_type: 'application/pdf', size: bytes }
  if (caption) payload.caption = caption
  const r = append(db, { userId, convoId, sender: 'user:alice', type, payload, blobRef: blob.id })
  if (daysAgo) backdate(db, r.seq, userId, daysAgo)
  return { blob, seq: r.seq }
}

// Shared base for tests that need real quota pressure without hand-tuning
// four attachments: one user, a media dir, and blob A (a 500-byte image
// event — a genuine reap candidate) sized against quota=1000/highPct=50/
// lowPct=10 so reaping A alone clears the high-water mark back under
// target. Callers add more blobs (e.g. a comment-only B) before calling
// runReapMedia(db, { quotaBytes: quota, highPct: 50, lowPct: 10 }).
async function reapFixture() {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const a = seedAttachment(db, mediaDir, { userId: alice.id, type: 'image', bytes: 500, daysAgo: 10 })
  const b = seedBlob(db, mediaDir, { userId: alice.id, bytes: 50, contentType: 'image/png', fill: 3 })
  return { db, alice, mediaDir, blobA: a.blob.id, blobB: b.id, quota: 1000 }
}

test('runReapMedia is a no-op below the high-water mark', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const a = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 400, daysAgo: 100 })
  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 0, bytesFreed: 0 })
  assert.ok(getBlob(db, a.blob.id))
  assert.ok(fs.existsSync(a.blob.diskPath))
})

test('runReapMedia reaps oldest attachments down to the low-water mark, tombstones their events, and is idempotent', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // 4 x 300 = 1200 used, quota 1000 -> over the 900 high-water mark.
  // Oldest two must go (1200 -> 900 -> 600 <= 700 target); newest two survive.
  const oldest = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 40, caption: 'q3 report' })
  const older = seedAttachment(db, mediaDir, { userId: alice.id, type: 'image', bytes: 300, daysAgo: 30 })
  const newer = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 20 })
  const newest = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 10 })

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 2, bytesFreed: 600 })

  for (const gone of [oldest, older]) {
    assert.equal(getBlob(db, gone.blob.id), undefined, 'reaped blob row must be deleted')
    assert.equal(fs.existsSync(gone.blob.diskPath), false, 'reaped blob file must be unlinked')
    const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, gone.seq)
    assert.equal(row.blob_ref, null)
    const p = JSON.parse(row.payload)
    assert.equal(p.expired, true)
    assert.equal(p.blob_ref, null)
    assert.equal(p.name, 'doc.pdf', 'tombstone must keep the display name')
    assert.equal(p.size, 300, 'tombstone must keep the size')
  }
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, oldest.seq).payload).caption,
    'q3 report', 'tombstone must keep the caption')
  for (const kept of [newer, newest]) {
    assert.ok(getBlob(db, kept.blob.id), 'newer attachment must survive')
    assert.ok(fs.existsSync(kept.blob.diskPath))
  }

  const again = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(again, { reaped: 0, bytesFreed: 0 }, 'second run under the high-water mark must be a no-op')
})

// Shared setup for the tool_output-vs-attachment tests: an offloaded
// tool_output blob of `toolBytes` plus attachments.
function seedToolBlob(db, mediaDir, { userId, bytes, daysAgo }) {
  const toolBlob = writeBlobSync(mediaDir, Buffer.alloc(bytes, 2))
  insertBlob(db, {
    id: toolBlob.id, ownerUserId: userId, contentType: 'application/json',
    size: toolBlob.size, sha256: toolBlob.sha256, diskPath: toolBlob.diskPath,
  })
  const r = append(db, {
    userId, convoId: 'c1', sender: 'agent:a', type: 'tool_output',
    payload: { type: 'tool_output', snippet: 'ran tests', blob_ref: toolBlob.id }, blobRef: toolBlob.id,
  })
  backdate(db, r.seq, userId, daysAgo)
  return { blob: toolBlob, seq: r.seq }
}

test('runReapMedia keeps a journal-transcribed voice note\'s words, stamped, and never carries a payload-supplied transcript_by', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const voice = (transcript, extra = {}) => {
    const blob = seedBlob(db, mediaDir, { userId: alice.id, bytes: 400, contentType: 'audio/mp4' })
    if (transcript) db.prepare("UPDATE blobs SET transcript_status='done', transcript=?, transcribed_at=? WHERE id=?").run(transcript, Date.now(), blob.id)
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'file', payload: { blob_ref: blob.id, name: 'V.m4a', content_type: 'audio/mp4', size: 400, ...extra }, blobRef: blob.id })
    backdate(db, r.seq, alice.id, 50)
    return r.seq
  }
  const heard = voice('what the user said', { transcript_by: 'journal' })
  const local = voice(null, { transcript_by: 'journal', transcript: 'client text' })
  seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 1 })
  runReapMedia(db, { quotaBytes: 1000, highPct: 50, lowPct: 10 })
  const a = JSON.parse(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, heard).payload)
  assert.equal(a.expired, true)
  assert.equal(a.transcript, 'what the user said')
  assert.equal(a.transcript_by, 'journal')
  const b = JSON.parse(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, local).payload)
  assert.equal(b.expired, true)
  assert.equal(b.transcript, 'client text')
  assert.equal(b.transcript_by, undefined)
})

test('runReapMedia never reaps a tool_output blob, even when it is the oldest', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // Tool blob (100, oldest) + two attachments (500 each). used = 1100 >= 900
  // high water; un-reapable floor is only 100, so reaping proceeds — and must
  // take the oldest ATTACHMENT, never the older tool blob. One reap gets to
  // 600 <= 700 target.
  const tool = seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 100, daysAgo: 90 })
  const fileA = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 500, daysAgo: 40 })
  const fileB = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 500, daysAgo: 10 })

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 500 })
  assert.ok(getBlob(db, tool.blob.id), 'tool_output blob must survive quota pressure')
  assert.ok(fs.existsSync(tool.blob.diskPath))
  assert.equal(getBlob(db, fileA.blob.id), undefined, 'oldest attachment must be the one reaped')
  assert.ok(getBlob(db, fileB.blob.id))
})

test('runReapMedia keeps a Coordinator avatar under quota pressure', async (t) => {
  for (const reference of ['standalone', 'chat attachment', 'item attachment']) {
    await t.test(reference, async (st) => {
      const { db, alice } = await setup()
      const mediaDir = tmpMediaDir()
      st.after(() => {
        db.close()
        fs.rmSync(mediaDir, { recursive: true, force: true })
      })
      const avatar = seedBlob(db, mediaDir, { userId: alice.id, bytes: 500, contentType: 'image/png' })
      db.prepare('UPDATE blobs SET created_at=? WHERE id=?').run(Date.now() - 10 * 86400000, avatar.id)
      setCoordinatorAvatar(db, alice.id, avatar.id)
      const attachment = { blob_ref: avatar.id, mime: 'image/png', name: 'avatar.png', size: avatar.size }
      if (reference === 'chat attachment') {
        const row = append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'image', payload: attachment, blobRef: avatar.id })
        backdate(db, row.seq, alice.id, 10)
      }
      if (reference === 'item attachment') {
        const { item } = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'user' })
        const { comment } = addComment(db, { userId: alice.id, itemId: item.id, author: 'user', deviceId: 1, body: '', attachments: [attachment] })
        db.prepare('UPDATE item_comments SET created_at=? WHERE id=?').run(Date.now() - 10 * 86400000, comment.id)
      }
      const ordinary = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 500, daysAgo: 2 }).blob

      assert.deepEqual(runReapMedia(db, { quotaBytes: 1000 }), { reaped: 1, bytesFreed: ordinary.size })
      assert.equal(getBlob(db, ordinary.id), undefined)
      assert.ok(getBlob(db, avatar.id))
      assert.ok(fs.existsSync(avatar.diskPath))
    })
  }
})

test('runReapMedia refuses to reap when the un-reapable floor alone keeps the user above target', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // Tool blob 800 + attachment 300: used = 1100 >= 900 high water, but the
  // un-reapable floor (800) already exceeds the 700 target — reaping every
  // attachment could never reach it. The pass must skip the user with a warn
  // and delete NOTHING (the old behaviour ground through every attachment,
  // including brand-new ones, every tick, forever).
  const tool = seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 800, daysAgo: 90 })
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 5 })
  // An attachment-type event pointing at the tool blob must not make it
  // reapable either (its tool_output reference wins).
  const mixed = append(db, {
    userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'file',
    payload: { blob_ref: tool.blob.id, name: 'weird.json', content_type: 'application/json', size: 800 }, blobRef: tool.blob.id,
  })
  backdate(db, mixed.seq, alice.id, 89)

  const warns = []
  const mute = t.mock.method(console, 'warn', (...a) => { warns.push(a.join(' ')) })
  t.after(() => mute.mock.restore())

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 0, bytesFreed: 0 })
  assert.ok(getBlob(db, tool.blob.id))
  assert.ok(getBlob(db, file.blob.id), 'no attachment may be sacrificed to an unreachable target')
  assert.ok(fs.existsSync(file.blob.diskPath))
  assert.ok(warns.some((w) => w.includes('un-reapable')), 'skip must be loud')

  // Sustained pressure: the next tick must skip again, not churn.
  const again = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(again, { reaped: 0, bytesFreed: 0 })
})

test('runReapMedia: a stray blob_ref on a text event does not pin an attachment blob', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // ws.js passes msg.blob_ref through unvalidated on text sends — a
  // caption-style text event referencing the attachment's blob must not
  // exempt that blob from the reaper (only tool_output references pin).
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 10 })
  const textRef = append(db, {
    userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'text',
    payload: { body: 'see attached', blob_ref: file.blob.id }, blobRef: file.blob.id,
  })

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 950 })
  assert.equal(getBlob(db, file.blob.id), undefined)
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, file.seq).payload).expired, true)
  // The text event is not an attachment: its payload must be left alone.
  const textRow = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, textRef.seq)
  assert.equal(JSON.parse(textRow.payload).expired, undefined)
  // Its blob_ref column intentionally still names the now-deleted blob —
  // non-attachment refs are left dangling by design (nothing dereferences
  // them; a resolver would get the same 404 a stale client gets). Pin it so
  // a future change here is loud.
  assert.equal(textRow.blob_ref, file.blob.id)
})

test("runReapMedia never rewrites another user's event referencing the reaped blob", async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const elm = await createUser(db, 'elm', 'pw')
  upsertConversation(db, { id: 'cb', ownerUserId: elm.id })
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 10 })
  // Pathological cross-user reference (blob ids are unguessable in practice):
  // elm's event points at alice's blob. Reaping alice's blob must not touch
  // elm's payload, and elm's newer event must not influence alice's reap order.
  const bevs = append(db, {
    userId: elm.id, convoId: 'cb', sender: 'user:elm', type: 'file',
    payload: { blob_ref: file.blob.id, name: 'not-mine.pdf', size: 950, note: 'elm private' }, blobRef: file.blob.id,
  })

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 950 })
  assert.equal(getBlob(db, file.blob.id), undefined)
  const elmRow = db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(elm.id, bevs.seq)
  const elmPayload = JSON.parse(elmRow.payload)
  assert.equal(elmPayload.expired, undefined, "another user's event must never be tombstoned")
  assert.equal(elmPayload.note, 'elm private')
})

test('runReapMedia skips loudly on an invalid quota instead of selecting everything', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 10 })
  const mute = t.mock.method(console, 'warn', () => {})
  t.after(() => mute.mock.restore())
  // quotaBytes 0 would make high = target = 0: every user selected and the
  // stop condition unreachable — must refuse up front.
  for (const bad of [0, -5, undefined, NaN, 'lots']) {
    const r = runReapMedia(db, { quotaBytes: bad })
    assert.deepEqual(r, { reaped: 0, bytesFreed: 0 }, `quotaBytes=${bad} must be a loud no-op`)
  }
  assert.ok(getBlob(db, file.blob.id))
})

test('runReapMedia skips orphan blobs (uploaded but not yet attached to an event)', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // An upload sits orphaned between POST /media and the ws send that attaches
  // it — reaping it would corrupt an in-flight attachment. Today the
  // exclusion is structural (candidates join through events), so this test
  // is a regression tripwire for any rewrite that scans the blobs table
  // directly.
  const orphan = writeBlobSync(mediaDir, Buffer.alloc(600, 3))
  insertBlob(db, {
    id: orphan.id, ownerUserId: alice.id, contentType: 'image/png',
    size: orphan.size, sha256: orphan.sha256, diskPath: orphan.diskPath,
  })
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 600, daysAgo: 10 })

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 600 })
  assert.ok(getBlob(db, orphan.id), 'orphan blob must not be reaped')
  assert.ok(fs.existsSync(orphan.diskPath))
  assert.equal(getBlob(db, file.blob.id), undefined)
})

// Orphans split by age. A FRESH orphan is an upload between POST /media and
// the send/comment that attaches it — never touched. An orphan older than the
// grace period is garbage nobody can reach (no event, no item comment names
// it: a send that failed after the upload, a retried upload) — reaped FIRST,
// before any attachment the user can still see, with no tombstone to write.
test('runReapMedia reaps an orphan upload older than the grace period before any visible attachment', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // Attachment 500 (10 days) + aged orphan 600 (2 days): used 1100 >= 900
  // high water; dropping the orphan alone reaches 500 <= 700 target, so the
  // attachment — older than the orphan — must survive.
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 500, daysAgo: 10 })
  const orphan = seedBlob(db, mediaDir, { userId: alice.id, bytes: 600, contentType: 'image/png', fill: 4 })
  db.prepare('UPDATE blobs SET created_at=? WHERE id=?').run(Date.now() - 2 * 86400000, orphan.id)

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 600 })
  assert.equal(getBlob(db, orphan.id), undefined, 'aged orphan must be reaped')
  assert.equal(fs.existsSync(orphan.diskPath), false, 'aged orphan file must be unlinked')
  assert.ok(getBlob(db, file.blob.id), 'a visible attachment must outlive garbage')
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, file.seq).payload).expired, undefined)
})

test('runReapMedia keeps a fresh orphan whatever the pressure, and names the floor when it blocks the pass', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // Tool blob 750 (never a candidate) + fresh orphan 50 (in flight) + chat
  // attachment 300 (5 days): used 1100 >= 900, but the un-reapable floor
  // (800) is above the 700 target. The pass must refuse, delete nothing,
  // and say WHAT the floor is made of — the old line blamed "tool logs /
  // in-flight uploads" for 1.6 GB that was neither.
  const tool = seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 750, daysAgo: 90 })
  const fresh = seedBlob(db, mediaDir, { userId: alice.id, bytes: 50, contentType: 'image/png', fill: 6 })
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 5 })

  const warns = []
  const mute = t.mock.method(console, 'warn', (...a) => { warns.push(a.join(' ')) })
  t.after(() => mute.mock.restore())
  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 0, bytesFreed: 0 })
  for (const kept of [tool.blob, fresh]) {
    assert.ok(getBlob(db, kept.id), 'tool blob and fresh orphan must both survive')
    assert.ok(fs.existsSync(kept.diskPath))
  }
  assert.ok(getBlob(db, file.blob.id), 'no attachment may be sacrificed to an unreachable target')
  const warn = warns.find((w) => w.includes('un-reapable'))
  assert.ok(warn, 'skip must be loud')
  assert.match(warn, /800 are un-reapable/)
  assert.match(warn, /750 in tool logs/)
  assert.match(warn, /50 in uploads under 24h old/)
})

test('runReapMedia tombstones every event referencing a shared blob, deleting the blob once', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  upsertConversation(db, { id: 'c2', ownerUserId: alice.id })
  const first = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 1000, daysAgo: 30 })
  const second = append(db, {
    userId: alice.id, convoId: 'c2', sender: 'user:alice', type: 'file',
    payload: { blob_ref: first.blob.id, name: 'doc.pdf', content_type: 'application/pdf', size: 1000 }, blobRef: first.blob.id,
  })
  backdate(db, second.seq, alice.id, 29)

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 1000 })
  for (const seq of [first.seq, second.seq]) {
    const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, seq)
    assert.equal(row.blob_ref, null)
    assert.equal(JSON.parse(row.payload).expired, true)
  }
  assert.equal(getBlob(db, first.blob.id), undefined)
})

test('runReapMedia only reaps users over the high-water mark', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const elm = await createUser(db, 'elm', 'pw')
  upsertConversation(db, { id: 'cb', ownerUserId: elm.id })
  const alicesFile = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 10 })
  const bevsFile = seedAttachment(db, mediaDir, { userId: elm.id, convoId: 'cb', bytes: 400, daysAgo: 100 })

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 950 })
  assert.equal(getBlob(db, alicesFile.blob.id), undefined)
  assert.ok(getBlob(db, bevsFile.blob.id), "an under-quota user's attachments must be untouched")
})

test('runReapMedia tolerates a blob file already missing on disk', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 10 })
  fs.unlinkSync(file.blob.diskPath)

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 950 })
  assert.equal(getBlob(db, file.blob.id), undefined)
  const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, file.seq)
  assert.equal(JSON.parse(row.payload).expired, true)
  assert.equal(row.blob_ref, null)
})

test('media reap treats an item-thread attachment like a chat one: oldest goes first, the entry becomes a tombstone that keeps blob_ref and transcript', async () => {
  // Alice, 2026-10-02 (tracker question "may the reaper prune your oldest
  // item-thread attachments as well as chat ones?"): "Reap items too".
  // reapFixture: blob A (500, image event, 10 days) is the only chat
  // candidate; blob B (50) is attached to an item comment and backdated to
  // 20 days, so it is the OLDEST attachment and must go first. 550 used,
  // quota 1000 / high 50% / low 10%: B alone leaves 500 > 100, so A goes
  // too; the fixture's target is only reachable by reaping both.
  const { db, alice, blobA, blobB, mediaDir, quota } = await reapFixture()
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const c = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: blobB, mime: 'audio/mp4', name: 'v.m4a', size: 50, transcript: 'keep these words' }] }).comment
  db.prepare('UPDATE item_comments SET created_at=? WHERE id=?').run(Date.now() - 20 * 86400000, c.id)
  const updatedAt = db.prepare('SELECT updated_at FROM items WHERE id=?').get(it.id).updated_at

  // Quota 1000, high 50 → 500, low 10 → 100: both must go, B first.
  const r = runReapMedia(db, { quotaBytes: quota, highPct: 50, lowPct: 10 })
  assert.deepEqual(r, { reaped: 2, bytesFreed: 550 })
  assert.equal(getBlob(db, blobB), undefined, 'the item attachment (oldest) must be reaped')
  assert.equal(getBlob(db, blobA), undefined)
  const [entry] = JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(c.id).attachments)
  assert.equal(entry.expired, true)
  assert.equal(entry.blob_ref, blobB, 'blob_ref stays a string: the apps decode it as required')
  assert.equal(entry.transcript, 'keep these words')
  assert.equal(entry.name, 'v.m4a'); assert.equal(entry.size, 50)
  assert.equal(db.prepare('SELECT updated_at FROM items WHERE id=?').get(it.id).updated_at, updatedAt, 'reaping must not resurface the item')
  void mediaDir
})

test('media reap order interleaves chat and item attachments by age, and stops at the target', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const itemBlob = (days) => {
    const b = seedBlob(db, mediaDir, { userId: alice.id, bytes: 300, contentType: 'image/png', fill: 9 })
    const c = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: b.id, mime: 'image/png', name: 's.png', size: 300 }] }).comment
    db.prepare('UPDATE item_comments SET created_at=? WHERE id=?').run(Date.now() - days * 86400000, c.id)
    return b
  }
  // 1200 used, quota 1000: oldest two go (1200 → 900 → 600 <= 700).
  const chatOldest = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 40 })
  const itemOlder = itemBlob(30)
  const chatNewer = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 20 })
  const itemNewest = itemBlob(10)

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 2, bytesFreed: 600 })
  assert.equal(getBlob(db, chatOldest.blob.id), undefined)
  assert.equal(getBlob(db, itemOlder.id), undefined)
  assert.ok(getBlob(db, chatNewer.blob.id))
  assert.ok(getBlob(db, itemNewest.id))
})

test('media reap of a blob both a chat event and an item comment name tombstones both and deletes it once', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 10 })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const c = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: file.blob.id, mime: 'application/pdf', name: 'doc.pdf', size: 950 }] }).comment

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 950 })
  assert.equal(getBlob(db, file.blob.id), undefined)
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, file.seq).payload).expired, true)
  assert.equal(JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(c.id).attachments)[0].expired, true)
})

test("media reap never rewrites another user's item comment naming the reaped blob", async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const elm = await createUser(db, 'elm', 'pw')
  upsertConversation(db, { id: 'cb', ownerUserId: elm.id })
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 10 })
  const elmItem = createItem(db, { userId: elm.id, kind: 'task', title: 'B', originConvoId: 'cb', originDeviceId: 1, createdBy: 'agent' }).item
  const elmC = addComment(db, { userId: elm.id, itemId: elmItem.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: file.blob.id, mime: 'application/pdf', name: 'x.pdf', size: 950 }] }).comment

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 950 })
  assert.equal(JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(elmC.id).attachments)[0].expired, undefined)
})

// ---------------------------------------------------------------------------
// runExpireVoiceNotes — audio goes 7 days after its transcript landed
// (MATRON_VOICE_NOTE_TTL_DAYS, default 7). The words stay; only the bytes go.
// ---------------------------------------------------------------------------

const DAY = 86400000

// An item comment carrying one audio attachment (+ optional extras), its
// blob real on disk. `transcribedDaysAgo` stamps the transcript the way
// setAttachmentTranscript does; `commentDaysAgo` backdates the comment row
// (the fallback age for pre-stamp rows).
function seedVoiceNote(db, mediaDir, { userId, bytes = 100, mime = 'audio/mp4', transcript = 'hello', transcribedDaysAgo = null, commentDaysAgo = 0, extras = [], stamp = true }) {
  upsertConversation(db, { id: 'c1', ownerUserId: userId, title: 'T' })
  const it = createItem(db, { userId, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const blob = seedBlob(db, mediaDir, { userId, bytes, contentType: mime, fill: 7 })
  const c = addComment(db, { userId, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: blob.id, mime, name: 'Voice 1.m4a', size: bytes }, ...extras] }).comment
  if (commentDaysAgo) db.prepare('UPDATE item_comments SET created_at=? WHERE id=?').run(Date.now() - commentDaysAgo * DAY, c.id)
  if (transcript !== null) {
    const now = transcribedDaysAgo == null ? Date.now() : Date.now() - transcribedDaysAgo * DAY
    setAttachmentTranscript(db, { userId, itemId: it.id, commentId: c.id, blobRef: blob.id, transcript, now })
    if (!stamp) {
      // A row from before transcribed_at existed: strip the stamp again.
      const atts = JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(c.id).attachments)
      for (const a of atts) delete a.transcribed_at
      db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(atts), c.id)
    }
  }
  const updatedAt = db.prepare('SELECT updated_at FROM items WHERE id=?').get(it.id).updated_at
  return { item: it, comment: c, blob, updatedAt }
}

const attachmentsOf = (db, commentId) => JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(commentId).attachments)

test('setAttachmentTranscript and finishAttachmentTranscript stamp transcribed_at', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const v = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: 'hello', transcribedDaysAgo: 0 })
  const [a] = attachmentsOf(db, v.comment.id)
  assert.equal(a.transcript, 'hello')
  assert.ok(Number.isInteger(a.transcribed_at) && Date.now() - a.transcribed_at < 5000, 'stamp must be the write time')

  const w = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: null })
  const pending = attachmentsOf(db, w.comment.id).map((x) => ({ ...x, transcript_status: 'pending' }))
  db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(pending), w.comment.id)
  finishAttachmentTranscript(db, { commentId: w.comment.id, blobRef: w.blob.id, transcript: 'from whisper', now: 1234567 })
  const [b] = attachmentsOf(db, w.comment.id)
  assert.equal(b.transcript, 'from whisper')
  assert.equal(b.transcribed_at, 1234567)
  // A failed attempt is not a transcription: no stamp.
  const x = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: null })
  db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(attachmentsOf(db, x.comment.id).map((y) => ({ ...y, transcript_status: 'pending' }))), x.comment.id)
  finishAttachmentTranscript(db, { commentId: x.comment.id, blobRef: x.blob.id, transcript: '', now: 99 })
  assert.equal(attachmentsOf(db, x.comment.id)[0].transcribed_at, undefined)
})

test('runExpireVoiceNotes deletes audio transcribed more than `days` ago, keeps the words, and is idempotent', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const old = seedVoiceNote(db, mediaDir, { userId: alice.id, bytes: 300, transcribedDaysAgo: 8 })
  const young = seedVoiceNote(db, mediaDir, { userId: alice.id, bytes: 300, transcribedDaysAgo: 6 })

  const r = runExpireVoiceNotes(db, { days: 7 })
  assert.deepEqual(r, { expired: 1, bytesFreed: 300 })
  assert.equal(getBlob(db, old.blob.id), undefined, 'blob row must go')
  assert.equal(fs.existsSync(old.blob.diskPath), false, 'file must be unlinked')
  const [a] = attachmentsOf(db, old.comment.id)
  assert.equal(a.expired, true)
  assert.equal(a.transcript, 'hello', 'the words stay')
  assert.equal(a.blob_ref, old.blob.id, 'blob_ref stays a string: the apps decode it as required')
  assert.equal(a.mime, 'audio/mp4'); assert.equal(a.name, 'Voice 1.m4a'); assert.equal(a.size, 300)
  assert.equal(db.prepare('SELECT updated_at FROM items WHERE id=?').get(old.item.id).updated_at, old.updatedAt, 'expiry must not resurface the item')
  // listComments still parses the row and exposes the tombstone.
  const listed = listComments(db, old.item.id).find((c) => c.id === old.comment.id)
  assert.equal(listed.attachments[0].expired, true)

  assert.ok(getBlob(db, young.blob.id), 'younger than `days` must survive')
  assert.equal(attachmentsOf(db, young.comment.id)[0].expired, undefined)

  assert.deepEqual(runExpireVoiceNotes(db, { days: 7 }), { expired: 0, bytesFreed: 0 }, 'second run is a no-op')
})

test('runExpireVoiceNotes falls back to the comment time for rows stamped before transcribed_at existed', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const legacyOld = seedVoiceNote(db, mediaDir, { userId: alice.id, stamp: false, commentDaysAgo: 30 })
  const legacyYoung = seedVoiceNote(db, mediaDir, { userId: alice.id, stamp: false, commentDaysAgo: 2 })
  // Stamp beats comment age: an old comment transcribed yesterday keeps its audio.
  const lateTranscript = seedVoiceNote(db, mediaDir, { userId: alice.id, commentDaysAgo: 30, transcribedDaysAgo: 1 })

  const r = runExpireVoiceNotes(db, { days: 7 })
  assert.deepEqual(r, { expired: 1, bytesFreed: 100 })
  assert.equal(getBlob(db, legacyOld.blob.id), undefined)
  assert.ok(getBlob(db, legacyYoung.blob.id))
  assert.ok(getBlob(db, lateTranscript.blob.id))
})

test('runExpireVoiceNotes never touches audio without a successful transcript, nor non-audio attachments', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const untranscribed = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: null, commentDaysAgo: 40 })
  const pending = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: null, commentDaysAgo: 40 })
  db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(attachmentsOf(db, pending.comment.id).map((a) => ({ ...a, transcript_status: 'pending' }))), pending.comment.id)
  const failed = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: null, commentDaysAgo: 40 })
  db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(attachmentsOf(db, failed.comment.id).map((a) => ({ ...a, transcript_status: 'failed', transcript: '' }))), failed.comment.id)
  const png = seedBlob(db, mediaDir, { userId: alice.id, bytes: 100, contentType: 'image/png', fill: 8 })
  const withImage = seedVoiceNote(db, mediaDir, { userId: alice.id, transcribedDaysAgo: 30, extras: [{ blob_ref: png.id, mime: 'image/png', name: 'shot.png', size: 100, transcript: 'not really' }] })

  const r = runExpireVoiceNotes(db, { days: 7 })
  assert.deepEqual(r, { expired: 1, bytesFreed: 100 })
  for (const kept of [untranscribed, pending, failed]) assert.ok(getBlob(db, kept.blob.id), 'no transcript, no deletion')
  assert.ok(getBlob(db, png.id), 'a picture is never a voice note, whatever keys it carries')
  const atts = attachmentsOf(db, withImage.comment.id)
  assert.equal(atts[0].expired, true)
  assert.equal(atts[1].expired, undefined)
})

test('runExpireVoiceNotes expires every comment naming a shared audio blob and deletes it once; a blob another user owns is left alone', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const v = seedVoiceNote(db, mediaDir, { userId: alice.id, transcribedDaysAgo: 10 })
  const twice = addComment(db, { userId: alice.id, itemId: v.item.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: v.blob.id, mime: 'audio/mp4', name: 'again.m4a', size: 100 }] }).comment
  setAttachmentTranscript(db, { userId: alice.id, itemId: v.item.id, commentId: twice.id, blobRef: v.blob.id, transcript: 'hello', now: Date.now() - 9 * DAY })
  const other = await createUser(db, 'other', 'pw')
  upsertConversation(db, { id: 'cb', ownerUserId: other.id })
  const otherItem = createItem(db, { userId: other.id, kind: 'task', title: 'B', originConvoId: 'cb', originDeviceId: 1, createdBy: 'agent' }).item
  // Pathological: the other user's comment names this user's blob (ids are unguessable in practice).
  const otherC = addComment(db, { userId: other.id, itemId: otherItem.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: v.blob.id, mime: 'audio/mp4', name: 'x.m4a', size: 100 }] }).comment
  setAttachmentTranscript(db, { userId: other.id, itemId: otherItem.id, commentId: otherC.id, blobRef: v.blob.id, transcript: 'mine', now: Date.now() - 9 * DAY })

  const r = runExpireVoiceNotes(db, { days: 7 })
  assert.deepEqual(r, { expired: 2, bytesFreed: 100 })
  assert.equal(getBlob(db, v.blob.id), undefined)
  assert.equal(attachmentsOf(db, v.comment.id)[0].expired, true)
  assert.equal(attachmentsOf(db, twice.id)[0].expired, true)
  assert.equal(attachmentsOf(db, otherC.id)[0].expired, undefined, "another user's comment is never rewritten")
})

test('runExpireVoiceNotes tolerates a blob file already missing on disk', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const v = seedVoiceNote(db, mediaDir, { userId: alice.id, transcribedDaysAgo: 10 })
  fs.unlinkSync(v.blob.diskPath)
  assert.deepEqual(runExpireVoiceNotes(db, { days: 7 }), { expired: 1, bytesFreed: 100 })
  assert.equal(attachmentsOf(db, v.comment.id)[0].expired, true)
})

test('MATRON_VOICE_NOTE_TTL_DAYS: default 7 runs at boot; 0 (voiceNoteTtlDays: 0) and garbage disable the pass', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const mute = t.mock.method(console, 'warn', () => {})
  t.after(() => mute.mock.restore())
  for (const [override, expectDeleted] of [[undefined, true], [0, false], [-3, false], ['soon', false], [30, false]]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-voice-ttl-'))
    const dbPath = path.join(dir, 'test.db')
    const mediaDir = resolveMediaDir(dbPath)
    const preDb = openDb(dbPath)
    const alice = await createUser(preDb, 'alice', 'pw')
    const v = seedVoiceNote(preDb, mediaDir, { userId: alice.id, transcribedDaysAgo: 10 })
    preDb.close()
    const s = await startTestServer({ dbPath, ...(override === undefined ? {} : { voiceNoteTtlDays: override }) })
    const gone = s.db.prepare('SELECT COUNT(*) n FROM blobs WHERE id=?').get(v.blob.id).n === 0
    s.close()
    assert.equal(gone, expectDeleted, `voiceNoteTtlDays=${override}`)
  }
})

test('resolveReapPcts: defaults, overrides, disable-on-zero, fail-closed on garbage or inverted marks', (t) => {
  const mute = t.mock.method(console, 'warn', () => {})
  t.after(() => mute.mock.restore())
  delete process.env.MATRON_MEDIA_REAP_HIGH_PCT
  delete process.env.MATRON_MEDIA_REAP_LOW_PCT

  assert.deepEqual(resolveReapPcts({}), { highPct: 90, lowPct: 70 })
  assert.deepEqual(resolveReapPcts({ mediaReapHighPct: 95, mediaReapLowPct: 50 }), { highPct: 95, lowPct: 50 })
  assert.equal(resolveReapPcts({ mediaReapHighPct: 0 }), null, '0 must disable the reaper')
  assert.equal(resolveReapPcts({ mediaReapHighPct: 'lots' }), null, 'garbage must disable, never delete data')
  assert.equal(resolveReapPcts({ mediaReapLowPct: 'some' }), null, 'garbage LOW must disable too')
  assert.equal(resolveReapPcts({ mediaReapHighPct: 101 }), null, '>100% is invalid')
  assert.equal(resolveReapPcts({ mediaReapHighPct: 60, mediaReapLowPct: 80 }), null, 'low >= high must disable')

  process.env.MATRON_MEDIA_REAP_HIGH_PCT = '80'
  process.env.MATRON_MEDIA_REAP_LOW_PCT = '40'
  assert.deepEqual(resolveReapPcts({}), { highPct: 80, lowPct: 40 })
  assert.deepEqual(resolveReapPcts({ mediaReapHighPct: 95 }), { highPct: 95, lowPct: 40 }, 'override beats env per-knob')
  process.env.MATRON_MEDIA_REAP_LOW_PCT = 'nonsense'
  assert.equal(resolveReapPcts({}), null, 'env-sourced garbage must disable')
  process.env.MATRON_MEDIA_REAP_LOW_PCT = ''
  assert.equal(resolveReapPcts({}), null, "empty env assignment (Number('') === 0) must disable")
  delete process.env.MATRON_MEDIA_REAP_HIGH_PCT
  delete process.env.MATRON_MEDIA_REAP_LOW_PCT
})

test('reap pass runs at boot when a user is over quota', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-reap-boot-'))
  const dbPath = path.join(dir, 'test.db')
  const mediaDir = resolveMediaDir(dbPath)
  const preDb = openDb(dbPath)
  const alice = await createUser(preDb, 'alice', 'pw')
  upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
  const old = seedAttachment(preDb, mediaDir, { userId: alice.id, bytes: 600, daysAgo: 30 })
  const fresh = seedAttachment(preDb, mediaDir, { userId: alice.id, bytes: 350, daysAgo: 1 })
  preDb.close()

  const s = await startTestServer({ dbPath, mediaUserQuotaBytes: 1000 })
  t.after(() => s.close())
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM blobs WHERE id=?').get(old.blob.id).n, 0,
    'boot reap must clear the oldest attachment for an over-quota user')
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM blobs WHERE id=?').get(fresh.blob.id).n, 1)
  const row = s.db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, old.seq)
  assert.equal(JSON.parse(row.payload).expired, true)
})

// Chat voice notes the journal transcribed at upload (blob-transcripts.js):
// same 7-day rule, clocked from blobs.transcribed_at.
function seedChatVoiceNote(db, mediaDir, { userId, convoId = 'c1', bytes = 100, status = 'done', transcript = 'hello there', transcribedDaysAgo = 8 }) {
  const blob = seedBlob(db, mediaDir, { userId, bytes, contentType: 'audio/mp4', fill: 5 })
  db.prepare('UPDATE blobs SET transcript_status=?, transcript=?, transcribed_at=? WHERE id=?')
    .run(status, status === 'done' ? transcript : null, status === 'done' ? Date.now() - transcribedDaysAgo * DAY : null, blob.id)
  const payload = { blob_ref: blob.id, name: 'Voice.m4a', content_type: 'audio/mp4', size: bytes }
  const r = append(db, { userId, convoId, sender: 'user:alice', type: 'file', payload, blobRef: blob.id })
  return { blob, seq: r.seq }
}
const eventOf = (db, userId, seq) => db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(userId, seq)

test('runExpireVoiceNotes: a chat voice note transcribed at upload goes after `days`; the event keeps its fields and gains the words', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const old = seedChatVoiceNote(db, mediaDir, { userId: alice.id, transcribedDaysAgo: 8 })
  const young = seedChatVoiceNote(db, mediaDir, { userId: alice.id, transcribedDaysAgo: 2 })
  const r = runExpireVoiceNotes(db, { days: 7 })
  assert.deepEqual(r, { expired: 1, bytesFreed: 100 })
  const ev = eventOf(db, alice.id, old.seq)
  assert.equal(ev.blob_ref, null)
  assert.deepEqual(JSON.parse(ev.payload), { blob_ref: null, name: 'Voice.m4a', content_type: 'audio/mp4', size: 100, expired: true, transcript: 'hello there', transcript_by: 'journal' })
  assert.equal(getBlob(db, old.blob.id), undefined)
  assert.equal(fs.existsSync(old.blob.diskPath), false)
  assert.ok(getBlob(db, young.blob.id))
  assert.ok(fs.existsSync(young.blob.diskPath))
  assert.deepEqual(runExpireVoiceNotes(db, { days: 7 }), { expired: 0, bytesFreed: 0 }, 'second run is a no-op')
})

test('runExpireVoiceNotes: chat audio not transcribed here, failed, or shared with an item / another user / a non-attachment event stays', async () => {
  const { db, alice } = await setup()
  const pat = await createUser(db, 'pat', 'pw')
  upsertConversation(db, { id: 'p1', ownerUserId: pat.id })
  const mediaDir = tmpMediaDir()
  const failed = seedChatVoiceNote(db, mediaDir, { userId: alice.id, status: 'failed' })
  const bridgeDid = seedChatVoiceNote(db, mediaDir, { userId: alice.id, status: null })
  const shared = seedChatVoiceNote(db, mediaDir, { userId: alice.id })
  append(db, { userId: pat.id, convoId: 'p1', sender: 'user:pat', type: 'file', payload: { blob_ref: shared.blob.id }, blobRef: shared.blob.id })
  const onText = seedChatVoiceNote(db, mediaDir, { userId: alice.id })
  append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'text', payload: { text: 'x' }, blobRef: onText.blob.id })
  const inItem = seedChatVoiceNote(db, mediaDir, { userId: alice.id })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: inItem.blob.id, mime: 'audio/mp4', name: 'v.m4a', size: 100 }] })
  const orphan = seedBlob(db, mediaDir, { userId: alice.id, bytes: 100, contentType: 'audio/mp4', fill: 9 })
  db.prepare("UPDATE blobs SET transcript_status='done', transcript='x', transcribed_at=? WHERE id=?").run(Date.now() - 30 * DAY, orphan.id)

  assert.deepEqual(runExpireVoiceNotes(db, { days: 7 }), { expired: 0, bytesFreed: 0 })
  for (const b of [failed.blob, bridgeDid.blob, shared.blob, onText.blob, inItem.blob, orphan]) assert.ok(getBlob(db, b.id), `blob ${b.id} must stay`)
})

test('runExpireVoiceNotes: a video transcribed at upload keeps its file however old its words are', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const blob = seedBlob(db, mediaDir, { userId: alice.id, bytes: 100, contentType: 'video/mp4', fill: 6 })
  db.prepare("UPDATE blobs SET transcript_status='done', transcript='narration', transcript_segments=?, transcribed_at=? WHERE id=?")
    .run(JSON.stringify([{ start_ms: 0, text: 'narration' }]), Date.now() - 30 * DAY, blob.id)
  const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'file', payload: { blob_ref: blob.id, name: 'Screen.mp4', content_type: 'video/mp4', size: 100 }, blobRef: blob.id })
  assert.deepEqual(runExpireVoiceNotes(db, { days: 7 }), { expired: 0, bytesFreed: 0 })
  assert.ok(getBlob(db, blob.id))
  assert.ok(fs.existsSync(blob.diskPath))
  assert.equal(eventOf(db, alice.id, r.seq).blob_ref, blob.id)
})

test('runExpireVoiceNotes: a recording in both an item thread and a chat goes on the item clock, and the chat event becomes a tombstone with the words', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const v = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: 'from the item', transcribedDaysAgo: 8 })
  const r0 = append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'file', payload: { blob_ref: v.blob.id, name: 'Voice 1.m4a', content_type: 'audio/mp4', size: 100 }, blobRef: v.blob.id })
  const r = runExpireVoiceNotes(db, { days: 7 })
  assert.equal(r.expired, 1)
  assert.equal(getBlob(db, v.blob.id), undefined)
  const ev = eventOf(db, alice.id, r0.seq)
  assert.equal(ev.blob_ref, null)
  // The item's words (an agent may have PATCHed them) ride along, unstamped:
  // said.js never vouches for them.
  assert.deepEqual(JSON.parse(ev.payload), { blob_ref: null, name: 'Voice 1.m4a', content_type: 'audio/mp4', size: 100, expired: true, transcript: 'from the item' })
})

test('runExpireVoiceNotes: an item-and-chat recording the journal transcribed itself leaves the journal\'s words, stamped, never an agent\'s PATCH', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const v = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: 'planted by an agent', transcribedDaysAgo: 8 })
  db.prepare("UPDATE blobs SET transcript_status='done', transcript='what the user said', transcribed_at=? WHERE id=?").run(Date.now() - 8 * DAY, v.blob.id)
  const r0 = append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'file', payload: { blob_ref: v.blob.id, name: 'Voice 1.m4a', content_type: 'audio/mp4', size: 100, transcript_by: 'journal' }, blobRef: v.blob.id })
  runExpireVoiceNotes(db, { days: 7 })
  const p = JSON.parse(eventOf(db, alice.id, r0.seq).payload)
  assert.equal(p.transcript, 'what the user said')
  assert.equal(p.transcript_by, 'journal')
})

test('tombstones: a client payload\'s own transcript_by never survives onto an unstamped tombstone', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const v = seedVoiceNote(db, mediaDir, { userId: alice.id, transcript: 'agent words', transcribedDaysAgo: 8 })
  const r0 = append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'file', payload: { blob_ref: v.blob.id, name: 'V.m4a', content_type: 'audio/mp4', size: 100, transcript_by: 'journal' }, blobRef: v.blob.id })
  runExpireVoiceNotes(db, { days: 7 })
  assert.equal(JSON.parse(eventOf(db, alice.id, r0.seq).payload).transcript_by, undefined)
})

// ---------------------------------------------------------------------------
// runExpireDeviceContent — per-device content expiry
// ---------------------------------------------------------------------------

test('resolveDeviceRetention: parses <deviceId>:<days> lists; unset and empty are off; any bad entry disables the whole setting', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  t.after(() => warn.mock.restore())
  assert.deepEqual(resolveDeviceRetention('4:30,9:7'), [{ deviceId: 4, days: 30 }, { deviceId: 9, days: 7 }])
  assert.deepEqual(resolveDeviceRetention(' 4 : 30 , 9:7 '), [{ deviceId: 4, days: 30 }, { deviceId: 9, days: 7 }])
  assert.equal(resolveDeviceRetention(''), null)
  assert.equal(resolveDeviceRetention('   '), null)
  assert.equal(warn.mock.callCount(), 0, 'off is not a misconfiguration')
  for (const bad of ['4', '4:0', '0:30', '4:30,', '4:30,x:7', '4:-1', '4:1.5', '4:30,4:7', '4:30;9:7', 4, ['4:30']]) {
    const before = warn.mock.callCount()
    assert.equal(resolveDeviceRetention(bad), null, JSON.stringify(bad))
    assert.equal(warn.mock.callCount(), before + 1, `one warn line for ${JSON.stringify(bad)}`)
  }
  assert.match(warn.mock.calls.at(-1).arguments[0], /deviceRetention=.*device content expiry disabled/)

  // The env var when no override is given; an override (even '') wins.
  const saved = process.env.MATRON_DEVICE_RETENTION
  t.after(() => { if (saved === undefined) delete process.env.MATRON_DEVICE_RETENTION; else process.env.MATRON_DEVICE_RETENTION = saved })
  delete process.env.MATRON_DEVICE_RETENTION
  assert.equal(resolveDeviceRetention(undefined), null)
  process.env.MATRON_DEVICE_RETENTION = '3:14'
  assert.deepEqual(resolveDeviceRetention(undefined), [{ deviceId: 3, days: 14 }])
  assert.equal(resolveDeviceRetention(''), null)
  process.env.MATRON_DEVICE_RETENTION = '3:soon'
  assert.equal(resolveDeviceRetention(undefined), null)
  assert.match(warn.mock.calls.at(-1).arguments[0], /MATRON_DEVICE_RETENTION="3:soon" is invalid/)
})

// One user; agent device `brief` is the one whose content expires, `kept`
// is any other device. Conversations:
//   own            brief's own session
//   own-room       a room brief owns
//   room           kept's room that brief joined and left
//   asked          kept's room whose row for brief now reads 'refused'
//   child          a sub-chat under brief's session (no device recorded)
//   owner-session  brief's session known only to room_owner_convos
//   taken          was brief's session per room_owner_convos, since taken over by kept
//   elsewhere      kept's session, nothing to do with brief
//   c1             (setup) no device at all
async function deviceFixture() {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const kept = createAgent(db, alice.id, 'kept').deviceId
  const brief = createAgent(db, alice.id, 'brief').deviceId
  const convo = (id, fields = {}) => upsertConversation(db, { id, ownerUserId: alice.id, ...fields })
  convo('own', { agentDeviceId: brief })
  convo('own-room', { agentDeviceId: brief })
  convo('room', { agentDeviceId: kept })
  convo('asked', { agentDeviceId: kept, summary: 'they talked about the quokka' })
  convo('child', { parentConvoId: 'own' })
  convo('owner-session')
  convo('taken', { agentDeviceId: kept })
  convo('elsewhere', { agentDeviceId: kept })
  const member = db.prepare('INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, created_at) VALUES(?,?,?,?,?)')
  member.run('room', brief, kept, 'left', Date.now())
  member.run('asked', brief, kept, 'refused', Date.now())
  const ownerConvo = db.prepare('INSERT INTO room_owner_convos(room_id, convo_id, device_id, created_at) VALUES(?,?,?,?)')
  ownerConvo.run('own-room', 'owner-session', brief, Date.now())
  ownerConvo.run('own-room', 'taken', brief, Date.now())
  const say = (convoId, body, daysAgo, type = 'text', payload = { body }) => {
    const r = append(db, { userId: alice.id, convoId, sender: 'agent:x', type, payload })
    backdate(db, r.seq, alice.id, daysAgo)
    return r.seq
  }
  const payloadOf = (seq) => JSON.parse(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, seq).payload)
  const rules = [{ deviceId: brief, days: 30 }]
  return { db, alice, mediaDir, kept, brief, say, payloadOf, rules }
}

const DUE_SCOPE = ['own', 'own-room', 'room', 'asked', 'child', 'owner-session']
const NOT_SCOPE = ['taken', 'elsewhere', 'c1']

test('runExpireDeviceContent expires old content in every conversation the device has a hand in, and nothing else', async () => {
  const { db, say, payloadOf, rules } = await deviceFixture()
  const old = new Map()
  const fresh = new Map()
  for (const c of [...DUE_SCOPE, ...NOT_SCOPE]) {
    old.set(c, say(c, `old words in ${c}`, 40))
    if (c !== 'asked') fresh.set(c, say(c, `fresh words in ${c}`, 5))
  }
  const r = runExpireDeviceContent(db, { rules })
  assert.deepEqual(r, { expired: DUE_SCOPE.length, blobsDeleted: 0, bytesFreed: 0, searchRowsDeleted: DUE_SCOPE.length })
  for (const c of DUE_SCOPE) {
    assert.deepEqual(payloadOf(old.get(c)), { body: '', blob_ref: null, expired: true, content_expired: true }, c)
    if (fresh.has(c)) assert.equal(payloadOf(fresh.get(c)).body, `fresh words in ${c}`, `${c}: inside the window`)
  }
  for (const c of NOT_SCOPE) {
    assert.deepEqual(payloadOf(old.get(c)), { body: `old words in ${c}` }, `${c} is not the device's`)
  }
})

test('runExpireDeviceContent: the cutoff is per rule and measured from `now`', async () => {
  const { db, say, payloadOf, brief } = await deviceFixture()
  const seq = say('own', 'ten days old', 10)
  assert.equal(runExpireDeviceContent(db, { rules: [{ deviceId: brief, days: 11 }] }).expired, 0)
  assert.equal(payloadOf(seq).body, 'ten days old')
  assert.equal(runExpireDeviceContent(db, { rules: [{ deviceId: brief, days: 11 }], now: Date.now() + 2 * 86400000 }).expired, 1)
  assert.equal(payloadOf(seq).body, '')
})

test('runExpireDeviceContent removes the search rows, both FTS mirrors stay consistent, and backfill never re-indexes a tombstone', async () => {
  const { db, alice, say, rules } = await deviceFixture()
  const oldSeq = say('room', 'the quokka sang', 40)
  say('room', 'the wombat sang', 5)
  const oldDiff = say('own', '', 40, 'diff', { diff: '+ numbat burrow', file_path: 'notes/numbat.md' })
  const hits = (query) => searchMessages(db, alice.id, { query }).hits.length
  const typed = (query) => searchRecent(db, alice.id, { query }).hits.length
  assert.equal(hits('quokka'), 1); assert.equal(typed('quokka'), 1)
  assert.equal(hits('numbat'), 1); assert.equal(typed('numbat'), 1)

  const r = runExpireDeviceContent(db, { rules })
  assert.equal(r.searchRowsDeleted, 2)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_messages WHERE user_id=? AND seq IN (?,?)').get(alice.id, oldSeq, oldDiff).n, 0)
  assert.equal(hits('quokka'), 0, 'porter mirror still finds expired words')
  assert.equal(typed('quokka'), 0, 'plain mirror still finds expired words')
  assert.equal(typed('quok'), 0, 'plain mirror prefix still finds expired words')
  assert.equal(hits('numbat'), 0); assert.equal(typed('numbat'), 0)
  assert.equal(hits('wombat'), 1, 'words inside the window stay searchable')
  assert.equal(typed('wombat'), 1)
  // Throws on an index out of step with its content table.
  for (const table of ['search_fts', 'search_fts_plain']) {
    db.exec(`INSERT INTO ${table}(${table}) VALUES('integrity-check')`)
    db.exec(`INSERT INTO ${table}(${table}, rank) VALUES('integrity-check', 1)`)
  }

  db.prepare('DELETE FROM search_backfill_state').run()
  await backfillSearchIndex(db, { pause: async () => {} })
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_messages WHERE user_id=? AND seq IN (?,?)').get(alice.id, oldSeq, oldDiff).n, 0, 'a tombstone was re-indexed')
  assert.equal(hits('quokka'), 0)
})

test('runExpireDeviceContent deletes a blob only when nothing outside the pass still names it', async () => {
  const { db, alice, mediaDir, say, payloadOf, rules } = await deviceFixture()
  const lone = seedAttachment(db, mediaDir, { userId: alice.id, convoId: 'room', bytes: 100, daysAgo: 40, caption: 'quoted caption' })
  // The same blob attached twice in the device's conversations, both due: goes once.
  const twice = seedAttachment(db, mediaDir, { userId: alice.id, convoId: 'own', bytes: 200, daysAgo: 40 })
  const again = append(db, { userId: alice.id, convoId: 'room', sender: 'agent:x', type: 'image', payload: { blob_ref: twice.blob.id }, blobRef: twice.blob.id })
  backdate(db, again.seq, alice.id, 40)
  // Also attached in an unrelated conversation: stays.
  const shared = seedAttachment(db, mediaDir, { userId: alice.id, convoId: 'room', bytes: 300, daysAgo: 40 })
  append(db, { userId: alice.id, convoId: 'elsewhere', sender: 'agent:x', type: 'file', payload: { blob_ref: shared.blob.id }, blobRef: shared.blob.id })
  // Also attached in the device's own conversation, but not yet due: stays.
  const young = seedAttachment(db, mediaDir, { userId: alice.id, convoId: 'own', bytes: 400, daysAgo: 40 })
  append(db, { userId: alice.id, convoId: 'own', sender: 'agent:x', type: 'file', payload: { blob_ref: young.blob.id }, blobRef: young.blob.id })
  // Named by an item comment: stays.
  const commented = seedAttachment(db, mediaDir, { userId: alice.id, convoId: 'room', bytes: 500, daysAgo: 40 })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: commented.blob.id, mime: 'application/pdf', name: 'c.pdf', size: 500 }] })
  // An offloaded tool log: its blob holds the whole original payload.
  const log = say('own', '', 40, 'tool_output', { command: 'cat notes.txt', snippet: 'the quoted notes', output: 'x'.repeat(100) })
  runOffload(db, { days: 30, mediaDir })
  const logBlob = getBlob(db, db.prepare('SELECT blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, log).blob_ref)
  assert.ok(logBlob)

  const r = runExpireDeviceContent(db, { rules })
  assert.equal(r.blobsDeleted, 3)
  assert.equal(r.bytesFreed, 100 + 200 + logBlob.size)
  for (const gone of [lone.blob, twice.blob, { id: logBlob.id, diskPath: logBlob.disk_path }]) {
    assert.equal(getBlob(db, gone.id), undefined)
    assert.equal(fs.existsSync(gone.diskPath), false, 'the file is unlinked')
  }
  for (const stays of [shared.blob, young.blob, commented.blob]) {
    assert.ok(getBlob(db, stays.id), 'a blob still named elsewhere stays')
    assert.equal(fs.existsSync(stays.diskPath), true)
  }
  // Every due event lets go of its blob, kept or not.
  for (const seq of [lone.seq, twice.seq, again.seq, shared.seq, young.seq, commented.seq, log]) {
    const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, seq)
    assert.equal(row.blob_ref, null)
    assert.equal(JSON.parse(row.payload).blob_ref, null)
  }
  assert.deepEqual(payloadOf(lone.seq), { blob_ref: null, name: '', content_type: 'application/pdf', size: 100, caption: '', expired: true, content_expired: true })
  assert.deepEqual(payloadOf(log), { type: 'tool_output', snippet: '', blob_ref: null, expired: true, content_expired: true })
})

test('runExpireDeviceContent: a blob another user owns is never deleted', async () => {
  const { db, alice, mediaDir, rules } = await deviceFixture()
  const bob = await createUser(db, 'bob', 'pw')
  const blob = seedBlob(db, mediaDir, { userId: bob.id, bytes: 64 })
  const r = append(db, { userId: alice.id, convoId: 'room', sender: 'agent:x', type: 'file', payload: { blob_ref: blob.id }, blobRef: blob.id })
  backdate(db, r.seq, alice.id, 40)
  assert.equal(runExpireDeviceContent(db, { rules }).blobsDeleted, 0)
  assert.ok(getBlob(db, blob.id))
})

test('runExpireDeviceContent scrubs earlier tombstones that still carry words, and is idempotent', async () => {
  const { db, say, payloadOf, rules } = await deviceFixture()
  // The media reaper's tombstone keeps the caption, the name and a voice note's words.
  const reaped = say('room', '', 40, 'file', { blob_ref: null, name: 'call.m4a', content_type: 'audio/mp4', size: 9, caption: 'about the quokka', transcript: 'the quokka said', transcript_by: 'journal', expired: true })
  // The live-log tombstone keeps the command.
  const logged = say('own', '', 40, 'tool_output', { message_ref: 'toolu_1', command: 'grep quokka notes', exit_code: 0, denied: false, truncated: false, live_log: true, expired: true, blob_ref: null })
  say('own', 'plain old text', 40)
  const first = runExpireDeviceContent(db, { rules })
  assert.equal(first.expired, 3)
  assert.deepEqual(payloadOf(reaped), { blob_ref: null, name: '', content_type: 'audio/mp4', size: 9, caption: '', transcript: '', transcript_by: '', expired: true, content_expired: true })
  assert.deepEqual(payloadOf(logged), { message_ref: 'toolu_1', command: '', exit_code: 0, denied: false, truncated: false, live_log: true, expired: true, blob_ref: null, content_expired: true })

  const before = db.prepare('SELECT seq, payload, blob_ref FROM events ORDER BY seq').all()
  const convosBefore = db.prepare('SELECT id, snippet, summary FROM conversations ORDER BY id').all()
  assert.deepEqual(runExpireDeviceContent(db, { rules }), { expired: 0, blobsDeleted: 0, bytesFreed: 0, searchRowsDeleted: 0 })
  assert.deepEqual(db.prepare('SELECT seq, payload, blob_ref FROM events ORDER BY seq').all(), before)
  assert.deepEqual(db.prepare('SELECT id, snippet, summary FROM conversations ORDER BY id').all(), convosBefore)
})

test('runExpireDeviceContent: the preview and summary forget expired words, and stay when a newer message owns them', async () => {
  const { db, say, rules } = await deviceFixture()
  say('asked', 'the quokka is the answer', 40)
  say('room', 'the quokka again', 40)
  say('room', 'something new', 5)
  db.prepare("UPDATE conversations SET summary='room summary' WHERE id='room'").run()
  const convo = (id) => db.prepare('SELECT snippet, summary FROM conversations WHERE id=?').get(id)
  assert.equal(convo('asked').snippet, 'the quokka is the answer')
  runExpireDeviceContent(db, { rules })
  assert.deepEqual(convo('asked'), { snippet: '', summary: '' })
  assert.deepEqual(convo('room'), { snippet: 'something new', summary: 'room summary' })
})

test('runExpireDeviceContent works through a long history in bounded batches', async () => {
  const { db, alice, say, rules } = await deviceFixture()
  for (let i = 0; i < 25; i++) say('own', `message ${i}`, 40)
  const r = runExpireDeviceContent(db, { rules, batchSize: 4 })
  assert.equal(r.expired, 25)
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE user_id=? AND convo_id='own' AND json_extract(payload,'$.content_expired') = 1").get(alice.id).n, 25)
})

test('runExpireDeviceContent skips loudly on invalid rules', async (t) => {
  const { db, say, payloadOf, brief } = await deviceFixture()
  const seq = say('own', 'kept words', 40)
  const warn = t.mock.method(console, 'warn', () => {})
  t.after(() => warn.mock.restore())
  for (const rules of [null, [{ deviceId: brief, days: 0 }], [{ deviceId: brief, days: 30 }, { deviceId: 'x', days: 30 }]]) {
    assert.deepEqual(runExpireDeviceContent(db, { rules }), { expired: 0, blobsDeleted: 0, bytesFreed: 0, searchRowsDeleted: 0 })
  }
  assert.equal(warn.mock.callCount(), 3)
  assert.equal(payloadOf(seq).body, 'kept words')
})

test('contentTombstone keeps ids, enums, numbers and flags; empties every other string; clears arrays and objects', () => {
  const card = {
    kind: 'agent_chat', request: 'invite', room_id: 'room_1', from_device_id: 7, target_device_id: 9,
    from_name: 'box a', from_convo_title: 'notes about the quokka', justification: 'quoting the quokka',
    topic: 'quokka', options: ['Allow', 'Deny'], extra: { nested: 'quokka' },
  }
  assert.deepEqual(contentTombstone(JSON.stringify(card)), {
    kind: 'agent_chat', request: 'invite', room_id: 'room_1', from_device_id: 7, target_device_id: 9,
    from_name: '', from_convo_title: '', justification: '', topic: '', options: [], extra: {},
    blob_ref: null, expired: true, content_expired: true,
  })
  assert.deepEqual(contentTombstone(JSON.stringify({ request_id: 'sp_1', outcome: 'failed', error_code: 'timeout', detail: 'quokka' })),
    { request_id: 'sp_1', outcome: 'failed', error_code: 'timeout', detail: '', blob_ref: null, expired: true, content_expired: true })
  for (const raw of ['not json', 'null', '"a string"', '[1,2]']) {
    assert.deepEqual(contentTombstone(raw), { blob_ref: null, expired: true, content_expired: true }, raw)
  }
})

test('MATRON_DEVICE_RETENTION: the pass runs at boot and logs its rules once; an invalid setting disables it', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const logs = []
  const log = t.mock.method(console, 'log', (...a) => { logs.push(a.join(' ')) })
  const warn = t.mock.method(console, 'warn', () => {})
  t.after(() => { log.mock.restore(); warn.mock.restore() })
  for (const valid of [true, false]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-device-retention-'))
    const dbPath = path.join(dir, 'test.db')
    const preDb = openDb(dbPath)
    const alice = await createUser(preDb, 'alice', 'pw')
    const brief = createAgent(preDb, alice.id, 'brief').deviceId
    upsertConversation(preDb, { id: 'own', ownerUserId: alice.id, agentDeviceId: brief })
    const r = append(preDb, { userId: alice.id, convoId: 'own', sender: 'agent:x', type: 'text', payload: { body: 'old words' } })
    preDb.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 40 * 86400000, alice.id, r.seq)
    preDb.close()
    logs.length = 0
    const s = await startTestServer({ dbPath, deviceRetention: valid ? `${brief}:30` : `${brief}:thirty` })
    const body = JSON.parse(s.db.prepare('SELECT payload FROM events WHERE seq=?').get(r.seq).payload).body
    s.close()
    if (valid) {
      assert.equal(body, '')
      assert.equal(logs.filter((l) => l.includes('device content expiry on')).length, 1)
      assert.ok(logs.some((l) => l.includes(`device ${brief} after 30d`)))
      assert.ok(logs.some((l) => /expired content of 1 event\(s\)/.test(l)))
    } else {
      assert.equal(body, 'old words')
      assert.ok(!logs.some((l) => l.includes('device content expiry on')))
    }
  }
})

test('retention scans use their partial indexes, and the offload page skips rows it would only pass over', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const mk = (payload, raw) => {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: payload ?? { snippet: 'x' } })
    backdate(db, r.seq, alice.id, 40)
    if (raw !== undefined) db.prepare('UPDATE events SET payload=? WHERE user_id=? AND seq=?').run(raw, alice.id, r.seq)
    return r
  }
  mk({ snippet: 'plain', output: 'y'.repeat(100) })                       // offloadable
  mk({ live_log: true, expired: true, snippet: 's' })                      // tombstone: skipped
  mk({ live_log: true, snippet: 's' })                                     // live log: skipped
  mk({ blob_expired: true, snippet: 's' })                                 // pre-purge shape: skipped
  mk(null, 'not json {')                                                   // malformed: still offloaded
  const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(Date.now()).map((r) => r.detail).join(' | ')
  assert.match(plan("SELECT user_id, seq, convo_id, payload, blob_ref FROM events WHERE type='tool_output' AND ts<? " +
    "AND json_valid(payload) AND json_extract(payload,'$.live_log') AND json_extract(payload,'$.expired') IS NULL"), /idx_events_logs_pending/)
  const r = runOffload(db, { days: 30, mediaDir })
  assert.equal(r.offloaded, 2)
})

// ---- Yielding passes (the 6-hourly schedule must not hold the event loop) ----

test('drainAsync hands the loop back between batches: offloadPass yields every batchSize rows', async () => {
  const { offloadPass, drainAsync } = await import('../src/retention.js')
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  for (let i = 0; i < 5; i++) {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: `s${i}`, output: 'x'.repeat(100) } })
    backdate(db, r.seq, alice.id, 40)
  }
  let turns = 0
  let slices = 0
  const r = await drainAsync(offloadPass(db, { days: 30, mediaDir, batchSize: 2 }), {
    yieldFn: () => new Promise((resolve) => setImmediate(() => { turns += 1; resolve() })),
    onSlice: () => { slices += 1 },
  })
  assert.deepEqual(r, { offloaded: 5 })
  assert.equal(turns, 3, '5 rows in pages of 2: a yield after each page')
  assert.equal(slices, 4, 'the last stretch finds the empty page')
})

test('offloadPass counts skipped live-log rows toward a page, so a run of them never becomes one long stretch', async () => {
  const { offloadPass, drainAsync } = await import('../src/retention.js')
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  for (let i = 0; i < 6; i++) {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { live_log: true, snippet: `l${i}` } })
    backdate(db, r.seq, alice.id, 40)
  }
  const due = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: 'due', output: 'x'.repeat(100) } })
  backdate(db, due.seq, alice.id, 39)
  let turns = 0
  const r = await drainAsync(offloadPass(db, { days: 30, mediaDir, batchSize: 2 }), {
    yieldFn: () => new Promise((resolve) => setImmediate(() => { turns += 1; resolve() })),
  })
  assert.deepEqual(r, { offloaded: 1 })
  assert.equal(turns, 4, '6 skipped rows and 1 due row in pages of 2')
})

test('drainAsync stops at the next yield once shouldStop is true, and returns null', async () => {
  const { offloadPass, drainAsync } = await import('../src/retention.js')
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  for (let i = 0; i < 4; i++) {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: `s${i}`, output: 'x'.repeat(100) } })
    backdate(db, r.seq, alice.id, 40)
  }
  const r = await drainAsync(offloadPass(db, { days: 30, mediaDir, batchSize: 1 }), { shouldStop: () => true })
  assert.equal(r, null)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM events WHERE blob_ref IS NOT NULL').get().n, 1, 'only the first batch ran')
})

test('offloadPass reads each page after its pause: a row rewritten meanwhile is judged on its new payload', async () => {
  const { offloadPass } = await import('../src/retention.js')
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const seqs = []
  for (let i = 0; i < 3; i++) {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: `s${i}`, output: 'x'.repeat(100) } })
    backdate(db, r.seq, alice.id, 40 - i)
    seqs.push(r.seq)
  }
  const gen = offloadPass(db, { days: 30, mediaDir, batchSize: 1 })
  assert.equal(gen.next().done, false) // first page offloaded, paused
  const live = JSON.stringify({ live_log: true, snippet: 'streamed' })
  db.prepare('UPDATE events SET payload=? WHERE user_id=? AND seq=?').run(live, alice.id, seqs[1])
  let r = gen.next()
  while (!r.done) r = gen.next()
  assert.deepEqual(r.value, { offloaded: 2 })
  const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, seqs[1])
  assert.equal(row.payload, live, 'a live log is runExpireLogs\' to handle, never offloaded')
  assert.equal(row.blob_ref, null)
  assert.ok(db.prepare('SELECT blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, seqs[2]).blob_ref)
  const plan = db.prepare(
    "EXPLAIN QUERY PLAN SELECT rowid AS rid, user_id, seq, ts, payload FROM events WHERE type='tool_output' AND ts<? AND blob_ref IS NULL " +
    'AND ts >= ? AND (ts > ? OR rowid > ?) ORDER BY ts, rowid LIMIT ?'
  ).all(1, 0, 0, 0, 1).map((p) => p.detail).join(' | ')
  assert.match(plan, /idx_events_offload_pending \(ts>\? AND ts<\?\)/, 'the cursor seeks: both ts bounds on the index')
  assert.doesNotMatch(plan, /TEMP B-TREE/, 'pages walk the index in order, no sort')
})

test('offloadPass pages through rows that share a timestamp without skipping or repeating any', async () => {
  const { offloadPass } = await import('../src/retention.js')
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const ts = Date.now() - 40 * 86400000
  for (let i = 0; i < 5; i++) {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: `s${i}`, output: 'x'.repeat(100) } })
    db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(ts, alice.id, r.seq)
  }
  const gen = offloadPass(db, { days: 30, mediaDir, batchSize: 2 })
  let r = gen.next()
  while (!r.done) r = gen.next()
  assert.deepEqual(r.value, { offloaded: 5 })
  assert.equal(db.prepare('SELECT COUNT(*) n FROM blobs').get().n, 5)
})

test('the scheduled retention pass yields: a timer fires while it runs', async (t) => {
  const { startTestServer } = await import('./helpers.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-retention-yield-'))
  const dbPath = path.join(dir, 'test.db')
  const preDb = openDb(dbPath)
  const alice = await createUser(preDb, 'alice', 'pw')
  upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
  preDb.close()
  // The pass at boot is synchronous and finds nothing; the rows below are
  // written after it, so the first timed (asynchronous) pass picks them up.
  const s = await startTestServer({ dbPath, retentionDays: 30, retentionIntervalMs: 100 })
  t.after(() => s.close())
  for (let i = 0; i < 300; i++) {
    const r = append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: `s${i}`, output: 'x'.repeat(200) } })
    s.db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 40 * 86400000, alice.id, r.seq)
  }
  const pending = () => s.db.prepare('SELECT COUNT(*) n FROM events WHERE type=\'tool_output\' AND blob_ref IS NULL').get().n
  let sawMidPass = false
  const deadline = Date.now() + 10000
  while (pending() > 0 && Date.now() < deadline) {
    if (pending() < 300) sawMidPass = true
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.equal(pending(), 0, 'the pass finished')
  assert.ok(sawMidPass, 'the loop ran between batches of the pass')
})

test('expireLogsPass reads and yields in pages of batchSize, reads each page fresh (a row edited while paused is left alone), and stops when closed', async () => {
  const { expireLogsPass } = await import('../src/retention.js')
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const seqs = []
  for (let i = 0; i < 7; i++) {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { live_log: true, command: `c${i}`, snippet: 'out' } })
    db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 48 * 3600000, alice.id, r.seq)
    seqs.push(r.seq)
  }
  const expiredCount = () => db.prepare("SELECT COUNT(*) n FROM events WHERE json_extract(payload,'$.expired') = 1").get().n
  const gen = expireLogsPass(db, { hours: 24, mediaDir, batchSize: 2 })
  assert.equal(gen.next().done, false)
  assert.equal(expiredCount(), 2, 'exactly one page before the first yield')
  // A row that stops being a live log while paused is simply not in the next page.
  const rewritten = JSON.stringify({ command: 'edited', snippet: 'new' })
  db.prepare('UPDATE events SET payload=? WHERE user_id=? AND seq=?').run(rewritten, alice.id, seqs[2])
  assert.equal(gen.next().done, false)
  assert.equal(db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, seqs[2]).payload, rewritten, 'a row that is no longer a live log is left alone')
  assert.equal(expiredCount(), 4, 'the next page holds the next two live logs')
  // Closed before the last page (as a stopped drainAsync closes it): the
  // remaining rows survive and the next pass takes them.
  gen.return()
  assert.equal(expiredCount(), 4)
  assert.deepEqual(runExpireLogs(db, { hours: 24, mediaDir }), { expired: 2 })
})

test('expireLogsPass pages past rows it cannot expire instead of re-reading them', async () => {
  const { expireLogsPass, drainAsync } = await import('../src/retention.js')
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // live_log truthy but not `true`: matches the SQL filter, skipped by the
  // JS guard, never leaves the filter. Pages of 2 must still reach the rest.
  for (let i = 0; i < 4; i++) {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { live_log: 1, command: `s${i}` } })
    db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 49 * 3600000, alice.id, r.seq)
  }
  for (let i = 0; i < 3; i++) {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { live_log: true, command: `c${i}` } })
    db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - 48 * 3600000, alice.id, r.seq)
  }
  const r = await drainAsync(expireLogsPass(db, { hours: 24, mediaDir, batchSize: 2 }), {
    yieldFn: () => new Promise((resolve) => setImmediate(resolve)),
  })
  assert.deepEqual(r, { expired: 3 })
})

test('runOffload offloads a payload whose live_log, expired and blob_expired flags are all false', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const flags = [{ live_log: false }, { expired: false }, { blob_expired: false }]
  const seqs = flags.map((f, i) => {
    const r = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-2', type: 'tool_output', payload: { command: `c${i}`, snippet: 'output', ...f } })
    backdate(db, r.seq, alice.id, 40)
    return r.seq
  })
  assert.equal(runOffload(db, { days: 30, mediaDir }).offloaded, 3)
  for (const seq of seqs) {
    const row = db.prepare('SELECT payload, blob_ref FROM events WHERE user_id=? AND seq=?').get(alice.id, seq)
    assert.ok(row.blob_ref, 'false-valued flag stays eligible for offload')
    assert.equal(JSON.parse(row.payload).blob_ref, row.blob_ref)
  }
})

test('the first retention pass defaults to two minutes, runs async, accepts an override, and is cancelled on close', async (t) => {
  // Exercise scheduling without opening a socket.
  t.mock.method(http.Server.prototype, 'listen', function (_port, _bind, ready) { queueMicrotask(ready); return this })
  t.mock.method(http.Server.prototype, 'address', () => ({ port: 0 }))
  const { startTestServer } = await import('./helpers.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-retention-delay-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const delay of [undefined, 200, 0]) {
    const dbPath = path.join(dir, `delay-${delay}.db`)
    const preDb = openDb(dbPath)
    const alice = await createUser(preDb, 'alice', 'pw')
    upsertConversation(preDb, { id: 'c1', ownerUserId: alice.id })
    const r = append(preDb, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'tool_output', payload: { snippet: 'deferred' } })
    backdate(preDb, r.seq, alice.id, 40)
    preDb.close()

    const s = await startTestServer({ dbPath, retentionInitialDelayMs: delay })
    const blobRef = () => s.db.prepare('SELECT blob_ref FROM events WHERE seq=?').get(r.seq).blob_ref
    if (delay !== 0) {
      assert.equal(blobRef(), null)
      t.mock.timers.tick((delay ?? 120000) - 1)
      assert.equal(blobRef(), null)
      t.mock.timers.tick(1)
      // The delayed pass is the async one: it starts on the timer, not
      // inside it, and finishes after yielding to the loop.
      for (let i = 0; i < 50 && !blobRef(); i++) await new Promise((resolve) => setImmediate(resolve))
    }
    assert.ok(blobRef(), 'the first pass ran at the configured delay')
    await s.close()
  }
  const errors = t.mock.method(console, 'error', () => {})
  const s = await startTestServer({ retentionInitialDelayMs: 200 })
  await s.close()
  t.mock.timers.tick(200)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(errors.mock.callCount(), 0, 'closed server must not run retention against its closed database')
})

// ---------------------------------------------------------------------------
// reapMediaPass yields (25 Nov 2026: one synchronous reap of 3377 blobs held
// the journal for 638 s, a LIKE over every item comment per blob)
// ---------------------------------------------------------------------------

test('reapMediaPass hands the loop back every sliceSize blobs and reaps what runReapMedia reaps', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // 10 x 100 = 1000 used, quota 1000: down to 700 means the oldest 3 go;
  // with a high-water of 50% and low of 10%, 9 go.
  const seeded = Array.from({ length: 10 }, (_, i) => seedAttachment(db, mediaDir, { userId: alice.id, bytes: 100, daysAgo: 50 - i }))
  const gen = reapMediaPass(db, { quotaBytes: 1000, highPct: 50, lowPct: 10, sliceSize: 2 })
  let yields = 0
  let r
  for (;;) {
    const step = gen.next()
    if (step.done) { r = step.value; break }
    yields += 1
  }
  assert.deepEqual(r, { reaped: 9, bytesFreed: 900 })
  assert.equal(yields, 4, '9 blobs in stretches of 2 is 4 yields (none after the last)')
  assert.ok(getBlob(db, seeded[9].blob.id), 'the newest stays')
})

test('a comment added between stretches is tombstoned with the blob it names', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const first = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 30 })
  const second = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 20 })
  seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 10 })
  const gen = reapMediaPass(db, { quotaBytes: 1000, highPct: 80, lowPct: 40, sliceSize: 1 })
  assert.equal(gen.next().done, false, 'yields after the first blob')
  assert.equal(getBlob(db, first.blob.id), undefined)
  // While the loop is free, someone attaches the second blob to a comment.
  const c = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: second.blob.id, mime: 'application/pdf', name: 'doc.pdf', size: 300 }] }).comment
  drainSync(gen)
  assert.equal(getBlob(db, second.blob.id), undefined)
  const [entry] = JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(c.id).attachments)
  assert.equal(entry.expired, true, 'the comment added mid-pass must not point at a deleted blob without saying so')
})

test('an orphan attached to an item comment between stretches is kept', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const old = Date.now() - 3 * 86400000
  const orphans = [0, 1].map(() => seedBlob(db, mediaDir, { userId: alice.id, bytes: 400, contentType: 'image/png' }))
  for (const o of orphans) db.prepare('UPDATE blobs SET created_at=? WHERE id=?').run(old, o.id)
  seedAttachment(db, mediaDir, { userId: alice.id, bytes: 200, daysAgo: 10 })
  const gen = reapMediaPass(db, { quotaBytes: 1000, highPct: 50, lowPct: 10, sliceSize: 1 })
  assert.equal(gen.next().done, false)
  const reapedFirst = orphans.find((o) => !getBlob(db, o.id))
  const late = orphans.find((o) => o !== reapedFirst)
  addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: late.id, mime: 'image/png', name: 'late.png', size: 400 }] })
  drainSync(gen)
  assert.ok(reapedFirst, 'one orphan went in the first stretch')
  assert.ok(getBlob(db, late.id), 'an orphan a comment now names is no longer garbage')
  assert.ok(fs.existsSync(late.diskPath))
})

test('commentsByBlob indexes each comment once per blob it names and reports unreadable ones', async () => {
  const { db, alice } = await setup()
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const both = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [
    { blob_ref: 'blob-a', mime: 'image/png', name: 'a.png', size: 1 },
    { blob_ref: 'blob-a', mime: 'image/png', name: 'a2.png', size: 1 },
    { blob_ref: 'blob-b', mime: 'image/png', name: 'b.png', size: 1 },
  ] }).comment
  const broken = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: 'blob-c', mime: 'image/png', name: 'c.png', size: 1 }] }).comment
  db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run('[{"blob_ref":"blob-c", broken', broken.id)
  const index = commentsByBlob(db, alice.id)
  assert.deepEqual(index.holders('blob-a').map((h) => h.id), [both.id])
  assert.equal(index.holders('blob-a')[0], index.holders('blob-b')[0], 'one parsed copy per comment, shared')
  assert.deepEqual(index.holders('blob-c'), [])
  assert.equal(index.unreadable('blob-c'), true)
  assert.equal(index.unreadable('blob-a'), false)
})

test('a kept copy purged while the pass yields no longer counts, so the owner\'s own blobs stay', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // Two kept copies (300 each) and one own attachment (300): 900 used.
  // Quota 1000, high 50% (500), low 40% (400): dropping both copies is enough.
  const keep = (id, at) => {
    const file = path.join(mediaDir, `${id}.bin`)
    fs.writeFileSync(file, Buffer.alloc(300, 7))
    db.prepare('INSERT INTO fed_media(id, fg_id, user_id, ref, mime, size, sha256, disk_path, fetched_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, 'fg1', alice.id, id, 'image/png', 300, '0'.repeat(64), file, at, at)
    return file
  }
  keep('copy-x', 1)
  const y = keep('copy-y', 2)
  const own = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 30 })
  const gen = reapMediaPass(db, { quotaBytes: 1000, highPct: 50, lowPct: 40, sliceSize: 1 })
  assert.equal(gen.next().done, false, 'yields after dropping copy-x')
  // Meanwhile the replica purge removes copy-y (an inactive share).
  db.prepare('DELETE FROM fed_media WHERE id=?').run('copy-y')
  fs.unlinkSync(y)
  const r = drainSync(gen)
  assert.equal(r.reaped, 1, 'only copy-x was this pass\'s doing')
  assert.ok(getBlob(db, own.blob.id), 'usage is 300 now: the owner\'s attachment must stay')
})

test('a blob that an unreadable comment names is never deleted, and its readable holders keep their references', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const a = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 600, daysAgo: 30 })
  const ok = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: a.blob.id, mime: 'application/pdf', name: 'a.pdf', size: 600 }] }).comment
  const bad = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: a.blob.id, mime: 'application/pdf', name: 'a.pdf', size: 600 }] }).comment
  db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(`[{"blob_ref":"${a.blob.id}", broken`, bad.id)
  // The candidate queries read every comment with json_each, so today a
  // malformed row stops the pass before anything is deleted; the
  // unreadable() guard in the delete loop keeps it safe if that changes.
  let r
  try { r = runReapMedia(db, { quotaBytes: 1000, highPct: 50, lowPct: 10 }) } catch (err) { assert.match(String(err), /malformed JSON/) }
  if (r) assert.equal(r.reaped, 0)
  assert.ok(getBlob(db, a.blob.id))
  assert.ok(fs.existsSync(a.blob.diskPath))
  assert.equal(JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(ok.id).attachments)[0].expired, undefined)
})

// 18 Dec 2026: the reap's orphan statement checked each of the user's blobs
// against item_refs with a correlated NOT EXISTS, which SQLite runs as a
// co-routine: the json_each scan of every item comment ran once per blob,
// and on production one statement held the event loop for 853 s. Every
// statement the reap prepares over item_refs must build the list once.
test('media reap: no statement re-scans item comments once per blob (item_refs is built once)', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // Over quota, with an aged orphan (the orphans statement runs) and a
  // tool blob that keeps the floor above target (floorParts runs too).
  seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 750, daysAgo: 90 })
  const orphan = seedBlob(db, mediaDir, { userId: alice.id, bytes: 50, contentType: 'image/png', fill: 7 })
  db.prepare('UPDATE blobs SET created_at=? WHERE id=?').run(Date.now() - 2 * 86400000, orphan.id)
  seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 5 })
  const seen = []
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => { if (sql.includes('item_refs')) seen.push(sql); return prepare(sql) }
  t.after(() => { db.prepare = prepare })
  const mute = t.mock.method(console, 'warn', () => {})
  t.after(() => mute.mock.restore())
  runReapMedia(db, { quotaBytes: 1000 })
  db.prepare = prepare
  assert.equal(seen.length, 2, 'the orphans and floorParts statements')
  for (const sql of seen) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...sql.match(/\?/g).map(() => 1))
    const byId = new Map(plan.map((r) => [r.id, r]))
    const underCorrelated = (r) => {
      for (let p = byId.get(r.parent); p; p = byId.get(p.parent)) if (/CORRELATED/.test(p.detail)) return true
      return false
    }
    const rescans = plan.filter((r) => /item_refs|SCAN ic\b/.test(r.detail) && underCorrelated(r))
    assert.deepEqual(rescans.map((r) => r.detail), [], `item_refs must not be re-run per row:\n${sql}`)
  }
})

// On a large journal (850k events, 107k blobs) the chat-attachment
// statement walked every event the user has, and the item-attachment one
// walked the whole attachment list once per blob. Together they held the
// event loop for 80 to 155 s, every 6 hours. Each must start from the short
// list (attachment events, commented attachments) and look its blobs up by id.
test('media reap: the candidate statements start from the attachments, not from every event or blob', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 750, daysAgo: 90 })
  seedAttachment(db, mediaDir, { userId: alice.id, bytes: 300, daysAgo: 5 })
  const seen = []
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => { if (/AS oldestTs/.test(sql)) seen.push(sql); return prepare(sql) }
  t.after(() => { db.prepare = prepare })
  const mute = t.mock.method(console, 'warn', () => {})
  t.after(() => mute.mock.restore())
  runReapMedia(db, { quotaBytes: 1000 })
  db.prepare = prepare
  assert.equal(seen.length, 2, 'the chat and item candidate statements')
  for (const sql of seen) {
    const steps = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...sql.match(/\?/g).map(() => 1)).map((r) => r.detail)
    assert.ok(steps.some((d) => /^SEARCH b USING .*\(id=\?\)/.test(d)), `blobs are looked up by id:\n${steps.join('\n')}`)
    assert.deepEqual(steps.filter((d) => /^(SCAN|SEARCH) e\b/.test(d) && !d.includes('idx_events_media')), [], 'chat events come from the attachment index only')
  }
})

test('media reap: the lists it deletes from are read in one stretch; only the refusal warning gets its own', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 90 })
  const mute = t.mock.method(console, 'warn', () => {})
  t.after(() => mute.mock.restore())
  const stretches = []
  let reads = []
  const prepare = db.prepare.bind(db)
  const names = [[/UNION ALL/, 'totals'], [/ORDER BY b\.created_at/, 'orphans'], [/AS toolBytes/, 'warning'], [/idx_events_media/, 'chats'], [/WITH refs AS/, 'items']]
  db.prepare = (sql) => {
    const st = prepare(sql)
    const name = names.find(([re]) => re.test(sql))?.[1]
    if (name) for (const m of ['all', 'get']) { const f = st[m].bind(st); st[m] = (...a) => { reads.push(name); return f(...a) } }
    return st
  }
  t.after(() => { db.prepare = prepare })
  const pass = reapMediaPass(db, { quotaBytes: 1000 })
  for (let r = pass.next(); ; r = pass.next()) { stretches.push(reads); reads = []; if (r.done) break }
  assert.deepEqual(stretches, [['totals', 'orphans', 'chats', 'items'], ['warning']])
})

test('media reap: each user starts from what they hold at their turn, not from a total read before a yield', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const bob = await createUser(db, 'bob', 'pw2')
  upsertConversation(db, { id: 'c2', ownerUserId: bob.id, title: 'B' })
  seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 950, daysAgo: 90 }) // refused: only the warning's yield
  const oldest = seedAttachment(db, mediaDir, { userId: bob.id, convoId: 'c2', bytes: 400, daysAgo: 9 })
  seedAttachment(db, mediaDir, { userId: bob.id, convoId: 'c2', bytes: 300, daysAgo: 8 })
  const newest = seedAttachment(db, mediaDir, { userId: bob.id, convoId: 'c2', bytes: 250, daysAgo: 7 })
  const mute = t.mock.method(console, 'warn', () => {})
  t.after(() => mute.mock.restore())
  const pass = reapMediaPass(db, { quotaBytes: 1000 })
  assert.equal(pass.next().done, false, "yields before alice's warning")
  // While the loop is free, 250 of bob's 950 bytes go some other way.
  db.prepare('DELETE FROM blobs WHERE id=?').run(newest.blob.id)
  assert.deepEqual(drainSync(pass), { reaped: 0, bytesFreed: 0 }, 'bob is at 700, under the mark')
  assert.ok(getBlob(db, oldest.blob.id), "bob's oldest attachment stays")
})

test('media reap: a turn that reaps nothing never leaves its comment index to the next user', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const bob = await createUser(db, 'bob', 'pw2')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'A' })
  upsertConversation(db, { id: 'c2', ownerUserId: bob.id, title: 'B' })
  const itemOf = (user, convo) => createItem(db, { userId: user.id, kind: 'task', title: 'T', originConvoId: convo, originDeviceId: 1, createdBy: 'agent' }).item
  const attach = (user, item, blob) => addComment(db, { userId: user.id, itemId: item.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: blob.id, mime: 'application/pdf', name: 'a.pdf', size: 1 }] }).comment
  // Valid JSON that is not a list: the candidate queries read it, and
  // commentsByBlob reports it as unreadable, so the blob it names stays.
  const garble = (comment, blob) => db.prepare('UPDATE item_comments SET attachments=?, created_at=1 WHERE id=?').run(JSON.stringify({ a: { blob_ref: blob.id } }), comment.id)
  const aliceItem = itemOf(alice, 'c1')
  const bobItem = itemOf(bob, 'c2')
  const alices = seedBlob(db, mediaDir, { userId: alice.id, bytes: 950 })
  garble(attach(alice, aliceItem, alices), alices)
  const bobsHeld = seedBlob(db, mediaDir, { userId: bob.id, bytes: 450 })
  garble(attach(bob, bobItem, bobsHeld), bobsHeld)
  const bobsNamed = seedBlob(db, mediaDir, { userId: bob.id, bytes: 500 })
  const named = attach(bob, bobItem, bobsNamed)

  const r = runReapMedia(db, { quotaBytes: 1000 })

  assert.ok(getBlob(db, alices.id), "alice's only candidate is held, so her turn reaps nothing")
  assert.ok(getBlob(db, bobsHeld.id), 'a blob an unreadable comment of bob names stays')
  assert.ok(fs.existsSync(bobsHeld.diskPath))
  assert.equal(getBlob(db, bobsNamed.id), undefined)
  const [entry] = JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(named.id).attachments)
  assert.equal(entry.expired, true, "bob's comment says its file is gone")
  assert.deepEqual(r, { reaped: 1, bytesFreed: 500 })
})

test('media reap: the refusal counts a file an item comment names as a tool log only when a tool log names it', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T' })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const attach = (blob) => addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: blob.id, mime: 'application/pdf', name: 'a.pdf', size: 1 }] })
  seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 650, daysAgo: 90 })
  attach(seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 100, daysAgo: 90 }).blob)
  // In a comment and in a text message: the reaper could delete this one.
  const both = seedBlob(db, mediaDir, { userId: alice.id, bytes: 200 })
  attach(both)
  append(db, { userId: alice.id, convoId: 'c1', sender: 'user:alice', type: 'text', payload: { body: 'see file' }, blobRef: both.id })
  const warned = []
  const mute = t.mock.method(console, 'warn', (l) => warned.push(l))
  t.after(() => mute.mock.restore())
  assert.equal(runReapMedia(db, { quotaBytes: 1000 }).reaped, 0)
  assert.match(warned.join('\n'), /holds 950 blob bytes but 750 are un-reapable \(now: 750 in tool logs.*, 0 in uploads.*; 0 of the un-reapable bytes in neither\)/)
})

test('media reap: an upload while the kept copies go is in the total the refusal is decided on', async (t) => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  // 650 in a tool log, 250 attached, one kept copy of 2: over the 900 mark.
  seedToolBlob(db, mediaDir, { userId: alice.id, bytes: 650, daysAgo: 90 })
  const own = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 250, daysAgo: 30 })
  const file = path.join(mediaDir, 'copy.bin')
  fs.writeFileSync(file, Buffer.alloc(2, 7))
  db.prepare('INSERT INTO fed_media(id, fg_id, user_id, ref, mime, size, sha256, disk_path, fetched_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('copy', 'fg1', alice.id, 'copy', 'image/png', 2, '0'.repeat(64), file, 1, 1)
  const warned = []
  const mute = t.mock.method(console, 'warn', (l) => warned.push(l))
  t.after(() => mute.mock.restore())
  const pass = reapMediaPass(db, { quotaBytes: 1000, sliceSize: 1 })
  assert.equal(pass.next().done, false, 'yields after dropping the copy')
  // 50 fresh bytes: 700 can not be reaped now, so the 700 target is out of reach.
  seedBlob(db, mediaDir, { userId: alice.id, bytes: 50, fill: 3 })
  assert.equal(pass.next().done, false, 'refused: the yield before the warning')
  // And 40 more before the warning reads its parts.
  seedBlob(db, mediaDir, { userId: alice.id, bytes: 40, fill: 4 })
  assert.equal(drainSync(pass).reaped, 1, 'only the copy')
  assert.ok(getBlob(db, own.blob.id), 'deleting the attachment could not have reached the target')
  assert.match(warned.join('\n'), /\(now: 650 in tool logs.*, 90 in uploads under 24h old; 0 of the un-reapable bytes in neither\)/)
  assert.match(warned.join('\n'), /holds 950 blob bytes but 700 are un-reapable/, 'both numbers from the total read after the copy went')
})

test('the media quota total is read from an index alone, never row by row', async () => {
  const { db, alice } = await setup()
  const plan = (sql, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).filter((d) => /\bblobs\b/.test(d))
  for (const steps of [
    plan('SELECT COALESCE(SUM(size),0) FROM blobs WHERE owner_user_id=?', alice.id),
    plan('SELECT owner_user_id AS userId, size FROM blobs'),
  ]) {
    assert.equal(steps.length, 1)
    assert.match(steps[0], /COVERING INDEX idx_blobs_owner_size/)
  }
})

test('media reap: an attachment entry with no blob_ref does not stop aged orphans being reaped', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const file = seedAttachment(db, mediaDir, { userId: alice.id, bytes: 500, daysAgo: 10 })
  const orphan = seedBlob(db, mediaDir, { userId: alice.id, bytes: 600, contentType: 'image/png', fill: 8 })
  db.prepare('UPDATE blobs SET created_at=? WHERE id=?').run(Date.now() - 2 * 86400000, orphan.id)
  // A hand-written or legacy row: one entry with no blob_ref. Its NULL in
  // the item_refs list would make every `NOT IN` unknown, so no orphan
  // would ever be found and the reap would fall through to the attachment.
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const c = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: 'x' }).comment
  db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify([{ name: 'legacy.png', mime: 'image/png' }]), c.id)

  const r = runReapMedia(db, { quotaBytes: 1000 })
  assert.deepEqual(r, { reaped: 1, bytesFreed: 600 })
  assert.equal(getBlob(db, orphan.id), undefined, 'aged orphan must be reaped')
  assert.ok(getBlob(db, file.blob.id), 'the visible attachment must survive')
})

test('media reap: an aged blob only an item comment names is not an orphan', async () => {
  const { db, alice } = await setup()
  const mediaDir = tmpMediaDir()
  const named = seedBlob(db, mediaDir, { userId: alice.id, bytes: 950, contentType: 'image/png', fill: 9 })
  db.prepare('UPDATE blobs SET created_at=? WHERE id=?').run(Date.now() - 2 * 86400000, named.id)
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'c1', originDeviceId: 1, createdBy: 'agent' }).item
  const c = addComment(db, { userId: alice.id, itemId: it.id, author: 'user', deviceId: 1, body: '', attachments: [{ blob_ref: named.id, mime: 'image/png', name: 's.png', size: 950 }] }).comment
  const r = runReapMedia(db, { quotaBytes: 1000 })
  // Reaped as an item attachment (tombstoned in its thread), never silently
  // as an orphan with its thread left pointing at nothing.
  assert.equal(r.reaped, 1)
  const att = JSON.parse(db.prepare('SELECT attachments FROM item_comments WHERE id=?').get(c.id).attachments)[0]
  assert.equal(att.expired, true, 'its thread entry must be tombstoned')
})
