// The Coordinator takes over an item whose owner is gone.
//
// The stale-awaiting sweep (src/stale-awaiting.js) finds items the user
// answered that have waited on an unreachable owner for 12 h. When that
// owner is GONE, not just offline, and the user has a Coordinator the
// journal can reach, the item moves to the Coordinator instead of going
// back to the user: the same change as an accepted handover
// (item-handover.js acceptHandover), made by the journal with no offer or
// accept step, and a thread line saying so. The user's latest words on the
// item are then delivered to the Coordinator's conversation as ordinary
// item markers, so its bridge hears them as 📌 turns, and every later reply
// or tap follows the new owner as it would after any handover.
//
// Gone (TAKEOVER_REASONS) means the owner session can never take another
// turn:
//   gone      its conversation no longer exists;
//   archived  its conversation is archived;
//   finished  it was a run that ended with an outcome (a Codex child run);
//   box_gone  the box it ran on is no longer one of the user's devices (the
//             device was revoked or signed out; the apps show "unknown box").
// Not gone, and never moved:
//   - a session on a connected box, idle or reaped (its bridge resumes it);
//   - a session stalled on a usage limit;
//   - a box that is offline but that the journal can wake (asleep);
//   - a box that is offline, known, and that the journal cannot wake (a
//     laptop that is shut, say). It may come back, so such an item goes back
//     to the user as before, and stays the old session's.
//
// The Coordinator counts as reachable on the same terms as any owner: its
// conversation exists, is not archived or finished, runs on one of the
// user's agent boxes, and that box is connected, asleep and wakeable, or
// paused on a usage limit. With no Coordinator, or none reachable, the item
// goes back to the user as before.
//
// Also left to the old rule:
//   - an integration's item (integration-owner.js places those itself on the
//     user's next reply);
//   - an item whose privacy does not match the Coordinator's: an item from a
//     private box's conversation moves only to a private Coordinator, and an
//     ordinary item only to an ordinary one, as a handover requires
//     (item-handover.js privacyMatches). A box that was revoked still counts
//     as private (its tombstone, db.js isPrivateDevice). The item counts as
//     private when the box its conversation runs on is, when the device
//     that owns or filed it is, or when any agent that wrote in its thread
//     is: the last of these still holds when the conversation itself is gone;
//   - an item whose old box or Coordinator box is protected
//     (consent-subject.js): only the user moves work across that line, as
//     routine turns and alerts never reach a protected Coordinator either.
//
// No item_handovers row is written: that table records offers, and this is
// none. The thread line carries meta.handover {id: null, stage: 'moved',
// by: 'journal', why: 'owner_unreachable', ...} like the integration
// safety net's moves, and meta.stale_owner names the reason.
import { append } from './journal.js'
import { getItem, getComment, insertComment } from './items.js'
import { itemMarkerPayload, ITEM_EVENT_TYPE, originalMarkerZone } from './items-marker.js'
import { convoLabel, pendingHandover } from './item-handover.js'
import { appendUserMarker, isFeedItem } from './integration-owner.js'
import { isPrivateDevice } from './db.js'
import { isProtectedDevice } from './consent-subject.js'

export const TAKEOVER_REASONS = new Set(['gone', 'archived', 'finished', 'box_gone'])
// The most user comments delivered to the Coordinator for one item; the
// thread holds the rest.
export const TAKEOVER_MAX_WORDS = 10
const JOURNAL = 'journal'
const JOURNAL_DEVICE = 0

const WHY = {
  gone: 'its conversation no longer exists',
  archived: 'its conversation is archived',
  finished: 'its run has finished',
  box_gone: 'its box has been removed',
}

// The box the item's conversation runs on, or null when the conversation
// is gone or has none.
const convoBoxOf = (db, row) =>
  db.prepare('SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?').get(row.origin_convo_id, row.user_id)?.agent_device_id ?? null

const isPrivate = (db, deviceId) => Number.isInteger(deviceId) && isPrivateDevice(db, deviceId)

// May item `row` (an items row) move to the Coordinator box `toDeviceId`
// without asking? Not an integration's item, neither box protected, and
// privacy must match (the header).
export function mayTakeOver(db, row, toDeviceId) {
  if (isFeedItem(db, row.id)) return false
  const convoBox = convoBoxOf(db, row)
  if ([convoBox, row.origin_device_id, toDeviceId].some((d) => isProtectedDevice(db, row.user_id, d))) return false
  const writers = db.prepare("SELECT DISTINCT device_id FROM item_comments WHERE item_id=? AND author='agent' AND device_id <> ?").all(row.id, JOURNAL_DEVICE).map((r) => r.device_id)
  const fromPrivate = [convoBox, row.origin_device_id, row.filed_by_device_id, ...writers].some((d) => isPrivate(db, d))
  return fromPrivate === isPrivate(db, toDeviceId)
}

