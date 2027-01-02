// People chats: a chat between two people, each with their own copy of it in
// their own log, which the journal copies between. This file holds the
// state of both halves, the per-user switch, and the side effects of every
// change (lines, cards, copies, pushes); src/people-chats-http.js is the
// client surface and ws.js's `send` the way people type into one.
//
// The model is the one person rooms use (src/person-rooms-events.js): each
// half is a conversation of its own, and a message crosses only as a copy
// the journal writes under the sender `person:<name>`. Not the agent room
// model: nobody's agent owns a people chat. Its conversation carries
// `system = 'people_chat:<id>'`, so every guard that keeps agents out of the
// journal's own conversations holds for it (agentTargetsFor,
// authorizeAgentWrite, upsertConversation, the agent snapshot and roster),
// and the two shared sieves that let agents see conversations (search.js,
// seen.js) leave it out by prefix. The per-chat agent's own conversation,
// `people_chat_agent:<id>`, is locked the same way.
//
import { chatsOf } from './federation-chats.js'
import { itemFromPeer, settleEndedLinks } from './people-chat-links.js'
import { parseUserSwitch, userSwitchCovers } from './user-switch.js'
import { activateChatAgent, endChatAgents, relayChatAgentChange, ownAgentRefusal } from './people-chat-agents.js'
import { copiedDocs, docsField, inWords, showsDocs } from './people-chat-doc-rows.js'
import { FILE_BODY, filesField, filesInWords, keepFiles, newFiles, readFiles, showsFiles } from './people-chat-files.js'
import { notePeerAsk } from './people-chat-peer-asks.js'
import { chatServices } from './people-chat-services.js'
import { sessionsEnded } from './people-chat-session.js'
import { endPersonRoom } from './person-rooms.js'
import { randomBytes } from 'node:crypto'
import { append, appendAndBroadcast, broadcastAppendResult, broadcastAppended, findDuplicateAppend, toEventShape, markRead } from './journal.js'
import { peopleChatSendKey } from './people-chat-local-id.js'
import { pinHintBeforeAppend } from './pins.js'
import { getContactRaw, isMutual } from './contacts.js'
import { fileMirror, closeMirror } from './sharing-events.js'
import { consentLink } from './consent-items.js'
import { cleanBody, flattenMessageText, quoteMessageText, MESSAGE_BODY_MAX } from './peer-text.js'
import { PEOPLE_CHAT_SYSTEM_PREFIX, CHAT_KIND, peopleChatSystem, userName, peopleChatView, chatMetaEvent, messageTo, foldFields } from './people-chat-view.js'
import { PEOPLE_CHAT_AGENT_SYSTEM_PREFIX, isPeopleChatAgentSystem } from './people-chat-view.js'
export { PEOPLE_CHAT_SYSTEM_PREFIX, CHAT_KIND, AGENT_NAME_MAX, peopleChatSystem, peopleChatView, chatAgentLabel } from './people-chat-view.js'
export { PEOPLE_CHAT_AGENT_SYSTEM_PREFIX, isPeopleChatAgentSystem } from './people-chat-view.js'
export const PEOPLE_CHAT_CONSENT = 'people_chat'
export const INVITE_TTL_MS = 30 * 24 * 3600 * 1000
export const REINVITE_COOLDOWN_MS = 24 * 3600 * 1000
export const BACKFILL_MAX = 50
export const COPY_BODY_MAX = MESSAGE_BODY_MAX
export const MENTIONS_MAX = 8
export const INVITE_ACTIONS = Object.freeze(['Open chat', 'Not now'])
const JOURNAL = 'journal'
const PERSON_PREFIX = 'person:'
const PUSH_QUOTE_MAX = 120

export const peopleChatAgentSystem = (id) => `${PEOPLE_CHAT_AGENT_SYSTEM_PREFIX}${id}`
export const isPeopleChatSystem = (s) => typeof s === 'string' && s.startsWith(PEOPLE_CHAT_SYSTEM_PREFIX)
// Either conversation: no agent reaches it by any shared path.
export const isPeopleChatAnySystem = (s) => isPeopleChatSystem(s) || isPeopleChatAgentSystem(s)

const newId = (prefix) => `${prefix}_${randomBytes(9).toString('hex')}`
const safely = (what, fn) => { try { return fn() } catch (err) { console.error(`people chats: ${what} failed (the chat stands)`, err); return null } }

// ---- the switch (MATRON_PEOPLE_CHAT) -------------------------------------

// `off` (the default), `on`, or a comma-separated list of local user names.
export const parsePeopleChatSwitch = parseUserSwitch

// One per database (the server's), so every surface reads the same value.
// `set` exists for tests and for an operator tool; the server reads the
// environment once at start.
function makeSwitch() {
  const switches = new WeakMap()
  return {
    install(db, raw) {
      const sw = {
        value: parsePeopleChatSwitch(raw),
        set(next) { this.value = parsePeopleChatSwitch(next) },
      }
      switches.set(db, sw)
      return sw
    },
    enabled(db) {
      const sw = switches.get(db)
      return !!sw && sw.value.mode !== 'off'
    },
    covers: (db, userId) => userSwitchCovers(db, switches.get(db)?.value, userId),
  }
}
const chatSwitch = makeSwitch()
export const installPeopleChatSwitch = chatSwitch.install
export const peopleChatEnabled = chatSwitch.enabled
export const peopleChatCovers = chatSwitch.covers

// MATRON_PEOPLE_CHAT_WORK, with the same values: linking a chat to a mission
// and handing work over from it (src/people-chat-links.js). Only for people
// who have people chats.
const workSwitch = makeSwitch()
export const installPeopleChatWorkSwitch = workSwitch.install
export const peopleChatWorkCovers = (db, userId) => peopleChatCovers(db, userId) && workSwitch.covers(db, userId)

// MATRON_PEOPLE_CHAT_SESSION, with the same values: the person's own agent in
// a chat is an ordinary session of theirs (src/people-chat-session.js).
const sessionSwitch = makeSwitch()
export const installPeopleChatSessionSwitch = sessionSwitch.install
export const peopleChatSessionCovers = (db, userId) => peopleChatCovers(db, userId) && sessionSwitch.covers(db, userId)

// ---- rows ----------------------------------------------------------------

export const getHalf = (db, id, userId) => db.prepare('SELECT * FROM chat_sides WHERE id=? AND user_id=?').get(id, userId) ?? null
const refresh = (db, h) => getHalf(db, h.id, h.user_id)
export const halfOfConvo = (db, convoId) => db.prepare('SELECT * FROM chat_sides WHERE convo_id=?').get(convoId) ?? null
// The other person's half, on this journal.
export const twinOf = (db, half) => half ? getHalf(db, half.id, half.peer_user_id) : null

