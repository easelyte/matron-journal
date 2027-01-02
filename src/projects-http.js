import { onGrantRevoked, snapshotMissionShares, publishMissionShareDiff } from './sharing-events.js'
// HTTP surface of projects (spec 2026-09-30 projects & mission links §4.2).
// Validation, auth, the Coordinator gate and the one side effect projects
// have: moving missions (merge) writes each mission's `updated` marker with
// project_changed. Project create/update/close write no marker — apps
// refresh GET /projects on mission markers and while the tab is open.
import { json, readBody } from './http-body.js'
import { idemKeyOf, badRequest, notFound, conflict } from './http-who.js'
import { validateMissionFields, getMission } from './missions.js'
import {
  writableConvo, statusConvoOf, emitMissionMarker, byOf, validCloseSummary, closingConvo, refusedCloser, coordinatorCaller,
  validSharedSeen, sharedProjectConflict,
} from './missions-http.js'
import { filteredAgent } from './privacy.js'
import {
  createProject, getProject, resolveProject, listProjects, projectDetail, projectWithRollup,
  updateProject, closeProject, mergeProject, listProjectSuggestions, withProjectSharePeople, lookFields,
} from './projects.js'
import { FEED_KINDS, parseFeedPage, projectFeed } from './projects-feed.js'
import { readerOf } from './integration-text.js'
import { inlineRefsToText, knowsInlineRefs } from './inline-refs.js'

const STATES = ['open', 'closed']

// Close and merge: the user, or the user's Coordinator — which
// proves it by naming its own conversation, the rule mission close uses.
// Nothing is "on" a project, so only the Coordinator passes, and naming no
// conversation at all is 403 not_coordinator (`required`).
const coordinatorGate = (db, who, convoId) => closingConvo(db, who, convoId, { required: true })

async function handleCreate(ctx, req, res, who) {
  const { db } = ctx
  const body = await readBody(req)
  const v = validateMissionFields(body, { withLane: true })
  const look = v.ok && lookFields(body)
  if (!look) return badRequest(res)
  const idemKey = idemKeyOf(req, who)
  if (idemKey === undefined) return badRequest(res)
  // convo_id is optional provenance (a client creates from the Projects
  // tab); when named it must be a conversation this caller may write to.
  // null is the same as absent.
  if (body.convo_id != null && !writableConvo(db, who, body.convo_id)) return notFound(res)
  const excludePrivateOwned = filteredAgent(db, who)
  const out = createProject(db, {
    userId: who.userId, deviceId: who.deviceId, createdBy: byOf(who), convoId: body.convo_id ?? null,
    title: v.value.title, body: v.value.body ?? '', ...look, lane: v.value.lane ?? false, idemKey, excludePrivateOwned,
  })
  // A replay of a key whose project this caller cannot see: same 404 as unknown.
  if (!out.project) return notFound(res)
  json(res, out.duplicate ? 200 : 201, { project: projectWithRollup(db, who.userId, out.project, { excludePrivateOwned, reader: readerOf(db, who) }) })
  return true
}

// The list rolls up every mission the user has, so it is built in the
// journal's list read process (ctx.readList, src/http.js) when there is one.
async function handleList(ctx, res, url, who) {
  const { db } = ctx
  const state = url.searchParams.get('state')
  if (state != null && !STATES.includes(state)) return badRequest(res)
  let since = null
  if (url.searchParams.has('since')) {
    since = Number(url.searchParams.get('since'))
    if (!Number.isFinite(since) || since < 0) return badRequest(res)
  }
  const excludePrivateOwned = filteredAgent(db, who)
  const projects = ctx.readList
    ? await ctx.readList('projects', { state, since, excludePrivateOwned })
    : listProjects(db, who.userId, { state, since, excludePrivateOwned, reader: readerOf(db, who) })
  // `partial` tells a client this is not the whole list: a journal without
  // `since` here ignores it and sends that.
  json(res, 200, since == null ? { projects } : { projects, partial: true })
  return true
}

