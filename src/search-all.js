// Tiered tracker search, rolled up to the entity a person is looking for
// (spec 2026-10-12 unified search §3/§4). Tiers run strict-to-loose over
// search_docs; the first (best) tier a doc is found in is the entity's
// `why`, and within a tier bm25 plus recency order the candidates.
import { parseQuery, matchExact, matchAll, matchAny } from './search-query.js'
import { docVisibilitySql, missionOk } from './search-docs.js'
import { ORIGIN_SIEVE } from './missions.js'
import { readerOf, shapeItem, shapeComment } from './integration-text.js'
import { rowToComment } from './items.js'

const KINDS = ['mission', 'item', 'memory', 'project']
const THIN = 5 // fewer strict results than this → some_words tier runs
const MAX_PAGES = 4 // per tier; see runTier

// Similar-tier defaults: a hit needs cosine
// similarity at least SIMILAR_MIN, and no more than SIMILAR_MARGIN below
// the best similar score for this query; at most SIMILAR_MAX such hits.
export const SIMILAR_MIN = 0.70
export const SIMILAR_MARGIN = 0.06
export const SIMILAR_MAX = 5

// The search_docs kinds that can roll up to each entity kind: a milestone
// (and a default project) rolls up to its mission, a comment to its item.
// Filtering on these in SQL keeps a `kinds` search from spending its pool
// on docs that could never become a wanted result.
const DOC_KINDS = {
  mission: ['mission', 'milestone', 'project'],
  item: ['item', 'comment'],
  memory: ['memory'],
  project: ['project'],
}
function docKindSql(want) {
  const kinds = new Set([...want].flatMap((k) => DOC_KINDS[k] ?? []))
  return `d.kind IN (${[...kinds].map((k) => `'${k}'`).join(',')})`
}

// One tier: matching visible docs of the wanted kinds, best-first.
function tierStmt(db, { table, visibility, kindSql }) {
  return db.prepare(`
    SELECT d.id, d.kind, d.ref_id, d.field, bm25(${table}) AS score
    FROM ${table} JOIN search_docs d ON d.id = ${table}.rowid
    WHERE ${table} MATCH ? AND d.user_id = ? AND ${kindSql} AND ${visibility}
    ORDER BY score, d.updated_at DESC
    LIMIT ? OFFSET ?`)
}

// A query that is just a tracker number, with or without the leading '#'.
// Tracker numbers are positive and fit a safe integer.
const NUMBER_QUERY = /^#?(\d{1,15})$/

// The `number` tier: the one row of the user's that carries this number.
// Items, missions, milestones and projects share a per-user counter, so at
// most one source table answers. The row is reached through its own
// search_docs doc, so the same per-field visibility as every other tier
// applies. A milestone's primary doc is its text; the others' is the
// title-bearing field.
const NUMBER_SOURCES = [
  { kind: 'item', table: 'items', field: 'text' },
  { kind: 'mission', table: 'missions', field: 'title' },
  { kind: 'milestone', table: 'milestones', field: 'text' },
  { kind: 'project', table: 'projects', field: 'title' },
]
function numberDocs(db, userId, num, { visibility, kindSql }) {
  for (const s of NUMBER_SOURCES) {
    const row = db.prepare(`SELECT id FROM ${s.table} WHERE user_id=? AND num=?`).get(userId, num)
    if (!row) continue
    const doc = db.prepare(`
      SELECT d.id, d.kind, d.ref_id, d.field
      FROM search_docs d
      WHERE d.user_id = ? AND d.kind = ? AND d.ref_id = ? AND d.field = ? AND ${kindSql} AND ${visibility}`)
      .get(userId, s.kind, row.id, s.field)
    return doc ? [doc] : []
  }
  return []
}

