// What the session behind a people chat (src/people-chat-session.js) writes
// into the chat and reads from it, over HTTP and only from its own box.
//
// A post is for both people, or an own row: the sender `journal`, which is
// never copied, with the notice `chat.private`. What the box marks private is
// always an own row, whoever it was meant for. Only its person can pass one
// on, with a tap (showPost), and then exactly as it is stored, with its
// documents as they were then. Where `posts` is `ok` that is every post. To
// another journal a post with files crosses by itself only when the agent made
// them all, in a turn its own person asked for.
import { createHash } from 'node:crypto'
import { getBlob } from './db.js'
import { readDocs } from './docs.js'
import { append, broadcastAppended, findDuplicateAppend } from './journal.js'
import { cleanBody, sanitizePeerText } from './peer-text.js'
import { addressPeer, chatAvailable, chatPost, publishPost } from './people-chat-agents.js'
import { docIdsOf, docsField, docsOfRow } from './people-chat-doc-rows.js'
import { askPeer, attachDocs, listChatDocs, openInChat, refusable } from './people-chat-docs.js'
import { filesField, filesFor, filesInWords, keepFiles, newFiles, readFiles, remoteWords } from './people-chat-files.js'
import { parse } from './people-chat-links.js'
import { chatServices } from './people-chat-services.js'
import { chatLimits, limitFields, openRequests, sessionOfBox } from './people-chat-session.js'
import { dedicatedAgent, messageTo, userName } from './people-chat-view.js'
import { nameOf, shown } from './people-chat-work.js'
import { getHalf, resumePeopleChatSend, sendIntoPeopleChat } from './people-chats.js'

export const PRIVATE_NOTICE = 'chat.private'
const TO = new Set(['chat', 'only_you', 'other_person'])
const WHY = new Set(['not_posted', 'asked', 'private', 'secret', 'strict'])
const USED = new Set(['memories', 'search', 'chats', 'tracker', 'documents', 'connector', 'files'])
const USED_MAX = 8
const DOCS_MAX = 10
const USED_NAME_MAX = 40
const PAGE = 50
const PAGE_MAX = 100

const result = (status, body) => ({ status, body })
const missing = () => result(404, { error: 'not_found' })
const notOpen = () => result(409, { error: 'not_open' })
const bad = (detail) => ({ refused: result(400, { error: 'bad_request', detail }) })
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// {s, h}, or {refused} for a box that doesn't run this session.
function access(ctx, who, convoId) {
  const at = sessionOfBox(ctx, who, convoId)
  if (at) return at
  // Its own session, over because the chat is.
  const ended = ctx.db.prepare('SELECT chat_id FROM chat_sessions WHERE convo_id=? AND user_id=? AND device_id=? AND ended_at IS NOT NULL').get(convoId, who.userId, who.deviceId)
  return { refused: ended && getHalf(ctx.db, ended.chat_id, who.userId)?.state === 'ended' ? notOpen() : missing() }
}

function readUsed(list) {
  if (list == null) return []
  if (!Array.isArray(list) || list.length > USED_MAX || !list.every((u) => isObject(u) && USED.has(u.kind) && (u.name == null || typeof u.name === 'string'))) return null
  return list.map(({ kind, name }) => {
    const label = nameOf(sanitizePeerText(name, USED_NAME_MAX))
    return { kind, ...(label ? { name: label } : {}) }
  })
}

function readPost(db, h, body) {
  const { work_id: workId = null, text, to = 'chat', private: hidden = false, auto = false, why = null } = body
  if (typeof text !== 'string') return bad('text')
  const clean = cleanBody(text)
  if (clean.limitError) return bad(clean.limitError)
  if (!clean.body.trim()) return bad('text')
  if (!TO.has(to)) return bad('to is chat, only_you or other_person')
  if (typeof hidden !== 'boolean') return bad('private')
  if (typeof auto !== 'boolean') return bad('auto')
  if (why !== null && !WHY.has(why)) return bad('why')
  const used = readUsed(body.used)
  if (!used) return bad('used')
  const work = workId === null ? null : db.prepare("SELECT ask_seq, asked_by FROM chat_work WHERE id=? AND chat_id=? AND user_id=? AND kind='session'").get(String(workId), h.id, h.user_id)
  if (workId !== null && !work) return bad('work_id')
  const docs = body.docs ?? []
  if (!Array.isArray(docs) || docs.length > DOCS_MAX || !docs.every((id) => typeof id === 'string' && id) || new Set(docs).size < docs.length) return bad('docs')
  const { files, error } = readFiles(db, h.user_id, body.files, { byAgent: true })
  if (error) return bad(error)
  // Decided here, whatever the box made of `to`.
  const own = hidden || to === 'only_you'
  // What the other person asked is answered to them.
  return { text: clean.body, own, toPeer: !own && (to === 'other_person' || work?.asked_by === 'peer'), why: why ?? (hidden ? 'private' : null), used, askSeq: work?.ask_seq ?? null, docs, files }
}