// What the Coordinator is told: the user's comments since the old owner
// last wrote, oldest first, at most TAKEOVER_MAX_WORDS. The old owner is
// the session of item `row`: a comment written in its conversation, or one
// with no conversation recorded from the box that conversation runs on or
// the device that owns the item. The
// journal's own lines and another session's comments don't count. When the
// owner wrote after the user's last comment, the user's last comment
// alone. A reply the user withdrew is left out, and so is an item's body
// (the item itself carries it).
function userWords(db, row) {
  const base = `FROM item_comments WHERE item_id=? AND author='user' AND kind='comment' AND withdrawn_at IS NULL
    AND COALESCE(json_extract(meta, '$.role'), '') <> 'body'`
  const since = db.prepare(`SELECT id ${base}
      AND rowid > COALESCE((SELECT MAX(rowid) FROM item_comments WHERE item_id=? AND author='agent' AND device_id <> ?
        AND (convo_id = ? OR (convo_id IS NULL AND device_id IN (?, ?)))), 0)
    ORDER BY rowid DESC LIMIT ?`).all(row.id, row.id, JOURNAL_DEVICE, row.origin_convo_id, convoBoxOf(db, row) ?? row.origin_device_id, row.origin_device_id, TAKEOVER_MAX_WORDS)
  const ids = since.length ? since : db.prepare(`SELECT id ${base} ORDER BY rowid DESC LIMIT 1`).all(row.id)
  return ids.reverse().map((r) => getComment(db, r.id))
}

// Moves item `itemId` from `fromConvoId` to the Coordinator `target`
// ({convoId, deviceId}) because its owner is gone for `reason`. Re-checked
// inside the write: an item that was answered, handed over or moved since
// the sweep read it is left alone. → null, or {item, line, fan, turns} for
// the caller to broadcast after commit (integration-owner.js
// deliverReleased: the markers go out, the item is marked queued and the
// Coordinator's box is woken).
export function takeOver(db, { userId, itemId, fromConvoId, target, reason, sender, now = Date.now() }) {
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM items WHERE id=? AND user_id=? AND state='open' AND awaiting='agent' AND origin_convo_id IS ?").get(itemId, userId, fromConvoId)
    if (!row || row.origin_convo_id === target.convoId || pendingHandover(db, itemId)) return null
    if (!mayTakeOver(db, row, target.deviceId)) return null
    // What the Coordinator hears: the user's words, or an item the user
    // filed and never commented on, as filed. With neither (every reply
    // withdrawn) it would hear nothing, so the item stays where it is.
    const words = userWords(db, row)
    const bodyRow = db.prepare("SELECT id FROM item_comments WHERE item_id=? AND json_extract(meta, '$.role')='body'").get(itemId)
    if (!words.length && row.created_by !== 'user') return null
    const fromExists = !!db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?').get(fromConvoId, userId)
    db.prepare(`UPDATE items SET origin_convo_id=?, origin_device_id=?, filed_convo_id=COALESCE(filed_convo_id, origin_convo_id),
        turn_requested_at=NULL, updated_at=? WHERE id=?`).run(target.convoId, target.deviceId, now, itemId)
    const from = convoLabel(db, userId, fromConvoId)
    const to = convoLabel(db, userId, target.convoId)
    const line = insertComment(db, {
      itemId, userId, author: 'agent', deviceId: JOURNAL_DEVICE, kind: 'status', attachments: [], idemKey: null, now,
      body: `**Handed over** to ${to}, your Coordinator: ${from} can't be reached (${WHY[reason] ?? 'it is gone'}). Replies now go to ${to}.`,
      meta: {
        handover: { id: null, stage: 'moved', by: 'journal', why: 'owner_unreachable', from_convo_id: fromConvoId, to_convo_id: target.convoId },
        stale_owner: reason,
      },
    })
    const item = getItem(db, userId, itemId)
    const fan = []
    // The old conversation's apps drop the item from it. A quiet item marker
    // only: a text event would bring an archived conversation back.
    if (fromExists) {
      const payload = itemMarkerPayload({ item, action: 'updated', by: 'agent', comment: line })
      const r = append(db, { userId, convoId: fromConvoId, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload })
      if (!r.duplicate) fan.push({ userId, convoId: fromConvoId, seq: r.seq, ts: r.ts, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload })
    }
    // The user's words, for the Coordinator, as if just written there. Each
    // marker says why the item came here (`taken_over`), so the
    // Coordinator's bridge can tell it it now owns the item without it
    // having to read the thread.
    const extra = { taken_over: { why: 'owner_unreachable', reason } }
    if (words.length) {
      for (const c of words) {
        const sentTz = originalMarkerZone(db, userId, item, c)
        fan.push(...appendUserMarker(db, { userId, convoId: target.convoId, item, comment: c, sender, senderDeviceId: c.device_id, sentTz, extra }))
      }
    } else {
      const body = bodyRow ? getComment(db, bodyRow.id) : null
      const sentTz = originalMarkerZone(db, userId, item)
      fan.push(...appendUserMarker(db, { userId, convoId: target.convoId, item, comment: body, action: 'created', sender, senderDeviceId: body?.device_id ?? null, sentTz, extra }))
    }
    return { item, line, fan, turns: [{ itemId, convoId: target.convoId }] }
  })()
}