const hasBox = (db, userId) => !!db.prepare("SELECT 1 FROM devices WHERE user_id=? AND kind='agent' LIMIT 1").get(userId)
export function listHalves(db, userId) {
  return db.prepare('SELECT * FROM chat_sides WHERE user_id=? ORDER BY updated_at DESC, created_at DESC').all(userId)
}

// ---- small side effects --------------------------------------------------

export function announce({ db, hub }, half) {
  if (!half) return
  safely('announce', () => appendAndBroadcast(db, hub, chatMetaEvent(db, refresh(db, half))))
}

// A plain line in one half, written by the journal: both people's apps show
// it the same, whatever they know of people chats.
export function line({ db, hub }, half, body, notice) {
  return safely('line', () => appendAndBroadcast(db, hub, { userId: half.user_id, convoId: half.convo_id, sender: JOURNAL, type: 'text', payload: { body, notice } }))
}

function createConvo(db, { userId, chatId, title, now }) {
  const id = `pchat_${randomBytes(12).toString('hex')}`
  db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system, chat_kind)
    VALUES(?,?,?,'done',?,?,?)`).run(id, userId, title, now, peopleChatSystem(chatId), CHAT_KIND)
  return id
}

const sideOf = (half) => half.role === 'starter' ? 'owner' : 'guest'
function touch(db, half, cols, now = Date.now()) {
  if (half.peer_user_id == null) {
    const sets = Object.keys(cols).map((k) => `${k === 'undelivered_seq' ? 'gap_seq' : k}=@${k}`)
    db.prepare(`UPDATE fed_rooms SET ${sets.join(', ')}, updated_at=@now WHERE id=@id AND kind='chat'`).run({ ...cols, now, id: half.id })
    return
  }
  const side = sideOf(half)
  const names = { undelivered_seq: `${side}_gap_seq`, item_id: `${side}_item_id`, first_seq: 'first_seq' }
  const sets = Object.keys(cols).map((k) => `${names[k]}=@${k}`)
  db.prepare(`UPDATE person_rooms SET ${sets.join(', ')}, updated_at=@now WHERE id=@id AND kind='chat'`).run({ ...cols, now, id: half.id })
}

// Markdown in the journal's own voice: another person's words are escaped,
// not dropped, so they read as written.
const md = (s) => String(s).replace(/[\\`*_~[\]()<>#|]/g, (c) => `\\${c}`)

// ---- mentions --------------------------------------------------------------

// The structured mention list of a message, checked against its body. An
// entry out of range, overlapping one kept before it, or of an unknown kind
// is dropped; at most MENTIONS_MAX are kept. An agent mention keeps its call
// power only when it names the active agent of the sender's own half and the
// message is not for the other person; any other is inert (a chip that calls
// nothing).
export function validMentions(db, half, sender, body, list, to) {
  if (!half || sender !== `user:${userName(db, half.user_id)}`) return []
  if (!Array.isArray(list)) return []
  const kept = []
  for (const m of list) {
    if (kept.length >= MENTIONS_MAX) break
    if (!m || typeof m !== 'object' || typeof m.ref !== 'string' || !m.ref || m.ref.length > 80) continue
    if (!Number.isInteger(m.start) || !Number.isInteger(m.len) || m.start < 0 || m.len < 1 || m.start + m.len > body.length) continue
    if (kept.some((k) => m.start < k.start + k.len && k.start < m.start + m.len)) continue
    if (m.kind === 'person') {
      if (m.ref !== 'peer' && m.ref !== 'me') continue
      kept.push({ kind: 'person', ref: m.ref, start: m.start, len: m.len })
    } else if (m.kind === 'agent') {
      const live = to !== 'peer' && half.state === 'open' && !!db.prepare("SELECT 1 FROM chat_agents WHERE link_id=? AND user_id=? AND agent_ref=? AND remote=0 AND state='active'").get(half.id, half.user_id, m.ref)
      kept.push({ kind: 'agent', ref: m.ref, start: m.start, len: m.len, ...(live ? {} : { inert: true }) })
    }
  }
  return kept
}

// A copy's mentions, as the receiving half reads them: every agent mention
// dropped, `me` and `peer` swapped, each checked again against the cut body.
function copiedMentions(list, body) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const m of list) {
    if (out.length >= MENTIONS_MAX) break
    if (!m || !Number.isInteger(m.start) || !Number.isInteger(m.len) || m.start < 0 || m.len < 1 || m.start + m.len > body.length) continue
    if (m.kind === 'person' && (m.ref === 'me' || m.ref === 'peer')) out.push({ kind: 'person', ref: m.ref === 'me' ? 'peer' : 'me', start: m.start, len: m.len })
  }
  return out
}

// ---- the copy ----------------------------------------------------------------

// Check the mutual contact again for every copy, including retries.
export function liveContact(db, half) {
  if (half?.peer_user_id === null) return chatsOf(db)?.live(half) ?? false
  if (!half) return false
  const mine = db.prepare('SELECT * FROM contacts WHERE user_id=? AND peer_user_id=? AND peer_journal IS NULL').get(half.user_id, half.peer_user_id)
  return isMutual(db, mine)
}

// The other person's agent finished something: which shared item, if `to`'s
// person can open it.
function finishedWork(db, to, work) {
  if (!work) return {}
  const item = work.item ? itemFromPeer(db, to, work.item.id) : null
  return { chat_work: { state: 'done', ...(item ? { item, ...(work.file ? { file: true } : {}) } : {}) } }
}

