// HTTP surface of people chats (src/people-chats.js). Client tokens only:
// an agent token gets 403 on every op, and a person the switch
// (MATRON_PEOPLE_CHAT) does not cover gets 404 on every route.
//
//   GET    /people-chats                      my chats, all states
//   GET    /people-chats/:id
//   POST   /people-chats {contact, body?, local_id?}  start, or return the live chat
//                                             with that contact → 201|200
//   POST   /people-chats/:id/answer {decision} invitee: open | not_now | block
//   POST   /people-chats/:id/retry            starter not delivered, or
//                                             messages that did not cross
//   PATCH  /people-chats/:id/agent {mode}     own agent; quiet only for now
//   DELETE /people-chats/:id                  End chat, for both people
//   GET    /people-chats/:id/link             what it can be linked to, and my
//                                             chats that can do the work
//   PUT    /people-chats/:id/link {mission_id}
//   DELETE /people-chats/:id/link
//   PUT    /people-chats/:id/work-chat {convo_id} | {new: true}
//   POST   /people-chats/:id/work/:wid/show {seq}  send an answer on to the
//                                             other person
//
// The last five need MATRON_PEOPLE_CHAT_WORK (src/people-chat-links.js).
//   POST   /people-chats/:id/show {seq}       send on what my agent's session
//                                             wrote for me alone
//   GET    /people-chats/:id/docs             the documents in the chat
//   POST   /people-chats/:id/docs {doc_id, to, local_id}  put one in
//   GET    /people-chats/:id/docs/choices     my documents I can put in
// The three about documents need MATRON_PEOPLE_CHAT_SESSION.
//   POST   /people-chats/:id/asks {seqs, decision}  yes or no to what the other
//                                             person asked my agent
// Typing a message is the ordinary `send` op (ws.js).
import { json, readBody, recheckCaller } from './http-body.js'
import { badRequest, idemKeyOf, notFound } from './http-who.js'
import { isPanicLocked, ACCOUNT_LOCKED } from './panic.js'
import { getItem } from './items.js'
import {
  peopleChatCovers, peopleChatSessionCovers, peopleChatWorkCovers, getHalf, listHalves, peopleChatView, startPeopleChat, openPeopleChat, notNowPeopleChat,
  endPeopleChat, retryPeopleChat, setAgentMode, PEOPLE_CHAT_CONSENT,
} from './people-chats.js'
import { linkChat, linkChoices, linksWork, unlinkChat } from './people-chat-links.js'
import { answerWork, chooseWorkChat, showAnswer, waitingWork } from './people-chat-work.js'
import { docChoices, listChatDocs, putDoc } from './people-chat-docs.js'
import { answerPeerAsks } from './people-chat-peer-asks.js'
import { postToChat, readChat, readChatMessages, showPost } from './people-chat-posts.js'
import { blockContactFlow } from './sharing-http.js'
import { validPeopleChatLocalId } from './people-chat-local-id.js'

const DECISIONS = new Set(['open', 'not_now', 'block'])
const send = (res, r) => { json(res, r.status, r.body); return true }