// Resolve a matched field to its tracker entity and current display fields.
function makeLookups(db, { excludePrivateOwned, want }) {
  const milestoneMission = db.prepare('SELECT mission_id FROM milestones WHERE id=?')
  const commentItem = db.prepare('SELECT item_id FROM item_comments WHERE id=?')
  const missionInfo = db.prepare('SELECT num, name, title, state, updated_at FROM missions WHERE id=?')
  // mission_num: as in searchChats (src/search.js), a scalar subquery sieved by
  // ORIGIN_SIEVE when excludePrivateOwned, not a plain LEFT JOIN, so a
  // filtered agent never learns the number of a private-origin mission an
  // otherwise-visible item happens to be filed under.
  const itemInfo = db.prepare(`SELECT i.num, i.title, i.state, i.updated_at, i.filed_by_device_id, i.origin_convo_id, i.origin_device_id,
    (SELECT m.num FROM missions m WHERE m.id = i.mission_id${excludePrivateOwned ? ` AND ${ORIGIN_SIEVE}` : ''}) AS mission_num
    FROM items i WHERE i.id=?`)
  const memoryInfo = db.prepare('SELECT name, description, updated_at FROM memories WHERE id=?')
  const projectInfo = db.prepare('SELECT num, title, state, updated_at FROM projects WHERE id=?')
  // A default project (createMission's same-titled, auto-created twin,
  // default-project.js) rolls up to its mission: exactly one mission points
  // at this project (missions.project_id = p.id), that mission's title
  // equals the project's title, AND that mission shares the project's own origin — the only way
  // they can share an origin is `insertDefaultProject` having copied it,
  // i.e. a TRUE auto-created twin, not a coincidence. The title/count match
  // alone would let a public project roll up to a same-titled mission some
  // OTHER caller had merely filed into it, from a different, possibly
  // private, origin. GROUP BY + HAVING
  // COUNT(*)=1 means the bare `m.title`/`m.origin_*` below are read from
  // that single row whenever the condition can be true at all; when the
  // count isn't 1 the AND is already false, so which arbitrary row SQLite
  // picked for them can't matter.
  const defaultProjectMission = db.prepare(`
    SELECT m.id AS mission_id FROM projects p JOIN missions m ON m.project_id = p.id
    WHERE p.id = ?
    GROUP BY p.id
    HAVING COUNT(*) = 1 AND m.title = p.title
      AND m.origin_convo_id = p.origin_convo_id AND m.origin_device_id = p.origin_device_id`)
  // Belt and braces on top of the origin-match above: when the caller asked
  // to exclude private-owned entities, re-check the rolled-up MISSION's own
  // origin the same way docVisibilitySql checks a mission doc's (`missionOk`,
  // search-docs.js) — a project doc passing PROJECT_ORIGIN_SIEVE says
  // nothing about the mission it would roll up to; they are independent
  // origins. A project-only search (`want` lacks 'mission') never rolls up
  // either: a default project listed on its own must still be findable.
  const missionOriginOk = db.prepare(`SELECT ${missionOk('?')} AS ok`)
  const rollupEnabled = want.has('mission')

  // `own`: report a project as itself even when it is a mission's default
  // twin — the number tier asked for that project's own number.
  function entityKey(doc, { own = false } = {}) {
    if (doc.kind === 'milestone') {
      const m = milestoneMission.get(doc.ref_id)
      return m && { kind: 'mission', id: m.mission_id }
    }
    if (doc.kind === 'comment') {
      const c = commentItem.get(doc.ref_id)
      return c && { kind: 'item', id: c.item_id }
    }
    if (doc.kind === 'project' && rollupEnabled && !own) {
      const d = defaultProjectMission.get(doc.ref_id)
      if (d && (!excludePrivateOwned || missionOriginOk.get(d.mission_id).ok)) {
        return { kind: 'mission', id: d.mission_id }
      }
    }
    return { kind: doc.kind, id: doc.ref_id }
  }

  function describe(key) {
    if (key.kind === 'mission') {
      const m = missionInfo.get(key.id)
      return m && { num: m.num, name: m.name, title: m.title, state: m.state, updated_at: m.updated_at, mission_num: null }
    }
    if (key.kind === 'item') {
      const i = itemInfo.get(key.id)
      return i && {
        num: i.num, name: null, title: i.title, state: i.state, updated_at: i.updated_at, mission_num: i.mission_num ?? null,
        // For the integration text shaping in searchAll; never returned.
        filer: { filed_by_device_id: i.filed_by_device_id, origin_convo_id: i.origin_convo_id, origin_device_id: i.origin_device_id },
      }
    }
    if (key.kind === 'memory') {
      const me = memoryInfo.get(key.id)
      return me && { num: null, name: me.name, title: me.description, state: null, updated_at: me.updated_at, mission_num: null }
    }
    const p = projectInfo.get(key.id)
    return p && { num: p.num, name: null, title: p.title, state: p.state, updated_at: p.updated_at, mission_num: null }
  }

  return { entityKey, describe }
}

function searchScope({ kinds, excludePrivateOwned, excludeConsent }) {
  const want = new Set(kinds && kinds.length ? kinds : KINDS)
  return { want, excludePrivateOwned, visibility: docVisibilitySql(excludePrivateOwned, { excludeConsent }), kindSql: docKindSql(want) }
}

function wordTiers(parsed) {
  return {
    exact: { table: 'docs_fts_plain', match: parsed.terms.length > 1 ? matchExact(parsed) : null },
    words: { table: 'docs_fts_plain', match: matchAll(parsed) },
    stemmed: { table: 'docs_fts', match: matchAll(parsed) },
    some_words: { table: 'docs_fts', match: matchAny(parsed) },
  }
}

