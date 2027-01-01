import { deviceFeatures, devicePlatform } from './db.js'
import { docDeletion, listDeletedDocs, restoreDeletedDoc } from './docs-deleted.js'
import { googleShareCovers } from './docs-google-schema.js'
import { docLimit, invalidDoc, listOwnDocs, mutateDoc, readDocs, readDocVersions } from './docs.js'
import { json, readBody, recheckCaller } from './http-body.js'
import { notFound } from './http-who.js'

const REQUEST_MAX = 1e6

function matchDocsPath(path) {
  if (path === '/docs/deleted') return { special: 'deleted' }
  const undelete = path.match(/^\/docs\/deleted\/([^/]+)\/restore$/)
  if (undelete) return { special: 'undelete', doc: undelete[1] }
  const deletion = path.match(/^\/docs\/([^/]+)\/deletion$/)
  if (deletion) return { special: 'deletion', doc: deletion[1] }
  const versions = path.match(/^\/docs\/([^/]+)\/versions(?:\/([^/]+)(\/restore)?)?$/)
  if (versions) return { doc: versions[1], versions: true, versionParam: versions[2], restore: !!versions[3] }
  const ask = path.match(/^\/conversations\/([^/]+)\/docs\/([^/]+)\/share-ask$/)
  if (ask) return { agent: true, convo: ask[1], doc: ask[2], ask: true }
  const agent = path.match(/^\/conversations\/([^/]+)\/docs(?:\/([^/]+))?$/)
  if (agent) return { agent: true, convo: agent[1], doc: agent[2] }
  const owner = path.match(/^\/docs(?:\/([^/]+))?$/)
  return owner ? { agent: false, doc: owner[1] } : null
}

export const isDocsPath = (pathname) => matchDocsPath(pathname) != null

function matchesEtag(header, tag) {
  const tags = header?.trim()
  if (!tags) return false
  if (tags === '*') return true
  // GET uses weak comparison. Scan complete list members so quoted commas
  // stay inside their tag and malformed members invalidate the list.
  const member = /[ \t]*(?:(?:W\/)?"([\x21\x23-\x7e\x80-\xff]*)")?[ \t]*(?:,|$)/y
  let matches = false
  while (member.lastIndex < tags.length) {
    const part = member.exec(tags)
    if (!part) return false
    if (part[1] !== undefined && `"${part[1]}"` === tag) matches = true
  }
  return matches
}

function sendDocs(res, req, out, read) {
  if (out.status === 200 && read) {
    const { id, version, home, shared } = out.body
    // The home too: a restored document can have another one at the same version.
    const tag = `"${id}-${version}-${home.kind}-${encodeURIComponent(home.id)}${shared ? '-shared' : ''}"`
    res.setHeader('Cache-Control', 'private, no-cache')
    res.setHeader('ETag', tag)
    if (matchesEtag(req.headers['if-none-match'], tag)) {
      res.writeHead(304).end()
      return true
    }
  }
  if (out.status === 204) res.writeHead(204).end()
  else json(res, out.status, out.body)
  return true
}

