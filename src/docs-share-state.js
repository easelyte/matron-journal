import { isMutual } from './contacts.js'
import { ORIGIN_SIEVE } from './missions.js'

const enabledDbs = new WeakSet()
export const docShareEnabled = db => enabledDbs.has(db)
export const LIVE_DOC_CARD = `EXISTS (SELECT 1 FROM doc_share_cards c JOIN doc_shares s ON s.id=c.share_id
  WHERE c.item_id=i.id AND c.thread_id IS NOT NULL AND s.ended_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM panic_locks p WHERE p.user_id=s.owner_id AND p.cleared_at IS NULL))`

export const DOC_PRIVACY_SIEVE = `AND NOT EXISTS (
  SELECT 1 FROM private_devices p WHERE p.id IN (
    docs.updated_device_id,
    (SELECT agent_device_id FROM conversations WHERE id=docs.origin_convo_id),
    (SELECT agent_device_id FROM conversations WHERE id=docs.updated_convo_id)
  )
)`

export function shareableDoc(db, id, ownerId) {
  return db.prepare(`SELECT id, title, version, updated_at, markdown FROM docs WHERE id=? AND user_id=?
    ${DOC_PRIVACY_SIEVE}
    AND (home_kind='chat' OR EXISTS (SELECT 1 FROM missions m WHERE m.id=docs.home_id
      AND m.user_id=docs.user_id AND ${ORIGIN_SIEVE}))`).get(id, ownerId)
}

export const liveForDoc = (db, id) => db.prepare('SELECT * FROM doc_shares WHERE doc_id=? AND ended_at IS NULL').get(id)

export function endDocShare(db, id, reason) {
  db.prepare(`UPDATE doc_shares SET ended_at=?, end_reason=?, revision=revision+1, notice_pending=1
    WHERE id=? AND ended_at IS NULL`).run(Date.now(), reason, id)
}

export const touchShare = (db, id) => db.prepare(`UPDATE doc_shares SET revision=revision+1, notice_pending=1
  WHERE id=? AND ended_at IS NULL RETURNING revision`).pluck().get(id)

export function checkShare(db, share) {
  if (!share || share.ended_at !== null || share.recipient_id == null) return {}
  const contact = db.prepare(`SELECT * FROM contacts WHERE id=? AND user_id=? AND peer_user_id=? AND peer_journal IS NULL`)
    .get(share.contact_id, share.owner_id, share.recipient_id)
  if (!isMutual(db, contact)) return { reason: 'contact_removed' }
  const doc = shareableDoc(db, share.doc_id, share.owner_id)
  return doc ? { doc } : { reason: 'private' }
}

// Keep item-table maintenance out of persistent triggers so SQLite can
// rebuild the items table on upgrade. The doc trigger also clears the card
// mapping for deletes performed by maintenance tools on another connection.
export function deleteDocShareCards(db, docId) {
  const hasCards = db.prepare('SELECT 1 FROM doc_share_cards WHERE doc_id=? LIMIT 1').get(docId)
  if (!hasCards) return
  const cardIds = 'SELECT item_id FROM doc_share_cards WHERE doc_id=?'
  db.prepare(`UPDATE items SET supersedes=NULL WHERE supersedes IN (${cardIds})`).run(docId)
  db.prepare(`DELETE FROM item_comments WHERE item_id IN (${cardIds})`).run(docId)
  db.prepare(`DELETE FROM items WHERE id IN (${cardIds})`).run(docId)
}

export function changeSharedDoc(db, id, ownerId) {
  const share = liveForDoc(db, id)
  if (!share) return
  if (shareableDoc(db, id, ownerId)) touchShare(db, share.id)
  else endDocShare(db, share.id, 'private')
}

export function makeDocShareNotices(db, hub, enabled) {
  if (enabled) enabledDbs.add(db)
  if (!enabled && !db.prepare('SELECT 1 FROM doc_shares WHERE ended_at IS NULL OR notice_pending=1 LIMIT 1').get()) return null
  return () => {
    try {
      if (!db.prepare('SELECT 1 FROM doc_shares WHERE notice_pending=1 LIMIT 1').get()) return
      db.transaction(() => {
        const clear = db.prepare('UPDATE doc_shares SET notice_pending=0 WHERE id=?')
        for (let share of db.prepare('SELECT * FROM doc_shares WHERE notice_pending=1').all()) {
          const { reason } = share.ended_at === null && enabled ? checkShare(db, share) : {}
          if (reason) {
            endDocShare(db, share.id, reason)
            share = db.prepare('SELECT * FROM doc_shares WHERE id=?').get(share.id)
          }
          clear.run(share.id)
          const ended = share.ended_at !== null
          if ((!enabled && !ended) || share.recipient_id == null) continue
          for (const userId of [share.owner_id, share.recipient_id]) {
            const frame = JSON.stringify({ kind: 'docs_share', op: ended ? 'ended' : 'changed',
              share_id: share.id, revision: share.revision, ...(userId === share.owner_id ? { doc_id: share.doc_id } : {}) })
            for (const conn of hub.connsOf(userId)) {
              if (conn.kind !== 'client' || !(ended ? conn.docShareEnds : conn.docsShare) || conn.authDead?.() || conn.ws.readyState !== 1) continue
              if (conn.ws.bufferedAmount > 256 * 1024) {
                conn.ws.terminate()
                continue
              }
              try { conn.ws.send(frame, err => { if (err) conn.ws.terminate() }) }
              catch { conn.ws.terminate() }
            }
          }
        }
      }).immediate()
    } catch {
      console.error('Document share notification could not be published')
    }
  }
}