// Whether a post with files goes to the other person without a tap. `made` is
// the box's word, so it has to fit: nothing is made before it was asked for,
// or for a request that is over.
function mayCross(db, h, { files }, workId) {
  if (h.peer_user_id != null) return true
  const asked = db.prepare("SELECT created_at FROM chat_work WHERE id=? AND asked_by='me' AND ended_at IS NULL").pluck().get(String(workId))
  return asked != null && files.every((f) => f.made && getBlob(db, f.blob_ref).created_at >= asked)
}

// The documents of an own row, with the version its person can read there.
const docNow = (db, h, entry) => db.prepare('SELECT id, version, updated_at, updated_by FROM docs WHERE id=? AND user_id=?').get(docsOfRow(db, h, [entry])[0], h.user_id)
const withVersions = (db, h, docs) => docs.map((entry) => ({ id: entry.id, version: docNow(db, h, entry)?.version }))

// Whether a document of an own row is another one by now than its person read
// there. Not when the other person can open it already, nor when its own person
// saved last: they wrote that. Rows from before the versions go by the time.
function changedSince(db, h, ev, docs) {
  return docs.some((entry) => {
    const doc = docNow(db, h, entry)
    if (!doc || doc.updated_by === 'user' || openInChat(db, h, doc.id)) return false
    return Number.isSafeInteger(entry.version) ? doc.version !== entry.version : doc.updated_at > ev.ts
  })
}

// The same own row once more, at the end of the chat, with the documents as
// they are now. One for each version, however often an old one is tapped.
// `first`: the row it all began with.
function showAgain(ctx, h, first, row) {
  const { db } = ctx
  const docs = withVersions(db, h, row.docs)
  const event = { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text', idemKey: `chat-post-again:${first}:${docs.map((d) => d.version).join('.')}` }
  const saved = db.transaction(() => {
    const twice = findDuplicateAppend(db, h.user_id, h.convo_id, event.idemKey)
    if (twice) return twice
    const files = newFiles(row.files)
    const { files: _, ...rest } = row
    event.payload = { ...rest, docs, ...filesField(files), again_of: first }
    const r = append(db, event)
    keepFiles(db, h, r.seq, files)
    return r
  })()
  if (!saved.duplicate) publishPost({ ...ctx, pushPipeline: ctx.pushPipeline ?? chatServices(db).pushPipeline }, event, saved)
  return result(409, { error: 'doc_changed', seq: saved.seq })
}

function postEvent(h, agent, post) {
  if (!post.own) {
    const { body, mentions } = post.toPeer ? addressPeer(h, post.text) : { body: post.text }
    return chatPost(h, agent, body, null, { to: post.toPeer ? 'peer' : 'own', mentions })
  }
  return { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text', payload: {
    body: post.text, notice: PRIVATE_NOTICE, agent_ref: agent.agent_ref, ...(post.why ? { why: post.why } : {}),
    ...(post.used.length ? { used: post.used } : {}), ...(post.askSeq ? { ask_seq: post.askSeq } : {}),
  } }
}

