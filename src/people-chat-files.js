// Files in a people chat. The bytes stay the sender's one blob; each half has
// a `chat_files` row for every file it shows, written with the message or its
// copy, and that row is what lets its person open it (canReadBlob) and keeps
// the blob from the media reaper (src/retention.js). A file of an own row has
// none on the other side, so only its owner can.
//
// On another journal the bytes stay with the sender's until its person asks
// for them (src/federation-media.js). The row there has an id for them in the
// shape of a blob's, and `peer_ref`, which names the file to the sender's
// journal: the id of the sender's own row, never the upload's. `sent_at` on
// that row says that a message took it there.
import { randomBytes } from 'node:crypto'
import { getContactRaw, isLiveRemote } from './contacts.js'
import { blobImageDims, getBlob } from './db.js'
import { isInboundFileBlob } from './inbound-files.js'
import { isPanicLocked } from './panic.js'
import { chatServices } from './people-chat-services.js'
import { sanitizePeerText, visibleText } from './peer-text.js'
import { peopleChatSessionCovers } from './people-chats.js'

export const FILE_BODY = 'Sent a file.'
export const FILES_MAX = 10
const FILE_MAX_BYTES = 50_000_000
const NAME_MAX = 200
// Of one contact, each way.
const DAY_BYTES = 1_000_000_000
const DAY_MS = 86_400_000
const SIDE_MAX = 100_000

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

// The text without those words, for someone who can open them after all.
export function withoutWords(body, files, sender) {
  if (body === filesInWords(FILE_BODY, files, sender)) return FILE_BODY
  const words = filesInWords('', files, sender)
  return words && body.endsWith(words) ? body.slice(0, -words.length) : body
}

// Cleaned again after the cut, which can leave a space or half an emoji: the
// other journal cleans it too, and has to get the same name.
const nameOf = (v) => visibleText(sanitizePeerText(visibleText(v).split(/[\\/]/).at(-1), NAME_MAX)).trimEnd().replace(/^\.+$/, '') || 'file'

// `[{blob_ref, name}]` as an app or a session names them, each an upload of
// this person's. → {files} with what the journal knows of each, or {error}.
// A session also says which it `made` in this very turn.
export function readFiles(db, userId, list, { byAgent = false } = {}) {
  if (list == null) return { files: [] }
  if (!Array.isArray(list) || list.some((f) => typeof f?.blob_ref !== 'string' || typeof f.name !== 'string')) return { error: 'files' }
  if (list.length > FILES_MAX) return { error: `A message can have at most ${FILES_MAX} files.` }
  const files = []
  for (const { blob_ref: ref, name, made } of list) {
    const blob = getBlob(db, ref)
    if (blob?.owner_user_id !== userId || (byAgent && isInboundFileBlob(db, ref))) return { error: 'That file is gone. Add it again.' }
    if (blob.size > FILE_MAX_BYTES) return { error: 'A file can be at most 50 MB.' }
    files.push({ blob_ref: ref, name: nameOf(name), mime: blob.content_type, size: blob.size, sha256: blob.sha256, ...blobImageDims(db, ref), ...(byAgent && made === true ? { made } : {}) })
  }
  return { files }
}

// The files of one more message, each under an id of its own.
export const newFiles = (files) => (files ?? []).map(({ id: _, ...f }) => ({ id: 'cf_' + randomBytes(9).toString('hex'), ...f }))
export const filesField = (files) => files.length ? { files } : {}

