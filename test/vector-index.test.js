// test/vector-index.test.js (spec 2026-10-12 unified search §5)
import test from 'node:test'
import assert from 'node:assert/strict'
import { fakeEmbedder } from '../src/embedder.js'
import { ensureVectorSchema, runVectorIndexer, createVectorStore, bufToVec, vectorIdleMs } from '../src/vector-index.js'
import { seed } from './search-fixtures.js'
import { createMission } from '../src/missions.js'
import { upsertConversation } from '../src/journal.js'
import { createHash } from 'node:crypto'
import { upsertMemory } from '../src/memories.js'

// createMission attaches its convoId to the new mission; a second
// createMission call on the SAME already-attached convoId returns the
// existing mission rather than making a new one (src/missions.js,
// test/search-all.test.js documents the same gotcha) — so a test needing
// two distinct missions gives each its own conversation.
function moreConvos(db, n) {
  for (let i = 0; i < n; i++) upsertConversation(db, { id: `c${i + 2}`, ownerUserId: 1, title: `c${i + 2}`, agentDeviceId: 1 })
}

test('indexer embeds every doc once, re-embeds a changed doc, drops a deleted one', async () => {
  const db = seed(); ensureVectorSchema(db)
  const emb = fakeEmbedder()
  const { mission } = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'alpha' })
  // createMission also creates a default project with the same title
  // (src/default-project.js), and search-docs.js indexes projects too — a
  // second, unrelated pending doc this test isn't about. Drop it so
  // "embeds every doc once" below is scoped to the mission's own doc.
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  assert.equal((await runVectorIndexer(db, emb)).embedded, 1)
  assert.equal((await runVectorIndexer(db, emb)).embedded, 0)
  db.prepare('UPDATE missions SET title=? WHERE id=?').run('bravo', mission.id)
  assert.equal((await runVectorIndexer(db, emb)).embedded, 1)
  db.prepare('DELETE FROM search_docs WHERE ref_id=?').run(mission.id)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors').get().n, 0)
})

test('similarDocs ranks by cosine and honours the filter', async () => {
  const db = seed(); ensureVectorSchema(db)
  const emb = fakeEmbedder({ vectors: { near: [1, 0], far: [0, 1], q: [0.9, 0.1] }, dim: 2 })
  moreConvos(db, 1)
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'near' })
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c2', title: 'far' })
  // See the note in the test above: drop the default projects' own docs so
  // this test's two docs are exactly the missions named 'near' and 'far'.
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  await runVectorIndexer(db, emb)
  const store = createVectorStore(db, emb)
  const qv = await emb.embedQuery('q')
  const hits = await store.similarDocs(1, qv, () => true, 5)
  const body = (id) => db.prepare('SELECT body FROM search_docs WHERE id=?').get(id).body
  assert.equal(body(hits[0].doc_id), 'near')
  assert.ok(hits[0].score > hits[1].score)
  assert.equal((await store.similarDocs(1, qv, (id) => body(id) !== 'near', 5)).length, 1)
})

test('loadEmbedder returns null (never throws) when the package or model is unavailable', async () => {
  const { loadEmbedder } = await import('../src/embedder.js')
  const e = await loadEmbedder({ modelDir: '/nonexistent/models', allowDownload: false, log: () => {} })
  assert.equal(e, null)
})

// better-sqlite3 copies a BLOB into a freshly
// allocated, 0-offset Buffer on read (checked directly: 50 reads of 8-12
// byte BLOBs all came back aligned), so a test that inserts an unaligned
// Buffer and reads it back through a real db never actually exercises
// bufToVec's copy branch — it passes even with that branch deleted. Test
// bufToVec directly instead, with a Buffer whose byteOffset is forced to 1
// (never a multiple of 4) by slicing it out of a larger ArrayBuffer.
test('bufToVec reads a vector at byteOffset 0 and at an unaligned byteOffset alike', () => {
  const raw = new ArrayBuffer(1 + 2 * 4)
  const view = new DataView(raw)
  view.setFloat32(1, 1, true)
  view.setFloat32(5, 0.5, true)
  const unaligned = Buffer.from(raw, 1, 2 * 4)
  assert.equal(unaligned.byteOffset % 4, 1)
  assert.deepEqual(Array.from(bufToVec(unaligned, 2)), [1, 0.5])

  const aligned = Buffer.alloc(2 * 4)
  aligned.writeFloatLE(1, 0)
  aligned.writeFloatLE(0.5, 4)
  assert.equal(aligned.byteOffset % 4, 0)
  assert.deepEqual(Array.from(bufToVec(aligned, 2)), [1, 0.5])
})

// `rows` (and their bodies) are read
// before `embedder.embedDocs` is awaited — with the real model that await
// can take hundreds of ms per batch, long enough for a doc to be deleted
// or edited out from under it. An embedder that mutates the db from
// inside embedDocs simulates exactly that window.
test('a doc deleted mid-batch gets no vector; a doc edited mid-batch is re-embedded next run', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 1)
  const { mission: delMission } = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'deleteme' })
  const { mission: editMission } = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c2', title: 'editme' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const delDoc = db.prepare("SELECT id FROM search_docs WHERE kind='mission' AND ref_id=?").get(delMission.id)
  const editDoc = db.prepare("SELECT id FROM search_docs WHERE kind='mission' AND ref_id=?").get(editMission.id)

  const real = fakeEmbedder()
  let batches = 0
  const racing = {
    model: real.model, dim: real.dim, embedQuery: real.embedQuery,
    // Mutate the db as if another request ran while this batch's
    // embedDocs call was in flight, then resolve normally.
    embedDocs: async (texts) => {
      batches++
      db.prepare('DELETE FROM missions WHERE id=?').run(delMission.id)
      db.prepare('UPDATE missions SET title=? WHERE id=?').run('edited', editMission.id)
      return real.embedDocs(texts)
    },
  }
  // runVectorIndexer loops internally until nothing is pending, which would
  // otherwise self-correct the "edited" doc in a second internal batch
  // (its body is stable by then) and hide the bug this test is for.
  // shouldStop pins this run to exactly the one racing batch, as if it
  // were a single external call — a later, separate call is what's
  // supposed to pick the edited doc back up.
  await runVectorIndexer(db, racing, { shouldStop: () => batches >= 1 })
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors WHERE doc_id=?').get(delDoc.id).n, 0,
    'the deleted doc gets no vector at all')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors WHERE doc_id=?').get(editDoc.id).n, 0,
    'the edited doc gets no vector for its old (now stale) body')

  // Next run, with a normal embedder: the edited doc is still pending
  // (its stored text_hash never got written) and is re-embedded for its
  // NEW body.
  const r2 = await runVectorIndexer(db, real)
  assert.equal(r2.embedded, 1)
  const row = db.prepare('SELECT text_hash FROM search_vectors WHERE doc_id=?').get(editDoc.id)
  assert.ok(row)
  const newBody = db.prepare('SELECT body FROM search_docs WHERE id=?').get(editDoc.id).body
  assert.equal(newBody, 'edited')
})

