// Who owns an integration's item, and when it moves (spec: integration
// identities §5.2).
//
// An item an integration files is owned by its feed and awaits the user.
// Nothing is delivered to any agent until the user acts on it: their typed
// reply, or a tap on a question's action (a Seen tap on a notice only
// closes it). Then the journal moves the item to the user's live
// Coordinator, in the same transaction as the write, with a thread line
// written by the journal itself (device 0) and no offer or accept step, and
// the reply's marker is delivered there as the Coordinator's turn.
//
// Live Coordinator: user_settings.coordinator_convo_id is set, that
// conversation is not a system conversation, and its agent device is a box
// (kind 'agent') whose bridge last declared integration_framing. Only a
// bridge declares features, on hello, so a box that only uses HTTP is never
// a live owner.
//
// With none, the reply or tap is stored all the same (the user's words are
// theirs), the item stays where it is with pending_owner set, and its
// marker is held in integration_held_markers: never appended to any
// conversation, so no device cursor replays it. When a Coordinator becomes
// live (the pointer is set to a qualifying conversation, or its bridge says
// hello with the feature) every pending item moves there and the held
// markers are written there in id order, in one transaction.
//
// The owner check: an item already moved is checked again on the user's
// next reply or tap. Its owner keeps it only if it is the live Coordinator
// now (the pointer names it and it qualifies as above). Any other owner, a
// conversation that is gone, a system one, one whose box no longer declares
// the feature, a former Coordinator, or a session the item was handed to,
// is no live owner: the item moves to the live Coordinator, or waits as
// pending_owner where it is. So with the pointer cleared every reply or tap
// waits, even when the former Coordinator's box still frames.
//
// The Coordinator moving: when the pointer changes, the open
// integration-filed items its old conversation owns move to the new one in
// the same transaction (coordinator.js), whether or not its box frames yet:
// they follow the pointer, and the thread line says whether replies go
// there now or wait until it can take them. Cleared, they stay, and the
// next reply or tap on one is pending_owner (above).
//
// Privacy: no automatic move takes an item out of a private box's
// conversation into one ordinary agents can read (src/privacy.js), as a
// handover cannot (item-handover.js privacyMatches): the thread may hold a
// private agent's words. Such an item stays where it is, and a reply on it
// waits as pending_owner until a Coordinator it may move to is live. A move
// into a private conversation is allowed, and the marker the old
// conversation gets for it names no destination.
//
// A move settles any handover offer still open on the item: it was made on
// behalf of an owner that no longer holds it.
//
// Order: whenever held replies are released, every pending item's are, in
// hold id order across items, so the Coordinator hears the user's replies
// in the order they gave them. A reply the user withdrew while it was held
// is dropped at release: no marker, no turn.
import { append, broadcastAppended } from './journal.js'
import { getItem, getComment, insertComment, requestTurn, NOTICE_ACTION } from './items.js'
import { itemMarkerPayload, itemFallbackPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { privateOwnedConvo, markerTitleAllowed } from './privacy.js'
import { deviceFeatures } from './db.js'
import { FRAMING_FEATURE } from './integration-text.js'
import { INTEGRATION_SYSTEM_PREFIX } from './integrations.js'
import { convoLabel } from './item-handover.js'
import { presentWithdrawn } from './withdrawn-comments.js'
import { wakeConvoAgent } from './wake.js'

const JOURNAL = 'journal'
const JOURNAL_DEVICE = 0

// The box of `convoId` when it can own an integration's item now: one of
// the user's conversations, not a system one, whose agent device is a box
// that declared integration_framing. null otherwise.
export function liveOwnerDevice(db, userId, convoId) {
  if (typeof convoId !== 'string' || !convoId) return null
  const c = db.prepare(`SELECT c.system, c.agent_device_id, d.kind FROM conversations c
    LEFT JOIN devices d ON d.id = c.agent_device_id AND d.user_id = c.owner_user_id
    WHERE c.id=? AND c.owner_user_id=?`).get(convoId, userId)
  if (!c || c.system != null || c.agent_device_id == null || c.kind !== 'agent') return null
  return deviceFeatures(db, c.agent_device_id)?.includes(FRAMING_FEATURE) ? c.agent_device_id : null
}

// {convoId, deviceId} of the user's live Coordinator, or null.
export function liveCoordinator(db, userId) {
  const convoId = db.prepare('SELECT coordinator_convo_id FROM user_settings WHERE user_id=?').get(userId)?.coordinator_convo_id ?? null
  const deviceId = liveOwnerDevice(db, userId, convoId)
  return deviceId == null ? null : { convoId, deviceId }
}

// SQL: item `alias` was filed by an integration.
const INTEGRATION_FILED = (alias = 'i') => `EXISTS (SELECT 1 FROM devices fd WHERE fd.id = ${alias}.filed_by_device_id AND fd.kind = 'integration')`
// SQL: item `alias` is the safety net's to place when the user acts on it:
// filed by an integration, or owned by an integration's feed, which no
// agent reads (an item another device filed in a conversation since
// adopted, src/integration-manage.js adoptDevice). Its filer stays as is.
const FEED_ITEM = (alias = 'i') => `(${INTEGRATION_FILED(alias)} OR EXISTS (SELECT 1 FROM conversations fc
  WHERE fc.id = ${alias}.origin_convo_id AND fc.system LIKE '${INTEGRATION_SYSTEM_PREFIX}%'))`

// May an item owned by `fromConvoId` move to `toConvoId` without the
// journal asking? Not out of a private box's conversation into an ordinary
// one (the header).
const movable = (db, fromConvoId, toConvoId) => !privateOwnedConvo(db, fromConvoId) || privateOwnedConvo(db, toConvoId)

// Moves item `row` to `toConvoId` (box `toDeviceId`), as a journal-made
// handover: the owner and its device change, filed_convo_id keeps the
// conversation that filed it (the first move only), and a thread line by
// the journal says so. `why`: 'user_acted' (the user's reply or tap),
// 'coordinator_changed' (the pointer moved), 'owner_live' (a pending item
// released). → the line (a comment row).
function moveItem(db, { userId, row, toConvoId, toDeviceId, why, now }) {
  db.prepare(`UPDATE items SET origin_convo_id=?, origin_device_id=?, filed_convo_id=COALESCE(filed_convo_id, origin_convo_id),
      turn_requested_at=NULL, updated_at=? WHERE id=?`).run(toConvoId, toDeviceId, now, row.id)
  // An open offer was made for the owner the item just left: it is off,
  // and `awaiting` stays as it is (the move, not the offer, decides now).
  const offer = db.prepare("SELECT id, to_convo_id FROM item_handovers WHERE item_id=? AND state IN ('awaiting_user','offered')").get(row.id)
  if (offer) db.prepare("UPDATE item_handovers SET state='withdrawn', reason='the item moved', updated_at=? WHERE id=?").run(now, offer.id)
  const from = convoLabel(db, userId, row.origin_convo_id)
  const to = convoLabel(db, userId, toConvoId)
  const lead = why === 'coordinator_changed' ? 'the Coordinator changed' : 'you replied'
  const where = liveOwnerDevice(db, userId, toConvoId) != null ? `Replies now go to ${to}.` : `Replies wait until ${to} can take them.`
  const off = offer ? ` The handover offer to ${convoLabel(db, userId, offer.to_convo_id)} is off.` : ''
  return insertComment(db, {
    itemId: row.id, userId, author: 'agent', deviceId: JOURNAL_DEVICE, kind: 'status', attachments: [], idemKey: null, now,
    body: `**Moved** from ${from} to ${to}: ${lead}. ${where}${off}`,
    meta: { handover: { id: null, stage: 'moved', by: 'journal', why, from_convo_id: row.origin_convo_id, to_convo_id: toConvoId, ...(offer ? { withdrawn_offer_id: offer.id } : {}) } },
  })
}

// Writes held markers `rows` ({id, item_id, payload}, in id order) into
// `convoId` and drops them. Inside the caller's transaction; → what to
// broadcast once it has committed. Each is rebuilt from the item and the
// comment as they are now.
function releaseHeld(db, { userId, rows, convoId }) {
  const out = []
  const items = new Map()
  for (const h of rows) {
    let held = null
    try { held = JSON.parse(h.payload) } catch { /* unreadable: dropped below */ }
    if (!items.has(h.item_id)) items.set(h.item_id, getItem(db, userId, h.item_id))
    const item = items.get(h.item_id)
    const comment = held && typeof held.comment_id === 'string' ? getComment(db, held.comment_id) : null
    // A reply the user withdrew while it was held never went out: it is
    // dropped with its hold, and starts no turn.
    if (item && comment && comment.item_id === h.item_id && comment.withdrawn_at == null) {
      const sender = typeof held.sender === 'string' ? held.sender : JOURNAL
      out.push(...appendUserMarker(db, { userId, convoId, item, comment, action: held.action ?? 'commented', sender, senderDeviceId: held.sender_device_id ?? null, sentTz: held.sent_tz ?? null }))
    }
    db.prepare('DELETE FROM integration_held_markers WHERE id=?').run(h.id)
  }
  return out
}

// Writes the marker of the user's comment `comment` on `item` into
// `convoId`, as if the user had just written it there, followed by its
// old-client text (items-http.js emitMarker does the same on immediate
// delivery). Inside the caller's transaction. → what to broadcast once it
// has committed (deliverReleased); the marker's entry carries `itemId`.
// Also used when the Coordinator takes over an item whose owner is gone
// (src/coordinator-takeover.js).
export function appendUserMarker(db, { userId, convoId, item, comment, action = 'commented', sender, senderDeviceId = null, sentTz = null, extra = null }) {
  const out = []
  const payload = itemMarkerPayload({ item, action, by: 'user', comment: comment ? presentWithdrawn(comment) : null, extra })
  const r = append(db, { userId, convoId, sender, type: ITEM_EVENT_TYPE, payload, sentTz })
  if (r.duplicate) return out
  out.push({ userId, convoId, seq: r.seq, ts: r.ts, sender, type: ITEM_EVENT_TYPE, payload, senderDeviceId, sentTz, itemId: item.id, commentId: comment?.id ?? null })
  const fb = itemFallbackPayload({ item, action, payload, sender })
  if (fb) {
    const f = append(db, { userId, convoId, sender, type: 'text', payload: fb, sentTz })
    if (!f.duplicate) out.push({ userId, convoId, seq: f.seq, ts: f.ts, sender, type: 'text', payload: fb, senderDeviceId, sentTz })
  }
  return out
}

// The marker of the item `itemId`'s update after a move, for the old owner
// (an app viewing it there refreshes from it). Inside the transaction.
function moveMarker(db, { userId, itemId, fromConvoId, line }) {
  let item = getItem(db, userId, itemId)
  // Into a private conversation from one ordinary agents read: the old
  // conversation's marker names no destination (its title, id or box).
  if (!markerTitleAllowed(db, item.origin_convo_id, fromConvoId)) {
    item = { ...item, origin_convo_id: null, origin_convo_title: null }
    line = { ...line, body: '**Moved** to another conversation.' }
  }
  const payload = itemMarkerPayload({ item, action: 'updated', by: 'agent', comment: line })
  const r = append(db, { userId, convoId: fromConvoId, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload })
  return r.duplicate ? null : { userId, convoId: fromConvoId, seq: r.seq, ts: r.ts, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload }
}

// The safety net and the owner check, for the user's reply or tap on item
// `itemId` (already stored, in the caller's transaction). Does nothing for
// an item no integration filed. →
//   null                               not an integration's item
//   {state:'delivered', convoId, fan}  the marker goes to `convoId` (the
//                                      item moved there if it was not
//                                      already); `fan`: held markers
//                                      released before it, to broadcast
//   {state:'pending'}                  no live owner: the caller holds the
//                                      marker (holdMarker)
export function userActed(db, { userId, itemId, now = Date.now() }) {
  const row = db.prepare(`SELECT i.id, i.origin_convo_id, i.origin_device_id, i.pending_owner FROM items i
    WHERE i.id=? AND i.user_id=? AND ${FEED_ITEM('i')}`).get(itemId, userId)
  if (!row) return null
  // Only the live Coordinator owns it after the user acts (the owner check):
  // an owner that is not it, however able its box, does not keep the item.
  // No live Coordinator, or one this item may not move to (privacy): the
  // reply waits.
  const target = liveCoordinator(db, userId)
  if (!target || !movable(db, row.origin_convo_id, target.convoId)) {
    db.prepare('UPDATE items SET pending_owner=1 WHERE id=?').run(itemId)
    return { state: 'pending' }
  }
  const fan = []
  if (target.convoId !== row.origin_convo_id) {
    const line = moveItem(db, { userId, row, toConvoId: target.convoId, toDeviceId: target.deviceId, why: 'user_acted', now })
    const m = moveMarker(db, { userId, itemId, fromConvoId: row.origin_convo_id, line })
    if (m) fan.push(m)
  } else if (row.origin_device_id !== target.deviceId) {
    // Already in the Coordinator conversation, but under a box that has
    // since given it up (revoked, or another box took the conversation):
    // the live box owns it now.
    db.prepare('UPDATE items SET origin_device_id=? WHERE id=?').run(target.deviceId, itemId)
  }
  // Every pending item's held replies go first, this one's included, in
  // hold id order across items: a Coordinator that became live without a
  // release yet (its hello's replay still running) hears them in order.
  // This item's turn is the caller's (the reply's own marker).
  const rel = releaseAll(db, userId, target, now)
  fan.push(...rel.fan)
  return { state: 'delivered', convoId: target.convoId, fan, turns: rel.turns.filter((t) => t.itemId !== itemId) }
}

// What became of the user's reply or tap `commentId` on item `itemId`, for
// an idempotent retry of it: read from what is stored, nothing changed. →
//   null                 not an integration's item, or a notice's Seen tap
//                        (it closed the notice and went nowhere)
//   {state:'pending'}    its marker is still held (no live owner yet)
//   {state:'delivered'}  its marker went out (at the time, or on release)
export function actedOutcome(db, { userId, itemId, commentId }) {
  const row = db.prepare(`SELECT i.kind, i.pending_owner FROM items i WHERE i.id=? AND i.user_id=? AND ${FEED_ITEM('i')}`).get(itemId, userId)
  if (!row) return null
  const meta = JSON.parse(db.prepare('SELECT meta FROM item_comments WHERE id=? AND item_id=?').get(commentId, itemId)?.meta ?? 'null')
  if (row.kind === 'notice' && meta?.action === NOTICE_ACTION && meta.reply_to == null) return null
  const waiting = row.pending_owner === 1 && db.prepare("SELECT 1 FROM integration_held_markers WHERE item_id=? AND json_extract(payload, '$.comment_id')=?").get(itemId, commentId)
  return { state: waiting ? 'pending' : 'delivered' }
}

// Holds the marker of the user's comment `commentId` on a pending item,
// in the caller's transaction. Only what the marker is rebuilt from is kept
// (the item and comment are read again when it is released, so it says
// what they say then).
export function holdMarker(db, { itemId, commentId, sender, senderDeviceId = null, sentTz = null, action = 'commented', now = Date.now() }) {
  db.prepare('INSERT INTO integration_held_markers(item_id, payload, created_at) VALUES(?,?,?)')
    .run(itemId, JSON.stringify({ action, comment_id: commentId, sender, sender_device_id: senderDeviceId, sent_tz: sentTz }), now)
}

// Every pending item of the user moves to their live Coordinator, its flag
// cleared and its held markers written there in id order. Inside the
// caller's transaction (or its own). → what to broadcast after commit:
// {fan, turns: [{itemId, convoId}]}. Nothing when no Coordinator is live.
export function releasePending(db, userId, now = Date.now()) {
  return db.transaction(() => {
    const live = liveCoordinator(db, userId)
    return live ? releaseAll(db, userId, live, now) : { fan: [], turns: [] }
  })()
}

// releasePending's work for the live Coordinator `live`, in the caller's
// transaction. An item that may not move there (privacy) stays pending,
// its replies held.
function releaseAll(db, userId, live, now) {
  const out = { fan: [], turns: [] }
  // Open items only: a closed one keeps its held replies until it is
  // reopened, and the next release takes it then.
  const rows = db.prepare(`SELECT i.id, i.origin_convo_id, i.origin_device_id FROM items i
    WHERE i.user_id=? AND i.pending_owner=1 AND i.state='open' ORDER BY i.id`).all(userId)
    .filter((row) => movable(db, row.origin_convo_id, live.convoId))
  if (rows.length === 0) return out
  for (const row of rows) {
    if (row.origin_convo_id !== live.convoId) {
      const line = moveItem(db, { userId, row, toConvoId: live.convoId, toDeviceId: live.deviceId, why: 'owner_live', now })
      const m = moveMarker(db, { userId, itemId: row.id, fromConvoId: row.origin_convo_id, line })
      if (m) out.fan.push(m)
    }
    // Also when it was already in the Coordinator conversation (a box that
    // took it over by upsert): the live box is its owner now.
    db.prepare('UPDATE items SET pending_owner=0, origin_device_id=? WHERE id=?').run(live.deviceId, row.id)
  }
  // In id order across items, so the Coordinator hears the user's
  // replies in the order they gave them.
  const held = db.prepare(`SELECT h.id, h.item_id, h.payload FROM integration_held_markers h JOIN items i ON i.id = h.item_id
    WHERE i.user_id=? AND i.id IN (SELECT value FROM json_each(?)) ORDER BY h.id`).all(userId, JSON.stringify(rows.map((r) => r.id)))
  const released = releaseHeld(db, { userId, rows: held, convoId: live.convoId })
  out.fan.push(...released)
  // A turn for each item a reply was released on (a withdrawn one is not).
  for (const itemId of new Set(released.filter((f) => f.type === ITEM_EVENT_TYPE && f.itemId).map((f) => f.itemId))) out.turns.push({ itemId, convoId: live.convoId })
  return out
}

// Is the user's comment `commentId` held, waiting for a live owner?
export const isHeldComment = (db, commentId) =>
  !!db.prepare("SELECT 1 FROM integration_held_markers WHERE json_extract(payload, '$.comment_id')=? LIMIT 1").get(commentId)

// Open integration-filed items owned by `fromConvoId` move to `toConvoId`,
// in the caller's transaction (the pointer change's). The new conversation
// must be able to own an item (one of the user's, not a system one, with an
// agent); otherwise they stay. Its box need not frame yet: the thread line
// says replies wait until it can. An item that may not move there
// (privacy) stays. → what to broadcast after commit.
export function moveCoordinatorItems(db, userId, fromConvoId, toConvoId, now = Date.now()) {
  const fan = []
  if (!fromConvoId || !toConvoId || fromConvoId === toConvoId) return fan
  const to = db.prepare('SELECT agent_device_id, system FROM conversations WHERE id=? AND owner_user_id=?').get(toConvoId, userId)
  if (!to || to.system != null || to.agent_device_id == null) return fan
  // A conversation can name a box that no longer exists (revoking deletes
  // the device row, and nothing clears the pointer): no owner to move to.
  if (!db.prepare('SELECT 1 FROM devices WHERE id=?').get(to.agent_device_id)) return fan
  const rows = db.prepare(`SELECT i.id, i.origin_convo_id, i.origin_device_id FROM items i
    WHERE i.user_id=? AND i.origin_convo_id=? AND i.state='open' AND ${INTEGRATION_FILED('i')} ORDER BY i.id`).all(userId, fromConvoId)
  if (!movable(db, fromConvoId, toConvoId)) return fan
  for (const row of rows) {
    const line = moveItem(db, { userId, row, toConvoId, toDeviceId: to.agent_device_id, why: 'coordinator_changed', now })
    const m = moveMarker(db, { userId, itemId: row.id, fromConvoId, line })
    if (m) fan.push(m)
  }
  return fan
}

// After commit: the collected markers go out, and each item whose held
// reply was released is the Coordinator's turn (its box woken, the item
// marked queued, as a user's write does).
export function deliverReleased(ctx, { fan = [], turns = [] } = {}) {
  const { db, hub } = ctx
  for (const f of fan) {
    try {
      if (hub) broadcastAppended(db, hub, f)
    } catch (err) {
      console.error('integration-owner: broadcast failed (already committed)', err)
    }
  }
  const woken = new Set()
  for (const t of turns) {
    // The ask belongs to the last user comment released on the item, so a
    // bridge that steers that reply can say it took it (items.js takeTurnRequest).
    const lastMarker = fan.findLast((f) => f.type === ITEM_EVENT_TYPE && f.itemId === t.itemId && f.commentId)
    try { requestTurn(db, t.itemId, Date.now(), lastMarker?.commentId ?? null) } catch (err) { console.error('integration-owner: turn request stamp failed', err) }
    if (woken.has(t.convoId)) continue
    woken.add(t.convoId)
    const userId = db.prepare('SELECT user_id FROM items WHERE id=?').get(t.itemId)?.user_id
    if (userId != null && hub) {
      try { wakeConvoAgent({ db, hub, waker: ctx.waker ?? null }, userId, t.convoId) } catch (err) { console.error('integration-owner: wake failed', err) }
    }
  }
}

// The hello of `deviceId` declared integration_framing: if it hosts the
// user's Coordinator conversation, that Coordinator is live now and the
// pending items go to it. → what releasePending returned (empty when this
// is not the Coordinator's box or it is not live).
export function coordinatorBoxSaidHello(db, userId, deviceId, now = Date.now()) {
  const live = liveCoordinator(db, userId)
  if (!live || live.deviceId !== deviceId) return { fan: [], turns: [] }
  return releasePending(db, userId, now)
}

// Is item `itemId` the safety net's to place (filed by an integration, or
// owned by an integration's feed)? Such an item follows the rules above,
// never another automatic move.
export const isFeedItem = (db, itemId) =>
  !!db.prepare(`SELECT 1 FROM items i WHERE i.id=? AND ${FEED_ITEM('i')}`).get(itemId)

// Is `convoId` an integration's feed? For the Coordinator setter, which
// refuses one.
export const isIntegrationFeed = (db, userId, convoId) =>
  !!db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=? AND system LIKE ?').get(convoId, userId, `${INTEGRATION_SYSTEM_PREFIX}%`)
