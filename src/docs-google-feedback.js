import { randomUUID } from 'node:crypto'
import { googleEditQuote, googleEdits, omittedGoogleEdits } from './docs-google-compare.js'
import { changedWhileSending, getDoc, getFile } from './docs-google-ops.js'
import { googleShareCovers, HAS_ACCESS } from './docs-google-schema.js'
import { peopleHome } from './docs-share-cards.js'
import { PAYLOAD_MAX, digest, fields, grant, list, number, optional, parse, snapshot, stamp, text, validError } from './docs-google-wire.js'
import { createItem, getItem } from './items.js'
import { append } from './journal.js'
import { consentMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { publishChatCard } from './people-chat-cards.js'
import { hasHiddenText, hasLetterJoiner, visibleText } from './peer-text.js'
import { isPanicLocked } from './panic.js'

const INTERVAL = 15 * 60_000
const POINT_LIMIT = 500
const SCHEDULED_READS = 4
const POINT_BYTES = 8192
// Enough for the longest draft with 500 quotes.
const SEARCH_LIMIT = 10_000_000
const FEEDBACK = 'doc_google_feedback'
const stampKey = value => digest(value)
// The hashes of the pictures in Google's export: those its reference lines give
// and those written in place, whatever the alternative text holds. A hash
// written out in the text is neither.
const pictureHashes = /(?:^\[[^\]\n]*\]:[ \t]*|\]\(\s*)<?([a-f0-9]{64})(?![a-f0-9])/gm
const pictures = (markdown = '') => String(Array.from(markdown.matchAll(pictureHashes), match => match[1]))
// Whether two snapshots hold the same text, formatting and pictures, whatever
// suggestions wait on either.
export const sameContent = (sent, snap) =>
  sent.structure_sha256 === snap.structure_sha256 && pictures(sent.markdown) === pictures(snap.markdown)
const UNSHOWN = 'edit:unshown:'
const raceNoticeKey = file => 'edit:changed-while-sending:' + file.sent_version
const providerFields = ['provenance', 'kind', 'google_id', 'thread_id', 'parent_id', 'author_label', 'origin',
  'quote', 'text', 'old_text', 'new_text', 'occurred_at', 'modified_at', 'state', 'deleted', 'google_url']
const literal = value => typeof value === 'string' && value.isWellFormed()

function validatePoints(points) {
  if (!Array.isArray(points)) return 'failed'
  if (points.length > POINT_LIMIT) return 'feedback_too_large'
  let bytes = 0
  for (const p of points) {
    const size = Buffer.byteLength(JSON.stringify(p))
    bytes += size
    if (size > POINT_BYTES || bytes > PAYLOAD_MAX) return 'feedback_too_large'
    if (!fields(p, providerFields) || p.provenance !== 'outside_text' || !['comment', 'suggestion'].includes(p.kind) ||
        !text(p.google_id, 256) || !literal(p.author_label) || !literal(p.text) ||
        !['client', 'owner', 'unknown'].includes(p.origin) || !number(p.occurred_at) || !number(p.modified_at) ||
        !['open', 'resolved'].includes(p.state) || typeof p.deleted !== 'boolean' ||
        !['thread_id', 'parent_id', 'quote', 'old_text', 'new_text', 'google_url'].every(key => optional(p[key], literal))) return 'failed'
  }
  return bytes
}

const readError = result => result?.ok !== true ? (validError(result?.error) ? result.error.code : 'offline') : null
const suggestions = value => ['available', 'unavailable'].includes(value)

function safeLink(url, file) {
  return typeof url === 'string' && url.length <= 2048 &&
    (url === file.link || url.startsWith(file.link + '#') && !/[\s<>\p{C}]/u.test(url)) ? url : null
}

// Google text as an owner may see it. Names and section titles take one line.
const oneLine = value => visibleText(value).replace(/\s+/g, ' ').trim()
function visiblePoint(point) {
  const written = ['author_label', 'quote', 'text', 'old_text', 'new_text']
  const shown = Object.fromEntries(written.map(key => [key, point[key] && visibleText(point[key])]))
  const hidden = written.some(key => point[key] && hasHiddenText(point[key]))
  const range = { ...point.range, ...(point.range.section && { section: oneLine(point.range.section) }), ...(hidden && { hidden }),
    // An owner can't see what such an edit would change.
    ...(point.range.direct && (hidden || hasLetterJoiner(shown.old_text ?? '') || hasLetterJoiner(shown.new_text ?? '')) && { direct: false }) }
  return { ...point, ...shown, author_label: oneLine(point.author_label), range }
}