// One message of `from`'s half into the other person's, as their journal's
// copy under `person:<name>`. Text only. Idempotent per (chat, side, seq),
// so a retry never doubles a message. → the appended copy; null when there
// is nothing to copy or nobody to copy to; {pending: true} when the other
// person is not covered by the switch now (the caller keeps the gap). A
// failed append throws: the caller records where delivery stopped.
function copyOut(ctx, from, { seq, ts, sender, payload }, { push = true } = {}) {
  const { db, hub, pushPipeline } = ctx
  const to = twinOf(db, from)
  if (!to || to.state === 'ended' || from.state === 'ended') return null
  if (!liveContact(db, from)) return null
  // Both people covered by the switch, now: a person it no longer covers
  // neither receives nor sends (their chat is read-only for them).
  if (!peopleChatCovers(db, to.user_id) || !peopleChatCovers(db, from.user_id)) return { pending: true }
  // What the other person reads, when it is said to them in other words.
  const words = payload?.peer_body ?? payload?.body
  const raw = typeof words === 'string' ? words : ''
  const name = userName(db, from.user_id)
  const forWhom = messageTo(payload?.to)
  const { body, mentions } = cleanBody(raw, sender === `user:${name}` || forWhom === 'peer' ? copiedMentions(payload.mentions, raw) : [])
  if (!body.trim()) return null
  const agent = sender.startsWith('agent:') && payload.agent_ref ? { ref: 'r:' + payload.agent_ref } : null
  const copy = { body, ...(agent ? { agent } : {}), person: { name }, via: sender.startsWith('user:') ? 'user' : 'agent', sent_at: ts, ...(mentions.length ? { mentions } : {}), ...finishedWork(db, to, agent && payload.chat_work) }
  const copySender = `${PERSON_PREFIX}${name}`
  let asks = false
  const r = db.transaction(() => {
    const docs = copiedDocs(db, from, to, payload.docs)
    const files = showsFiles(db, to.user_id) ? newFiles(payload.files) : []
    // Someone whose apps don't show them gets the words instead.
    if (payload.files && !files.length) copy.body = filesInWords(copy.body, payload.files, name)
    if (docs.length && !showsDocs(db, to.user_id)) copy.body = inWords(copy.body)
    else Object.assign(copy, docsField(docs))
    Object.assign(copy, filesField(files), payload.auto_body && copy.body === body ? { auto_body: true } : {})
    Object.assign(copy, foldFields(forWhom, copy))
    const out = append(db, { userId: to.user_id, convoId: to.convo_id, sender: copySender, type: 'text', payload: copy, idemKey: `pc:${from.ref}:${from.role}:${seq}` })
    if (!out.duplicate) {
      keepFiles(db, to, out.seq, files)
      asks = notePeerAsk(db, to, out.seq, copy)
    }
    const crossed = `${sideOf(from)}_crossed_seq`
    db.prepare(`UPDATE person_rooms SET ${crossed}=MAX(COALESCE(${crossed},0), ?) WHERE id=? AND kind='chat'`).run(seq, from.id)
    return out
  })()
  if (r.duplicate) return r
  safely('copy broadcast', () => broadcastAppended(db, hub, { userId: to.user_id, convoId: to.convo_id, seq: r.seq, ts: r.ts, sender: copySender, type: 'text', payload: copy }))
  if (asks) announce(ctx, to)
  // A folded copy sends nothing, not even a background wake.
  if (push && copy.to !== 'own' && pushPipeline) safely('copy push', () => pushPipeline.onAppend(to.user_id, toEventShape({ seq: r.seq, convo_id: to.convo_id, ts: r.ts, sender: copySender, type: 'text', payload: copy }), null))
  return { ...r, convoId: to.convo_id, sender: copySender, payload: copy }
}

// Delivery of an open half's own messages from its gap (`undelivered_seq`,
// the first not known to have crossed) on, oldest first. Stops at the first
// failure and keeps the gap there; clears it only once everything crossed.
// `shown`: whether the person's apps already show the gap (then clearing
// it is announced; otherwise a gap that stays is). `limit`: at most this
// many copies now (the sweep's bound); the gap moves past those made.
// → {done, copies}: the copies made now (for a grouped push).
function deliverPending(ctx, side, { push = true, shown = true, limit = Infinity } = {}) {
  const { db } = ctx
  const half = refresh(db, side)
  const copies = []
  if (half?.state !== 'open' || half.undelivered_seq == null) return { done: half?.undelivered_seq == null, copies }
  const keep = (seq) => {
    touch(db, half, { undelivered_seq: seq })
    if (!shown) announce(ctx, half)
    return { done: false, copies }
  }
  const twin = twinOf(db, half)
  if (!twin || twin.state !== 'open' || !liveContact(db, half)
    || !peopleChatCovers(db, twin.user_id) || !peopleChatCovers(db, half.user_id)) return keep(half.undelivered_seq)
  // At most `limit` rows read (one more, to know where to stop).
  let n = 0
  for (const m of ownTexts(db, half, half.undelivered_seq - 1, Number.isFinite(limit) ? limit + 1 : -1)) {
    if (n++ >= limit) return keep(m.seq)
    let r
    try {
      r = copyOut(ctx, refresh(db, half), m, { push })
    } catch (err) {
      console.error('people chats: copy failed (kept for Retry)', err)
      return keep(m.seq)
    }
    if (r?.pending) return keep(m.seq)
    if (r && !r.duplicate) copies.push(r)
  }
  touch(db, half, { undelivered_seq: null })
  if (shown) announce(ctx, half)
  return { done: true, copies }
}

// A person's message into their own half: `appendIt` appends it (and fans
// it out). The half is marked pending from the message's seq on BEFORE the
// append commits, so a stop anywhere after it leaves a gap the sweep or the
// next message delivers, oldest first, and nothing later jumps it. A resend
// (same local id: a duplicate append) runs its copy again, unless it is at
// or before what already crossed or was cut by the backfill. → the append's
// result.
export function sendIntoPeopleChat(ctx, side, appendIt) {
  const { db } = ctx
  if (side.peer_user_id == null) return chatsOf(db).send(side, appendIt)
  const before = refresh(db, side)
  const hadGap = before?.undelivered_seq != null
  const next = (db.prepare('SELECT seq FROM user_seq WHERE user_id=?').get(before.user_id)?.seq ?? 0) + 1
  const gap = `${sideOf(before)}_gap_seq`
  db.prepare(`UPDATE person_rooms SET ${gap}=? WHERE id=? AND kind='chat' AND state='joined' AND ${gap} IS NULL`).run(next, before.id)
  let sent
  try {
    sent = appendIt()
  } catch (err) {
    // Saved or not (a fan-out can throw after the commit), the gap says
    // what is left: delivered now if it can be, cleared if nothing was.
    safely('copy after a failed send', () => deliverPending(ctx, side, { shown: hadGap }))
    throw err
  }
  const half = refresh(db, side)
  if (sent.duplicate && half?.state === 'open' && sent.seq > half.crossed_seq && half.undelivered_seq != null && sent.seq < half.undelivered_seq) {
    touch(db, side, { undelivered_seq: sent.seq })
  }
  deliverPending(ctx, side, { shown: hadGap })
  return sent
}