// POST /conversations/:convo/chat-posts. `idem` is the caller's key.
export async function postToChat(ctx, who, convoId, body, idem) {
  const { db } = ctx
  // What there is to post now, or the answer. Asked again after every wait.
  const look = () => {
    const { h, refused } = access(ctx, who, convoId)
    if (refused) return { answer: refused }
    const post = readPost(db, h, body)
    if (post.refused) return { answer: post.refused }
    const print = createHash('sha256').update(JSON.stringify([convoId, post])).digest('hex')
    const before = db.prepare('SELECT print, result FROM chat_posts WHERE user_id=? AND idem=?').get(h.user_id, idem)
    if (before) {
      if (before.print !== print) return { answer: result(409, { error: 'conflict' }) }
      const saved = JSON.parse(before.result)
      if (!post.own) resumePeopleChatSend(ctx, h, { seq: saved.seq, duplicate: true })
      return { answer: result(200, { ...saved, duplicate: true }) }
    }
    const agent = dedicatedAgent(db, h)
    if (!agent || !chatAvailable(db, h)) return { answer: notOpen() }
    if (!post.own && chatLimits(db, h).posts === 'ok') Object.assign(post, { own: true, toPeer: false, why: 'strict' })
    if (!post.own && post.files.length && !mayCross(db, h, post, body.work_id)) Object.assign(post, { own: true, toPeer: false, why: 'file' })
    // Only a document the session can read is its to post.
    const strange = post.docs.find((docId) => readDocs(db, who, { convoId, docId }).status !== 200)
    if (strange) return { answer: result(404, { error: 'not_shareable', doc_id: strange }) }
    return { h, post, agent, print }
  }
  let now = look()
  if (now.answer) return now.answer
  const peer = now.post.own ? undefined : await askPeer(ctx, now.h, now.post.docs)
  if (peer?.probe) now = look()
  if (now.answer) return now.answer
  const { h, post, agent, print } = now
  const event = postEvent(h, agent, post)
  // The name in front of it can make it too long, and so can the lines another
  // journal gets for its files.
  const { limitError } = cleanBody(filesInWords(event.payload.body, post.files, userName(db, h.user_id)))
  if (limitError) return bad(limitError).refused
  let answer
  const save = () => {
    const saved = db.transaction(() => {
      const docs = attachDocs(db, h, post.docs, { own: post.own, key: idem, peer })
      const files = newFiles(post.files)
      Object.assign(event.payload, docsField(docs), filesField(files))
      if (post.own && docs.length) event.payload.docs = withVersions(db, h, docs)
      const r = append(db, event)
      keepFiles(db, h, r.seq, files)
      const crosses = files.length && !post.own && h.peer_user_id == null && db.prepare("SELECT files_seq FROM fed_rooms WHERE kind='chat' AND id=?").pluck().get(h.id) > 0
      answer = { seq: r.seq, shown_to: post.own ? 'only_you' : 'both', docs, ...(post.own && post.why === 'file' ? { why: 'file' } : {}), ...(crosses ? { files_cross: true } : {}) }
      db.prepare('INSERT INTO chat_posts(user_id,idem,print,result,created_at) VALUES(?,?,?,?,?)').run(h.user_id, idem, print, JSON.stringify(answer), Date.now())
      return r
    })()
    publishPost({ ...ctx, pushPipeline: ctx.pushPipeline ?? chatServices(db).pushPipeline }, event, saved)
    return saved
  }
  return refusable(() => {
    if (post.own) save()
    else sendIntoPeopleChat(ctx, h, save)
    return result(200, answer)
  })
}

// POST /people-chats/:id/show: an own row, sent on to the other person as a
// message from the one who taps, with its files and documents. A second tap finds the
// first one's.
export async function showPost(ctx, half, seq, recheck) {
  const { db, hub } = ctx
  const ev = db.prepare("SELECT ts, payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND sender='journal' AND type='text'").get(half.user_id, half.convo_id, seq)
  const row = ev && parse(ev.payload, {})
  if (row?.notice !== PRIVATE_NOTICE) return missing()
  if (!chatAvailable(db, half)) return notOpen()
  // However often it was shown again, it is sent once.
  const first = row.again_of ?? seq
  const idemKey = `chat-work-show:${first}`
  const already = () => findDuplicateAppend(db, half.user_id, half.convo_id, idemKey)
  const docIds = docsOfRow(db, half, row.docs)
  if (docIds.length !== docIdsOf(row.docs).length) return missing()
  const peer = already() ? undefined : await askPeer(ctx, half, docIds, recheck)
  recheck()
  const h = getHalf(db, half.id, half.user_id)
  if (!chatAvailable(db, h)) return notOpen()
  // From here to the end nothing waits, so what is looked at is what is sent.
  if (docIds.length && !already() && changedSince(db, h, ev, row.docs)) return showAgain(ctx, h, first, row)
  const args = {
    userId: h.user_id, convoId: h.convo_id, sender: 'user:' + userName(db, h.user_id), type: 'text',
    payload: { body: row.body, to: 'peer', not_typed: true, work_shown: seq }, idemKey,
  }
  return refusable(() => {
    const sent = sendIntoPeopleChat(ctx, h, () => {
      const r = db.transaction(() => {
        const twice = already()
        if (twice) return twice
        const files = newFiles(row.files)
        Object.assign(args.payload, docsField(attachDocs(db, h, docIds, { key: idemKey, peer })), filesField(files))
        const saved = append(db, args)
        keepFiles(db, h, saved.seq, files)
        return saved
      })()
      if (!r.duplicate) broadcastAppended(db, hub, { ...args, ...r })
      return r
    })
    return result(200, { seq: sent.seq })
  })
}

