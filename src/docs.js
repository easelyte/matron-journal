import { keepDeletedDoc } from './docs-deleted-store.js'
import { googleDeleteBlocked } from './docs-google-schema.js'
import { DOC_PRIVACY_SIEVE, changeSharedDoc, checkShare, deleteDocShareCards, endDocShare, liveForDoc } from './docs-share-state.js'
import { createHash } from 'node:crypto'
import { getContactRaw } from './contacts.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { deviceFeatures } from './db.js'
import { IDEM_KEY_MAX } from './http-who.js'
import { chatServices } from './people-chat-services.js'
import { decCursor, encCursor, newId } from './items.js'
import { ORIGIN_SIEVE } from './missions.js'
import { isPanicLocked } from './panic.js'
import { hasParticipants } from './participants.js'
import { filteredAgent } from './privacy.js'

export const MARKDOWN_MAX = 48 * 1024
export const TITLE_MAX = 120
const HOME_MAX = 20
const OWNER_MAX = 1000
const HISTORY_COUNT = 50
const HISTORY_BYTES = 1024 * 1024
const MUTATION_COUNT = 5000
const DAY_MS = 86400 * 1000
const JOIN_PAUSE_MS = 10 * 60 * 1000
const JOIN_MAX_MS = 30 * 60 * 1000
const JOIN_SHORT = 200

export const missing = { status: 404, body: { error: 'not_found' } }
export const invalidDoc = (reason) => ({ status: 400, body: { error: 'invalid_document', reason } })
export const docLimit = (error, limit) => ({ status: 413, body: { error, limit } })

function ownedChat(db, who, id) {
  return db.prepare(`SELECT agent_device_id, agent_kind, parent_convo_id, system, kind, mission_id
    FROM conversations WHERE id=? AND owner_user_id=?`).get(id, who.userId)
}

function eligibleChat(db, who, id, { allowCoordinator = false } = {}) {
  const c = ownedChat(db, who, id)
  // Bridges mark session upserts with agent_kind. A fresh room can have a
  // UUID and a managing device before the first membership row exists.
  if (!c || c.agent_kind == null || c.system != null || c.kind === 'channel' || c.parent_convo_id != null ||
      /^(?:bridge-|room_|people_|inbound_)/.test(id) || /:(?:sub|codex):/.test(id) ||
      (who.kind === 'agent' && c.agent_device_id !== who.deviceId)) return null
  if ((!allowCoordinator && getCoordinatorConvoId(db, who.userId) === id) || hasParticipants(db, id)) return null
  const room = db.prepare(`SELECT 1 FROM person_rooms WHERE owner_room_id=? OR guest_room_id=?
    UNION ALL SELECT 1 FROM fed_rooms WHERE room_id=?
    UNION ALL SELECT 1 FROM agent_spawn_requests WHERE room_id=?
    LIMIT 1`).get(id, id, id, id)
  return room ? null : c
}

function eligibleMission(db, who, id, excludePrivate) {
  return !!db.prepare(`SELECT 1 FROM missions m WHERE m.user_id=? AND m.id=?
    ${who.kind === 'agent' ? "AND m.state='open'" : ''}
    ${excludePrivate ? `AND ${ORIGIN_SIEVE}` : ''}`).get(who.userId, id)
}

function chatHomes(db, who, convoId, excludePrivate) {
  const chat = who.kind === 'agent' ? eligibleChat(db, who, convoId) : ownedChat(db, who, convoId)
  if (!chat) return null
  const homes = [{ kind: 'chat', id: convoId }]
  if (chat.mission_id && eligibleMission(db, who, chat.mission_id, excludePrivate)) {
    homes.push({ kind: 'mission', id: chat.mission_id })
  }
  return homes
}