// A resend of a saved event is silent. It can still finish delivery
// from the existing log while the chat is writable.
export function resumePeopleChatSend(ctx, half, duplicate) {
  const { db } = ctx
  if (half?.state !== 'open' || !peopleChatCovers(db, half.user_id)) return
  if (half.undelivered_seq == null && duplicate.seq <= half.crossed_seq) return
  safely('resume send', () => {
    if (liveContact(db, half)) sendIntoPeopleChat(ctx, half, () => duplicate)
  })
}

// A person's own text events in their half after `afterSeq`, oldest first.
// `limit` -1 is none.
function ownTexts(db, half, afterSeq, limit = -1) {
  const name = userName(db, half.user_id)
  return db.prepare(`SELECT seq, ts, sender, payload FROM events WHERE +user_id=? AND convo_id=? AND type='text' AND sender IN (?, 'agent:chat') AND seq>?
    ORDER BY seq LIMIT ?`).all(half.user_id, half.convo_id, `user:${name}`, afterSeq, limit)
    .map((r) => ({ ...r, payload: (() => { try { return JSON.parse(r.payload) } catch { return null } })() }))
}

// ---- the invite --------------------------------------------------------------

// Sam's half asks Priya: her half, its first lines, the For you item and one
// push. The starter half is `waiting` (or about to be).
function deliverInvite(ctx, starter, now = Date.now()) {
  const { db, pushPipeline } = ctx
  if (!mayPublishInvite(db, starter)) return null
  const from = userName(db, starter.user_id)

  const invitee = db.transaction(() => {
    const convoId = createConvo(db, { userId: starter.peer_user_id, chatId: starter.id, title: from, now })
    const r = db.prepare(`UPDATE person_rooms SET guest_room_id=?, updated_at=?
      WHERE id=? AND kind='chat' AND state='awaiting_guest' AND guest_room_id IS NULL`).run(convoId, now, starter.id)
    if (!r.changes) throw new Error('invite changed during delivery')
    return twinOf(db, starter)
  })()
  announce(ctx, invitee)
  const invited = `${from} wants to chat with you.`
  const r = line(ctx, invitee, invited, 'chat.invited')
  let first = null
  if (starter.first_seq != null) {
    const ev = db.prepare('SELECT seq, ts, sender, payload FROM events WHERE user_id=? AND seq=?').get(starter.user_id, starter.first_seq)
    if (ev) {
      const payload = JSON.parse(ev.payload)
      first = payload.body
      // If it fails, it crosses with the backfill when she opens.
      safely('first copy', () => copyOut(ctx, refresh(db, starter), { seq: ev.seq, ts: ev.ts, sender: ev.sender, payload }, { push: false }))
    }
  }
  fileInviteItem(ctx, invitee, first)
  // One push, under `people`: the line and the first message, cut.
  if (r && !r.duplicate && pushPipeline) {
    const quote = first ? ` "${flattenMessageText(first, PUSH_QUOTE_MAX)}"` : ''
    safely('invite push', () => pushPipeline.onAppend(invitee.user_id, toEventShape({
      seq: r.seq, convo_id: invitee.convo_id, ts: r.ts, sender: JOURNAL, type: 'text', payload: { body: `${invited}${quote}`, notice: 'chat.invited' },
    }), null))
  }
  announce(ctx, refresh(db, starter))
  return refresh(db, invitee)
}

// The one gate on publishing an invite (her half, its quote, its item, its
// push), whoever calls: both people covered by the switch now, and still
// each other's contacts.
function mayPublishInvite(db, half) {
  return peopleChatCovers(db, half.user_id) && peopleChatCovers(db, half.peer_user_id) && liveContact(db, half)
}

// The invitee's For you item, linked to her half. Idempotent (its key is
// the half's), so the sweep can file one a stop left unfiled.
function fileInviteItem(ctx, invitee, first = undefined) {
  const { db } = ctx
  if (invitee.peer_user_id == null) {
    if (!chatsOf(db)?.live(invitee) || !peopleChatCovers(db, invitee.user_id)) return null
  } else if (!mayPublishInvite(db, invitee)) return null
  const from = invitee.peer_name
  if (first === undefined) {
    const starter = twinOf(db, invitee)
    const ev = starter?.first_seq != null ? db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(starter.user_id, starter.first_seq) : null
    first = ev ? (() => { try { return JSON.parse(ev.payload)?.body ?? null } catch { return null } })() : null
  }
  const invited = `${from} wants to chat with you.`
  const item = fileMirror(ctx, {
    userId: invitee.user_id, convoId: invitee.convo_id, deviceId: 0, sender: JOURNAL, consent: PEOPLE_CHAT_CONSENT,
    title: invited,
    body: [
      `**${md(invited)}**`,
      ...(first ? ['', quoteMessageText(first, 1000)] : []),
      '',
      `Open the chat to see anything else ${md(from)} writes.`,
    ].join('\n'),
    link: { url: consentLink(PEOPLE_CHAT_CONSENT, invitee.id), title: 'People chat' },
    actions: [...INVITE_ACTIONS], idemKey: `people_chat:${invitee.id}:invite`,
  })
  if (item) touch(db, invitee, { item_id: item.id })
  return item
}

// ---- start -----------------------------------------------------------------------

const result = (status, body) => ({ status, body })
const view = (db, half) => ({ people_chat: peopleChatView(db, refresh(db, half)) })

export function firstMessageReceipt(body, posted) {
  return body == null ? {} : { first_message: posted ? 'posted' : 'not_posted' }
}

// Always for the other person: no agent is in the chat yet.
export function firstMessageArgs(db, who, half, body, localId) {
  return {
    userId: who.userId, convoId: half.convo_id, sender: `user:${userName(db, who.userId)}`, type: 'text',
    payload: { body, to: 'peer', ...(localId != null ? { local_id: localId } : {}) },
    idemKey: peopleChatSendKey(who.deviceId, localId),
  }
}

export function resumeFirstMessage(ctx, who, half, localId) {
  const duplicate = findDuplicateAppend(ctx.db, who.userId, half.convo_id, peopleChatSendKey(who.deviceId, localId))
  if (!duplicate) return false
  resumePeopleChatSend(ctx, half, duplicate)
  return true
}

// The live chat between two people on this journal, as `userId`'s half.
const liveHalfWith = (db, userId, peerUserId) => db.prepare(`SELECT * FROM chat_sides WHERE user_id=? AND peer_user_id=?
  AND state IN ('invited','waiting','not_delivered','open') ORDER BY created_at DESC LIMIT 1`).get(userId, peerUserId) ?? null

