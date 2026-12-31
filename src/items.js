import { projectSharingEnabled } from './project-shares.js'
import { googleShareCovers } from './docs-google-schema.js'
import { LIVE_DOC_CARD } from './docs-share-state.js'
// Task & decision tracker — pure DB state (spec: 2026-09-08
// task-decision-tracker). Every transition lives here so the HTTP layer,
// tests, and any future WS op share one set of rules. No hub, no push, no
// wake: those are src/items-http.js's job.
import { randomBytes } from 'node:crypto'
import { sharedConvoSql, grantedMissionSql } from './visibility.js'
import { blobImageDims, isPrivateDevice } from './db.js'
import { yieldTurn } from './background.js'
import { presentWithdrawn } from './withdrawn-comments.js'
import { listReplicaItems } from './federation-replica.js'
import { validSubject } from './approvals.js'
import { hasActiveKey } from './approval-keys.js'
import { INTEGRATION_META, readerOf, shapeItem, shapeComments, feedSieveSql } from './integration-text.js'

export const ITEM_KINDS = ['task', 'question', 'decision', 'notice']
// A notice (mission: For you) is something the user needs to read but not
// decide. Its one action is built in: the journal sets it, an agent cannot
// offer others, and the user's tap on it closes the item (addComment).
export const NOTICE_ACTION = 'Seen'
export const NOTICE_ACTIONS = [NOTICE_ACTION]
export const RESOLUTIONS = ['done', 'answered', 'decided', 'reversed', 'cancelled']
export const AWAITING = ['user', 'agent']
export const TITLE_MAX = 200
export const BODY_MAX = 32768
export const LABELS_MAX = 50
export const LABEL_MAX = 40
export const LINKS_MAX = 50
export const URL_MAX = 2048
export const ATTACHMENTS_MAX = 20
export const ACTIONS_MAX = 4
export const ACTION_LABEL_MAX = 40
// A multi-select question (`multi_select`) lists its options as rows with a
// tick box each rather than as a row of buttons, so it may offer more of
// them, and longer ones (a list of missions to close, say).
export const MULTI_ACTIONS_MAX = 12
export const MULTI_ACTION_LABEL_MAX = 80
// The one-line reason an agent may give for the action it recommends
// (`recommended_reason`), shown muted under the buttons.
export const RECOMMENDED_REASON_MAX = 120
export const RANK_GAP = 1024
export const RANK_EPSILON = 1e-6

export const newId = (prefix) => `${prefix}_${randomBytes(8).toString('hex')}`

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// `allowTranscript` defaults FALSE, and no HTTP route turns it on: a
// transcript is agent-attested output of the transcribe job, written only by
// PATCH /items/:id/comments/:cid (setAttachmentTranscript). A client that
// posts one on a create/comment gets it dropped on the floor rather than
// stored — otherwise anyone could forge words into a voice note's transcript,
// which is exactly the text the apps display in place of the audio.
function validateAttachments(list, { allowTranscript = false } = {}) {
  if (list === undefined) return { ok: true, value: [] }
  if (!Array.isArray(list)) return { ok: false }
  // Named, so a client can say why and split the files across comments
  // rather than show a bare "bad request".
  if (list.length > ATTACHMENTS_MAX) return { ok: false, error: 'too_many_attachments' }
  const out = []
  for (const a of list) {
    if (!isPlainObject(a)) return { ok: false }
    if (typeof a.blob_ref !== 'string' || !a.blob_ref || a.blob_ref.length > 128) return { ok: false }
    if (typeof a.mime !== 'string' || !a.mime || a.mime.length > 128) return { ok: false }
    if (typeof a.name !== 'string' || a.name.length > 255) return { ok: false }
    if (!Number.isInteger(a.size) || a.size < 0) return { ok: false }
    const att = { blob_ref: a.blob_ref, mime: a.mime, name: a.name, size: a.size }
    if (allowTranscript && a.transcript !== undefined) {
      if (typeof a.transcript !== 'string' || a.transcript.length > BODY_MAX) return { ok: false }
      att.transcript = a.transcript
    }
    out.push(att)
  }
  return { ok: true, value: out }
}

// Item action buttons (2026-09-24 item-actions contract): the one-tap answers
// an agent offers on an item. 0–4 labels, each trimmed to 1–40 chars on a
// single line (no C0/C1 control characters — which covers \n, \r and \t —
// and no Unicode line/paragraph separators), unique case-insensitively so no
// two buttons read the same. Duplicates are refused, not folded: the agent
// asked for two buttons and would silently get one.
const ACTION_BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
function validateActions(list, { multi = false } = {}) {
  const max = multi ? MULTI_ACTIONS_MAX : ACTIONS_MAX
  const labelMax = multi ? MULTI_ACTION_LABEL_MAX : ACTION_LABEL_MAX
  if (!Array.isArray(list) || list.length > max) return null
  const out = []
  const seen = new Set()
  for (const a of list) {
    if (typeof a !== 'string') return null
    const s = a.trim()
    if (!s || s.length > labelMax || ACTION_BAD_CHARS.test(s) || !s.isWellFormed()) return null
    const key = s.toLowerCase()
    if (seen.has(key)) return null
    seen.add(key)
    out.push(s)
  }
  return out
}