// A document the person started belongs to no chat. Its home and chats are
// stored as an empty chat id: the columns take nothing else, and a journal
// from before still reads it.
const NO_CHAT = ''
export const NO_HOME = { kind: 'chat', id: NO_CHAT }
export const homeOf = (row) => ({ kind: row.home_id === NO_CHAT ? 'none' : row.home_kind, id: row.home_id })
// A document of the person's that is in the people chat whose session this is
// (src/people-chat-docs.js), wherever its home is.
const inPeopleChat = (db, who, convoId, docId) => !!db.prepare(`SELECT 1 FROM chat_sessions s JOIN chat_docs d ON d.chat_id=s.chat_id AND d.user_id=s.user_id
  WHERE s.convo_id=? AND s.user_id=? AND s.ended_at IS NULL AND d.doc_id=?`).get(convoId, who.userId, docId)
const inHomes = (row, homes) => homes.some(({ kind, id }) => row.home_kind === kind && row.home_id === id)

export function summary(row) {
  return {
    id: row.id, title: row.title, home: homeOf(row), version: row.version,
    updated_at: row.updated_at, updated_by: row.updated_by ?? 'agent', bytes: row.bytes,
    ...(row.outside_text ? { outside_text: true } : {}),
  }
}

function docSummary(db, who, docShare, row) {
  return { ...summary(row), ...sharedFlag(db, who, docShare, row.id) }
}

function sharedFlag(db, who, enabled, docId) {
  return enabled && who.kind === 'agent' && checkShare(db, liveForDoc(db, docId)).doc ? { shared: true } : {}
}

const DOC_FIELDS = 'id, title, home_kind, home_id, version, updated_at, bytes, updated_by, outside_text'
const agentWithoutDocEdit = (db, who) => who.kind === 'agent' && !deviceFeatures(db, who.deviceId)?.includes('docs_edit_v1')
export const docRow = (db, who, id, excludePrivate = false, excludeOutside = false) => db.prepare(`SELECT ${DOC_FIELDS}, markdown FROM docs
  WHERE user_id=? AND id=? ${excludePrivate ? DOC_PRIVACY_SIEVE : ''} ${excludeOutside ? 'AND outside_text=0' : ''}`).get(who.userId, id)
export const deviceExists = (db, who) => db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind=?')
  .get(who.deviceId, who.userId, who.kind)

export function canUseSharedDocs(db, who, convoId) {
  return filteredAgent(db, who) && deviceExists(db, who) && !isPanicLocked(db, who.userId) &&
    eligibleChat(db, who, convoId, { allowCoordinator: true })
}

export function readDocs(db, who, { convoId, missionId, docId, docShare }) {
  return db.transaction(() => {
    if (!deviceExists(db, who)) return missing
    const excludePrivate = filteredAgent(db, who)
    const excludeOutside = agentWithoutDocEdit(db, who)
    const homes = convoId != null ? chatHomes(db, who, convoId, excludePrivate) :
      missionId != null && eligibleMission(db, who, missionId, false) ? [{ kind: 'mission', id: missionId }] : null
    if (docId != null) {
      const row = docRow(db, who, docId, excludePrivate, excludeOutside)
      if (!row || (who.kind === 'agent' && (!homes || !(inHomes(row, homes) || inPeopleChat(db, who, convoId, docId))))) return missing
      return { status: 200, body: { ...docSummary(db, who, docShare, row), markdown: row.markdown } }
    }
    // An owner's documents keep their home ID even if the home row is gone.
    const requestedHome = convoId != null ? { kind: 'chat', id: convoId } :
      missionId != null ? { kind: 'mission', id: missionId } : null
    if (!homes && (who.kind !== 'client' || !requestedHome)) return missing
    const list = db.prepare(`SELECT ${DOC_FIELDS} FROM docs WHERE user_id=? AND home_kind=? AND home_id=?
      ${excludePrivate ? DOC_PRIVACY_SIEVE : ''} ${excludeOutside ? 'AND outside_text=0' : ''}`)
    const docs = (homes ?? [requestedHome]).flatMap(({ kind, id }) => list.all(who.userId, kind, id))
      .sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id))
      .map(row => docSummary(db, who, docShare, row))
    return homes || docs.length ? { status: 200, body: { docs, ...(docShare && who.kind === 'agent' ? { can_ask_share: true } : {}) } } : missing
  })()
}