// ---- what the session can read ------------------------------------------------

// GET /conversations/:convo/chat. `docs=own` is for the bridge, which asks
// before every step: it leaves out what may take another journal to say.
export async function readChat(ctx, who, convoId, params = new URLSearchParams()) {
  const { db } = ctx
  const first = access(ctx, who, convoId)
  if (first.refused) return first.refused
  const own = params.get('docs') === 'own'
  const { docs } = await listChatDocs(ctx, first.h, { own })
  const { s, h, refused } = access(ctx, who, convoId)
  if (refused) return refused
  const count = db.prepare(`SELECT count(*) FROM events WHERE +user_id=? AND convo_id=? AND type='text' AND seq>?
    AND sender LIKE 'person:%' AND json_extract(payload,'$.via')='user'`).pluck().get(h.user_id, h.convo_id, s.read_seq)
  return result(200, { chat_id: h.id, ...limitFields(chatLimits(db, h)), work: openRequests(db, h), me: nameOf(userName(db, h.user_id)), peer: nameOf(h.peer_name), new: { count, after: s.read_seq },
    ...(own ? { own_docs_only: true } : {}), docs: docs.map((d) => ({ ...d, can_edit: d.yours ? d.state !== 'ended' : d.role === 'edit', ...(d.title == null ? {} : { title: shown(d.title) }) })) })
}

const number = (v) => v == null ? null : /^\d{1,15}$/.test(v) ? Number(v) : NaN

// GET /conversations/:convo/chat/messages: what a person on this side sees
// written by someone, oldest first. Not the journal's own lines.
export function readChatMessages(ctx, who, convoId, params) {
  const { db } = ctx
  const { h, refused } = access(ctx, who, convoId)
  if (refused) return refused
  const after = number(params.get('after'))
  const before = number(params.get('before'))
  const limit = Math.min(number(params.get('limit')) ?? PAGE, PAGE_MAX)
  if ([after, before, limit].some(Number.isNaN) || limit < 1 || (after !== null && before !== null)) return bad('after, before or limit').refused
  const order = after === null ? 'DESC' : 'ASC'
  const rows = db.prepare(`SELECT seq, ts, sender, payload FROM events WHERE +user_id=? AND convo_id=? AND type='text' AND seq>? AND seq<?
    AND (sender<>'journal' OR json_extract(payload,'$.notice')='chat.private') ORDER BY seq ${order} LIMIT ?`)
    .all(h.user_id, h.convo_id, after ?? 0, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
  const page = rows.slice(0, limit)
  if (after === null) page.reverse()
  return result(200, { messages: page.map(messageOf), more: rows.length > limit })
}

function messageOf({ seq, ts, sender, payload }) {
  const p = parse(payload, {})
  const own = sender === 'journal'
  const from = sender.startsWith('person:') ? (p.via === 'agent' ? 'peer_agent' : 'peer') : own || sender.startsWith('agent:') ? 'my_agent' : 'me'
  const to = messageTo(p.to) ?? (from.endsWith('agent') ? 'own' : 'peer')
  return { seq, ts, from, to, text: shown((p.body ?? '') + remoteWords(p.files)), files: filesFor(p.files), docs: docIdsOf(p.docs), ...(own ? { private: true } : {}) }
}