// POST /people-chats. `who` is a client of a person the switch covers.
export function startPeopleChat(ctx, who, { contact, body = null, local_id: localId = null }, now = Date.now()) {
  const { db } = ctx
  const own = getContactRaw(db, who.userId, contact)
  if (!own) return result(404, { error: 'not_found' })
  if (own.peer_journal && chatsOf(db) && peopleChatCovers(db, who.userId)) return chatsOf(db).start(who, own, { body, localId }, now)
  if (own.peer_journal) return own.state === 'active' ? result(409, { error: 'federation_off' }) : result(404, { error: 'not_found' })
  if (!isMutual(db, own)) return result(404, { error: 'not_found' })
  const peerId = own.peer_user_id
  const peerName = own.peer_user
  const cleaned = cleanBody(body)
  if (cleaned.limitError) return result(400, { error: 'bad_request', message: cleaned.limitError })
  const text = cleaned.body.trim() ? cleaned.body : null

  // An invite of theirs that never reached me (the switch did not cover me
  // then): it reaches me now, and my starting is my answer.
  const theirs = liveHalfWith(db, peerId, who.userId)
  if (theirs?.state === 'not_delivered' && !liveHalfWith(db, who.userId, peerId)) retryPeopleChat(ctx, theirs, now)
  // One that stopped before my half was made: made now, the same way.
  if (theirs?.state === 'waiting' && !twinOf(db, theirs) && !liveHalfWith(db, who.userId, peerId) && peopleChatCovers(db, peerId)) {
    safely('invite repair', () => deliverInvite(ctx, theirs, now))
  }

  const mine = liveHalfWith(db, who.userId, peerId)
  if (mine) {
    let posted = resumeFirstMessage(ctx, who, mine, localId)
    // Both asked: that is mutual consent, and the chat opens.
    if (!posted && mine.state === 'invited') {
      const out = openPeopleChat(ctx, who, mine, now)
      if (out.status !== 200) return out
      if (text) posted = sendAsPerson(ctx, who, refresh(db, mine), text, localId)
    }
    return result(200, { ...view(db, mine), ...firstMessageReceipt(body, posted) })
  }
  // The re-invite rule: the person who ended a chat may start again at
  // once; otherwise a day after it ended.
  const last = db.prepare(`SELECT * FROM chat_sides WHERE user_id=? AND peer_user_id=? AND state='ended'
    AND peer_convo_id IS NOT NULL ORDER BY ended_at DESC LIMIT 1`).get(who.userId, peerId)
  if (last && last.ended_by !== 'me' && now - last.ended_at < REINVITE_COOLDOWN_MS) {
    return result(409, { error: 'conflict', detail: 'cooldown', retry_at: last.ended_at + REINVITE_COOLDOWN_MS, message: `You can ask ${peerName} again tomorrow.` })
  }
  const covered = peopleChatCovers(db, peerId)
  // The pair decision and the row in one transaction: a live chat either
  // way between the two (one that could not be repaired above) wins.
  const starter = db.transaction(() => {
    if (liveHalfWith(db, who.userId, peerId) || liveHalfWith(db, peerId, who.userId)) return null
    const id = newId('pr')
    const convoId = createConvo(db, { userId: who.userId, chatId: id, title: peerName, now })
    db.prepare(`INSERT INTO person_rooms(id, kind, owner_user_id, owner_room_id, owner_contact_id, guest_user_id, state, invite_sent_at, created_at, updated_at)
      VALUES(?,'chat',?,?,?,?,'awaiting_guest',?,?,?)`).run(id, who.userId, convoId, own.id, peerId, covered ? now : null, now, now)
    return getHalf(db, id, who.userId)
  })()
  if (!starter) return result(409, { error: 'conflict', detail: 'pending', message: `A chat with ${peerName} is already on its way.` })
  announce(ctx, starter)
  line(ctx, starter, `You started this chat with ${peerName}.`, 'chat.started')
  let posted = false
  if (text) {
    const args = firstMessageArgs(db, who, starter, text, localId)
    const saved = safely('first message', () => db.transaction(() => {
      const event = append(db, args)
      touch(db, starter, { first_seq: event.seq })
      return event
    })())
    posted = !!saved
    if (saved) safely('first message broadcast', () => broadcastAppendResult(db, ctx.hub, args, saved))
  }
  // A failure here leaves a waiting starter with no other half, which the
  // sweep (or the other person starting) repairs.
  if (covered) safely('invite', () => deliverInvite(ctx, refresh(db, starter), now))
  else line(ctx, starter, `${peerName}'s Matron can't take people chats yet.`, 'chat.not_delivered')
  return result(201, { ...view(db, starter), ...firstMessageReceipt(body, posted) })
}

// The person's own message, typed through the journal rather than a socket
// (a mutual invite's first message): appended and copied like a `send`.
function sendAsPerson(ctx, who, half, text, localId) {
  const { db, hub } = ctx
  const args = firstMessageArgs(db, who, half, text, localId)
  let posted = false
  safely('send', () => sendIntoPeopleChat(ctx, half, () => {
    const hinted = pinHintBeforeAppend(db, args.userId, args.convoId, args.type)
    const event = append(db, args)
    posted = true
    broadcastAppendResult(db, hub, args, event, hinted)
    return event
  }))
  return posted
}

// ---- answers ------------------------------------------------------------------------

function expired(half, now) {
  return half.invite_sent_at != null && now - half.invite_sent_at >= INVITE_TTL_MS
}