export async function handlePeopleChatsRoute(ctx, req, res, url, who) {
  const m = url.pathname.match(/^\/people-chats(?:\/([^/]+)(?:\/(answer|retry|agent|show|docs|docs\/choices|asks|link|work-chat|work\/[^/]+\/show))?)?$/)
  if (!m) return false
  const { db } = ctx
  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }
  if (!peopleChatCovers(db, who.userId)) return notFound(res)
  const [, id, sub] = m
  if (req.method !== 'GET' && isPanicLocked(db, who.userId)) { json(res, 403, { error: ACCOUNT_LOCKED }); return true }

  if (!id) {
    if (req.method === 'GET') {
      json(res, 200, { people_chats: listHalves(db, who.userId).map((h) => peopleChatView(db, h)) })
      return true
    }
    if (req.method !== 'POST') return false
    const body = await readBody(req)
    if (typeof body.contact !== 'string' || !body.contact || (body.body != null && typeof body.body !== 'string')) return badRequest(res)
    if (body.local_id != null && (body.body == null || !validPeopleChatLocalId(body.local_id))) return badRequest(res)
    return send(res, await startPeopleChat(ctx, who, body))
  }

  const half = getHalf(db, id, who.userId)
  if (!half) return notFound(res)

  if (!sub) {
    if (req.method === 'GET') { json(res, 200, { people_chat: peopleChatView(db, half) }); return true }
    if (req.method === 'DELETE') {
      if (!endPeopleChat(ctx, half, 'me')) { json(res, 409, { error: 'conflict', detail: 'ended' }); return true }
      json(res, 200, { people_chat: peopleChatView(db, getHalf(db, half.id, who.userId)) })
      return true
    }
    return false
  }
  if (sub === 'link' || sub === 'work-chat' || sub.startsWith('work/')) {
    if (!(sub.startsWith('work/') ? peopleChatWorkCovers(db, who.userId) : linksWork(db, half))) return notFound(res)
    if (sub === 'link' && req.method === 'GET') { json(res, 200, linkChoices(db, half)); return true }
    if (sub === 'link' && req.method === 'DELETE') return send(res, unlinkChat(ctx, half))
    if (req.method !== (sub.startsWith('work/') ? 'POST' : 'PUT')) return false
    const body = await readBody(req)
    const now = getHalf(db, half.id, who.userId)
    if (sub === 'link') return typeof body.mission_id === 'string' && body.mission_id ? send(res, linkChat(ctx, now, body.mission_id)) : badRequest(res)
    if (sub === 'work-chat') {
      const fresh = body.new === true
      if (fresh === (typeof body.convo_id === 'string' && !!body.convo_id)) return badRequest(res)
      return send(res, chooseWorkChat(ctx, now, fresh ? null : body.convo_id))
    }
    return Number.isSafeInteger(body.seq) ? send(res, showAnswer(ctx, now, sub.split('/')[1], body.seq)) : badRequest(res)
  }
  if (sub === 'docs' || sub === 'docs/choices') {
    if (!peopleChatSessionCovers(db, who.userId)) return notFound(res)
    if (sub === 'docs' && req.method === 'POST') return send(res, await putDoc(ctx, who, half, await readBody(req), () => recheckCaller(req)))
    if (req.method !== 'GET') return false
    if (sub === 'docs/choices') return send(res, docChoices(db, half))
    const body = await listChatDocs(ctx, half)
    recheckCaller(req)
    return send(res, { status: 200, body })
  }
  if (sub === 'agent') {
    if (req.method !== 'PATCH') return false
    const body = await readBody(req)
    if (typeof body.mode !== 'string') return badRequest(res)
    return send(res, setAgentMode(ctx, getHalf(db, half.id, who.userId), body.mode))
  }
  if (req.method !== 'POST') return false
  const body = await readBody(req)
  // The row as it is now, not as it was before the body arrived: every
  // transition checks it again in its own transaction too.
  const now = getHalf(db, half.id, who.userId)
  if (sub === 'show') return Number.isSafeInteger(body.seq) ? send(res, await showPost(ctx, now, body.seq, () => recheckCaller(req))) : badRequest(res)
  if (sub === 'asks') return peopleChatSessionCovers(db, who.userId) ? send(res, answerPeerAsks(ctx, now, body)) : notFound(res)
  if (sub === 'retry') return send(res, await retryPeopleChat(ctx, now))
  // sub === 'answer'
  if (!DECISIONS.has(body.decision)) return badRequest(res)
  if (now.role !== 'invitee') { json(res, 409, { error: 'conflict', detail: 'not_invitee' }); return true }
  return send(res, answer(ctx, who, now, body.decision))
}

