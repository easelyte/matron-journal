import { hasLiveProjectShareSql, projectSharingEnabled } from './project-shares.js'
// HTTP surface of missions & milestones (spec 2026-09-10, "HTTP API").
// Validation, auth, the privacy sieve, and the side effects the pure
// module must not know about: the 'mission' and 'milestone' marker events.
// No wake, no push: both markers are navigation, not attention.
import { append, appendAndBroadcast, broadcastAppended, fanRetitled } from './journal.js'
import { isPrivateDevice } from './db.js'
import { authorizeAgentWrite } from './auth.js'
import { json, readBody } from './http-body.js'
import { idemKeyOf, senderOf, badRequest, notFound, conflict } from './http-who.js'
import { BODY_MAX } from './items.js'
import {
  MILESTONE_KINDS, TITLE_MAX, validateMissionFields, createMission, getMission, listMissions, missionDetail,
  updateMission, joinMission, leaveMission, closeMission, createMilestone, listMilestones, milestoneRow,
  listSharedMissions, getSharedMission, sharedMissionDetail, listSharedMilestones, conversationMissions,
  listGrantedMissions, getGrantedMission, grantedMissionDetail,
} from './missions.js'
import { notifyGrantees, snapshotMissionShares, publishMissionShareDiff } from './sharing-events.js'
import { listReplicaMissions, getReplicaMission, replicaMissionDetail } from './federation-replica.js'
import { getProject } from './projects.js'
import { withSharedFields, withSharedFieldsAll } from './shared-projects.js'
import { handoverInFlight } from './handover.js'
import { hasActiveLink } from './mission-links.js'
import { checkRole } from './convo-title.js'
import { MISSION_EVENT_TYPE, MILESTONE_EVENT_TYPE, missionMarkerPayload, milestoneMarkerPayload } from './missions-marker.js'
import { filteredAgent, privateOwnedConvo, markerTitleAllowed } from './privacy.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { canReadConvo } from './visibility.js'
import { handleContributedMilestone, handleContributorMissionPatch } from './contribute-http.js'
import { readerOf, shapeItems } from './integration-text.js'
import { isPeopleChatAnySystem } from './people-chats.js'
import { validatePlan } from './mission-plan.js'
import { missionFiles, parseFeedPage } from './projects-feed.js'

const STATES = ['open', 'closed']

// A refused mission field: the bare 400, plus `detail` when the validator
// named the rule (`name_too_long`, `bad_name`).
const badFields = (res, v) => {
  if (!v.detail) return badRequest(res)
  json(res, 400, { error: 'bad_request', detail: v.detail })
  return true
}

// A mission read's open items through the integration text choke point.
// `itemUserId`: the mission's owner when it is not the caller (a shared,
// granted or federated mission).
const shapeDetail = (db, who, detail, itemUserId = null) => ({ ...detail, items: shapeItems(readerOf(db, who, { itemUserId }), detail.items) })

export const byOf = (who) => (who.kind === 'agent' ? 'agent' : 'user')

// Visible = owned by the caller's user and, for an ordinary agent, not born
// in a private device's conversation. Same 404 for every failure. Exported
// (Task 7 review, Critical 3) so items-http.js's PATCH /items/:id {mission}
// gates a move target through the exact same rule GET /missions/:id uses —
// a mission invisible to a GET must not become reachable as a move target,
// or as an existence oracle, through a different route.
//
// A thin wrapper now (final review, C1): the origin sieve itself moved into
// getMission, so the routes that resolve a mission from a CONVERSATION
// instead of from an :id — POST /missions, POST /milestones — are gated by
// the same rule without having to remember to call this.
export const visibleMission = (db, who, idOrNum) =>
  getMission(db, who.userId, idOrNum, { excludePrivateOwned: filteredAgent(db, who) })

// The conversation gate for the two routes that target a conversation
// rather than an already-visible mission (create, milestone, join).
export function writableConvo(db, who, convoId) {
  if (typeof convoId !== 'string' || !convoId) return false
  const convo = db.prepare('SELECT owner_user_id, agent_device_id, system FROM conversations WHERE id=?').get(convoId)
  if (!convo || convo.owner_user_id !== who.userId) return false
  // A people chat (or its agent's workspace) hosts no item, mission or
  // milestone of anyone's: unknown, for every caller.
  if (isPeopleChatAnySystem(convo.system)) return false
  if (who.kind === 'agent' && !authorizeAgentWrite(db, who.userId, who.deviceId, convoId)) return false
  if (filteredAgent(db, who) && convo.agent_device_id != null && isPrivateDevice(db, convo.agent_device_id)) return false
  return true
}