// One page, newest change first. Null for a cursor this journal didn't make.
export const DOCS_PAGE = 50
export const DOCS_AFTER = '(updated_at<@at OR (updated_at=@at AND id>@id)) ORDER BY updated_at DESC, id LIMIT @limit'
export function docsPage(cursor) {
  const [at, id] = cursor ? decCursor(cursor) ?? [] : [Number.MAX_SAFE_INTEGER, '']
  return Number.isSafeInteger(at) && typeof id === 'string' ? { at, id, limit: DOCS_PAGE + 1 } : null
}
export const nextDocs = (rows) => rows.length > DOCS_PAGE ? encCursor([rows[DOCS_PAGE - 1].updated_at, rows[DOCS_PAGE - 1].id]) : null

export function currentShare(db, ownerId, docId) {
  const share = liveForDoc(db, docId)
  const { reason } = checkShare(db, share, { summary: true })
  if (reason) endDocShare(db, share.id, reason)
  if (!share || reason) return null
  return { share_id: share.id, contact_id: share.contact_id, recipient_label: recipientLabel(db, ownerId, share), role: share.role }
}

export const recipientLabel = (db, ownerId, share) => share.remote_key ? getContactRaw(db, ownerId, share.contact_id)?.peer_user :
  db.prepare('SELECT name FROM users WHERE id=?').pluck().get(share.recipient_id) || 'Contact'

const LAST_BY = { user: 'you', agent: 'your_agent' }

// Where a document `v` of @owner's came from, for their own apps. The chat of
// the session behind a people chat is that people chat. The mission is the
// document's own or else the one its chat is in now.
export const ORIGIN_FIELDS = `shown.id AS convo_id, NULLIF(shown.title,'') AS chat_title, m.num AS mission_num,
  COALESCE(NULLIF(m.name,''), m.title) AS mission_title, p.num AS project_num, p.title AS project_title`
export const ORIGIN_JOINS = `LEFT JOIN conversations c ON c.id=v.origin_convo_id AND c.owner_user_id=@owner
  LEFT JOIN conversations shown ON shown.owner_user_id=@owner AND shown.id=CASE WHEN c.people_chat_session IS NULL THEN c.id
    ELSE (SELECT convo_id FROM chat_sides WHERE id=c.people_chat_session AND user_id=@owner) END
  LEFT JOIN missions m ON m.user_id=@owner AND m.id=CASE v.home_kind WHEN 'mission' THEN v.home_id ELSE c.mission_id END
  LEFT JOIN projects p ON p.id=m.project_id AND p.user_id=@owner`
export const originOf = (row) => ({
  convo_id: row.convo_id, chat_title: row.chat_title,
  mission: row.mission_num === null ? null : { num: row.mission_num, title: row.mission_title },
  project: row.project_num === null ? null : { num: row.project_num, title: row.project_title },
})

// Every document of the person's, for their own apps only.
export function listOwnDocs(db, who, cursor, docShare) {
  const page = docsPage(cursor)
  if (!page) return { status: 400, body: { error: 'bad_request' } }
  if (who.kind !== 'client' || !deviceExists(db, who)) return missing
  const rows = db.prepare(`WITH page AS (SELECT * FROM docs WHERE user_id=@owner AND ${DOCS_AFTER})
    SELECT v.id, v.title, v.version, v.updated_at, v.updated_by, ${byName('v.id')}, ${ORIGIN_FIELDS}
    FROM page v ${ORIGIN_JOINS}
    ORDER BY v.updated_at DESC, v.id`).all({ ...page, owner: who.userId })
  return { status: 200, body: {
    docs: rows.slice(0, DOCS_PAGE).map(({ id, title, version, updated_at, updated_by, by_name, ...origin }) => ({
      doc_id: id, title, version, updated_at, last_by: LAST_BY[updated_by] ?? updated_by, by_name, ...originOf(origin),
      share: docShare ? currentShare(db, who.userId, id) : null,
    })),
    next_cursor: nextDocs(rows),
  } }
}

