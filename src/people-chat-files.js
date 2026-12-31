// Files in a people chat. The bytes stay the sender's one blob; each half has
// a `chat_files` row for every file it shows, written with the message or its
// copy, and that row is what lets its person open it (canReadBlob) and keeps
// the blob from the media reaper (src/retention.js). A file of an own row has
// none on the other side, so only its owner can.
import { randomBytes } from 'node:crypto'
import { blobImageDims, getBlob } from './db.js'
import { isInboundFileBlob } from './inbound-files.js'
import { sanitizePeerText, visibleText } from './peer-text.js'
import { peopleChatSessionCovers } from './people-chats.js'

export const FILE_BODY = 'Sent a file.'
export const FILES_MAX = 10
const FILE_MAX_BYTES = 50_000_000
const NAME_MAX = 200

// Whether this person's apps show files in a chat.
export const showsFiles = (db, userId) => peopleChatSessionCovers(db, userId)
const line = ({ name }) => `${name} is ready. Your Matron can't open files here yet.`
// What the apps call a recording made in the message box.
const isVoiceNote = ({ name }) => /^voice-note\.(?:webm|m4a|ogg)$/.test(name)
// The message of `sender` for someone who can't open its files: each by its
// name. A voice note comes with what was said in it, which is enough.
export function filesInWords(body, files, sender) {
  const words = body === FILE_BODY ? [] : [body]
  const voice = !words.length && files.some(isVoiceNote) ? [`${sender} sent a voice note. Your Matron can't play it here yet.`] : []
  return [...words, ...voice, ...files.filter((f) => !isVoiceNote(f)).map(line)].join('\n')
}

const nameOf = (v) => sanitizePeerText(visibleText(v).split(/[\\/]/).at(-1), NAME_MAX) || 'file'

// `[{blob_ref, name}]` as an app or a session names them, each an upload of
// this person's. → {files} with what the journal knows of each, or {error}.
export function readFiles(db, userId, list, { byAgent = false } = {}) {
  if (list == null) return { files: [] }
  if (!Array.isArray(list) || list.some((f) => typeof f?.blob_ref !== 'string' || typeof f.name !== 'string')) return { error: 'files' }
  if (list.length > FILES_MAX) return { error: `A message can have at most ${FILES_MAX} files.` }
  const files = []
  for (const { blob_ref: ref, name } of list) {
    const blob = getBlob(db, ref)
    if (blob?.owner_user_id !== userId || (byAgent && isInboundFileBlob(db, ref))) return { error: 'That file is gone. Add it again.' }
    if (blob.size > FILE_MAX_BYTES) return { error: 'A file can be at most 50 MB.' }
    files.push({ blob_ref: ref, name: nameOf(name), mime: blob.content_type, size: blob.size, sha256: blob.sha256, ...blobImageDims(db, ref) })
  }
  return { files }
}

// The files of one more message, each under an id of its own.
export const newFiles = (files) => (files ?? []).map(({ id: _, ...f }) => ({ id: 'cf_' + randomBytes(9).toString('hex'), ...f }))
export const filesField = (files) => files.length ? { files } : {}

// With the message at `seq`, in its transaction.
export function keepFiles(db, h, seq, files, now = Date.now()) {
  const add = db.prepare(`INSERT INTO chat_files(id,user_id,chat_id,seq,blob_id,name,mime,size,sha256,width,height,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
  for (const f of files) add.run(f.id, h.user_id, h.id, seq, f.blob_ref, f.name, f.mime, f.size, f.sha256, f.width ?? null, f.height ?? null, now)
}

// What the person's own session is told of a message's files.
export const filesFor = (files) => (files ?? []).map(({ blob_ref, name, mime, size }) => ({ blob_ref, name, mime, size }))