test('similarDocs throws a clear error when the query vector length does not match the embedder', async () => {
  const db = seed(); ensureVectorSchema(db)
  const emb = fakeEmbedder({ dim: 16 })
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'alpha' })
  await runVectorIndexer(db, emb)
  const store = createVectorStore(db, emb)
  await assert.rejects(() => store.similarDocs(1, Float32Array.from([1, 0]), () => true, 5), /dim/)
})

test('an idle pass does no per-doc work; editing a body drops its vector and makes it pending', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 50)
  for (let i = 0; i < 50; i++) createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 2}`, title: `heron ${i}` })
  const real = fakeEmbedder()
  let calls = 0
  const counting = { ...real, embedDocs: async (texts) => { calls++; return real.embedDocs(texts) } }
  await runVectorIndexer(db, counting)
  // Count body hashing from here on: the indexer registers sd_hash once
  // per handle, so this replacement is what any later pass would call.
  let hashed = 0
  db.function('sd_hash', { deterministic: true }, (s) => { hashed++; return createHash('sha256').update(s).digest('hex').slice(0, 16) })
  calls = 0
  assert.equal((await runVectorIndexer(db, counting)).embedded, 0)
  assert.equal(calls, 0, 'the embedder is not called on an idle pass')
  assert.equal(hashed, 0, 'no body is hashed on an idle pass')

  const doc = db.prepare("SELECT id FROM search_docs WHERE kind='mission' AND body='heron 7'").get()
  db.prepare("UPDATE missions SET title='heron seven' WHERE title='heron 7'").run()
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors WHERE doc_id=?').get(doc.id).n, 0, 'an edited body drops its vector at once')
  assert.equal((await runVectorIndexer(db, counting)).embedded, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors WHERE doc_id=?').get(doc.id).n, 1)
})

test('vectors from another model are re-embedded with the current one', async () => {
  const db = seed(); ensureVectorSchema(db)
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'alpha' })
  const total = db.prepare('SELECT COUNT(*) n FROM search_docs').get().n
  await runVectorIndexer(db, fakeEmbedder({ dim: 4 }))
  const r = await runVectorIndexer(db, fakeEmbedder({ dim: 8 }))
  assert.equal(r.embedded, total)
  assert.deepEqual(db.prepare('SELECT DISTINCT model FROM search_vectors').all().map((x) => x.model), ['fake-8'])
})

test('similarDocs returns the same best-first order as a full sort, and widens past a rejecting filter', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 60)
  for (let i = 0; i < 60; i++) createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 2}`, title: `swallow ${i}` })
  // Default projects repeat each title, so their vectors would tie.
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const emb = fakeEmbedder({ dim: 8 })
  await runVectorIndexer(db, emb)
  const store = createVectorStore(db, emb)
  const qv = await emb.embedQuery('a query about swallows')
  const all = db.prepare('SELECT doc_id, vec FROM search_vectors').all().map((r) => {
    const v = bufToVec(r.vec, 8)
    return { doc_id: r.doc_id, score: v.reduce((s, x, j) => s + x * qv[j], 0) }
  }).sort((a, b) => b.score - a.score)
  const top = await store.similarDocs(1, qv, () => true, 5)
  assert.deepEqual(top.map((h) => h.doc_id), all.slice(0, 5).map((h) => h.doc_id))
  // Accept only the five worst-scoring docs: the first window holds none
  // of them, so the store has to widen to find them.
  const worst = new Set(all.slice(-5).map((h) => h.doc_id))
  const found = await store.similarDocs(1, qv, (id) => worst.has(id), 5)
  assert.deepEqual(new Set(found.map((h) => h.doc_id)), worst)
})

test('the indexer folds new vectors into a cached matrix in place, and an idle cache is dropped', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 1)
  const emb = fakeEmbedder({ dim: 2, vectors: { near: [1, 0], later: [0.9, 0.1], q: [1, 0] } })
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'near' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  let clock = 0
  const store = createVectorStore(db, emb, { idleMs: 1000, now: () => clock })
  await runVectorIndexer(db, emb, { onWrite: (rows) => store.upsertVectors(rows) })
  const qv = await emb.embedQuery('q')
  const body = (id) => db.prepare('SELECT body FROM search_docs WHERE id=?').get(id).body
  assert.deepEqual((await store.similarDocs(1, qv, () => true, 5)).map((h) => body(h.doc_id)), ['near'])

  // Built: from here, a reload would read search_vectors. Hide the old row
  // from SQL; an in-place update keeps it in the cache alongside the new one.
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c2', title: 'later' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  await runVectorIndexer(db, emb, { onWrite: (rows) => store.upsertVectors(rows) })
  const nearDoc = db.prepare("SELECT id FROM search_docs WHERE body='near'").get().id
  db.prepare('DELETE FROM search_vectors WHERE doc_id=?').run(nearDoc)
  // Not as pending: a pending doc's cached row is forgotten (last test).
  db.prepare('DELETE FROM search_vectors_pending').run()
  assert.deepEqual((await store.similarDocs(1, qv, () => true, 5)).map((h) => body(h.doc_id)), ['near', 'later'])

  // Unused for longer than idleMs: dropped, so the next query reloads.
  clock += 2000
  assert.deepEqual((await store.similarDocs(1, qv, () => true, 5)).map((h) => body(h.doc_id)), ['later'])
})

