// Matron documents in a people chat. Posting one shares it with the other
// person, for editing, through the ordinary document share
// (src/docs-share-http.js); `chat_docs` only says which documents a half of a
// chat has. A share made by posting it here ends with the chat, by trigger
// (src/people-chat-work-schema.js).
//
// A title is never stored with the chat.
import { createHash } from 'node:crypto'
import { append, broadcastAppended, findDuplicateAppend } from './journal.js'
import { getContactRaw } from './contacts.js'
import { authorized, changeRole, editUnsupported, incomingSummary, startShare } from './docs-share-http.js'
import { liveForDoc, shareableDoc, shareableDocs } from './docs-share-state.js'
import { RECEIPT_TTL_MS } from './federation-inbound.js'
import { isPanicLocked } from './panic.js'
import { peopleChatSendKey, validPeopleChatLocalId } from './people-chat-local-id.js'
import { chatAvailable, onChatOwnerSend, ownAgentRefusal } from './people-chat-agents.js'
import { addRow, DOC_BODY, docsField, docsOn, receivedDoc, rowByDoc } from './people-chat-doc-rows.js'
import { chatServices } from './people-chat-services.js'
import { chatWay } from './people-chat-session.js'
import { userName } from './people-chat-view.js'
import { nameOf } from './people-chat-work.js'
import { getHalf, sendIntoPeopleChat, twinOf } from './people-chats.js'

const LIST_MAX = 50
const CHOICES_MAX = 50
const LIST_WAIT_MS = 2000

const refusal = (status, error, more = {}) => ({ status, body: { error, ...more } })
const DOCS_OFF = refusal(403, 'docs_off')
const UNREACHABLE = refusal(503, 'peer_unreachable')
const NOT_OPEN = refusal(409, 'not_open')

// Thrown inside the transaction that saves a message, so that nothing of it
// stays. `refusable` turns it back into the answer.
class Refused extends Error {
  constructor(docId, { status, body }) { super('refused'); this.answer = { status, body: { ...body, doc_id: docId } } }
}
export function refusable(fn) {
  try { return fn() } catch (err) {
    if (err instanceof Refused) return err.answer
    throw err
  }
}

// ---- sharing by posting ------------------------------------------------------------

// A document that is not shared yet is shared for editing. One the person
// shared for comments stays so when an agent posts it; only the person's own
// + in the message box raises it (`raise`), and the end of the chat takes that
// back (src/people-chat-work-schema.js).

// What the contact's journal can take, asked before the transaction that
// shares: {role, probe}. Nothing to ask on one journal, or when none of the
// documents gets a new share or role.
export async function askPeer(ctx, h, docIds, recheck = () => {}, { raise = false } = {}) {
  const { db } = ctx
  const { docShareRelay: relay } = chatServices(db)
  const ready = (id) => { const s = liveForDoc(db, id); return s?.contact_id === h.contact_id && (!raise || s.role === 'edit') }
  if (h.peer_user_id != null || !docsOn(db) || docIds.every(ready)) return { role: 'edit' }
  const contact = getContactRaw(db, h.user_id, h.contact_id)
  if (!contact || !relay) return { role: 'edit', probe: { error: UNREACHABLE } }
  const probe = await relay.probe(contact, recheck, { editing: true })
  if (probe.error !== editUnsupported) return { role: 'edit', probe }
  return { role: 'comment', probe: await relay.probe(contact, recheck) }
}

// Shares one document in this chat, inside the caller's transaction.
function shareInChat(db, h, docId, key, { role, probe }, raise, now) {
  const refuse = (answer) => { throw new Refused(docId, answer) }
  if (!docsOn(db)) refuse(DOCS_OFF)
  const doc = shareableDoc(db, docId, h.user_id)
  if (!doc) refuse(refusal(404, 'not_shareable'))
  let share = liveForDoc(db, docId)
  if (share && !authorized(db, share, { includePaused: true })) share = null
  let madeHere = 0
  let raised = null
  if (share && share.contact_id !== h.contact_id) {
    refuse(refusal(409, 'shared_elsewhere', { with: nameOf(getContactRaw(db, h.user_id, share.contact_id)?.peer_user) }))
  } else if (share) {
    if (raise && role === 'edit' && share.role !== role) raised = changeRole(db, h.user_id, docId, share.id, { role }, probe)
    if (raised && raised.status !== 200) refuse(raised)
  } else {
    const made = startShare(db, h.user_id, docId, {
      contact_id: h.contact_id, base_version: doc.version, role,
      mutation_key: createHash('sha256').update(JSON.stringify([h.id, key, docId])).digest('hex'),
    }, chatServices(db).docShareRelay, probe, true, true)
    if (made.status !== 201) refuse(made.status === 404 ? refusal(404, 'not_shareable') : made)
    madeHere = 1
  }
  share = liveForDoc(db, docId)
  const row = rowByDoc(db, h, docId)
  // One that was shared here before keeps its mark.
  if (row) db.prepare('UPDATE chat_docs SET made_here=CASE WHEN share_id IS ? THEN made_here ELSE ? END, share_id=? WHERE id=?').run(share.id, madeHere, share.id, row.id)
  const mine = row ?? addRow(db, h, { docId, shareId: share.id, madeHere, version: doc.version }, now)
  if (raised) db.prepare('UPDATE chat_docs SET raised=1 WHERE id=?').run(mine.id)
  const twin = h.peer_user_id == null ? null : twinOf(db, h)
  if (twin) receivedDoc(db, twin, share.id, doc.version, now)
  return { doc_id: docId, id: mine.id, role: share.role }
}