export function publishDocChange(db, hub, userId, frame) {
  try {
    hub.sendToClients(userId, frame, (conn) => conn.docs && !conn.authDead?.() &&
      db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='client'").get(conn.deviceId, userId))
  } catch (err) {
    console.error('docs: live frame failed (saved)', err)
  }
}

// To the apps that show Recently deleted.
export function publishDeletedDocs(db, hub, userId) {
  try {
    hub.sendToClients(userId, { kind: 'docs_deleted', op: 'changed' }, (conn) => conn.docsDeleted && !conn.authDead?.() &&
      db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='client'").get(conn.deviceId, userId))
  } catch (err) {
    console.error('docs: live frame for the deleted list failed (saved)', err)
  }
}

// Browsers that signed in before clients named their platform have none.
const editsDocs = (platform) => platform === 'web' || platform === null

export async function handleDocsRoute({ db, hub, docShare, docEdit, docShareAsks, googleShare }, req, res, url, who, { rejectEarly }) {
  const match = matchDocsPath(url.pathname)
  if (!match) return false
  const { agent, convo, doc, ask, versions, versionParam, restore, special } = match
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('Vary', 'Authorization')
  const { method } = req
  const ownerEdit = !agent && !special && !versions && doc && method === 'PUT'
  const ownerStart = !agent && !special && !versions && !doc && method === 'POST'
  const ownerEditing = docShare && docEdit && who.kind === 'client'
  const allowed = special ? who.kind === 'client' && method === (special === 'undelete' ? 'POST' : 'GET') : versions ? ownerEditing && method === (restore ? 'POST' : 'GET') :
    ask ? who.kind === 'agent' && docShare && docShareAsks && method === 'POST' : agent ? who.kind === 'agent' && (method === 'GET' || method === (doc ? 'PUT' : 'POST')) :
    ownerEdit || ownerStart ? ownerEditing && editsDocs(devicePlatform(db, who.deviceId)) :
    who.kind === 'client' && (method === 'GET' || (doc && method === 'DELETE'))
  if (!allowed) {
    rejectEarly(req, res, 404, { error: 'not_found' })
    return true
  }

  let convoId, docId, version
  try {
    convoId = agent ? decodeURIComponent(convo) : null
    docId = doc ? decodeURIComponent(doc) : null
    if (versionParam !== undefined) {
      const value = decodeURIComponent(versionParam)
      version = Number(value)
      if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(version)) return notFound(res)
    }
  } catch (e) {
    if (e instanceof URIError) return notFound(res)
    throw e
  }
  if (special && special !== 'undelete') {
    recheckCaller(req)
    return sendDocs(res, req, special === 'deleted' ? listDeletedDocs(db, who) : docDeletion(db, who, docId, docShare), false)
  }
  let missionId = null
  if (!agent && !docId && !ownerStart) {
    const homes = [...url.searchParams].filter(([key]) => key === 'convo' || key === 'mission')
    if (!homes.length && url.searchParams.get('scope') === 'mine') {
      recheckCaller(req)
      return sendDocs(res, req, listOwnDocs(db, who, url.searchParams.get('cursor'), docShare), false)
    }
    if (homes.length !== 1 || !homes[0][1]) {
      return sendDocs(res, req, invalidDoc('Specify one convo or mission'), false)
    }
    const [kind, id] = homes[0]
    if (kind === 'convo') convoId = id
    else missionId = id
  }
  if (method === 'GET') {
    recheckCaller(req)
    if (versions) return sendDocs(res, req, readDocVersions(db, who, docId, version), false)
    const result = readDocs(db, who, { convoId, missionId, docId, docShare })
    if (result.status === 200 && googleShare && googleShareCovers(db, who.userId)) {
      if (!agent && docId) void googleShare.feedback.refresh(who.userId, docId)
      if (agent && !docId && deviceFeatures(db, who.deviceId)?.includes('google_docs_share_v1')) {
        result.body.can_ask_google_share = true
        result.body.can_read_google_feedback = true
      }
    }
    return sendDocs(res, req, result, docId != null)
  }

  const requestMax = ask ? 8192 : REQUEST_MAX
  let body
  try {
    body = await readBody(req, { maxBytes: requestMax })
  } catch (err) {
    if (err.statusCode === 413) {
      res.setHeader('Connection', 'close')
      return sendDocs(res, req, docLimit('request_too_large', requestMax), false)
    }
    if (err.statusCode === 400) return sendDocs(res, req, invalidDoc('Expected a JSON object'), false)
    throw err
  }
  recheckCaller(req)
  if (ask) return sendDocs(res, req, docShareAsks.create(who, convoId, docId, body), false)
  const operation = restore ? 'RESTORE' : ownerEdit ? 'OWNER_EDIT' : ownerStart ? 'CREATE' : method
  const out = special ? restoreDeletedDoc(db, who, docId, body) : mutateDoc(db, who, { method: operation, convoId, docId, body, docShare, version })
  if (out.frame) publishDocChange(db, hub, who.userId, out.frame)
  if (out.deletedChanged) publishDeletedDocs(db, hub, who.userId)
  return sendDocs(res, req, out, false)
}
