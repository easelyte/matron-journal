// Integration text: who may read what an integration wrote (spec: tagging,
// framing, withholding). The one place that decides it. Every route that
// returns an item, a comment or an item's text calls one of the shape
// functions below with a reader classified once per request (readerOf).
//
// Integration text is every string an integration supplied and every copy
// the journal makes of one: an item's title, body, action labels, labels,
// links, chosen_action and chosen_actions when the item was filed by an
// integration (filed_by_device_id), the body of a comment an integration
// wrote, and the copied label on a tap comment whose source_device_id is an
// integration.
// A recommended action and its reason are dropped wherever labels are replaced.
//
//   client                  the text, with `source`
//   any agent, item still   the item is left out (a read by id answers 404),
//     owned by a feed       with or without the framing feature; an
//                           agent's write to it answers 404 too
//                           (agentMayWrite)
//   framing agent           the text, with `source`: the user's own agent
//                           whose bridge declared integration_framing, on
//                           the user's own item
//   any other agent         every string replaced by WITHHELD_TEXT (labels
//                           and action labels by WITHHELD_LABEL, links
//                           dropped), `source` kept
//   org_peer, handover_copy the item is left out
//   federation              every string replaced by FEDERATION_TEXT, no
//                           `source`, no device ids
//
// The bridge frames only text that carries `source`, so a route that
// returns integration text without it is a bug.
import { presentStoredApproval, frameNeedsApprovalShaping } from './approval-present.js'
import { deviceFeatures } from './db.js'
import { INTEGRATION_SYSTEM_PREFIX } from './integrations.js'

export const WITHHELD_TEXT = '[integration text withheld: this bridge does not frame it]'
export const WITHHELD_LABEL = '[withheld]'
export const FEDERATION_TEXT = '[integration text not shared across journals]'
export const FRAMING_FEATURE = 'integration_framing'

// rowToItem and rowToComment drop the internal columns this module needs
// (filed_by_device_id, source_device_id, user_id) from the wire shape and
// keep them here instead: a symbol key, so JSON never carries it and an
// object spread keeps it.
// {filedBy, userId} on an item, {sourceDevice, userId} on a comment, plus
// `ownerConvoId` on an item whose wire shape blanks its owner.
export const INTEGRATION_META = Symbol('integrationMeta')
const metaOf = (obj) => obj[INTEGRATION_META] ?? null

const READER_KINDS = new Set(['client', 'framing_agent', 'agent', 'org_peer', 'handover_copy', 'federation'])

// Classifies the caller once per request. `who` is the authenticated caller
// ({kind, userId, deviceId}); `itemUserId` says whose items the request
// reads when they are not the caller's own (a shared or granted mission):
// another person's item is never framed for the caller's agent. `as` names
// one of the readers that have no `who` (org_peer, handover_copy,
// federation). Anything that is not a client reads as an agent, so an
// unknown caller fails closed.
// A reader caches what it looks up, so it lives for one request.
export function readerOf(db, who, { itemUserId = null, as = null } = {}) {
  let kind
  if (as != null) {
    if (!READER_KINDS.has(as)) throw new Error(`unknown reader: ${as}`)
    kind = as
  } else if (who?.kind === 'client') kind = 'client'
  else {
    const own = itemUserId == null || itemUserId === who?.userId
    const features = own && Number.isInteger(who?.deviceId) ? deviceFeatures(db, who.deviceId) : null
    kind = features?.includes(FRAMING_FEATURE) ? 'framing_agent' : 'agent'
  }
  return { db, kind, userId: who?.userId ?? null, deviceId: Number.isInteger(who?.deviceId) ? who.deviceId : null, sources: new Map(), feeds: null, events: new Map(), comments: new Map() }
}

const isAgentReader = (reader) => reader.kind === 'agent' || reader.kind === 'framing_agent'

// The reader as approval-present.js knows it: one of the owner's clients,
// an agent device, or anyone else (who is shown no approval that an agent
// would have to understand).
const approvalReader = (reader) => (reader.kind === 'client' ? { kind: 'client' }
  : isAgentReader(reader) ? { kind: 'agent', deviceId: reader.deviceId } : { kind: reader.kind })

