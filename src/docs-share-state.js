import { getContactRaw, isLiveRemote, isMutual } from './contacts.js'
import { closeArrivalCard, publishArrivalClosed } from './docs-share-arrivals.js'
import { ORIGIN_SIEVE } from './missions.js'

const enabledDbs = new WeakSet()
export const docShareEnabled = db => enabledDbs.has(db)
export const LIVE_DOC_CARD = `(EXISTS (SELECT 1 FROM doc_share_cards c JOIN doc_shares s ON s.id=c.share_id
  WHERE c.item_id=i.id AND c.thread_id IS NOT NULL AND s.ended_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM panic_locks p WHERE p.user_id=s.owner_id AND p.cleared_at IS NULL)) OR EXISTS (SELECT 1 FROM doc_share_cards c JOIN doc_share_inbox s
      ON s.user_id=c.user_id AND s.id=c.remote_share_id WHERE c.item_id=i.id AND s.ended_at IS NULL)
  OR EXISTS (SELECT 1 FROM doc_share_arrivals a JOIN doc_shares s ON s.id=a.share_id AND s.recipient_id=a.user_id
    WHERE a.item_id=i.id AND s.ended_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM panic_locks p WHERE p.user_id=s.owner_id AND p.cleared_at IS NULL))
  OR EXISTS (SELECT 1 FROM doc_share_arrivals a JOIN doc_share_inbox s ON s.user_id=a.user_id AND s.id=a.share_id
    WHERE a.item_id=i.id AND s.ended_at IS NULL AND s.title IS NOT NULL))`

export const DOC_PRIVACY_SIEVE = `AND NOT EXISTS (
  SELECT 1 FROM private_devices p WHERE p.id IN (
    docs.updated_device_id,
    (SELECT agent_device_id FROM conversations WHERE id=docs.origin_convo_id),
    (SELECT agent_device_id FROM conversations WHERE id=docs.updated_convo_id)
  )
)`

// A function: the sieve comes from a file this one is loaded by.
const shareable = () => `${DOC_PRIVACY_SIEVE}
    AND (home_kind='chat' OR EXISTS (SELECT 1 FROM missions m WHERE m.id=docs.home_id
      AND m.user_id=docs.user_id AND ${ORIGIN_SIEVE}))`

export function shareableDoc(db, id, ownerId, { summary = false } = {}) {
  return db.prepare(`SELECT id, title, version, updated_at, origin_convo_id, updated_by, updated_share_id${summary ? '' : ', markdown'}
    FROM docs WHERE id=? AND user_id=?
    ${shareable()}`).get(id, ownerId)
}

// The owner's newest ones.
export const shareableDocs = (db, ownerId, limit) => db.prepare(`SELECT id, title, version, updated_at FROM docs WHERE user_id=?
  ${shareable()} ORDER BY updated_at DESC, id LIMIT ?`).all(ownerId, limit)

export const liveForDoc = (db, id) => db.prepare('SELECT * FROM doc_shares WHERE doc_id=? AND ended_at IS NULL').get(id)

export function endDocShare(db, id, reason) {
  db.prepare(`UPDATE doc_shares SET ended_at=?, end_reason=?, revision=revision+1, notice_pending=1
    WHERE id=? AND ended_at IS NULL`).run(Date.now(), reason, id)
}

export const touchShare = (db, id) => db.prepare(`UPDATE doc_shares SET revision=revision+1, notice_pending=1
  WHERE id=? AND ended_at IS NULL RETURNING revision`).pluck().get(id)

export function checkShare(db, share, options) {
  if (!share || share.ended_at !== null) return {}
  const contact = getContactRaw(db, share.owner_id, share.contact_id)
  if (share.remote_key) {
    if (!isLiveRemote(db, contact) || contact.peer_journal_key !== share.remote_key) return { reason: 'contact_removed' }
  } else if (contact?.peer_user_id !== share.recipient_id || !isMutual(db, contact)) {
    return { reason: 'contact_removed' }
  }
  const doc = shareableDoc(db, share.doc_id, share.owner_id, options)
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

export function endInboxShare(db, entry) {
  db.prepare(`UPDATE doc_share_inbox SET ended_at=?,revision=revision+1,notice_pending=1
    WHERE user_id=? AND id=? AND ended_at IS NULL`).run(Date.now(), entry.user_id, entry.id)
}

export function makeDocShareNotices(db, hub, enabled, relay) {
  if (enabled) enabledDbs.add(db)
  function send(userId, share, docId) {
    const ended = share.ended_at !== null
    if (!ended && !enabled) return
    const frame = JSON.stringify({ kind: 'docs_share', op: ended ? 'ended' : 'changed',
      share_id: share.id, revision: share.revision, ...(docId ? { doc_id: docId } : {}) })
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
  return () => {
    if (!db.open) return
    try {
      if (!db.prepare('SELECT 1 FROM doc_shares WHERE notice_pending=1 UNION ALL SELECT 1 FROM doc_share_inbox WHERE notice_pending=1 LIMIT 1').get()) return
      const closed = []
      // The owner of a share has no arrival card of it.
      const close = (userId, share) => { if (share.ended_at !== null) closed.push(closeArrivalCard(db, userId, share.id, { by: 'agent' })) }
      const frames = db.transaction(() => {
        const frames = []
        const clear = db.prepare('UPDATE doc_shares SET notice_pending=0 WHERE id=?')
        for (let share of db.prepare('SELECT * FROM doc_shares WHERE notice_pending=1').all()) {
          const { reason } = checkShare(db, share)
          if (reason) {
            endDocShare(db, share.id, reason)
            share = db.prepare('SELECT * FROM doc_shares WHERE id=?').get(share.id)
          }
          if (share.remote_key && !relay) continue
          if (share.remote_key && !relay.queueNotice(share)) continue
          clear.run(share.id)
          frames.push([share.owner_id, share, share.doc_id])
          if (share.recipient_id == null) continue
          frames.push([share.recipient_id, share])
          close(share.recipient_id, share)
        }
        const clearInbox = db.prepare('UPDATE doc_share_inbox SET notice_pending=0 WHERE user_id=? AND id=?')
        for (const share of db.prepare('SELECT * FROM doc_share_inbox WHERE notice_pending=1').all()) {
          clearInbox.run(share.user_id, share.id)
          frames.push([share.user_id, share])
          close(share.user_id, share)
        }
        return frames
      }).immediate()
      for (const event of closed) publishArrivalClosed({ db, hub }, event)
      for (const frame of frames) send(...frame)
      if (frames.some(([, share]) => share.remote_key)) relay?.kick()
    } catch {
      console.error('Document share notification could not be published')
    }
  }
}