async function handlePatch(ctx, req, res, who, project) {
  const { db } = ctx
  const body = await readBody(req)
  const v = validateMissionFields(body, { partial: true, withLane: true })
  const look = v.ok && lookFields(body)
  const fields = { ...v.value, ...look }
  if (!look || Object.keys(fields).length === 0) return badRequest(res)
  const statusWriter = typeof v.value.status === 'string'
    ? { by: byOf(who), convoId: statusConvoOf(db, who, body.convo_id), deviceId: who.deviceId }
    : null
  const healthDueWriter = { by: byOf(who), deviceId: who.deviceId }
  const excludePrivateOwned = filteredAgent(db, who)
  let keptByUser = []
  let updated
  try {
    updated = updateProject(db, {
      userId: who.userId, projectId: project.id, fields, statusWriter, healthDueWriter, excludePrivateOwned,
      onKeptByUser: (keys) => { keptByUser = keys },
    })
  } catch (err) { if (err.message === 'closed') return conflict(res, { blocked_by: 'closed' }); throw err }
  if (!updated) return notFound(res)
  json(res, 200, {
    project: projectWithRollup(db, who.userId, updated, { excludePrivateOwned, reader: readerOf(db, who) }),
    ...(keptByUser.length ? { kept_by_user: keptByUser } : {}),
  })
  return true
}

// `project` arrives already resolved through the caller's sieve (the route
// below), so closeProject's unsieved row read never reaches a hidden one.
async function handleClose(ctx, req, res, who, project) {
  const { db } = ctx
  const body = await readBody(req)
  if (!validCloseSummary(body.summary)) return badRequest(res)
  if (refusedCloser(res, coordinatorGate(db, who, body.convo_id))) return true
  const excludePrivateOwned = filteredAgent(db, who)
  let out
  try {
    out = closeProject(db, { userId: who.userId, projectId: project.id, by: byOf(who), summary: body.summary, excludePrivateOwned })
  } catch (err) {
    if (err.message === 'closed') return conflict(res, { blocked_by: 'closed' })
    // err.missions is already sieved: a hidden open mission blocks but is not named.
    if (err.message === 'open_missions') return conflict(res, { blocked_by: 'open_missions', missions: err.missions })
    if (err.message === 'no_project') return notFound(res)
    throw err
  }
  json(res, 200, { project: projectWithRollup(db, who.userId, out.project, { excludePrivateOwned, reader: readerOf(db, who) }) })
  return true
}

// Both ends go through the caller's sieve before mergeProject (which reads
// rows unsieved): a project the caller cannot see is 404 as :id (route) or
// as `into` (here). The Coordinator is sieved on any device, so on a private
// one the route's own lookup of :id is repeated under the sieve.
// A sieved merge moves no mission the caller cannot see: a source holding
// one is 409 private_missions. movedMissionIds never leaves this function —
// the user's own merge can move missions an agent may not see.
async function handleMerge(ctx, req, res, who, project) {
  const { db } = ctx
  const body = await readBody(req)
  if (typeof body.into !== 'string' && typeof body.into !== 'number') return badRequest(res)
  if (body.confirm_shared !== undefined && typeof body.confirm_shared !== 'boolean') return badRequest(res)
  const sharedSeen = who.kind === 'client' ? body.shared_seen : undefined
  if (!validSharedSeen(sharedSeen)) return badRequest(res)
  if (refusedCloser(res, coordinatorGate(db, who, body.convo_id))) return true
  const excludePrivateOwned = filteredAgent(db, who) || coordinatorCaller(db, who, body.convo_id)
  if (excludePrivateOwned && !getProject(db, who.userId, project.id, { excludePrivateOwned })) return notFound(res)
  const into = getProject(db, who.userId, body.into, { excludePrivateOwned })
  if (!into) return notFound(res)
  const ids = db.prepare('SELECT id FROM missions WHERE project_id=? AND user_id=?').all(project.id, who.userId).map(({ id }) => id)
  const shareBefore = snapshotMissionShares(db, ids)
  let out
  try {
    out = mergeProject(db, { userId: who.userId, projectId: project.id, intoId: into.id, by: byOf(who), confirmShared: body.confirm_shared === true, sharedSeen, excludePrivateOwned })
  } catch (err) {
    if (err.message === 'same_project') return badRequest(res)
    if (err.message === 'shared_project' && err.sharedWith) return sharedProjectConflict(res, err)
    if (err.message === 'closed' || err.message === 'into_closed' || err.message === 'shared_project') return conflict(res, { blocked_by: err.message })
    // A mission hidden from the caller blocks the merge but is not named.
    if (err.message === 'private_missions') return conflict(res, { blocked_by: 'private_missions' })
    if (err.message === 'no_project') return notFound(res)
    throw err
  }
  // One `updated` marker per moved mission, on its origin conversation,
  // built from the unsieved row (emitMissionMarker's withTitle rule is the
  // privacy boundary for markers).
  publishMissionShareDiff(ctx, shareBefore, { projectChanged: true })
  for (const g of out.endedShares) onGrantRevoked(ctx, g, 'owner', who)
  for (const id of out.movedMissionIds) {
    const m = getMission(db, who.userId, id)
    if (m) emitMissionMarker(ctx, who, { mission: m, action: 'updated', convoId: m.origin_convo_id, projectChanged: true, notifyShared: false })
  }
  json(res, 200, {
    project: projectWithRollup(db, who.userId, out.project, { excludePrivateOwned, reader: readerOf(db, who) }),
    merged: projectWithRollup(db, who.userId, out.merged, { excludePrivateOwned, reader: readerOf(db, who) }),
  })
  return true
}