// The integration's tag for `deviceId`, or null when it is not one.
// Memoised per reader: a page names a handful of filing devices.
function sourceFor(reader, deviceId) {
  if (!Number.isInteger(deviceId) || deviceId <= 0) return null
  if (!reader.sources.has(deviceId)) {
    const row = reader.db.prepare(`SELECT d.kind, d.name, i.slug, i.display_name FROM devices d
      LEFT JOIN integrations i ON i.device_id = d.id AND i.removed_at IS NULL WHERE d.id=?`).get(deviceId)
    let source = null
    if (row?.kind === 'integration') {
      source = row.display_name == null
        ? { type: 'integration', slug: null, display_name: row.name, device_id: deviceId }
        : { type: 'integration', slug: row.slug ?? null, display_name: row.display_name }
    }
    reader.sources.set(deviceId, source)
  }
  return reader.sources.get(deviceId)
}

// Is `convoId` an integration's feed? Every feed id is read in one go, the
// first time a request needs one (the partial index on system keeps it to
// the system conversations).
function isFeed(reader, convoId) {
  if (typeof convoId !== 'string' || !convoId) return false
  reader.feeds ??= new Set(reader.db.prepare('SELECT id FROM conversations WHERE system LIKE ?')
    .all(`${INTEGRATION_SYSTEM_PREFIX}%`).map((r) => r.id))
  return reader.feeds.has(convoId)
}

// An item an agent may not see at all: still owned by an integration feed
// (filed and not yet moved, pending_owner items included). The owner's
// device is the integration while the feed owns it, so either says so.
function feedOwned(reader, item) {
  const owner = metaOf(item)?.ownerConvoId ?? item.owner_convo_id ?? item.origin_convo_id
  return isFeed(reader, owner) || sourceFor(reader, item.origin_device_id) != null
}


// What the reader gets of integration text on an item of `userId`:
// 'text' (with source), 'withheld' (placeholders, with source), 'omit' or
// 'federation'.
function treatment(reader, userId) {
  switch (reader.kind) {
    case 'client': return 'text'
    case 'framing_agent': return userId == null || userId === reader.userId ? 'text' : 'withheld'
    case 'agent': return 'withheld'
    case 'federation': return 'federation'
    default: return 'omit'
  }
}

// A tap sent without words of its own stores the label it chose as its
// body (items-http.js): that body is the copied label, not the user's words.
function tapBodyIsLabel(c) {
  if (!c || typeof c.body !== 'string') return false
  const action = c.action ?? c.meta?.action ?? null
  const selected = Array.isArray(c.selected) ? c.selected : Array.isArray(c.meta?.selected) ? c.meta.selected : null
  const labels = selected ?? (typeof action === 'string' ? [action] : null)
  return labels != null && c.body.trim() === labels.join(', ')
}

const placeholderOf = (how) => (how === 'federation' ? FEDERATION_TEXT : WITHHELD_TEXT)
const labelOf = (how) => (how === 'federation' ? FEDERATION_TEXT : WITHHELD_LABEL)
const replaceText = (v, how) => (typeof v === 'string' && v !== '' ? placeholderOf(how) : v)
const replaceLabel = (v, how) => (typeof v === 'string' ? labelOf(how) : v)
const replaceLabels = (list, how) => (Array.isArray(list) ? list.map((a) => replaceLabel(a, how)) : list)
// A recommendation names one label among placeholders that all read the
// same, and its reason is text about them: a reader that gets placeholders
// gets no recommendation. Only the keys the row carries are touched.
function withholdRecommendation(out) {
  if ('recommended_action' in out) out.recommended_action = null
  if ('recommended_reason' in out) out.recommended_reason = null
}

// Every integration string of an item, replaced. Only the keys the row
// carries are touched, so a route that selects a few columns keeps its shape.
function withholdItem(item, how) {
  const out = { ...item }
  if ('title' in out) out.title = replaceText(out.title, how)
  if ('body' in out) out.body = replaceText(out.body, how)
  if ('actions' in out) out.actions = replaceLabels(out.actions, how)
  if ('labels' in out) out.labels = replaceLabels(out.labels, how)
  if ('links' in out) out.links = Array.isArray(out.links) ? [] : out.links
  if ('chosen_action' in out) out.chosen_action = replaceLabel(out.chosen_action, how)
  if ('chosen_actions' in out) out.chosen_actions = replaceLabels(out.chosen_actions, how)
  withholdRecommendation(out)
  // A project decision's `answer` (projects-feed.js) can be a tapped label.
  if ('answer' in out) out.answer = replaceText(out.answer, how)
  return out
}