test('a malformed vector BLOB is dropped with one log line and re-embedded; the tier keeps working', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 1)
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'near' })
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c2', title: 'far' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const emb = fakeEmbedder({ dim: 2, vectors: { near: [1, 0], far: [0, 1], q: [1, 0] } })
  await runVectorIndexer(db, emb)
  const nearDoc = db.prepare("SELECT id FROM search_docs WHERE body='near'").get().id
  db.prepare('UPDATE search_vectors SET vec=? WHERE doc_id=?').run(Buffer.from([1, 2, 3]), nearDoc)

  const logs = []
  const store = createVectorStore(db, emb, { log: (l) => logs.push(l) })
  const qv = await emb.embedQuery('q')
  const hits = await store.similarDocs(1, qv, () => true, 5)
  assert.deepEqual(hits.map((h) => h.doc_id).includes(nearDoc), false, 'the malformed row is skipped')
  assert.equal(hits.length, 1, 'the other doc is still scored')
  assert.equal(logs.length, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors WHERE doc_id=?').get(nearDoc).n, 0, 'the row is deleted')
  assert.equal((await runVectorIndexer(db, emb)).embedded, 1, 'so the indexer re-embeds it')
})

test('a doc the embedder throws on is skipped for the run; the rest of the index still builds', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 5)
  for (const [i, title] of ['amber', 'poison', 'cobalt', 'violet', 'russet', 'teal'].entries()) {
    createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title })
  }
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const real = fakeEmbedder()
  let calls = 0
  const flaky = {
    ...real,
    embedDocs: async (texts) => {
      calls++
      if (texts.includes('poison')) throw new Error('cannot embed')
      return real.embedDocs(texts)
    },
  }
  const skipped = new Map()
  const logs = []
  const r = await runVectorIndexer(db, flaky, { batchSize: 3, skipped, log: (l) => logs.push(l) })
  assert.equal(r.embedded, 5)
  const poisonDoc = db.prepare("SELECT id FROM search_docs WHERE body='poison'").get().id
  assert.deepEqual([...skipped.keys()], [poisonDoc])
  assert.equal(logs.filter((l) => l.includes('skipping')).length, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors').get().n, 5)

  calls = 0
  assert.equal((await runVectorIndexer(db, flaky, { skipped })).embedded, 0)
  assert.equal(calls, 0, 'a later pass in the same run does not retry the skipped doc')
})