function makeCollector(db, userId, scope, reader) {
  const { want } = scope
  const { entityKey, describe } = makeLookups(db, scope)
  const seen = new Set()
  const commentRow = db.prepare('SELECT * FROM item_comments WHERE id=?')
  // An item hit through the choke point: its title and snippet, as the
  // reader may see them. null when the reader may not see the item.
  const shapeHit = (entry, doc) => {
    const { filer, ...hit } = entry
    if (!filer) return hit
    const item = shapeItem(reader, { title: hit.title, body: hit.snippet, ...filer })
    if (!item) return null
    let { title, body: snippet, source } = item
    if (doc.kind === 'comment') {
      // The snippet is the comment's words, tagged by who wrote them. The
      // whole stored comment is shaped (a tap with no words of its own
      // stores the copied label as its body, which only its meta tells),
      // and a reader that does not get the stored body as it is gets the
      // shaped body (a placeholder) instead of any part of it: a
      // highlighted, cut snippet is never compared against the label.
      snippet = hit.snippet
      const row = commentRow.get(doc.ref_id)
      if (!row) return null
      const stored = rowToComment(row)
      const c = shapeComment(reader, stored, { itemUserId: userId })
      if (!c) return null
      if (c.body !== stored.body) snippet = c.body
      source ??= c.source
    }
    return { ...hit, title, snippet, ...(source && { source }) }
  }
  const take = (why, doc) => {
    if (!doc) return null
    const key = entityKey(doc, { own: why === 'number' })
    if (!key || !want.has(key.kind)) return null
    const k = `${key.kind}:${key.id}`
    if (seen.has(k)) return null
    const info = describe(key)
    if (!info) return null
    seen.add(k)
    return shapeHit({ kind: key.kind, id: key.id, ...info, why, field: doc.kind === key.kind ? doc.field : doc.kind, snippet: doc.snippet ?? null }, doc)
  }
  return take
}

// The read process ranks and rolls up each tier. Send only enough about
// each winning doc to check its identity and match on the journal's db.
export function readTracker(db, userId, { query, limit = 20, pool = limit * 4, someWords = false, who = null, as = null, ...filters }) {
  const parsed = parseQuery(query)
  if (!parsed) return { badQuery: true }
  const scope = searchScope(filters)
  const take = makeCollector(db, userId, scope, readerOf(db, who, { as }))
  const candidates = []
  const add = (why, doc) => {
    if (take(why, doc)) {
      const { id, kind, ref_id, field } = doc
      candidates.push({ why, id, kind, ref_id, field })
    }
  }
  try {
    const numbered = !someWords && String(query).trim().match(NUMBER_QUERY)
    if (numbered && candidates.length < limit) {
      for (const doc of numberDocs(db, userId, Number(numbered[1]), scope)) add('number', doc)
    }
    const tiers = wordTiers(parsed)
    for (const why of someWords ? ['some_words'] : ['exact', 'words', 'stemmed']) {
      const { table, match } = tiers[why]
      if (!match || candidates.length >= limit) continue
      const stmt = tierStmt(db, { ...scope, table })
      // Many docs can roll up to one entity. Grow the pages so reaching the
      // next entity takes few re-sorts even when the first has many matches.
      let offset = 0
      for (let page = 0, size = pool; page < MAX_PAGES && candidates.length < limit; page++, size *= 4) {
        const docs = stmt.all(match, userId, size, offset)
        for (const doc of docs) {
          add(why, doc)
          if (candidates.length >= limit) break
        }
        if (docs.length < size) break
        offset += size
      }
    }
  } catch (err) {
    console.error('search/all query failed', err)
    return { badQuery: true }
  }
  return { candidates }
}

function liveDocs(db, scope, parsed) {
  const { visibility, kindSql } = scope
  const where = `d.id = ? AND d.user_id = ? AND ${kindSql} AND ${visibility}`
  const columns = 'd.id, d.kind, d.ref_id, d.field'
  const byId = db.prepare(`SELECT ${columns}, d.body, substr(d.body, 1, 200) AS snippet FROM search_docs d WHERE ${where}`)
  const tiers = wordTiers(parsed)
  const checks = new Map()
  const sameDoc = (doc, candidate) => doc && doc.kind === candidate.kind && doc.ref_id === candidate.ref_id && doc.field === candidate.field
  // Give FTS5 both rowid bounds. The range constrains MATCH to this doc
  // even on SQLite builds where rowid equality is ignored with MATCH.
  const matching = (candidate, userId, query) => {
    if (candidate.why === 'number') {
      const doc = byId.get(candidate.id, userId)
      if (!sameDoc(doc, candidate)) return null
      const source = NUMBER_SOURCES.find((s) => s.kind === doc.kind)
      const num = Number(String(query).trim().match(NUMBER_QUERY)[1])
      return db.prepare(`SELECT 1 FROM ${source.table} WHERE id = ? AND user_id = ? AND num = ?`).get(doc.ref_id, userId, num) ? doc : null
    }
    const { table, match } = tiers[candidate.why]
    if (!checks.has(candidate.why)) {
      checks.set(candidate.why, db.prepare(`
        SELECT ${columns}, snippet(${table}, 0, '**', '**', '…', 16) AS snippet
        FROM ${table} JOIN search_docs d ON d.id = ${table}.rowid
        WHERE ${table} MATCH ? AND ${table}.rowid BETWEEN ? AND ? AND ${where}`))
    }
    const doc = checks.get(candidate.why).get(match, candidate.id, candidate.id, candidate.id, userId)
    return sameDoc(doc, candidate) ? doc : null
  }
  return { byId, sameDoc, matching }
}

