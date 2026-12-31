import { createItem, getItem } from './items.js'
import { consentMarkerPayload } from './items-marker.js'
import { append } from './journal.js'
import { ensurePeopleConvo, PEOPLE_SYSTEM, PEOPLE_TITLE } from './people-convo.js'
import { publishChatCard } from './people-chat-cards.js'
import { sanitizeConsentText } from './peer-text.js'
import { isPanicLocked } from './panic.js'
import { checkShare } from './docs-share-state.js'

export const DOC_SHARE_CARD = 'doc_share'
const CARD_TITLE = 'New comment on a shared document'

// The conversation the cards about other people's documents live in.
// `meta` announces one that was made just now.
export function peopleHome(db, userId, now) {
  const { id: convoId, created } = ensurePeopleConvo(db, userId, now)
  if (!created) return { convoId }
  const meta = { userId, convoId, sender: 'journal', type: 'convo_meta',
    payload: { title: PEOPLE_TITLE, parent_convo_id: null, system: PEOPLE_SYSTEM } }
  return { convoId, meta: { ...meta, ...append(db, meta) } }
}

function saveCard(db, { userId, docId, shareId, remoteId = null, threadId = null, commentId = null, alertRevision = 1, now }) {
  const { convoId, meta } = peopleHome(db, userId, now)
  const prior = db.prepare('SELECT item_id FROM doc_share_cards WHERE user_id=? AND doc_id=?').get(userId, docId)
  let item
  if (prior) {
    db.prepare(`UPDATE items SET state='open', resolution=NULL, awaiting='user', closed_at=NULL, updated_at=?
      WHERE id=?`).run(now, prior.item_id)
    item = getItem(db, userId, prior.item_id)
  } else {
    const createdItem = createItem(db, { userId, kind: 'notice', title: CARD_TITLE, position: 'top',
      originConvoId: convoId, originDeviceId: 0, createdBy: 'agent', consent: DOC_SHARE_CARD, inheritMission: false, now })
    item = createdItem.item
  }
  const revision = db.prepare(`INSERT INTO doc_share_cards(item_id,user_id,doc_id,share_id,thread_id,comment_id,alert_revision,remote_share_id)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,doc_id) DO UPDATE SET share_id=excluded.share_id, thread_id=excluded.thread_id,
      comment_id=excluded.comment_id, alert_revision=CASE WHEN excluded.remote_share_id IS NULL
        THEN alert_revision+1 ELSE excluded.alert_revision END, remote_share_id=excluded.remote_share_id,
      seen_through=CASE WHEN share_id=excluded.share_id THEN seen_through ELSE 0 END RETURNING alert_revision`)
    .pluck().get(item.id, userId, docId, shareId, threadId, commentId, alertRevision, remoteId)
  const payload = { ...consentMarkerPayload(item, prior ? 'commented' : 'created', 'agent'), alert_revision: revision }
  const notice = { userId, convoId, sender: 'journal', type: 'item', payload }
  return { meta, ...notice, ...append(db, notice) }
}

export function saveDocShareCard(db, share, actor, threadId, commentId, now) {
  const userId = actor === share.owner_id ? share.recipient_id : share.owner_id
  if (userId == null) return
  return saveCard(db, { userId, docId: share.doc_id, shareId: share.id, threadId, commentId, now })
}

export function saveRemoteDocCard(db, entry, now) {
  return saveCard(db, { userId: entry.user_id, docId: entry.id, shareId: null, remoteId: entry.id,
    alertRevision: entry.alert_revision, now })
}

export function publishDocShareCard(ctx, notice) {
  if (!notice) return
  const { db } = ctx
  const valid = () => {
    const current = db.prepare(`SELECT * FROM doc_share_cards WHERE item_id=? AND user_id=?
      AND alert_revision=? AND seen_revision<alert_revision`).get(notice.payload.item_id, notice.userId, notice.payload.alert_revision)
    if (current?.remote_share_id) return !!db.prepare(`SELECT 1 FROM doc_share_inbox
      WHERE user_id=? AND id=? AND ended_at IS NULL`).get(current.user_id, current.remote_share_id)
    const share = current?.share_id && db.prepare('SELECT * FROM doc_shares WHERE id=?').get(current.share_id)
    return !!(share && !isPanicLocked(db, share.owner_id) && checkShare(db, share).doc)
  }
  if (notice.meta) publishChatCard({ db, hub: ctx.hub }, notice.meta)
  if (valid()) publishChatCard(ctx, notice, { guard: valid })
}

export function cardView(db, share, doc, card, titleFilter) {
  const owner = card.user_id === share.owner_id
  const author = owner ? share.recipient_id : share.owner_id
  const label = sanitizeConsentText(owner && share.remote_key
    ? db.prepare('SELECT peer_user FROM contacts WHERE id=?').pluck().get(share.contact_id)
    : db.prepare('SELECT name FROM users WHERE id=?').pluck().get(author), 80)
  return {
    id: card.item_id, share_id: share.id, ...(owner ? { doc_id: doc.id } : {}),
    thread_id: card.thread_id, alert_revision: card.alert_revision, seen_revision: card.seen_revision,
    unread: card.seen_revision < card.alert_revision,
    title: `${label} commented on ${titleFilter(doc.title)}`,
  }
}

export function markCardSeen(db, id, revision, now) {
  db.transaction(() => {
    db.prepare('UPDATE doc_share_cards SET seen_revision=alert_revision, seen_through=? WHERE item_id=?').run(revision, id)
    db.prepare("UPDATE items SET state='closed', resolution='done', awaiting=NULL, closed_at=?, updated_at=? WHERE id=?").run(now, now, id)
  })()
}

export function removeCardTarget(db, shareId, commentId, now) {
  for (const card of db.prepare('SELECT * FROM doc_share_cards WHERE share_id=? AND comment_id=?').all(shareId, commentId)) {
    const latest = db.prepare(`SELECT id, thread_id, result_revision FROM doc_comments
      WHERE share_id=? AND author_id<>? AND text IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(shareId, card.user_id)
    db.prepare('UPDATE doc_share_cards SET comment_id=?, thread_id=?, alert_revision=alert_revision+1 WHERE item_id=?')
      .run(latest?.id ?? null, latest?.thread_id ?? null, card.item_id)
    if (!latest || latest.result_revision <= card.seen_through) markCardSeen(db, card.item_id, card.seen_through, now)
  }
}