// Mission markers are written AFTER the mission's transaction committed —
// never inside it (same stance as items' emitMarker).
//
// `withTitle` (fix round 2, Critical): `joined` is appended into whatever
// conversation the user joined, which may be PUBLIC while the mission was
// born private — the title is dropped there. `created`/`updated`/`closed`
// always target the origin conversation, so the predicate is a no-op for
// them; it is applied uniformly anyway rather than per-action, so a future
// action written elsewhere is covered by construction.
export function emitMissionMarker({ db, hub }, who, { mission, action, convoId, openItemNums = null, statusChanged = false, byConvoId = null, projectChanged = false, notifyShared = true, notifyRemote = true }) {
  const payload = missionMarkerPayload({
    mission, action, by: byOf(who), openItemNums, statusChanged, byConvoId, projectChanged,
    withTitle: markerTitleAllowed(db, mission.origin_convo_id, convoId),
  })
  try {
    appendAndBroadcast(db, hub, { userId: who.userId, convoId, sender: senderOf(db, who), type: MISSION_EVENT_TYPE, payload, sentTz: who.kind === 'client' ? who.tz : null })
  } catch (err) {
    console.error('missions: marker append failed (mission write already committed)', err)
  }
  // The mission's own content changed (title, body, status, closed): a
  // grantee's shared view follows it live. Conversation links are not
  // something a grantee sees, so they tell nobody.
  if (action === 'updated' || action === 'closed') {
    notifyGrantees({ db, hub }, mission.id, 'mission', null, { local: notifyShared, remote: notifyRemote })
  }
}

// `project` on POST /missions and PATCH /missions/:id (spec 2026-09-30
// §4.2): id, "#n" or n. null is refused (409 project_required): every
// mission has a project, so it can move but never be unfiled. On create, leaving it out gives the mission a project of its
// own (createMission). Resolved through the
// caller's own sieve, so a project it cannot read is the same 404 as one
// that does not exist. Filing INTO a closed project is refused.
// `excludePrivateOwned` overrides the caller's own sieve (a mission move by
// the Coordinator is always sieved).
export function projectRefOf(db, who, ref, { excludePrivateOwned = filteredAgent(db, who) } = {}) {
  if (ref === null) return { status: 409, blockedBy: 'project_required' }
  if (typeof ref !== 'string' && typeof ref !== 'number') return { status: 400 }
  const p = getProject(db, who.userId, ref, { excludePrivateOwned })
  if (!p) return { status: 404 }
  if (p.state === 'closed') return { status: 409 }
  return { projectId: p.id }
}

// The one mapping every caller of projectRefOf uses. Returns true when it
// answered (the caller returns), false when the reference resolved.
function refusedProjectRef(res, ref) {
  if (ref.status === 400) return badRequest(res)
  if (ref.status === 404) return notFound(res)
  if (ref.status === 409) return conflict(res, { blocked_by: ref.blockedBy ?? 'project_closed' })
  return false
}

// Controller ruling D5: `project` is validated only on the path that
// actually INSERTs a new mission. Mirrors createMission's own two
// short-circuits (an idem_key replay, or — under attach — a conversation
// that already has a current mission) so `POST /missions {project}` on an
// `existing: true` reply ignores `project` outright: no 404, no 409, even
// for a bogus or closed one. Tolerates the same TOCTOU as writableConvo
// above — createMission re-reads both under its own transaction.
function createsNewMission(db, userId, { convoId, idemKey, attach }) {
  if (idemKey && db.prepare('SELECT 1 FROM missions WHERE user_id=? AND idem_key=?').get(userId, idemKey)) return false
  if (attach) {
    const convo = db.prepare('SELECT mission_id FROM conversations WHERE id=? AND owner_user_id=?').get(convoId, userId)
    if (convo && convo.mission_id) return false
  }
  return true
}

export const validSharedSeen = (value) => value === undefined || (Array.isArray(value) && value.every((id) =>
  (Number.isSafeInteger(id) && id > 0) || (typeof id === 'string' && id.startsWith('ct_'))))

export function sharedProjectConflict(res, err) {
  json(res, 409, { error: 'shared_project', shared_with: err.sharedWith })
  return true
}