// With the message at `seq`, in its transaction.
export function keepFiles(db, h, seq, files, now = Date.now()) {
  const add = db.prepare(`INSERT INTO chat_files(id,user_id,chat_id,seq,blob_id,name,mime,size,sha256,width,height,duration_ms,peer_ref,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  for (const f of files) add.run(f.id, h.user_id, h.id, seq, f.blob_ref, f.name, f.mime, f.size, f.sha256, f.width ?? null, f.height ?? null, f.duration_ms ?? null, f.peer_ref ?? null, now)
}

// What the person's own session is told of a message's files. One from another
// journal is for its person alone: the session reads only that there is one.
export const filesFor = (files) => (files ?? []).filter((f) => !f.remote).map(({ blob_ref, name, mime, size }) => ({ blob_ref, name, mime, size }))
export const remoteWords = (files) => (files ?? []).filter((f) => f.remote).map(({ name }) => `\n(File: ${name}. Only your user can open it, not you.)`).join('')

// ---- between journals ----------------------------------------------------------

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/
export const fileMime = (v) => { const mime = typeof v === 'string' ? v.toLowerCase() : ''; return MIME.test(mime) ? mime : 'application/octet-stream' }
export const isMediaRef = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v)
const upTo = (v, max) => Number.isSafeInteger(v) && v > 0 && v <= max
// For layout only, and nothing when they make no sense.
const shape = ({ width, height, duration_ms }) => ({ ...(upTo(width, SIDE_MAX) && upTo(height, SIDE_MAX) ? { width, height } : {}), ...(upTo(duration_ms, DAY_MS) ? { duration_ms } : {}) })

// The files of a message as `chat.message` names them. What an agent posted
// goes as a file only when it was let through without a tap (`made`).
export const sentFiles = (files, byAgent) => (files ?? []).filter((f) => f.sha256 && (!byAgent || f.made))
  .map((f) => ({ media: f.id, name: f.name, mime: fileMime(f.mime?.split(';')[0].trim()), size: f.size, sha256: f.sha256, ...shape(f) }))

// And as they are read there. Null when that is no list of files.
export function readSentFiles(list) {
  if (!Array.isArray(list) || list.length > FILES_MAX) return null
  const ok = (f) => f && isMediaRef(f.media) && typeof f.name === 'string' && upTo(f.size, FILE_MAX_BYTES) && typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256)
  if (!list.every(ok) || new Set(list.map((f) => f.media)).size < list.length) return null
  return list.map((f) => ({ media: f.media, name: nameOf(f.name), mime: fileMime(f.mime), size: f.size, sha256: f.sha256, ...shape(f) }))
}

// A message of the other journal's in this half: {body, files, rows}, `rows`
// for keepFiles.
export function arrivedFiles(db, h, { body, files: sent }) {
  if (!sent || !showsFiles(db, h.user_id)) return { body, files: [], rows: [] }
  const rows = newFiles(sent.map(({ media, ...f }) => ({ blob_ref: randomBytes(16).toString('hex'), ...f, remote: true, peer_ref: media })))
  return { body: withoutWords(body, sent, h.peer_name), files: rows.map(({ peer_ref: _, ...f }) => f), rows }
}

// A message with these is on its way out, and may arrive.
export function markSent(db, h, files, now = Date.now()) {
  const mark = db.prepare('UPDATE chat_files SET sent_at=COALESCE(sent_at,?) WHERE user_id=? AND chat_id=? AND id=? AND peer_ref IS NULL')
  for (const { media } of files) mark.run(now, h.user_id, h.id, media)
}

// Whether the chat is open, with the contact it was opened with.
function roomIsLive(db, room) {
  const contact = room?.state === 'joined' ? getContactRaw(db, room.user_id, room.contact_id) : null
  return isLiveRemote(db, contact) && contact.peer_user === room.peer_name && contact.peer_journal === room.peer_host && showsFiles(db, room.user_id)
}

// What a `media.fetch` with {chat, media} may have: {blob, userId}, or
// {status, error}. `key` is the one that signed.
export function fileForPeer(db, { chat, media, from, to, key }) {
  const at = to.lastIndexOf('@')
  const room = db.prepare(`SELECT r.* FROM fed_rooms r JOIN users u ON u.id=r.user_id WHERE r.kind='chat' AND r.ref=? AND u.name=?
    AND r.peer_name || '@' || r.peer_host = ? AND r.state='joined'`).get(chat, to.slice(0, at), from)
  if (!roomIsLive(db, room) || getContactRaw(db, room.user_id, room.contact_id).peer_journal_key !== key) return { status: 403, error: 'not_shared' }
  if (isPanicLocked(db, room.user_id)) return { status: 423, error: 'paused' }
  const blob = db.prepare(`SELECT b.* FROM chat_files f JOIN blobs b ON b.id=f.blob_id AND b.owner_user_id=f.user_id
    WHERE f.id=? AND f.user_id=? AND f.chat_id=? AND f.sent_at IS NOT NULL AND f.peer_ref IS NULL`).get(media, room.user_id, room.id)
  return blob ? { blob, userId: room.user_id } : { status: 404, error: 'not_found' }
}

// A file another journal offered this person, by its id here. `live`: it can
// be fetched now; `ask` is what for.
export function fileFromPeer(db, userId, id) {
  const f = db.prepare(`SELECT c.id AS fg_id, c.blob_id AS id, c.user_id, c.chat_id, c.peer_ref AS ref, c.mime, c.size, c.sha256, m.disk_path
    FROM chat_files c LEFT JOIN fed_media m ON m.id=c.blob_id AND m.user_id=c.user_id WHERE c.blob_id=? AND c.user_id=? AND c.peer_ref IS NOT NULL`).get(id, userId)
  const room = f && db.prepare("SELECT * FROM fed_rooms WHERE kind='chat' AND id=? AND user_id=?").get(f.chat_id, userId)
  return room ? { ...f, chat: true, live: roomIsLive(db, room), owner_name: room.peer_name, peer_host: room.peer_host, ask: { chat: room.ref, media: f.ref } } : null
}

const dayOf = (now) => Math.floor(now / DAY_MS)
export const untilTomorrow = (now = Date.now()) => Math.ceil(((dayOf(now) + 1) * DAY_MS - now) / 1000)
// Counts these bytes for today, `in` from this contact's journal or `out` to
// it. False, and nothing counted, when that is more than a day has.
export function countBytes(db, { userId, peer, way, bytes }, now = Date.now()) {
  return db.transaction(() => {
    const day = dayOf(now)
    db.prepare('DELETE FROM chat_file_days WHERE day<?').run(day)
    const used = db.prepare('SELECT bytes FROM chat_file_days WHERE user_id=? AND peer=? AND way=? AND day=?').pluck().get(userId, peer, way, day) ?? 0
    if (used + bytes > (chatServices(db).fileDayBytes ?? DAY_BYTES)) return false
    db.prepare(`INSERT INTO chat_file_days(user_id,peer,way,day,bytes) VALUES(?,?,?,?,?)
      ON CONFLICT DO UPDATE SET bytes=bytes+excluded.bytes`).run(userId, peer, way, day, bytes)
    return true
  })()
}
// That many of the bytes counted at `now` never came.
export const uncountBytes = (db, { userId, peer, way, bytes }, now) => db.prepare('UPDATE chat_file_days SET bytes=MAX(0, bytes-?) WHERE user_id=? AND peer=? AND way=? AND day=?').run(bytes, userId, peer, way, dayOf(now))
