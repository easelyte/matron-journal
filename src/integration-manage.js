// Managing integrations (spec: integration identities §6.1, §8.1, §8.2, §10
// "Converting an existing script device"): create, change, rotate, revoke,
// remove and adopt, for the user's own apps (src/integration-manage-http.js,
// client tokens only) and for the host's administrator (bin/matron-admin.js
// `integration …`). Both go through the functions here, so both write the
// same audit.
//
// Every change writes one integration_admin_log row per thing it changes,
// in the same transaction as the change: if the row cannot be written the
// change fails whole. Create, a scope widening, rotate and revoke also write
// a security event (src/security-log.js) naming the integration and who
// acted, never a token or a hash. Creating an integration with `questions`,
// or adding `questions` to a live one, files a For you notice in its feed:
// the journal's own words (device 0, filed by no device), so the user sees
// that something can now ask them questions.
//
// While the journal's integrations_enabled is off nothing can be created,
// adopted or changed; revoking and removing always work.
import { randomBytes } from 'node:crypto'
import { backfillLineageFlags } from './cause-hops.js'
import { append, broadcastAppended, toEventShape } from './journal.js'
import { createItem, closeItem } from './items.js'
import { itemMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { setArchived, sendArchiveFrame } from './archive.js'
import {
  INTEGRATION_SCOPES, cleanDisplayName, insertIntegration, integrationSystem,
  newIntegrationToken, hashIntegrationToken,
} from './integrations.js'
import { integrationsEnabled, INTEGRATION_LIMIT_MAX, writesToday, utcDate, utcDayStart } from './integration-api.js'

const JOURNAL = 'journal'
const DAY = 24 * 60 * 60 * 1000

// A refusal: `status`, `code` (the answer's `error`) and extra fields.
export class ManageError extends Error {
  constructor(status, code, extra = {}) {
    super(code)
    this.status = status
    this.code = code
    this.extra = extra
  }
}
const refuse = (status, code, extra) => { throw new ManageError(status, code, extra) }

// --- input ------------------------------------------------------------------

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
export const RESERVED_SLUGS = Object.freeze(['journal'])
export const DEFAULT_SCOPES = Object.freeze(['messages', 'notices', 'update_own'])
export const PUSH_LEVELS = Object.freeze(['normal', 'quiet'])
const CAP_KEYS = ['questions', 'notices']

export function checkSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) refuse(400, 'slug_invalid', { detail: 'a slug is 1 to 32 of a-z 0-9 -, starting with a letter or digit' })
  if (RESERVED_SLUGS.includes(slug)) refuse(400, 'slug_reserved')
  return slug
}

export function checkDisplayName(name) {
  const clean = cleanDisplayName(name)
  if (!clean) refuse(400, 'display_name_invalid')
  return clean
}

// A list of known scope names → the same set, in INTEGRATION_SCOPES order.
export function checkScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.some((s) => !INTEGRATION_SCOPES.includes(s))) {
    refuse(400, 'scopes_invalid', { scopes: INTEGRATION_SCOPES })
  }
  return INTEGRATION_SCOPES.filter((s) => scopes.includes(s))
}

export function checkPushLevel(level) {
  if (!PUSH_LEVELS.includes(level)) refuse(400, 'push_level_invalid')
  return level
}

// {questions?, notices?}: this integration's own daily caps, whole numbers
// from 1; null for the journal's. → the object to store, or null.
export function checkCaps(caps) {
  if (caps === null) return null
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) refuse(400, 'caps_invalid')
  const out = {}
  for (const [k, v] of Object.entries(caps)) {
    if (!CAP_KEYS.includes(k) || !Number.isInteger(v) || v < 1 || v > INTEGRATION_LIMIT_MAX) refuse(400, 'caps_invalid', { detail: `caps are {questions?, notices?}, whole numbers from 1 to ${INTEGRATION_LIMIT_MAX}` })
    out[k] = v
  }
  return Object.keys(out).length ? out : null
}