async function handleCreate(ctx, req, res, who, project = undefined) {
  const { db } = ctx
  const body = await readBody(req)
  const sharedSeen = who.kind === 'client' ? body.shared_seen : undefined
  if (!validSharedSeen(sharedSeen)) return badRequest(res)
  const v = validateMissionFields(body, { withName: true })
  if (!v.ok) return badFields(res, v)
  // Optional, default true (today's behaviour). Anything but a boolean is a
  // bad ask, never coerced — `"false"` must not quietly attach.
  if (body.attach !== undefined && typeof body.attach !== 'boolean') return badRequest(res)
  const idemKey = idemKeyOf(req, who)
  if (idemKey === undefined) return badRequest(res)
  if (!writableConvo(db, who, body.convo_id)) return notFound(res)
  const attach = body.attach !== false
  let projectId = null
  const target = project ?? body.project
  if (target != null && createsNewMission(db, who.userId, { convoId: body.convo_id, idemKey, attach })) {
    const ref = projectRefOf(db, who, target)
    if (refusedProjectRef(res, ref)) return true
    projectId = ref.projectId
  }
  let out
  try {
    out = createMission(db, {
      userId: who.userId, deviceId: who.deviceId, createdBy: byOf(who), convoId: body.convo_id,
      title: v.value.title, name: v.value.name ?? null, body: v.value.body ?? '', idemKey, attach,
      excludePrivateOwned: filteredAgent(db, who), projectId, sharedSeen: projectId ? sharedSeen : undefined,
    })
  } catch (err) {
    // TOCTOU: writableConvo just confirmed the convo, but it can vanish
    // between that check and this write (never a real 500).
    if (err.message === 'no_convo') return notFound(res)
    if (err.message === 'shared_project') return sharedProjectConflict(res, err)
    throw err
  }
  // getMission sieved the row away: the conversation belongs to a mission
  // this caller may not see (final review, C1). Same 404 as an unknown
  // mission — answering "existing, but here is nothing" would still confirm
  // that a hidden mission owns this conversation. Nothing was written on
  // either of those two branches, so there is nothing to undo. (The freshly
  // created branch cannot be null: writableConvo already refused a
  // private-owned conversation for a filtered caller.)
  if (!out.mission) return notFound(res)
  if (out.existing) { json(res, 200, { mission: out.mission, existing: true }); return true }
  if (out.duplicate) { json(res, 200, { mission: out.mission }); return true }
  emitMissionMarker(ctx, who, { mission: out.mission, action: 'created', convoId: body.convo_id })
  fanRetitled(db, ctx.hub, out.retitled)
  publishMissionShareDiff(ctx, new Map([[out.mission.id, new Map()]]))
  json(res, 201, { mission: out.mission })
  return true
}

// A shared mission's detail: its mission row as the shared list has it.
function sharedDetail(db, who, detail) {
  return detail?.mission ? { ...detail, mission: withSharedFields(db, who.userId, detail.mission) } : detail
}

// The caller's own list counts items, links, activity and milestones for
// every mission, so it is built in the journal's list read process
// (ctx.readList, src/http.js) when there is one.
async function handleList(ctx, res, url, who) {
  const { db } = ctx
  const state = url.searchParams.get('state')
  if (state != null && !STATES.includes(state)) return badRequest(res)
  let since = null
  if (url.searchParams.has('since')) {
    since = Number(url.searchParams.get('since'))
    if (!Number.isFinite(since) || since < 0) return badRequest(res)
  }
  const scope = url.searchParams.get('scope') ?? 'mine'
  if (scope !== 'mine' && scope !== 'shared') return badRequest(res)
  if (scope === 'shared') {
    if (state != null || since != null) return badRequest(res)
    // Two ways a mission is shared with the caller: the org rule and a
    // grant (visibility.js). A mission readable both ways is listed once,
    // through the org rule, whose view is the wider one.
    const org = listSharedMissions(db, who.userId, { reader: readerOf(db, who) })
    const seen = new Set(org.map((m) => m.id))
    // Then the copies of missions shared from other journals
    // (src/federation-replica.js).
    // Each row then carries access, for_you and owner_project (shared-projects.js).
    const rows = [...org, ...listGrantedMissions(db, who.userId, { reader: readerOf(db, who) }).filter((m) => !seen.has(m.id)), ...listReplicaMissions(db, who.userId)]
    json(res, 200, { missions: withSharedFieldsAll(db, who.userId, rows) })
    return true
  }
  const excludePrivateOwned = filteredAgent(db, who)
  const missions = ctx.readList
    ? await ctx.readList('missions', { state, since, excludePrivateOwned })
    : listMissions(db, who.userId, { state, since, excludePrivateOwned, reader: readerOf(db, who) })
  json(res, 200, { missions })
  return true
}

// Spec 2026-09-28 missions dashboard §1: `convo_id` on a status PATCH is
// attribution — the writing agent's conversation — never a gate. Honoured
// only for an agent, only for a conversation of the caller's own user, and
// for an ordinary agent never a private-owned one (that would file its own
// status behind the sieve, and confirm the id exists). Anything else —
// a client, a foreign or unknown id, a non-string — records null; never a 400.
export function statusConvoOf(db, who, convoId) {
  if (who.kind !== 'agent' || typeof convoId !== 'string' || !convoId) return null
  const convo = db.prepare('SELECT owner_user_id FROM conversations WHERE id=?').get(convoId)
  if (!convo || convo.owner_user_id !== who.userId) return null
  if (filteredAgent(db, who) && privateOwnedConvo(db, convoId)) return null
  return convoId
}