// Strips the internal columns a route selected for shaping. A route whose
// answer leaves the owner out (it shows '' instead) selects it as
// owner_convo_id.
function stripItem(item) {
  const { filed_by_device_id: _f, pending_owner: _p, owner_convo_id: _o, ...rest } = item
  return rest
}

// The item as `reader` may see it, or null when it must be left out.
// `item` is a rowToItem result, or a row from a route's own SQL that carries
// filed_by_device_id and origin_convo_id or owner_convo_id (missing ones
// throw: a route that forgets them would hand text out unchecked).
export function shapeItem(reader, item) {
  if (item == null) return item
  const meta = metaOf(item)
  if (!meta && !('filed_by_device_id' in item)) throw new Error('shapeItem: row has no filed_by_device_id')
  const filedBy = meta ? meta.filedBy : item.filed_by_device_id
  const userId = meta?.userId ?? item.user_id ?? null
  const out = stripItem(item)
  if (isAgentReader(reader)) {
    if (!('origin_convo_id' in item) && !('owner_convo_id' in item) && meta?.ownerConvoId === undefined) throw new Error('shapeItem: row has no origin_convo_id')
    if (feedOwned(reader, item)) return null
  }
  const source = sourceFor(reader, filedBy)
  if (!source) return out
  const how = treatment(reader, userId)
  if (how === 'omit') return null
  if (how === 'text') return { ...out, source }
  const shaped = withholdItem(out, how)
  if (how === 'federation') {
    delete shaped.source
    return shaped
  }
  return { ...shaped, source }
}

// May an agent write to `item`? Not while an integration feed still owns
// it (pending_owner items included), whether or not its bridge frames:
// writes are hidden the same way reads are. The caller answers exactly as
// for a missing item (404), before it changes anything, so the answer does
// not tell the agent the item exists. `item` is any item row or rowToItem
// result that carries origin_convo_id (or owner_convo_id) and
// origin_device_id. `reader`: the request's reader, to reuse its caches.
export function agentMayWrite(db, item, reader = null) {
  if (item == null) return false
  if (!('origin_convo_id' in item) && !('owner_convo_id' in item) && metaOf(item)?.ownerConvoId === undefined) throw new Error('agentMayWrite: row has no origin_convo_id')
  return !feedOwned(reader ?? { db, sources: new Map(), feeds: null }, item)
}

// May `who` write to `item`? The user's apps always may (this rule does not
// narrow them); anything else is held to agentMayWrite.
export const mayWriteItem = (db, who, item, reader = null) => who?.kind === 'client' || agentMayWrite(db, item, reader ?? who?.reader ?? null)

// shapeItem over a list, leaving out what the reader may not see.
export const shapeItems = (reader, items) => items.map((i) => shapeItem(reader, i)).filter((i) => i != null)

