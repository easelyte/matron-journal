import { googleDeleteBlocked } from './docs-google-schema.js'
import { DOC_PRIVACY_SIEVE, changeSharedDoc, checkShare, deleteDocShareCards, liveForDoc } from './docs-share-state.js'
import { createHash } from 'node:crypto'
import { getCoordinatorConvoId } from './coordinator.js'
import { IDEM_KEY_MAX } from './http-who.js'
import { newId } from './items.js'
import { ORIGIN_SIEVE } from './missions.js'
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

const missing = { status: 404, body: { error: 'not_found' } }
export const invalidDoc = (reason) => ({ status: 400, body: { error: 'invalid_document', reason } })
export const docLimit = (error, limit) => ({ status: 413, body: { error, limit } })

function ownedChat(db, who, id) {
  return db.prepare(`SELECT agent_device_id, agent_kind, parent_convo_id, system, kind, mission_id
    FROM conversations WHERE id=? AND owner_user_id=?`).get(id, who.userId)
}

function eligibleChat(db, who, id) {
  const c = ownedChat(db, who, id)
  // Bridges mark session upserts with agent_kind. A fresh room can have a
  // UUID and a managing device before the first membership row exists.
  if (!c || c.agent_kind == null || c.system != null || c.kind === 'channel' || c.parent_convo_id != null ||
      /^(?:bridge-|room_|people_|inbound_)/.test(id) || /:(?:sub|codex):/.test(id) ||
      (who.kind === 'agent' && c.agent_device_id !== who.deviceId)) return null
  if (getCoordinatorConvoId(db, who.userId) === id || hasParticipants(db, id)) return null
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

const homeOf = (row) => ({ kind: row.home_kind, id: row.home_id })
const inHomes = (row, homes) => homes.some(({ kind, id }) => row.home_kind === kind && row.home_id === id)

function summary(row) {
  return {
    id: row.id, title: row.title, home: homeOf(row), version: row.version,
    updated_at: row.updated_at, updated_by: row.updated_by ?? 'agent', bytes: row.bytes,
  }
}

function docSummary(db, who, docShare, row) {
  return { ...summary(row), ...sharedFlag(db, who, docShare, row.id) }
}

function sharedFlag(db, who, enabled, docId) {
  return enabled && who.kind === 'agent' && checkShare(db, liveForDoc(db, docId)).doc ? { shared: true } : {}
}

const DOC_FIELDS = 'id, title, home_kind, home_id, version, updated_at, bytes, updated_by'
const docRow = (db, who, id, excludePrivate) => db.prepare(`SELECT ${DOC_FIELDS}, markdown FROM docs
  WHERE user_id=? AND id=? ${excludePrivate ? DOC_PRIVACY_SIEVE : ''}`).get(who.userId, id)
const deviceExists = (db, who) => db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind=?')
  .get(who.deviceId, who.userId, who.kind)

export function readDocs(db, who, { convoId, missionId, docId, docShare }) {
  return db.transaction(() => {
    if (!deviceExists(db, who)) return missing
    const excludePrivate = filteredAgent(db, who)
    const homes = convoId != null ? chatHomes(db, who, convoId, excludePrivate) :
      missionId != null && eligibleMission(db, who, missionId, false) ? [{ kind: 'mission', id: missionId }] : null
    if (docId != null) {
      const row = docRow(db, who, docId, excludePrivate)
      if (!row || (who.kind === 'agent' && (!homes || !inHomes(row, homes)))) return missing
      return { status: 200, body: { ...docSummary(db, who, docShare, row), markdown: row.markdown } }
    }
    // An owner's documents keep their home ID even if the home row is gone.
    const requestedHome = convoId != null ? { kind: 'chat', id: convoId } :
      missionId != null ? { kind: 'mission', id: missionId } : null
    if (!homes && (who.kind !== 'client' || !requestedHome)) return missing
    const list = db.prepare(`SELECT ${DOC_FIELDS} FROM docs WHERE user_id=? AND home_kind=? AND home_id=?
      ${excludePrivate ? DOC_PRIVACY_SIEVE : ''}`)
    const docs = (homes ?? [requestedHome]).flatMap(({ kind, id }) => list.all(who.userId, kind, id))
      .sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id))
      .map(row => docSummary(db, who, docShare, row))
    return homes || docs.length ? { status: 200, body: { docs, ...(docShare && who.kind === 'agent' ? { can_ask_share: true } : {}) } } : missing
  })()
}