const VERSION_FIELDS = 'version,title,updated_at,updated_by'
const VERSION_SOURCE = `${VERSION_FIELDS},updated_device_id,updated_convo_id,updated_share_id,outside_text,markdown,bytes`

function versionsQuery(db, select, where = '') {
  return db.prepare(`WITH owned AS (SELECT * FROM docs WHERE id=@docId AND user_id=@owner),
    versions AS (
      SELECT ${VERSION_SOURCE} FROM owned
      UNION ALL SELECT ${VERSION_SOURCE} FROM doc_versions WHERE doc_id=(SELECT id FROM owned)
    )
    SELECT ${select} FROM versions v ${where}`)
}

const byName = (docId) => `CASE v.updated_by
  WHEN 'user' THEN 'You'
  WHEN 'agent' THEN COALESCE((SELECT CASE agent_kind WHEN 'codex' THEN 'Codex' ELSE 'Claude' END FROM conversations
    WHERE id=v.updated_convo_id AND owner_user_id=@owner AND people_chat_session IS NOT NULL), (SELECT NULLIF(name,'') FROM devices
    WHERE id=v.updated_device_id AND user_id=@owner AND kind='agent'), 'Agent')
  ELSE COALESCE((SELECT COALESCE(NULLIF(c.display_name,''), c.peer_user)
    FROM doc_shares s JOIN contacts c ON c.id=s.contact_id AND c.user_id=s.owner_id
    WHERE s.id=v.updated_share_id AND s.owner_id=@owner AND s.doc_id=${docId}), 'Recipient')
    || CASE WHEN v.updated_by='recipient_agent' THEN '''s agent' ELSE '' END
  END AS by_name`

export function docVersionHistory(db, owner, docId, names) {
  return versionsQuery(db, names ? `${VERSION_FIELDS},${byName('@docId')}` : VERSION_FIELDS, 'ORDER BY version DESC').all({ owner, docId })
}

function storedVersion(db, { userId: owner }, docId, version) {
  return versionsQuery(db, `v.*,${byName('@docId')}, @docId AS id,
    (SELECT origin_convo_id FROM owned) AS origin_convo_id,
    EXISTS (SELECT 1 FROM private_devices p WHERE p.id IN (
      v.updated_device_id,
      (SELECT agent_device_id FROM conversations WHERE id=v.updated_convo_id),
      (SELECT agent_device_id FROM conversations WHERE id=(SELECT origin_convo_id FROM owned))
    )) AS private`, 'WHERE version=COALESCE(@version,(SELECT version FROM owned))')
    .get({ owner, docId, version })
}

function ownerProvenance(who, source, convoId = source.origin_convo_id) {
  if (source.private) return { deviceId: source.updated_device_id, convoId: source.updated_convo_id }
  return { deviceId: who.deviceId, convoId }
}

export function readDocVersions(db, who, docId, version) {
  return db.transaction(() => {
    if (who.kind !== 'client' || !deviceExists(db, who)) return missing
    if (version == null) {
      const versions = docVersionHistory(db, who.userId, docId, true)
      return versions.length ? { status: 200, body: { versions } } : missing
    }
    const row = storedVersion(db, who, docId, version)
    if (!row) return missing
    const { title, markdown, updated_at, updated_by, by_name, outside_text } = row
    return { status: 200, body: { version, title, markdown, updated_at, updated_by, by_name,
      outside_text: !!outside_text, private: !!row.private } }
  })()
}