// Open chat: from the banner, the item, the HTTP op or typing. Both halves
// open; the starter's waiting messages cross (the newest BACKFILL_MAX);
// each person with a box gets their agent row. Every check reads the rows
// afresh, inside the transaction that opens both halves, so an answer read
// before the chat ended (or before a block) cannot reopen it.
export function openPeopleChat(ctx, who, invitee, now = Date.now()) {
  const { db, pushPipeline } = ctx
  if (invitee?.peer_user_id === null) return chatsOf(db)?.open(who, invitee, now) ?? result(409, { error: 'federation_off' })
  let backfill = null
  const out = db.transaction(() => {
    const inv = refresh(db, invitee)
    if (inv?.state !== 'invited') return result(409, { error: 'conflict', detail: 'not_pending' })
    const starter = twinOf(db, inv)
    if (!starter || expired(inv, now)) return { expire: starter ?? inv }
    if (starter.state !== 'waiting' || !liveContact(db, inv) || !liveContact(db, starter)) return result(409, { error: 'conflict', detail: 'not_pending' })
    // Both people must be covered by the switch: the starter's copy of the
    // chat would otherwise be half of a chat nobody can see.
    if (!peopleChatCovers(db, inv.user_id) || !peopleChatCovers(db, starter.user_id)) {
      return result(409, { error: 'conflict', detail: 'unavailable', message: `You can't open this chat right now.` })
    }
    const r = db.prepare("UPDATE person_rooms SET state='joined', hidden_at=NULL, updated_at=? WHERE id=? AND kind='chat' AND state='awaiting_guest' AND guest_room_id IS NOT NULL").run(now, inv.id)
    if (r.changes !== 1) throw new Error('people chat changed under its open')
    addAgentRows(db, inv, starter, now)
    for (const h of [inv, starter]) activateChatAgent(ctx, refresh(db, h))
    // The starter's waiting messages: the first one already crossed with
    // the invite. The newest BACKFILL_MAX become the gap delivery fills;
    // what is cut never crosses later either.
    const waiting = ownTexts(db, starter, starter.crossed_seq)
    const kept = waiting.slice(-BACKFILL_MAX)
    if (kept.length) touch(db, starter, { undelivered_seq: kept[0].seq }, now)
    if (waiting.length > kept.length) db.prepare('UPDATE person_rooms SET owner_crossed_seq=MAX(COALESCE(owner_crossed_seq,0), ?) WHERE id=?').run(waiting.at(-kept.length - 1).seq, starter.id)
    backfill = { starter, kept: kept.length, cut: waiting.length - kept.length }
    return null
  })()
  if (out?.expire) {
    const h = out.expire
    if (h.role === 'starter') endPeopleChat(ctx, h, 'expired', now)
    else endPeopleChat(ctx, h, 'expired', now)
    return result(409, { error: 'conflict', detail: 'expired', message: 'This invite has expired.' })
  }
  if (out) return out
  const { starter } = backfill
  closeMirror(ctx, { userId: invitee.user_id, itemId: invitee.item_id, consent: PEOPLE_CHAT_CONSENT, resolution: 'decided', author: who ? 'user' : 'agent', deviceId: who?.deviceId ?? 0, comment: 'Opened.' })
  const from = userName(db, starter.user_id)
  const to = userName(db, invitee.user_id)
  line(ctx, starter, `${to} opened the chat.`, 'chat.opened')
  // Under a line of their own, oldest first, pushed once as a group.
  if (backfill.kept) {
    line(ctx, refresh(db, invitee), `${from} wrote these before you opened the chat`, 'chat.backfill')
    const { copies } = deliverPending(ctx, starter, { push: false })
    const last = copies.at(-1)
    if (last && pushPipeline) {
      safely('backfill push', () => pushPipeline.onAppend(invitee.user_id, toEventShape({
        seq: last.seq, convo_id: invitee.convo_id, ts: last.ts, sender: last.sender, type: 'text',
        payload: { ...last.payload, body: `${from}: ${copies.length} ${copies.length === 1 ? 'message' : 'messages'}` },
      }), null))
    }
  }
  if (backfill.cut) {
    line(ctx, refresh(db, starter), `${to} sees your newest ${BACKFILL_MAX} messages; the first ${backfill.cut} weren't passed on.`, 'chat.backfill_cut')
  }
  announce(ctx, refresh(db, starter))
  announce(ctx, refresh(db, invitee))
  return result(200, view(db, invitee))
}

// The dedicated agent is first. Removed rows keep their number.
function addAgentRows(db, a, b, now) {
  const ins = db.prepare(`INSERT INTO chat_agents(link_id,user_id,agent_ref,created_at,updated_at)
    VALUES(?,?,?,?,?) ON CONFLICT(link_id,user_id,source) WHERE remote=0 AND state<>'removed' DO NOTHING`)
  for (const h of b ? [a, b] : [a]) {
    if (hasBox(db, h.user_id)) ins.run(h.id, h.user_id, newId('pa'), now, now)
  }
}

// Not now: private to the invitee. The item closes, the chat drops down
// her list and raises no badge; nothing reaches the starter.
export function notNowPeopleChat(ctx, who, invitee, now = Date.now()) {
  const { db, hub } = ctx
  const r = invitee.peer_user_id == null
    ? db.prepare("UPDATE fed_rooms SET hidden_at=? WHERE id=? AND kind='chat' AND state='awaiting_guest' AND role='guest'").run(now, invitee.id)
    : db.prepare("UPDATE person_rooms SET hidden_at=? WHERE id=? AND kind='chat' AND state='awaiting_guest' AND guest_room_id IS NOT NULL").run(now, invitee.id)
  if (r.changes !== 1) return result(409, { error: 'conflict', detail: 'not_pending' })
  closeMirror(ctx, { userId: invitee.user_id, itemId: invitee.item_id, consent: PEOPLE_CHAT_CONSENT, resolution: 'decided', author: 'user', deviceId: who?.deviceId ?? 0, comment: 'Not now. You can open the chat any time from Chats.' })
  safely('hide unread', () => {
    const r = markRead(db, invitee.user_id, invitee.convo_id, null)
    broadcastAppended(db, hub, { userId: invitee.user_id, convoId: invitee.convo_id, seq: r.seq, ts: r.ts, sender: `user:${userName(db, invitee.user_id)}`, type: 'read_marker', payload: { convo_id: invitee.convo_id, up_to_seq: r.upToSeq } })
  })
  announce(ctx, refresh(db, invitee))
  return result(200, view(db, invitee))
}

// ---- ending -------------------------------------------------------------------------
// An ended half's line (null for none) and its open item closed.
function endEffects(ctx, before, endedBy, words) {
  if (before.state === 'invited' && before.item_id) {
    closeMirror(ctx, {
      userId: before.user_id, itemId: before.item_id, consent: PEOPLE_CHAT_CONSENT, resolution: 'cancelled', author: 'agent',
      comment: endedBy === 'expired' ? 'This invite has expired.' : words ?? 'The chat ended.',
    })
  }
  if (words) line(ctx, before, words, 'chat.ended')
  announce(ctx, refresh(ctx.db, before))
  settleEndedLinks(ctx)
  sessionsEnded(ctx, before)
  chatServices(ctx.db).docShareNotices?.()
}

export function chatEnded(ctx, link) {
  endChatAgents(ctx, link.id)
  const { db } = ctx
  const [actor, reason = 'me'] = link.ended_by.split(':')
  for (const side of ['owner', 'guest']) {
    const h = getHalf(db, link.id, link[`${side}_user_id`])
    if (!h) continue
    const before = { ...h, state: link.state === 'joined' ? 'open' : side === 'guest' ? 'invited' : 'waiting' }
    const mine = {
      me: 'You ended the chat.',
      block: `You blocked ${h.peer_name}.`,
      contact_removed: `You removed ${h.peer_name} from your contacts.`,
    }
    const words = actor === 'expired' ? (side === 'owner' ? `${h.peer_name} didn't open the chat.` : null)
      : actor === side ? mine[reason] : `${h.peer_name} ended the chat.`
    endEffects(ctx, before, h.ended_by, words)
  }
}