const FIELDS = {
  POST: ['mutation_key', 'title', 'markdown', 'scope'],
  PUT: ['mutation_key', 'title', 'markdown', 'base_version'],
  DELETE: ['mutation_key', 'base_version'],
}
function validate(method, body) {
  const { mutation_key: key, base_version: base, title, markdown, scope } = body
  const fields = FIELDS[method]
  if (Object.keys(body).some((field) => !fields.includes(field))) return invalidDoc('Unexpected field')
  if (typeof key !== 'string' || !key || key.length > IDEM_KEY_MAX || !key.isWellFormed() || /[\x00-\x1f\x7f]/.test(key)) {
    return invalidDoc(`mutation_key must be a string of 1 to ${IDEM_KEY_MAX} characters without control characters`)
  }
  if (method !== 'POST' && (!Number.isSafeInteger(base) || base < 1)) return invalidDoc('base_version must be a positive integer')
  if (scope !== undefined && scope !== 'chat' && scope !== 'mission') return invalidDoc('scope must be chat or mission')
  if (method === 'POST' || title !== undefined) {
    if (typeof title !== 'string' || !title.trim() || !title.isWellFormed() || /[\x00-\x1f\x7f]/.test(title)) {
      return invalidDoc('title must be nonempty text without control characters')
    }
    if ([...title].length > TITLE_MAX) return docLimit('title_too_long', TITLE_MAX)
  }
  if (method === 'DELETE') return {}
  if (method === 'PUT' && markdown === undefined) {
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
  db.prepare('DELETE FROM doc_versions WHERE doc_id=? AND updated_at<=?').run(docId, now - 90 * DAY_MS)
  db.prepare(`DELETE FROM doc_versions WHERE doc_id=? AND version IN (
    SELECT version FROM (
      SELECT version, SUM(bytes + length(CAST(title AS BLOB))) OVER history AS total_bytes,
        ROW_NUMBER() OVER history AS position
      FROM doc_versions WHERE doc_id=? WINDOW history AS (ORDER BY version DESC)
    ) WHERE position>? OR total_bytes>?
  )`).run(docId, docId, HISTORY_COUNT, HISTORY_BYTES)
}

function remember(db, who, key, hash, row, status, result, now) {
  db.prepare('DELETE FROM doc_mutations WHERE user_id=? AND created_at<=?').run(who.userId, now - 7 * DAY_MS)
  db.prepare(`INSERT INTO doc_mutations(user_id, device_id, mutation_key, request_hash, doc_id, home_kind, home_id, status, summary, created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(who.userId, who.deviceId, key, hash, row.id, row.home_kind, row.home_id,
    status, result == null ? null : JSON.stringify(result), now)
  db.prepare(`DELETE FROM doc_mutations WHERE rowid IN (
    SELECT rowid FROM doc_mutations WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(who.userId, MUTATION_COUNT)
}

function changed(row, deleted = false) {
  return { kind: 'docs', op: 'changed', doc_id: row.id, version: row.version, home: homeOf(row), ...(deleted ? { deleted: true } : {}) }
}

function saveDocVersion(db, who, row, { title, markdown, bytes, convoId, now }) {
  db.prepare(`INSERT INTO doc_versions(doc_id,version,title,markdown,bytes,updated_at,updated_convo_id,updated_device_id,updated_by)
    SELECT id,version,title,markdown,bytes,updated_at,updated_convo_id,updated_device_id,updated_by FROM docs WHERE id=?`).run(row.id)
  const updated = db.prepare(`UPDATE docs SET title=?,markdown=?,bytes=?,version=version+1,updated_at=?,updated_convo_id=?,
    updated_device_id=?,updated_by=? WHERE id=? RETURNING ${DOC_FIELDS}`)
    .get(title, markdown, bytes, now, convoId, who.deviceId, who.kind === 'client' ? 'user' : 'agent', row.id)
  changeSharedDoc(db, row.id, who.userId)
  trimHistory(db, row.id, now)
  return updated
}

export function saveAppliedGoogleEdit(db, who, docId, version, markdown, now) {
  const row = docRow(db, who, docId, false)
  if (who.kind !== 'client' || !deviceExists(db, who) || !row || row.version !== version) return null
  const fields = validate('PUT', { mutation_key: 'google-edit', base_version: version, markdown })
  if (fields.status || fields.markdown === row.markdown) return null
  const updated = saveDocVersion(db, who, row, { ...fields, title: row.title, now,
    convoId: db.prepare('SELECT origin_convo_id FROM docs WHERE id=?').pluck().get(docId) })
  return { doc: { ...summary(updated), markdown }, frame: changed(updated) }
}

export function googleAgentDoc(db, who, convoId, docId) {
  if (!eligibleChat(db, who, convoId) || !deviceExists(db, who) || db.prepare(
    'SELECT 1 FROM convo_archive WHERE user_id=? AND convo_id=? AND archived_at IS NOT NULL').get(who.userId, convoId)) return null
  if (!db.prepare('SELECT 1 FROM docs WHERE user_id=? AND id=? AND origin_convo_id=?').get(who.userId, docId, convoId)) return null
  const result = readDocs(db, who, { convoId, docId })
  return result.status === 200 ? result.body : null
}

export function mutateDoc(db, who, { method, convoId, docId, body, docShare }) {
  return db.transaction(() => {
    // The device or its authority can change while the body is arriving.
    if (!deviceExists(db, who)) return missing
    const now = Date.now()
    const excludePrivate = filteredAgent(db, who)
    const homes = convoId == null ? null : chatHomes(db, who, convoId, excludePrivate)
    if (convoId != null && !homes) return missing
    const home = method === 'POST' ? homes.find(({ kind }) => kind === (body.scope ?? 'chat')) : null
    if (method === 'POST' && body.scope === 'mission' && !home) return missing

    let row = docId == null ? null : docRow(db, who, docId, excludePrivate)
    if (row && who.kind === 'agent' && (!homes || !inHomes(row, homes))) return missing

    const key = body.mutation_key
    const prior = typeof key === 'string' && key.length <= IDEM_KEY_MAX && db.prepare(`SELECT * FROM doc_mutations
      WHERE user_id=? AND device_id=? AND mutation_key=? AND created_at>?`)
      .get(who.userId, who.deviceId, key, now - 7 * DAY_MS)
    const deletedRetry = !row && who.kind === 'client' && method === 'DELETE' &&
      prior?.status === 204 && prior.doc_id === docId
    if (docId != null && !row && !deletedRetry) return missing

    const fields = validate(method, body)
    if (fields.status) return fields
    // Hash only the defined fields in protocol order. JSON key ordering
    // does not change the intent, but changing a supplied value does.
    const hash = createHash('sha256')
      .update(JSON.stringify([method, convoId, docId, ...FIELDS[method].map((field) => body[field])])).digest('hex')
    if (prior) {
      if (prior.request_hash !== hash) return { status: 409, body: { error: 'mutation_key_reused' } }
      if (deletedRetry) return { status: 204 }
      if (method === 'POST') {
        row = docRow(db, who, prior.doc_id, excludePrivate)
        if (!row || row.home_kind !== home.kind || row.home_id !== home.id) return missing
      }
      return { status: prior.status, body: { doc: {
        ...JSON.parse(prior.summary), ...sharedFlag(db, who, docShare, prior.doc_id),
      } } }
    }

    if (row && body.base_version !== row.version) {
      return { status: 409, body: { error: 'stale_version', current_version: row.version } }
    }
    let frame
    if (method === 'POST') {
      const count = db.prepare('SELECT count(*) FROM docs WHERE user_id=? AND home_kind=? AND home_id=?').pluck()
      if (count.get(who.userId, home.kind, home.id) >= HOME_MAX) return docLimit('home_doc_limit', HOME_MAX)
      const total = db.prepare('SELECT count(*) FROM docs WHERE user_id=?').pluck().get(who.userId)
      if (total >= OWNER_MAX) return docLimit('owner_doc_limit', OWNER_MAX)
      row = db.prepare(`INSERT INTO docs(id, user_id, home_kind, home_id, origin_convo_id, title, markdown, bytes, version, updated_at, updated_convo_id, updated_device_id)
        VALUES(?,?,?,?,?,?,?,?,1,?,?,?) RETURNING ${DOC_FIELDS}`).get(newId('doc'), who.userId, home.kind, home.id, convoId,
        fields.title, fields.markdown, fields.bytes, now, convoId, who.deviceId)
      frame = changed(row)
    } else if (method === 'PUT') {
      const title = fields.title ?? row.title
      const markdown = fields.markdown ?? row.markdown
      if (title !== row.title || markdown !== row.markdown) {
        row = saveDocVersion(db, who, row, { title, markdown, bytes: fields.bytes ?? row.bytes, convoId, now })
        frame = changed(row)
      }
      trimHistory(db, row.id, now)
    } else {
      if (googleDeleteBlocked(db, who.userId, row.id, now)) return { status: 409, body: { error: 'stop_first' } }
      deleteDocShareCards(db, row.id)
      db.prepare('DELETE FROM docs WHERE id=?').run(row.id)
      db.prepare('UPDATE doc_mutations SET summary=NULL WHERE user_id=? AND doc_id=?').run(who.userId, row.id)
      frame = changed(row, true)
    }

    const status = method === 'POST' ? 201 : method === 'PUT' ? 200 : 204
    const doc = status === 204 ? null : docSummary(db, who, docShare, row)
    remember(db, who, key, hash, row, status, doc && summary(row), now)
    return { status, body: doc && { doc }, frame }
  }).immediate()
}
