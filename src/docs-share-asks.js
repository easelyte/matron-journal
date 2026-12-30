import { createHash, randomUUID } from 'node:crypto'
import { contactRow, getContactRaw, isLiveRemote, isMutual, peerRowOf } from './contacts.js'
import { readDocs } from './docs.js'
import { checkShare, liveForDoc, shareableDoc } from './docs-share-state.js'
import { IDEM_KEY_MAX } from './http-who.js'
import { codeSpan, fenced } from './consent-items.js'
import { consentMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { createItem, getItem, TITLE_MAX } from './items.js'
import { append } from './journal.js'
import { isPanicLocked } from './panic.js'
import { publishChatCard } from './people-chat-cards.js'
import { plainText, sanitizeConsentText } from './peer-text.js'

export const DOC_SHARE_ASK = 'doc_share_ask'
const DECLINE = 'Decline'
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const MAX_ASKS = 10
const MAX_REASON = 200
const missing = { status: 404, body: { error: 'not_found' } }
const conflict = error => ({ status: 409, body: { error } })
const invalid = { status: 400, body: { error: 'bad_request' } }
const accepted = ask_id => ({ status: 202, body: { ask_id } })
const hash = value => createHash('sha256').update(value).digest('hex')

const CONTACT_MAX = 80
// An address for a card title. A long one loses the middle of its name, never
// a part of its domain. Null when not even the domain fits.
function shortAddress(address) {
  if (address.length <= CONTACT_MAX) return address
  const at = address.lastIndexOf('@'), room = CONTACT_MAX - (address.length - at) - 1
  return at > 0 && room > 0 ? address.slice(0, room) + '…' + address.slice(at) : null
}

// The card of a request to share a document. The Google variant names the
// whole address in its text and says what sharing there means.
export function cardFields(docTitle, address, name, reason, google = false) {
  const clean = (value, max) => sanitizeConsentText(value, max).toWellFormed()
  const contact = google ? shortAddress(clean(address, 254)) : clean(address, CONTACT_MAX)
  // The agent picks the document title and the reason. A quote in the title
  // could end the quoted part early, and a web or mail address would turn
  // into a link, so the reason and a remote contact are shown as code.
  const title = contact === null ? null : clean(docTitle, TITLE_MAX - contact.length - `Share "" with${google ? ' as a Google Doc' : ''} ?`.length)
    .replace(/["\u201c-\u201f\u00ab\u00bb\uff02]/g, "'")
  return {
    title: contact === null ? 'Share this document as a Google Doc?' :
      `Share "${title}" with ${contact}${google ? ' as a Google Doc' : ''}?`,
    body: [
      `Your assistant (${plainText(clean(name, 80))}) asks you to share this document with ${google ? codeSpan(clean(address, 254)) :
        contact.includes('@') ? codeSpan(contact) : plainText(contact)}${google ? ' as a Google Doc' : ''}.`,
      ...(reason ? ['', 'Reason (written by the agent)', '', fenced(reason)] : []),
      '',
      ...(google ? ['Google would keep a copy of this version. You choose who can open it and what they can do there.',
        'Nothing is shared until you confirm it yourself.'] :
        ['Your contact could read, comment, and download the current and later versions until you stop sharing.',
          'Nothing is shared until you press Share yourself.']),
    ].join('\n'),
    actions: ['Share…', DECLINE],
  }
}

export function makeDocShareAsks(ctx, enabled) {
  const { db } = ctx
  const priorAsk = db.prepare('SELECT id, request_hash FROM doc_share_asks WHERE owner_id=? AND device_id=? AND request_key=?')
  const askForItem = db.prepare('SELECT * FROM doc_share_asks WHERE owner_id=? AND item_id=?')
  const openAsk = db.prepare("SELECT 1 FROM doc_share_asks WHERE doc_id=? AND state='open'")
  const declinedAsk = db.prepare("SELECT 1 FROM doc_share_asks WHERE doc_id=? AND contact_id=? AND state='declined' AND closed_at>? LIMIT 1")
  const recentAsks = db.prepare('SELECT count(*) FROM doc_share_asks WHERE owner_id=? AND created_at>?').pluck()
  const needsClose = db.prepare("SELECT 1 FROM doc_share_asks WHERE pending_close=1 UNION ALL SELECT 1 FROM doc_share_asks WHERE state='open' AND expires_at<=? LIMIT 1")

  function marker(item, action, by) {
    if (!db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?').get(item.origin_convo_id, item.user_id)) return null
    // The consent marker is client-only on replay and live delivery.
    const event = { userId: item.user_id, convoId: item.origin_convo_id, sender: 'journal',
      type: ITEM_EVENT_TYPE, payload: consentMarkerPayload(item, action, by) }
    return { ...event, ...append(db, event) }
  }
  function publish(event, push = false) {
    try { publishChatCard(push ? ctx : { db, hub: ctx.hub }, event) }
    catch { console.error('Document share ask could not be published') }
  }

  const create = db.transaction((who, convoId, docId, body) => {
    if (!enabled || who.kind !== 'agent' || isPanicLocked(db, who.userId)) return missing
    const { contact, reason, mutation_key: key } = body
    if (typeof key !== 'string' || !key || key.length > IDEM_KEY_MAX || !key.isWellFormed() || /[\x00-\x1f\x7f]/.test(key)) return invalid
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > MAX_REASON * 2 || !reason.isWellFormed() ||
        /[\p{Cc}\u2028\u2029]/u.test(reason) || [...reason].length > MAX_REASON)) return invalid
    if (typeof contact !== 'string' || !contact || contact.length > 512) return missing
    const at = contact.indexOf('@')
    const address = at < 0 ? contact : contact.slice(0, at + 1) + contact.slice(at + 1).toLowerCase()
    const requestKey = hash(key)
    const requestHash = hash(JSON.stringify([convoId, docId, address, reason ?? null]))
    const prior = priorAsk.get(who.userId, who.deviceId, requestKey)
    if (prior) {
      // The retry acknowledges the original filing, even after the document is gone.
      if (readDocs(db, who, { convoId }).status !== 200) return missing
      return prior.request_hash === requestHash ? accepted(prior.id) : conflict('mutation_key_reused')
    }
    const doc = readDocs(db, who, { convoId, docId })
    if (doc.status !== 200 || !shareableDoc(db, docId, who.userId)) return missing
    const row = getContactRaw(db, who.userId, address)
    if (!row || contactRow(row).address !== address || !(row.peer_journal ? isLiveRemote(db, row) : isMutual(db, row))) return missing
    if (checkShare(db, liveForDoc(db, docId)).doc) return conflict('already_shared')
    if (openAsk.get(docId)) return conflict('already_asked')
    const now = Date.now()
    if (declinedAsk.get(docId, row.id, now - DAY)) return conflict('stopped_asking')
    if (recentAsks.get(who.userId, now - HOUR) >= MAX_ASKS) return { status: 429, body: { error: 'rate_limited' } }

    const id = randomUUID()
    const cleanReason = sanitizeConsentText(reason, MAX_REASON * 2)
    const { item } = createItem(db, {
      userId: who.userId, kind: 'question', ...cardFields(doc.body.title, address, who.name, cleanReason),
      awaiting: 'user', position: 'top', originConvoId: convoId, originDeviceId: who.deviceId,
      createdBy: 'agent', consent: DOC_SHARE_ASK, inheritMission: false, now,
    })
    db.prepare(`INSERT INTO doc_share_asks(id,item_id,owner_id,device_id,doc_id,contact_id,peer_contact_id,contact,
      request_key,request_hash,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, item.id, who.userId, who.deviceId, docId, row.id, peerRowOf(db, row)?.id ?? null, address, requestKey, requestHash, now, now + DAY)
    return { ...accepted(id), event: marker(item, 'created', 'agent') }
  }).immediate

  function closeCard(ask) {
    db.prepare('UPDATE doc_share_asks SET pending_close=0 WHERE id=?').run(ask.id)
    const result = db.prepare(`UPDATE items SET state='closed', awaiting=NULL, resolution=?, chosen_action=?,
      closed_at=?, updated_at=? WHERE id=? AND user_id=? AND consent=? AND state='open'`)
      .run(ask.state === 'cancelled' ? 'cancelled' : 'decided', ask.state === 'declined' ? DECLINE : null,
        ask.closed_at, ask.closed_at, ask.item_id, ask.owner_id, DOC_SHARE_ASK)
    if (!result.changes) return null
    return marker(getItem(db, ask.owner_id, ask.item_id), 'closed', ask.state === 'declined' ? 'user' : 'agent')
  }

  const reconcile = db.transaction((now) => {
    db.prepare(`UPDATE doc_share_asks SET state='cancelled', closed_at=?, pending_close=1
      WHERE state='open' AND expires_at<=?`).run(now, enabled ? now : Number.MAX_SAFE_INTEGER)
    return db.prepare('SELECT * FROM doc_share_asks WHERE pending_close=1').all().map(closeCard).filter(Boolean)
  }).immediate

  function reconcileAsks() {
    try {
      if (!db.open) return
      const now = Date.now()
      if (needsClose.get(enabled ? now : Number.MAX_SAFE_INTEGER)) {
        for (const event of reconcile(now)) publish(event)
      }
    } catch {
      console.error('Document share asks could not be reconciled')
    }
  }

  const decline = db.transaction((who, item, body) => {
    if (!enabled || who.kind !== 'client' || isPanicLocked(db, who.userId)) return missing
    if (body.action !== DECLINE || body.reply_to != null || body.selected != null ||
        (body.actions != null && (!Array.isArray(body.actions) || body.actions.length))) {
      return { status: 400, body: { error: 'unknown_action' } }
    }
    const now = Date.now()
    const ask = db.prepare(`UPDATE doc_share_asks SET state='declined', closed_at=? WHERE owner_id=? AND item_id=?
      AND state='open' AND expires_at>? RETURNING *`).get(now, who.userId, item.id, now)
    if (!ask) return conflict('conflict')
    const event = closeCard(ask)
    return { status: 200, body: { item: getItem(db, who.userId, item.id) }, event }
  }).immediate

  return {
    reconcile: reconcileAsks,
    create(who, convoId, docId, body) {
      reconcileAsks()
      const { event, ...out } = create(who, convoId, docId, body)
      if (event) publish(event, true)
      return out
    },
    decline(who, item, body) {
      reconcileAsks()
      const { event, ...out } = decline(who, item, body)
      if (event) publish(event)
      return out
    },
    present(who, item) {
      if (who.kind !== 'client' || item?.consent !== DOC_SHARE_ASK || item.state !== 'open') return item
      const ask = askForItem.get(who.userId, item.id)
      if (!enabled || ask?.state !== 'open' || ask.expires_at <= Date.now()) return item
      const { doc_id, contact_id, contact } = ask
      return { ...item, share_ask: { doc_id, contact_id, contact } }
    },
  }
}
