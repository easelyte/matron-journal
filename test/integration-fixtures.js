// Shared fixtures for integration text tests: an integration item with a
// canary string in every text field an integration can write, and a scan
// for the canary over a whole response body.
import { createItem, addComment, insertComment } from '../src/items.js'

// One word, so full-text search finds it, and unlikely anywhere else.
export const CANARY = 'zqcanary'

// True when `body` (any JSON value or string) carries the canary anywhere.
export const hasCanary = (body) => (typeof body === 'string' ? body : JSON.stringify(body ?? null)).toLowerCase().includes(CANARY)

// Files a question as integration `integ` ({deviceId, feedConvoId}) would:
// owned by its feed, filed by its device. Then the integration comments on
// it, and the user taps its button (a tap comment whose source is the
// integration; the item is left awaiting the user). Every string the
// integration wrote carries the canary.
// `clientDeviceId`: the user's app that taps. `ago`: how long ago it was
// filed, in ms. → {item, comment, tap}
export function fileIntegrationItem(db, { userId, integ, clientDeviceId, ago = 0, tap = true }) {
  const now = Date.now() - ago
  const label = `${CANARY} yes`
  const { item } = createItem(db, {
    userId, kind: 'question', title: `${CANARY} title`, body: `${CANARY} body`,
    labels: [`${CANARY}-label`], links: [{ url: `https://example.com/${CANARY}`, title: `${CANARY} link` }],
    actions: [label, 'No'], awaiting: 'user',
    originConvoId: integ.feedConvoId, originDeviceId: integ.deviceId, createdBy: 'agent', now,
  })
  const comment = insertComment(db, {
    itemId: item.id, userId, author: 'agent', deviceId: integ.deviceId, kind: 'comment', body: `${CANARY} comment`,
    attachments: [], meta: null, idemKey: null, now: now + 1,
  })
  db.prepare('UPDATE item_comments SET source_device_id=? WHERE id=?').run(integ.deviceId, comment.id)
  let tapComment = null
  if (tap) {
    tapComment = addComment(db, { userId, itemId: item.id, author: 'user', deviceId: clientDeviceId, action: label, now: now + 2 }).comment
    db.prepare('UPDATE item_comments SET source_device_id=? WHERE id=?').run(integ.deviceId, tapComment.id)
    // Back to awaiting the user, so the needs-you lists show it too.
    db.prepare("UPDATE items SET awaiting='user' WHERE id=?").run(item.id)
  }
  return { item, comment, tap: tapComment }
}

// Moves an item off its feed to `convoId` (box `deviceId`), the way the
// safety net will: owner and origin device change, the filer stays.
export function moveItem(db, itemId, convoId, deviceId) {
  db.prepare(`UPDATE items SET filed_convo_id = COALESCE(filed_convo_id, origin_convo_id), origin_convo_id=?, origin_device_id=?
    WHERE id=?`).run(convoId, deviceId, itemId)
}