// Normalises and bounds every user/agent-writable field. `partial` (PATCH)
// lets `title` be absent; a present field is always validated in full.
// `allowTranscript` is passed straight through to validateAttachments (see
// there: off for every route, so a client-supplied transcript is stripped).
export function validateItemFields(fields, { partial = false, allowTranscript = false } = {}) {
  if (!isPlainObject(fields)) return { ok: false }
  const value = {}
  if (fields.title !== undefined || !partial) {
    if (typeof fields.title !== 'string') return { ok: false }
    const t = fields.title.trim()
    if (!t || t.length > TITLE_MAX) return { ok: false }
    value.title = t
  }
  if (fields.body !== undefined) {
    if (typeof fields.body !== 'string') return { ok: false }
    if (fields.body.length > BODY_MAX) return { ok: false, error: 'body_too_long', max: BODY_MAX }
    value.body = fields.body
  }
  if (fields.labels !== undefined) {
    if (!Array.isArray(fields.labels) || fields.labels.length > LABELS_MAX) return { ok: false }
    const seen = new Set()
    for (const l of fields.labels) {
      if (typeof l !== 'string') return { ok: false }
      const s = l.trim()
      if (!s || s.length > LABEL_MAX) return { ok: false }
      seen.add(s)
    }
    value.labels = [...seen]
  }
  if (fields.links !== undefined) {
    if (!Array.isArray(fields.links) || fields.links.length > LINKS_MAX) return { ok: false }
    value.links = []
    for (const l of fields.links) {
      if (!isPlainObject(l) || typeof l.url !== 'string' || l.url.length > URL_MAX) return { ok: false }
      // matron:// is the apps' own scheme (item links, consent asks — spec
      // 2026-09-22 consent-items); anything else is refused, javascript: above all.
      if (!/^(https?|matron):\/\//i.test(l.url)) return { ok: false }
      const link = { url: l.url }
      if (l.title !== undefined) {
        if (typeof l.title !== 'string' || l.title.length > TITLE_MAX) return { ok: false }
        link.title = l.title
      }
      value.links.push(link)
    }
  }
  if (fields.actions !== undefined) {
    // The one field with its own error code: the contract names it
    // (`invalid_actions`) so an agent can tell a bad button list apart from
    // any other malformed field.
    const actions = validateActions(fields.actions, { multi: fields.multi_select === true })
    if (!actions) return { ok: false, error: 'invalid_actions' }
    value.actions = actions
  }
  // Multi-select: the user ticks any of the offered labels and sends them
  // together. It describes the list it comes with, so it is only ever sent
  // alongside a non-empty `actions` (a write that sets `actions` without it
  // asks a one-tap question). A signed tap signs one label, so it cannot be
  // combined with `step_up` yet.
  if (fields.multi_select !== undefined) {
    if (typeof fields.multi_select !== 'boolean') return { ok: false, error: 'invalid_actions' }
    if (fields.multi_select && !(value.actions?.length > 0)) return { ok: false, error: 'invalid_actions' }
    if (fields.multi_select && fields.step_up === true) return { ok: false, error: 'invalid_actions' }
    if (fields.actions === undefined) return { ok: false, error: 'invalid_actions' }
    value.multi_select = fields.multi_select
  } else if (value.actions !== undefined) {
    value.multi_select = false
  }
  // Recommended action: the one of the offered labels the agent would pick,
  // so an app can draw that button as the primary one. It names a label of
  // this write's `actions` exactly (after trim); in a partial write without
  // `actions` the caller checks it against the stored list. A multi-select
  // question has rows to tick, not buttons, so it has none. null or ''
  // clears it. `recommended_reason` is an optional single line of up to
  // RECOMMENDED_REASON_MAX chars that only travels with a recommendation:
  // sending `recommended_action` sets the pair, so leaving the reason out
  // of that write leaves the recommendation without one.
  if (fields.recommended_action !== undefined) {
    const ra = fields.recommended_action
    if (ra !== null && (typeof ra !== 'string' || !ra.isWellFormed())) return { ok: false, error: 'invalid_recommended_action' }
    const r = ra == null ? '' : ra.trim()
    if (r) {
      if (value.multi_select === true) return { ok: false, error: 'invalid_recommended_action' }
      if (value.actions !== undefined ? !value.actions.includes(r) : !partial) return { ok: false, error: 'invalid_recommended_action' }
    }
    value.recommended_action = r || null
  }
  if (fields.recommended_reason !== undefined) {
    const rr = fields.recommended_reason
    if (rr !== null && typeof rr !== 'string') return { ok: false, error: 'invalid_recommended_reason' }
    // Checked before trimming, so a reason that is only a line break is refused, not read as "none".
    if (rr != null && (ACTION_BAD_CHARS.test(rr) || !rr.isWellFormed())) return { ok: false, error: 'invalid_recommended_reason' }
    const r = rr == null ? '' : rr.trim()
    if (r.length > RECOMMENDED_REASON_MAX) return { ok: false, error: 'invalid_recommended_reason', max: RECOMMENDED_REASON_MAX }
    if (r && value.recommended_action == null) return { ok: false, error: 'invalid_recommended_reason' }
    if (value.recommended_action !== undefined || !r) value.recommended_reason = r || null
  }
  if (value.recommended_action !== undefined && value.recommended_reason === undefined) value.recommended_reason = null
  // Approval keys: `step_up` marks the item (or a comment's buttons) as
  // needing a signed tap; `subject` is the flat string map shown with it.
  // A subject needs step_up on: absent in a partial write, the caller checks
  // it against what is stored.
  if (fields.step_up !== undefined) {
    if (typeof fields.step_up !== 'boolean') return { ok: false }
    value.step_up = fields.step_up
  }
  if (fields.subject !== undefined) {
    if (!validSubject(fields.subject)) return { ok: false, error: 'invalid_subject' }
    if (fields.step_up === false || (fields.step_up === undefined && !partial)) return { ok: false, error: 'invalid_subject' }
    value.subject = fields.subject
  }
  const att = validateAttachments(fields.attachments, { allowTranscript })
  if (!att.ok) return att.error ? { ok: false, error: att.error, max: ATTACHMENTS_MAX } : { ok: false }
  if (fields.attachments !== undefined) value.attachments = att.value
  return { ok: true, value }
}

// A write that offers no buttons (a contributor's, a tap) recommends none:
// the 400 body the owner's own route gives for the recommendation it sent
// ({error} plus `max` for an over-long reason), or null when it sent none.
export function recommendationRefused(body) {
  const v = validateItemFields({ recommended_action: body?.recommended_action, recommended_reason: body?.recommended_reason }, { partial: true })
  if (!v.ok) return { error: v.error, ...(v.max !== undefined && { max: v.max }) }
  return v.value.recommended_action ? { error: 'invalid_recommended_action' } : null
}

const parseJson = (s, fallback) => { try { return JSON.parse(s) } catch { return fallback } }

// Every label the latest answer picked: the stored list for a multi-select
// answer, else the one-tap label as a list of one, else [].
function chosenActionsOf(row) {
  const list = row.chosen_actions == null ? null : parseJson(row.chosen_actions, null)
  if (Array.isArray(list) && list.length) return list.filter((a) => typeof a === 'string')
  return row.chosen_action == null ? [] : [row.chosen_action]
}

// The labels a multi-select answer picked, from a tap comment's meta: null
// on every other comment.
const selectedOf = (m) => (Array.isArray(m?.selected) && m.selected.every((a) => typeof a === 'string') ? m.selected : null)

// What to store for a write that asked for step_up: only an owner with an
// active approval key can have one, so for anyone else the item stays
// ordinary and the caller says `step_up_ignored`.
export function resolveStepUp(db, ownerUserId, { step_up: stepUp, subject }) {
  if (stepUp !== true) return { stepUp: false, subject: null, ignored: false }
  if (!hasActiveKey(db, ownerUserId)) return { stepUp: false, subject: null, ignored: true }
  return { stepUp: true, subject: subject ?? null, ignored: false }
}

// A project offer waiting on a journal with project sharing switched off can
// only be declined, so its card offers nothing else.
const PROJECT_OFFER = /^[^*\n]* wants to share the whole project “/
const offeredActions = (row, actions) =>
  row.consent === 'share' && !projectSharingEnabled() && PROJECT_OFFER.test(row.body ?? '')
    ? actions.filter((action) => action === 'Decline') : actions

// `idem_key` is an internal column (same stance as toEventShape in
// journal.js): the caller sent the key, so handing it back tells it nothing,
// and echoing another device's key would be a small leak.
// No `now` parameter: this is mapped over row arrays (`rows.map(rowToItem)`),
// where a second positional argument would be the row's index.
export function rowToItem(row) {
  if (!row) return null
  const {
    labels, links, attachments, actions, retired, actions_version: _actionsVersion, idem_key: _idemKey,
    turn_requested_at: turnRequestedAt, turn_request_comment_id: _turnRequestCommentId, owner_session_state: sessionState,
    owner_turn_started_at: turnStartedAt, owner_turn_ended_at: turnEndedAt,
    // Internal: where a contributor's replies go (src/contribute.js), never
    // on the wire — least of all to the owner.
    contributor_user_id: _contributorUserId, contributor_convo_id: _contributorConvoId, contributor_grant_id: _contributorGrantId,
    contributor_name: contributorName, contributor_via: contributorVia,
    // Internal: the item's `source` is derived from the filer
    // (integration-text.js), which reads it from INTEGRATION_META.
    filed_by_device_id: filedBy, pending_owner: _pendingOwner,
    ...rest
  } = row
  const out = {
    ...rest,
    labels: parseJson(labels, []),
    links: parseJson(links, []),
    attachments: parseJson(attachments ?? '[]', []),
    actions: offeredActions(rest, parseJson(actions ?? '[]', [])),
    ...(retired ? { retired: true } : {}),
    chosen_action: rest.chosen_action ?? null,
    multi_select: !!rest.multi_select,
    chosen_actions: chosenActionsOf(rest),
    // Owner-only (see db.js): never on another person's wire, so a row
    // that reaches one is always false there.
    private: !!rest.private,
    step_up: !!rest.step_up,
    subject: rest.subject == null ? null : parseJson(rest.subject, null),
  }
  // Filed by another person, a contributor to the item's mission: who, in
  // words. Absent on every other item, so their shape is unchanged.
  if (contributorName) out.contributor = { name: contributorName, via: contributorVia ?? 'agent' }
  if ('handover' in out) out.handover = out.handover == null ? null : parseJson(out.handover, null)
  if ('comment_count' in out) out.comment_count = Number(out.comment_count)
  if ('has_image' in out) out.has_image = !!out.has_image
  // Only a decorated row knows its owning conversation's state.
  if ('owner_session_state' in row) out.working = itemWorking({ sessionState, turnStartedAt, turnEndedAt, turnRequestedAt })
  // Only a row that selected the filer can be shaped; shapeItem refuses any other.
  if ('filed_by_device_id' in row) out[INTEGRATION_META] = { filedBy: filedBy ?? null, userId: rest.user_id ?? null }
  return out
}

// How long an ask may sit `queued` with no turn starting before the item
// stops saying so: long enough for a sleeping box to be started and its
// session resumed, short enough that an ask nobody will pick up (the box is
// gone, the session is stalled) does not look alive for long.
export const WORKING_QUEUED_TTL_MS = 10 * 60 * 1000
// An ask that landed while a turn was in flight is delivered when that turn
// ends, as the next turn. Between the two the session reads idle for a
// moment; `queued` covers the gap for this long after the turn end, and no
// longer — the reply may equally have been taken into the turn that ended.
export const WORKING_HANDOFF_GRACE_MS = 15 * 1000

// An item's `working` block: is the session that owns it busy? What an item
// thread shows a working indicator from, the way a chat does from its own
// conversation's state. Pure, so the rule is testable without a clock.
//   running — the owning conversation is mid-turn (session_state 'running')
//             on a turn that started at or after the user's last ask on the
//             item, or the item has no ask: the agent may be on this item or
//             on something else.
//   queued  — the user said something on the item that reaches the agent as a
//             turn (turnRequestedAt), and no turn has started since: the box
//             is being woken, the session resumed, or the reply is waiting
//             behind the turn in flight. That last case is `behind_turn:
//             true`: the session is running, but on a turn that started
//             before the ask, so the ask is not in it. It has no `until`
//             while that turn runs (a long turn keeps it waiting), and is
//             never `running`, which would read as the agent working on it.
// `since` is when that state began (null when unknown); `until` is when a
// queued state lapses if nothing else happens — a client drops the indicator
// then without asking again. null = nothing to show.
export function itemWorking({ sessionState, turnStartedAt, turnEndedAt, turnRequestedAt }, now = Date.now()) {
  if (sessionState == null) return null
  if (sessionState === 'running') {
    if (turnRequestedAt != null && turnStartedAt != null && turnRequestedAt > turnStartedAt) {
      return { state: 'queued', since: turnRequestedAt, until: null, behind_turn: true }
    }
    return { state: 'running', since: turnStartedAt ?? null, until: null }
  }
  if (turnRequestedAt == null) return null
  if (turnStartedAt != null && turnStartedAt > turnRequestedAt) return null
  let until = turnRequestedAt + WORKING_QUEUED_TTL_MS
  if (turnEndedAt != null && turnEndedAt >= turnRequestedAt) until = Math.min(until, turnEndedAt + WORKING_HANDOFF_GRACE_MS)
  return now < until ? { state: 'queued', since: turnRequestedAt, until } : null
}

// Record that the user just asked the item's session for a turn, and answer
// with the item's `working` as it now stands. Called from the one place that
// decides a write wakes the agent (items-http.js emitMarker), so "queued"
// means exactly "a turn is on its way".
export function requestTurn(db, itemId, now = Date.now(), commentId = null) {
  db.prepare('UPDATE items SET turn_requested_at=?, turn_request_comment_id=? WHERE id=?').run(now, commentId, itemId)
  const row = db.prepare(`SELECT i.turn_requested_at, ${WORKING_DECORATE} FROM items i WHERE i.id=?`).get(itemId)
  if (!row) return null
  return itemWorking({
    sessionState: row.owner_session_state, turnStartedAt: row.owner_turn_started_at,
    turnEndedAt: row.owner_turn_ended_at, turnRequestedAt: row.turn_requested_at,
  }, now)
}

// The owning session took the user's reply or tap on the item into the turn
// it is running (a bridge that steers item replies mid-turn), so the ask no
// longer waits behind that turn: clear its stamp and the item reads `running`.
// Guarded so it can only ever clear the ask it was told about:
//   - the item is the user's, owned by `convoId`, and that conversation is
//     this agent device's and is mid-turn;
//   - the item's current ask was made by `commentId` itself. Any later write
//     that asks for a turn (another reply, a close, a contributor's comment)
//     replaces it, and keeps its own wait.
// Returns true when the stamp was cleared.
export function takeTurnRequest(db, { userId, deviceId, convoId, itemId, commentId }) {
  const r = db.prepare(`UPDATE items SET turn_requested_at=NULL, turn_request_comment_id=NULL
    WHERE id=? AND user_id=? AND origin_convo_id=? AND turn_requested_at IS NOT NULL AND turn_request_comment_id=?
      AND EXISTS (SELECT 1 FROM conversations cv WHERE cv.id=items.origin_convo_id AND cv.owner_user_id=items.user_id
        AND cv.agent_device_id=? AND cv.session_state='running')`)
    .run(itemId, userId, convoId, commentId, deviceId)
  return r.changes > 0
}

// Same internal-column strip as rowToItem, plus `user_id`: every comment
// route is already scoped to the caller's own user, so the field is noise.
// `action` lifts meta.action (the label of the action button the user tapped)
// to the top level, null on every other comment; `reply_to` lifts
// meta.reply_to (the id of the comment whose button it was), null when the
// tap answered the item's own buttons. `actions` / `chosen_action` are the
// buttons this comment itself offers and the user's latest tap on them
// (2026-10-04 comment-actions contract): [] / null on every other comment.
// `device_name` / `convo_id` / `convo_title` say who wrote an agent's comment:
// the box, and the conversation (session) on it when the bridge named one.
// All null on a user's comment, on the journal's own lines, and wherever the
// reader may not learn them (hidePrivateAuthors, listSharedComments).
export function rowToComment(row) {
  if (!row) return null
  const { attachments, meta, actions, retired, item_actions_version: _itemActionsVersion, idem_key: _idemKey, user_id: commentUserId, withdrawn_at: withdrawnAt, step_up: stepUp, subject, approval, source_device_id: sourceDevice, ...rest } = row
  const agent = rest.author === 'agent'
  rest.device_name = agent ? rest.device_name ?? null : null
  rest.convo_id = agent ? rest.convo_id ?? null : null
  rest.convo_title = agent ? rest.convo_title ?? null : null
  const m = meta == null ? null : parseJson(meta, null)
  const action = typeof m?.action === 'string' ? m.action : null
  const replyTo = typeof m?.reply_to === 'string' ? m.reply_to : null
  // `attribution`: who wrote a comment that came from another person, in
  // words — a hand-over copy (src/handover.js) carries "alice" or "alice's
  // agent". Absent on every comment written in this log, so the shape
  // every client already decodes is unchanged.
  const attribution = typeof m?.attribution === 'string' ? { attribution: m.attribution } : {}
  // `contributor` {name, via}: written by a contributor to the item's
  // mission (src/contribute.js). Absent otherwise, like attribution.
  if (m?.contributor && typeof m.contributor.name === 'string') attribution.contributor = { name: m.contributor.name, via: m.contributor.via === 'user' ? 'user' : 'agent' }
  // `withdrawn_at`: when the user cancelled this reply before it reached the
  // agent (src/withdrawn-comments.js). Absent on every other comment, like
  // attribution.
  if (withdrawnAt != null) attribution.withdrawn_at = withdrawnAt
  // `replaces`: the withdrawn reply this one is the edited version of
  // (addComment). Absent on every other comment, like attribution.
  if (typeof m?.replaces === 'string') attribution.replaces = m.replaces
  return {
    ...rest, attachments: parseJson(attachments, []), meta: m, action, selected: selectedOf(m), reply_to: replyTo, ...attribution,
    actions: parseJson(actions ?? '[]', []), ...(retired ? { retired: true } : {}), chosen_action: rest.chosen_action ?? null,
    multi_select: !!rest.multi_select, chosen_actions: chosenActionsOf(rest),
    step_up: !!stepUp, subject: subject == null ? null : parseJson(subject, null),
    approval: approval == null ? null : parseJson(approval, null),
    // Whose text the comment carries, for integration-text.js; never on the
    // wire. Only a row that selected it can be shaped.
    ...('source_device_id' in row && { [INTEGRATION_META]: { sourceDevice: sourceDevice ?? null, userId: commentUserId ?? null } }),
  }
}

// Default `awaiting` per kind at creation (spec: Semantics). Also the value
// a reopen restores.
export function defaultAwaiting(kind) {
  if (kind === 'question' || kind === 'notice') return 'user'
  if (kind === 'task') return 'agent'
  return null
}

// ...but WHO filed it matters at creation time: the kind defaults above
// describe an AGENT-filed item (an agent's question is a question *for* the
// user). A user filing a question is asking the agent, and a user filing a
// task is asking for work — both start `awaiting:'agent'`. A decision
// records something already settled and awaits nobody either way.
export function createDefaultAwaiting(kind, createdBy) {
  if (createdBy === 'user') return kind === 'decision' ? null : 'agent'
  return defaultAwaiting(kind)
}

// Mirrors journal.js's user_seq counter idiom: one statement, atomic even
// under concurrent callers on the same connection.
export function nextNum(db, userId) {
  return db.prepare(
    'INSERT INTO item_counters(user_id, next_num) VALUES(?, 2) ON CONFLICT(user_id) DO UPDATE SET next_num = next_num + 1 RETURNING next_num - 1 AS num'
  ).get(userId).num
}

function rankBounds(db, userId) {
  return db.prepare("SELECT MIN(rank) AS lo, MAX(rank) AS hi FROM items WHERE user_id=? AND state='open'").get(userId)
}

function openRankOf(db, userId, id) {
  const r = db.prepare("SELECT rank FROM items WHERE id=? AND user_id=? AND state='open'").get(id, userId)
  return r ? r.rank : null
}

// Renormalise every open item of the user to 1024·n in rank order. Called
// only when a midpoint would land within RANK_EPSILON of a neighbour.
export function renormaliseRanks(db, userId) {
  const rows = db.prepare("SELECT id FROM items WHERE user_id=? AND state='open' ORDER BY rank ASC, num ASC").all(userId)
  const upd = db.prepare('UPDATE items SET rank=? WHERE id=?')
  rows.forEach((r, i) => upd.run(RANK_GAP * (i + 1), r.id))
}

// Resolves a target rank from {position, after, before}. Throws
// Error('bad_after_before') when a named neighbour is not one of the user's
// OPEN items, when after/before name the same item, or when they're
// inverted (before ranked at-or-below after — renormalising can't fix a
// structural inversion, only a tight gap, so this must fail fast rather
// than loop). `excludeId` keeps a reorder from using itself as a neighbour.
export function resolveRank(db, userId, { position, after, before, excludeId = null }) {
  const bounds = rankBounds(db, userId)
  if (after == null && before == null) {
    if (position === 'top') return bounds.lo == null ? RANK_GAP : bounds.lo - RANK_GAP
    return bounds.hi == null ? RANK_GAP : bounds.hi + RANK_GAP
  }
  if (after != null && before != null && after === before) throw new Error('bad_after_before')

  const computeBounds = () => {
    let lo = null, hi = null
    if (after != null) {
      if (after === excludeId) throw new Error('bad_after_before')
      lo = openRankOf(db, userId, after)
      if (lo == null) throw new Error('bad_after_before')
    }
    if (before != null) {
      if (before === excludeId) throw new Error('bad_after_before')
      hi = openRankOf(db, userId, before)
      if (hi == null) throw new Error('bad_after_before')
    }
    if (lo == null) {
      // "before X" only: sit between X's predecessor and X.
      const prev = db.prepare("SELECT MAX(rank) AS r FROM items WHERE user_id=? AND state='open' AND rank < ? AND id<>?").get(userId, hi, excludeId ?? '').r
      lo = prev == null ? hi - RANK_GAP * 2 : prev
    }
    if (hi == null) {
      const next = db.prepare("SELECT MIN(rank) AS r FROM items WHERE user_id=? AND state='open' AND rank > ? AND id<>?").get(userId, lo, excludeId ?? '').r
      hi = next == null ? lo + RANK_GAP * 2 : next
    }
    return { lo, hi }
  }

  let { lo, hi } = computeBounds()
  if (hi <= lo) throw new Error('bad_after_before')
  if (hi - lo < RANK_EPSILON) {
    // A genuine but too-tight gap: renormalise once (spreads every open
    // item back to 1024·n, preserving order) and recompute directly — no
    // recursion, so this can fire at most once per call no matter how many
    // items are open.
    renormaliseRanks(db, userId)
    ;({ lo, hi } = computeBounds())
    if (hi <= lo) throw new Error('bad_after_before')
  }
  return (lo + hi) / 2
}

export function createItem(db, {
  userId, kind, title, body = '', labels = [], links = [], attachments = [], actions = [], multiSelect = false, recommendedAction = null, recommendedReason = null, stepUp = false, subject = null, awaiting, position, after, before,
  originConvoId, originDeviceId, createdBy, supersedes = null, idemKey = null, consent = null, isPrivate = false, inheritMission = true, now = Date.now(),
}) {
  return db.transaction(() => {
    if (idemKey) {
      const dup = db.prepare('SELECT * FROM items WHERE user_id=? AND idem_key=?').get(userId, idemKey)
      if (dup) return { item: getItem(db, userId, dup.id), duplicate: true }
    }
    if (supersedes != null) {
      const sup = db.prepare('SELECT 1 FROM items WHERE id=? AND user_id=?').get(supersedes, userId)
      if (!sup) throw new Error('bad_supersedes')
    }
    // The route has already refused any other list on a notice.
    if (kind === 'notice') { actions = NOTICE_ACTIONS; multiSelect = false }
    if (!actions.length) multiSelect = false
    // A recommendation names one of the buttons this item offers (the route
    // has refused any other); none on a notice or a multi-select question.
    if (kind === 'notice' || multiSelect || !recommendedAction || !actions.includes(recommendedAction)) { recommendedAction = null; recommendedReason = null }
    const rank = resolveRank(db, userId, { position, after, before })
    const id = newId('it')
    const num = nextNum(db, userId)
    // A notice is something for the user to read: it always awaits them,
    // whatever the caller passed (an agent that filed one awaiting itself
    // hid it from For you).
    const aw = kind === 'notice' ? 'user' : (awaiting === undefined ? createDefaultAwaiting(kind, createdBy) : awaiting)
    // `inheritMission: false`: the item stays off every mission whatever its
    // conversation is on (an integration's filings, src/integration-api.js).
    const missionId = inheritMission ? (db.prepare('SELECT mission_id FROM conversations WHERE id=?').get(originConvoId)?.mission_id ?? null) : null
    try {
      db.prepare(`INSERT INTO items(id,user_id,num,kind,state,resolution,awaiting,rank,title,body,labels,links,supersedes,
        origin_convo_id,origin_device_id,created_by,idem_key,created_at,updated_at,mission_id,consent,actions,private,step_up,subject,multi_select,filed_by_device_id,recommended_action,recommended_reason)
        VALUES(?,?,?,?,'open',NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, userId, num, kind, aw, rank, title, body, JSON.stringify(labels), JSON.stringify(links), supersedes,
          originConvoId, originDeviceId, createdBy, idemKey, now, now, missionId, consent, JSON.stringify(actions), isPrivate ? 1 : 0, stepUp ? 1 : 0, stepUp && subject ? JSON.stringify(subject) : null, multiSelect ? 1 : 0,
          // The filing device: it stays when a handover moves the owner.
          // Device 0 (the journal's own items) is no device.
          originDeviceId || null, recommendedAction, recommendedReason ?? null)
    } catch (err) {
      // A racing writer on another connection committed the same
      // (user_id, idem_key) between our lookup above and this INSERT. That
      // is precisely the case the key exists to handle, so hand back their
      // row rather than surfacing a raw constraint error as a 500. (The
      // `num` this call minted is spent — a gap in the user's numbering is
      // a fair price for never double-filing an item.) Any other unique
      // violation is a real bug and still throws.
      if (idemKey && err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        const dup = db.prepare('SELECT id FROM items WHERE user_id=? AND idem_key=?').get(userId, idemKey)
        if (dup) return { item: getItem(db, userId, dup.id), duplicate: true }
      }
      throw err
    }
    let bodyCommentId = null
    if (attachments.length) {
      // Item-body attachments ride on a synthetic first comment of kind
      // 'status' with meta.role='body' so the thread has one place for
      // blob refs; rowToItem exposes them as item.attachments via listItems'
      // decoration query. Simpler than a fourth table.
      bodyCommentId = newId('ic')
      db.prepare(`INSERT INTO item_comments(id,item_id,user_id,author,device_id,kind,body,attachments,meta,created_at)
        VALUES(?,?,?,?,?,'status','',?,?,?)`)
        .run(bodyCommentId, id, userId, createdBy, originDeviceId, JSON.stringify(withImageDims(db, attachments)), JSON.stringify({ role: 'body' }), now)
    }
    // `bodyComment`: the synthetic row above, so the caller can queue its
    // voice notes for transcription exactly like a comment's (null without
    // attachments, and on a duplicate — a replay queues nothing).
    const bodyComment = bodyCommentId ? commentById(db, bodyCommentId) : null
    return { item: getItem(db, userId, id), bodyComment, duplicate: false }
  })()
}

// The owning conversation's state, for `working` (itemWorking). Same-user
// guard as origin_convo_title below: a stale id reused by another user
// discloses nothing. rowToItem folds these into `working` and drops them.
const WORKING_DECORATE = `
  (SELECT cv.session_state FROM conversations cv WHERE cv.id = i.origin_convo_id AND cv.owner_user_id = i.user_id) AS owner_session_state,
  (SELECT cv.turn_started_at FROM conversations cv WHERE cv.id = i.origin_convo_id AND cv.owner_user_id = i.user_id) AS owner_turn_started_at,
  (SELECT cv.turn_ended_at FROM conversations cv WHERE cv.id = i.origin_convo_id AND cv.owner_user_id = i.user_id) AS owner_turn_ended_at`

// When the user last acted on item `i` (see last_user_input_at below).
const LAST_USER_INPUT = `COALESCE((SELECT MAX(created_at) FROM item_comments c WHERE c.item_id = i.id AND c.author='user'),
    CASE WHEN i.created_by='user' THEN i.created_at END)`

// For you's Done view (state='done'): closed items, and open ones the user
// has answered that no longer wait on them (a question they tapped Go on,
// still open until its agent closes it). Without the open ones, an item the
// user has just acted on was in neither Needs you nor Done. Only an agent's
// item counts while open: one the user filed is work they handed out, not
// something they answered.
const DONE_VIEW = `(i.state = 'closed' OR (i.created_by = 'agent' AND i.awaiting IS NOT 'user' AND ${LAST_USER_INPUT} IS NOT NULL))`

// sort='acted': the user's own last action first, falling back to the close
// time, then the last update — so whatever they just tapped, answered or
// closed tops the list, however long its agent takes to close it.
const ACTED_AT = `COALESCE(${LAST_USER_INPUT}, i.closed_at, i.updated_at)`

// The device that filed item `i`: the writer of its first post, kept in
// filed_by_device_id when the item is filed (db.js addIntegrations backfills
// older items). A handover (src/item-handover.js) moves origin_device_id to
// the new owner and leaves it alone.
const FILER_DEVICE = 'i.filed_by_device_id'

const DECORATE = `${WORKING_DECORATE},
  -- device_name: the box whose session filed an agent's item, as a comment's
  -- device_name names the box that wrote it, so the item's own post is headed
  -- the same way. NULL on the user's items, a contributor's (they name
  -- themselves), when the device is gone, and when a private box filed into a
  -- conversation that is not private-owned: an ordinary agent can read that
  -- item, and a private box's name never crosses to one (privacy.js).
  (SELECT d.name FROM devices d WHERE i.created_by = 'agent' AND i.contributor_name IS NULL
     AND d.id = ${FILER_DEVICE} AND d.user_id = i.user_id AND d.kind = 'agent'
     AND (NOT EXISTS (SELECT 1 FROM private_devices pd WHERE pd.id = d.id)
          OR EXISTS (SELECT 1 FROM conversations oc JOIN private_devices od ON od.id = oc.agent_device_id
                     WHERE oc.id = i.origin_convo_id))) AS device_name,
  (SELECT COUNT(*) FROM item_comments c WHERE c.item_id = i.id AND c.kind='comment') AS comment_count,
  (SELECT MAX(created_at) FROM item_comments c WHERE c.item_id = i.id AND c.kind='comment') AS last_comment_at,
  -- When the user last acted on the item: their latest comment, action tap,
  -- close or reopen (every one is an item_comments row with author 'user'),
  -- else the filing time of an item they filed themselves. NULL for an item
  -- only agents have touched. Lets a client order closed items by the
  -- user's own last input rather than by when an agent closed them. Every
  -- one of those writes also bumps updated_at, so a since delta carries it.
  ${LAST_USER_INPUT} AS last_user_input_at,
  (SELECT COALESCE(attachments,'[]') FROM item_comments c WHERE c.item_id = i.id AND c.kind='status' AND c.meta LIKE '%"role":"body"%' LIMIT 1) AS attachments,
  EXISTS(SELECT 1 FROM item_comments c WHERE c.item_id = i.id AND c.attachments LIKE '%"mime":"image/%') AS has_image,
  (SELECT num FROM missions m WHERE m.id = i.mission_id) AS mission_num,
  -- Title of the origin conversation, so a client can label an item's
  -- provenance ("this session" / "from <that conversation>") without a second
  -- fetch. NULL when the conversation is untitled ('' is the column default)
  -- or its row is gone, so clients have one "no title" sentinel.
  --   owner_user_id = i.user_id: conversation ids are a global PK, so an
  -- orphaned origin_convo_id reused by a different user must not disclose
  -- that user's title.
  --   substr(...,1,200): the title repeats on every row of a page (up to 500)
  -- and on every item in an {item} response; bound it so one oversized title
  -- can't amplify a response.
  (SELECT NULLIF(substr(cv.title, 1, 200), '') FROM conversations cv
     WHERE cv.id = i.origin_convo_id AND cv.owner_user_id = i.user_id) AS origin_convo_title,
  -- Item handover (src/item-handover.js): the offer waiting on the user or on
  -- the target session, if any — enough for an app to say "Offered to …"
  -- and for an agent to see it without a second fetch. Same title bound and
  -- same-user guard as origin_convo_title.
  (SELECT json_object('id', h.id, 'state', h.state, 'from_convo_id', h.from_convo_id, 'to_convo_id', h.to_convo_id,
       'to_convo_title', (SELECT NULLIF(substr(tc.title, 1, 200), '') FROM conversations tc WHERE tc.id = h.to_convo_id AND tc.owner_user_id = h.user_id),
       'note', h.note, 'created_at', h.created_at, 'expires_at', h.expires_at)
     FROM item_handovers h WHERE h.item_id = i.id AND h.state IN ('awaiting_user','offered')) AS handover
`

export function getItem(db, userId, idOrNum) {
  let row
  if (typeof idOrNum === 'string' && idOrNum.startsWith('it_')) {
    row = db.prepare(`SELECT i.*, ${DECORATE} FROM items i WHERE i.id=? AND i.user_id=?`).get(idOrNum, userId)
  } else {
    const n = Number(String(idOrNum).replace(/^#/, ''))
    if (!Number.isInteger(n) || n < 1) return null
    row = db.prepare(`SELECT i.*, ${DECORATE} FROM items i WHERE i.num=? AND i.user_id=?`).get(n, userId)
  }
  return rowToItem(row)
}

// Every comment read goes through this SELECT so the author's names ride on
// the row. Same-user guards and the title bound as ITEM_DECOR's
// origin_convo_title: a stale id reused by another user discloses nothing.
const COMMENT_SELECT = `SELECT c.*,
  (SELECT d.name FROM devices d WHERE d.id = c.device_id AND d.user_id = c.user_id AND d.kind = 'agent') AS device_name,
  (SELECT NULLIF(substr(cv.title, 1, 200), '') FROM conversations cv
     WHERE cv.id = c.convo_id AND cv.owner_user_id = c.user_id) AS convo_title
  FROM item_comments c`
const commentById = (db, id) => rowToComment(db.prepare(`${COMMENT_SELECT} WHERE c.id=?`).get(id))
export const getComment = commentById

// An ordinary agent may not learn a private box's name or its conversations
// (privacy.js): to it, a private box's comment has an author it cannot name.
// The conversation is sieved on its own as well: a public box that has
// joined a private box's conversation may name it on its comment, and that
// conversation's id and title are no more an ordinary agent's to read than
// the items filed in it. The public box's own name still shows.
export function hidePrivateAuthors(db, comments) {
  const privDevice = new Map()
  const privConvo = new Map()
  const memo = (map, key, probe) => { if (!map.has(key)) map.set(key, probe(key)); return map.get(key) }
  const hostIsPrivate = db.prepare(`SELECT 1 FROM conversations c JOIN private_devices d ON d.id = c.agent_device_id
    WHERE c.id = ?`)
  return comments.map((c) => {
    if (c.device_name == null && c.convo_id == null) return c
    if (memo(privDevice, c.device_id, (id) => isPrivateDevice(db, id))) return { ...c, device_name: null, convo_id: null, convo_title: null }
    if (c.convo_id != null && memo(privConvo, c.convo_id, (id) => !!hostIsPrivate.get(id))) return { ...c, convo_id: null, convo_title: null }
    return c
  })
}

export function listComments(db, itemId) {
  // rowid (not id) as the tiebreaker: id is random hex, so two rows written
  // in the same millisecond (e.g. a comment immediately followed by a
  // close's status row) would otherwise come back in nondeterministic
  // order. rowid reflects actual insertion order for this ordinary table.
  return db.prepare(`${COMMENT_SELECT} WHERE c.item_id=? AND NOT (c.kind='status' AND c.meta LIKE '%"role":"body"%') ORDER BY c.created_at ASC, c.rowid ASC`)
    .all(itemId).map(rowToComment)
}

// Cursor = base64url of JSON [sortKey, num]; opaque to callers.
export const encCursor = (a) => Buffer.from(JSON.stringify(a)).toString('base64url')
export const decCursor = (s) => { try { const v = JSON.parse(Buffer.from(String(s), 'base64url').toString()); return Array.isArray(v) && v.length === 2 ? v : null } catch { return null } }

export function listItems(db, userId, {
  convoId = null, kind = null, state = null, awaiting = null, label = null, sort = 'rank', since = null,
  limit = 100, cursor = null, excludePrivateOwned = false, excludeConsent = false, reader = null, docShare = false,
} = {}) {
  // Default 100, max 500 (spec: listItems). Coerce first — an unclamped
  // string limit went straight into a SQL LIMIT via bind param concatenation
  // and could exceed the page cap or bind a non-numeric value.
  limit = Math.min(Math.max(Number(limit) || 100, 1), 500)
  const where = ['i.user_id = ?']
  const args = [userId]
  if (convoId != null) { where.push('i.origin_convo_id = ?'); args.push(convoId) }
  // An array is "any of these" — how an app that predates notices still
  // finds them under kind=task (items-http.js handleList).
  if (Array.isArray(kind)) { where.push(`i.kind IN (${kind.map(() => '?').join(',')})`); args.push(...kind) }
  else if (kind != null) { where.push('i.kind = ?'); args.push(kind) }
  if (state === 'done') where.push(DONE_VIEW)
  else if (state != null) { where.push('i.state = ?'); args.push(state) }
  if (awaiting != null) { where.push('i.awaiting = ?'); args.push(awaiting) }
  if (label != null) { where.push('EXISTS (SELECT 1 FROM json_each(i.labels) WHERE value = ?)'); args.push(label) }
  if (since != null) { where.push('i.updated_at >= ?'); args.push(since) }
  if (excludePrivateOwned) {
    // Same shape as searchMessages' excludePrivateOwned (src/search.js): an
    // item filed against a conversation owned by a private device is
    // invisible to an ordinary agent caller. NULL-owner conversations are
    // never private-owned.
    where.push(`NOT EXISTS (SELECT 1 FROM conversations cv JOIN private_devices d ON d.id = cv.agent_device_id
      WHERE cv.id = i.origin_convo_id)`)
  }
  if (excludeConsent) where.push('i.consent IS NULL') // the user's alone (isConsentMirror)
  else where.push(docShare
    ? `(i.consent IS NOT 'doc_share' OR (i.state='open' AND ${LIVE_DOC_CARD}))`
    : "i.consent IS NOT 'doc_share'")
  where.push("i.consent IS NOT 'doc_google_feedback'")
  if (!googleShareCovers(db, userId)) where.push("i.consent IS NOT 'doc_google_share_ask'")
  // `reader`: the caller (integration-text.js). An item an agent may not
  // see is left out here, before LIMIT and the cursor, so it never takes a
  // page slot the shaper would then empty.
  if (reader) where.push(`1 ${feedSieveSql(reader)}`)
  const cur = cursor ? decCursor(cursor) : null
  if (cursor && !cur) return { badCursor: true }
  if (sort === 'acted') {
    if (cur) { where.push(`(${ACTED_AT} < ? OR (${ACTED_AT} = ? AND i.num < ?))`); args.push(cur[0], cur[0], cur[1]) }
    // The page is picked on the bare rows first: decorating every candidate
    // before the sort would run DECORATE's subqueries over the user's whole
    // history (thousands of closed items) for one page.
    const rows = db.prepare(`SELECT i.*, ${DECORATE}, p.acted_at FROM
      (SELECT i.id, i.num, ${ACTED_AT} AS acted_at FROM items i WHERE ${where.join(' AND ')}
        ORDER BY acted_at DESC, i.num DESC LIMIT ?) p
      JOIN items i ON i.id = p.id ORDER BY p.acted_at DESC, p.num DESC`).all(...args, limit + 1)
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    const next_cursor = rows.length > limit && last ? encCursor([last.acted_at, last.num]) : null
    return { items: page.map(({ acted_at: _, ...row }) => rowToItem(row)), next_cursor }
  }
  let order
  if (sort === 'updated') {
    order = 'i.updated_at DESC, i.num DESC'
    if (cur) { where.push('(i.updated_at < ? OR (i.updated_at = ? AND i.num < ?))'); args.push(cur[0], cur[0], cur[1]) }
  } else {
    order = 'i.rank ASC, i.num ASC'
    if (cur) { where.push('(i.rank > ? OR (i.rank = ? AND i.num > ?))'); args.push(cur[0], cur[0], cur[1]) }
  }
  const rows = db.prepare(`SELECT i.*, ${DECORATE} FROM items i WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`)
    .all(...args, limit + 1)
  const page = rows.slice(0, limit).map(rowToItem)
  const last = page[page.length - 1]
  const next_cursor = rows.length > limit && last
    ? encCursor([sort === 'updated' ? last.updated_at : last.rank, last.num])
    : null
  return { items: page, next_cursor }
}

// Cross-user read (spec 2026-09-23 tracker web/teams, "Reads that widen").
// Rows whose origin conversation passes the shared rule for @viewer, never
// the viewer's own. Ordered newest-updated first; the cursor is
// [updated_at, id] — item ids are random, so unlike `num` they are unique
// across users.
// The thread counts another person sees: without what an agent on a private
// box wrote, which listSharedComments drops from the thread itself.
const SHARED_COMMENT = `FROM item_comments c WHERE c.item_id = i.id AND c.kind='comment'
    AND NOT (c.author = 'agent' AND EXISTS (SELECT 1 FROM private_devices pd WHERE pd.id = c.device_id))`
const OWNER_DECORATE = `
  cv.repo AS repo,
  (SELECT COUNT(*) ${SHARED_COMMENT}) AS shared_comment_count,
  (SELECT MAX(c.created_at) ${SHARED_COMMENT}) AS shared_last_comment_at,
  json_object('user_id', u.id, 'name', u.name, 'github_login', ga.login) AS owner_json`

// The grant rule for an item (spec 2026-10-02 matron-to-matron sharing): it
// sits on a mission granted to @viewer, is not a consent mirror (callers add
// i.consent IS NULL), is not owner-only (`private`, db.js), and was not
// filed from a private box — the same sieve the grantee's mission view
// applies (missions.js grantedMissionDetail).
const GRANTED_ITEM = `(i.mission_id IS NOT NULL AND i.private = 0 AND EXISTS (
    SELECT 1 FROM missions m WHERE m.id = i.mission_id AND m.user_id = i.user_id
      AND NOT EXISTS (SELECT 1 FROM conversations mo JOIN private_devices md ON md.id = mo.agent_device_id
                      WHERE mo.id = m.origin_convo_id)
      AND ${grantedMissionSql('m')})
  AND NOT EXISTS (SELECT 1 FROM conversations pc JOIN private_devices pd ON pd.id = pc.agent_device_id
                  WHERE pc.id = i.origin_convo_id))`
// LEFT JOIN: a granted item is readable even when its origin conversation's
// row is gone; the org rule (which needs the row) is false for it either way.
const SHARED_OR_GRANTED_FROM = `FROM items i
  LEFT JOIN conversations cv ON cv.id = i.origin_convo_id
  JOIN users u ON u.id = i.user_id
  LEFT JOIN github_accounts ga ON ga.user_id = i.user_id`
// An item an integration filed never reaches an org peer: the org rule
// leaves it out, while a grant still shows it (integration-text.js
// notIntegrationFiledSql, inlined: this runs at module load, before that
// module is ready when it is the one imported first).
const ORG_SHARED = `(cv.id IS NOT NULL AND ${sharedConvoSql('cv')}
  AND NOT EXISTS (SELECT 1 FROM devices ifd WHERE ifd.id = i.filed_by_device_id AND ifd.kind = 'integration'))`

// `org_shared` 0 = the row is readable through a grant alone: nothing that
// names a conversation, a device or a repo crosses, and the action buttons
// (the owner's to tap) are not offered. '' and 0 rather than null for the
// two origin fields the apps' item model requires.
function rowToSharedItem(row) {
  if (!row) return null
  const { owner_json: ownerJson, org_shared: orgShared, shared_comment_count: count, shared_last_comment_at: lastAt, ...rest } = row
  const item = rowToItem({ ...rest, comment_count: count, last_comment_at: lastAt })
  item.owner = parseJson(ownerJson, null)
  // Item handover (src/item-handover.js) names conversations that need not
  // pass the sharing rule themselves, and the filing box is the user's own:
  // never shown to another person (listSharedComments drops a comment's).
  Object.assign(item, { filed_convo_id: null, handover: null, device_name: null })
  // Approval keys: whether a tap needs the owner's signature, and over what,
  // is the owner's (the federated wire carries neither).
  Object.assign(item, { step_up: false, subject: null })
  // Whether the owner's session is busy is the owner's to see.
  delete item.working
  if (orgShared === 0) {
    // The owner stays known to the integration text choke point, which
    // leaves a feed-owned item out for an agent (and refuses its writes).
    if (item[INTEGRATION_META]) item[INTEGRATION_META] = { ...item[INTEGRATION_META], ownerConvoId: item.origin_convo_id }
    Object.assign(item, {
      shared_via: 'grant', origin_convo_id: '', origin_device_id: 0, origin_convo_title: null, repo: null,
      actions: [], chosen_action: null, multi_select: false, chosen_actions: [], recommended_action: null, recommended_reason: null,
    })
  }
  return item
}

// A grantee's comment thread: who said what and when, never from which
// device. A comment's action buttons are the owner's to tap, so they are not
// offered — the same strip rowToSharedItem applies to the item's own.
export function listGrantedComments(db, itemId) {
  return listSharedComments(db, itemId).map((c) => ({ ...c, device_id: 0, actions: [], chosen_action: null, multi_select: false, chosen_actions: [], recommended_action: null, recommended_reason: null }))
}

// Another person's view of a thread: the handover lines (src/item-handover.js)
// are dropped — they name the user's conversations and boxes — and so are
// the author's box and conversation on every comment. A reply the user
// withdrew (src/withdrawn-comments.js) shows without its words. What an
// agent on a private box wrote stays at home, as its items and milestones
// do: a copy on another journal (src/federation-replica.js) drops it at the
// next snapshot when the box turns private.
export function listSharedComments(db, itemId) {
  const hidden = new Set(db.prepare(`SELECT DISTINCT c.device_id AS id FROM item_comments c JOIN private_devices pd ON pd.id = c.device_id
    WHERE c.item_id = ? AND c.author = 'agent'`).all(itemId).map((r) => r.id))
  return listComments(db, itemId).filter((c) => !c.meta?.handover && !(c.author === 'agent' && hidden.has(c.device_id)))
    .map((c) => presentWithdrawn({ ...c, device_name: null, convo_id: null, convo_title: null, step_up: false, subject: null, approval: null }))
}

// `reader`: the caller, as in listItems (a feed-owned item takes no page
// slot an agent would get empty).
export function listSharedItems(db, viewerUserId, { kind = null, state = null, awaiting = null, limit = 100, cursor = null, reader = null } = {}) {
  limit = Math.min(Math.max(Number(limit) || 100, 1), 500)
  // Owner-only items (`private`) stay out of every other person's read,
  // the org rule included.
  const where = [`(${ORG_SHARED} OR ${GRANTED_ITEM})`, 'i.consent IS NULL', 'i.private = 0']
  if (reader) where.push(`1 ${feedSieveSql(reader)}`)
  const args = { viewer: viewerUserId }
  if (Array.isArray(kind)) { where.push(`i.kind IN (${kind.map((_, i) => `@kind${i}`).join(',')})`); kind.forEach((k, i) => { args[`kind${i}`] = k }) }
  else if (kind != null) { where.push('i.kind = @kind'); args.kind = kind }
  if (state != null) { where.push('i.state = @state'); args.state = state }
  if (awaiting != null) { where.push('i.awaiting = @awaiting'); args.awaiting = awaiting }
  const cur = cursor ? decCursor(cursor) : null
  if (cursor && !cur) return { badCursor: true }
  if (cur) { where.push('(i.updated_at < @cu OR (i.updated_at = @cu AND i.id < @cid))'); args.cu = cur[0]; args.cid = cur[1] }
  const local = db.prepare(`SELECT i.*, ${DECORATE}, ${OWNER_DECORATE}, ${ORG_SHARED} AS org_shared ${SHARED_OR_GRANTED_FROM}
    WHERE ${where.join(' AND ')} ORDER BY i.updated_at DESC, i.id DESC LIMIT @lim`).all({ ...args, lim: limit + 1 }).map(rowToSharedItem)
  // With the copies of items shared from other journals
  // (src/federation-replica.js), under the same filters and cursor.
  const rows = [...local, ...listReplicaItems(db, viewerUserId, { kind, state, awaiting, limit, cursor: cur })]
    .sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  const next_cursor = rows.length > limit && last ? encCursor([last.updated_at, last.id]) : null
  return { items: page, next_cursor }
}

// Every item of a mission a grantee may read, open and closed, newest
// first, each with its thread — for a grant to a contact on another
// journal (src/federation-replica.js), where there is no grantee user to
// check: the caller has checked the grant. The same sieve as GRANTED_ITEM,
// and the same strip as a grantee's read.
export function grantedItemsExport(db, missionId, { limit = 5000, only = null } = {}) {
  const rows = db.prepare(`SELECT i.*, ${DECORATE}, ${OWNER_DECORATE}, 0 AS org_shared ${SHARED_OR_GRANTED_FROM}
    WHERE i.mission_id = @m AND i.consent IS NULL AND i.private = 0 AND (@only IS NULL OR i.id = @only)
      AND NOT EXISTS (SELECT 1 FROM conversations pc JOIN private_devices pd ON pd.id = pc.agent_device_id WHERE pc.id = i.origin_convo_id)
    ORDER BY i.updated_at DESC, i.id DESC LIMIT @lim`).all({ m: missionId, lim: limit, only })
  // Integration text never leaves the journal: what an integration wrote
  // crosses as a fixed placeholder, with no source and no device ids
  // (integration-text.js, the federation reader).
  const reader = readerOf(db, null, { as: 'federation' })
  return rows.map((r) => ({ item: shapeItem(reader, rowToSharedItem(r)), comments: shapeComments(reader, listGrantedComments(db, r.id)) }))
}

export function getSharedItem(db, viewerUserId, itemId) {
  if (typeof itemId !== 'string' || !itemId.startsWith('it_')) return null
  const row = db.prepare(`SELECT i.*, ${DECORATE}, ${OWNER_DECORATE}, ${ORG_SHARED} AS org_shared ${SHARED_OR_GRANTED_FROM}
    WHERE i.id = @id AND i.consent IS NULL AND i.private = 0 AND (${ORG_SHARED} OR ${GRANTED_ITEM})`).get({ viewer: viewerUserId, id: itemId })
  return rowToSharedItem(row)
}

function touch(db, itemId, now) {
  db.prepare('UPDATE items SET updated_at=? WHERE id=?').run(now, itemId)
}

// Stamps each image attachment with its blob's displayed width/height (spec:
// 2026-10-01 item thread layout shift) so the apps can reserve the image's box
// before its bytes load. Server-attested, like transcripts: a size a client
// sends is dropped by validateAttachments, and only the blob's own header is
// believed. A blob that can't be sized (gone, not an image) adds nothing.
export function withImageDims(db, attachments) {
  return (attachments ?? []).map((a) => {
    if (typeof a?.mime !== 'string' || !a.mime.startsWith('image/')) return a
    const dims = blobImageDims(db, a.blob_ref)
    return dims ? { ...a, width: dims.width, height: dims.height } : a
  })
}

// `approval` is a signed tap's {statement, signature}, and for a passkey's
// tap {webauthn} as well, stored as received.
// `sourceDeviceId`: the integration whose text the comment carries (its own
// comment, its close or reopen line, or a tap on its label); null for
// everyone else.
export function insertComment(db, { itemId, userId, author, deviceId, convoId = null, kind, body, attachments, meta, actions = [], multiSelect = false, recommendedAction = null, recommendedReason = null, stepUp = false, subject = null, approval = null, idemKey, sourceDeviceId = null, itemActionsVersion = 0, now }) {
  attachments = withImageDims(db, attachments)
  const id = newId('ic')
  db.prepare(`INSERT INTO item_comments(id,item_id,user_id,author,device_id,convo_id,kind,body,attachments,meta,idem_key,created_at,actions,step_up,subject,approval,multi_select,source_device_id,item_actions_version,recommended_action,recommended_reason)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, itemId, userId, author, deviceId, author === 'agent' ? convoId : null, kind, body, JSON.stringify(attachments ?? []), meta == null ? null : JSON.stringify(meta), idemKey, now, JSON.stringify(actions ?? []), stepUp ? 1 : 0, stepUp && subject ? JSON.stringify(subject) : null, approval == null ? null : JSON.stringify({ statement: approval.statement, signature: approval.signature, ...(approval.webauthn && { webauthn: approval.webauthn }) }), multiSelect && actions?.length ? 1 : 0, sourceDeviceId, itemActionsVersion,
      ...(recommendedAction && !multiSelect && actions?.includes(recommendedAction) ? [recommendedAction, recommendedReason ?? null] : [null, null]))
  return commentById(db, id)
}

const ownedRow = (db, userId, itemId) => db.prepare('SELECT * FROM items WHERE id=? AND user_id=?').get(itemId, userId)

// `action` (a user's tap on an action button, already trimmed by the caller)
// must name one of the CURRENT actions of what it answers: the comment
// `replyTo` names (a follow-up question in this item's thread — 2026-10-04
// comment-actions contract), or the item itself when `replyTo` is null.
// Checked here, inside the transaction, so a PATCH that swaps the list can
// never interleave with the check. Throws Error('unknown_action') otherwise —
// a `replyTo` that is not a comment of this item included. The comment
// records it as meta.action (+ meta.reply_to) and the answered row's
// chosen_action follows it in the same write: the asking comment's for a
// reply, the item's otherwise — never both. An idempotent replay is answered
// before the check — the original tap was valid when it landed.
//
// `selected` (a user's multi-select answer: every label they ticked, already
// trimmed by the caller) answers a question asked with `multi_select`. Each
// label must be one of its current actions, with no repeats, or it is
// Error('unknown_action'); so is `selected` on a one-tap question. One
// `action` on a multi-select question is an answer that picked just that
// label (an app that only knows the one-tap shape), and is stored as one.
// The comment records meta.selected, plus meta.action = the first label so a
// one-tap reader sees an answer; the answered row's chosen_actions becomes
// the whole list and its chosen_action the first.
//
// `actions` (already validated; an agent's comment only — the route refuses
// a client's) are the one-tap answers this comment offers. A non-empty list
// is a question to the user, so it hands them the item in the same write.
// A closed item cannot await anyone: Error('item_closed'), nothing written.
//
// `keepStatus` is for a consent mirror (isConsentMirror): its status belongs
// to the ask it mirrors, so a user's comment is recorded but neither hands
// the item to an agent (none can see it) nor reopens it.
//
// `replaces` is the id of a reply the user cancelled before it reached the
// agent (src/withdrawn-comments.js) and is now sending again, edited. It is
// recorded as meta.replaces so every app can show the thread with the one
// reply in it rather than a cancelled copy and its edit. It only counts for
// the user's own withdrawn reply on this item; anything else is dropped
// without refusing the comment, whose words matter more than the link.
//
// `approve` (a tap only) is the route's approval-key check, run here after
// the replay answer and the label check and before anything is written, on
// the item row (and the asked comment's row: id, actions, body, step_up,
// subject) as this transaction reads them, so an edit cannot slip between
// the check and the write. It answers the approval to store, or null, or
// throws; a throw rolls back everything, the spent nonce included.
export function addComment(db, { userId, itemId, author, deviceId, convoId = null, body = '', attachments = [], action = null, selected = null, replyTo = null, replaces = null, actions = [], multiSelect = false, recommendedAction = null, recommendedReason = null, stepUp = false, subject = null, idemKey = null, keepStatus = false, approve = null, sourceDeviceId = null, now = Date.now() }) {
  return db.transaction(() => {
    const row = ownedRow(db, userId, itemId)
    if (!row) return null
    if (idemKey) {
      // Scoped to this item: idem_key is only unique per (user_id,
      // idem_key) in the schema, so a key first used on item A and
      // replayed against item B must NOT silently hand back A's comment
      // under B's id. Below, the INSERT itself catches that cross-item
      // reuse via the UNIQUE constraint and reports it as a conflict.
      const dup = db.prepare('SELECT * FROM item_comments WHERE user_id=? AND item_id=? AND idem_key=?').get(userId, itemId, idemKey)
      if (dup) return { item: getItem(db, userId, itemId), comment: commentById(db, dup.id), duplicate: true }
    }
    const asks = actions.length > 0
    if (asks && row.state === 'closed') throw new Error('item_closed')
    // A step-up item's mark covers its follow-ups' buttons, and a
    // multi-select answer cannot be signed: decided on the row as it is now.
    if (asks && multiSelect && row.step_up) throw new Error('invalid_actions')
    let asked = null
    if (selected != null && action != null) throw new Error('unknown_action')
    if (replyTo != null) {
      // No tap without a label: a bare reply_to is not a thing in v1.
      if (action == null && selected == null) throw new Error('unknown_action')
      asked = db.prepare("SELECT id, actions, body, step_up, subject, multi_select, source_device_id, retired FROM item_comments WHERE id=? AND item_id=? AND kind='comment'").get(replyTo, itemId)
      if (!asked) throw new Error('unknown_action')
    }
    const answered = asked ?? row
    if (action != null || selected != null) {
      if (answered.retired) throw new Error('unknown_action')
      const offered = parseJson(answered.actions, [])
      if (selected != null) {
        if (!answered.multi_select || !Array.isArray(selected) || selected.length === 0) throw new Error('unknown_action')
        if (new Set(selected).size !== selected.length || !selected.every((a) => offered.includes(a))) throw new Error('unknown_action')
      } else if (!offered.includes(action)) {
        throw new Error('unknown_action')
      }
      // One label on a multi-select question is an answer that picked it.
      if (answered.multi_select && selected == null) selected = [action]
      if (selected != null) action = selected[0]
    }
    // A notice's Seen tap (mission: For you) is the user's last word on it:
    // the item closes as done in this write instead of being handed to the
    // agent, so it neither reopens awaiting anyone nor wakes a box. A tap on
    // a notice that is already closed (a second device, a stale screen)
    // changes nothing — the same answer as a replay.
    const seen = row.kind === 'notice' && author === 'user' && action === NOTICE_ACTION && asked == null && !keepStatus
    if (seen && row.state === 'closed') return { item: getItem(db, userId, itemId), comment: null, duplicate: true, seen: true }
    let meta = action == null ? null : (asked ? { action, reply_to: asked.id } : { action })
    if (meta && selected != null) meta.selected = selected
    if (replaces != null && author === 'user') {
      const original = db.prepare("SELECT id FROM item_comments WHERE id=? AND item_id=? AND kind='comment' AND author='user' AND withdrawn_at IS NOT NULL").get(replaces, itemId)
      if (original) meta = { ...(meta ?? {}), replaces: original.id }
    }
    const approval = approve && action != null ? approve({ row, asked }) : null
    // A tap copies a label someone else wrote: the asking comment's, or the
    // item's own. When that someone is an integration, the tap comment
    // carries its text and names it as its source (integration-text.js).
    // The item's labels count as its filer's even after an edit: it fails
    // closed.
    if (author === 'user' && action != null && sourceDeviceId == null) {
      const writer = asked ? asked.source_device_id : row.filed_by_device_id
      if (writer != null && db.prepare("SELECT 1 FROM devices WHERE id=? AND kind='integration'").get(writer)) sourceDeviceId = writer
    }
    let comment
    try {
      comment = insertComment(db, { itemId, userId, author, deviceId, convoId, kind: 'comment', body, attachments, meta, actions, multiSelect, recommendedAction, recommendedReason, stepUp, subject, approval, idemKey, sourceDeviceId, itemActionsVersion: row.actions_version, now })
    } catch (err) {
      if (idemKey && err.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new Error('idem_key_conflict')
      throw err
    }
    if (seen) {
      const to = { state: 'closed', resolution: 'done', awaiting: null }
      db.prepare("UPDATE items SET state='closed', resolution='done', awaiting=NULL, closed_at=?, updated_at=?, chosen_action=? WHERE id=?")
        .run(now, now, action, itemId)
      const status = insertComment(db, { itemId, userId, author, deviceId, kind: 'status', body: '', attachments: [], meta: { from: statusOf(row), to, seen: true }, idemKey: null, now })
      return { item: getItem(db, userId, itemId), comment, status, duplicate: false, seen: true }
    }
    if (author === 'user' && !keepStatus) {
      // The user's words always hand the ball to the agent, and wake a
      // closed item back up (spec: "any further user comment on a closed
      // item reopens it awaiting the agent").
      db.prepare("UPDATE items SET state='open', resolution=NULL, closed_at=NULL, awaiting='agent', updated_at=? WHERE id=?").run(now, itemId)
    } else if (asks) {
      db.prepare("UPDATE items SET awaiting='user', updated_at=? WHERE id=?").run(now, itemId)
      // An agent asking with buttons on an open notice has turned it into a
      // question: it becomes one in this write, so every app shows it as
      // needing the user (not as something to read), the push goes out as a
      // question, and a Seen tap can no longer close it unanswered.
      if (row.kind === 'notice' && author === 'agent' && deviceId !== 0 && !keepStatus) promoteNotice(db, { row, userId, deviceId, convoId, now })
    } else if (row.kind === 'notice' && row.state === 'open' && author === 'agent' && deviceId !== 0 && !keepStatus && row.awaiting === 'agent') {
      // An agent's answer on a notice the user replied to is again something
      // for the user to read: it goes back to them rather than staying
      // awaiting the agent and dropping out of For you.
      db.prepare("UPDATE items SET awaiting='user', updated_at=? WHERE id=?").run(now, itemId)
    } else {
      touch(db, itemId, now)
    }
    // The tap is recorded whoever's status rule applied above: a consent
    // mirror keeps its status (keepStatus) but the choice was still made.
    if (author === 'user' && action != null) {
      const chosen = JSON.stringify(selected ?? [action])
      if (asked) db.prepare('UPDATE item_comments SET chosen_action=?, chosen_actions=? WHERE id=?').run(action, chosen, asked.id)
      else if (!keepStatus) db.prepare('UPDATE items SET chosen_action=?, chosen_actions=? WHERE id=?').run(action, chosen, itemId)
    }
    return { item: getItem(db, userId, itemId), comment, duplicate: false }
  })()
}

const statusOf = (row) => ({ state: row.state, resolution: row.resolution, awaiting: row.awaiting })

// A notice becomes a question: the kind changes, its built-in Seen goes (the
// question's own buttons are on the comment that asked), and a status row
// records the change. The row has no note: apps draw a status note as the
// agent's own words, and the agent did not write one. The item's header
// already says it is a question. `row` is the item as it was before this write.
function promoteNotice(db, { row, userId, deviceId, convoId = null, now }) {
  db.prepare("UPDATE items SET kind='question', actions='[]', chosen_action=NULL, chosen_actions=NULL, multi_select=0, updated_at=? WHERE id=? AND kind='notice'").run(now, row.id)
  const to = { state: 'open', resolution: null, awaiting: 'user' }
  return insertComment(db, {
    itemId: row.id, userId, author: 'agent', deviceId, convoId, kind: 'status', body: '', attachments: [],
    meta: { from: statusOf(row), to, kind: { from: 'notice', to: 'question' } }, idemKey: null, now,
  })
}

// One-off: open notices that already wait on an unanswered question an agent
// asked with buttons on a comment (from before notices became questions on
// such a comment) become questions now. Unanswered: nobody tapped one of its
// buttons and the user has not commented since. The journal's own questions
// (device 0: a hand-over offer, a talk request) are not an agent asking, and
// leave the kind alone, as they do live. Runs once per database
// (user_version 3). Returns the items it changed, so the caller can tell
// shared copies.
export function promoteAskingNotices(db, now = Date.now()) {
  if (db.pragma('user_version', { simple: true }) >= 3) return []
  return db.transaction(() => {
    const rows = db.prepare(`SELECT i.* FROM items i
      WHERE i.kind='notice' AND i.state='open' AND i.awaiting='user'
        AND EXISTS (SELECT 1 FROM item_comments a
          WHERE a.item_id = i.id AND a.kind='comment' AND a.author='agent' AND a.device_id <> 0
            AND a.actions IS NOT NULL AND a.actions <> '[]' AND a.chosen_action IS NULL
            AND a.created_at >= COALESCE((SELECT MAX(u.created_at) FROM item_comments u
              WHERE u.item_id = i.id AND u.author='user'), 0))`).all()
    const out = []
    for (const row of rows) {
      const asker = db.prepare(`SELECT device_id, convo_id FROM item_comments
        WHERE item_id=? AND kind='comment' AND author='agent' AND device_id <> 0 AND actions <> '[]' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(row.id)
      promoteNotice(db, { row, userId: row.user_id, deviceId: asker?.device_id ?? 0, convoId: asker?.convo_id ?? null, now })
      out.push(getItem(db, row.user_id, row.id))
    }
    db.pragma('user_version = 3')
    return out
  })()
}

// `meta` is merged into the status row's own: a contributor's close
// (src/contribute.js) says who closed it.
export function closeItem(db, { userId, itemId, resolution, author, deviceId, convoId = null, comment = '', meta = null, sourceDeviceId = null, now = Date.now() }) {
  return db.transaction(() => {
    const row = ownedRow(db, userId, itemId)
    if (!row || row.state === 'closed') return null
    const to = { state: 'closed', resolution, awaiting: null }
    db.prepare("UPDATE items SET state='closed', resolution=?, awaiting=NULL, closed_at=?, updated_at=? WHERE id=?").run(resolution, now, now, itemId)
    const c = insertComment(db, { itemId, userId, author, deviceId, convoId, kind: 'status', body: comment, attachments: [], meta: { ...meta, from: statusOf(row), to }, idemKey: null, sourceDeviceId, now })
    return { item: getItem(db, userId, itemId), comment: c }
  })()
}

export function reopenItem(db, { userId, itemId, author, deviceId, convoId = null, comment = '', meta = null, sourceDeviceId = null, now = Date.now() }) {
  return db.transaction(() => {
    const row = ownedRow(db, userId, itemId)
    if (!row || row.state === 'open') return null
    const awaiting = row.kind === 'decision' ? null : defaultAwaiting(row.kind)
    const to = { state: 'open', resolution: null, awaiting }
    db.prepare("UPDATE items SET state='open', resolution=NULL, awaiting=?, closed_at=NULL, updated_at=? WHERE id=?").run(awaiting, now, itemId)
    // A reopened notice is unread again: its Seen button goes back live.
    if (row.kind === 'notice') db.prepare('UPDATE items SET chosen_action=NULL, chosen_actions=NULL WHERE id=?').run(itemId)
    const c = insertComment(db, { itemId, userId, author, deviceId, convoId, kind: 'status', body: comment, attachments: [], meta: { ...meta, from: statusOf(row), to }, idemKey: null, sourceDeviceId, now })
    return { item: getItem(db, userId, itemId), comment: c }
  })()
}

// `missionId` (undefined = leave it alone, null = detach) rides along with
// the ordinary fields so PATCH /items/:id {title, mission} is ONE transaction
// and ONE `updated_at` bump — see items-http.js's handlePatch. It is an
// explicit move or detach only; never inferred from an agent's tool
// arguments (spec 2026-09-10: Items follow their conversation).
export function updateItem(db, { userId, itemId, fields, missionId, now = Date.now() }) {
  return db.transaction(() => {
    const row = ownedRow(db, userId, itemId)
    if (!row) return null
    const sets = ['updated_at=?']
    const args = [now]
    if (missionId !== undefined) { sets.push('mission_id=?'); args.push(missionId) }
    if (fields.title !== undefined) { sets.push('title=?'); args.push(fields.title) }
    if (fields.body !== undefined) { sets.push('body=?'); args.push(fields.body) }
    if (fields.labels !== undefined) { sets.push('labels=?'); args.push(JSON.stringify(fields.labels)) }
    if (fields.links !== undefined) { sets.push('links=?'); args.push(JSON.stringify(fields.links)) }
    // A notice awaits the user or nobody, never the agent (see createItem).
    // Decided on the row as this transaction reads it: a notice promoted to a
    // question meanwhile takes the value as given.
    if (fields.awaiting !== undefined) { sets.push('awaiting=?'); args.push(row.kind === 'notice' && fields.awaiting === 'agent' ? 'user' : fields.awaiting) }
    if (fields.actions !== undefined) {
      const next = JSON.stringify(fields.actions)
      sets.push('actions=?'); args.push(next)
      // A different list is a different question: the old tap no longer
      // answers it. Re-sending the list unchanged (an agent patching every
      // field at once) keeps the user's choice.
      // Switching between one-tap and multi-select is a different question too.
      const multi = fields.multi_select === true ? 1 : 0
      sets.push('multi_select=?'); args.push(multi)
      if (next !== row.actions || multi !== (row.multi_select ? 1 : 0)) {
        sets.push('chosen_action=NULL', 'chosen_actions=NULL', 'retired=0', 'actions_version=actions_version+1')
      } else if (row.retired) {
        // Re-sending the same buttons after a typed reply offers them again.
        sets.push('retired=0', 'actions_version=actions_version+1')
      }
    }
    // A multi-select question cannot be signed: checked on the row as this
    // transaction reads it, so a concurrent PATCH cannot pair the two.
    const multiAfter = fields.actions !== undefined ? fields.multi_select === true : !!row.multi_select
    const stepUpAfter = fields.step_up !== undefined ? fields.step_up : !!row.step_up
    if (multiAfter && stepUpAfter) throw new Error('invalid_actions')
    // Recommended action: checked against the buttons as they stand after
    // this write, on the row as this transaction reads it. A write that
    // changes the buttons without naming one drops the old recommendation
    // unless its label is still offered; a notice never has one.
    const actionsAfter = fields.actions !== undefined ? fields.actions : parseJson(row.actions, [])
    if (fields.recommended_action !== undefined) {
      const r = fields.recommended_action
      if (r != null && (row.kind === 'notice' || multiAfter || !actionsAfter.includes(r))) throw new Error('invalid_recommended_action')
      sets.push('recommended_action=?', 'recommended_reason=?'); args.push(r, r == null ? null : fields.recommended_reason ?? null)
    } else if (fields.actions !== undefined && row.recommended_action != null && (multiAfter || !actionsAfter.includes(row.recommended_action))) {
      sets.push('recommended_action=NULL', 'recommended_reason=NULL')
    } else if (fields.recommended_reason === null) {
      // validateItemFields lets a reason travel only with a recommendation,
      // so on its own a write can only clear it.
      sets.push('recommended_reason=NULL')
    }
    if (fields.step_up !== undefined) {
      sets.push('step_up=?'); args.push(fields.step_up ? 1 : 0)
      if (!fields.step_up) sets.push('subject=NULL')
    }
    if (fields.step_up !== false && fields.subject !== undefined) { sets.push('subject=?'); args.push(JSON.stringify(fields.subject)) }
    db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id=?`).run(...args, itemId)
    return getItem(db, userId, itemId)
  })()
}

// Retire unanswered offers preceding this actual typed user reply.
// Replaying a reply must not retire a newer follow-up or undo a tap.
export function retireActionSets(db, { userId, itemId, replyId, now = Date.now() }) {
  return db.transaction(() => {
    const row = ownedRow(db, userId, itemId)
    if (!row) return null
    const reply = db.prepare("SELECT rowid AS ordinal, * FROM item_comments WHERE id=? AND item_id=? AND user_id=? AND author='user' AND kind='comment' AND withdrawn_at IS NULL").get(replyId, itemId, userId)
    const meta = parseJson(reply?.meta, null)
    if (!reply || meta?.action != null || meta?.selected?.length || meta?.contributor || meta?.attribution) return null
    if (row.consent != null || row.kind === 'notice') return { item: getItem(db, userId, itemId), changed: false, retiredCommentIds: [] }
    // Signed (step_up) approvals stay live: a typed question about what is
    // being approved must not take the approve button away.
    const open = "actions <> '[]' AND chosen_action IS NULL AND retired=0 AND step_up=0"
    const itemChanged = db.prepare(`UPDATE items SET retired=1 WHERE id=? AND ${open} AND actions_version=?`).run(itemId, reply.item_actions_version).changes
    const retiredCommentIds = db.prepare(`UPDATE item_comments SET retired=1 WHERE item_id=? AND rowid<? AND author='agent' AND device_id<>0 AND ${open} RETURNING id`).all(itemId, reply.ordinal).map(c => c.id)
    const changed = itemChanged > 0 || retiredCommentIds.length > 0
    if (changed) touch(db, itemId, now)
    return { item: getItem(db, userId, itemId), changed, retiredCommentIds }
  })()
}

export function setAttachmentTranscript(db, { userId, itemId, commentId, blobRef, transcript, now = Date.now() }) {
  return db.transaction(() => {
    const c = db.prepare('SELECT * FROM item_comments WHERE id=? AND item_id=? AND user_id=?').get(commentId, itemId, userId)
    if (!c) return null
    const atts = parseJson(c.attachments, [])
    // Every attachment naming the blob: the same audio attached twice is the
    // same words twice, and settling only the first would strand the other
    // `pending` forever.
    const targets = atts.filter((a) => a.blob_ref === blobRef)
    if (!targets.length) return null
    for (const target of targets) {
      target.transcript = transcript
      // Who wrote the words (said.js's rule for chat voice notes, carried to
      // items): an agent's PATCH is never the user's own evidence, even when
      // it overwrites words the journal wrote.
      target.transcript_by = 'agent'
      // When the words landed — what runExpireVoiceNotes (retention.js)
      // measures the audio's 7-day life from. Rows from before this stamp
      // fall back to the comment's created_at there.
      target.transcribed_at = now
      // The origin bridge beat the journal's own job to it (an older bridge
      // transcribes without waiting): the words are in, so it is no longer
      // pending. The job keeps this transcript when it lands (below).
      if (target.transcript_status) target.transcript_status = 'done'
    }
    db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(atts), commentId)
    touch(db, itemId, now)
    return commentById(db, commentId)
  })()
}

// --- Journal-side transcription (src/items-transcribe.js) -------------------
// `transcript_status` on an audio attachment: 'pending' while the journal's
// own whisper job owns it, then 'done' or 'failed'. Absent = this journal
// never took the job (transcription off, or a row from before it existed),
// which is what tells a bridge to transcribe the note itself.
export const isAudioAttachment = (a) => typeof a?.mime === 'string' && a.mime.startsWith('audio/')

// Pure. Run on VALIDATED attachments only (validateAttachments drops any
// client-sent status along with every other unknown key).
export function markTranscriptsPending(attachments) {
  return (attachments || []).map((a) => (isAudioAttachment(a) ? { ...a, transcript_status: 'pending' } : a))
}

// The job's write-back. `transcript` null/blank = the attempt failed. Never
// overwrites words that are already there. `settled` is true once no
// attachment on the comment is still pending — the moment the follow-up
// marker may go out. `changed` is false when the attachment was not pending
// (a replayed job), so the caller does not emit a second marker.
export function finishAttachmentTranscript(db, { commentId, blobRef, transcript, now = Date.now() }) {
  return db.transaction(() => {
    const c = db.prepare('SELECT * FROM item_comments WHERE id=?').get(commentId)
    if (!c) return null
    const atts = parseJson(c.attachments, [])
    // All of them, for the same reason as setAttachmentTranscript above.
    const targets = atts.filter((a) => a.blob_ref === blobRef)
    if (!targets.length) return null
    const got = typeof transcript === 'string' && transcript.trim()
    let changed = false
    for (const target of targets) {
      if (target.transcript_status !== 'pending') continue
      changed = true
      const have = typeof target.transcript === 'string' && target.transcript.trim()
      if (!have && got) {
        target.transcript = transcript.trim().slice(0, BODY_MAX)
        // The journal's own job wrote these words: a guarded agent may take
        // them as the user's (setAttachmentTranscript stamps 'agent').
        target.transcript_by = 'journal'
      }
      target.transcript_status = have || got ? 'done' : 'failed'
      // Same stamp as setAttachmentTranscript; a failed attempt is not a
      // transcription, so it starts no clock on the audio.
      if ((have || got) && !Number.isInteger(target.transcribed_at)) target.transcribed_at = now
    }
    if (changed) {
      db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(atts), commentId)
      touch(db, c.item_id, now)
    }
    const settled = !atts.some((a) => a.transcript_status === 'pending')
    const failed = atts.some((a) => a.transcript_status === 'failed')
    return {
      changed, settled, failed, userId: c.user_id, deviceId: c.device_id,
      // The synthetic body row of createItem: its voice notes belong to the
      // `created` turn, not to a reply.
      isItemBody: parseJson(c.meta, null)?.role === 'body',
      comment: commentById(db, commentId),
      item: getItem(db, c.user_id, c.item_id),
    }
  })()
}

// Boot recovery: comments a previous process left pending (crash or restart
// mid-job). The LIKE is a cheap prefilter; the parsed check is the rule.
export function listPendingTranscripts(db) {
  const rows = db.prepare(`SELECT * FROM item_comments WHERE attachments LIKE '%"transcript_status":"pending"%' ORDER BY created_at`).all()
  const out = []
  for (const row of rows) {
    const seen = new Set() // one job per blob, however often it is attached
    for (const a of parseJson(row.attachments, [])) {
      if (a.transcript_status !== 'pending' || seen.has(a.blob_ref)) continue
      seen.add(a.blob_ref)
      out.push({ commentId: row.id, userId: row.user_id, blobRef: a.blob_ref })
    }
  }
  return out
}

export function rerankItem(db, { userId, itemId, position, after, before, now = Date.now() }) {
  return db.transaction(() => {
    const row = ownedRow(db, userId, itemId)
    if (!row) return null
    const rank = resolveRank(db, userId, { position, after, before, excludeId: itemId })
    db.prepare('UPDATE items SET rank=?, updated_at=? WHERE id=?').run(rank, now, itemId)
    return getItem(db, userId, itemId)
  })()
}


// Is this item the tracker mirror of a consent ask — a spawn or agent-chat
// card (src/consent-items.js, `items.consent` = 'spawn' | 'chat')? Such an
// item is the USER's alone, in every state: while the ask is pending, what
// the user reads there must stay what the journal wrote, and it must stay
// in the open list (the asking agent, prompt-injected, could otherwise
// rewrite the task or close it out of sight); and its body carries the
// very text the card withholds from agents — a spawn's unapproved task, a
// chat ask's justification — which the consent design keeps away from
// every sibling agent, approved or not. So items-http.js treats it as
// invisible to agent callers, exactly as the cards are (isClientOnlyEvent):
// 404 on read and on every mutation, absent from GET /items
// (excludeConsent). Clients are unaffected. The mark lives on the item
// itself, never derived from the row that points at it: a renewed chat ask
// re-points its row's item_id and a device revoke cascades the row away,
// and neither may turn the old mirror into an ordinary item.
export function isConsentMirror(db, itemId) {
  return db.prepare('SELECT consent FROM items WHERE id=?').get(itemId)?.consent != null
}

// Stamps width/height onto the image attachments of comments written before
// the journal recorded image sizes (spec: 2026-10-01 item thread layout
// shift). Fire-and-forget after listen, like the search backfill: batched by
// rowid with a yield between batches, so a large thread history never holds
// the event loop. Idempotent — a row whose images already carry a size (or
// whose blob can't be sized) is left as it is, and a re-run after a restart
// mid-walk just finds less to do. Each blob's header is read at most once
// ever (blobImageDims caches the answer on the blob row).
export async function backfillImageDims(db, { batchSize = 50, log = () => {}, shouldStop = () => false, pause = yieldTurn } = {}) {
  const select = db.prepare(`SELECT rowid, id, attachments FROM item_comments
    WHERE rowid>? AND attachments LIKE '%"mime":"image/%' ORDER BY rowid LIMIT ?`)
  const update = db.prepare('UPDATE item_comments SET attachments=? WHERE id=?')
  let cursor = 0
  let updated = 0
  for (;;) {
    if (shouldStop()) break
    const rows = select.all(cursor, batchSize)
    if (rows.length === 0) break
    db.transaction(() => {
      for (const row of rows) {
        const atts = parseJson(row.attachments, null)
        if (!Array.isArray(atts)) continue
        const missing = atts.some((a) => typeof a?.mime === 'string' && a.mime.startsWith('image/') && !(a.width > 0 && a.height > 0))
        if (!missing) continue
        const stamped = withImageDims(db, atts)
        const next = JSON.stringify(stamped)
        if (next !== row.attachments) {
          update.run(next, row.id)
          updated++
        }
      }
    })()
    cursor = rows[rows.length - 1].rowid
    await pause()
  }
  if (updated > 0) log(`items: stamped image sizes on ${updated} comment(s)`)
  return { updated }
}