test('similarDocs never offers a doc scoring below minScore to the filter', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 30)
  const vectors = { near: [1, 0], q: [1, 0] }
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'near' })
  for (let i = 0; i < 30; i++) {
    createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 2}`, title: `far ${i}` })
    vectors[`far ${i}`] = [0.1, 1]
  }
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const emb = fakeEmbedder({ dim: 2, vectors })
  await runVectorIndexer(db, emb)
  const store = createVectorStore(db, emb)
  const nearDoc = db.prepare("SELECT id FROM search_docs WHERE body='near'").get().id
  const asked = []
  // A filter that rejects everything forces the window to widen as far as
  // it can; the floor must still stop it at the one doc above 0.5.
  const hits = await store.similarDocs(1, await emb.embedQuery('q'), (id) => { asked.push(id); return false }, 5, { minScore: 0.5 })
  assert.deepEqual(hits, [])
  assert.deepEqual(asked, [nearDoc])
})

test('when every doc in a failed batch fails alone too, nothing is skipped and the pass ends', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 5)
  for (let i = 0; i < 6; i++) createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title: `heron ${i}` })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const real = fakeEmbedder()
  let down = true
  let calls = 0
  const flaky = { ...real, embedDocs: async (texts) => { calls++; if (down) throw new Error('model down'); return real.embedDocs(texts) } }
  const skipped = new Set()
  const r = await runVectorIndexer(db, flaky, { batchSize: 3, skipped })
  assert.equal(r.embedded, 0)
  assert.equal(skipped.size, 0, 'no doc is blamed for an embedder outage')
  assert.equal(calls, 4, 'one batch call and three single retries, then the pass stops')

  down = false
  assert.equal((await runVectorIndexer(db, flaky, { batchSize: 3, skipped })).embedded, 6, 'the next pass heals')
})

test('a stopped pass keeps what it embedded; the next pass embeds only the rest, pausing between batches', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 5)
  for (let i = 0; i < 6; i++) createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title: `mission ${i}` })
  const total = db.prepare('SELECT COUNT(*) n FROM search_docs').get().n
  const emb = fakeEmbedder()
  let batches = 0
  const r1 = await runVectorIndexer(db, emb, { batchSize: 2, shouldStop: () => ++batches > 1 })
  assert.equal(r1.embedded, 2)
  let pauses = 0
  const embeddedTexts = []
  const counting = { ...emb, embedDocs: async (texts) => { embeddedTexts.push(...texts); return emb.embedDocs(texts) } }
  const r2 = await runVectorIndexer(db, counting, { batchSize: 2, pause: async () => { pauses++ } })
  assert.equal(r2.embedded, total - 2)
  assert.equal(embeddedTexts.length, total - 2, 'nothing embedded twice')
  assert.equal(pauses, Math.ceil((total - 2) / 2))
})

test('scoreDocs scores exactly the docs asked for that have a vector, in the order given', async () => {
  const db = seed()
  upsertMemory(db, { userId: 1, name: 'aa', description: 'A.', body: '', by: 'agent' })
  upsertMemory(db, { userId: 1, name: 'bb', description: 'B.', body: '', by: 'agent' })
  ensureVectorSchema(db)
  const embedder = fakeEmbedder({ dim: 3, vectors: { 'aa A.': [1, 0, 0], 'bb B.': [0, 1, 0], q: [1, 0, 0] } })
  await runVectorIndexer(db, embedder)
  const store = createVectorStore(db, embedder)
  const byName = Object.fromEntries(db.prepare("SELECT d.id, m.name FROM search_docs d JOIN memories m ON m.id=d.ref_id").all().map((r) => [r.name, r.id]))
  const out = store.scoreDocs(1, await embedder.embedQuery('q'), [byName.bb, 9999, byName.aa])
  assert.deepEqual(out.map((h) => h.doc_id), [byName.bb, byName.aa])
  assert.ok(Math.abs(out[1].score - 1) < 1e-6 && Math.abs(out[0].score) < 1e-6)
  assert.throws(() => store.scoreDocs(1, new Float32Array(2), [byName.aa]), /does not match/)
})

test('triggers keep the pending list: new, edited and re-deleted docs go on it, a stored vector takes a doc off', async () => {
  const db = seed(); ensureVectorSchema(db)
  const pending = () => db.prepare('SELECT doc_id FROM search_vectors_pending ORDER BY doc_id').all().map((r) => r.doc_id)
  const docCount = () => db.prepare('SELECT COUNT(*) n FROM search_docs').get().n
  const { mission } = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'kestrel' })
  const doc = db.prepare("SELECT id FROM search_docs WHERE kind='mission' AND ref_id=?").get(mission.id).id
  assert.ok(pending().includes(doc), 'a new doc is pending')
  assert.equal(pending().length, docCount(), 'every doc without a vector is pending')
  await runVectorIndexer(db, fakeEmbedder())
  assert.deepEqual(pending(), [], 'nothing is pending once every doc has a vector')
  db.prepare('UPDATE missions SET title=? WHERE id=?').run('kestrel two', mission.id)
  assert.deepEqual(pending(), [doc], 'an edited body puts the doc back')
  await runVectorIndexer(db, fakeEmbedder())
  assert.deepEqual(pending(), [])
  db.prepare('DELETE FROM search_vectors WHERE doc_id=?').run(doc)
  assert.deepEqual(pending(), [doc], 'a doc whose vector is deleted is pending again')
  db.prepare('DELETE FROM search_docs WHERE id=?').run(doc)
  assert.deepEqual(pending(), [], 'a deleted doc leaves the list')
})

test('a database from before the pending list gets it filled once with exactly the docs that have no vector', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 1)
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'one' })
  await runVectorIndexer(db, fakeEmbedder())
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c2', title: 'two' })
  const without = db.prepare('SELECT d.id FROM search_docs d WHERE NOT EXISTS (SELECT 1 FROM search_vectors v WHERE v.doc_id=d.id) ORDER BY d.id').all().map((r) => r.id)
  assert.ok(without.length > 0)
  db.exec('DROP TABLE search_vectors_pending')
  ensureVectorSchema(db)
  assert.deepEqual(db.prepare('SELECT doc_id FROM search_vectors_pending ORDER BY doc_id').all().map((r) => r.doc_id), without)
  ensureVectorSchema(db)
  assert.equal((await runVectorIndexer(db, fakeEmbedder())).embedded, without.length)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors_pending').get().n, 0)
})

test('scoreDocs without a cached matrix reads only the docs asked for, and scores them as the cached path does', async () => {
  const db = seed()
  for (const n of ['aa', 'bb', 'cc']) upsertMemory(db, { userId: 1, name: n, description: n.toUpperCase() + '.', body: '', by: 'agent' })
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'unrelated' })
  ensureVectorSchema(db)
  const embedder = fakeEmbedder({ dim: 3, vectors: { 'aa AA.': [1, 0, 0], 'bb BB.': [0, 1, 0], 'cc CC.': [0.6, 0.8, 0], q: [0.8, 0.6, 0] } })
  await runVectorIndexer(db, embedder)
  const byName = Object.fromEntries(db.prepare("SELECT d.id, m.name FROM search_docs d JOIN memories m ON m.id=d.ref_id").all().map((r) => [r.name, r.id]))
  const qv = await embedder.embedQuery('q')
  const asked = [byName.cc, byName.aa, 9999]
  const store = createVectorStore(db, embedder)
  const prepared = []
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => { prepared.push(sql); return prepare(sql) }
  const cold = store.scoreDocs(1, qv, asked)
  db.prepare = prepare
  assert.ok(!prepared.some((sql) => /WHERE user_id=\? AND model=\?$/.test(sql.trim())), 'no whole-matrix load')
  await store.similarDocs(1, qv, () => true, 5)
  const warm = store.scoreDocs(1, qv, asked)
  assert.deepEqual(cold.map((h) => h.doc_id), [byName.cc, byName.aa])
  assert.deepEqual(cold.map((h) => h.doc_id), warm.map((h) => h.doc_id))
  cold.forEach((h, i) => assert.ok(Math.abs(h.score - warm[i].score) < 1e-6))
  // A malformed row is dropped on the cold path too, so the indexer re-embeds it.
  db.prepare('UPDATE search_vectors SET vec=? WHERE doc_id=?').run(Buffer.from([1, 2, 3]), byName.aa)
  const lines = []
  const fresh = createVectorStore(db, embedder, { log: (l) => lines.push(l) })
  assert.deepEqual(fresh.scoreDocs(1, qv, asked).map((h) => h.doc_id), [byName.cc])
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors WHERE doc_id=?').get(byName.aa).n, 0)
  assert.equal(lines.length, 1)
})

test('MATRON_SEARCH_IDLE_MINUTES sets how long an unused matrix is kept; anything else keeps ten minutes', () => {
  assert.equal(vectorIdleMs({}), 600_000)
  assert.equal(vectorIdleMs({ MATRON_SEARCH_IDLE_MINUTES: '1440' }), 86_400_000)
  assert.equal(vectorIdleMs({ MATRON_SEARCH_IDLE_MINUTES: '0.5' }), 30_000)
  for (const bad of ['', '0', '-5', 'abc', 'Infinity', '1e308']) assert.equal(vectorIdleMs({ MATRON_SEARCH_IDLE_MINUTES: bad }), 600_000, bad)
})

test('an edited doc loses its cached vector even when its new body cannot be embedded', async () => {
  const db = seed(); ensureVectorSchema(db)
  const emb = fakeEmbedder({ vectors: { one: [1, 0], two: [0.6, 0.8], three: [0, 1], q: [1, 0] }, dim: 2 })
  moreConvos(db, 2)
  const byTitle = {}
  for (const [i, title] of ['one', 'two', 'three'].entries()) {
    byTitle[title] = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title }).mission.id
  }
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const store = createVectorStore(db, emb)
  let failing = false
  const flaky = { ...emb, embedDocs: async (bodies) => { if (failing) throw new Error('no'); return emb.embedDocs(bodies) } }
  const pass = () => runVectorIndexer(db, flaky, { onWrite: (r) => store.upsertVectors(r), batchSize: 1 })
  await pass()
  const qv = await emb.embedQuery('q')
  const found = async () => (await store.similarDocs(1, qv, () => true, 5))
    .map((h) => [db.prepare('SELECT body FROM search_docs WHERE id=?').get(h.doc_id).body, Math.round(h.score * 10) / 10])
  assert.deepEqual(await found(), [['one', 1], ['two', 0.6], ['three', 0]])

  failing = true
  const scores = () => store.scoreDocs(1, qv, ids).map((h) => h.score.toFixed(1))
  const ids = db.prepare('SELECT id FROM search_docs ORDER BY id').all().map((r) => r.id)
  const edit = (title, to) => db.prepare('UPDATE missions SET title=? WHERE id=?').run(to, byTitle[title])
  edit('one', 'one edited')
  assert.deepEqual(scores(), ['0.6', '0.0'], 'no score from the old body, even before the next indexer pass')
  await pass()
  assert.deepEqual(await found(), [['two', 0.6], ['three', 0]], 'the other rows keep their scores')
  // The pass stops at the first failing batch, so it never reaches this one.
  edit('two', 'two edited')
  await pass()
  assert.deepEqual(await found(), [['three', 0]])

  failing = false
  edit('one', 'one'); edit('two', 'two')
  await pass()
  assert.deepEqual(await found(), [['one', 1], ['two', 0.6], ['three', 0]], 'back once it is embedded')
  assert.deepEqual(scores(), ['1.0', '0.6', '0.0'], 'each doc finds its own row')
})

test('an embedder that becomes unavailable mid-batch keeps what it did and blames only the docs it failed on', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 5)
  for (let i = 0; i < 6; i++) createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title: `heron ${i}` })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const all = db.prepare('SELECT id, body FROM search_docs ORDER BY id').all()
  assert.equal(all.length, 6)
  const e = fakeEmbedder()
  // Fails on the second doc, then can't be reached after it.
  const poison = all[1].body
  let down = false, seen = 0
  const flaky = { ...e, embedDocs: async (texts) => {
    seen++
    if (down) throw Object.assign(new Error('gone'), { unavailable: true })
    if (texts.includes(poison)) {
      if (texts.length === 1) down = true
      throw new Error('poison')
    }
    return e.embedDocs(texts)
  } }
  const skipped = new Map()
  const pass = () => runVectorIndexer(db, flaky, { batchSize: all.length, skipped })
  assert.equal((await pass()).embedded, 1, 'the doc embedded before it went is stored')
  assert.deepEqual([...skipped.keys()], [all[1].id])
  assert.equal(seen, 4, 'nothing more is asked of it once it says it is gone')
  assert.equal((await pass()).embedded, 0)
  assert.deepEqual([...skipped.keys()], [all[1].id], 'a pass with no embedder blames no doc')
  down = false
  assert.equal((await pass()).embedded, all.length - 2, 'the next pass picks up the rest')
})

test('a skipped doc is retried once its body is edited, in the same run', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 2)
  const ids = {}
  for (const [i, title] of ['amber', 'poison', 'cobalt'].entries()) {
    ids[title] = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title }).mission.id
  }
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const real = fakeEmbedder()
  let calls = 0
  const flaky = {
    ...real,
    embedDocs: async (texts) => {
      calls++
      if (texts.includes('poison')) throw new Error('cannot embed')
      return real.embedDocs(texts)
    },
  }
  const skipped = new Map()
  const pass = () => runVectorIndexer(db, flaky, { skipped })
  assert.equal((await pass()).embedded, 2)
  const poisonDoc = db.prepare("SELECT id FROM search_docs WHERE body='poison'").get().id
  assert.equal(skipped.has(poisonDoc), true)

  db.prepare('UPDATE missions SET title=? WHERE id=?').run('cured', ids.poison)
  assert.equal((await pass()).embedded, 1, 'the corrected body is embedded without a restart')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM search_vectors WHERE doc_id=?').get(poisonDoc).n, 1)
  assert.equal(skipped.has(poisonDoc), false, 'an embedded doc is no longer remembered as skipped')

  // Edited back to the text the embedder fails on, alongside a new doc so
  // the failure is the doc's and not an embedder outage: skipped again, and
  // not retried while its body stays the same.
  db.prepare('UPDATE missions SET title=? WHERE id=?').run('poison', ids.poison)
  db.prepare('UPDATE missions SET title=? WHERE id=?').run('amber two', ids.amber)
  assert.equal((await pass()).embedded, 1)
  assert.equal(skipped.has(poisonDoc), true)
  calls = 0
  assert.equal((await pass()).embedded, 0)
  assert.equal(calls, 0, 'the unchanged body is not retried')
})

test('a skipped doc edited back to its failing body while the edit is embedded stays skipped', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 1)
  const ids = {}
  for (const [i, title] of ['amber', 'poison'].entries()) {
    ids[title] = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title }).mission.id
  }
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const real = fakeEmbedder()
  let calls = 0
  const retitle = (title) => db.prepare('UPDATE missions SET title=? WHERE id=?').run(title, ids.poison)
  const flaky = {
    ...real,
    embedDocs: async (texts) => {
      calls++
      if (texts.includes('poison')) throw new Error('cannot embed')
      // The edit is undone while its text is with the embedder.
      if (texts.includes('cured')) retitle('poison')
      return real.embedDocs(texts)
    },
  }
  const skipped = new Map()
  const pass = () => runVectorIndexer(db, flaky, { skipped })
  assert.equal((await pass()).embedded, 1)
  const poisonDoc = db.prepare("SELECT id FROM search_docs WHERE body='poison'").get().id
  assert.equal(skipped.has(poisonDoc), true)

  retitle('cured')
  assert.equal((await pass()).embedded, 0, 'the vector for the undone edit is not stored')
  assert.equal(db.prepare("SELECT body FROM search_docs WHERE id=?").get(poisonDoc).body, 'poison')
  calls = 0
  assert.equal((await pass()).embedded, 0)
  assert.equal(calls, 0, 'the body the embedder fails on is still remembered, and not tried again')
})

test('a vector written for a reused doc id goes to the cache of the doc\'s owner at write time', async () => {
  const db = seed(); ensureVectorSchema(db)
  db.prepare("INSERT INTO users(id, name, password_hash, created_at) VALUES(2,'bob','x',0)").run()
  const emb = fakeEmbedder({ dim: 2, vectors: { old: [0, 1], same: [1, 0], q: [1, 0] } })
  const addDoc = (id, userId, body) => db.prepare(
    "INSERT INTO search_docs(id, user_id, kind, ref_id, field, body, updated_at) VALUES(?,?,'mission',?,'title',?,0)").run(id, userId, `m${userId}`, body)
  const store = createVectorStore(db, emb)
  const onWrite = (rows) => store.upsertVectors(rows)
  const qv = await emb.embedQuery('q')
  const bobScores = async () => (await store.similarDocs(2, qv, () => true, 5)).map((h) => [h.doc_id, Math.round(h.score * 10) / 10])

  // Bob's matrix is cached with a row for doc 7, then the doc is deleted:
  // the cached row stays until the matrix is dropped.
  addDoc(7, 2, 'old')
  await runVectorIndexer(db, emb, { onWrite })
  assert.deepEqual(await bobScores(), [[7, 0]])
  db.prepare('DELETE FROM search_docs WHERE id=7').run()

  // Alice's new doc takes id 7. While it is being embedded it is deleted
  // and the id goes to a doc of bob's with exactly the same text.
  addDoc(7, 1, 'same')
  const written = []
  const racing = {
    ...emb,
    embedDocs: async (texts) => {
      db.prepare('DELETE FROM search_docs WHERE id=7').run()
      addDoc(7, 2, 'same')
      return emb.embedDocs(texts)
    },
  }
  await runVectorIndexer(db, racing, { onWrite: (rows) => { written.push(...rows); onWrite(rows) } })
  assert.equal(db.prepare('SELECT user_id FROM search_vectors WHERE doc_id=7').get().user_id, 2)
  assert.deepEqual(written.map((r) => [r.doc_id, r.user_id]), [[7, 2]], 'the cache is told the owner the vector was stored for')
  assert.deepEqual(await bobScores(), [[7, 1]], 'bob\'s doc is ranked by its own vector, not the old row')
})

// Two docs the embedder fails on, each skipped in a batch where another doc
// succeeded, so both sit on the pending list ahead of anything newer.
async function twoSkippedDocs() {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 4)
  const ids = {}
  for (const [i, title] of ['poison a', 'amber', 'poison b', 'cobalt'].entries()) {
    ids[title] = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title }).mission.id
  }
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const real = fakeEmbedder()
  const state = { calls: 0, down: false }
  const flaky = {
    ...real,
    embedDocs: async (texts) => {
      state.calls++
      if (state.down || texts.some((t) => t.startsWith('poison'))) throw new Error('cannot embed')
      if (state.downAfterNextSuccess) { state.downAfterNextSuccess = false; state.down = true }
      return real.embedDocs(texts)
    },
  }
  const skipped = new Map()
  const pass = () => runVectorIndexer(db, flaky, { batchSize: 2, skipped })
  assert.equal((await pass()).embedded, 2)
  assert.equal(skipped.size, 2)
  const retitle = (title, to) => db.prepare('UPDATE missions SET title=? WHERE id=?').run(to, ids[title])
  return { db, state, skipped, pass, retitle, flaky }
}

test('a skipped doc edited to another body that fails does not hold back later docs', async () => {
  const { db, state, skipped, pass, retitle } = await twoSkippedDocs()
  retitle('poison a', 'poison c')
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c5', title: 'late' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  assert.equal((await pass()).embedded, 1, 'the doc on a later page is still embedded')
  assert.equal(db.prepare("SELECT COUNT(*) n FROM search_vectors v JOIN search_docs d ON d.id=v.doc_id WHERE d.body='late'").get().n, 1)
  assert.equal(skipped.size, 2, 'the edited doc is skipped again, for its new body')
  state.calls = 0
  assert.equal((await pass()).embedded, 0)
  assert.equal(state.calls, 0, 'and is not retried while that body stays')
})

test('a skipped doc retried during an embedder outage is not blamed for it', async () => {
  const { state, skipped, pass, retitle } = await twoSkippedDocs()
  retitle('poison a', 'cured')
  state.down = true
  assert.equal((await pass()).embedded, 0)
  state.down = false
  assert.equal((await pass()).embedded, 1, 'nothing succeeded in that pass, so the next one tries the doc again')
  assert.equal(skipped.size, 1)
})

test('a retried doc that fails with nothing else pending is skipped again, not tried on every sweep', async () => {
  const { db, state, skipped, pass, retitle } = await twoSkippedDocs()
  retitle('poison a', 'poison c')
  assert.equal((await pass()).embedded, 0)
  state.calls = 0
  assert.equal((await pass()).embedded, 0)
  assert.equal(state.calls, 0, 'the embedder worked for a fixed text, so the new body is what failed')
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c5', title: 'late' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  assert.equal((await pass()).embedded, 1, 'the new doc is embedded')
  state.calls = 0
  assert.equal((await pass()).embedded, 0)
  assert.equal(state.calls, 0)
  assert.equal(skipped.size, 2)
})

test('a skipped doc retried just as the embedder goes down is not blamed for an earlier success', async () => {
  const { state, skipped, pass, retitle } = await twoSkippedDocs()
  // 'amber' sits before 'poison b' on the pending list, so the pass embeds
  // it first; the embedder is down by the time the retried doc is tried.
  retitle('amber', 'amber two')
  retitle('poison b', 'cured')
  state.downAfterNextSuccess = true
  assert.equal((await pass()).embedded, 1)
  state.down = false
  assert.equal((await pass()).embedded, 1, 'the next pass embeds the retried doc')
  assert.equal(skipped.size, 1, 'only the doc that was not retried is still skipped')
})

test('a batch of failed retries still pauses before the next batch', async () => {
  const { db, skipped, retitle, flaky } = await twoSkippedDocs()
  retitle('poison a', 'poison c')
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c5', title: 'late' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  let pauses = 0
  const r = await runVectorIndexer(db, flaky, { batchSize: 2, skipped, pause: async () => { pauses++ } })
  assert.equal(r.embedded, 1)
  assert.equal(pauses, 2, 'one after the retry batch, one after the next')
})

test('pages of failed retries never grow a batch past the batch size', async () => {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, 12)
  const ids = []
  for (let i = 0; i < 6; i++) {
    ids.push(createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${2 * i + 1}`, title: `poison ${i}` }).mission.id)
    createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${2 * i + 2}`, title: `fine ${i}` })
  }
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const real = fakeEmbedder()
  let largest = 0
  const attempts = new Map()
  const flaky = {
    ...real,
    embedDocs: async (texts) => {
      largest = Math.max(largest, texts.length)
      for (const t of texts) attempts.set(t, (attempts.get(t) ?? 0) + 1)
      if (texts.some((t) => t.startsWith('poison'))) throw new Error('cannot embed')
      return real.embedDocs(texts)
    },
  }
  const skipped = new Map()
  const pass = () => runVectorIndexer(db, flaky, { batchSize: 2, skipped })
  assert.equal((await pass()).embedded, 6)
  assert.equal(skipped.size, 6)

  // Every skipped doc is edited to a body that still fails: three pages of
  // retries with nothing to compare against, then one doc that embeds.
  for (const [i, id] of ids.entries()) db.prepare('UPDATE missions SET title=? WHERE id=?').run(`poison again ${i}`, id)
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c13', title: 'late' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  largest = 0
  attempts.clear()
  assert.equal((await pass()).embedded, 1, 'the doc after the retries is embedded')
  assert.equal(largest, 2)
  assert.deepEqual(ids.map((_, i) => attempts.get(`poison again ${i}`)), [2, 2, 2, 2, 2, 2],
    'each retried body is tried twice: once in its batch, once alone')
  assert.equal(skipped.size, 6, 'every retried doc is skipped again for its new body')
})

// n indexed docs titled 'doc 0'…, with doc i's vector leaning further from
// the query the higher i is, so a full result lists them in order.
async function indexed(n) {
  const db = seed(); ensureVectorSchema(db)
  moreConvos(db, n)
  const vectors = { q: [1, 0], new: [1, 0] }
  const ids = []
  for (let i = 0; i < n; i++) {
    vectors[`doc ${i}`] = [10 - i, i]
    createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: `c${i + 1}`, title: `doc ${i}` })
  }
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  const emb = fakeEmbedder({ dim: 2, vectors })
  await runVectorIndexer(db, emb)
  for (let i = 0; i < n; i++) ids.push(db.prepare('SELECT id FROM search_docs WHERE body=?').get(`doc ${i}`).id)
  return { db, emb, ids, qv: await emb.embedQuery('q') }
}
const closeness = (i) => Number(((10 - i) / Math.hypot(10 - i, i)).toFixed(2))
const docIds = (hits) => hits.map((h) => h.doc_id)

// `pause` steps held by the test: the load stands still at each one until
// `next()`, which resolves once the following batch has run.
function steps() {
  const waiting = []
  return {
    pause: () => new Promise((r) => waiting.push(r)),
    held: () => waiting.length,
    async first() { for (let i = 0; !waiting.length && i < 20; i++) await new Promise((r) => setImmediate(r)); assert.equal(waiting.length, 1, 'paused') },
    async next() { waiting.shift()(); await new Promise((r) => setImmediate(r)) },
  }
}

test('a matrix is loaded in batches with a pause between them, on the first search and after an idle drop', async () => {
  const { db, emb, ids, qv } = await indexed(9)
  let at = 0, tick = 0, pauses = 0
  // Every clock read is one ms later, so a 3 ms batch ends at its third row.
  const store = createVectorStore(db, emb, { idleMs: 1000, now: () => at, clock: () => tick++, loadBatchMs: 3, pause: async () => { pauses++ } })
  assert.deepEqual(docIds(await store.similarDocs(1, qv, () => true, 20)), ids)
  assert.equal(pauses, 3)
  await store.similarDocs(1, qv, () => true, 20)
  assert.equal(pauses, 3, 'a matrix in memory is not read again')
  at += 2000
  assert.deepEqual(docIds(await store.similarDocs(1, qv, () => true, 20)), ids)
  assert.equal(pauses, 6)
})

test('searches that arrive while a matrix loads wait for that load and start no other', async () => {
  const { db, emb, ids, qv } = await indexed(4)
  const s = steps()
  const store = createVectorStore(db, emb, { loadBatchMs: 0, pause: s.pause })
  let walks = 0
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => { if (/FROM search_vectors WHERE user_id=\? AND model=\? AND doc_id>\?/.test(sql)) walks++; return prepare(sql) }
  const first = store.similarDocs(1, qv, () => true, 20)
  await s.next()
  const second = store.similarDocs(1, qv, () => true, 20)
  while (s.held()) {
    assert.equal(s.held(), 1, 'one load is running')
    await s.next()
  }
  assert.deepEqual(docIds(await first), ids)
  assert.deepEqual(docIds(await second), ids)
  assert.equal(walks, 1)
})

test('vectors written, replaced and removed while a matrix loads are all reflected in it', async () => {
  const { db, emb, ids, qv } = await indexed(6)
  const s = steps()
  const store = createVectorStore(db, emb, { loadBatchMs: 0, pause: s.pause })
  const reindex = () => runVectorIndexer(db, emb, { onWrite: (rows) => store.upsertVectors(rows) })
  const search = store.similarDocs(1, qv, (id) => !!db.prepare('SELECT 1 FROM search_docs WHERE id=?').get(id), 20)
  await s.next(); await s.next() // docs 0-2 are read, 3-5 are not
  const retitle = (i, title) => db.prepare('UPDATE missions SET title=? WHERE title=?').run(title, `doc ${i}`)
  retitle(1, 'doc 4') // behind the walk: now as far off as doc 4
  retitle(5, 'new') // ahead of it: now the closest
  db.prepare('DELETE FROM search_docs WHERE id IN (?,?)').run(ids[2], ids[3]) // one behind, one ahead
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c7', title: 'doc 3' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  await reindex()
  const added = db.prepare("SELECT id FROM search_docs WHERE body='doc 3'").get().id
  while (s.held()) await s.next()
  const hits = await search
  assert.deepEqual(hits.map((h) => [h.doc_id, Number(h.score.toFixed(2))]).sort((a, b) => a[0] - b[0]),
    [[ids[0], 1], [ids[1], closeness(4)], [ids[4], closeness(4)], [ids[5], 1], [added, closeness(3)]].sort((a, b) => a[0] - b[0]))
})

test('a search answers null when the load outlasts its wait; the load goes on for the next one', async () => {
  const { db, emb, ids, qv } = await indexed(4)
  const s = steps()
  const logs = []
  const store = createVectorStore(db, emb, { loadBatchMs: 0, loadWaitMs: 5, pause: s.pause, log: (l) => logs.push(l) })
  // One that fails with nobody waiting any more still leaves a trace.
  assert.equal(await store.similarDocs(1, qv, () => true, 20), null)
  db.exec('ALTER TABLE search_vectors RENAME COLUMN vec TO away')
  await s.next()
  db.exec('ALTER TABLE search_vectors RENAME COLUMN away TO vec')
  assert.equal(logs.length, 1)
  assert.match(logs[0], /loading vectors failed/)

  assert.equal(await store.similarDocs(1, qv, () => true, 20), null)
  assert.equal(s.held(), 1, 'still loading')
  while (s.held()) await s.next()
  assert.deepEqual(docIds(await store.similarDocs(1, qv, () => true, 20)), ids)
})

test('a load told to stop leaves the db alone, and one that fails is tried again by the next search', async () => {
  const { db, emb, ids, qv } = await indexed(4)
  const s = steps()
  let stop = false
  const store = createVectorStore(db, emb, { loadBatchMs: 0, pause: s.pause, shouldStop: () => stop, log: () => {} })
  const cut = store.similarDocs(1, qv, () => true, 20)
  stop = true
  const prepare = db.prepare
  db.prepare = () => { throw new Error('the db is closed') }
  await s.next()
  assert.equal(await cut, null)
  assert.equal(s.held(), 0)

  stop = false
  await assert.rejects(() => store.similarDocs(1, qv, () => true, 20), /the db is closed/)
  db.prepare = prepare
  const again = store.similarDocs(1, qv, () => true, 20)
  while (s.held()) await s.next()
  assert.deepEqual(docIds(await again), ids)
})

test('two users\' matrices load one after the other, never both at once', async () => {
  const { db, emb, ids, qv } = await indexed(4)
  db.prepare("INSERT INTO users(id, name, password_hash, created_at) VALUES(2,'bob','x',0)").run()
  for (const i of [2, 3]) db.prepare('UPDATE search_vectors SET user_id=2 WHERE doc_id=?').run(ids[i])
  const s = steps()
  const store = createVectorStore(db, emb, { loadBatchMs: 0, pause: s.pause })
  const mine = store.similarDocs(1, qv, () => true, 20)
  const bobs = store.similarDocs(2, qv, () => true, 20)
  while (s.held()) {
    assert.equal(s.held(), 1)
    await s.next()
  }
  assert.deepEqual(docIds(await mine), ids.slice(0, 2))
  assert.deepEqual(docIds(await bobs), ids.slice(2))
})

test('vectors written and deleted while a load is queued behind another do not break it', async () => {
  const { db, emb, ids, qv } = await indexed(4)
  db.prepare("INSERT INTO users(id, name, password_hash, created_at) VALUES(2,'bob','x',0)").run()
  for (const i of [2, 3]) db.prepare('UPDATE search_vectors SET user_id=2 WHERE doc_id=?').run(ids[i])
  const s = steps()
  const store = createVectorStore(db, emb, { loadBatchMs: 0, pause: s.pause })
  const mine = store.similarDocs(1, qv, () => true, 20)
  const bobs = store.similarDocs(2, qv, () => true, 20)
  const rows = db.prepare('SELECT doc_id, user_id, vec FROM search_vectors WHERE user_id=2 ORDER BY doc_id').all()
  store.upsertVectors(rows.map((r) => ({ ...r, vec: bufToVec(r.vec, 2) })))
  db.prepare('DELETE FROM search_vectors WHERE doc_id=?').run(ids[2])
  while (s.held()) await s.next()
  assert.deepEqual(docIds(await mine), ids.slice(0, 2))
  assert.deepEqual(docIds(await bobs), [ids[3]])
})

test('scoring a loaded matrix pauses between slices and ranks as it would in one go', async () => {
  const { db, emb, ids, qv } = await indexed(9)
  let tick = 0, pauses = 0
  // Every clock read is one ms later, so a 3 ms slice ends at its third row.
  const store = createVectorStore(db, emb, { clock: () => tick++, loadBatchMs: 1000, scoreSliceMs: 3, pause: async () => { pauses++ } })
  assert.deepEqual(docIds(await store.similarDocs(1, qv, () => true, 20)), ids)
  // Nine rows are three slices, and nothing waits after the last one.
  assert.equal(pauses, 2)
})

test('a doc whose vector changes while a search is scoring is ranked by its new one', async () => {
  const { db, emb, ids, qv } = await indexed(6)
  const s = steps()
  const store = createVectorStore(db, emb, { loadBatchMs: 1000, scoreSliceMs: 0, pause: s.pause })
  const scored = (hits) => hits.map((h) => [h.doc_id, Number(h.score.toFixed(2))])
  const search = store.similarDocs(1, qv, () => true, 20)
  await s.first()
  await s.next(); await s.next() // docs 0-2 are scored, 3-5 are not
  const retitle = (i, title) => db.prepare('UPDATE missions SET title=? WHERE title=?').run(title, `doc ${i}`)
  retitle(1, 'doc 5') // already scored: now as far off as doc 5
  retitle(4, 'new') // not scored yet: now the closest
  // A doc added meanwhile grows the matrix into new memory. It missed this search.
  createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c7', title: 'doc 3' })
  db.prepare("DELETE FROM search_docs WHERE kind='project'").run()
  await runVectorIndexer(db, emb, { onWrite: (rows) => store.upsertVectors(rows) })
  while (s.held()) await s.next()
  assert.deepEqual(scored(await search).sort((a, b) => a[0] - b[0]),
    [[ids[0], 1], [ids[1], closeness(5)], [ids[2], closeness(2)], [ids[3], closeness(3)], [ids[4], 1], [ids[5], closeness(5)]].sort((a, b) => a[0] - b[0]))
})

test('a search told to stop while scoring answers null and leaves the db alone', async () => {
  const { db, emb, qv } = await indexed(4)
  const s = steps()
  let stop = false
  const store = createVectorStore(db, emb, { loadBatchMs: 1000, scoreSliceMs: 0, pause: s.pause, shouldStop: () => stop })
  const cut = store.similarDocs(1, qv, () => true, 20)
  await s.first()
  stop = true
  db.prepare = () => { throw new Error('the db is closed') }
  await s.next()
  assert.equal(await cut, null)
  assert.equal(s.held(), 0)
})