async function handlePatch(ctx, req, res, who, mission, project = undefined) {
  const { db } = ctx
  const body = await readBody(req)
  const target = project ?? body.project
  const sharedSeen = who.kind === 'client' ? body.shared_seen : undefined
  if (!validSharedSeen(sharedSeen)) return badRequest(res)
  const v = validateMissionFields(body, { partial: true, withName: true })
  if (!v.ok) return badFields(res, v)
  const fields = { ...v.value }
  if (body.kept_out !== undefined) {
    if (typeof body.kept_out !== 'boolean') return badRequest(res)
    if (body.kept_out === false && who.kind !== 'client') {
      json(res, 403, { error: 'forbidden' })
      return true
    }
    fields.keptOut = body.kept_out
  }
  if (body.plan !== undefined) {
    const plan = validatePlan(body.plan)
    if (plan === undefined) return badRequest(res)
    fields.plan = plan
  }
  // A move by the Coordinator is sieved whatever device it runs on: the
  // route resolved the mission through the device's own sieve, so on a
  // private device it is read again here, and a private-origin mission or
  // target project is the same 404 an ordinary agent gets.
  const excludePrivateOwned = filteredAgent(db, who) || (target !== undefined && coordinatorCaller(db, who, body.convo_id))
  if (target !== undefined) {
    if (excludePrivateOwned && !getMission(db, who.userId, mission.id, { excludePrivateOwned })) return notFound(res)
    const ref = projectRefOf(db, who, target, { excludePrivateOwned })
    if (refusedProjectRef(res, ref)) return true
    fields.projectId = ref.projectId
    // A hand-over in flight was approved for a set of missions: the mission,
    // the project it leaves and the project it joins all stay as they are
    // until it ends (src/handover.js).
    if (ref.projectId !== mission.project_id && [['mission', mission.id], ['project', mission.project_id], ['project', ref.projectId]]
      .some(([kind, id]) => id && handoverInFlight(db, kind, id))) return conflict(res, { blocked_by: 'handover_pending' })
  }
  if (Object.keys(fields).length === 0) return badRequest(res)
  if (fields.keptOut === false && !projectSharingEnabled() &&
    !db.prepare(`SELECT ${hasLiveProjectShareSql('@project', '@owner')} AS live`)
      .get({ project: fields.projectId ?? mission.project_id, owner: who.userId }).live) {
    return conflict(res, { blocked_by: 'level_unavailable' })
  }
  const statusWriter = typeof fields.status === 'string'
    ? { by: byOf(who), convoId: statusConvoOf(db, who, body.convo_id), deviceId: who.deviceId }
    : null
  const healthDueWriter = { by: byOf(who), deviceId: who.deviceId }
  const shareBefore = fields.projectId !== undefined || fields.keptOut !== undefined
    ? snapshotMissionShares(db, [mission.id]) : null
  let keptByUser = []
  let updated
  let retitled = []
  try {
    updated = updateMission(db, {
      userId: who.userId, missionId: mission.id, fields, statusWriter, healthDueWriter, excludePrivateOwned,
      planDeviceId: who.deviceId, includePlan: true, sharedSeen,
      onRetitled: (rows) => { retitled = rows },
      onKeptByUser: (keys) => { keptByUser = keys },
    })
  } catch (err) {
    if (err.message === 'shared_project') return sharedProjectConflict(res, err)
    if (['closed', 'private_mission'].includes(err.message)) return conflict(res, { blocked_by: err.message })
    throw err
  }
  if (!updated) return notFound(res)
  if (shareBefore) publishMissionShareDiff(ctx, shareBefore, { projectChanged: fields.projectId !== undefined && fields.projectId !== mission.project_id })
  if (Object.keys(fields).length > keptByUser.length) {
    emitMissionMarker(ctx, who, {
      mission: updated, action: 'updated', convoId: updated.origin_convo_id,
      statusChanged: fields.status !== undefined,
      notifyShared: ['title', 'name', 'body', 'status'].some((key) => fields[key] !== undefined),
      notifyRemote: Object.keys(fields).some((key) => key !== 'keptOut' && !keptByUser.includes(key)),
      projectChanged: fields.projectId !== undefined && fields.projectId !== mission.project_id,
    })
  }
  fanRetitled(db, ctx.hub, retitled)
  json(res, 200, { mission: updated, ...(keptByUser.length ? { kept_by_user: keptByUser } : {}) })
  return true
}

async function handleJoin(ctx, req, res, who, mission) {
  const { db } = ctx
  const body = await readBody(req)
  if (!writableConvo(db, who, body.convo_id)) return notFound(res)
  // Optional: the conversation's role on this mission (convo-title.js).
  // Absent leaves it alone; '' or null clears it.
  let role
  if ('role' in body) {
    const checked = checkRole(body.role)
    if (checked.detail) { json(res, 400, { error: 'bad_request', detail: checked.detail }); return true }
    role = checked.role
  }
  let out
  try {
    out = joinMission(db, { userId: who.userId, missionId: mission.id, convoId: body.convo_id, excludePrivateOwned: filteredAgent(db, who), role })
  } catch (err) {
    if (err.message === 'closed') return conflict(res, { blocked_by: 'closed' })
    if (err.message === 'too_many_convos') return badRequest(res)
    // TOCTOU: the mission/convo were confirmed a moment ago (visibleMission,
    // writableConvo) but either can vanish before this write.
    if (err.message === 'no_mission' || err.message === 'no_convo') return notFound(res)
    throw err
  }
  // Only reachable if the mission vanished inside its own transaction.
  if (!out.mission) return notFound(res)
  // Spec 2026-09-30 §3: no more 409 other_mission — an old bridge simply sees
  // its join succeed. The marker says what happened to this conversation.
  if (out.action) emitMissionMarker(ctx, who, { mission: out.mission, action: out.action, convoId: body.convo_id })
  fanRetitled(db, ctx.hub, out.retitled)
  // The conversation's unfiled items came with it.
  for (const id of out.repointed ?? []) notifyGrantees(ctx, out.mission.id, 'item', id)
  // `role` is echoed only when the request carried one, so a join without
  // it keeps the response it always had.
  json(res, 200, role === undefined ? { mission: out.mission } : { mission: out.mission, role: out.role ?? null })
  return true
}