export function endPeopleChat(ctx, half, by, now = Date.now()) {
  const { db } = ctx
  if (half?.peer_user_id === null) return chatsOf(db)?.end(half, by, now) ?? null
  if (!half || half.state === 'ended') return null
  const actor = sideOf(half)
  const endedBy = by === 'expired' ? by : by === 'me' ? actor : `${actor}:${by}`
  const before = endPersonRoom(db, { linkId: half.id, by: endedBy, now })
  if (!before) return null
  chatEnded(ctx, before)
  return refresh(db, half)
}

// The minute sweep. The 30-day expiry, from the invite's sent_at; and the
// repair of anything a stop part way left behind:
//   - a live chat whose contact is no longer mutual ends;
//   - an open half with a gap delivers it (both people covered);
//   - a waiting starter whose invite never got its other half asks again;
//   - an invite with no For you item gets one; an item left open after its
//     half was answered or ended closes.
// Each pass is an indexed query bounded to SWEEP_BATCH rows, and each gap
// to SWEEP_BATCH copies, so a long outage drains over several ticks.
// → how many chats ended.
export const SWEEP_BATCH = 50
// A pass's next SWEEP_BATCH rows after where its last tick stopped, by id,
// starting over once a tick reaches the end: rows that cannot be repaired
// yet never hold up the ones behind them.
const sweepCursors = new WeakMap()
function sweepBatch(db, pass, where, user) {
  let c = sweepCursors.get(db)
  if (!c) sweepCursors.set(db, c = {})
  const rows = db.prepare(`SELECT id, ${user}_user_id AS user_id FROM person_rooms
    WHERE kind='chat' AND ${where} AND id>? ORDER BY id LIMIT ?`).all(c[pass] ?? '', SWEEP_BATCH)
  c[pass] = rows.length < SWEEP_BATCH ? '' : rows.at(-1).id
  return rows.map((r) => getHalf(db, r.id, r.user_id))
}

export function sweepPeopleChats(ctx, now = Date.now()) {
  const { db } = ctx
  let n = 0
  n += chatsOf(db)?.sweep(now) ?? 0
  const due = db.prepare(`SELECT id,owner_user_id FROM person_rooms
    WHERE kind='chat' AND state='awaiting_guest' AND invite_sent_at<=? ORDER BY invite_sent_at LIMIT ?`).all(now - INVITE_TTL_MS, SWEEP_BATCH)
  for (const r of due) {
    const h = getHalf(db, r.id, r.owner_user_id)
    if (safely('expiry', () => endPeopleChat(ctx, h, 'expired', now))) n++
  }
  const broken = db.prepare(`SELECT p.id,p.owner_user_id FROM person_rooms p INDEXED BY idx_chat_pair
      LEFT JOIN contacts mine ON mine.user_id=p.owner_user_id AND mine.peer_user_id=p.guest_user_id AND mine.peer_journal IS NULL
      LEFT JOIN contacts theirs ON theirs.user_id=p.guest_user_id AND theirs.peer_user_id=p.owner_user_id AND theirs.peer_journal IS NULL
     WHERE p.kind='chat' AND p.state IN ('awaiting_guest','joined')
       AND (mine.state IS NOT 'active' OR theirs.state IS NOT 'active') LIMIT ?`).all(SWEEP_BATCH)
  for (const r of broken) {
    const h = getHalf(db, r.id, r.owner_user_id)
    if (liveContact(db, h)) continue
    safely('contact sweep', () => {
      endPeopleChat(ctx, h, 'contact_removed', now)
      n++
    })
  }
  for (const side of ['owner', 'guest']) {
    for (const h of sweepBatch(db, side, `state='joined' AND ${side}_gap_seq IS NOT NULL`, side)) {
      safely('gap sweep', () => deliverPending(ctx, h, { limit: SWEEP_BATCH }))
    }
  }
  for (const h of sweepBatch(db, 'invite', "state='awaiting_guest' AND invite_sent_at IS NOT NULL AND guest_room_id IS NULL", 'owner')) {
    if (twinOf(db, h) || !peopleChatCovers(db, h.peer_user_id) || !peopleChatCovers(db, h.user_id) || !liveContact(db, h)) continue
    if (liveHalfWith(db, h.peer_user_id, h.user_id)) continue
    safely('invite sweep', () => deliverInvite(ctx, h, now))
  }
  for (const h of sweepBatch(db, 'item', "state='awaiting_guest' AND guest_room_id IS NOT NULL AND guest_item_id IS NULL AND hidden_at IS NULL", 'guest')) {
    if (!peopleChatCovers(db, h.user_id)) continue
    safely('item sweep', () => fileInviteItem(ctx, h))
  }
  // Start with open cards so closed invites do not accumulate in this pass.
  const stale = db.prepare(`SELECT p.id,p.guest_user_id FROM items i INDEXED BY idx_chat_open_item
    CROSS JOIN person_rooms p INDEXED BY idx_chat_item ON i.id=p.guest_item_id AND i.user_id=p.guest_user_id
    WHERE p.kind='chat' AND p.guest_item_id IS NOT NULL AND p.guest_room_id IS NOT NULL
      AND i.state='open' AND i.consent='people_chat' AND (p.state<>'awaiting_guest' OR p.hidden_at IS NOT NULL) LIMIT ?`).all(SWEEP_BATCH)
  for (const r of stale) {
    const h = getHalf(db, r.id, r.guest_user_id)
    const comment = h.state === 'open' ? 'Opened.' : h.state === 'ended' ? 'The chat ended.' : 'Not now. You can open the chat any time from Chats.'
    safely('item close sweep', () => closeMirror(ctx, { userId: h.user_id, itemId: h.item_id, consent: PEOPLE_CHAT_CONSENT, resolution: h.state === 'ended' ? 'cancelled' : 'decided', author: 'agent', comment }))
  }
  return n
}

// ---- retry ----------------------------------------------------------------------------

