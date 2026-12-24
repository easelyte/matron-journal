// What an integration's token can do (spec: integration identities §5, §6,
// §8.2, §8.3): post a message into its own feed, file a notice or a
// question there, and comment on, close and reopen the items it filed.
// src/integration-http.js is the surface and the gate in front of it; this
// module is the writes, their limits and their audit.
//
// Every string an integration sends goes through Inbound's text sieve
// (stripHidden, defuseMarkdown) before it is stored. Its messages carry the
// sender `integration:<display name>` and a `source` tag; its items are
// owned by its feed, await the user and were created by 'agent' (never
// 'user', which would read as the user's own words); its comments are
// author 'agent' with its device as writer and source. A feed has no agent,
// and an event with an `integration:` sender reaches no agent
// (integration-text.js shapeEvent), so no write here starts an agent turn.
//
// Audit (integration_writes): an accepted write records its row in its own
// transaction, with the item change and its journal marker, so a failed
// audit insert or marker append stores nothing; the marker is broadcast and
// pushed only once that transaction has committed. Rejected calls and
// replays get a row of their own; 429s and gate refusals are collapsed to
// one row per integration, minute and kind, with a count.
//
// Limits: the per-minute call limit lives in the gate. The daily caps count
// the accepted rows of the current UTC day, so they hold across a restart:
// every write, and among them the filings (a new item, or a reopen) of
// questions and of notices.
import { createHash } from 'node:crypto'
import { append, broadcastAppended, toEventShape } from './journal.js'
import { stripHidden, defuseMarkdown } from './inbound.js'
import { createItem, addComment, closeItem, reopenItem, getItem, validateItemFields, TITLE_MAX, BODY_MAX } from './items.js'
import { itemMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { panicLock, lockedBody } from './panic.js'
import { integrationSystem, INTEGRATION_SYSTEM_PREFIX } from './integrations.js'

const JOURNAL = 'journal'
export const MESSAGE_TEXT_MAX_BYTES = 8 * 1024
export const IDEM_KEY_MAX = 128

// The six routes, as the audit names them.
export const ROUTE = {
  messages: 'POST /integration/v1/messages',
  items: 'POST /integration/v1/items',
  comments: 'POST /integration/v1/items/:id/comments',
  close: 'POST /integration/v1/items/:id/close',
  reopen: 'POST /integration/v1/items/:id/reopen',
  whoami: 'GET /integration/v1/whoami',
}
// A new filing of its kind, for the question and notice caps.
const FILING_ROUTES = [ROUTE.items, ROUTE.reopen]

// --- journal settings -----------------------------------------------------
//
// Journal-wide, in journal_settings: whether integrations are on at all
// (off by default), and the limits, in the style of an inbound source's
// caps (whole numbers, a default when unset). The question and notice caps
// can be set per integration too (integrations.caps, {questions, notices}).

export const INTEGRATIONS_ENABLED_SETTING = 'integrations_enabled'
export const INTEGRATION_LIMITS = {
  perMinute: { key: 'integration_calls_per_minute', default: 60 },
  writes: { key: 'integration_writes_daily_max', default: 2000 },
  questions: { key: 'integration_questions_daily_max', default: 20 },
  notices: { key: 'integration_notices_daily_max', default: 50 },
}
export const INTEGRATION_LIMIT_MAX = 1000000
const validLimit = (n) => Number.isInteger(n) && n >= 1 && n <= INTEGRATION_LIMIT_MAX

const readSetting = (db, key) => db.prepare('SELECT value FROM journal_settings WHERE key=?').get(key)?.value ?? null
const writeSetting = (db, key, value) => db.prepare(`INSERT INTO journal_settings(key, value) VALUES(?, ?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value)

export const integrationsEnabled = (db) => readSetting(db, INTEGRATIONS_ENABLED_SETTING) === '1'
export const setIntegrationsEnabled = (db, on) => writeSetting(db, INTEGRATIONS_ENABLED_SETTING, on ? '1' : '0')

export function integrationLimit(db, name) {
  const spec = INTEGRATION_LIMITS[name]
  if (!spec) throw new Error(`unknown integration limit: ${name}`)
  const n = Number(readSetting(db, spec.key))
  return validLimit(n) ? n : spec.default
}

export function setIntegrationLimit(db, name, n) {
  const spec = INTEGRATION_LIMITS[name]
  if (!spec) throw new Error(`unknown integration limit: ${name}`)
  if (!validLimit(n)) throw new Error(`limits must be whole numbers from 1 to ${INTEGRATION_LIMIT_MAX}`)
  writeSetting(db, spec.key, String(n))
}

// The daily caps for one integration: its own question and notice caps
// where it has them, the journal's otherwise.
export function dailyCapsFor(db, caps) {
  const own = (k) => (caps && validLimit(caps[k]) ? caps[k] : integrationLimit(db, k))
  return { writes: integrationLimit(db, 'writes'), questions: own('questions'), notices: own('notices') }
}

// --- UTC days -------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000
export const utcDayStart = (now) => Math.floor(now / DAY) * DAY
export const utcDate = (now) => new Date(utcDayStart(now)).toISOString().slice(0, 10)
export const secondsToUtcMidnight = (now) => Math.max(1, Math.ceil((utcDayStart(now) + DAY - now) / 1000))

// --- the request audit ----------------------------------------------------

// One row. Throws on failure: an accepted write calls it in its own
// transaction, which then fails whole.
export function recordWrite(db, { deviceId, route, status, result, itemId = null, itemKind = null, eventSeq = null, idemKey = null, ip = null, bytes = null, bodyHash = null, answer = null, now = Date.now() }) {
  db.prepare(`INSERT INTO integration_writes(integration_device_id, ts, route, http_status, result, count, item_id, item_kind, event_seq, idem_key, ip, bytes, body_hash, answer)
    VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?,?)`).run(deviceId, now, route, status, result, itemId, itemKind, eventSeq, idemKey, ip, bytes, bodyHash, answer == null ? null : JSON.stringify(answer))
  // An accepted write's key, in the same transaction: what a retry is
  // answered from (priorWrite), kept longer than the audit row.
  if (result === 'ok' && idemKey != null) {
    db.prepare(`INSERT INTO integration_idem(integration_device_id, idem_key, ts, body_hash, http_status, answer)
      VALUES(?,?,?,?,?,?)`).run(deviceId, idemKey, now, bodyHash, status, answer == null ? null : JSON.stringify(answer))
  }
}

// A rejected call or a replay: its own row, whose failure is logged and
// never changes the answer.
export function recordOnItsOwn(db, row) {
  try {
    recordWrite(db, row)
  } catch (err) {
    console.error(`integration: audit row for ${row.deviceId} failed: ${err?.message || err}`)
  }
}

// A 429 ('limited') or a gate refusal ('forbidden'): one row per
// integration, minute and kind, its count raised by each further call.
export function recordCollapsed(db, { deviceId, route, status, result, ip = null, now = Date.now() }) {
  try {
    const minute = Math.floor(now / 60000) * 60000
    db.transaction(() => {
      const row = db.prepare(`SELECT id FROM integration_writes WHERE integration_device_id=? AND result=? AND ts>=? AND ts<?
        ORDER BY id DESC LIMIT 1`).get(deviceId, result, minute, minute + 60000)
      if (row) db.prepare('UPDATE integration_writes SET count=count+1 WHERE id=?').run(row.id)
      else recordWrite(db, { deviceId, route, status, result, ip, now })
    })()
  } catch (err) {
    console.error(`integration: collapsed audit row for ${deviceId} failed: ${err?.message || err}`)
  }
}

// The accepted writes of the UTC day `now` falls in: all of them, and the
// question and notice filings among them.
export function writesToday(db, deviceId, now = Date.now()) {
  const row = db.prepare(`SELECT COUNT(*) AS writes,
      COALESCE(SUM(item_kind='question' AND route IN (?, ?)), 0) AS questions,
      COALESCE(SUM(item_kind='notice' AND route IN (?, ?)), 0) AS notices
    FROM integration_writes WHERE integration_device_id=? AND result='ok' AND ts>=?`)
    .get(...FILING_ROUTES, ...FILING_ROUTES, deviceId, utcDayStart(now))
  return { writes: row.writes, questions: row.questions, notices: row.notices }
}

// The cap one more write would go over: {cap, max} or null. `filing`: the
// kind of item it files (or reopens), else null.
function overDailyCap(db, iw, { filing = null, now }) {
  const caps = dailyCapsFor(db, iw.caps)
  const done = writesToday(db, iw.integrationDeviceId, now)
  if (done.writes >= caps.writes) return { cap: 'writes', max: caps.writes }
  if (filing === 'question' && done.questions >= caps.questions) return { cap: 'questions', max: caps.questions }
  if (filing === 'notice' && done.notices >= caps.notices) return { cap: 'notices', max: caps.notices }
  return null
}

// --- idempotency ------------------------------------------------------------

const sha256 = (s) => createHash('sha256').update(s).digest('hex')
// Key order does not make two bodies different.
const canonical = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  return JSON.stringify(v ?? null)
}
// The request a key stands for: the path (an item's id included) and body.
export const requestHash = (method, path, body) => sha256(`${method} ${path}\n${canonical(body)}`)

// What an earlier accepted write with this integration's `idemKey` makes of
// this request: {status:'replay', http, answer} when it was the same
// request, {status:'conflict'} when it was another one, null when there is
// none. Read from integration_idem, not the request audit: a key is
// honoured for IDEM_KEEP_DAYS (a year, src/retention.js) although its
// audit row goes at 90 days; a key older than that is a new write.
export function priorWrite(db, deviceId, idemKey, bodyHash) {
  const row = db.prepare(`SELECT http_status, body_hash, answer FROM integration_idem
    WHERE integration_device_id=? AND idem_key=?`).get(deviceId, idemKey)
  if (!row) return null
  if (row.body_hash !== bodyHash) return { status: 'conflict' }
  let answer = null
  try { answer = JSON.parse(row.answer) } catch { /* answered with no body */ }
  return { status: 'replay', http: row.http_status, answer }
}

// --- the text sieve ---------------------------------------------------------

// Inbound's: no hidden or direction-override characters, no images (they
// become links), raw HTML shown as typed.
export const sieveText = (s) => defuseMarkdown(stripHidden(s))
// For a one-line string (a title, a label, a button): the same, on one line.
const sieveLine = (s) => sieveText(s).replace(/\s+/g, ' ').trim()

// --- writes -----------------------------------------------------------------

export const integrationSender = (iw) => `${INTEGRATION_SYSTEM_PREFIX}${iw.displayName}`
const sourceOf = (iw) => ({ type: 'integration', slug: iw.slug ?? null, display_name: iw.displayName })
const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } })
// The first body field outside `allowed`, or null.
// An empty name is a field too: callers test `!== null`, never truthiness.
const strayField = (input, allowed) => Object.keys(input).find((k) => !allowed.has(k)) ?? null
const scopeMissing = (iw, scope) => (iw.scopes.includes(scope) ? null : fail(403, 'scope_missing', { scopes: [scope] }))
// What stops a call that already passed the gate, read again now: a panic
// lock (423), the integration revoked or removed meanwhile (401
// integration_revoked: a reset or a DELETE can land while a body is on its
// way) or suspended (403 integration_suspended: the lock suspends every
// integration, src/integration-manage.js, and the suspension outlives it
// until the owner re-confirms). → {status, body, noAudit} or null. The gate
// (src/integration-http.js) asks it once the body has arrived, before any
// replay, and each write again inside its transaction.
export function heldBack(db, iw) {
  const lock = panicLock(db, iw.ownerUserId)
  if (lock) return { status: 423, body: lockedBody(lock), noAudit: true }
  const row = db.prepare('SELECT revoked_at, removed_at, suspended_at FROM integrations WHERE device_id=?').get(iw.integrationDeviceId)
  if (!row || row.revoked_at != null || row.removed_at != null) return { status: 401, body: { error: 'integration_revoked' }, noAudit: true }
  return row.suspended_at != null ? { status: 403, body: { error: 'integration_suspended' }, noAudit: true } : null
}
const locked = heldBack
const overCap = (over, now) => ({ status: 429, body: { error: 'daily_cap', daily_cap: over.cap }, retryAfter: secondsToUtcMidnight(now), limited: over.cap, limitMax: over.max, at: now })

// Appends inside the caller's transaction; `fan` collects what to broadcast
// once it has committed (as src/inbound.js does).
function say(db, fan, { userId, convoId, sender, type, payload, idemKey = null }) {
  const r = append(db, { userId, convoId, sender, type, payload, idemKey })
  if (!r.duplicate) fan.push({ userId, convoId, seq: r.seq, ts: r.ts, sender, type, payload })
  return r
}

function deliver(ctx, fan, { push = true } = {}) {
  const { db, hub = null, pushPipeline = null } = ctx
  for (const f of fan) {
    if (hub) broadcastAppended(db, hub, f)
    if (!push || f.type === 'convo_meta') continue
    try {
      pushPipeline?.onAppend(f.userId, toEventShape({ seq: f.seq, convo_id: f.convoId, ts: f.ts, sender: f.sender, type: f.type, payload: f.payload }), null)
    } catch (err) {
      console.error('integration: push failed', err)
    }
  }
}

// The feed was made with the integration, by a call that had no connected
// apps to tell: its first event announces it. Every write asks, so the
// lookup must go by conversation: with a bare `user_id=?` SQLite walks the
// owner's events from the first one, and on a big journal that takes minutes.
// The unary + keeps user_id out of the choice of index.
export const FEED_HAS_EVENTS_SQL = 'SELECT 1 FROM events WHERE convo_id=? AND +user_id=? LIMIT 1'
function announceFeed(db, fan, iw) {
  if (db.prepare(FEED_HAS_EVENTS_SQL).get(iw.feedConvoId, iw.ownerUserId)) return
  const convo = db.prepare('SELECT title FROM conversations WHERE id=? AND owner_user_id=?').get(iw.feedConvoId, iw.ownerUserId)
  say(db, fan, { userId: iw.ownerUserId, convoId: iw.feedConvoId, sender: JOURNAL, type: 'convo_meta',
    payload: { title: convo?.title ?? iw.displayName, parent_convo_id: null, system: integrationSystem(iw.integrationDeviceId) } })
}

// An item marker for the integration's write, in the item's owner
// conversation, appended inside the write's own transaction: the item
// change, its marker and its audit row commit together or not at all, and
// `deliver` broadcasts it once committed. Never an old-client fallback text
// and never a wake: the marker's `integration:` sender reaches no agent
// (integration-text.js shapeEvent), so nothing here is a turn.
function sayMarker(db, fan, iw, item, action, comment = null) {
  const payload = itemMarkerPayload({ item, action, by: 'agent', comment })
  return say(db, fan, { userId: iw.ownerUserId, convoId: item.origin_convo_id, sender: integrationSender(iw), type: ITEM_EVENT_TYPE, payload })
}

// The acceptance time of a write: read inside its transaction, so the
// daily caps, the audit row and Retry-After count it on the day it is
// accepted, not the day its request arrived.
const acceptedAt = (ctx) => (ctx.clock ?? Date.now)()

// `call`: {route, ip, bytes, idemKey, bodyHash} for the audit row; `now`:
// the acceptance time.
const okRow = (iw, call, now, status, answer, extra = {}) => ({
  deviceId: iw.integrationDeviceId, route: call.route, status, result: 'ok', idemKey: call.idemKey ?? null, ip: call.ip ?? null,
  bytes: call.bytes ?? null, bodyHash: call.bodyHash ?? null, answer, now, ...extra,
})

const MESSAGE_FIELDS = new Set(['text', 'idem_key', 'level'])

// POST /integration/v1/messages {text, idem_key?, level?: 'quiet'|'normal'}
// → 201 {seq}. A quiet integration's messages, or one sent with level
// 'quiet', send no push but stay unread; a message cannot raise its level.
export function postMessage(ctx, iw, input, call) {
  const { db } = ctx
  const stray = strayField(input, MESSAGE_FIELDS)
  if (stray !== null) return fail(400, 'field_not_allowed', { field: stray })
  const missing = scopeMissing(iw, 'messages')
  if (missing) return missing
  if (typeof input.text !== 'string') return fail(400, 'bad_request', { detail: 'text must be a string' })
  if (Buffer.byteLength(input.text, 'utf8') > MESSAGE_TEXT_MAX_BYTES) return fail(413, 'too_large', { max_bytes: MESSAGE_TEXT_MAX_BYTES })
  if (input.level !== undefined && input.level !== 'quiet' && input.level !== 'normal') return fail(400, 'bad_request', { detail: "level must be 'quiet' or 'normal'" })
  const text = sieveText(input.text).trim()
  if (!text) return fail(400, 'bad_request', { detail: 'text is empty' })
  const quiet = iw.pushLevel === 'quiet' || input.level === 'quiet'
  const payload = { body: text, from: 'integration', source: sourceOf(iw), ...(quiet ? { quiet: true } : {}) }
  const fan = []
  const out = db.transaction(() => {
    const lock = locked(db, iw)
    if (lock) return lock
    const now = acceptedAt(ctx)
    const over = overDailyCap(db, iw, { now })
    if (over) return overCap(over, now)
    announceFeed(db, fan, iw)
    const r = say(db, fan, { userId: iw.ownerUserId, convoId: iw.feedConvoId, sender: integrationSender(iw), type: 'text', payload })
    const answer = { seq: r.seq }
    recordWrite(db, okRow(iw, call, now, 201, answer, { eventSeq: r.seq }))
    return { status: 201, body: answer }
  })()
  if (out.status === 201) deliver(ctx, fan)
  return out
}

const ITEM_FIELDS = new Set(['kind', 'title', 'body', 'actions', 'labels', 'links', 'idem_key'])
const FILING_SCOPE = { notice: 'notices', question: 'questions' }

// The fields of a filing, sieved and bounded → {ok:true, value} or a
// refusal.
function itemFields(input) {
  if (typeof input.title !== 'string') return fail(400, 'bad_request', { detail: 'title must be a string' })
  if (input.title.length > TITLE_MAX) return fail(413, 'too_large', { field: 'title', max: TITLE_MAX })
  if (input.body !== undefined && typeof input.body !== 'string') return fail(400, 'bad_request', { detail: 'body must be a string' })
  if (typeof input.body === 'string' && input.body.length > BODY_MAX) return fail(413, 'too_large', { field: 'body', max: BODY_MAX })
  const fields = { title: sieveLine(input.title) }
  if (input.body !== undefined) fields.body = sieveText(input.body)
  if (input.labels !== undefined) {
    if (!Array.isArray(input.labels) || input.labels.some((l) => typeof l !== 'string')) return fail(400, 'bad_request', { detail: 'labels must be a list of strings' })
    fields.labels = input.labels.map(sieveLine)
  }
  if (input.links !== undefined) {
    if (!Array.isArray(input.links)) return fail(400, 'bad_request', { detail: 'links must be a list' })
    fields.links = []
    for (const l of input.links) {
      if (!l || typeof l !== 'object' || Array.isArray(l) || typeof l.url !== 'string') return fail(400, 'bad_request', { detail: 'each link is {url, title?}' })
      const url = stripHidden(l.url).trim()
      // Web addresses only: never the apps' own scheme.
      if (!/^https?:\/\//i.test(url)) return fail(400, 'bad_request', { detail: 'links must be http(s) addresses' })
      const link = { url }
      if (l.title !== undefined) {
        if (typeof l.title !== 'string') return fail(400, 'bad_request', { detail: 'a link title must be a string' })
        link.title = sieveLine(l.title)
      }
      fields.links.push(link)
    }
  }
  if (input.actions !== undefined) {
    if (!Array.isArray(input.actions) || input.actions.some((a) => typeof a !== 'string')) return fail(400, 'invalid_actions')
    fields.actions = input.actions.map(sieveLine)
  }
  const v = validateItemFields(fields)
  if (!v.ok) return fail(400, v.error ?? 'bad_request', v.max !== undefined ? { max: v.max } : {})
  return { ok: true, value: v.value }
}

// POST /integration/v1/items → 201 {id, num}: a notice (scope notices, no
// actions) or a question (scope questions), owned by the feed and awaiting
// the user.
export function fileItem(ctx, iw, input, call) {
  const { db } = ctx
  const stray = strayField(input, ITEM_FIELDS)
  if (stray !== null) return fail(400, 'field_not_allowed', { field: stray })
  if (input.kind === 'task' || input.kind === 'decision') return fail(400, 'kind_not_allowed')
  // Own keys of a string only: an array or 'constructor' finds no scope.
  const scope = typeof input.kind === 'string' && Object.hasOwn(FILING_SCOPE, input.kind) ? FILING_SCOPE[input.kind] : null
  if (!scope) return fail(400, 'bad_request', { detail: "kind must be 'notice' or 'question'" })
  const missing = scopeMissing(iw, scope)
  if (missing) return missing
  // A notice gets the built-in Seen button and nothing else.
  if (input.kind === 'notice' && Array.isArray(input.actions) && input.actions.length > 0) return fail(400, 'notice_actions_not_allowed')
  const f = itemFields(input)
  if (!f.ok) return f
  const { title, body = '', labels = [], links = [], actions = [] } = f.value
  let item = null
  const fan = []
  const out = db.transaction(() => {
    const lock = locked(db, iw)
    if (lock) return lock
    const now = acceptedAt(ctx)
    const over = overDailyCap(db, iw, { filing: input.kind, now })
    if (over) return overCap(over, now)
    const made = createItem(db, {
      userId: iw.ownerUserId, kind: input.kind, title, body, labels, links, actions: input.kind === 'notice' ? [] : actions,
      awaiting: 'user', originConvoId: iw.feedConvoId, originDeviceId: iw.integrationDeviceId, createdBy: 'agent', inheritMission: false,
      idemKey: call.idemKey == null ? null : `integration:${iw.integrationDeviceId}:${call.idemKey}`, now,
    })
    item = made.item
    // A filing may be the integration's first write: the feed is announced
    // before its first marker, in the same transaction.
    announceFeed(db, fan, iw)
    sayMarker(db, fan, iw, item, 'created')
    const answer = { id: item.id, num: item.num }
    recordWrite(db, okRow(iw, call, now, 201, answer, { itemId: item.id, itemKind: item.kind }))
    return { status: 201, body: answer }
  })()
  if (out.status === 201) deliver(ctx, fan)
  return out
}

// The item `itemId` when this integration filed it, else a refusal: 403
// for an item it did not file and for one that does not exist alike, so
// a token learns nothing about other items.
function ownItem(db, iw, itemId) {
  const row = typeof itemId === 'string' && itemId
    ? db.prepare('SELECT id, kind, state, filed_by_device_id FROM items WHERE id=? AND user_id=?').get(itemId, iw.ownerUserId)
    : null
  if (!row || row.filed_by_device_id !== iw.integrationDeviceId) return { refusal: fail(403, 'not_filed_by_integration') }
  return { row }
}

// An optional comment on a close or reopen: sieved, bounded.
function optionalComment(input) {
  if (input.comment === undefined) return { ok: true, value: '' }
  if (typeof input.comment !== 'string') return fail(400, 'bad_request', { detail: 'comment must be a string' })
  if (input.comment.length > BODY_MAX) return fail(413, 'too_large', { field: 'comment', max: BODY_MAX })
  return { ok: true, value: sieveText(input.comment).trim() }
}

const COMMENT_FIELDS = new Set(['body', 'idem_key'])

// POST /integration/v1/items/:id/comments {body, idem_key?} → 201
// {id, num, comment_id}. No buttons: a comment by an integration never
// asks the user for anything.
export function commentOwn(ctx, iw, itemId, input, call) {
  const { db } = ctx
  const stray = strayField(input, COMMENT_FIELDS)
  if (stray !== null) return fail(400, 'field_not_allowed', { field: stray })
  const missing = scopeMissing(iw, 'update_own')
  if (missing) return missing
  const own = ownItem(db, iw, itemId)
  if (own.refusal) return own.refusal
  if (typeof input.body !== 'string') return fail(400, 'bad_request', { detail: 'body must be a string' })
  if (input.body.length > BODY_MAX) return fail(413, 'too_large', { field: 'body', max: BODY_MAX })
  const body = sieveText(input.body).trim()
  if (!body) return fail(400, 'bad_request', { detail: 'body is empty' })
  let done = null
  const fan = []
  const out = db.transaction(() => {
    const lock = locked(db, iw)
    if (lock) return lock
    const now = acceptedAt(ctx)
    const over = overDailyCap(db, iw, { now })
    if (over) return overCap(over, now)
    done = addComment(db, {
      userId: iw.ownerUserId, itemId: own.row.id, author: 'agent', deviceId: iw.integrationDeviceId, convoId: null, body,
      sourceDeviceId: iw.integrationDeviceId, now,
    })
    sayMarker(db, fan, iw, done.item, 'commented', done.comment)
    const answer = { id: done.item.id, num: done.item.num, comment_id: done.comment.id }
    recordWrite(db, okRow(iw, call, now, 201, answer, { itemId: done.item.id, itemKind: done.item.kind }))
    return { status: 201, body: answer }
  })()
  if (out.status === 201) deliver(ctx, fan)
  return out
}

const CLOSE_FIELDS = new Set(['resolution', 'comment', 'idem_key'])
// Never 'answered' or 'decided': those read as the user's call.
const INTEGRATION_RESOLUTIONS = ['done', 'cancelled']

// POST /integration/v1/items/:id/close {resolution, comment?, idem_key?} →
// 200 {id, num, state, resolution}.
export function closeOwn(ctx, iw, itemId, input, call) {
  const { db } = ctx
  const stray = strayField(input, CLOSE_FIELDS)
  if (stray !== null) return fail(400, 'field_not_allowed', { field: stray })
  const missing = scopeMissing(iw, 'update_own')
  if (missing) return missing
  const own = ownItem(db, iw, itemId)
  if (own.refusal) return own.refusal
  if (!INTEGRATION_RESOLUTIONS.includes(input.resolution)) return fail(400, 'bad_request', { detail: "resolution must be 'done' or 'cancelled'" })
  const c = optionalComment(input)
  if (!c.ok) return c
  let done = null
  const fan = []
  const out = db.transaction(() => {
    const lock = locked(db, iw)
    if (lock) return lock
    const now = acceptedAt(ctx)
    const over = overDailyCap(db, iw, { now })
    if (over) return overCap(over, now)
    done = closeItem(db, {
      userId: iw.ownerUserId, itemId: own.row.id, resolution: input.resolution, author: 'agent', deviceId: iw.integrationDeviceId,
      comment: c.value, sourceDeviceId: iw.integrationDeviceId, now,
    })
    if (!done) return fail(409, 'item_closed')
    sayMarker(db, fan, iw, done.item, 'closed', done.comment)
    const answer = { id: done.item.id, num: done.item.num, state: done.item.state, resolution: done.item.resolution }
    recordWrite(db, okRow(iw, call, now, 200, answer, { itemId: done.item.id, itemKind: done.item.kind }))
    return { status: 200, body: answer }
  })()
  if (out.status === 200) deliver(ctx, fan)
  return out
}

const REOPEN_FIELDS = new Set(['comment', 'idem_key'])

// POST /integration/v1/items/:id/reopen {comment?, idem_key?} → 200
// {id, num, state, awaiting}. The item awaits the user again and stays
// where it is. A reopen counts as a new filing of its kind for the caps.
export function reopenOwn(ctx, iw, itemId, input, call) {
  const { db } = ctx
  const stray = strayField(input, REOPEN_FIELDS)
  if (stray !== null) return fail(400, 'field_not_allowed', { field: stray })
  const missing = scopeMissing(iw, 'update_own')
  if (missing) return missing
  const own = ownItem(db, iw, itemId)
  if (own.refusal) return own.refusal
  const c = optionalComment(input)
  if (!c.ok) return c
  let done = null
  const fan = []
  const out = db.transaction(() => {
    const lock = locked(db, iw)
    if (lock) return lock
    const now = acceptedAt(ctx)
    const over = overDailyCap(db, iw, { filing: own.row.kind, now })
    if (over) return overCap(over, now)
    done = reopenItem(db, {
      userId: iw.ownerUserId, itemId: own.row.id, author: 'agent', deviceId: iw.integrationDeviceId,
      comment: c.value, sourceDeviceId: iw.integrationDeviceId, now,
    })
    if (!done) return fail(409, 'item_open')
    sayMarker(db, fan, iw, done.item, 'reopened', done.comment)
    const answer = { id: done.item.id, num: done.item.num, state: done.item.state, awaiting: done.item.awaiting }
    recordWrite(db, okRow(iw, call, now, 200, answer, { itemId: done.item.id, itemKind: done.item.kind }))
    return { status: 200, body: answer }
  })()
  if (out.status === 200) deliver(ctx, fan)
  return out
}

// --- the journal's rate-limit notice ----------------------------------------

const LIMIT_WORDS = {
  perMinute: (n) => `more than ${n} calls in a minute`,
  writes: (n) => `more than ${n} writes in a day`,
  questions: (n) => `more than ${n} questions in a day`,
  notices: (n) => `more than ${n} notices in a day`,
}

// Over any limit: at most once per UTC day, a notice in the integration's
// feed saying so, naming the limit. The journal writes it (sender
// `journal`, device 0, filed by no device), so no integration may update
// it and it counts toward no limit. `which`: perMinute | writes | questions
// | notices; `max`: that limit.
export function noteRateLimit(ctx, iw, which, max, now = Date.now()) {
  const { db } = ctx
  const idemKey = `ratelimit:${iw.integrationDeviceId}:${utcDate(now)}`
  try {
    if (db.prepare('SELECT 1 FROM items WHERE user_id=? AND idem_key=?').get(iw.ownerUserId, idemKey)) return false
    const fan = []
    // The notice, its marker and the feed's announcement commit together: a
    // marker that failed after the notice committed would never be retried,
    // since the day's key already stands.
    const made = db.transaction(() => {
      announceFeed(db, fan, iw)
      const m = createItem(db, {
        userId: iw.ownerUserId, kind: 'notice', title: `${iw.displayName} hit its rate limit`,
        body: `${iw.displayName} made ${(LIMIT_WORDS[which] ?? LIMIT_WORDS.writes)(max)}. Calls over a limit are refused until it resets, so some of its messages or items may be missing here.`,
        awaiting: 'user', originConvoId: iw.feedConvoId, originDeviceId: 0, createdBy: 'agent', idemKey, inheritMission: false, now,
      })
      if (!m.duplicate) {
        const payload = itemMarkerPayload({ item: m.item, action: 'created', by: 'agent' })
        say(db, fan, { userId: iw.ownerUserId, convoId: iw.feedConvoId, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload })
      }
      return m
    })()
    // Broadcast all, push the marker (never the convo_meta), once committed.
    deliver(ctx, fan)
    if (made.duplicate) return false
    return true
  } catch (err) {
    console.error(`integration: rate-limit notice for ${iw.integrationDeviceId} failed: ${err?.message || err}`)
    return false
  }
}

// GET /integration/v1/whoami → 200 {slug, display_name, scopes}.
export const whoami = (iw) => ({ slug: iw.slug ?? null, display_name: iw.displayName, scopes: [...iw.scopes] })