// Spec 2026-09-30 §3: ends this conversation's link to the mission. Same
// conversation gate as join. Markers go to the conversation concerned:
// `left` for this mission and, when current moved to another mission,
// `current_changed` for that one. Both are built from the unsieved row —
// markerTitleAllowed (inside emitMissionMarker) is what drops a private
// title — while the response is sieved like every other mission read.
async function handleLeave(ctx, req, res, who, mission) {
  const { db } = ctx
  const body = await readBody(req)
  if (!writableConvo(db, who, body.convo_id)) return notFound(res)
  const excludePrivateOwned = filteredAgent(db, who)
  let out
  try {
    out = leaveMission(db, { userId: who.userId, missionId: mission.id, convoId: body.convo_id, excludePrivateOwned })
  } catch (err) {
    if (['no_link', 'no_mission', 'no_convo'].includes(err.message)) return notFound(res)
    throw err
  }
  if (out.left) {
    emitMissionMarker(ctx, who, { mission: getMission(db, who.userId, mission.id), action: 'left', convoId: body.convo_id })
    if (out.currentChanged) {
      emitMissionMarker(ctx, who, { mission: getMission(db, who.userId, out.currentMissionId), action: 'current_changed', convoId: body.convo_id })
    }
  }
  fanRetitled(db, ctx.hub, out.retitled)
  const current = out.currentMissionId ? getMission(db, who.userId, out.currentMissionId, { excludePrivateOwned }) : null
  json(res, 200, { mission: out.mission, current_mission: current })
  return true
}

// A close summary: a non-blank string of at most BODY_MAX UTF-8 bytes.
// Shared with the project close route.
export const validCloseSummary = (summary) =>
  typeof summary === 'string' && !!summary.trim() && Buffer.byteLength(summary, 'utf8') <= BODY_MAX

// The conversation an agent close names (spec 2026-09-29 coordinator session
// control, "Coordinator mission close"). Absent → the pre-field contract (any
// agent of the user closes by id) — unless `required`, as for project close
// and merge (spec 2026-09-30 §4.2), where an agent naming none is 403.
// Present → it must be a conversation this device owns (404 otherwise, same
// stance as writableConvo), and either ON the target (`isOn(convoId)`: a
// mission's own close, a child of the origin included) or the user's
// Coordinator, which may close anything the user owns. Anyone else: 403
// not_coordinator, and nothing about the target is learned beyond what the
// caller's sieved lookup already answered. A client never names one; the
// apps' close is the user's own override.
export function closingConvo(db, who, convoId, { isOn = () => false, required = false } = {}) {
  if (who.kind !== 'agent') return { convoId: null }
  if (convoId === undefined) return required ? { status: 403 } : { convoId: null }
  if (typeof convoId !== 'string' || !convoId) return { status: 400 }
  const convo = db.prepare('SELECT owner_user_id, agent_device_id FROM conversations WHERE id=?').get(convoId)
  if (!convo || convo.owner_user_id !== who.userId || convo.agent_device_id !== who.deviceId) return { status: 404 }
  if (isOn(convoId)) return { convoId }
  if (getCoordinatorConvoId(db, who.userId) !== convoId) return { status: 403 }
  return { convoId }
}

// True when an agent names the user's Coordinator conversation as the one it
// acts for. The Coordinator works for the whole account from one device, so
// what it MOVES (a mission to another project, a project merged into
// another) is sieved as an ordinary agent's would be even when that device
// is private: private work stays where its own device filed it. OR this into
// the route's `excludePrivateOwned`; it only ever narrows, so a caller that
// names the conversation without owning it gains nothing.
export const coordinatorCaller = (db, who, convoId) =>
  who.kind === 'agent' && typeof convoId === 'string' && !!convoId && getCoordinatorConvoId(db, who.userId) === convoId

// The one mapping every closingConvo caller uses. True when it answered.
export function refusedCloser(res, closer) {
  if (closer.status === 400) return badRequest(res)
  if (closer.status === 404) return notFound(res)
  if (closer.status === 403) { json(res, 403, { error: 'forbidden', detail: 'not_coordinator' }); return true }
  return false
}

const HIDDEN_BLOCKERS = 'open items an integration filed, waiting on the user in its feed; the user closes or moves them'