// The documents of one message: shared with the other person, or only noted
// as this person's own (`own`). → [{doc_id, id, role}]
export function attachDocs(db, h, docIds, { own = false, raise = false, key, peer = { role: 'edit' } }, now = Date.now()) {
  return docIds.map((docId) => {
    if (!own) return shareInChat(db, h, docId, key, peer, raise, now)
    const doc = db.prepare('SELECT version FROM docs WHERE id=? AND user_id=?').get(docId, h.user_id)
    if (!doc) throw new Refused(docId, refusal(404, 'not_shareable'))
    return { doc_id: docId, id: (rowByDoc(db, h, docId) ?? addRow(db, h, { docId, version: doc.version }, now)).id, role: null }
  })
}

// POST /people-chats/:id/docs: + in the message box. The tap is the consent.
export async function putDoc(ctx, who, half, { doc_id: docId, to, local_id: localId }, recheck) {
  const { db, hub } = ctx
  if (typeof docId !== 'string' || !docId || (to !== 'own' && to !== 'peer') || !validPeopleChatLocalId(localId)) return refusal(400, 'bad_request')
  const idemKey = peopleChatSendKey(who.deviceId, localId)
  const answer = (h, seq) => ({ status: 201, body: { seq, doc: ownEntry(db, h, rowByDoc(db, h, docId)) } })
  const already = () => findDuplicateAppend(db, half.user_id, half.convo_id, idemKey)
  // The chat as it is now, or why it can't take the document.
  const open = () => {
    const h = getHalf(db, half.id, half.user_id)
    if (!chatAvailable(db, h)) return { no: NOT_OPEN }
    return to === 'own' && (chatWay(db, h) !== 'session' || ownAgentRefusal(ctx, h)) ? { no: refusal(409, 'no_agent') } : { h }
  }
  const first = already()
  if (first) return rowByDoc(db, half, docId) ? answer(half, first.seq) : refusal(409, 'conflict')
  const before = open()
  if (before.no) return before.no
  const peer = await askPeer(ctx, before.h, [docId], recheck, { raise: true })
  recheck()
  const { h, no } = open()
  if (no) return no
  let event
  const save = () => {
    const saved = db.transaction(() => {
      const twice = already()
      if (twice) return twice
      const docs = attachDocs(db, h, [docId], { raise: true, key: idemKey, peer })
      event = { userId: h.user_id, convoId: h.convo_id, sender: 'user:' + userName(db, h.user_id), type: 'text',
        payload: { body: DOC_BODY, auto_body: true, to, ...docsField(docs), local_id: localId }, idemKey }
      return append(db, event)
    })()
    if (!saved.duplicate) broadcastAppended(db, hub, { ...event, ...saved })
    return saved
  }
  return refusable(() => {
    const sent = sendIntoPeopleChat(ctx, h, save)
    onChatOwnerSend(ctx, { kind: 'client', userId: h.user_id }, h, sent)
    return answer(h, sent.seq)
  })
}

// GET /people-chats/:id/docs/choices
export function docChoices(db, h) {
  if (!docsOn(db)) return DOCS_OFF
  const docs = shareableDocs(db, h.user_id, CHOICES_MAX).map(({ id, title, version, updated_at }) => {
    const share = liveForDoc(db, id)
    const contact = share && authorized(db, share, { includePaused: true, summary: true }) && getContactRaw(db, h.user_id, share.contact_id)
    return { doc_id: id, title, version, updated_at, ...(contact ? { shared_with: nameOf(contact.peer_user) } : {}) }
  })
  return { status: 200, body: { docs } }
}

