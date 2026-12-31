// Which documents each half of a people chat has (`chat_docs`). Apart from
// src/people-chat-docs.js, which shares and lists them, because the code that
// copies messages and saves documents needs only this.
import { randomBytes } from 'node:crypto'
import { chatServices } from './people-chat-services.js'
import { peopleChatSessionCovers } from './people-chats.js'

export const DOC_BODY = 'Shared a document.'
const DOC_LINE = 'I shared a document with you. It\'s under “Shared with you”.'
export const docsOn = (db) => { const { docShare, docEdit } = chatServices(db); return !!(docShare && docEdit) }
// Whether this person's apps show documents in a chat. One whose don't gets
// the words instead: the share works all the same.
export const showsDocs = (db, userId) => docsOn(db) && peopleChatSessionCovers(db, userId)
export const inWords = (body) => body === DOC_BODY ? DOC_LINE : `${body}\n${DOC_LINE}`

const rowById = (db, h, id) => db.prepare('SELECT * FROM chat_docs WHERE user_id=? AND chat_id=? AND id=?').get(h.user_id, h.id, id) ?? null
const rowByShare = (db, h, shareId) => db.prepare('SELECT * FROM chat_docs WHERE user_id=? AND chat_id=? AND share_id=?').get(h.user_id, h.id, shareId) ?? null
export const rowByDoc = (db, h, docId) => db.prepare('SELECT * FROM chat_docs WHERE user_id=? AND chat_id=? AND doc_id=?').get(h.user_id, h.id, docId) ?? null

export function addRow(db, h, { docId = null, shareId = null, madeHere = 0, version = 0 }, now) {
  return db.prepare(`INSERT INTO chat_docs(id,user_id,chat_id,doc_id,share_id,made_here,version,created_at) VALUES(?,?,?,?,?,?,?,?) RETURNING *`)
    .get('cd_' + randomBytes(9).toString('hex'), h.user_id, h.id, docId, shareId, madeHere, version, now)
}

// The other person's row for a share they were given.
export const receivedDoc = (db, h, shareId, version = 0, now = Date.now()) => rowByShare(db, h, shareId) ?? addRow(db, h, { shareId, version }, now)

export const docIdsOf = (docs) => Array.isArray(docs) ? docs.map((d) => d?.id).filter((id) => typeof id === 'string') : []
// The documents an own row names, for passing it on.
export const docsOfRow = (db, h, docs) => docIdsOf(docs).map((id) => rowById(db, h, id)?.doc_id).filter(Boolean)
// What a message's documents are in the other person's half, on this journal.
export function copiedDocs(db, from, to, docs) {
  return docIdsOf(docs).map((id) => rowById(db, from, id)?.share_id).filter(Boolean).map((shareId) => ({ id: receivedDoc(db, to, shareId).id }))
}
export const docsField = (docs) => docs.length ? { docs: docs.map(({ id }) => ({ id })) } : {}
// And in the other journal's: the shares, by the id both have.
export const sentDocs = (db, h, docs) => docIdsOf(docs).map((id) => rowById(db, h, id)?.share_id).filter(Boolean)
// What the other journal's message names, in this half. A share that came
// from somebody else, or was made on this journal, is not theirs to show.
export function arrivedDocs(db, h, shareIds) {
  const here = db.prepare('SELECT 1 FROM doc_shares WHERE id=?')
  const from = db.prepare('SELECT contact_id FROM doc_share_inbox WHERE user_id=? AND id=?').pluck()
  return shareIds.filter((id) => !here.get(id) && (from.get(h.user_id, id) ?? h.contact_id) === h.contact_id).map((id) => ({ id: receivedDoc(db, h, id).id }))
}