async function handleClose(ctx, req, res, who, mission) {
  const { db } = ctx
  const body = await readBody(req)
  if (!validCloseSummary(body.summary)) return badRequest(res)
  // "On the mission" = an ACTIVE link (spec 2026-09-30 §3): current or also-on.
  const closer = closingConvo(db, who, body.convo_id, { isOn: (convoId) => hasActiveLink(db, mission.id, convoId) })
  if (refusedCloser(res, closer)) return true
  let out
  try {
    out = closeMission(db, { userId: who.userId, missionId: mission.id, by: byOf(who), summary: body.summary, closedConvoId: closer.convoId, excludePrivateOwned: filteredAgent(db, who) })
  } catch (err) {
    if (err.message === 'closed') return conflict(res, { blocked_by: 'closed' })
    if (err.message === 'user_items' || err.message === 'agent_items') {
      // An item an integration filed that still waits in its feed blocks
      // the close too (it is the user's, and must not be left open on a
      // closed mission), but an agent may not see it: the 409 counts it
      // instead, so the answer is never an empty list with no reason.
      const items = shapeItems(readerOf(db, who), err.rows)
      const hidden = who.kind === 'client' ? 0 : err.rows.length - items.length
      return conflict(res, { blocked_by: err.message, items, ...(hidden > 0 && { hidden_items: hidden, detail: HIDDEN_BLOCKERS }) })
    }
    // TOCTOU: the mission existed at visibleMission a moment ago.
    if (err.message === 'no_mission') return notFound(res)
    throw err
  }
  emitMissionMarker(ctx, who, {
    mission: out.mission, action: 'closed', convoId: out.mission.origin_convo_id,
    openItemNums: who.kind === 'agent' ? null : out.openItemNums,
    // Across the privacy boundary the marker carries no conversation id
    // either: a private Coordinator closing a mission with a public origin
    // must not hand its own id to every ordinary agent replaying the origin.
    byConvoId: closer.convoId && markerTitleAllowed(db, closer.convoId, out.mission.origin_convo_id) ? closer.convoId : null,
  })
  json(res, 200, { mission: out.mission })
  return true
}

async function handleMilestoneCreate(ctx, req, res, who) {
  const { db, hub } = ctx
  const body = await readBody(req)
  if (!MILESTONE_KINDS.includes(body.kind)) return badRequest(res)
  if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > TITLE_MAX) return badRequest(res)
  if (body.body !== undefined && (typeof body.body !== 'string' || Buffer.byteLength(body.body, 'utf8') > BODY_MAX)) return badRequest(res)
  // Optional mission name (spec 2026-09-30 §3): id, "#n" or n; null/absent = current.
  if (body.mission != null && typeof body.mission !== 'string' && typeof body.mission !== 'number') return badRequest(res)
  const idemKey = idemKeyOf(req, who)
  if (idemKey === undefined) return badRequest(res)
  // An `ms_…` id that is not the caller's own: another person's mission
  // the caller may contribute to (src/contribute-http.js).
  if (typeof body.mission === 'string' && body.mission.startsWith('ms_') && !visibleMission(db, who, body.mission)
      && !db.prepare('SELECT 1 FROM missions WHERE id=? AND user_id=?').get(body.mission, who.userId)) {
    // A mission shared from another journal (its copy here): the milestone
    // goes to that journal (src/federation-contribute.js).
    const copy = getReplicaMission(db, who.userId, body.mission)
    if (copy) {
      if (!ctx.federationContribute) { json(res, 403, { error: 'forbidden' }); return true }
      return ctx.federationContribute.routes.handleMilestone(res, who, body, copy)
    }
    return handleContributedMilestone(ctx, res, who, body, { writableConvo })
  }
  if (!writableConvo(db, who, body.convo_id)) return notFound(res)
  const sender = senderOf(db, who)
  const sentTz = who.kind === 'client' ? who.tz : null
  const excludePrivateOwned = filteredAgent(db, who)
  let out
  try {
    out = createMilestone(db, {
      userId: who.userId, deviceId: who.deviceId, createdBy: byOf(who), convoId: body.convo_id,
      kind: body.kind, title: body.title.trim(), body: body.body ?? '', idemKey, excludePrivateOwned,
      missionRef: body.mission ?? null,
      appendMarker: (payload) => append(db, { userId: who.userId, convoId: body.convo_id, sender, type: MILESTONE_EVENT_TYPE, payload, sentTz }),
    })
  } catch (err) {
    if (err.message === 'not_linked') return conflict(res, { blocked_by: 'not_linked' })
    if (err.message === 'no_mission' || err.message === 'closed') return conflict(res, { blocked_by: err.message })
    // Unreachable through this route (MILESTONE_KINDS is checked above) —
    // kept mapped rather than dropped so the module's own guard, which other
    // callers rely on, can never surface as a 500 if the two ever drift.
    if (err.message === 'bad_kind') return badRequest(res)
    // TOCTOU: writableConvo just confirmed the convo, but it can vanish
    // between that check and createMilestone's own read of it (same stance
    // as handleCreate/handleJoin's no_convo catches above).
    if (err.message === 'no_convo') return notFound(res)
    if (err.message === 'idem_key_conflict') {
      // The row that collided belongs to whichever request's INSERT won —
      // this one's own transaction (marker included) has already rolled
      // back. Re-query the winner OUTSIDE any transaction and answer
      // exactly like an ordinary replay: 200, never a marker-less 409 (see
      // missions.js's createMilestone for why this can't be recovered
      // inside the transaction that just lost).
      const dup = db.prepare('SELECT id, mission_id FROM milestones WHERE user_id=? AND idem_key=?').get(who.userId, idemKey)
      if (dup) {
        const milestone = milestoneRow(db.prepare('SELECT * FROM milestones WHERE id=?').get(dup.id))
        const mission = getMission(db, who.userId, dup.mission_id, { excludePrivateOwned })
        // Sieved away (C1): answer as the fresh post would have.
        if (!mission) return conflict(res, { blocked_by: 'no_mission' })
        json(res, 200, { milestone, mission })
        return true
      }
      throw err
    }
    if (err.message === 'marker_append_failed') {
      console.error('missions: milestone marker append failed — milestone not created', err.cause)
      json(res, 502, { error: 'marker_append_failed' }); return true
    }
    throw err
  }
  if (out.duplicate) { json(res, 200, { milestone: out.milestone, mission: out.mission }); return true }
  // Broadcast only now: the marker committed with the row. Built with
  // milestoneMarkerPayload — the same function that shaped the STORED
  // marker inside missions.js's transaction — so the live frame and the
  // persisted event can never drift apart from hand-copied keys.
  // `markerWithTitle` comes back from that same transaction rather than
  // being re-derived here, for the same reason: one decision, one shape.
  try {
    broadcastAppended(db, hub, {
      userId: who.userId, convoId: body.convo_id, seq: out.seq, ts: out.ts, sender, type: MILESTONE_EVENT_TYPE, sentTz,
      payload: milestoneMarkerPayload({ milestone: out.milestone, mission: out.mission, by: byOf(who), withTitle: out.markerWithTitle }),
    })
  } catch (err) { console.error('missions: milestone broadcast failed (row and marker already committed)', err) }
  notifyGrantees({ db, hub }, out.mission.id, 'milestone', out.milestone.id)
  json(res, 201, { milestone: out.milestone, mission: out.mission })
  return true
}