// GET /projects/:id/feed?kind=decisions|files|milestones&before=<cursor>&limit=<n>
// — one page of the roll-up. A read, so it follows a merge like GET
// /projects/:id (the route resolves before calling this).
function handleFeed(ctx, res, url, who, project, excludePrivateOwned) {
  const kind = url.searchParams.get('kind')
  if (!FEED_KINDS.includes(kind)) return badRequest(res)
  const paging = parseFeedPage(url.searchParams)
  if (!paging) return badRequest(res)
  json(res, 200, projectFeed(ctx.db, who.userId, project, kind, { ...paging, excludePrivateOwned, reader: readerOf(ctx.db, who) }))
  return true
}

export async function handleProjectsRoute(ctx, req, res, url, who) {
  const { db } = ctx
  const path = url.pathname
  if (path === '/projects') {
    if (req.method === 'POST') return handleCreate(ctx, req, res, who)
    if (req.method === 'GET') return handleList(ctx, res, url, who)
    return false
  }
  const m = path.match(/^\/projects\/([^/]+)(?:\/(close|merge|feed|suggestions))?$/)
  if (!m) return false
  let idOrNum
  try { idOrNum = decodeURIComponent(m[1]) } catch { return badRequest(res) }
  const sub = m[2] || null
  if (sub === 'suggestions') {
    if (req.method !== 'GET') return false
    if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }
    const limit = Number(url.searchParams.get('limit') ?? 3)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return badRequest(res)
    const items = listProjectSuggestions(db, who.userId, idOrNum, limit)
    if (!items) return notFound(res)
    const knowsInline = knowsInlineRefs(req, who)
    for (const item of items) {
      const line = item.body.trimStart().split(/\r?\n/, 1)[0]
      item.body = !knowsInline && line.includes('attachment:') ? inlineRefsToText(line) : line
    }
    json(res, 200, { items })
    return true
  }
  const excludePrivateOwned = filteredAgent(db, who)
  if (!sub && req.method === 'GET') {
    // Reads follow a merge to the project that survived it (§4.2).
    const r = resolveProject(db, who.userId, idOrNum, { excludePrivateOwned })
    if (!r) return notFound(res)
    json(res, 200, { ...projectDetail(db, who.userId, withProjectSharePeople(db, who.userId, r.project), { excludePrivateOwned, reader: readerOf(db, who) }), ...(r.mergedFrom ? { merged_from: r.mergedFrom } : {}) })
    return true
  }
  if (sub === 'feed') {
    if (req.method !== 'GET') return false
    const r = resolveProject(db, who.userId, idOrNum, { excludePrivateOwned })
    if (!r) return notFound(res)
    return handleFeed(ctx, res, url, who, r.project, excludePrivateOwned)
  }
  // Writes address the row itself, never the merge target.
  const project = getProject(db, who.userId, idOrNum, { excludePrivateOwned })
  if (!project) return notFound(res)
  if (!sub) return req.method === 'PATCH' ? handlePatch(ctx, req, res, who, project) : false
  if (req.method !== 'POST') return false
  return sub === 'close' ? handleClose(ctx, req, res, who, project) : handleMerge(ctx, req, res, who, project)
}