const codeUnits = value => {
  const units = new Uint16Array(value.length)
  for (let i = 0; i < units.length; i++) units[i] = value.charCodeAt(i)
  return units
}
const pairAt = (units, i) => (units[i] * 31 + units[i + 1]) & 0xffff
// A text with, for each pair of characters, where it comes first and next.
function searchable(value) {
  const units = codeUnits(value), { length } = units
  const first = new Int32Array(0x10000).fill(length), next = new Int32Array(length)
  for (let i = length - 2; i >= 0; i--) {
    const pair = pairAt(units, i)
    next[i] = first[pair]
    first[pair] = i
  }
  return { value, units, first, next }
}
// How often a quote is in the text without overlaps, up to `enough`, and the
// work that took (Knuth-Morris-Pratt, from one possible start to the next).
// `found` is null once the work is over the budget.
function countQuote({ value, units, first, next }, { quote, pattern, fallback }, enough, budget) {
  const { length } = units, end = pattern.length
  if (end === 1) return { found: value.split(quote).length - 1, work: length >> 4 }
  let found = 0, matched = 0, i = 0, start = first[pairAt(pattern, 0)], work = 0
  while (i < length && found < enough) {
    if (++work > budget) return { found: null, work }
    if (matched === 0) {
      if (start >= length) break
      if (start >= i && units[start] === pattern[0] && units[start + 1] === pattern[1]) {
        i = start + 2
        matched = 2
      }
      start = next[start]
    } else if (units[i] === pattern[matched]) { matched++; i++ } else matched = fallback[matched - 1]
    if (matched === end) { found++; matched = 0 }
  }
  return { found, work }
}
// Whether each quote appears at least as often after as before. All quotes
// share one work limit. It is false when that runs out, since the rest is
// then unknown.
function keepsQuotes(before, after, quotes) {
  const had = searchable(before), has = searchable(after)
  let budget = SEARCH_LIMIT
  for (const quote of quotes) {
    const pattern = codeUnits(quote), fallback = new Int32Array(pattern.length)
    for (let i = 1, matched = 0; i < pattern.length; i++) {
      while (matched && pattern[i] !== pattern[matched]) matched = fallback[matched - 1]
      if (pattern[i] === pattern[matched]) matched++
      fallback[i] = matched
    }
    const search = { quote, pattern, fallback }
    budget -= pattern.length
    const left = countQuote(has, search, Infinity, budget)
    budget -= left.work
    if (left.found === null) return false
    const earlier = countQuote(had, search, left.found + 1, budget)
    budget -= earlier.work
    if (earlier.found === null || earlier.found > left.found) return false
  }
  return true
}

// `suggested`: suggestions wait on the text that was read, so the words of an
// edit may be theirs. Worked out on each read, whenever the point was stored.
export function googlePoint(row, suggested) {
  const range = parse(row.source_range_json)
  const mixed = !!(suggested || range?.suggested) && row.kind === 'edit' && !!(row.old_text || row.new_text)
  return { provenance: 'outside_text', id: row.id, kind: row.kind, source_revision: row.source_revision,
    author_label: row.author_label, quote: row.kind === 'edit' ? googleEditQuote(range, row.old_text) : row.quote,
    text: row.text, old_text: row.old_text, new_text: row.new_text,
    occurred_at: row.occurred_at, state: row.state, used_version: row.used_version,
    can_use: !suggested && row.kind === 'edit' && range?.direct === true && !row.missing_at && ['new','seen'].includes(row.state),
    hidden_removed: range?.hidden === true, ...(mixed && { may_include_suggestions: true }), thread_id: row.resolved_at == null ? row.thread_id : null, google_url: row.google_url }
}

// A person has said what to do with it.
const acted = row => ['used', 'left', 'answered'].includes(row.state)