function answer(ctx, who, half, decision) {
  const { db } = ctx
  if (decision === 'open') return openPeopleChat(ctx, who, half)
  if (decision === 'not_now') return notNowPeopleChat(ctx, who, half)
  // Block: the contact block, which ends this chat (and everything else
  // shared between the two) through the contact's own path.
  if (half.state === 'ended') return { status: 409, body: { error: 'conflict', detail: 'ended' } }
  const out = blockContactFlow(ctx, who, half.contact_id)
  if (out.error === 'not_found') return { status: 404, body: { error: 'not_found' } }
  if (out.error) return { status: 409, body: { error: 'conflict', blocked_by: out.error } }
  return { status: 200, body: { people_chat: peopleChatView(db, getHalf(db, half.id, who.userId)) } }
}

// A tap on the For you item's own buttons: the same answers as the banner,
// never Block (an old app would send it with one tap and no confirm).
export function handlePeopleChatTap(ctx, res, who, item, action) {
  const { db } = ctx
  if (item.consent !== PEOPLE_CHAT_CONSENT) return false
  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }
  // The switch holds for an item filed while it covered the person.
  if (!peopleChatCovers(db, who.userId)) return notFound(res)
  const half = db.prepare("SELECT * FROM chat_sides WHERE user_id=? AND item_id=? AND role='invitee'").get(who.userId, item.id)
  if (!half) { json(res, 409, { error: 'conflict' }); return true }
  let r
  if (action === 'Open chat') r = openPeopleChat(ctx, who, half)
  else if (action === 'Not now') r = notNowPeopleChat(ctx, who, half)
  else { json(res, 400, { error: 'unknown_action' }); return true }
  if (r.status !== 200) return send(res, r)
  json(res, 200, { item: getItem(db, who.userId, item.id) ?? item, ...r.body })
  return true
}

// POST /chat-work/:wid/answer {convo_id, state, text?, item?, reason?}: the
// session that was handed the work reports (src/people-chat-work.js).
// GET /chat-work: the requests this box still owes an answer.
// Agent tokens only, from the box that owns the work chat.
export async function handleChatWorkRoute(ctx, req, res, url, who) {
  const m = url.pathname.match(/^\/chat-work(?:\/([^/]+)\/answer)?$/)
  if (!m || req.method !== (m[1] ? 'POST' : 'GET')) return false
  if (who.kind !== 'agent') { json(res, 403, { error: 'forbidden' }); return true }
  if (isPanicLocked(ctx.db, who.userId)) { json(res, 403, { error: ACCOUNT_LOCKED }); return true }
  if (!m[1]) return send(res, waitingWork(ctx, who))
  const idem = idemKeyOf(req, who)
  if (idem === undefined) return badRequest(res)
  const body = await readBody(req)
  return send(res, answerWork(ctx, who, m[1], body, idem))
}

// The session behind a people chat (src/people-chat-posts.js). Agent tokens
// only, from the box that runs it.
//   POST /conversations/:convo/chat-posts
//   GET  /conversations/:convo/chat[?docs=own]
//   GET  /conversations/:convo/chat/messages?after=|before=&limit=
export async function handleChatSessionRoute(ctx, req, res, url, who) {
  const m = url.pathname.match(/^\/conversations\/([^/]+)\/(chat-posts|chat|chat\/messages)$/)
  if (!m || req.method !== (m[2] === 'chat-posts' ? 'POST' : 'GET')) return false
  if (who.kind !== 'agent') { json(res, 403, { error: 'forbidden' }); return true }
  let convoId
  try { convoId = decodeURIComponent(m[1]) } catch { return notFound(res) }
  if (m[2] === 'chat') return send(res, await readChat(ctx, who, convoId, url.searchParams))
  if (m[2] === 'chat/messages') return send(res, readChatMessages(ctx, who, convoId, url.searchParams))
  const idem = idemKeyOf(req, who)
  if (!idem) { json(res, 400, { error: 'bad_request', detail: 'Idempotency-Key' }); return true }
  const body = await readBody(req)
  return send(res, await postToChat(ctx, who, convoId, body, idem))
}