// The comment as `reader` may see it. The comment is integration text when
// its source_device_id is an integration: its body when the integration
// wrote it, the copied label when it is the user's tap on an integration's
// button (the user's own words in a tap stay theirs). `itemUserId`: the
// owner of the comment's item, when the comment does not carry it.
export function shapeComment(reader, comment, { itemUserId = null } = {}) {
  if (comment == null) return comment
  const meta = metaOf(comment)
  if (!meta && !('source_device_id' in comment)) throw new Error('shapeComment: row has no source_device_id')
  const sourceDevice = meta ? meta.sourceDevice : comment.source_device_id
  const { source_device_id: _s, ...stored } = comment
  // Before anything else: a signed tap's approval as this reader may see it
  // (approval-present.js). Every comment an item route answers with, and
  // every search hit, passes here.
  const out = presentStoredApproval(reader.db, stored, approvalReader(reader))
  // A tap that names no source (one stored before the tap path stamped it)
  // copies the label of what it answered: the comment its reply_to names,
  // else the item's own buttons, whose labels are its filer's.
  const source = sourceFor(reader, sourceDevice) ?? (isTap(out) ? tapSource(reader, out) : null)
  if (!source) return out
  const how = treatment(reader, meta?.userId ?? itemUserId)
  if (how === 'omit') return null
  if (how === 'text') return { ...out, source }
  const shaped = { ...out }
  if ('body' in shaped && (out.author !== 'user' || tapBodyIsLabel(out))) shaped.body = out.author === 'user' ? replaceLabel(shaped.body, how) : replaceText(shaped.body, how)
  if ('action' in shaped) shaped.action = replaceLabel(shaped.action, how)
  if ('selected' in shaped) shaped.selected = replaceLabels(shaped.selected, how)
  if ('actions' in shaped) shaped.actions = replaceLabels(shaped.actions, how)
  if ('chosen_action' in shaped) shaped.chosen_action = replaceLabel(shaped.chosen_action, how)
  if ('chosen_actions' in shaped) shaped.chosen_actions = replaceLabels(shaped.chosen_actions, how)
  withholdRecommendation(shaped)
  // A signed tap's statement names the label it copied. It cannot be edited
  // without breaking its signature, so a reader that gets a placeholder gets
  // no approval at all. (An integration's item never asks for step-up, so no
  // check that needs the signature loses it.)
  if (isTap(out) && shaped.approval != null) shaped.approval = null
  if (shaped.meta && typeof shaped.meta === 'object') {
    const m = { ...shaped.meta }
    if ('action' in m) m.action = replaceLabel(m.action, how)
    if ('selected' in m) m.selected = replaceLabels(m.selected, how)
    shaped.meta = m
  }
  if (how === 'federation') {
    delete shaped.source
    return shaped
  }
  return { ...shaped, source }
}

// The source of the label an unstamped tap copied (see shapeComment).
function tapSource(reader, c) {
  if (typeof c.reply_to === 'string' && c.reply_to) return commentSource(reader, c.reply_to)
  return sourceFor(reader, eventItem(reader, c.item_id)?.filed_by_device_id)
}

function isTap(c) {
  if (c.author !== 'user') return false
  if (c.action != null || c.selected != null) return true
  const m = c.meta
  return !!m && typeof m === 'object' && (m.action != null || m.selected != null)
}

export const shapeComments = (reader, comments, opts) => comments.map((c) => shapeComment(reader, c, opts)).filter((c) => c != null)

// One string of an item for a reader that carries no `source` with it (a
// title in a prompt, a snippet): the text, a placeholder, or null when the
// item is left out. Without a tag the bridge cannot frame it, so every
// agent gets the placeholder, a framing one included. `ownerConvoId` /
// `ownerDeviceId`: the item's owner, for the feed check.
export function shapeText(reader, text, filedBy, { ownerConvoId = null, ownerDeviceId = null } = {}) {
  if (isAgentReader(reader) && feedOwned(reader, { origin_convo_id: ownerConvoId, origin_device_id: ownerDeviceId })) return null
  if (!sourceFor(reader, filedBy)) return text
  if (reader.kind === 'client') return text
  if (isAgentReader(reader)) return replaceText(text, 'withheld')
  if (reader.kind === 'federation') return replaceText(text, 'federation')
  return null
}

// The tag a route attaches next to text it shaped with shapeText, for a
// reader that is shown it (clients and agents); null otherwise.
export function sourceOf(reader, filedBy) {
  if (reader.kind === 'federation' || reader.kind === 'org_peer' || reader.kind === 'handover_copy') return null
  return sourceFor(reader, filedBy)
}

// The item an event is about, as stored now: memoised per reader.
function eventItem(reader, itemId) {
  if (typeof itemId !== 'string') return null
  if (!reader.events.has(itemId)) {
    reader.events.set(itemId, reader.db.prepare('SELECT user_id, filed_by_device_id, origin_convo_id, origin_device_id FROM items WHERE id=?').get(itemId) ?? null)
  }
  return reader.events.get(itemId)
}

function commentSource(reader, commentId) {
  if (typeof commentId !== 'string') return null
  if (!reader.comments.has(commentId)) {
    const row = reader.db.prepare('SELECT source_device_id FROM item_comments WHERE id=?').get(commentId)
    reader.comments.set(commentId, row?.source_device_id ?? null)
  }
  return sourceFor(reader, reader.comments.get(commentId))
}