// A caller without a reader process uses the same ranking code directly.
// `lastWait`: something else the caller must wait for. It runs after every
// other wait, so neither its answer nor these results go stale behind the other.
export async function searchAll(db, userId, {
  query, limit = 20, kinds = null, excludePrivateOwned = false, excludeConsent = false, similar = null,
  reader = readerOf(db, null), who = null, searchReader = null, signal, lastWait = null,
} = {}) {
  const parsed = parseQuery(query)
  if (!parsed) return { badQuery: true }
  const filters = { kinds, excludePrivateOwned, excludeConsent }
  const pool = limit * 4
  const opts = {
    query, pool, ...filters, as: reader.kind,
    who: { kind: who?.kind, userId: reader.userId, deviceId: reader.deviceId },
  }
  const read = (options) => {
    signal?.throwIfAborted()
    return searchReader ? searchReader.tracker(userId, options, { signal }) : readTracker(db, userId, options)
  }
  const strict = await read({ ...opts, limit })
  // A caller that left during the read must not start an embedding, which
  // runs in the journal's process.
  signal?.throwIfAborted()
  if (strict.badQuery) return { badQuery: true }
  const strictCount = strict.candidates.length
  const scope = searchScope(filters)
  const { byId, sameDoc, matching } = liveDocs(db, scope, parsed)

  // Similar outranks the any-word fallback. An embedder or vector-store
  // failure still leaves the word tiers available.
  let similarPending = false
  let similarHits = []
  if (similar && !parsed.literal && strictCount < limit) {
    try {
      const visibleDoc = db.prepare(`SELECT 1 FROM search_docs d WHERE d.id = ? AND d.user_id = ? AND ${scope.kindSql} AND ${scope.visibility}`)
      const qv = await similar.embedder.embedQuery(String(query).trim())
      signal?.throwIfAborted()
      const found = await similar.store.similarDocs(userId, qv, (id) => !!visibleDoc.get(id, userId), pool, { minScore: SIMILAR_MIN })
      similarPending = found === null
      // Keep the body the score described so an edit during the fallback
      // read cannot make an old score surface unrelated text.
      similarHits = (found ?? []).map((h) => ({ ...h, doc: byId.get(h.doc_id, userId) }))
    } catch (err) {
      signal?.throwIfAborted()
      console.error('search/all similar tier failed', err)
    }
  }

  let fallback = []
  if (!parsed.literal && strictCount < Math.min(THIN, limit)) {
    // The fallback may rank an entity already found by either earlier pass.
    // Leave room for those overlaps without changing the tier's page sizes.
    const loose = await read({ ...opts, someWords: true, limit: limit + strictCount + Math.min(similarHits.length, SIMILAR_MAX) })
    if (loose.badQuery) return { badQuery: true }
    fallback = loose.candidates
  }

  if (lastWait) await lastWait()

  // The journal took writes while the reads and vectors were out. Check
  // just the winning docs on fresh rows and shape them in one pass.
  signal?.throwIfAborted()
  const take = makeCollector(db, userId, scope, readerOf(db, opts.who, { as: opts.as }))
  const results = []
  const addWords = (candidates) => {
    for (const c of candidates) {
      if (results.length >= limit) break
      const hit = take(c.why, matching(c, userId, query))
      if (hit) results.push(hit)
    }
  }
  addWords(strict.candidates)
  const best = similarHits[0]?.score ?? 0
  let added = 0
  for (const h of similarHits) {
    if (results.length >= limit || added >= SIMILAR_MAX || h.score < SIMILAR_MIN || h.score < best - SIMILAR_MARGIN) break
    if (!h.doc) continue
    const doc = byId.get(h.doc_id, userId)
    if (!sameDoc(doc, h.doc) || doc.body !== h.doc.body) continue
    const hit = take('similar', doc)
    if (!hit) continue
    results.push({ ...hit, score: Number(h.score.toFixed(3)) })
    added++
  }
  addWords(fallback)
  return { results, similarPending }
}