function handleMilestoneList(ctx, res, url, who) {
  const { db } = ctx
  const convoId = url.searchParams.get('convo')
  if (!convoId) return badRequest(res)
  const convo = db.prepare('SELECT owner_user_id, system FROM conversations WHERE id=?').get(convoId)
  if (!convo) return notFound(res)
  // No agent learns a people chat exists: the same 404 as an unknown id.
  if (who.kind !== 'client' && isPeopleChatAnySystem(convo.system)) return notFound(res)
  if (convo.owner_user_id !== who.userId) {
    // A colleague's conversation: readable under the shared rule, else the
    // same 404 as an unknown id. The rule already excludes private-owned.
    if (!canReadConvo(db, who.userId, convoId)) return notFound(res)
    json(res, 200, { milestones: listSharedMilestones(db, who.userId, convoId) })
    return true
  }
  if (filteredAgent(db, who) && privateOwnedConvo(db, convoId)) return notFound(res)
  json(res, 200, { milestones: listMilestones(db, who.userId, { convoId, excludePrivateOwned: filteredAgent(db, who) }) })
  return true
}

export async function handleMissionsRoute(ctx, req, res, url, who) {
  const { db } = ctx
  const path = url.pathname
  // The conversation header's list (spec 2026-09-30 §3). Own conversations
  // only; an ordinary agent never reads a private-owned one — same 404 as
  // missing, like GET /milestones?convo=.
  const cm = path.match(/^\/conversations\/([^/]+)\/missions$/)
  if (cm) {
    if (req.method !== 'GET') return false
    let convoId
    try { convoId = decodeURIComponent(cm[1]) } catch { return badRequest(res) }
    const convo = db.prepare('SELECT owner_user_id, system FROM conversations WHERE id=?').get(convoId)
    if (!convo || convo.owner_user_id !== who.userId) return notFound(res)
    if (who.kind !== 'client' && isPeopleChatAnySystem(convo.system)) return notFound(res)
    const excludePrivateOwned = filteredAgent(db, who)
    if (excludePrivateOwned && privateOwnedConvo(db, convoId)) return notFound(res)
    json(res, 200, { missions: conversationMissions(db, who.userId, convoId, { excludePrivateOwned, reader: readerOf(db, who) }) })
    return true
  }
  if (path === '/milestones') {
    if (req.method === 'POST') return handleMilestoneCreate(ctx, req, res, who)
    if (req.method === 'GET') return handleMilestoneList(ctx, res, url, who)
    return false
  }
  // The cross-repo contract (coordinator redesign) names the create route
  // POST /missions/create; the real one is POST /missions. Same handler.
  // No mission id is ever 'create' (ids are ms_… or numbers), so this can
  // never shadow a /missions/:id lookup. Any other method falls through to
  // the ordinary 404.
  if (path === '/missions/create') return req.method === 'POST' ? handleCreate(ctx, req, res, who) : false
  const filing = path.match(/^\/projects\/([^/]+)\/missions(?:\/([^/]+))?$/)
  if (filing) {
    let project, missionId
    try {
      project = decodeURIComponent(filing[1])
      if (filing[2]) missionId = decodeURIComponent(filing[2])
    } catch { return badRequest(res) }
    if (!missionId && req.method === 'POST') return handleCreate(ctx, req, res, who, project)
    if (missionId && req.method === 'PATCH') {
      const mission = visibleMission(db, who, missionId)
      if (!mission) return notFound(res)
      return handlePatch(ctx, req, res, who, mission, project)
    }
    return false
  }
  if (path !== '/missions' && !path.startsWith('/missions/')) return false
  if (path === '/missions') {
    if (req.method === 'POST') return handleCreate(ctx, req, res, who)
    if (req.method === 'GET') return handleList(ctx, res, url, who)
    return false
  }
  // Nested sub segment on purpose (see items-http.js): /missions/:id/junk must not match.
  const m = path.match(/^\/missions\/([^/]+)(?:\/(join|leave|close|files))?$/)
  if (!m) return false
  let idOrNum
  try { idOrNum = decodeURIComponent(m[1]) } catch { return badRequest(res) }
  const sub = m[2] || null
  const mission = visibleMission(db, who, idOrNum)
  if (!mission) {
    const shared = getSharedMission(db, who.userId, idOrNum, { reader: readerOf(db, who) })
    const granted = shared ? null : getGrantedMission(db, who.userId, idOrNum, { reader: readerOf(db, who) })
    if (!shared && !granted) {
      // A copy of a mission shared from another journal: read-only.
      const replica = getReplicaMission(db, who.userId, idOrNum)
      if (!replica) return notFound(res)
      if (!sub && req.method === 'GET') { json(res, 200, sharedDetail(db, who, shapeDetail(db, who, replicaMissionDetail(db, replica), 0))); return true }
      // A contributor sets its status through the owner's journal.
      if (!sub && req.method === 'PATCH' && ctx.federationContribute) return ctx.federationContribute.routes.handleMissionPatch(res, who, await readBody(req), replica)
      json(res, 403, { error: 'forbidden' })
      return true
    }
    if (!sub && req.method === 'GET') {
      json(res, 200, sharedDetail(db, who, shared
        ? shapeDetail(db, who, sharedMissionDetail(db, who.userId, shared, { subchats: url.searchParams.get('subchats') === '1', reader: readerOf(db, who) }), shared.owner?.user_id ?? 0)
        : shapeDetail(db, who, grantedMissionDetail(db, granted), granted.owner?.user_id ?? 0)))
      return true
    }
    // A contributor sets the status, and nothing else (contribute-http.js);
    // a read grant never writes.
    // As for items: a mission also visible through the org rule still takes
    // a contributor's status.
    if (!sub && req.method === 'PATCH') {
      const viaGrant = granted ?? getGrantedMission(db, who.userId, idOrNum)
      if (viaGrant) return handleContributorMissionPatch(ctx, req, res, who, viaGrant)
    }
    json(res, 403, { error: 'forbidden' })
    return true
  }
  if (!sub) {
    if (req.method === 'GET') {
      // Only null if the mission vanished between the gate above and this
      // re-read — 404 like any other missing mission, never `200 null`.
      // Sub-chats fold into their parent's row unless ?subchats=1; ended
      // links (history) appear only with ?history=1 (spec §7: old apps).
      const detail = missionDetail(db, who.userId, mission.id, {
        excludePrivateOwned: filteredAgent(db, who),
        subchats: url.searchParams.get('subchats') === '1',
        history: url.searchParams.get('history') === '1',
        reader: readerOf(db, who),
      })
      if (!detail) return notFound(res)
      json(res, 200, shapeDetail(db, who, detail)); return true
    }
    if (req.method === 'PATCH') return handlePatch(ctx, req, res, who, mission)
    return false
  }
  if (sub === 'files') {
    if (req.method !== 'GET') return false
    const paging = parseFeedPage(url.searchParams)
    if (!paging) return badRequest(res)
    json(res, 200, missionFiles(db, who.userId, mission, {
      ...paging, excludePrivateOwned: filteredAgent(db, who), reader: readerOf(db, who),
    }))
    return true
  }
  if (req.method !== 'POST') return false
  if (sub === 'join') return handleJoin(ctx, req, res, who, mission)
  if (sub === 'leave') return handleLeave(ctx, req, res, who, mission)
  return handleClose(ctx, req, res, who, mission)
}
