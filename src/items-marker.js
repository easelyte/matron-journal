import { inlineRefsToText } from './inline-refs.js'
// The 'item' marker event: what the conversation log carries about a
// tracker item (spec: Marker event). Written only by src/items-http.js;
// never publishable by an agent. Not a MESSAGE_TYPE (no unread/snippet
// column impact) — push.js and journal.js's snippetOf special-case it.
export const ITEM_EVENT_TYPE = 'item'
// 'updated' (a PATCH: retitle, relabel, or a hand-moved `awaiting`) and
// 'reordered' are the two quiet ones: both are journal-sync material, so
// neither wakes a sleeping box (WAKE_ACTIONS in items-http.js) nor pushes
// (classify() in push.js). They still get a marker so a connected client
// learns of the change without re-polling /items.
export const ITEM_ACTIONS = ['created', 'commented', 'closed', 'reopened', 'reordered', 'updated']

// A transcript or a handover can arrive after the item moved. Find the
// first marker in the user's own log, even when it had no zone. In time
// order, so the index on ts lets the search stop at the first match.
// `unmarked` is the answer when there is no marker at all.
export function originalMarkerZone(db, userId, item, comment = null, unmarked = null) {
  const row = db.prepare(`SELECT sent_tz FROM events INDEXED BY idx_events_item
    WHERE user_id=@userId AND type='item' AND ts>=@since
      AND json_extract(payload, '$.item_id')=@itemId
      AND json_extract(payload, '$.action')=@action
      AND (@commentId IS NULL OR json_extract(payload, '$.comment.id')=@commentId)
    ORDER BY ts LIMIT 1`).get({
    userId, itemId: item.id, since: comment?.created_at ?? item.created_at,
    action: comment ? 'commented' : 'created', commentId: comment?.id ?? null,
  })
  return row ? row.sent_tz : unmarked
}

// A delayed transcript completes the same turn as its initial marker. Keep
// that marker's takeover notice, scoped to this comment and the current
// owner conversation; later replies and subsequent owners must not inherit it.
export function transcriptionTakeover(db, userId, item, comment) {
  if (!comment?.id || !item.origin_convo_id) return null
  const row = db.prepare(`SELECT json_extract(payload, '$.taken_over') AS taken_over
    FROM events WHERE convo_id=@convoId AND +user_id=@userId AND type='item'
      AND json_extract(payload, '$.item_id')=@itemId
      AND json_extract(payload, '$.comment.id')=@commentId
      AND json_extract(payload, '$.action') IN ('created', 'commented')
    ORDER BY seq DESC LIMIT 1`).get({
    convoId: item.origin_convo_id, userId, itemId: item.id, commentId: comment.id,
  })
  return row?.taken_over ? { taken_over: JSON.parse(row.taken_over) } : null
}

// The stored approval was verified when it was written; its key_id is read
// back from the statement.
function signedTap(comment) {
  const statement = comment.approval?.statement
  if (typeof statement !== 'string') return {}
  let keyId = null
  try { keyId = JSON.parse(statement).key_id ?? null } catch { /* stored as verified */ }
  return { signed: true, key_id: typeof keyId === 'string' ? keyId : null }
}

//
// Journal-side transcription adds two optional things (src/items-transcribe.js).
// An audio attachment the journal is transcribing carries
// `transcript_status:'pending'` on the marker that announces it: a bridge that
// knows the field holds the agent's turn instead of running its own whisper.
// When the job settles, a second, quiet `updated` marker carries the comment
// again with `transcription:'done'|'failed'` and `for_action` (the action the
// held turn belongs to): apps refresh the transcript from it, the bridge
// releases the turn. A bridge that predates the fields sees `transcript:null`
// on the first marker and transcribes as it always did, and ignores the
// `updated` one like any other.
// A recommendation, as a read of the item shows it. A consent item is the
// journal's question to the user, unreadable to every agent: no agent reads
// a recommendation on it, so no marker about it carries one, whoever the
// marker reaches (a reply on it goes to the asking agent as a turn). Every
// item marker is built here, so this is the one place that decides.
const recommendation = (row, item) => (row.recommended_action && item?.consent == null ? { recommended_action: row.recommended_action, recommended_reason: row.recommended_reason ?? null } : {})

