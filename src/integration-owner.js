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
// the same transaction (coordinator.js). Cleared, they stay, and the next
// reply or tap on one is pending_owner (above).
import { append, broadcastAppended } from './journal.js'
import { getItem, getComment, insertComment, requestTurn, NOTICE_ACTION } from './items.js'
import { itemMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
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

// Moves item `row` to `toConvoId` (box `toDeviceId`), as a journal-made
// handover: the owner and its device change, filed_convo_id keeps the
// conversation that filed it (the first move only), and a thread line by
// the journal says so. `why`: 'user_acted' (the user's reply or tap),
// 'coordinator_changed' (the pointer moved), 'owner_live' (a pending item
// released). → the line (a comment row).
function moveItem(db, { userId, row, toConvoId, toDeviceId, why, now }) {
  db.prepare(`UPDATE items SET origin_convo_id=?, origin_device_id=?, filed_convo_id=COALESCE(filed_convo_id, origin_convo_id),
      turn_requested_at=NULL, updated_at=? WHERE id=?`).run(toConvoId, toDeviceId, now, row.id)
  const from = convoLabel(db, userId, row.origin_convo_id)
  const to = convoLabel(db, userId, toConvoId)
  const lead = why === 'coordinator_changed' ? 'the Coordinator changed' : 'you replied'
  return insertComment(db, {
    itemId: row.id, userId, author: 'agent', deviceId: JOURNAL_DEVICE, kind: 'status', attachments: [], idemKey: null, now,
    body: `**Moved** from ${from} to ${to}: ${lead}. Replies now go to ${to}.`,
    meta: { handover: { id: null, stage: 'moved', by: 'journal', why, from_convo_id: row.origin_convo_id, to_convo_id: toConvoId } },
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
    if (item && comment && comment.item_id === h.item_id) {
      const sender = typeof held.sender === 'string' ? held.sender : JOURNAL
      const payload = itemMarkerPayload({ item, action: held.action ?? 'commented', by: 'user', comment: presentWithdrawn(comment) })
      const r = append(db, { userId, convoId, sender, type: ITEM_EVENT_TYPE, payload })
      if (!r.duplicate) out.push({ userId, convoId, seq: r.seq, ts: r.ts, sender, type: ITEM_EVENT_TYPE, payload, senderDeviceId: held.sender_device_id ?? null, itemId: h.item_id })
    }
    db.prepare('DELETE FROM integration_held_markers WHERE id=?').run(h.id)
  }
  return out
}

const heldOf = (db, itemId) => db.prepare('SELECT id, item_id, payload FROM integration_held_markers WHERE item_id=? ORDER BY id').all(itemId)

// The marker of the item `itemId`'s update after a move, for the old owner
// (an app viewing it there refreshes from it). Inside the transaction.
function moveMarker(db, { userId, itemId, fromConvoId, line }) {
  const item = getItem(db, userId, itemId)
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
    WHERE i.id=? AND i.user_id=? AND ${INTEGRATION_FILED('i')}`).get(itemId, userId)
  if (!row) return null
  // Only the live Coordinator owns it after the user acts (the owner check):
  // an owner that is not it, however able its box, does not keep the item.
  const target = liveCoordinator(db, userId)
  if (!target) {
    db.prepare('UPDATE items SET pending_owner=1 WHERE id=?').run(itemId)
    return { state: 'pending' }
  }
  const fan = []
  if (target.convoId !== row.origin_convo_id) {
    const line = moveItem(db, { userId, row, toConvoId: target.convoId, toDeviceId: target.deviceId, why: 'user_acted', now })
    const m = moveMarker(db, { userId, itemId, fromConvoId: row.origin_convo_id, line })
    if (m) fan.push(m)
  }
  if (row.pending_owner) {
    fan.push(...releaseHeld(db, { userId, rows: heldOf(db, itemId), convoId: target.convoId }))
    db.prepare('UPDATE items SET pending_owner=0 WHERE id=?').run(itemId)
  }
  return { state: 'delivered', convoId: target.convoId, fan }
}

// What became of the user's reply or tap `commentId` on item `itemId`, for
// an idempotent retry of it: read from what is stored, nothing changed. →
//   null                 not an integration's item, or a notice's Seen tap
//                        (it closed the notice and went nowhere)
//   {state:'pending'}    its marker is still held (no live owner yet)
//   {state:'delivered'}  its marker went out (at the time, or on release)
export function actedOutcome(db, { userId, itemId, commentId }) {
  const row = db.prepare(`SELECT i.kind, i.pending_owner FROM items i WHERE i.id=? AND i.user_id=? AND ${INTEGRATION_FILED('i')}`).get(itemId, userId)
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
export function holdMarker(db, { itemId, commentId, sender, senderDeviceId = null, action = 'commented', now = Date.now() }) {
  db.prepare('INSERT INTO integration_held_markers(item_id, payload, created_at) VALUES(?,?,?)')
    .run(itemId, JSON.stringify({ action, comment_id: commentId, sender, sender_device_id: senderDeviceId }), now)
}

// Every pending item of the user moves to their live Coordinator, its flag
// cleared and its held markers written there in id order. Inside the
// caller's transaction (or its own). → what to broadcast after commit:
// {fan, turns: [{itemId, convoId}]}. Nothing when no Coordinator is live.
export function releasePending(db, userId, now = Date.now()) {
  return db.transaction(() => {
    const live = liveCoordinator(db, userId)
    const out = { fan: [], turns: [] }
    if (!live) return out
    const rows = db.prepare(`SELECT i.id, i.origin_convo_id, i.origin_device_id FROM items i
      WHERE i.user_id=? AND i.pending_owner=1 ORDER BY i.id`).all(userId)
    for (const row of rows) {
      if (row.origin_convo_id !== live.convoId) {
        const line = moveItem(db, { userId, row, toConvoId: live.convoId, toDeviceId: live.deviceId, why: 'owner_live', now })
        const m = moveMarker(db, { userId, itemId: row.id, fromConvoId: row.origin_convo_id, line })
        if (m) out.fan.push(m)
      }
      db.prepare('UPDATE items SET pending_owner=0 WHERE id=?').run(row.id)
    }
    if (rows.length === 0) return out
    // In id order across items, so the Coordinator hears the user's
    // replies in the order they gave them.
    const held = db.prepare(`SELECT h.id, h.item_id, h.payload FROM integration_held_markers h JOIN items i ON i.id = h.item_id
      WHERE i.user_id=? AND i.id IN (SELECT value FROM json_each(?)) ORDER BY h.id`).all(userId, JSON.stringify(rows.map((r) => r.id)))
    out.fan.push(...releaseHeld(db, { userId, rows: held, convoId: live.convoId }))
    for (const itemId of new Set(held.map((h) => h.item_id))) out.turns.push({ itemId, convoId: live.convoId })
    return out
  })()
}

// Open integration-filed items owned by `fromConvoId` move to `toConvoId`,
// in the caller's transaction (the pointer change's). The new conversation
// must be able to own an item (one of the user's, not a system one, with an
// agent); otherwise they stay. → what to broadcast after commit.
export function moveCoordinatorItems(db, userId, fromConvoId, toConvoId, now = Date.now()) {
  const fan = []
  if (!fromConvoId || !toConvoId || fromConvoId === toConvoId) return fan
  const to = db.prepare('SELECT agent_device_id, system FROM conversations WHERE id=? AND owner_user_id=?').get(toConvoId, userId)
  if (!to || to.system != null || to.agent_device_id == null) return fan
  const rows = db.prepare(`SELECT i.id, i.origin_convo_id, i.origin_device_id FROM items i
    WHERE i.user_id=? AND i.origin_convo_id=? AND i.state='open' AND ${INTEGRATION_FILED('i')} ORDER BY i.id`).all(userId, fromConvoId)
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
    try { requestTurn(db, t.itemId) } catch (err) { console.error('integration-owner: turn request stamp failed', err) }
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

// Is `convoId` an integration's feed? For the Coordinator setter, which
// refuses one.
export const isIntegrationFeed = (db, userId, convoId) =>
  !!db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=? AND system LIKE ?').get(convoId, userId, `${INTEGRATION_SYSTEM_PREFIX}%`)
