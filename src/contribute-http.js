// HTTP surface of contributors (src/contribute.js; docs/protocol.md
// "Contributors"). Mounted inside the routes a contributor already uses for
// their own tracker — POST /milestones, POST /items, POST /items/:id/
// comments|close|reopen, PATCH /missions/:id — at the point where the
// target turns out to be another person's mission they contribute to.
//
// Two deliveries cross the person boundary, both as the ordinary 'item'
// marker an item reply turn is built from, with sender `person:<name>` — a
// sender only the journal writes, which a bridge treats as another
// person's words and runs as a restricted (foreign) turn:
//   - a contributor's comment, close or reopen on one of the owner's items
//     goes to that item's origin conversation, in the owner's log;
//   - the owner's comment, close or reopen (by the owner or one of their
//     agents) on an item a contributor filed goes to the conversation that
//     filed it, in the contributor's log, as the contributor's view of the
//     item (the owner's number, no conversation or device of the owner's).
// Both carry `person: {name, via}` and `mission_id`; the second also
// `shared_by: {user_id, name}`, the owner, for the tools that take it.
import { appendAndBroadcast, broadcastAppended, append, toEventShape } from './journal.js'
import { json, readBody } from './http-body.js'
import { badRequest, idemKeyOf, notFound, conflict } from './http-who.js'
import { validateItemFields, getComment, getSharedItem, requestTurn, recommendationRefused, RESOLUTIONS, BODY_MAX } from './items.js'
import { itemMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { MISSION_EVENT_TYPE, MILESTONE_EVENT_TYPE, missionMarkerPayload, milestoneMarkerPayload } from './missions-marker.js'
import { MILESTONE_KINDS, TITLE_MAX, validateMissionFields, getMission, getGrantedMission, milestoneRow } from './missions.js'
import { missionAccess } from './visibility.js'
import { wakeConvoAgent } from './wake.js'
import { joinedAgentIds } from './participants.js'
import { strayInlineRef } from './inline-refs.js'
import { withdrawOnClose } from './item-handover-http.js'
import { notifyGrantees } from './sharing-events.js'
import { PEOPLE_TITLE, PEOPLE_SYSTEM } from './people-convo.js'
import {
  CONTRIBUTE_KINDS, contributorOf, contributableMission, contributableItem,
  contributeMilestone, contributeItem, contributeComment, contributeClose, contributeReopen, contributeStatus,
} from './contribute.js'
import { readerOf, shapeReply } from './integration-text.js'
import { makeAgentCommentLimiter } from './agent-comment-limiter.js'

const forbidden = (res) => { json(res, 403, { error: 'forbidden' }); return true }
// The same rule the owner's own routes apply: an inline ref may only place
// one of the write's own attachments, and a contributor's writes have none.
function strayRef(res, text) {
  const ref = strayInlineRef(text, [])
  if (ref == null) return false
  json(res, 400, { error: 'invalid_attachment_ref', ref })
  return true
}
// A share that ended while the body arrived (contribute.js 'gone'): the
// same 404 a fresh request would get.
// A mission closed meanwhile is the 409 a fresh request would get.
function gone(res, fn) {
  try { return { out: fn() } } catch (err) {
    if (err.message === 'gone') { notFound(res); return null }
    if (err.message === 'idem_key_conflict') { json(res, 409, { error: 'idem_key_conflict' }); return null }
    if (err.message === 'closed') { conflict(res, { blocked_by: 'closed' }); return null }
    throw err
  }
}
const personSender = (name) => `person:${name}`
const WAKES = new Set(['commented', 'closed', 'reopened'])

// A write that crosses the person boundary wakes the other side's box at the
// pace of an agent comment from another conversation (items-http.js,
// src/agent-comment-limiter.js): one per 30 s per (item, writer), six per
// item per 10 min, both directions counted together. A throttled write is
// still stored and its marker still shown; it just does not wake the box or
// mark the item's turn as queued. One limiter per database, as for
// remoteReplies below: one process may run more than one journal.
const crossWakes = new WeakMap()
const limiterOf = (db) => {
  let l = crossWakes.get(db)
  if (!l) { l = makeAgentCommentLimiter(); crossWakes.set(db, l) }
  return l
}
export function crossPersonWake(db, itemId, fromKey) {
  return limiterOf(db).take(itemId, fromKey)
}
// Give back a slot whose marker never landed, so a retry is not throttled.
export function releaseCrossPersonWake(db, itemId, fromKey) {
  limiterOf(db).release(itemId, fromKey)
}
// A throttled write's marker carries `throttled: true`, so a bridge whose
// session is online (and so needs no wake) does not take a turn for it
// either. Decided before the marker is written.
export const throttledField = (wakes) => (wakes ? {} : { throttled: true })
// The conversation has an assigned or joined agent a wake could reach.
function hasAgent(db, userId, convoId) {
  const row = db.prepare('SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?').get(convoId, userId)
  return !!row && (row.agent_device_id != null || joinedAgentIds(db, convoId).length > 0)
}
const RATE_LIMITED = 'The owner session will not be notified of this write: rate-limited'

// The contributor's own conversation an ask names: the same gate as every
// agent-authored write. undefined = absent, null = not theirs.
function ownConvo(db, who, convoId, writableConvo) {
  if (convoId === undefined || convoId === null) return undefined
  return writableConvo(db, who, convoId) ? convoId : null
}

// Resolves the mission a contributor names. Answers the refusal itself and
// returns null when it did.
function missionFor(db, res, who, missionId) {
  let m
  try { m = contributableMission(db, who.userId, missionId) } catch (err) {
    if (err.message === 'read_only') { forbidden(res); return null }
    throw err
  }
  if (!m) { notFound(res); return null }
  if (m.state !== 'open') { conflict(res, { blocked_by: 'closed' }); return null }
  return m
}

const NO_RECOMMENDATION = { recommended_action: null, recommended_reason: null }

// The comment a contributor's key already wrote on this item, or null.
function contributedComment(db, item, idemKey) {
  const id = idemKey && db.prepare('SELECT id FROM item_comments WHERE user_id=? AND item_id=? AND idem_key=?').pluck().get(item.user_id, item.id, idemKey)
  return id ? getComment(db, id) : null
}

// A comment as the contributor reads it: their grantee view of the thread.
const grantedComment = (c) => ({ ...c, device_id: 0, device_name: null, convo_id: null, convo_title: null, actions: [], chosen_action: null, recommended_action: null, recommended_reason: null })

// The owner-side marker of a contributor's write, in the owner's log.
// Exported for a contributor on another journal (src/federation-contribute.js).
// Returns RATE_LIMITED when the write was throttled (crossPersonWake), else
// null.
export function toOwner(ctx, { contributor, item, action, comment = null }) {
  const { db, hub, pushPipeline } = ctx
  const owner = item.user_id
  // The owner-side row, decorated for the owner (contributor, never the
  // contributor's conversation).
  const full = db.prepare('SELECT i.* FROM items i WHERE i.id=?').get(item.id)
  if (!full) return null
  // Grantees follow the write whether or not its marker lands.
  notifyGrantees(ctx, full.mission_id, 'item', full.id)
  const convoId = full.origin_convo_id
  if (!convoId) return null
  const sender = personSender(contributor.name)
  const fromKey = `from:${contributor.grantId ? `grant:${contributor.grantId}` : `user:${contributor.userId}`}`
  // An item the contributor filed lives in the People conversation, which
  // has no agent: no turn is on its way, so the item is not marked queued,
  // and the write does not spend the item's wake budget, which the owner's
  // replies to the contributor share.
  const wakes = WAKES.has(action) && hasAgent(db, owner, convoId) ? crossPersonWake(db, item.id, fromKey) : null
  const payload = {
    ...itemMarkerPayload({ item: { ...full, actions: JSON.parse(full.actions ?? '[]') }, action, by: contributor.via, comment }),
    person: { name: contributor.name, via: contributor.via }, mission_id: full.mission_id, ...throttledField(wakes !== false),
  }
  let r
  try {
    r = appendAndBroadcast(db, hub, { userId: owner, convoId, sender, type: ITEM_EVENT_TYPE, payload })
  } catch (err) {
    if (wakes) releaseCrossPersonWake(db, item.id, fromKey)
    console.error('contribute: owner marker failed (the write stands)', err)
    return null
  }
  try { pushPipeline?.onAppend(owner, toEventShape({ seq: r.seq, convo_id: convoId, ts: r.ts, sender, type: ITEM_EVENT_TYPE, payload }), null) } catch (err) { console.error('contribute: push failed', err) }
  if (wakes === false) return RATE_LIMITED
  // As the owner's own item-reply path does (items-http.js emitMarker): the
  // item shows its session's turn as queued until it starts.
  if (wakes) {
    try { requestTurn(db, item.id) } catch (err) { console.error('contribute: turn request stamp failed', err) }
    wakeConvoAgent(ctx, owner, convoId)
  }
  return null
}

// The owner (or one of the owner's agents) wrote on an item a contributor
// filed: their filing conversation hears it, while they still contribute.
// Called from items-http.js emitMarker for every owner-side item write;
// returns at once for any other item. Never throws.
// A contributor on another journal is told through their journal instead
// (src/federation-contribute.js registers how, per database: one process
// may run more than one journal, as the tests do).
const remoteReplies = new WeakMap()
export function onRemoteContributorReply(db, fn) { remoteReplies.set(db, fn) }

export function forwardToContributor(ctx, who, item, { action, comment = null }) {
  if (!WAKES.has(action)) return
  const { db, hub, pushPipeline } = ctx
  try {
    const row = db.prepare('SELECT user_id, mission_id, contributor_user_id, contributor_convo_id, contributor_grant_id FROM items WHERE id=?').get(item.id)
    if (row?.contributor_grant_id && who.userId === row.user_id) {
      remoteReplies.get(db)?.({ grantId: row.contributor_grant_id, itemId: item.id, action, comment, via: who.kind === 'agent' ? 'agent' : 'user' })
      return
    }
    if (!row?.contributor_user_id || !row.contributor_convo_id || who.userId !== row.user_id) return
    const to = row.contributor_user_id
    if (missionAccess(db, to, row.mission_id) !== 'contribute') return
    if (!db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?').get(row.contributor_convo_id, to)) return
    const shared = getSharedItem(db, to, item.id)
    if (!shared) return
    const owner = db.prepare('SELECT id, name FROM users WHERE id=?').get(row.user_id)
    const sender = personSender(owner.name)
    const via = who.kind === 'agent' ? 'agent' : 'user'
    // A signed tap's approval is the owner's alone (shared reads null it
    // too): the marker crosses without `signed` or `key_id`.
    const toKey = `to:${row.contributor_convo_id}`
    const wakes = crossPersonWake(db, item.id, toKey)
    const payload = {
      // Nor any recommendation, the item's or the comment's: the owner's
      // recommendations never reach a contributor's conversation, however
      // the contributor reads the item (a grant, or the org rule too).
      ...itemMarkerPayload({ item: { ...shared, ...NO_RECOMMENDATION }, action, by: via, comment: comment && { ...comment, approval: null, ...NO_RECOMMENDATION } }),
      person: { name: owner.name, via }, shared_by: { user_id: owner.id, name: owner.name }, mission_id: row.mission_id, ...throttledField(wakes),
    }
    let r
    try {
      r = appendAndBroadcast(db, hub, { userId: to, convoId: row.contributor_convo_id, sender, type: ITEM_EVENT_TYPE, payload })
    } catch (err) {
      if (wakes) releaseCrossPersonWake(db, item.id, toKey)
      throw err
    }
    try { pushPipeline?.onAppend(to, toEventShape({ seq: r.seq, convo_id: row.contributor_convo_id, ts: r.ts, sender, type: ITEM_EVENT_TYPE, payload }), null) } catch (err) { console.error('contribute: push failed', err) }
    if (wakes) wakeConvoAgent(ctx, to, row.contributor_convo_id)
  } catch (err) {
    console.error('contribute: reply to the contributor failed (the write stands)', err)
  }
}

// The marker of a contributor's milestone, as contributeMilestone's
// appendMarker writes it.
export function contributedMilestoneMarker(db, { mission, contributor, row }) {
  const ownerMission = getMission(db, mission.user_id, mission.id)
  return { ...milestoneMarkerPayload({ milestone: row, mission: ownerMission, by: contributor.via }), person: { name: contributor.name, via: contributor.via } }
}

// After a contributor's milestone commits: the owner's apps hear it, and
// grantees follow it.
export function afterContributedMilestone(ctx, { mission, contributor, out }) {
  const { db, hub } = ctx
  const sender = personSender(contributor.name)
  try {
    if (out.peopleCreated) appendAndBroadcast(db, hub, { userId: mission.user_id, convoId: out.convoId, sender: 'journal', type: 'convo_meta', payload: { title: PEOPLE_TITLE, parent_convo_id: null, system: PEOPLE_SYSTEM } })
    broadcastAppended(db, hub, { userId: mission.user_id, convoId: out.convoId, seq: out.seq, ts: out.ts, sender, type: MILESTONE_EVENT_TYPE, payload: contributedMilestoneMarker(db, { mission, contributor, row: out.milestone }) })
  } catch (err) { console.error('contribute: milestone broadcast failed (row and marker already committed)', err) }
  notifyGrantees(ctx, mission.id, 'milestone', out.milestone.id)
}

// After a contributor's status commits: the owner's origin conversation is
// told, as for any status change (a flag, never the text), and grantees
// follow it.
export function afterContributedStatus(ctx, { mission, contributor, updated }) {
  const { db, hub } = ctx
  try {
    appendAndBroadcast(db, hub, {
      userId: mission.user_id, convoId: updated.origin_convo_id, sender: personSender(contributor.name), type: MISSION_EVENT_TYPE,
      payload: { ...missionMarkerPayload({ mission: updated, action: 'updated', by: contributor.via, statusChanged: true }), person: { name: contributor.name, via: contributor.via } },
    })
  } catch (err) { console.error('contribute: mission marker failed (the status stands)', err) }
  notifyGrantees(ctx, mission.id, 'mission')
}

// After a contributor's item commits: the People conversation's first use
// is announced, and the owner hears the item.
export function afterContributedItem(ctx, { mission, contributor, out }) {
  const { db, hub } = ctx
  if (out.peopleConvo.created) {
    try { appendAndBroadcast(db, hub, { userId: mission.user_id, convoId: out.peopleConvo.id, sender: 'journal', type: 'convo_meta', payload: { title: PEOPLE_TITLE, parent_convo_id: null, system: PEOPLE_SYSTEM } }) } catch (err) { console.error('contribute: people convo announce failed', err) }
  }
  toOwner(ctx, { contributor, item: { id: out.itemId, user_id: mission.user_id }, action: 'created' })
}

// POST /milestones {mission, kind, title, body?, convo_id?} on a mission of
// another person's. `body` is already read.
export function handleContributedMilestone(ctx, res, who, body, { writableConvo }) {
  const { db, hub } = ctx
  if (!MILESTONE_KINDS.includes(body.kind)) return badRequest(res)
  if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > TITLE_MAX) return badRequest(res)
  if (body.body !== undefined && (typeof body.body !== 'string' || Buffer.byteLength(body.body, 'utf8') > BODY_MAX)) return badRequest(res)
  if (ownConvo(db, who, body.convo_id, writableConvo) === null) return notFound(res)
  const mission = missionFor(db, res, who, body.mission)
  if (!mission) return true
  const contributor = contributorOf(db, who)
  const sender = personSender(contributor.name)
  const r = gone(res, () => contributeMilestone(db, {
    mission, contributor, kind: body.kind, title: body.title.trim(), body: body.body ?? '',
    appendMarker: (convoId, row) => append(db, { userId: mission.user_id, convoId, sender, type: MILESTONE_EVENT_TYPE, payload: contributedMilestoneMarker(db, { mission, contributor, row }) }),
  }))
  if (!r) return true
  const { out } = r
  afterContributedMilestone(ctx, { mission, contributor, out })
  const { convo_id: _c, seq: _s, device_id: _d, ...text } = milestoneRow(out.milestone)
  json(res, 201, { milestone: text, mission: getGrantedMission(db, who.userId, mission.id, { reader: readerOf(db, who) }) })
  return true
}

// POST /items {mission, kind, title, body?, labels?, links?, convo_id?}.
// An agent names the conversation that files it (where the owner's replies
// will go); a client may. No attachments, no action buttons.
export function handleContributedItem(ctx, res, who, body, { writableConvo }) {
  const { db, hub } = ctx
  if (!CONTRIBUTE_KINDS.includes(body.kind)) return badRequest(res)
  // `attachments: []` is "none", as on a comment; anything in it is refused.
  if (body.attachments !== undefined && !(Array.isArray(body.attachments) && body.attachments.length === 0)) return badRequest(res)
  if (body.actions !== undefined || body.on_behalf_of !== undefined || body.supersedes !== undefined) return badRequest(res)
  const refused = recommendationRefused(body)
  if (refused) { json(res, 400, refused); return true }
  const v = validateItemFields({ title: body.title, body: body.body, labels: body.labels, links: body.links })
  if (!v.ok) return badRequest(res)
  if (strayRef(res, v.value.body)) return true
  if (who.kind === 'agent' && (typeof body.convo_id !== 'string' || !body.convo_id)) return badRequest(res)
  const replyConvoId = ownConvo(db, who, body.convo_id, writableConvo)
  if (replyConvoId === null) return notFound(res)
  const mission = missionFor(db, res, who, body.mission)
  if (!mission) return true
  const contributor = contributorOf(db, who)
  const r = gone(res, () => contributeItem(db, { mission, contributor, replyConvoId: replyConvoId ?? null, kind: body.kind, ...v.value, labels: v.value.labels ?? [], links: v.value.links ?? [] }))
  if (!r) return true
  const { out } = r
  afterContributedItem(ctx, { mission, contributor, out })
  json(res, 201, shapeReply(db, who, { item: getSharedItem(db, who.userId, out.itemId) }))
  return true
}

// POST /items/:id/comments|close|reopen on an item of a mission the caller
// contributes to. `shared` is the caller's grantee view of it. Anything else
// on such an item is 403, as for a read grantee.
export async function handleContributorItemSub(ctx, req, res, who, shared, sub, subId) {
  const { db } = ctx
  if (req.method !== 'POST' || subId != null || !['comments', 'close', 'reopen'].includes(sub)) return forbidden(res)
  const item = contributableItem(db, who.userId, shared.id)
  if (!item) return forbidden(res)
  const idemKey = sub === 'comments' ? idemKeyOf(req, who) : null
  if (idemKey === undefined) return badRequest(res)
  const body = await readBody(req)
  // Sent again after a lost answer: the comment as it was written, with no
  // second marker or wake, also when the mission closed meanwhile.
  const before = contributedComment(db, item, idemKey)
  if (before) {
    json(res, 200, shapeReply(db, who, { item: getSharedItem(db, who.userId, item.id), comment: grantedComment(before) }))
    return true
  }
  // A closed mission takes no more writes, as for milestones and items.
  if (db.prepare('SELECT state FROM missions WHERE id=?').get(item.mission_id)?.state !== 'open') return conflict(res, { blocked_by: 'closed' })
  const contributor = contributorOf(db, who)
  // `notice`: toOwner's answer. A throttled write says so, as an agent's
  // throttled comment does on the owner's own route (owner_notice).
  const reply = (out, notice = null) => {
    const body = shapeReply(db, who, { item: getSharedItem(db, who.userId, item.id), comment: grantedComment(out.comment ?? out) })
    if (notice) { body.owner_notified = false; body.owner_notice = notice }
    json(res, sub === 'comments' ? 201 : 200, body)
    return true
  }
  if (sub === 'comments') {
    // Words only: the buttons on the owner's items are the owner's to tap,
    // and a contributor offers none.
    if (body.action != null || body.reply_to != null) return forbidden(res)
    if (body.actions != null && !(Array.isArray(body.actions) && body.actions.length === 0)) return forbidden(res)
    const refused = recommendationRefused(body)
    if (refused) { json(res, 400, refused); return true }
    if (body.attachments !== undefined && !(Array.isArray(body.attachments) && body.attachments.length === 0)) return badRequest(res)
    if (typeof body.body !== 'string' || !body.body.trim() || body.body.length > BODY_MAX) return badRequest(res)
    if (strayRef(res, body.body)) return true
    const r = gone(res, () => contributeComment(db, { item, contributor, body: body.body, idemKey }))
    if (!r) return true
    return reply(r.out, toOwner(ctx, { contributor, item, action: 'commented', comment: r.out }))
  }
  if (body.comment !== undefined && (typeof body.comment !== 'string' || body.comment.length > BODY_MAX)) return badRequest(res)
  if (strayRef(res, body.comment)) return true
  if (sub === 'close') {
    if (!RESOLUTIONS.includes(body.resolution)) return badRequest(res)
    const r = gone(res, () => contributeClose(db, { item, contributor, resolution: body.resolution, comment: body.comment ?? '' }))
    if (!r) return true
    const out = r.out
    if (!out) return conflict(res)
    // As the owner's close route does: a pending item hand-over goes with it.
    withdrawOnClose(ctx, item.user_id, item.id)
    return reply(out, toOwner(ctx, { contributor, item, action: 'closed', comment: out.comment }))
  }
  const r = gone(res, () => contributeReopen(db, { item, contributor, comment: body.comment ?? '' }))
  if (!r) return true
  const out = r.out
  if (!out) return conflict(res)
  return reply(out, toOwner(ctx, { contributor, item, action: 'reopened', comment: out.comment }))
}

// PATCH /missions/:id {status} — the one mission field a contributor sets.
// Any other field is 403. `granted` is the caller's grantee view.
export async function handleContributorMissionPatch(ctx, req, res, who, granted) {
  const { db, hub } = ctx
  let mission
  try { mission = contributableMission(db, who.userId, granted.id) } catch { return forbidden(res) }
  if (!mission) return forbidden(res)
  const body = await readBody(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return badRequest(res)
  if (Object.keys(body).some((k) => k !== 'status' && k !== 'convo_id') || body.status === undefined) return forbidden(res)
  const v = validateMissionFields({ status: body.status }, { partial: true })
  if (!v.ok) return badRequest(res)
  if (mission.state !== 'open') return conflict(res, { blocked_by: 'closed' })
  const contributor = contributorOf(db, who)
  const r = gone(res, () => contributeStatus(db, { mission, contributor, status: v.value.status }))
  if (!r) return true
  afterContributedStatus(ctx, { mission, contributor, updated: r.out })
  json(res, 200, { mission: getGrantedMission(db, who.userId, mission.id, { reader: readerOf(db, who) }) })
  return true
}