// Try again: a starter whose invite was not taken asks again; a half whose
// messages stopped crossing sends them now. Each guarded on the row as it
// is now, so two taps (or one after End chat) do no more than one.
export function retryPeopleChat(ctx, half, now = Date.now()) {
  const { db } = ctx
  if (half?.peer_user_id === null) return chatsOf(db)?.retry(half, now) ?? result(409, { error: 'federation_off' })
  const fresh = refresh(db, half)
  if (fresh?.role === 'starter' && fresh.state === 'not_delivered') {
    if (!mayPublishInvite(db, fresh) || twinOf(db, fresh)) return result(200, view(db, fresh))
    const r = db.prepare("UPDATE person_rooms SET invite_sent_at=?, updated_at=? WHERE id=? AND kind='chat' AND state='awaiting_guest' AND invite_sent_at IS NULL").run(now, now, fresh.id)
    if (r.changes !== 1) return result(409, { error: 'conflict', detail: 'nothing_to_retry' })
    deliverInvite(ctx, refresh(db, fresh), now)
    return result(200, view(db, fresh))
  }
  if (fresh?.state === 'open' && fresh.undelivered_seq != null) {
    deliverPending(ctx, fresh)
    return result(200, view(db, fresh))
  }
  return result(409, { error: 'conflict', detail: 'nothing_to_retry' })
}

// ---- sending ------------------------------------------------------------------------------

// A client's `send` into a people chat, before the append. → {error:[code,
// detail]} or {payload}: the payload rebuilt from `body`, `to`, `files` and
// validated `mentions` only. An invitee typing opens the chat first. A message for the
// person's own agent is refused, before anything is saved, when no agent can
// take it.
export function prepareSend(ctx, conn, half, type, payload) {
  const { db } = ctx
  if (!peopleChatCovers(db, conn.userId)) return { error: ['forbidden', 'People chats are turned off on this Matron.'] }
  if (half.peer_user_id == null && !chatsOf(db)?.live(half)) return { error: ['forbidden', 'This chat is unavailable.'] }
  if (type !== 'text') return { error: ['bad_request', 'files and images do not cross to another person yet'] }
  if (half.state === 'ended') return { error: ['forbidden', 'This chat has ended.'] }
  const cleaned = cleanBody(payload?.body)
  if (cleaned.limitError) return { error: ['bad_request', cleaned.limitError] }
  const { files, error } = readFiles(db, conn.userId, payload.files)
  if (error) return { error: ['bad_request', error] }
  if (files.length && !showsFiles(db, conn.userId)) return { error: ['bad_request', 'files and images do not cross to another person yet'] }
  const auto = !cleaned.body.trim()
  if (auto && !files.length) return { error: ['bad_request', 'body required'] }
  const body = auto ? FILE_BODY : payload.body
  // The other journal gets a line for each of them.
  const { limitError } = files.length ? cleanBody(filesInWords(body, files, conn.username)) : {}
  if (limitError) return { error: ['bad_request', limitError] }
  const { to } = payload
  if (to !== undefined && !messageTo(to)) return { error: ['bad_request', 'bad to'] }
  if (to === 'own') {
    const refusal = ownAgentRefusal(ctx, half)
    if (refusal) return { error: ['forbidden', refusal] }
  } else if (to === undefined && half.state === 'open' && Array.isArray(payload.mentions)) activateChatAgent(ctx, half)
  const mentions = validMentions(db, half, `user:${conn.username}`, body, payload.mentions, to)
  if (half.state === 'invited') {
    const out = openPeopleChat(ctx, { userId: conn.userId, deviceId: conn.deviceId }, half)
    if (out.status !== 200) return { error: ['forbidden', out.body.message ?? 'This chat is not open.'] }
  }
  return { payload: { body, ...(auto ? { auto_body: true } : {}), ...(to ? { to } : {}), ...(mentions.length ? { mentions } : {}), ...filesField(newFiles(files)) } }
}

// The line refusing a person's typing into their agent's own conversation.
export function agentConvoRefusal(db, convoId) {
  const c = db.prepare('SELECT system, owner_user_id FROM conversations WHERE id=?').get(convoId)
  const half = getHalf(db, c.system.slice(PEOPLE_CHAT_AGENT_SYSTEM_PREFIX.length), c.owner_user_id)
  const peer = half?.peer_name ?? 'the other person'
  return `This is your agent's workspace for the chat with ${peer}. Write in the chat instead.`
}

// ---- PATCH agent -----------------------------------------------------------------------------

export function setAgentMode(ctx, half, mode, now = Date.now()) {
  const { db } = ctx
  const row = db.prepare("SELECT * FROM chat_agents WHERE link_id=? AND user_id=? AND source='dedicated' AND remote=0 AND state<>'removed'").get(half.id, half.user_id)
  if (!row) return result(404, { error: 'not_found' })
  if (mode !== 'quiet') return result(400, { error: 'bad_request', detail: 'only quiet is accepted' })
  if (row.mode !== mode) {
    db.transaction(() => {
      db.prepare('UPDATE chat_agents SET mode=?, updated_at=? WHERE link_id=? AND agent_ref=?').run(mode, now, half.id, row.agent_ref)
      relayChatAgentChange(ctx, half, { kind: 'agents' })
    })()
    announce(ctx, half)
  }
  return result(200, view(db, half))
}

// /snapshot rows, for the person's own apps: a people chat carries its
// state; the per-chat agent's conversation names its chat, so an app can
// keep it out of the list.
export function decoratePeopleChats(db, conversations) {
  const latestText = db.prepare(`SELECT seq, sender, json_extract(payload,'$.local_id') AS local_id FROM events
    WHERE convo_id=? AND +user_id=? AND type='text' ORDER BY seq DESC LIMIT 1`)
  for (const c of conversations) {
    if (isPeopleChatSystem(c.system)) {
      const half = halfOfConvo(db, c.id)
      if (!half) continue
      c.people_chat = peopleChatView(db, half)
      const last = latestText.get(c.id, half.user_id)
      if (last?.local_id && last.sender.startsWith('user:')) {
        c.last_message = { seq: last.seq, payload: { local_id: last.local_id } }
      }
    } else if (isPeopleChatAgentSystem(c.system)) {
      c.people_chat_agent = { chat_id: c.system.slice(PEOPLE_CHAT_AGENT_SYSTEM_PREFIX.length) }
    }
  }
  return conversations
}

// What decoratePeopleChats adds, by conversation id, for the chat list read in
// the other process (src/chat-list.js): the views need what only this process
// has loaded (the switches, the session and link views).
export function peopleChatRowExtras(db, userId) {
  const rows = db.prepare("SELECT id, system FROM conversations WHERE owner_user_id=? AND system GLOB 'people_chat*' ORDER BY id").all(userId)
  return Object.fromEntries(decoratePeopleChats(db, rows).map(({ id, system: _system, ...added }) => [id, added]))
}

export { createConvo, fileInviteItem, addAgentRows, endEffects, sendAsPerson }