// ---- the list -----------------------------------------------------------------------

const BY_ME = { user: 'me', agent: 'my_agent' }
const BY_PEER = { recipient: 'peer', recipient_agent: 'peer_agent' }
const BY_OWNER = { owner: 'peer', owner_agent: 'peer_agent', you: 'me', your_agent: 'my_agent' }

// A document of the person's own.
function ownEntry(db, h, row) {
  const base = { id: row.id, share_id: null, doc_id: row.doc_id, yours: true }
  const doc = db.prepare('SELECT title, version, updated_at, updated_by, updated_share_id FROM docs WHERE id=? AND user_id=?').get(row.doc_id, h.user_id)
  if (!doc) return { ...base, state: 'ended' }
  const share = row.share_id && db.prepare('SELECT * FROM doc_shares WHERE id=? AND ended_at IS NULL').get(row.share_id)
  const live = share && authorized(db, share, { includePaused: true, summary: true })
  const { title, version, updated_at } = doc
  const peers = () => db.prepare('SELECT 1 FROM doc_shares WHERE id=? AND contact_id=?').get(doc.updated_share_id, h.contact_id)
  return { ...base, ...(live ? { share_id: share.id, state: 'open', role: share.role } : { state: 'mine_only' }), title, version, updated_at,
    last_by: BY_ME[doc.updated_by ?? 'agent'] ?? (peers() ? BY_PEER[doc.updated_by] : null) ?? 'other' }
}

// Whether the other person can open this one of the person's own documents.
export function openInChat(db, h, docId) {
  const row = rowByDoc(db, h, docId)
  return !!row && ownEntry(db, h, row).state === 'open'
}

const sharedEntry = (row, summary) => ({ id: row.id, share_id: row.share_id, yours: false, state: 'open', role: summary.role ?? 'comment',
  title: summary.title, version: summary.version, updated_at: summary.updated_at, last_by: BY_OWNER[summary.last_by] ?? 'other' })

// One the other person shared, on this journal or theirs.
async function peerEntry(ctx, h, row, signal) {
  const { db } = ctx
  const { docShareRelay: relay, shareFilter } = chatServices(db)
  const as = (state) => ({ id: row.id, share_id: row.share_id, yours: false, state })
  if (h.peer_user_id != null) {
    const share = db.prepare('SELECT * FROM doc_shares WHERE id=? AND recipient_id=?').get(row.share_id, h.user_id)
    const doc = authorized(db, share, { includePaused: true, summary: true })
    if (!doc) return as('ended')
    return isPanicLocked(db, share.owner_id) ? as('paused') : sharedEntry(row, incomingSummary(db, share, doc, shareFilter, true))
  }
  const entry = relay?.entry(h.user_id, row.share_id)
  // The offer can still be on its way; an ended one is forgotten after a while.
  if (!entry) return as(row.created_at > Date.now() - RECEIPT_TTL_MS ? 'unreachable' : 'ended')
  if (entry.ended_at !== null || entry.contact_id !== h.contact_id) return as('ended')
  const { status, body } = await relay.listRead(h.user_id, row.share_id, 'summary', signal, () => {})
  if (status === 200) return sharedEntry(row, body)
  return status === 404 ? as('ended') : status === 423 ? as('paused') : { ...as('unreachable'), late: true }
}