const parseJson = (text, fallback) => {
  if (text == null) return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

// --- reads ------------------------------------------------------------------

const rowOf = (db, userId, deviceId) => (Number.isInteger(deviceId) && deviceId > 0
  ? db.prepare('SELECT * FROM integrations WHERE device_id=? AND user_id=?').get(deviceId, userId) ?? null
  : null)

// The integration `deviceId` of `userId` that can still be changed (live or
// revoked, not removed), or a 404.
export function requireIntegration(db, userId, deviceId) {
  const row = rowOf(db, userId, deviceId)
  return row && row.removed_at == null ? row : refuse(404, 'not_found')
}

// Any integration `deviceId` of `userId`, removed ones included, for the
// reads that show its history; or a 404.
export function requireIntegrationRecord(db, userId, deviceId) {
  return rowOf(db, userId, deviceId) ?? refuse(404, 'not_found')
}

// One integration as the apps see it: what it is, what it may do, and what
// it did lately (from its request audit: the last accepted write, today's
// counts and the accepted writes of the last seven UTC days).
// `writes_today` is `today.writes`, flat for the apps' list row.
export function integrationView(db, row, now = Date.now()) {
  const last = db.prepare("SELECT MAX(ts) AS ts FROM integration_writes WHERE integration_device_id=? AND result='ok'").get(row.device_id).ts
  const days = db.prepare(`SELECT (ts / ${DAY}) AS day, COUNT(*) AS writes FROM integration_writes
    WHERE integration_device_id=? AND result='ok' AND ts>=? GROUP BY day ORDER BY day DESC`)
    .all(row.device_id, utcDayStart(now) - 6 * DAY)
    .map((d) => ({ date: utcDate(d.day * DAY), writes: d.writes }))
  const today = writesToday(db, row.device_id, now)
  return {
    id: row.device_id, slug: row.slug, display_name: row.display_name, scopes: parseJson(row.scopes, []),
    push_level: row.push_level, caps: parseJson(row.caps, null), feed_convo_id: row.feed_convo_id,
    created_at: row.created_at, created_by_device_id: row.created_by_device_id ?? null,
    revoked: row.revoked_at != null, revoked_at: row.revoked_at ?? null,
    removed: row.removed_at != null, removed_at: row.removed_at ?? null,
    last_write_at: last ?? null, writes_today: today.writes, today, days,
  }
}

export function listIntegrations(db, userId, now = Date.now()) {
  return db.prepare('SELECT * FROM integrations WHERE user_id=? ORDER BY created_at, device_id').all(userId).map((r) => integrationView(db, r, now))
}

export const PAGE_DEFAULT = 100
export const PAGE_MAX = 500

// One page, newest first: `limit` rows before the row id `before`, and the
// cursor of the next page only when there is one (a row past the page).
const pageOf = (stmt, deviceId, { limit, before }) => {
  const rows = stmt.all(deviceId, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
  const more = rows.length > limit
  if (more) rows.length = limit
  return { rows, next_before: more ? rows[rows.length - 1].id : null }
}

// The request audit, newest first, `limit` rows before the row id `before`.
export function writesOf(db, deviceId, { limit = PAGE_DEFAULT, before = null } = {}) {
  const { rows, next_before } = pageOf(db.prepare(`SELECT id, ts, route, http_status, result, count, item_id, item_kind, event_seq, idem_key, ip, bytes
    FROM integration_writes WHERE integration_device_id=? AND id < ? ORDER BY id DESC LIMIT ?`), deviceId, { limit, before })
  return { writes: rows, next_before }
}

const listOf = (xs) => xs.join(', ')

// One line of plain English for a management audit row, built from its
// action and detail. Detail never holds a token or a hash, and neither
// does this.
export function adminLogSummary(action, detail) {
  const d = detail && typeof detail === 'object' ? detail : {}
  const scopes = Array.isArray(d.scopes) ? d.scopes : []
  switch (action) {
    case 'create': return scopes.length ? `Created with ${listOf(scopes)}` : 'Created with no scopes'
    case 'rename': return `Renamed from ${d.from} to ${d.to}`
    case 'scopes': {
      const from = Array.isArray(d.from) ? d.from : []
      const to = Array.isArray(d.to) ? d.to : []
      const added = to.filter((s) => !from.includes(s))
      const removed = from.filter((s) => !to.includes(s))
      const parts = [added.length ? `added ${listOf(added)}` : null, removed.length ? `removed ${listOf(removed)}` : null].filter(Boolean)
      return parts.length ? `Scopes: ${parts.join('; ')}` : 'Scopes changed'
    }
    case 'push_level': return `Push level: ${d.to}`
    case 'caps': return 'Caps changed'
    case 'rotate': return 'Token rotated'
    case 'revoke': return 'Revoked'
    case 'remove': return 'Removed'
    case 'adopt': return 'Adopted from a device'
    default: return String(action)
  }
}

// The management audit, newest first, as writesOf. `actor_device_name`:
// the acting client device's name; null for the admin CLI or a device
// since deleted.
export function adminLogOf(db, deviceId, { limit = PAGE_DEFAULT, before = null } = {}) {
  const { rows, next_before } = pageOf(db.prepare(`SELECT l.id, l.ts, l.action, l.actor, l.actor_device_id, d.name AS actor_device_name, l.ip, l.detail
    FROM integration_admin_log l LEFT JOIN devices d ON d.id = l.actor_device_id AND d.kind = 'client' AND l.actor = 'client'
    WHERE l.integration_device_id=? AND l.id < ? ORDER BY l.id DESC LIMIT ?`), deviceId, { limit, before })
  return {
    entries: rows.map((r) => {
      const detail = parseJson(r.detail, null)
      return { ...r, actor_device_name: r.actor_device_name ?? null, detail, summary: adminLogSummary(r.action, detail) }
    }),
    next_before,
  }
}

// --- audit ------------------------------------------------------------------

// `actor`: who acts. A client: {actor: 'client', deviceId, deviceName, ip};
// the host: {actor: 'admin_cli'} (no device, no address).
export const ADMIN_CLI = Object.freeze({ actor: 'admin_cli', deviceId: null, deviceName: null, ip: null })
const actorLabel = (actor) => (actor.actor === 'admin_cli' ? 'the admin CLI' : (actor.deviceName || `device ${actor.deviceId}`))

// One management audit row. Throws on failure: called inside the change's
// transaction, which then fails whole.
function logAdmin(db, deviceId, action, actor, detail, now) {
  return db.prepare(`INSERT INTO integration_admin_log(integration_device_id, ts, action, actor, actor_device_id, ip, detail)
    VALUES(?,?,?,?,?,?,?)`).run(deviceId, now, action, actor.actor, actor.actor === 'client' ? actor.deviceId : null, actor.ip ?? null, detail == null ? null : JSON.stringify(detail)).lastInsertRowid
}

export const integrationTarget = (deviceId, slug) => `integration:${deviceId}${slug ? `:${slug}` : ''}`

// A security event, recorded inside the change's transaction (it goes if
// the change rolls back). Strict: a failure to store it throws, so the
// change rolls back with it and the call answers 500; a create, scope
// widening, rotation or revocation never happens without its event.
function securityEvent(ctx, userId, event, actor, row) {
  ctx.securityLog?.record(userId, event, {
    deviceId: actor.actor === 'client' ? actor.deviceId : null,
    ...(actor.actor === 'client' ? {} : { deviceName: null, sourceIp: null }),
    target: integrationTarget(row.device_id, row.slug),
    decidedBy: actor.actor === 'client' ? 'user' : 'admin_cli',
  }, { strict: true })
}

// --- fan-out ----------------------------------------------------------------

// Appends inside the caller's transaction; `fan` collects what to send once
// it has committed.
function say(db, fan, { userId, convoId, type, payload, push = false }) {
  const r = append(db, { userId, convoId, sender: JOURNAL, type, payload })
  if (!r.duplicate) fan.push({ userId, convoId, seq: r.seq, ts: r.ts, sender: JOURNAL, type, payload, push })
  return r
}

function deliver(ctx, fan) {
  const { db, hub = null, pushPipeline = null } = ctx
  for (const f of fan) {
    try {
      if (hub) broadcastAppended(db, hub, f)
      if (f.push) pushPipeline?.onAppend(f.userId, toEventShape({ seq: f.seq, convo_id: f.convoId, ts: f.ts, sender: f.sender, type: f.type, payload: f.payload }), null)
    } catch (err) {
      console.error('integration: management fan-out failed (saved)', err)
    }
  }
}

// The feed's meta, as the apps read it from a convo_meta event.
const feedMeta = (row, extra = {}) => ({ title: row.display_name, parent_convo_id: null, system: integrationSystem(row.device_id), ...extra })

// --- the For you notice -------------------------------------------------------

// When `scopes` holds questions: a notice in the feed, once per change that
// adds it (idem key integration-questions:<device id>:<audit row id>). A
// repeated PATCH changes nothing, so it never gets here; removing questions
// and adding it back is a new change and files a new notice.
function questionsNotice(db, fan, row, scopes, actor, { created, logId }, now) {
  if (!scopes.includes('questions')) return null
  const made = createItem(db, {
    userId: row.user_id, kind: 'notice', title: `${row.display_name} can now ask you questions`,
    body: `${created ? 'Created' : 'Changed'} from ${actorLabel(actor)}. If that was not you, revoke it in Settings → Integrations.`,
    awaiting: 'user', originConvoId: row.feed_convo_id, originDeviceId: 0, createdBy: 'agent',
    idemKey: `integration-questions:${row.device_id}:${logId}`, now,
  })
  if (made.duplicate) return null
  say(db, fan, { userId: row.user_id, convoId: row.feed_convo_id, type: ITEM_EVENT_TYPE, payload: itemMarkerPayload({ item: made.item, action: 'created', by: 'agent' }), push: true })
  return made.item
}

const requireEnabled = (db) => { if (!integrationsEnabled(db)) refuse(403, 'integrations_disabled') }
const requireLive = (row) => { if (row.revoked_at != null) refuse(409, 'integration_revoked') }
const slugTaken = (db, userId, slug) => !!db.prepare('SELECT 1 FROM integrations WHERE user_id=? AND slug=?').get(userId, slug)

// --- create -----------------------------------------------------------------

// → {integration (the view), token}: the token is shown this once.
export function createIntegration(ctx, userId, input, actor, now = Date.now()) {
  const { db } = ctx
  requireEnabled(db)
  const slug = checkSlug(input.slug)
  const displayName = checkDisplayName(input.display_name)
  const scopes = input.scopes === undefined ? [...DEFAULT_SCOPES] : checkScopes(input.scopes)
  const pushLevel = input.push_level === undefined ? 'normal' : checkPushLevel(input.push_level)
  const caps = input.caps === undefined ? null : checkCaps(input.caps)
  const token = newIntegrationToken()
  const fan = []
  const row = db.transaction(() => {
    if (slugTaken(db, userId, slug)) refuse(409, 'slug_taken')
    const made = insertIntegration(db, {
      userId, slug, displayName, scopes, createdByDeviceId: actor.actor === 'client' ? actor.deviceId : null,
      tokenHash: hashIntegrationToken(token), now,
    })
    db.prepare('UPDATE integrations SET push_level=?, caps=? WHERE device_id=?').run(pushLevel, caps == null ? null : JSON.stringify(caps), made.deviceId)
    const r = db.prepare('SELECT * FROM integrations WHERE device_id=?').get(made.deviceId)
    // The feed is new: its first event announces it to the apps.
    say(db, fan, { userId, convoId: r.feed_convo_id, type: 'convo_meta', payload: feedMeta(r) })
    const logId = logAdmin(db, r.device_id, 'create', actor, { slug, display_name: displayName, scopes, push_level: pushLevel, caps }, now)
    securityEvent(ctx, userId, 'integration_created', actor, r)
    questionsNotice(db, fan, r, scopes, actor, { created: true, logId }, now)
    return r
  })()
  deliver(ctx, fan)
  return { integration: integrationView(db, row, now), token }
}

// --- change -----------------------------------------------------------------

const PATCH_FIELDS = new Set(['display_name', 'scopes', 'push_level', 'caps'])

// PATCH: any of display_name, scopes, push_level, caps. One audit row per
// field that changes; a field set to the value it has changes nothing.
// → the view.
export function updateIntegration(ctx, userId, deviceId, input, actor, now = Date.now()) {
  const { db } = ctx
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse(400, 'bad_request')
  if ('slug' in input) refuse(400, 'slug_immutable')
  const stray = Object.keys(input).find((k) => !PATCH_FIELDS.has(k))
  if (stray) refuse(400, 'field_not_allowed', { field: stray })
  const next = {}
  if (input.display_name !== undefined) next.display_name = checkDisplayName(input.display_name)
  if (input.scopes !== undefined) next.scopes = checkScopes(input.scopes)
  if (input.push_level !== undefined) next.push_level = checkPushLevel(input.push_level)
  if (input.caps !== undefined) next.caps = checkCaps(input.caps)
  const fan = []
  const row = db.transaction(() => {
    const cur = requireIntegration(db, userId, deviceId)
    requireLive(cur)
    requireEnabled(db)
    if (next.display_name !== undefined && next.display_name !== cur.display_name) {
      db.prepare('UPDATE integrations SET display_name=? WHERE device_id=?').run(next.display_name, deviceId)
      db.prepare('UPDATE devices SET name=? WHERE id=?').run(next.display_name, deviceId)
      // The feed is titled with the name; past events keep the sender they
      // were stored with.
      db.prepare('UPDATE conversations SET title=? WHERE id=? AND owner_user_id=?').run(next.display_name, cur.feed_convo_id, userId)
      say(db, fan, { userId, convoId: cur.feed_convo_id, type: 'convo_meta', payload: feedMeta({ ...cur, display_name: next.display_name }) })
      logAdmin(db, deviceId, 'rename', actor, { from: cur.display_name, to: next.display_name }, now)
    }
    const oldScopes = parseJson(cur.scopes, [])
    if (next.scopes !== undefined && JSON.stringify(next.scopes) !== JSON.stringify(oldScopes)) {
      db.prepare('UPDATE integrations SET scopes=? WHERE device_id=?').run(JSON.stringify(next.scopes), deviceId)
      const logId = logAdmin(db, deviceId, 'scopes', actor, { from: oldScopes, to: next.scopes }, now)
      const added = next.scopes.filter((s) => !oldScopes.includes(s))
      const r = db.prepare('SELECT * FROM integrations WHERE device_id=?').get(deviceId)
      if (added.length) securityEvent(ctx, userId, 'integration_scopes_widened', actor, r)
      if (added.includes('questions')) questionsNotice(db, fan, r, next.scopes, actor, { created: false, logId }, now)
    }
    if (next.push_level !== undefined && next.push_level !== cur.push_level) {
      db.prepare('UPDATE integrations SET push_level=? WHERE device_id=?').run(next.push_level, deviceId)
      logAdmin(db, deviceId, 'push_level', actor, { from: cur.push_level, to: next.push_level }, now)
    }
    const oldCaps = parseJson(cur.caps, null)
    if (next.caps !== undefined && JSON.stringify(next.caps) !== JSON.stringify(oldCaps)) {
      db.prepare('UPDATE integrations SET caps=? WHERE device_id=?').run(next.caps == null ? null : JSON.stringify(next.caps), deviceId)
      logAdmin(db, deviceId, 'caps', actor, { from: oldCaps, to: next.caps }, now)
    }
    return db.prepare('SELECT * FROM integrations WHERE device_id=?').get(deviceId)
  })()
  deliver(ctx, fan)
  return integrationView(db, row, now)
}

// --- rotate -----------------------------------------------------------------

// A new token; the old one stops working at once (a bare 401: it is not a
// revoked integration's). → {integration, token}
export function rotateIntegration(ctx, userId, deviceId, actor, now = Date.now()) {
  const { db } = ctx
  const token = newIntegrationToken()
  const row = db.transaction(() => {
    const cur = requireIntegration(db, userId, deviceId)
    requireLive(cur)
    requireEnabled(db)
    db.prepare('UPDATE devices SET token_hash=? WHERE id=?').run(hashIntegrationToken(token), deviceId)
    logAdmin(db, deviceId, 'rotate', actor, null, now)
    securityEvent(ctx, userId, 'integration_rotated', actor, cur)
    return cur
  })()
  return { integration: integrationView(db, row, now), token }
}

// --- revoke -----------------------------------------------------------------

// The token stops working at once: its hash moves to revoked_token_hash
// (so the next call is told integration_revoked; a hash there
// authenticates nothing) and devices.token_hash gets a value no token
// hashes to. The device row keeps the name, for the labels of what it
// wrote. The feed stays, read-only, marked revoked. → the view.
export function revokeIntegration(ctx, userId, deviceId, actor, now = Date.now()) {
  const { db } = ctx
  const fan = []
  const row = db.transaction(() => {
    const cur = requireIntegration(db, userId, deviceId)
    requireLive(cur)
    const dev = db.prepare('SELECT token_hash FROM devices WHERE id=?').get(deviceId)
    db.prepare('UPDATE integrations SET revoked_at=?, revoked_token_hash=? WHERE device_id=?').run(now, dev?.token_hash ?? null, deviceId)
    db.prepare('UPDATE devices SET token_hash=?, name=? WHERE id=?').run(`revoked:${deviceId}:${randomBytes(16).toString('hex')}`, cur.display_name, deviceId)
    say(db, fan, { userId, convoId: cur.feed_convo_id, type: 'convo_meta', payload: feedMeta(cur, { integration_revoked: true }) })
    logAdmin(db, deviceId, 'revoke', actor, null, now)
    securityEvent(ctx, userId, 'integration_revoked', actor, cur)
    return db.prepare('SELECT * FROM integrations WHERE device_id=?').get(deviceId)
  })()
  deliver(ctx, fan)
  return integrationView(db, row, now)
}

// --- remove -----------------------------------------------------------------

// Only once revoked. Closes the feed's open items as cancelled, archives the
// feed and marks the integrations row removed: its slug is cleared, which
// frees it, and the row stays so the apps can list it and read its change
// history. The device row stays as a revoked tombstone, so what the
// integration wrote keeps its label. → {closed: number of items closed}
export function removeIntegration(ctx, userId, deviceId, actor, now = Date.now()) {
  const { db, hub = null } = ctx
  const fan = []
  let archived = []
  const out = db.transaction(() => {
    const cur = requireIntegration(db, userId, deviceId)
    if (cur.revoked_at == null) refuse(409, 'integration_live')
    const open = db.prepare("SELECT id FROM items WHERE user_id=? AND origin_convo_id=? AND state='open' ORDER BY created_at, id").all(userId, cur.feed_convo_id)
    for (const { id } of open) {
      const done = closeItem(db, {
        userId, itemId: id, resolution: 'cancelled', author: 'agent', deviceId: 0,
        comment: `Closed: ${cur.display_name} was removed.`, now,
      })
      if (done) say(db, fan, { userId, convoId: cur.feed_convo_id, type: ITEM_EVENT_TYPE, payload: itemMarkerPayload({ item: done.item, action: 'closed', by: 'agent', comment: done.comment }) })
    }
    archived = setArchived(db, userId, [cur.feed_convo_id], true, { now })
    // A removed integration's old token answers a plain 401, as an unknown
    // one does.
    db.prepare('UPDATE integrations SET slug=NULL, removed_at=?, revoked_token_hash=NULL WHERE device_id=?').run(now, deviceId)
    logAdmin(db, deviceId, 'remove', actor, { slug: cur.slug, display_name: cur.display_name, closed: open.length }, now)
    return { closed: open.length }
  })()
  deliver(ctx, fan)
  if (hub) sendArchiveFrame(hub, userId, archived, now)
  return out
}

// --- adopt ------------------------------------------------------------------

// Turns an existing agent device that a script uses (HTTP only) into an
// integration, in one transaction. Refused (409 adopt_refused, `reason`)
// when it is connected over a WebSocket (`connected`), owns more than one
// conversation, or is joined to any room. Its one conversation becomes its
// feed (marked system, no agent), or with none a new feed is made; its
// open items awaiting the agent await the user (nothing runs behind a
// feed); its past comments are tagged with it as their source. Its token
// keeps working, under the integration gate. → {integration, feed: 'existing'|'new'}
export function adoptDevice(ctx, deviceId, { slug, scopes, displayName = null, connected = false }, actor = ADMIN_CLI, now = Date.now()) {
  const { db } = ctx
  requireEnabled(db)
  checkSlug(slug)
  const wanted = scopes === undefined ? [...DEFAULT_SCOPES] : checkScopes(scopes)
  const fan = []
  const row = db.transaction(() => {
    const dev = Number.isInteger(deviceId) ? db.prepare('SELECT id, user_id, kind, name FROM devices WHERE id=?').get(deviceId) : null
    if (!dev) refuse(404, 'not_found')
    if (dev.kind !== 'agent') refuse(409, 'adopt_refused', { reason: dev.kind === 'integration' ? 'already_integration' : 'not_agent' })
    const name = checkDisplayName(displayName ?? dev.name)
    if (connected) refuse(409, 'adopt_refused', { reason: 'connected' })
    const owned = db.prepare('SELECT id FROM conversations WHERE agent_device_id=? AND owner_user_id=?').all(deviceId, dev.user_id)
    if (owned.length > 1) refuse(409, 'adopt_refused', { reason: 'owns_conversations' })
    if (db.prepare("SELECT 1 FROM convo_agents WHERE agent_device_id=? AND state IN ('joined','invited','awaiting_user') LIMIT 1").get(deviceId)) refuse(409, 'adopt_refused', { reason: 'joined_room' })
    if (slugTaken(db, dev.user_id, slug)) refuse(409, 'slug_taken')
    let feedConvoId
    let feed
    if (owned.length === 1) {
      feedConvoId = owned[0].id
      feed = 'existing'
      db.prepare('UPDATE conversations SET system=?, agent_device_id=NULL, agent_device_name=NULL, title=? WHERE id=?').run(integrationSystem(deviceId), name, feedConvoId)
    } else {
      feedConvoId = `integration_${randomBytes(12).toString('hex')}`
      feed = 'new'
      db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system)
        VALUES(?,?,?,'done',?,?)`).run(feedConvoId, dev.user_id, name, now, integrationSystem(deviceId))
    }
    db.prepare("UPDATE devices SET kind='integration', name=? WHERE id=?").run(name, deviceId)
    db.prepare(`INSERT INTO integrations(device_id, user_id, slug, display_name, feed_convo_id, scopes, created_at, created_by_device_id)
      VALUES(?,?,?,?,?,?,?,?)`).run(deviceId, dev.user_id, slug, name, feedConvoId, JSON.stringify(wanted), now, actor.actor === 'client' ? actor.deviceId : null)
    const handed = db.prepare(`UPDATE items SET awaiting='user', updated_at=? WHERE user_id=? AND state='open' AND awaiting='agent'
      AND (origin_convo_id=? OR origin_device_id=?)`).run(now, dev.user_id, feedConvoId, deviceId).changes
    const tagged = db.prepare('UPDATE item_comments SET source_device_id=? WHERE user_id=? AND device_id=? AND source_device_id IS NULL').run(deviceId, dev.user_id, deviceId).changes
    // The items it filed are an integration's from now on, and so is any
    // lineage that ran through them: the stored lineage answers are worked
    // out again (src/cause-hops.js).
    backfillLineageFlags(db, { adopted: true })
    const r = db.prepare('SELECT * FROM integrations WHERE device_id=?').get(deviceId)
    say(db, fan, { userId: dev.user_id, convoId: feedConvoId, type: 'convo_meta', payload: feedMeta(r, { agent_device_id: null }) })
    const logId = logAdmin(db, deviceId, 'adopt', actor, { slug, display_name: name, scopes: wanted, feed, convo_id: feedConvoId, items_to_user: handed, comments_tagged: tagged }, now)
    securityEvent(ctx, dev.user_id, 'integration_created', actor, r)
    questionsNotice(db, fan, r, wanted, actor, { created: true, logId }, now)
    return { r, feed }
  })()
  deliver(ctx, fan)
  return { integration: integrationView(db, row.r, now), feed: row.feed }
}