// The old-client fallback text of an integration's item, for a reader that
// gets placeholders. Its first line names the item by title, which is
// withheld; what follows is the comment it quotes. Words that are not the
// integration's stay (a user's reply or a tap with words of its own, an
// agent's follow-up), so an old client still reads them; anything else after
// the first line (an integration's comment, a tap whose words are only the
// copied label) is withheld. The
// quoted comment is found through `comment_id` (items-http.js); a fallback
// without one keeps only its first line. Fails closed: a first line that
// does not read as composed is withheld whole.
const FALLBACK_HEAD = /^(.*?#\d+ ")(.*)(" (?:— .+ (?:asked|commented):|closed as .+|reopened by .+))$/
function fallbackBody(reader, p, how) {
  const whole = replaceText(p.body, how)
  if (typeof p.body !== 'string' || p.action === 'created') return whole
  const [first, ...rest] = p.body.split('\n')
  // The title as it was when the line was written: between `#<num> "` and
  // the line's fixed ending (items-marker.js itemFallbackText), not the
  // item's title now, which may have changed since. Greedy, so a title that
  // itself holds such an ending is withheld with it.
  const m = FALLBACK_HEAD.exec(first)
  if (!m) return whole
  const head = `${m[1]}${replaceText(m[2] || '-', how)}${m[3]}`
  if (!rest.length) return head
  const c = typeof p.comment_id === 'string'
    ? reader.db.prepare('SELECT author, body, meta, source_device_id FROM item_comments WHERE id=?').get(p.comment_id)
    : null
  let meta = null
  try { meta = c?.meta ? JSON.parse(c.meta) : null } catch { meta = null }
  const asTap = { body: c?.body, meta }
  // A user's words are theirs unless they are only the copied label; anyone
  // else's are the integration's when it is the comment's source.
  const ownWords = !!c && (c.author === 'user' ? !tapBodyIsLabel(asTap) : c.source_device_id == null)
  return ownWords ? [head, ...rest].join('\n') : [head, replaceText(rest.join('\n'), how)].join('\n')
}

// A stored event as `reader` may receive it, or null when it must not. Item
// markers and their old-client fallback text carry an item's text; feed
// messages (an `integration:` sender) reach no agent. Every other event is
// returned as it is.
export function shapeEvent(reader, event) {
  if (event == null) return event
  const agent = reader.kind !== 'client'
  if (agent && typeof event.sender === 'string' && event.sender.startsWith(INTEGRATION_SYSTEM_PREFIX)) return null
  if (!event.payload || typeof event.payload !== 'object') return event
  const marker = event.type === 'item'
  // An item marker's comment says whether the tap was signed and by which
  // key: as this reader may see it (approval-present.js), before any of
  // the returns below.
  if (marker && event.payload.comment && typeof event.payload.comment === 'object') {
    const c = presentStoredApproval(reader.db, event.payload.comment, approvalReader(reader))
    if (c !== event.payload.comment) event = { ...event, payload: { ...event.payload, comment: c } }
  }
  const p = event.payload
  const fallback = event.type === 'text' && p.fallback_for === 'item'
  if (!marker && !fallback) return event
  const row = eventItem(reader, p.item_id)
  if (!row) return event
  if (agent && feedOwned(reader, row)) return null
  const itemSource = sourceFor(reader, row.filed_by_device_id)
  // The comment the event delivers: the marker's `comment`, or the id its
  // fallback text quotes (items-http.js).
  const commentId = marker ? (p.comment && typeof p.comment === 'object' ? p.comment.id : null) : p.comment_id
  const cSource = commentSource(reader, commentId)
  if (!itemSource && !cSource) return event
  const how = treatment(reader, row.user_id)
  if (how === 'omit') return null
  const tagged = how !== 'federation'
  let payload = { ...p }
  // A stored marker carries its tags (tagItemMarker); a reader without them
  // gets none.
  if (!tagged) {
    delete payload.source
    if (payload.comment && typeof payload.comment === 'object') {
      const { source: _s, ...c } = payload.comment
      payload.comment = c
    }
  }
  if (fallback) {
    // The fallback text quotes the item's title, its body or a comment, so
    // it is integration text whenever the item is, or the comment it quotes.
    if (how !== 'text') payload.body = itemSource ? fallbackBody(reader, p, how) : replaceText(payload.body, how)
    if (tagged) payload.source = itemSource ?? cSource
    return { ...event, payload }
  }
  if (itemSource) {
    if (how !== 'text') {
      payload = withholdItem(payload, how)
      if ('origin_convo_title' in payload && isFeed(reader, payload.origin_convo_id)) payload.origin_convo_title = replaceText(payload.origin_convo_title, how)
    }
    if (tagged) payload.source = itemSource
    // A tap on the item's own buttons copies one of its labels, whether or
    // not the comment row names the integration. A tap on a follow-up's
    // buttons copies the follow-up's, which are the integration's only when
    // it wrote that follow-up.
    const c = payload.comment
    if (how !== 'text' && !cSource && c && typeof c === 'object' && (c.action != null || c.selected != null)
      && (typeof c.reply_to !== 'string' || !c.reply_to || commentSource(reader, c.reply_to))) {
      payload.comment = {
        ...c, action: replaceLabel(c.action, how), ...('selected' in c && { selected: replaceLabels(c.selected, how) }),
        ...(tapBodyIsLabel(c) && { body: replaceLabel(c.body, how) }),
      }
    }
  }
  if (cSource) {
    // A tap copies the integration's label; any other comment from one is
    // the integration's own words.
    const c = { ...payload.comment }
    if (how !== 'text') {
      if (c.action != null || c.selected != null) {
        if (tapBodyIsLabel(c)) c.body = replaceLabel(c.body, how)
        c.action = replaceLabel(c.action, how)
        if ('selected' in c) c.selected = replaceLabels(c.selected, how)
      } else c.body = replaceText(c.body, how)
      if ('actions' in c) c.actions = replaceLabels(c.actions, how)
      if ('chosen_action' in c) c.chosen_action = replaceLabel(c.chosen_action, how)
      if ('chosen_actions' in c) c.chosen_actions = replaceLabels(c.chosen_actions, how)
      withholdRecommendation(c)
    }
    if (tagged) c.source = cSource
    payload.comment = c
  }
  return { ...event, payload }
}

// A route's answer with its `item`/`items`/`comment`/`comments` shaped for
// the caller: for routes that answer with plain json() rather than the items
// module's own reply. Uses `who.reader` when the route already made one.
export function shapeReply(db, who, body) {
  const reader = who.reader ?? readerOf(db, who)
  const out = { ...body }
  if (out.item) out.item = shapeItem(reader, out.item)
  if (Array.isArray(out.items)) out.items = shapeItems(reader, out.items)
  if (out.comment) out.comment = shapeComment(reader, out.comment)
  if (Array.isArray(out.comments)) out.comments = shapeComments(reader, out.comments)
  return out
}

// SQL: item `alias` was not filed by an integration. For text that goes to
// an agent with no place for a `source` (a title quoted into a routine's
// prompt): there the item is left out rather than sent untagged.
export const notIntegrationFiledSql = (alias = 'i') =>
  `NOT EXISTS (SELECT 1 FROM devices ifd WHERE ifd.id = ${alias}.filed_by_device_id AND ifd.kind = 'integration')`

// SQL: item `alias` is still owned by an integration feed, feedOwned's
// test in SQL (the owner conversation is a feed, or the owner device is an
// integration). A list an agent reads that pages or counts in SQL leaves
// these rows out there (feedSieveSql), so a row shapeItem would drop never
// takes a page slot or a place in a count.
export const feedOwnedSql = (alias = 'i') =>
  `(EXISTS (SELECT 1 FROM conversations ifc WHERE ifc.id = ${alias}.origin_convo_id AND ifc.system LIKE '${INTEGRATION_SYSTEM_PREFIX}%')
    OR EXISTS (SELECT 1 FROM devices iod WHERE iod.id = ${alias}.origin_device_id AND iod.kind = 'integration'))`

// `AND NOT feedOwnedSql` when `reader` is an agent (the readers shapeItem
// drops a feed-owned item for), else ''.
export const feedSieveSql = (reader, alias = 'i') => (isAgentReader(reader) ? `AND NOT ${feedOwnedSql(alias)}` : '')

// The tags an item marker carries, set when it is written: `source` for an
// item an integration filed, `comment.source` when the comment it delivers
// is integration text (the integration's own comment, or a tap copying one
// of its labels). Read from the stored columns (items.filed_by_device_id,
// item_comments.source_device_id) and never taken from the payload: a tag a
// writer put there is dropped first. Mutates `payload` (a marker payload the
// journal just built) and returns it. journal.js append() calls it for every
// `item` event, so every marker builder is covered.
//
// An integration root: the marker of the user's reply or tap on an item an
// integration filed (action 'commented', the comment the user's). A turn
// that begins on it began on integration text, which the lineage verifier
// can tell from `integration_root: true` without looking the item up; a tap
// also carries `tap: true` (the bridge words it as a button the user
// tapped, never as their own words). Both derived from the stored rows
// (filed_by_device_id, the comment's author and meta), like the tags.
export function tagItemMarker(db, payload) {
  if (!payload || typeof payload !== 'object') return payload
  delete payload.source
  delete payload.integration_root
  delete payload.tap
  const reader = { db, sources: new Map() }
  const row = typeof payload.item_id === 'string'
    ? db.prepare('SELECT filed_by_device_id FROM items WHERE id=?').get(payload.item_id)
    : null
  const itemSource = sourceFor(reader, row?.filed_by_device_id)
  if (itemSource) payload.source = itemSource
  const c = payload.comment
  if (c && typeof c === 'object') {
    const { source: _s, ...rest } = c
    const cRow = typeof c.id === 'string'
      ? db.prepare('SELECT source_device_id, author, meta FROM item_comments WHERE id=? AND item_id=?').get(c.id, payload.item_id)
      : null
    const cSource = sourceFor(reader, cRow?.source_device_id)
    payload.comment = cSource ? { ...rest, source: cSource } : rest
    if (itemSource && payload.action === 'commented' && cRow?.author === 'user') {
      payload.integration_root = true
      let meta = null
      try { meta = cRow.meta == null ? null : JSON.parse(cRow.meta) } catch { /* no tap without a readable meta */ }
      if (typeof meta?.action === 'string') payload.tap = true
    }
  }
  return payload
}

// Does a stored or live event carry integration text about an item (the
// marker of an item an integration filed, or of a comment an integration
// is the source of, or the marker's old-client fallback text)? Cheap for
// every other event: no query unless it names an item.
export function concernsIntegrationItem(db, event) {
  const p = event?.payload
  if (!p || typeof p !== 'object' || typeof p.item_id !== 'string') return false
  const marker = event.type === 'item'
  if (!marker && !(event.type === 'text' && p.fallback_for === 'item')) return false
  if (db.prepare(`SELECT 1 FROM items i JOIN devices d ON d.id = i.filed_by_device_id AND d.kind = 'integration'
    WHERE i.id=?`).get(p.item_id)) return true
  const commentId = marker ? (p.comment && typeof p.comment === 'object' ? p.comment.id : null) : p.comment_id
  if (typeof commentId !== 'string') return false
  return !!db.prepare(`SELECT 1 FROM item_comments ic JOIN devices d ON d.id = ic.source_device_id AND d.kind = 'integration'
    WHERE ic.id=?`).get(commentId)
}

// Live fan-out (hub.broadcastJournal): for an event about an integration
// item, or an item marker whose signed tap not every agent may be shown
// (approval-present.js), a function giving the frame one agent connection may receive (null:
// none), shaped for that device as it is now (its features read at this
// delivery, so a hello that dropped integration_framing counts at once).
// One shape per device, however many sockets it has. null for every other
// event, which keeps the hub's one shared string for all agents.
export function liveShaper(db, frame) {
  if (!concernsIntegrationItem(db, frame) && !frameNeedsApprovalShaping(db, frame)) return null
  const byDevice = new Map()
  return (conn) => {
    if (!byDevice.has(conn.deviceId)) {
      const reader = readerOf(db, { kind: conn.kind, userId: conn.userId, deviceId: conn.deviceId })
      byDevice.set(conn.deviceId, shapeEvent(reader, frame))
    }
    return byDevice.get(conn.deviceId)
  }
}

// shapeEvent over a list of stored events, leaving out what the reader may
// not receive.
export const shapeEvents = (reader, events) => events.map((e) => shapeEvent(reader, e)).filter((e) => e != null)