// The documents of a chat, newest first, for its person's app and for the
// session: {docs, incomplete}. `incomplete`: a journal gave no answer in time.
// `own`: the person's own alone, for which no other journal is asked.
export async function listChatDocs(ctx, h, { own: ownOnly = false } = {}) {
  const { db } = ctx
  if (!docsOn(db)) return { docs: [], incomplete: false }
  // The person's own are counted apart: what the other side names can't push
  // them out.
  const rows = ['NOT NULL', ...(ownOnly ? [] : ['NULL'])].flatMap((own) => db.prepare(`SELECT rowid, * FROM chat_docs WHERE user_id=? AND chat_id=? AND doc_id IS ${own}
    ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(h.user_id, h.id, LIST_MAX)).sort((a, b) => b.created_at - a.created_at || b.rowid - a.rowid)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LIST_WAIT_MS)
  try {
    const entries = await Promise.all(rows.map((row) => row.doc_id ? ownEntry(db, h, row) : peerEntry(ctx, h, row, controller.signal)))
    return { docs: entries.map(({ late: _, ...entry }) => entry), incomplete: entries.some((entry) => entry.late) }
  } finally {
    clearTimeout(timer)
  }
}

// ---- "Priya changed a document." --------------------------------------------------

// The line in the reader's half about a new version the other person or their
// agent made, inside the caller's transaction. → the event, or null. Several
// quick changes are one line: none while there is one after the newest
// message that isn't folded. `by` null: only the version is noted.
function changedLine(db, row, version, by) {
  if (version <= row.version) return null
  db.prepare('UPDATE chat_docs SET version=? WHERE id=?').run(version, row.id)
  const h = by && getHalf(db, row.chat_id, row.user_id)
  if (h?.state !== 'open') return null
  const since = db.prepare(`SELECT seq FROM events WHERE +user_id=? AND convo_id=? AND type='text' AND json_type(payload,'$.notice') IS NOT 'object'
    AND (sender<>'journal' OR json_extract(payload,'$.notice')='chat.private') ORDER BY seq DESC LIMIT 1`).pluck().get(h.user_id, h.convo_id) ?? 0
  if (db.prepare(`SELECT 1 FROM events WHERE +user_id=? AND convo_id=? AND type='text' AND seq>? AND sender='journal'
    AND json_extract(payload,'$.doc.id')=? LIMIT 1`).get(h.user_id, h.convo_id, since, row.id)) return null
  // Without the title: the app fills it in.
  const event = { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text', payload: {
    body: `${nameOf(h.peer_name)} changed a document.`, silent: true, notice: { kind: 'chat.doc', weight: 'fold' }, doc: { id: row.id, version, by },
  } }
  return { ...event, ...append(db, event) }
}

// A new version on this journal, inside the transaction that saves it
// (src/docs.js saveDocVersion). The reader is whoever didn't make it.
export function docVersionSaved({ db, hub }, { id, user_id: ownerId, version }, by, shareId) {
  const share = liveForDoc(db, id)
  if (!share) return
  const byPeer = BY_PEER[by]
  const rows = byPeer ? db.prepare('SELECT * FROM chat_docs WHERE share_id=? AND user_id=? AND doc_id=?').all(shareId, ownerId, id)
    : db.prepare('SELECT * FROM chat_docs WHERE share_id=? AND doc_id IS NULL').all(share.id)
  const lines = rows.map((row) => changedLine(db, row, version, byPeer ?? (by === 'agent' ? 'peer_agent' : 'peer'))).filter(Boolean)
  if (!lines.length) return
  // Sent once the caller's transaction is over, unless it was undone.
  queueMicrotask(() => {
    if (!db.open) return
    for (const line of lines) {
      const saved = db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').pluck().get(line.userId, line.seq)
      if (saved === JSON.stringify(line.payload)) broadcastAppended(db, hub, line)
    }
  })
}

// A document of the other journal's: its notices don't say what changed, so
// its summary is read. The first read only says where the document stood.
const reading = new WeakMap()
export function docNoticed(ctx, userId, shareId) {
  const { db, hub } = ctx
  const { docShareRelay: relay } = chatServices(db)
  const rows = () => db.prepare('SELECT * FROM chat_docs WHERE share_id=? AND user_id=? AND doc_id IS NULL').all(shareId, userId)
  if (!relay || !rows().length) return
  if (!reading.has(db)) reading.set(db, new Map())
  const reads = reading.get(db)
  const key = JSON.stringify([userId, shareId])
  if (reads.has(key) && reads.get(key) !== 'failed') { reads.set(key, 'again'); return }
  reads.set(key, 'reading')
  relay.direct(userId, shareId, { mode: 'summary' }, () => {}).then(({ status, body }) => {
    if (!db.open) return false
    if (status !== 200) return status === 404
    const by = { owner: 'peer', owner_agent: 'peer_agent' }[body.last_by] ?? null
    const lines = db.transaction(() => rows().map((row) => changedLine(db, row, body.version, row.version ? by : null)).filter(Boolean))()
    for (const line of lines) broadcastAppended(db, hub, line)
    return true
  }).catch((err) => { console.error('people chats: a changed document was not read (tried again later)', err.message); return false })
    .then((done) => {
      const again = reads.get(key) === 'again'
      if (done) reads.delete(key)
      else reads.set(key, 'failed')
      if (again && db.open) docNoticed(ctx, userId, shareId)
    })
}

export function sweepDocReads(ctx) {
  for (const [key, state] of reading.get(ctx.db) ?? []) if (state === 'failed') docNoticed(ctx, ...JSON.parse(key))
}