const FIELDS = {
  POST: ['mutation_key', 'title', 'markdown', 'scope'],
  CREATE: ['mutation_key', 'title', 'markdown'],
  PUT: ['mutation_key', 'title', 'markdown', 'base_version'],
  OWNER_EDIT: ['mutation_key', 'markdown', 'base_version', 'title'],
  DELETE: ['mutation_key', 'base_version'],
  RESTORE: ['mutation_key', 'base_version'],
  UNDELETE: ['mutation_key'],
}
export function validate(method, body) {
  const { mutation_key: key, base_version: base, scope } = body
  const starting = method === 'CREATE'
  const { title, markdown } = starting ? { title: 'Untitled', markdown: '', ...body } : body
  const fields = FIELDS[method]
  if (Object.keys(body).some((field) => !fields.includes(field) && !(field === 'sitting' && method === 'OWNER_EDIT'))) {
    return invalidDoc('Unexpected field')
  }
  if (!validSitting(body.sitting)) return invalidDoc('sitting must be 8 to 64 letters, digits, hyphens or underscores')
  if (typeof key !== 'string' || !key || key.length > IDEM_KEY_MAX || !key.isWellFormed() || /[\x00-\x1f\x7f]/.test(key)) {
    return invalidDoc(`mutation_key must be a string of 1 to ${IDEM_KEY_MAX} characters without control characters`)
  }
  if (fields.includes('base_version') && (!Number.isSafeInteger(base) || base < 1)) return invalidDoc('base_version must be a positive integer')
  if (scope !== undefined && scope !== 'chat' && scope !== 'mission') return invalidDoc('scope must be chat or mission')
  if (method === 'POST' || title !== undefined) {
    if (typeof title !== 'string' || !title.trim() || !title.isWellFormed() || /[\x00-\x1f\x7f]/.test(title)) {
      return invalidDoc('title must be nonempty text without control characters')
    }
    if ([...title].length > TITLE_MAX) return docLimit('title_too_long', TITLE_MAX)
  }
  if (!fields.includes('markdown')) return {}
  if ((method === 'PUT' || method === 'OWNER_EDIT') && markdown === undefined) {
    return title === undefined ? invalidDoc('Specify title or markdown') : { title: title.trim() }
  }
  if (typeof markdown !== 'string' || !markdown.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(markdown)) {
    return invalidDoc('markdown must be text without control characters other than tabs and line breaks')
  }
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const bytes = Buffer.byteLength(normalized)
  if (bytes > MARKDOWN_MAX) return docLimit('markdown_too_large', MARKDOWN_MAX)
  return { title: title?.trim(), markdown: normalized, bytes }
}

function trimHistory(db, docId, now) {
  // The head is already kept. While a recipient wrote it, the newest
  // owner-side revision is also kept independently of the history limits.
  const protectedVersion = db.prepare(`SELECT COALESCE(MAX(v.version),0) FROM doc_versions v JOIN docs d ON d.id=v.doc_id
    WHERE v.doc_id=? AND d.updated_by IN ('recipient','recipient_agent') AND v.updated_by IN ('user','agent')`).pluck().get(docId)
  // A version's age counts from when the next one took its place, however old
  // its text was by then. The newest one is what a slip of the hand goes back to.
  db.prepare(`DELETE FROM doc_versions WHERE doc_id=@docId AND version<>@protectedVersion AND version IN (
    SELECT version FROM (
      SELECT version, LEAD(updated_at) OVER (ORDER BY version) AS replaced_at FROM doc_versions WHERE doc_id=@docId
    ) WHERE replaced_at<=@before
  )`).run({ docId, protectedVersion, before: now - 90 * DAY_MS })
  db.prepare(`DELETE FROM doc_versions WHERE doc_id=? AND version IN (
    SELECT version FROM (
      SELECT version, SUM(bytes + length(CAST(title AS BLOB))) OVER history AS total_bytes,
        ROW_NUMBER() OVER history AS position
      FROM doc_versions WHERE doc_id=? AND version<>? WINDOW history AS (ORDER BY version DESC)
    ) WHERE position>? OR total_bytes>?
  )`).run(docId, docId, protectedVersion, HISTORY_COUNT, HISTORY_BYTES)
}

// What this device's key was used for, while that is retained.
export const findMutation = (db, who, key, now) => typeof key === 'string' && key.length <= IDEM_KEY_MAX ?
  db.prepare('SELECT * FROM doc_mutations WHERE user_id=? AND device_id=? AND mutation_key=? AND created_at>?')
    .get(who.userId, who.deviceId, key, now - 7 * DAY_MS) : undefined
export const requestHash = (intent) => createHash('sha256').update(JSON.stringify(intent)).digest('hex')

