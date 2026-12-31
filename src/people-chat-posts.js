// What the session behind a people chat (src/people-chat-session.js) writes
// into the chat and reads from it, over HTTP and only from its own box.
//
// A post is for both people, or an own row: the sender `journal`, which is
// never copied, with the notice `chat.private`. What the box marks private is
// always an own row, whoever it was meant for. Only its person can pass one
// on, with a tap (showPost), and then exactly as it is stored.
import { createHash } from 'node:crypto'
import { append, broadcastAppended } from './journal.js'
import { cleanBody, sanitizePeerText } from './peer-text.js'
import { addressPeer, chatAvailable, chatPost, publishPost } from './people-chat-agents.js'
import { parse } from './people-chat-links.js'
import { chatServices } from './people-chat-services.js'
import { sessionOfBox } from './people-chat-session.js'
import { dedicatedAgent, messageTo, userName } from './people-chat-view.js'
import { nameOf, shown } from './people-chat-work.js'
import { getHalf, resumePeopleChatSend, sendIntoPeopleChat } from './people-chats.js'

export const PRIVATE_NOTICE = 'chat.private'
const TO = new Set(['chat', 'only_you', 'other_person'])
const WHY = new Set(['not_posted', 'asked', 'private', 'secret'])
const USED = new Set(['memories', 'search', 'chats', 'tracker', 'documents', 'connector', 'files'])
const USED_MAX = 8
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
  const work = workId === null ? null : db.prepare("SELECT ask_seq FROM chat_work WHERE id=? AND chat_id=? AND user_id=? AND kind='session'").get(String(workId), h.id, h.user_id)
  if (workId !== null && !work) return bad('work_id')
  // Decided here, whatever the box made of `to`.
  const own = hidden || to === 'only_you'
  return { text: clean.body, own, toPeer: !own && to === 'other_person', why: why ?? (hidden ? 'private' : null), used, askSeq: work?.ask_seq ?? null }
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
export function postToChat(ctx, who, convoId, body, idem, now = Date.now()) {
  const { db } = ctx
  const { h, refused } = access(ctx, who, convoId)
  if (refused) return refused
  const post = readPost(db, h, body)
  if (post.refused) return post.refused
  const print = createHash('sha256').update(JSON.stringify([convoId, post])).digest('hex')
  const before = db.prepare('SELECT print, result FROM chat_posts WHERE user_id=? AND idem=?').get(h.user_id, idem)
  if (before) {
    if (before.print !== print) return result(409, { error: 'conflict' })
    const answer = JSON.parse(before.result)
    if (!post.own) resumePeopleChatSend(ctx, h, { seq: answer.seq, duplicate: true })
    return result(200, { ...answer, duplicate: true })
  }
  const agent = dedicatedAgent(db, h)
  if (!agent || !chatAvailable(db, h)) return notOpen()
  const event = postEvent(h, agent, post)
  // The name in front of it can make it too long.
  const { limitError } = cleanBody(event.payload.body)
  if (limitError) return bad(limitError).refused
  let answer
  const save = () => {
    const saved = db.transaction(() => {
      const r = append(db, event)
      answer = { seq: r.seq, shown_to: post.own ? 'only_you' : 'both', docs: [] }
      db.prepare('INSERT INTO chat_posts(user_id,idem,print,result,created_at) VALUES(?,?,?,?,?)').run(h.user_id, idem, print, JSON.stringify(answer), now)
      return r
    })()
    publishPost({ ...ctx, pushPipeline: ctx.pushPipeline ?? chatServices(db).pushPipeline }, event, saved)
    return saved
  }
  if (post.own) save()
  else sendIntoPeopleChat(ctx, h, save)
  return result(200, answer)
}

// POST /people-chats/:id/show: an own row, sent on to the other person as a
// message from the one who taps. A second tap finds the first one's.
export function showPost(ctx, h, seq) {
  const { db, hub } = ctx
  const ev = db.prepare("SELECT payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND sender='journal' AND type='text'").get(h.user_id, h.convo_id, seq)
  const row = ev && parse(ev.payload, {})
  if (row?.notice !== PRIVATE_NOTICE) return missing()
  if (!chatAvailable(db, h)) return notOpen()
  const args = {
    userId: h.user_id, convoId: h.convo_id, sender: 'user:' + userName(db, h.user_id), type: 'text',
    payload: { body: row.body, to: 'peer', not_typed: true, work_shown: seq }, idemKey: `chat-work-show:${seq}`,
  }
  const sent = sendIntoPeopleChat(ctx, h, () => {
    const r = append(db, args)
    if (!r.duplicate) broadcastAppended(db, hub, { ...args, ...r })
    return r
  })
  return result(200, { seq: sent.seq })
}

// ---- what the session can read ------------------------------------------------

// GET /conversations/:convo/chat
export function readChat(ctx, who, convoId) {
  const { db } = ctx
  const { s, h, refused } = access(ctx, who, convoId)
  if (refused) return refused
  const count = db.prepare(`SELECT count(*) FROM events WHERE +user_id=? AND convo_id=? AND type='text' AND seq>?
    AND sender LIKE 'person:%' AND json_extract(payload,'$.via')='user'`).pluck().get(h.user_id, h.convo_id, s.read_seq)
  return result(200, { chat_id: h.id, me: nameOf(userName(db, h.user_id)), peer: nameOf(h.peer_name), new: { count, after: s.read_seq }, docs: [] })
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
  return { seq, ts, from, to, text: shown(p.body ?? ''), files: [], docs: [], ...(own ? { private: true } : {}) }
}
