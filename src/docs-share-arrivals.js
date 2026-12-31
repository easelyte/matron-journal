// The For you card that tells a person somebody shared a document with them.
// One per share. Closed when they open the document, mark the card seen or the
// share ends, and never filed again: later changes only change what it says,
// since the title and role are read when the card is.
//
// Apart from the comment cards (src/docs-share-cards.js): a comment on the
// same document has its own. The item names the person, not the document, so
// the title stays out of the item, its events and the notification.
import { createItem, getItem } from './items.js'
import { consentMarkerPayload } from './items-marker.js'
import { append } from './journal.js'
import { publishChatCard } from './people-chat-cards.js'
import { sanitizeConsentText } from './peer-text.js'
import { isPanicLocked } from './panic.js'
import { DOC_SHARE_CARD, peopleHome } from './docs-share-cards.js'

// Another person chose it. Plain text on one line, and never empty.
export const outsideTitle = (title) => sanitizeConsentText(title, 240) || 'Untitled'

function marker(db, item, action, by) {
  const event = { userId: item.user_id, convoId: item.origin_convo_id, sender: 'journal', type: 'item',
    payload: { ...consentMarkerPayload(item, action, by), share_card: 'shared' } }
  return { ...event, ...append(db, event) }
}

// Inside the caller's transaction. → what publishArrivalCard sends, or null
// when this share had its card.
export function fileArrivalCard(db, userId, shareId, ownerLabel, now = Date.now()) {
  if (db.prepare('SELECT 1 FROM doc_share_arrivals WHERE user_id=? AND share_id=?').get(userId, shareId)) return null
  const { convoId, meta } = peopleHome(db, userId, now)
  const { item } = createItem(db, { userId, kind: 'notice', title: `${sanitizeConsentText(ownerLabel, 80)} shared a document with you`,
    position: 'top', originConvoId: convoId, originDeviceId: 0, createdBy: 'agent', consent: DOC_SHARE_CARD, inheritMission: false, now })
  db.prepare('INSERT INTO doc_share_arrivals(item_id,user_id,share_id) VALUES(?,?,?)').run(item.id, userId, shareId)
  return { meta, event: marker(db, item, 'created', 'agent') }
}

export function publishArrivalCard(ctx, card) {
  if (!card) return
  const { db, hub } = ctx
  const { userId, payload } = card.event
  // Asked again when a held notification is due.
  const guard = () => {
    const row = db.prepare('SELECT share_id FROM doc_share_arrivals WHERE item_id=? AND seen_at IS NULL').get(payload.item_id)
    if (!row) return false
    const share = db.prepare('SELECT owner_id FROM doc_shares WHERE id=? AND recipient_id=? AND ended_at IS NULL').get(row.share_id, userId)
    if (share) return !isPanicLocked(db, share.owner_id)
    return !!db.prepare('SELECT 1 FROM doc_share_inbox WHERE user_id=? AND id=? AND ended_at IS NULL').get(userId, row.share_id)
  }
  if (card.meta) publishChatCard({ db, hub }, card.meta)
  if (guard()) publishChatCard(ctx, card.event, { guard })
}

// → the marker to broadcast, or null when no card was open. One that was
// still to come (src/federation-docs.js) stays away.
export function closeArrivalCard(db, userId, shareId, { by = 'user', now = Date.now() } = {}) {
  return db.transaction(() => {
    db.prepare('UPDATE doc_share_inbox SET announce=0 WHERE user_id=? AND id=? AND announce=1').run(userId, shareId)
    const itemId = db.prepare(`UPDATE doc_share_arrivals SET seen_at=? WHERE user_id=? AND share_id=? AND seen_at IS NULL
      RETURNING item_id`).pluck().get(now, userId, shareId)
    if (!itemId) return null
    db.prepare("UPDATE items SET state='closed', resolution=?, awaiting=NULL, closed_at=?, updated_at=? WHERE id=?")
      .run(by === 'user' ? 'done' : 'cancelled', now, now, itemId)
    return marker(db, getItem(db, userId, itemId), 'closed', by)
  })()
}

export function publishArrivalClosed({ db, hub }, event) {
  if (event) publishChatCard({ db, hub }, event)
}

export const arrivalView = (card, { label, title, role }) => {
  const owner_label = sanitizeConsentText(label, 80), doc_title = outsideTitle(title)
  // A quote in the title could end the quoted part early.
  const quoted = doc_title.replace(/["\u201c-\u201f\u00ab\u00bb\uff02]/g, "'")
  const seen_revision = card.seen_at === null ? 0 : 1
  return { id: card.item_id, share_id: card.share_id, kind: 'shared', role, owner_label, doc_title,
    title: `${owner_label} shared “${quoted}” with you`, alert_revision: 1, seen_revision, unread: !seen_revision }
}