export const livePoints = (db, id) => db.prepare(`SELECT * FROM google_feedback
  WHERE google_file_id=? AND missing_at IS NULL ORDER BY occurred_at,id`).all(id)

export function createGoogleFeedback({ db, hub, pushPipeline, google }) {
  const { now, send, notify } = google
  const inflight = new Map(), due = new Map(), waiting = new Map()
  let scheduled = 0
  let stopped = false

  const card = (file, recovery = false) => {
    const { owner_id: owner, doc_id: doc } = file
    const row = db.prepare('SELECT * FROM google_doc_state WHERE owner_id=? AND doc_id=?').get(owner, doc)
    if (!row) return null
    const existing = row.feedback_item_id && getItem(db, owner, row.feedback_item_id)
    const home = db.prepare('SELECT origin_convo_id FROM docs WHERE user_id=? AND id=?').pluck().get(owner, doc)
    const people = home === '' ? peopleHome(db, owner, now()) : null
    const itemHome = (people?.convoId ?? home) ?? db.prepare('SELECT id FROM conversations WHERE owner_user_id=? AND system IS NULL LIMIT 1')
      .pluck().get(owner) ?? 'google-recovery'
    const title = recovery ? 'Stop sharing a deleted Google Doc' : 'New Google Docs feedback'
    const item = existing ?? createItem(db, { userId: owner, kind: 'notice', title, body: '', actions: [],
      originConvoId: itemHome, originDeviceId: 0, createdBy: 'agent', consent: FEEDBACK,
      awaiting: 'user', position: 'top', inheritMission: false, now: now() }).item
    db.prepare(`UPDATE items SET title=?,state='open',awaiting='user',resolution=NULL,closed_at=NULL,updated_at=?
      WHERE id=? AND user_id=?`).run(title, now(), item.id, owner)
    db.prepare(`UPDATE google_doc_state SET feedback_item_id=?,alert_revision=alert_revision+1
      WHERE owner_id=? AND doc_id=?`).run(item.id, owner, doc)
    if (home == null) return null
    const event = { userId: owner, convoId: itemHome, sender: 'journal', type: ITEM_EVENT_TYPE,
      payload: consentMarkerPayload({ ...item, title, state: 'open' }, existing ? 'reopened' : 'created', 'agent') }
    return { meta: people?.meta, ...event, ...append(db, event) }
  }
  const closeCard = (owner, doc) => db.prepare(`UPDATE items SET state='closed',awaiting=NULL,resolution='decided',closed_at=?,updated_at=?
    WHERE id=(SELECT feedback_item_id FROM google_doc_state WHERE owner_id=? AND doc_id=?) AND state='open'`).run(now(), now(), owner, doc)

  const current = start => {
    const next = getFile(db, start.owner_id, start.doc_id)
    return next?.id === start.id && next.state === 'active' && next.sent_version === start.sent_version &&
      next.checked_stamp_json === start.checked_stamp_json && next.review_revision === start.review_revision &&
      next.access_op_order === start.access_op_order && next.access_recorded_at === start.access_recorded_at &&
      getDoc(db, start.owner_id, start.doc_id) && !isPanicLocked(db, start.owner_id) ? next : null
  }
  function failed(start, code) {
    if (!current(start) || start.check_error === code) return
    db.prepare('UPDATE google_files SET check_error=? WHERE id=?').run(code, start.id)
    notify(start.owner_id, start.doc_id)
  }
  function stored(file) {
    return db.prepare('SELECT * FROM google_checks WHERE google_file_id=? AND version=?').get(file.id, file.sent_version)
  }
  // What went out last: Google's own export of it, or the text that was sent
  // when that export could not be read back.
  const baselineOf = file => changedWhileSending(file) ? file.sent_markdown : parse(file.baseline_json)?.snapshot?.markdown
  // Google's export holds the text of waiting suggestions, so it can differ from
  // what was sent with nothing edited. The structure hash is taken without
  // them, but says nothing of a picture swapped for one of the same size: the
  // export has those as hashes. True: nothing was edited. False: something was.
  // Null: can't tell.
  function unedited(file, snap) {
    const sent = changedWhileSending(file) ? null : parse(file.baseline_json)?.snapshot
    if (!sent?.structure_sha256 || !snap?.structure_sha256) return null
    return sameContent(sent, snap)
  }
  // A stored read whose points don't fit what is now known: edit points for a
  // document that turns out to have none, or none for one that was edited.
  function outdated(file, last) {
    const same = unedited(file, parse(last.snapshot_json))
    if (same === null) return false
    const edits = livePoints(db, file.id).filter(p => p.kind === 'edit')
    return same ? edits.some(p => !acted(p)) : !edits.length
  }
  const ingest = db.transaction((start, data, status, parkedOrder) => {
    const file = current(start)
    if (!file) return {}
    const snap = data.snapshot
    const unread = changedWhileSending(file)
    const baseline = baselineOf(file)
    if (typeof baseline !== 'string') return { error: 'failed' }
    const tooLarge = edits => edits === null || edits.length + data.points.length > POINT_LIMIT ||
      edits.some(e => Buffer.byteLength(JSON.stringify(e)) > POINT_BYTES) ||
      Buffer.byteLength(snap.markdown) + Buffer.byteLength(JSON.stringify([...data.points, ...edits])) > PAYLOAD_MAX
    const same = unedited(file, snap)
    let edits = same ? [] : null
    try { if (!same) edits = googleEdits(baseline, snap.markdown, file.sent_version, { loose: unread }) }
    catch (e) { if (!unread) throw e }
    const pending = status.suggestion_count > 0 || data.points.some(p => p.kind === 'suggestion' && !p.deleted && p.state === 'open')
    // Something was edited that the points may not show, such as a colour: the
    // text shows no difference, or suggestions leave it unsure what differs. A
    // point already saying so stays, whatever else turns up.
    if (same === false && edits) {
      const open = livePoints(db, file.id).find(p => p.source_key.startsWith(UNSHOWN) && !acted(p))
      if (open || pending || !edits.length) edits = [...edits, {
        source_key: open?.source_key ?? UNSHOWN + digest([file.sent_version, snap.structure_sha256]),
        old_text: null, new_text: null, text: 'Something changed that Matron can’t show. Open it in Google Docs.',
        google_url: file.link, range: { block: null, section: null, at: null, direct: false, paragraph: null } }]
    }
    if (unread) {
      const notice = { source_key: raceNoticeKey(file), old_text: null, new_text: null,
        text: 'The document changed while it was being sent.', google_url: file.link,
        range: { block: null, section: null, at: null, direct: false, paragraph: null } }
      edits = edits && !tooLarge([notice, ...edits]) ? [notice, ...edits] : [notice]
    } else if (tooLarge(edits)) return { error: 'feedback_too_large' }
    const posted = new Set(db.prepare(`SELECT json_extract(result_json,'$.data.posted.google_id') AS id FROM google_ops
      WHERE kind='reply' AND owner_id=? AND account_id=? AND file_id=? AND result_json IS NOT NULL`)
      .all(file.owner_id, file.account_id, file.file_id).map(r => r.id))
    const incoming = data.points.filter(p => p.origin !== 'owner' && !posted.has(p.google_id) && !p.deleted).map(p => ({
      ...p, source_key: p.kind + ':' + p.google_id,
      resolved_at: p.state === 'resolved' ? p.modified_at : null, range: { parent_id: p.parent_id },
    }))
    for (const e of edits) incoming.push({ text: e.new_text || e.old_text || '', google_url: null, ...e, kind: 'edit',
      google_id: null, thread_id: null, origin: 'unknown', author_label: 'Edited in Google Docs', quote: null,
      occurred_at: null, modified_at: 0, resolved_at: null })
    if (new Set(incoming.map(p => p.source_key)).size !== incoming.length) return { error: 'failed' }
    // Live points, and earlier ones that came back. The rest is history.
    const prior = new Map([...livePoints(db, file.id), ...db.prepare(`SELECT f.* FROM json_each(?) k CROSS JOIN google_feedback f
      ON f.google_file_id=? AND f.source_key=k.value WHERE f.missing_at IS NOT NULL`)
      .all(JSON.stringify(incoming.map(p => p.source_key)), file.id)].map(p => [p.source_key, p]))
    let changed = false, alert = false
    for (const point of incoming.map(visiblePoint)) {
      const row = prior.get(point.source_key)
      point.occurred_at ??= row?.occurred_at ?? now()
      prior.delete(point.source_key)
      const revision = digest(point)
      // Kept with the point, for one that stays after the suggestions have gone.
      // It isn't part of the revision, so it alone never asks again.
      if (point.kind === 'edit' && pending) point.range = { ...point.range, suggested: true }
      if (row?.source_revision === revision && row.missing_at === null) {
        const range = JSON.stringify(point.range)
        if (point.kind === 'edit' && range !== row.source_range_json) {
          changed = true
          db.prepare('UPDATE google_feedback SET source_range_json=? WHERE id=?').run(range, row.id)
        }
        continue
      }
      changed = true
      const state = point.kind === 'edit' && row && acted(row) ? row.state :
        point.resolved_at == null ? 'new' : row?.state === 'answered' ? 'answered' : 'seen'
      alert ||= state === 'new'
      db.prepare(`INSERT INTO google_feedback(id,google_file_id,kind,google_id,source_key,source_revision,author_label,
        quote,text,old_text,new_text,source_range_json,google_url,occurred_at,first_seen_at,state,origin,thread_id,resolved_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(google_file_id,source_key) DO UPDATE SET source_revision=excluded.source_revision,shown_at=NULL,
        author_label=excluded.author_label,quote=excluded.quote,text=excluded.text,old_text=excluded.old_text,new_text=excluded.new_text,
        source_range_json=excluded.source_range_json,google_url=excluded.google_url,occurred_at=excluded.occurred_at,
        state=excluded.state,origin=excluded.origin,thread_id=excluded.thread_id,resolved_at=excluded.resolved_at,missing_at=NULL`)
        .run(row?.id ?? randomUUID(), file.id, point.kind, point.google_id, point.source_key, revision, point.author_label,
          point.quote, point.text, point.old_text, point.new_text, JSON.stringify(point.range), safeLink(point.google_url, file),
          point.occurred_at, row?.first_seen_at ?? now(), state, point.origin, point.thread_id, point.resolved_at)
    }
    // An edit the owner used or left stays until the next send.
    for (const row of prior.values()) if (row.missing_at == null && !(row.kind === 'edit' && acted(row))) {
      changed = true
      db.prepare('UPDATE google_feedback SET missing_at=? WHERE id=?').run(now(), row.id)
    }
    const old = parse(file.checked_stamp_json)
    const batch = changed || file.checked_body_sha256 !== snap.body_sha256 ||
      file.checked_structure_sha256 !== snap.structure_sha256 ||
      (old && (old.access_tag !== snap.stamp.access_tag || old.feedback_tag !== snap.stamp.feedback_tag))
    const revision = file.review_revision + Number(!!batch)
    const managed = new Set(parse(file.managed_permission_ids_json))
    const missingAccess = [...managed].some(id => !data.access.some(g => g.id === id))
    const people = data.access.filter(g => managed.has(g.id) && g.type === 'user' && g.email)
      .map(g => ({ email: g.email, role: g.role }))
    const anyone = data.access.find(g => g.type === 'anyone' && !g.inherited)?.role ?? null
    const issue = missingAccess ? 'access_removed' : data.suggestions !== 'available' ? 'unsafe_update' : null
    const observedAccess = JSON.stringify(data.access)
    db.prepare(`INSERT INTO google_checks VALUES(?,?,?,?,?,?) ON CONFLICT(google_file_id) DO UPDATE SET
      version=excluded.version,stamp_json=excluded.stamp_json,snapshot_json=excluded.snapshot_json,
      access_json=excluded.access_json,suggestions=excluded.suggestions`)
      .run(file.id, file.sent_version, JSON.stringify(snap.stamp), JSON.stringify(snap), observedAccess, data.suggestions)
    db.prepare(`UPDATE google_files SET checked_stamp_json=?,checked_at=?,checked_body_sha256=?,checked_structure_sha256=?,
      checked_access_json=?,access_recorded_at=?,access_op_order=MAX(access_op_order,?),
      check_error=?,suggestions_pending=?,review_revision=?,shown_revision=?,people_json=?,anyone=? WHERE id=?`)
      .run(JSON.stringify(snap.stamp), now(), snap.body_sha256, snap.structure_sha256, observedAccess, now(),
        observedAccess === file.checked_access_json ? 0 : parkedOrder, issue,
        Number(pending), revision, batch ? null : file.shown_revision, JSON.stringify(people), anyone, file.id)
    if (batch) db.prepare("UPDATE google_review_drafts SET state='stale' WHERE google_file_id=? AND state IN ('requested','ready')").run(file.id)
    return { changed: batch || file.check_error !== issue, event: alert ? card(file) : null }
  }).immediate

  async function check(start) {
    if (!current(start)) return
    // A changed access observed by this read can supersede results already parked.
    const parkedOrder = db.prepare(`SELECT COALESCE(MAX(rowid),0) FROM google_ops
      WHERE owner_id=? AND doc_id=? AND account_id=? AND file_id=? AND state='claimed'
        AND json_extract(result_json,'$.state')='reconciling'`).pluck().get(start.owner_id, start.doc_id, start.account_id, start.file_id)
    const request = { owner_id: String(start.owner_id), account_id: start.account_id, file_id: start.file_id }
    const statusResult = await send({ read: 'status', ...request })
    if (stopped || !current(start)) return
    const statusError = readError(statusResult)
    if (statusError) return failed(start, statusError)
    const status = statusResult.data
    if (!fields(status, ['exists', 'stamp', 'access', 'comment_count', 'suggestion_count', 'suggestions'])) return failed(start, 'failed')
    if (status.exists === false && status.stamp === null && Array.isArray(status.access) && !status.access.length) return failed(start, 'file_deleted')
    if (status.exists !== true || !stamp(status.stamp) || !list(status.access, grant) || !number(status.comment_count) ||
        !optional(status.suggestion_count, number) || !suggestions(status.suggestions)) return failed(start, 'failed')
    if (status.comment_count + (status.suggestion_count ?? 0) > POINT_LIMIT) return failed(start, 'feedback_too_large')
    const last = stored(start)
    if (last && !start.check_error && !outdated(start, last) && last.suggestions === status.suggestions && stampKey(status.stamp) === stampKey(parse(last.stamp_json)) &&
        (!changedWhileSending(start) || db.prepare('SELECT 1 FROM google_feedback WHERE google_file_id=? AND source_key=? AND missing_at IS NULL')
          .get(start.id, raceNoticeKey(start)))) {
      db.prepare('UPDATE google_files SET checked_at=? WHERE id=?').run(now(), start.id)
      return
    }
    const result = await send({ read: 'feedback', ...request })
    if (stopped || !current(start)) return
    const error = readError(result)
    if (error) return failed(start, error)
    const data = result.data
    if (typeof data?.snapshot?.markdown === 'string' && Buffer.byteLength(data.snapshot.markdown) > PAYLOAD_MAX) {
      return failed(start, 'feedback_too_large')
    }
    if (!fields(data, ['snapshot', 'access', 'suggestions', 'points']) || !snapshot(data.snapshot) ||
        !suggestions(data.suggestions) || !list(data.access, grant)) return failed(start, 'failed')
    const size = validatePoints(data.points)
    if (typeof size === 'string') return failed(start, size)
    if (Buffer.byteLength(data.snapshot.markdown) + size > PAYLOAD_MAX) return failed(start, 'feedback_too_large')
    if (stampKey(data.snapshot.stamp) !== stampKey(status.stamp)) return failed(start, 'changed_since')
    const applied = ingest(start, data, status, parkedOrder)
    if (applied.error) return failed(start, applied.error)
    if (applied.event?.meta) publishChatCard({ db, hub }, applied.event.meta)
    if (applied.event) publishChatCard({ db, hub, pushPipeline }, applied.event)
    if (applied.changed) notify(start.owner_id, start.doc_id)
  }

  function refresh(owner, doc) {
    if (stopped || isPanicLocked(db, owner) || !googleShareCovers(db, owner)) return
    const file = getFile(db, owner, doc)
    if (file?.state !== 'active') return
    if (inflight.has(file.id)) return inflight.get(file.id)
    due.set(file.id, now() + INTERVAL + Math.floor(Math.random() * 60_000))
    const job = check(file).catch(() => { if (!stopped) failed(file, 'failed') }).finally(() => inflight.delete(file.id))
    inflight.set(file.id, job)
    return job
  }

  // Timer reads take turns. A foreground read starts at once, and its file
  // then leaves the queue because it is no longer due.
  function schedule(file) {
    const queued = waiting.get(file.id) ?? { ...Promise.withResolvers(), file }
    waiting.set(file.id, queued)
    return queued.promise
  }
  function next() {
    for (const [id, { file, resolve }] of waiting) {
      if (scheduled >= SCHEDULED_READS) return
      waiting.delete(id)
      const job = inflight.has(id) || due.get(id) > now() ? null : refresh(file.owner_id, file.doc_id)
      if (!job) { resolve(); continue }
      scheduled++
      void job.finally(() => {
        scheduled--
        resolve()
        next()
      })
    }
  }

  function sweep() {
    const active = db.prepare(`SELECT f.id,f.owner_id,f.doc_id FROM google_files f JOIN google_doc_state d ON d.current_file_id=f.id
      JOIN docs ON docs.id=f.doc_id AND docs.user_id=f.owner_id WHERE f.state='active'`).all()
    const ids = new Set(active.map(f => f.id))
    for (const id of due.keys()) if (!ids.has(id)) due.delete(id)
    const jobs = []
    for (const file of active) {
      if (!due.has(file.id)) due.set(file.id, now() + INTERVAL + Math.floor(Math.random() * 60_000))
      if (due.get(file.id) <= now()) jobs.push(schedule(file))
    }
    next()
    for (const file of db.prepare(`SELECT * FROM (SELECT f.owner_id,f.doc_id,i.title,i.state AS card,
        f.state!='stopped' OR d.deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM google_files
          WHERE owner_id=d.owner_id AND doc_id=d.doc_id AND ${HAS_ACCESS}) AS open,d.deleted_at
      FROM google_doc_state d JOIN google_files f ON f.id=d.current_file_id LEFT JOIN items i ON i.id=d.feedback_item_id)
      WHERE (deleted_at IS NOT NULL AND open AND title IS NOT 'Stop sharing a deleted Google Doc')
        OR (NOT open AND card='open')`).all()) {
      if (!googleShareCovers(db, file.owner_id)) continue
      if (!file.open) closeCard(file.owner_id, file.doc_id)
      else card(file, true)
      notify(file.owner_id, file.doc_id)
    }
    return Promise.all(jobs)
  }
  const interval = setInterval(() => {
    if (!stopped) try { sweep(); google.review?.sweep() } catch { console.error('google feedback: sweep failed') }
  }, 30_000).unref()

  return { refresh, sweep, closeCard,
    touchesProtected(file, target) {
      const current = parse(stored(file)?.snapshot_json)?.markdown
      if (typeof current !== 'string') return false
      const normalized = value => visibleText(value).replace(/\s+/g, ' ').trim()
      const before = normalized(current), after = normalized(target)
      if (before === after) return false
      const quotes = new Set(livePoints(db, file.id)
        .filter(p => !p.resolved_at && p.kind !== 'edit' && !parse(p.source_range_json)?.parent_id)
        .map(p => normalized(p.quote || (p.kind === 'suggestion' ? p.old_text : '') || '')))
      quotes.delete('')
      // A quote is touched when it appears less often than before.
      return !keepsQuotes(before, after, quotes)
    },
    removed(file, doc, publicSource = doc.markdown) {
      const points = livePoints(db, file.id).filter(p => p.kind === 'edit').map(p => ({ ...p, range: parse(p.source_range_json) }))
      if (!points.length) return []
      const snap = parse(stored(file)?.snapshot_json)
      if (unedited(file, snap)) return []
      const baseline = baselineOf(file), loose = changedWhileSending(file)
      // A used or left edit that is no longer in the Google file can't be removed from it.
      let there
      const inFile = p => (there ??= new Set(googleEdits(baseline, snap?.markdown ?? baseline, file.sent_version, { loose })
        ?.map(e => e.source_key))).has(p.source_key)
      return omittedGoogleEdits(baseline, snap?.markdown, publicSource,
        points.filter(p => !acted(p) || !(p.old_text || p.new_text) || inFile(p)), file.sent_version, loose)
    },
    close() { stopped = true; clearInterval(interval); return Promise.allSettled(inflight.values()) },
  }
}