// The journal closes and files consent mirrors, including when a link
// changes during migration. Both markers keep the client-only tag.
export function consentMarkerPayload(item, action, by, comment = null) {
  return itemMarkerPayload({ item, action, by, comment, extra: { consent: item.consent } })
}

export function itemMarkerPayload({ item, action, by, comment = null, extra = null }) {
  const payload = {
    item_id: item.id,
    num: item.num,
    kind: item.kind,
    title: item.title,
    action,
    by,
    awaiting: item.awaiting ?? null,
    resolution: item.resolution ?? null,
    // Let clients label the item's origin without fetching it again.
    // The title is null when unavailable or the item is undecorated.
    origin_convo_id: item.origin_convo_id ?? null,
    origin_convo_title: item.origin_convo_title ?? null,
    // Action buttons (2026-09-24 item-actions contract): every marker carries
    // the item's current offer and the user's latest tap, so a connected app
    // — and a hello replay — renders the buttons without refetching.
    actions: item.actions ?? [],
    ...(item.retired ? { retired: true } : {}),
    chosen_action: item.chosen_action ?? null,
    // Multi-select answers: on a question that lets the user tick several
    // of the actions, `multi_select: true` and every label the latest answer
    // picked. Absent on every other item, so a one-tap marker is unchanged.
    ...(item.multi_select ? { multi_select: true, chosen_actions: item.chosen_actions ?? [] } : {}),
    // Recommended action: the label of the button the agent would pick and
    // its optional one-line reason. Absent when there is none, so every
    // other marker is unchanged; an app reads a missing key as "none".
    ...recommendation(item, item),
  }
  if (comment && (comment.body || (comment.attachments && comment.attachments.length))) {
    payload.comment = {
      id: comment.id,
      body: comment.body,
      // The tapped label when the comment is an action tap, else null — what
      // a bridge reads to word the turn as "tapped" rather than "replied".
      action: comment.action ?? null,
      // A multi-select answer: every label the user ticked (`action` is the
      // first). Absent on every other comment.
      ...(Array.isArray(comment.selected) ? { selected: comment.selected } : {}),
      // When the comment was left, in ms. A bridge names the comment back to
      // the journal as `item:<num>@<ISO created_at>` in a turn's causes
      // (docs/protocol.md "Causes"), and src/ask-cause.js looks it up by
      // exactly that time, so the marker carries it rather than making every
      // bridge fetch the thread for it.
      created_at: Number.isSafeInteger(comment.created_at) ? comment.created_at : null,
      // Comment action buttons (2026-10-04 comment-actions contract): the
      // buttons this comment offers and the tap on them so far, and — on a
      // tap — `reply_to`, the id of the comment it answers (null when it
      // answered the item's own buttons). An app marks that comment's
      // chosen button from the tap's marker without refetching the thread.
      actions: comment.actions ?? [],
      ...(comment.retired ? { retired: true } : {}),
      chosen_action: comment.chosen_action ?? null,
      ...(comment.multi_select ? { multi_select: true, chosen_actions: comment.chosen_actions ?? [] } : {}),
      ...recommendation(comment, item),
      // An edited resend names the withdrawn reply it stands in for, so an
      // app that draws the thread from markers can leave that one out.
      ...(comment.replaces != null ? { replaces: comment.replaces } : {}),
      reply_to: comment.reply_to ?? null,
      // A tap signed with an approval key (src/approval-keys.js): `signed`
      // and the `key_id` that signed, so a bridge can say so in the turn.
      // Absent on every other comment. The statement itself is read from the
      // item (GET /items/:num), never from a marker.
      ...signedTap(comment),
      attachments: (comment.attachments || []).map((a) => ({
        blob_ref: a.blob_ref, mime: a.mime, name: a.name, size: a.size, transcript: a.transcript ?? null,
        ...(a.transcript_status ? { transcript_status: a.transcript_status } : {}),
      })),
    }
  }
  if (extra) Object.assign(payload, extra)
  return payload
}