export function remember(db, who, key, hash, row, status, result, now) {
  db.prepare('DELETE FROM doc_mutations WHERE user_id=? AND created_at<=?').run(who.userId, now - 7 * DAY_MS)
  db.prepare(`INSERT INTO doc_mutations(user_id, device_id, mutation_key, request_hash, doc_id, home_kind, home_id, status, summary, created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(who.userId, who.deviceId, key, hash, row.id, row.home_kind, row.home_id,
    status, result == null ? null : JSON.stringify(result), now)
  db.prepare(`DELETE FROM doc_mutations WHERE rowid IN (
    SELECT rowid FROM doc_mutations WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(who.userId, MUTATION_COUNT)
}

export function docChanged(row, deleted = false) {
  return { kind: 'docs', op: 'changed', doc_id: row.id, version: row.version, home: homeOf(row), ...(deleted ? { deleted: true } : {}) }
}

// Why one more document doesn't fit there, or null.
export function docHomeRefusal(db, userId, home) {
  if (home.id !== NO_CHAT && db.prepare('SELECT count(*) FROM docs WHERE user_id=? AND home_kind=? AND home_id=?').pluck()
    .get(userId, home.kind, home.id) >= HOME_MAX) return docLimit('home_doc_limit', HOME_MAX)
  const total = db.prepare('SELECT count(*) FROM docs WHERE user_id=?').pluck().get(userId)
  return total >= OWNER_MAX ? docLimit('owner_doc_limit', OWNER_MAX) : null
}

// One person's stay in a document's editor, as their app names it.
export const validSitting = (value) => value === undefined || (typeof value === 'string' && /^[\w-]{8,64}$/.test(value))

// How much of a text is gone from the next one: all between what both begin and end with.
function removed(before, after) {
  const shorter = Math.min(before.length, after.length)
  let start = 0, end = 0
  while (start < shorter && before[start] === after[start]) start++
  while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end++
  return before.length - start - end
}

// Whether a save takes the head's place in the history: the same person wrote
// both in one sitting, without a long pause and not for too long. A time that
// is still to come tells nothing.
function joinsHead(db, head, { by, shareId, sitting, markdown, now }) {
  if (sitting == null || head.sitting !== sitting || head.updated_by !== by || head.updated_share_id !== shareId) return false
  const fresh = (time, limit) => time <= now && now - time < limit
  if (!fresh(head.updated_at, JOIN_PAUSE_MS) || !fresh(head.sitting_at, JOIN_MAX_MS)) return false
  if (head.markdown.length > JOIN_SHORT && removed(head.markdown, markdown) > head.markdown.length / 2) return false
  // Deleting little by little: the text is kept once, as it falls below nine tenths of the sitting's longest.
  const line = (head.sitting_peak ?? 0) * 0.9
  if (head.markdown.length > JOIN_SHORT && head.markdown.length >= line && markdown.length < line) return false
  // A version that was sent to Google, is on its way there or is under review there is read by its number.
  return !db.prepare(`SELECT 1 FROM google_publications WHERE owner_id=@user_id AND doc_id=@id AND version=@version
    UNION ALL SELECT 1 FROM google_ops WHERE owner_id=@user_id AND doc_id=@id AND doc_version=@version
      AND state IN ('queued','claimed')
    UNION ALL SELECT 1 FROM google_review_drafts WHERE owner_id=@user_id AND doc_id=@id AND base_version=@version
      AND state IN ('requested','ready')`).get({ user_id: head.user_id, id: head.id, version: head.version })
}

// Call inside the same write transaction as the caller's authority and version checks.
// `sitting`: only for what a person typed, one of many small saves.
export function saveDocVersion(db, { id }, {
  title, markdown, bytes, convoId, now, deviceId, by, shareId = null, outsideText, sitting = null,
}) {
  const row = db.prepare('SELECT * FROM docs WHERE id=?').get(id)
  outsideText ??= shareId == null ? row.outside_text : 1
  const joins = joinsHead(db, row, { by, shareId, sitting, markdown, now })
  if (!joins) db.prepare(`INSERT INTO doc_versions(doc_id,version,title,markdown,bytes,updated_at,updated_convo_id,updated_device_id,
    updated_by,updated_share_id,outside_text)
    SELECT id,version,title,markdown,bytes,updated_at,updated_convo_id,updated_device_id,
    updated_by,updated_share_id,outside_text FROM docs WHERE id=?`).run(row.id)
  const updated = db.prepare(`UPDATE docs SET title=?,markdown=?,bytes=?,version=version+1,updated_at=?,updated_convo_id=?,
    updated_device_id=?,updated_by=?,updated_share_id=?,outside_text=?,sitting=?,sitting_at=?,sitting_peak=? WHERE id=? RETURNING ${DOC_FIELDS},user_id`)
    .get(title, markdown, bytes, now, convoId, deviceId, by, shareId, outsideText, sitting, sitting && (joins ? row.sitting_at : now),
      sitting && Math.max(markdown.length, row.sitting === sitting ? row.sitting_peak ?? 0 : 0), row.id)
  if (shareId != null) {
    db.prepare(`UPDATE google_review_drafts SET state='stale' WHERE owner_id=? AND doc_id=? AND state IN ('requested','ready')`)
      .run(updated.user_id, row.id)
  }
  changeSharedDoc(db, row.id, updated.user_id)
  chatServices(db).docVersionSaved?.(updated, by, shareId)
  trimHistory(db, row.id, now)
  return updated
}

export function saveAppliedGoogleEdit(db, who, docId, version, markdown, now) {
  if (who.kind !== 'client' || !deviceExists(db, who)) return null
  const row = storedVersion(db, who, docId, null)
  if (!row || row.version !== version) return null
  const fields = validate('PUT', { mutation_key: 'google-edit', base_version: version, markdown })
  if (fields.status || fields.markdown === row.markdown) return null
  const updated = saveDocVersion(db, row, { ...fields, ...ownerProvenance(who, row), title: row.title, now, by: 'user' })
  return { doc: { ...summary(updated), markdown }, frame: docChanged(updated) }
}

export function googleAgentDoc(db, who, convoId, docId) {
  if (!eligibleChat(db, who, convoId) || !deviceExists(db, who) || db.prepare(
    'SELECT 1 FROM convo_archive WHERE user_id=? AND convo_id=? AND archived_at IS NOT NULL').get(who.userId, convoId)) return null
  if (!db.prepare('SELECT 1 FROM docs WHERE user_id=? AND id=? AND origin_convo_id=?').get(who.userId, docId, convoId)) return null
  const result = readDocs(db, who, { convoId, docId })
  return result.status === 200 ? result.body : null
}

export function mutateDoc(db, who, { method, convoId, docId, body, docShare, version }) {
  return db.transaction(() => {
    // The device or its authority can change while the body is arriving.
    if (!deviceExists(db, who) || (['RESTORE', 'OWNER_EDIT', 'CREATE'].includes(method) && who.kind !== 'client')) return missing
    const now = Date.now()
    const excludePrivate = filteredAgent(db, who)
    const excludeOutside = agentWithoutDocEdit(db, who)
    const homes = convoId == null ? null : chatHomes(db, who, convoId, excludePrivate)
    if (convoId != null && !homes) return missing
    const starting = method === 'POST' || method === 'CREATE'
    const home = method === 'CREATE' ? NO_HOME :
      method === 'POST' ? homes.find(({ kind }) => kind === (body.scope ?? 'chat')) : null
    if (method === 'POST' && body.scope === 'mission' && !home) return missing

    let row = docId == null ? null : docRow(db, who, docId, excludePrivate, excludeOutside)
    if (row && who.kind === 'agent' && (!homes || !(inHomes(row, homes) || inPeopleChat(db, who, convoId, docId)))) return missing

    const key = body.mutation_key
    const prior = findMutation(db, who, key, now)
    const deletedRetry = !row && who.kind === 'client' && method === 'DELETE' &&
      prior?.status === 204 && prior.doc_id === docId
    if (docId != null && !row && !deletedRetry) return missing

    const fields = validate(method, body)
    if (fields.status) return fields
    // Hash only the defined fields in protocol order. JSON key ordering
    // does not change the intent, but changing a supplied value does. A sitting
    // is no part of it: a page opened anew may send the last one's request again.
    const intent = [method, convoId, docId, ...FIELDS[method].map((field) => body[field])]
    // The same request from before an owner could send a title.
    if (method === 'OWNER_EDIT' && body.title === undefined) intent.pop()
    if (method === 'RESTORE') intent.push(version)
    const hash = requestHash(intent)
    if (prior) {
      if (prior.request_hash !== hash) return { status: 409, body: { error: 'mutation_key_reused' } }
      if (prior.status === 204) return { status: 204 }
      // From before the document was deleted and put back.
      if (prior.summary === null) return missing
      if (starting) {
        row = docRow(db, who, prior.doc_id, excludePrivate, excludeOutside)
        if (!row || row.home_kind !== home.kind || row.home_id !== home.id) return missing
      }
      const saved = JSON.parse(prior.summary)
      if (excludeOutside && saved.outside_text) return missing
      return { status: prior.status, body: { doc: { ...saved, ...sharedFlag(db, who, docShare, prior.doc_id) } } }
    }

    if (row && body.base_version !== row.version) {
      return { status: 409, body: { error: 'stale_version', current_version: row.version } }
    }
    let frame
    if (starting) {
      const full = docHomeRefusal(db, who.userId, home)
      if (full) return full
      row = db.prepare(`INSERT INTO docs(id, user_id, home_kind, home_id, origin_convo_id, title, markdown, bytes, version, updated_at, updated_convo_id, updated_device_id, updated_by)
        VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?) RETURNING ${DOC_FIELDS}`).get(newId('doc'), who.userId, home.kind, home.id, convoId ?? NO_CHAT,
        fields.title, fields.markdown, fields.bytes, now, convoId ?? NO_CHAT, who.deviceId, method === 'CREATE' ? 'user' : 'agent')
      frame = docChanged(row)
    } else if (method === 'PUT' || method === 'OWNER_EDIT') {
      const title = fields.title ?? row.title
      const markdown = fields.markdown ?? row.markdown
      if (title !== row.title || markdown !== row.markdown) {
        const ownerEdit = method === 'OWNER_EDIT'
        const provenance = ownerEdit ? ownerProvenance(who, storedVersion(db, who, docId, null)) :
          { deviceId: who.deviceId, convoId }
        row = saveDocVersion(db, row, { title, markdown, bytes: fields.bytes ?? row.bytes, ...provenance, now,
          by: ownerEdit ? 'user' : 'agent', sitting: ownerEdit ? body.sitting : null })
        frame = docChanged(row)
      } else trimHistory(db, row.id, now)
    } else if (method === 'RESTORE') {
      const source = storedVersion(db, who, docId, version)
      if (!source) return missing
      row = saveDocVersion(db, row, { ...source, ...ownerProvenance(who, source, source.updated_convo_id),
        now, by: 'user', outsideText: source.outside_text })
      frame = docChanged(row)
    } else {
      if (googleDeleteBlocked(db, who.userId, row.id, now)) return { status: 409, body: { error: 'stop_first' } }
      keepDeletedDoc(db, who.userId, row.id, now)
      deleteDocShareCards(db, row.id)
      db.prepare('DELETE FROM docs WHERE id=?').run(row.id)
      db.prepare('UPDATE doc_mutations SET summary=NULL WHERE user_id=? AND doc_id=?').run(who.userId, row.id)
      frame = docChanged(row, true)
    }

    const status = starting ? 201 : method === 'DELETE' ? 204 : 200
    const doc = status === 204 ? null : docSummary(db, who, docShare, row)
    remember(db, who, key, hash, row, status, doc && summary(row), now)
    return { status, body: doc && { doc }, frame, ...(method === 'DELETE' ? { deletedChanged: true } : {}) }
  }).immediate()
}
