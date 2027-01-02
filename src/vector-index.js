// Per-user vector index over search_docs. One row per doc that has been
// embedded. A doc whose body changes loses its vector (trigger below), and
// vectors from a different embedding model are dropped before a pass, so
// "pending" is "a doc with no vector". Triggers keep those doc ids in
// search_vectors_pending, so an idle pass reads one empty table. An
// anti-join of search_docs against search_vectors instead touches every
// vector's page (about 1.5 KB a row): on a few hundred thousand docs that
// held the event loop for close to half a second every 30 seconds.
import { createHash } from 'node:crypto'
import { yieldTurn } from './background.js'
import { timed } from './stall-log.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS search_vectors(
  doc_id    INTEGER PRIMARY KEY,
  user_id   INTEGER NOT NULL,
  model     TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  vec       BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_vectors_user ON search_vectors(user_id);
CREATE TRIGGER IF NOT EXISTS search_vectors_doc_ad AFTER DELETE ON search_docs BEGIN
  DELETE FROM search_vectors WHERE doc_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS search_vectors_doc_au AFTER UPDATE OF body ON search_docs
  WHEN old.body IS NOT new.body BEGIN
  DELETE FROM search_vectors WHERE doc_id = new.id;
END;
CREATE TABLE IF NOT EXISTS search_vectors_pending(doc_id INTEGER PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS search_vectors_pending_doc_ai AFTER INSERT ON search_docs BEGIN
  INSERT OR IGNORE INTO search_vectors_pending(doc_id) VALUES (new.id);
END;
CREATE TRIGGER IF NOT EXISTS search_vectors_pending_doc_ad AFTER DELETE ON search_docs BEGIN
  DELETE FROM search_vectors_pending WHERE doc_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS search_vectors_pending_vec_ai AFTER INSERT ON search_vectors BEGIN
  DELETE FROM search_vectors_pending WHERE doc_id = new.doc_id;
END;
CREATE TRIGGER IF NOT EXISTS search_vectors_pending_vec_au AFTER UPDATE ON search_vectors BEGIN
  DELETE FROM search_vectors_pending WHERE doc_id = new.doc_id;
END;
CREATE TRIGGER IF NOT EXISTS search_vectors_pending_vec_ad AFTER DELETE ON search_vectors
  WHEN EXISTS (SELECT 1 FROM search_docs WHERE id = old.doc_id) BEGIN
  INSERT OR IGNORE INTO search_vectors_pending(doc_id) VALUES (old.doc_id);
END;`

// Every way a doc can lose its vector (an edited body, a model change, a
// malformed row, a plain DELETE) goes through a delete on search_vectors,
// so the delete trigger is what puts the doc back on the pending list; a
// new doc goes on it by the insert trigger; storing a vector takes it off.
// A database from before the pending list fills it once, here, with the
// one full anti-join; after that it is kept by the triggers alone.
export function ensureVectorSchema(db) {
  const hadPending = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_vectors_pending'").get()
  db.transaction(() => {
    db.exec(SCHEMA)
    if (!hadPending) {
      db.exec(`INSERT OR IGNORE INTO search_vectors_pending(doc_id)
        SELECT d.id FROM search_docs d WHERE NOT EXISTS (SELECT 1 FROM search_vectors v WHERE v.doc_id = d.id)`)
    }
  })()
}

const hashOf = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)

// better-sqlite3 re-registers a same-named function without error (checked
// on 11.10.0), but there is no need to redo it every call: one registration
// per db handle, tracked here.
const hashFnRegistered = new WeakSet()
function ensureHashFn(db) {
  if (hashFnRegistered.has(db)) return
  db.function('sd_hash', { deterministic: true }, (s) => hashOf(s))
  hashFnRegistered.add(db)
}

// A BLOB column read back from better-sqlite3 is a Buffer whose byteOffset
// into its underlying ArrayBuffer is not guaranteed to be a multiple of 4
// (small Buffers are carved out of a shared pool at whatever offset is next
// free) — `new Float32Array(buf.buffer, buf.byteOffset, dim)` throws
// RangeError in that case. Copy the bytes out to a fresh, aligned
// ArrayBuffer only when needed. Exported so the unaligned path can be unit
// tested directly, without depending on better-sqlite3 ever actually
// handing back an odd byteOffset (in practice it always copies BLOB reads
// into a freshly allocated, 0-offset Buffer, so a round trip through a real
// db can't exercise this branch).
export function bufToVec(buf, dim) {
  if (buf.byteOffset % 4 === 0) return new Float32Array(buf.buffer, buf.byteOffset, dim)
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + dim * 4))
}

const purgedFor = new WeakMap()

// Embeds every doc that has no vector yet. One batch per event-loop turn,
// like the message backfill — better-sqlite3 is synchronous and the server
// must keep answering while a first full index runs. The pass walks doc ids
// upwards from a cursor, so each batch's query starts where the last one
// stopped instead of rescanning every doc already embedded.
// `onWrite` receives the vectors a batch actually stored ({ doc_id,
// user_id, vec }), so a vector store can fold them into its cache.
// `skipped` holds the docs the embedder failed on, as doc id -> hash of the
// body it failed on; pass the same Map to every pass in a process so such a
// body is tried once per process run, not on every sweep. A doc whose body
// has changed since (an edit, or the id reused by another doc) is tried
// again.
export async function runVectorIndexer(db, embedder, { batchSize = 32, shouldStop = () => false, pause = yieldTurn, log = () => {}, onWrite = () => {}, skipped = new Map() } = {}) {
  ensureHashFn(db)
  // Vectors from another model are never read, and keeping them would make
  // "pending" need a model comparison per doc; dropping them makes those
  // docs pending again. Only this process writes vectors, so once per
  // handle and model is enough.
  if (purgedFor.get(db) !== embedder.model) {
    db.prepare('DELETE FROM search_vectors WHERE model <> ?').run(embedder.model)
    purgedFor.set(db, embedder.model)
  }
  const pendingSql = db.prepare(`
    SELECT d.id, d.user_id, d.body FROM search_vectors_pending p
    JOIN search_docs d ON d.id = p.doc_id
    WHERE p.doc_id > ?
    ORDER BY p.doc_id
    LIMIT ?`)
  // `rows` is read, then `embedder.embedDocs` is awaited — with the real
  // model that can take hundreds of ms per batch, long enough for a doc to
  // be deleted or edited out from under it. The write below re-checks
  // `search_docs` INSIDE the same transaction: it inserts only when the doc
  // still exists with the exact body hash just embedded, so a doc deleted
  // meanwhile gets no vector at all (a plain VALUES insert would write an
  // orphan the delete trigger had no row to remove), and a doc edited
  // meanwhile gets no *stale* vector — it stays pending and is re-embedded,
  // with its new body, on the next pass. `user_id=excluded.user_id` on
  // conflict matters because `search_docs.id` has no AUTOINCREMENT
  // (src/search-docs.js): a reused id could otherwise leave a vector
  // tagged with a stale, possibly different, user_id. For the same reason
  // the owner reported to `onWrite` is the one the insert stored
  // (RETURNING), not the one on the row read before embedding.
  const upsert = db.prepare(`
    INSERT INTO search_vectors(doc_id, user_id, model, text_hash, vec)
      SELECT d.id, d.user_id, @model, @hash, @vec
      FROM search_docs d WHERE d.id = @id AND sd_hash(d.body) = @hash
    ON CONFLICT(doc_id) DO UPDATE SET
      user_id=excluded.user_id, model=excluded.model, text_hash=excluded.text_hash, vec=excluded.vec
    RETURNING user_id`)
  let embedded = 0
  let cursor = 0
  for (;;) {
    if (shouldStop()) break
    const page = timed('vector index page', () => pendingSql.all(cursor, batchSize))
    if (page.length === 0) break
    cursor = page[page.length - 1].id
    const rows = page.filter((r) => !skipped.has(r.id) || skipped.get(r.id) !== hashOf(r.body))
    if (rows.length === 0) continue
    const vecs = await embedRows(embedder, rows, { skipped, log })
    if (!vecs) break
    const written = []
    timed(() => `vector index write of ${rows.length}`, db.transaction(() => {
      rows.forEach((r, i) => {
        if (!vecs[i]) return
        const vec = Buffer.from(vecs[i].buffer, vecs[i].byteOffset, vecs[i].byteLength)
        const stored = upsert.get({ id: r.id, model: embedder.model, hash: hashOf(r.body), vec })
        if (stored) written.push({ doc_id: r.id, user_id: stored.user_id, vec: vecs[i] })
      })
    }))
    // Only a stored vector clears a doc's skip record. A body that changed
    // again while it was with the embedder had its vector refused above, and
    // may now be back to the text the embedder fails on.
    for (const w of written) skipped.delete(w.doc_id)
    embedded += written.length
    if (written.length) timed('vector store update', () => onWrite(written))
    log(`vector index: embedded ${embedded}`)
    await pause()
  }
  return { embedded }
}

// One doc the embedder throws on must not hold back the rest: when a batch
// fails, its docs are retried one at a time, and a doc that still fails
// while others in its batch succeed is added to `skipped` (with the hash of
// the body it failed on) and left without
// a vector. When every retry fails too, the embedder itself is the likely
// problem, not the docs: nothing is skipped and this returns null, so the
// caller ends the pass and the next sweep tries again. The exception is a
// batch made only of docs that were already skipped once and are being
// tried again after an edit. The other docs of their page are skipped ones
// the filter left out, so such a batch can be a single doc with nothing
// beside it to succeed, and ending the pass there would let it hold back
// every later doc on each sweep. For such a batch a short fixed text
// stands in for the missing neighbour: if the embedder takes it, the docs
// are skipped again for their new bodies and the pass goes on; if not, it
// is an outage as above. Returns one vector per row, or undefined for a
// doc that failed.
// A row here that is in `skipped` is there for an older body. That record
// is what marks it as a retry, so it is kept until the caller has stored
// the doc's vector (dropped) or the doc is skipped again (replaced).
// An error marked `unavailable` means the embedder could not be asked at all
// (src/embedder-process.js), so it says nothing about the doc: the docs from
// there on are left for a later sweep.
const PROBE_TEXT = 'probe'

async function embedRows(embedder, rows, { skipped, log }) {
  try {
    return await embedder.embedDocs(rows.map((r) => r.body))
  } catch (batchErr) {
    const out = []
    const failed = []
    for (const r of rows) {
      try {
        out.push((await embedder.embedDocs([r.body]))[0])
      } catch (err) {
        if (err.unavailable) break
        failed.push({ r, err })
        out.push(undefined)
      }
    }
    if (failed.length === out.length) {
      const works = rows.every((r) => skipped.has(r.id)) && await embedder.embedDocs([PROBE_TEXT]).then(() => true, () => false)
      if (!works) {
        log(`vector index: embedder failing (${batchErr.message}); stopping this pass`)
        return null
      }
    }
    for (const { r, err } of failed) {
      skipped.set(r.id, hashOf(r.body))
      log(`vector index: skipping doc ${r.id} for this run, the embedder failed on it (${err.message})`)
    }
    return out
  }
}

// Keeps the k best of `n` scores without sorting them all: a min-heap of
// row indices, so the cost is O(n log k). Returns indices, best first.
function topIndices(scores, n, k) {
  if (k <= 0) return []
  const heap = new Int32Array(k)
  let size = 0
  const less = (a, b) => scores[heap[a]] < scores[heap[b]]
  const swap = (a, b) => { const t = heap[a]; heap[a] = heap[b]; heap[b] = t }
  const down = (i) => {
    for (;;) {
      const l = 2 * i + 1, r = l + 1
      let m = i
      if (l < size && less(l, m)) m = l
      if (r < size && less(r, m)) m = r
      if (m === i) return
      swap(i, m); i = m
    }
  }
  for (let i = 0; i < n; i++) {
    if (size < k) {
      heap[size] = i
      let c = size++
      while (c > 0) {
        const p = (c - 1) >> 1
        if (!less(c, p)) break
        swap(c, p); c = p
      }
    } else if (scores[i] > scores[heap[0]]) {
      heap[0] = i
      down(0)
    }
  }
  const out = new Array(size)
  for (let j = size - 1; j >= 0; j--) { out[j] = heap[0]; heap[0] = heap[--size]; down(0) }
  return out
}

const IDLE_MS = 10 * 60_000

// MATRON_SEARCH_IDLE_MINUTES: how long a user's matrix outlives their last
// similar query. Loading it back reads every vector, which on a large journal
// with a slow disk takes many seconds, and searches in that time may answer
// without similar results; holding it costs about 1.5 KB per indexed doc.
// Anything but a positive number means the default.
export function vectorIdleMs(env = process.env) {
  const ms = Number(env.MATRON_SEARCH_IDLE_MINUTES) * 60_000
  return ms > 0 && Number.isFinite(ms) ? ms : IDLE_MS
}

// How long one batch of a matrix load may hold the event loop. A time, not a
// row count: a row costs microseconds from the page cache and a millisecond
// or more from a slow disk.
const LOAD_BATCH_MS = 20
// How long a search waits for its user's matrix before it answers without
// similar results. The load goes on for the searches after it.
const LOAD_WAIT_MS = 3000
// How long one slice of scoring a matrix may hold the event loop: with many
// docs, scoring them all in one go takes a few hundred milliseconds.
const SCORE_SLICE_MS = 20

// Per-user matrix cache: n×dim floats plus the doc ids, built lazily on a
// user's first similar query, in batches with the event loop free between
// them. One load per user at a time: every search that arrives meanwhile
// waits for that one. `upsertVectors` folds the indexer's freshly
// written vectors into any cached matrix in place (overwriting a doc's row,
// or appending), so indexing never forces a full reload. A doc deleted
// after its user's matrix was built keeps a cached row until the cache is
// dropped; the caller's filter re-checks every hit against search_docs, so
// such a row is never returned. A user's matrix is dropped after `idleMs`
// without a query, which bounds memory to the users actually searching.
// `shouldStop` ends a load between batches, before it touches the db again,
// so close() can shut the handle. `setIndexing`/`status` let the caller say "no similar tier yet" while a
// first full index run is in flight.
export function createVectorStore(db, embedder, {
  idleMs = IDLE_MS, now = Date.now, log = console.error, shouldStop = () => false,
  loadBatchMs = LOAD_BATCH_MS, loadWaitMs = LOAD_WAIT_MS, scoreSliceMs = SCORE_SLICE_MS, pause = yieldTurn, clock = () => performance.now(),
} = {}) {
  const dim = embedder.dim
  const cache = new Map()
  const loading = new Map() // user id → { entry, done }: a matrix being filled, never read before it is whole
  let indexing = true
  const evictIdle = () => {
    const t = now()
    for (const [u, e] of cache) if (t - e.usedAt > idleMs) cache.delete(u)
  }
  // A truncated or corrupt BLOB can't be read as a vector. Drop the row so the
  // indexer re-embeds the doc, rather than failing every query.
  const dropMalformed = (r) => {
    log(`vector index: dropping malformed vector for doc ${r.doc_id} (${r.vec.length} bytes, expected ${dim * 4})`)
    db.prepare('DELETE FROM search_vectors WHERE doc_id=?').run(r.doc_id)
  }
  // Walks the user's vectors by doc id, so each batch seeks to where the last
  // one stopped. A vector written meanwhile reaches the entry through
  // `upsertVectors` if its doc is behind the cursor, and through this walk
  // (perhaps as well) if it is ahead. Returns null when told to stop.
  const fill = async (userId, entry, before) => {
    // One user's load at a time: batches of several would run back to back
    // and hold the event loop for their sum.
    if (before) await before.catch(() => {})
    if (shouldStop()) return null
    // Sized from the user index alone, which has no vectors in it; `put`
    // grows the matrix if more arrive. Rows folded in while this load was
    // queued are committed, so the walk reads them: start empty.
    const n = db.prepare('SELECT COUNT(*) n FROM search_vectors WHERE user_id=?').get(userId).n
    entry.n = 0
    entry.rowOf.clear()
    entry.ids = new Int32Array(n)
    entry.mat = new Float32Array(n * dim)
    const after = db.prepare('SELECT doc_id, vec FROM search_vectors WHERE user_id=? AND model=? AND doc_id>? ORDER BY doc_id')
    let cursor = 0
    for (let done = false; !done;) {
      if (shouldStop()) return null
      timed(() => `vector store load batch, ${entry.n} vectors so far`, () => {
        const until = clock() + loadBatchMs
        const malformed = []
        done = true
        for (const r of after.iterate(userId, embedder.model, cursor)) {
          cursor = r.doc_id
          if (r.vec.length === dim * 4) put(entry, r.doc_id, bufToVec(r.vec, dim))
          else malformed.push(r)
          if (clock() >= until) { done = false; break }
        }
        // The connection takes no writes while the walk above is open.
        malformed.forEach(dropMalformed)
      })
      if (!done) await pause()
    }
    entry.usedAt = now()
    cache.set(userId, entry)
    return entry
  }
  const load = (userId) => {
    let l = loading.get(userId)
    if (!l) {
      const before = [...loading.values()].at(-1)?.done
      const entry = { ids: new Int32Array(0), mat: new Float32Array(0), n: 0, rowOf: new Map(), scoring: new Set(), usedAt: now() }
      l = { entry }
      loading.set(userId, l)
      // Logged here: a load can fail after every search waiting on it gave up.
      l.done = fill(userId, entry, before)
        .catch((err) => { log(`vector index: loading vectors failed (${err.message})`); throw err })
        .finally(() => loading.delete(userId))
    }
    return l.done
  }
  // The user's whole matrix, or null if it is not loaded within `loadWaitMs`.
  const matrixOf = async (userId) => {
    const cached = cache.get(userId)
    if (cached) return cached
    let timer
    const late = new Promise((r) => { timer = setTimeout(r, loadWaitMs, null) })
    try {
      return await Promise.race([load(userId), late])
    } finally {
      clearTimeout(timer)
    }
  }
  // The vectors of the given docs only, read straight from the table, as a
  // lookup by doc id. Same model filter and malformed-row rule as fill().
  const vectorsFor = (userId, docIds) => timed(() => `vector read of ${docIds.length} docs`, () => {
    const byId = new Map()
    const stmt = db.prepare('SELECT doc_id, vec FROM search_vectors WHERE doc_id IN (SELECT value FROM json_each(?)) AND user_id=? AND model=?')
    for (const r of stmt.all(JSON.stringify(docIds), userId, embedder.model)) {
      if (r.vec.length !== dim * 4) {
        dropMalformed(r)
        continue
      }
      byId.set(r.doc_id, bufToVec(r.vec, dim))
    }
    return (docId) => byId.get(docId) ?? null
  })
  const put = (entry, docId, vec) => {
    let row = entry.rowOf.get(docId)
    if (row === undefined) {
      if (entry.n === entry.ids.length) {
        const cap = Math.max(16, entry.n * 2)
        const ids = new Int32Array(cap); ids.set(entry.ids)
        const mat = new Float32Array(cap * dim); mat.set(entry.mat)
        entry.ids = ids; entry.mat = mat
      }
      row = entry.n++
      entry.ids[row] = docId
      entry.rowOf.set(docId, row)
    }
    entry.mat.set(vec, row * dim)
    for (const rewritten of entry.scoring) rewritten.add(row)
  }
  const dot = (mat, row, qv) => {
    let s = 0
    const o = row * dim
    for (let j = 0; j < dim; j++) s += mat[o + j] * qv[j]
    return s
  }
  // Every row's score, in slices with the event loop free between them. A row
  // rewritten during a pause is scored again at the end, so no doc is ranked
  // by a vector it no longer has. A doc added meanwhile is left for the next
  // search. Returns null when told to stop.
  const scoreAll = async (entry, qv) => {
    const { mat, n } = entry
    const scores = new Float32Array(n)
    const rewritten = new Set()
    entry.scoring.add(rewritten)
    try {
      let until = clock() + scoreSliceMs
      for (let i = 0; i < n; i++) {
        scores[i] = dot(mat, i, qv)
        if (i + 1 < n && clock() >= until) {
          await pause()
          if (shouldStop()) return null
          until = clock() + scoreSliceMs
        }
      }
    } finally {
      entry.scoring.delete(rewritten)
    }
    // `put` may have moved the matrix to new memory to make room.
    for (const row of rewritten) if (row < n) scores[row] = dot(entry.mat, row, qv)
    return scores
  }
  // An edit deletes a doc's stored vector, which makes the doc pending, but
  // its cached row still describes the old body until `upsertVectors`
  // overwrites it. That may never come if the new body can't be embedded,
  // so a pending doc's row is not used.
  const pendingRow = db.prepare('SELECT 1 FROM search_vectors_pending WHERE doc_id=?')
  const isPending = (docId) => pendingRow.get(docId) !== undefined
  return {
    // The k best docs passing `filter`, best first. Docs scoring below
    // `minScore` are never returned and never offered to the filter: a
    // caller that discards them anyway saves a filter call per doc, which
    // matters when the filter rejects most docs (a sparse `kinds` search).
    // null when the user's matrix is not loaded yet: see `matrixOf`.
    async similarDocs(userId, qv, filter, k, { minScore = -Infinity } = {}) {
      if (qv.length !== dim) {
        throw new Error(`similarDocs: queryVec length ${qv.length} does not match embedder dim ${dim}`)
      }
      evictIdle()
      const entry = await matrixOf(userId)
      if (!entry) return null
      entry.usedAt = now()
      const scores = await scoreAll(entry, qv)
      if (!scores) return null
      const { ids } = entry
      const n = scores.length
      let eligible = 0
      for (let i = 0; i < n; i++) if (scores[i] >= minScore) eligible++
      // Best-first until k docs pass the filter. Most queries need only the
      // first window; a filter that rejects many widens it, up to the docs
      // at or above the floor, without re-scoring and without asking the
      // filter about a doc twice.
      const seen = new Map()
      const passes = (docId) => {
        if (!seen.has(docId)) seen.set(docId, !isPending(docId) && !!filter(docId))
        return seen.get(docId)
      }
      for (let window = Math.min(eligible, Math.max(2 * k, 16)); ; window = Math.min(eligible, window * 4)) {
        const out = []
        for (const i of topIndices(scores, n, window)) {
          if (out.length >= k) break
          if (passes(ids[i])) out.push({ doc_id: ids[i], score: scores[i] })
        }
        if (out.length >= k || window >= eligible) return out
      }
    },
    // The scores of the given docs (the ones that have a vector), in the
    // order given. For a caller that knows its small candidate set (a
    // user's memories) and needs every score, not the best k of all docs.
    scoreDocs(userId, qv, docIds) {
      if (qv.length !== dim) {
        throw new Error(`scoreDocs: queryVec length ${qv.length} does not match embedder dim ${dim}`)
      }
      evictIdle()
      // A cached matrix answers at once. Without one, read just these docs'
      // vectors: building the user's whole matrix to score a few hundred
      // memories read every vector they have (tens of MB), and with the
      // cache dropped after IDLE_MS that happened again on the first
      // recall after each quiet spell, holding the event loop for a second
      // or more.
      const entry = cache.get(userId)
      if (entry) entry.usedAt = now()
      const vecOf = entry
        ? (docId) => { const row = entry.rowOf.get(docId); return row === undefined || isPending(docId) ? null : entry.mat.subarray(row * dim, (row + 1) * dim) }
        : vectorsFor(userId, docIds)
      const out = []
      for (const docId of docIds) {
        const v = vecOf(docId)
        if (!v) continue
        let s = 0
        for (let j = 0; j < dim; j++) s += v[j] * qv[j]
        out.push({ doc_id: docId, score: s })
      }
      return out
    },
    upsertVectors(rows) {
      evictIdle()
      for (const r of rows) {
        const entry = cache.get(r.user_id) ?? loading.get(r.user_id)?.entry
        if (entry) put(entry, r.doc_id, r.vec)
      }
    },
    setIndexing(v) { indexing = v },
    status() { return indexing ? 'indexing' : 'ready' },
  }
}