// Old-client fallback (spec: "Old-client fallback"). A pre-tracker client
// cannot render an `item` marker at all, so the journal also writes a plain
// `text` event flagged `fallback_for:'item'` that every existing client
// already renders; new clients hide it (JournalTimelineMapper,
// journal-input-router). Only these four actions produce card-worthy
// traffic — 'reordered' and 'updated' are bookkeeping a connected client
// picks up from the marker alone, so itemFallbackText returns null for them
// and emitMarker (items-http.js) never calls appendAndBroadcast for a text.
export const FALLBACK_ACTIONS = new Set(['created', 'commented', 'closed', 'reopened'])

// The old-client fallback text's payload for a marker `payload` already
// appended (its append tagged it, integration-text.js tagItemMarker) by
// `sender`, or null when the action gets none. The text quotes the same
// item, and the comment the marker delivers, so it carries the item's tag,
// else the comment's. The comment is named (`comment_id`) on an
// integration's item, or when an integration wrote it, so the text is
// shaped by it (a user's words on such an item stay readable); every other
// fallback keeps its wire shape. Shared by the marker's writer
// (items-http.js emitMarker) and a held reply's release
// (integration-owner.js).
export function itemFallbackPayload({ item, action, payload, sender }) {
  if (!FALLBACK_ACTIONS.has(action)) return null
  const actor = sender.slice(sender.indexOf(':') + 1)
  const text = itemFallbackText(payload, { actor, body: action === 'created' ? item.body : null })
  if (text == null) return null
  const fbComment = payload.comment && typeof payload.comment === 'object' ? payload.comment : null
  const fbSource = payload.source ?? fbComment?.source ?? null
  return {
    body: text, fallback_for: 'item', item_id: item.id, num: item.num, action,
    ...((payload.source || fbComment?.source) && typeof fbComment?.id === 'string' ? { comment_id: fbComment.id } : {}),
    ...(fbSource ? { source: fbSource } : {}),
  }
}

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()
const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s)
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1)

// Pure: no DB, no clock. `p` is an itemMarkerPayload() result (or shares its
// shape); `actor` is the display name (senderOf()'s `agent:box-2` /
// `user:alice` with the prefix stripped by the caller); `body` is the item's
// body text, but ONLY for `created` — the marker payload itself never
// carries the item body, and every other action's prose lives on `p.comment`.
export function itemFallbackText(p, { actor = 'someone', body = null } = {}) {
  if (!FALLBACK_ACTIONS.has(p.action)) return null
  const kind = oneLine(p.kind || 'item')
  const title = cut(oneLine(p.title), 120)
  const head = `${cap(kind)} #${p.num} "${title}"`
  const needsUser = p.by === 'agent' && p.awaiting === 'user'
  const lines = []
  const c = p.comment && typeof p.comment === 'object' ? p.comment : null
  // A `created` marker may carry the body's attachments as a comment (voice
  // notes awaiting a transcript) whose own `body` is empty: the prose is still
  // the item body.
  const text = p.action === 'created' ? (body ?? c?.body ?? null) : (c ? c.body : null)
  // Inline refs (src/inline-refs.js) read as their captions in plain text;
  // the attachments are listed below either way.
  const prose = typeof text === 'string' ? inlineRefsToText(text).trim() : ''
  if (prose) lines.push(cut(prose, 500))
  for (const a of Array.isArray(c?.attachments) ? c.attachments : []) {
    const name = oneLine(a?.name) || 'attachment'
    lines.push(String(a?.mime || '').startsWith('audio/') ? `[voice note ${name}]` : `[attachment ${name}]`)
  }
  let first
  if (p.action === 'created') first = needsUser ? `📌 Needs you — ${kind} #${p.num}: ${title}` : `📌 New ${kind} #${p.num}: ${title}`
  else if (p.action === 'commented') first = needsUser ? `📌 Needs you — ${kind} #${p.num} "${title}" — ${actor} asked:` : `📌 ${head} — ${actor} commented:`
  else if (p.action === 'closed') first = `✅ ${head} closed as ${p.resolution ?? 'closed'}`
  else first = `↩️ ${head} reopened by ${actor}`
  return [first, ...lines].join('\n')
}
