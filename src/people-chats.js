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
// This phase has no agent access at all and no federation: a contact on
// another journal is refused with federation_off. The agent rows are
// created when a chat opens, for a person with a box, so the people in it
// can see whose agent could join; nothing starts one yet.
import { randomBytes } from 'node:crypto'
import { append, appendAndBroadcast, broadcastAppended, toEventShape, markRead } from './journal.js'
import { getContactRaw, isMutual } from './contacts.js'
import { fileMirror, closeMirror } from './sharing-events.js'
import { consentLink } from './consent-items.js'
import { sanitizePeerText } from './peer-text.js'

export const PEOPLE_CHAT_SYSTEM_PREFIX = 'people_chat:'
export const PEOPLE_CHAT_AGENT_SYSTEM_PREFIX = 'people_chat_agent:'
export const PEOPLE_CHAT_CONSENT = 'people_chat'
export const CHAT_KIND = 'people'
export const INVITE_TTL_MS = 30 * 24 * 3600 * 1000
export const REINVITE_COOLDOWN_MS = 24 * 3600 * 1000
export const BACKFILL_MAX = 50
export const COPY_BODY_MAX = 16000
export const MENTIONS_MAX = 8
export const AGENT_NAME_MAX = 40
export const INVITE_ACTIONS = Object.freeze(['Open chat', 'Not now'])
const JOURNAL = 'journal'
const PERSON_PREFIX = 'person:'
const PUSH_QUOTE_MAX = 120

export const peopleChatSystem = (id) => `${PEOPLE_CHAT_SYSTEM_PREFIX}${id}`
export const peopleChatAgentSystem = (id) => `${PEOPLE_CHAT_AGENT_SYSTEM_PREFIX}${id}`
export const isPeopleChatSystem = (s) => typeof s === 'string' && s.startsWith(PEOPLE_CHAT_SYSTEM_PREFIX)
export const isPeopleChatAgentSystem = (s) => typeof s === 'string' && s.startsWith(PEOPLE_CHAT_AGENT_SYSTEM_PREFIX)
// Either conversation: no agent reaches it by any shared path.
export const isPeopleChatAnySystem = (s) => isPeopleChatSystem(s) || isPeopleChatAgentSystem(s)

const newId = (prefix) => `${prefix}_${randomBytes(9).toString('hex')}`
const safely = (what, fn) => { try { return fn() } catch (err) { console.error(`people chats: ${what} failed (the chat stands)`, err); return null } }

// ---- the switch (MATRON_PEOPLE_CHAT) -------------------------------------

// `off` (the default), `on`, or a comma-separated list of local user names.
export function parsePeopleChatSwitch(raw) {
  const v = typeof raw === 'string' ? raw.trim() : ''
  if (!v || v.toLowerCase() === 'off') return { mode: 'off', names: [] }
  if (v.toLowerCase() === 'on') return { mode: 'on', names: [] }
  return { mode: 'list', names: v.split(',').map((n) => n.trim()).filter(Boolean) }
}

const switches = new WeakMap()

// One per database (the server's), so every surface reads the same value.
// `set` exists for tests and for an operator tool; the server reads the
// environment once at start.
export function installPeopleChatSwitch(db, raw) {
  const sw = {
    value: parsePeopleChatSwitch(raw),
    set(next) { this.value = parsePeopleChatSwitch(next) },
  }
  switches.set(db, sw)
  return sw
}

export function peopleChatCovers(db, userId) {
  const sw = switches.get(db)
  if (!sw || sw.value.mode === 'off' || userId == null) return false
  if (sw.value.mode === 'on') return true
  const name = db.prepare('SELECT name FROM users WHERE id=?').get(userId)?.name
  return !!name && sw.value.names.includes(name)
}

// ---- rows ----------------------------------------------------------------

const userName = (db, id) => db.prepare('SELECT name FROM users WHERE id=?').get(id)?.name ?? ''
export const getHalf = (db, id) => db.prepare('SELECT * FROM people_chats WHERE id=?').get(id) ?? null
export const halfOfConvo = (db, convoId) => db.prepare('SELECT * FROM people_chats WHERE convo_id=?').get(convoId) ?? null
// The other person's half, on this journal.
export const twinOf = (db, half) => (half?.peer_user_id == null ? null
  : db.prepare('SELECT * FROM people_chats WHERE ref=? AND user_id=? AND id<>?').get(half.ref, half.peer_user_id, half.id) ?? null)
const hasBox = (db, userId) => !!db.prepare("SELECT 1 FROM devices WHERE user_id=? AND kind='agent' LIMIT 1").get(userId)
const agentRows = (db, chatId) => db.prepare("SELECT * FROM people_chat_agents WHERE chat_id=? AND state<>'removed' ORDER BY remote, created_at").all(chatId)

export function listHalves(db, userId) {
  return db.prepare('SELECT * FROM people_chats WHERE user_id=? ORDER BY updated_at DESC, created_at DESC').all(userId)
}

// The client's view of one half (convo_meta, /snapshot and the HTTP ops).
export function peopleChatView(db, half) {
  const me = userName(db, half.user_id)
  const peerAddress = half.peer_host ? `${half.peer_name}@${half.peer_host}` : half.peer_name
  return {
    id: half.id,
    convo_id: half.convo_id,
    state: half.state,
    role: half.role,
    ...(half.state === 'invited' && half.hidden_at != null ? { hidden: true } : {}),
    ...(half.state === 'ended' ? { ended: true } : {}),
    ...(half.state === 'open' && half.undelivered_seq != null ? { undelivered: true } : {}),
    people: [{ name: me, address: me, me: true }, { name: half.peer_name, address: peerAddress, me: false }],
    agents: agentRows(db, half.id).map((a) => ({
      ref: a.agent_ref, name: a.name, mode: a.mode, mine: !a.remote, state: a.state,
      ...(!a.remote && a.device_id != null ? { box: db.prepare('SELECT name FROM devices WHERE id=?').get(a.device_id)?.name ?? null } : {}),
    })),
    created_at: half.created_at,
    updated_at: half.updated_at,
    ...(half.ended_at != null ? { ended_at: half.ended_at } : {}),
  }
}

// ---- small side effects --------------------------------------------------

function announce({ db, hub }, half) {
  if (!half) return
  safely('announce', () => appendAndBroadcast(db, hub, {
    userId: half.user_id, convoId: half.convo_id, sender: JOURNAL, type: 'convo_meta',
    payload: { title: db.prepare('SELECT title FROM conversations WHERE id=?').get(half.convo_id)?.title ?? '', parent_convo_id: null, system: peopleChatSystem(half.id), chat_kind: CHAT_KIND, people_chat: peopleChatView(db, getHalf(db, half.id)) },
  }))
}

// A plain line in one half, written by the journal: both people's apps show
// it the same, whatever they know of people chats.
function line({ db, hub }, half, body, notice) {
  return safely('line', () => appendAndBroadcast(db, hub, { userId: half.user_id, convoId: half.convo_id, sender: JOURNAL, type: 'text', payload: { body, notice } }))
}

function createConvo(db, { userId, chatId, title, now }) {
  const id = `pchat_${randomBytes(12).toString('hex')}`
  db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system, chat_kind)
    VALUES(?,?,?,'done',?,?,?)`).run(id, userId, title, now, peopleChatSystem(chatId), CHAT_KIND)
  return id
}

const touch = (db, id, cols, now = Date.now()) => {
  const keys = Object.keys(cols)
  db.prepare(`UPDATE people_chats SET ${keys.map((k) => `${k}=@${k}`).join(', ')}, updated_at=@now WHERE id=@id`).run({ ...cols, now, id })
}

const cutBody = (raw) => (raw.length > COPY_BODY_MAX ? raw.slice(0, COPY_BODY_MAX) : raw)
// Markdown in the journal's own voice: another person's words are escaped,
// not dropped, so they read as written.
const md = (s) => String(s).replace(/[\\`*_~[\]()<>#|]/g, (c) => `\\${c}`)

// ---- mentions --------------------------------------------------------------

// The structured mention list of a message, checked against its body. An
// entry out of range, overlapping one kept before it, or of an unknown kind
// is dropped; at most MENTIONS_MAX are kept. An agent mention keeps its call
// power only when it names the active agent of the sender's own half; any
// other is inert (a chip that calls nothing).
export function validMentions(db, half, body, list) {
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
      const live = half && !!db.prepare("SELECT 1 FROM people_chat_agents WHERE chat_id=? AND agent_ref=? AND remote=0 AND state='active'").get(half.id, m.ref)
      kept.push({ kind: 'agent', ref: m.ref, start: m.start, len: m.len, ...(live ? {} : { inert: true }) })
    }
  }
  return kept
}

// A copy's mentions, as the receiving half reads them: every agent mention
// inert, `me` and `peer` swapped, each checked again against the cut body.
function copiedMentions(list, body) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const m of list) {
    if (out.length >= MENTIONS_MAX) break
    if (!m || !Number.isInteger(m.start) || !Number.isInteger(m.len) || m.start < 0 || m.len < 1 || m.start + m.len > body.length) continue
    if (m.kind === 'agent' && typeof m.ref === 'string') out.push({ kind: 'agent', ref: m.ref, start: m.start, len: m.len, inert: true })
    else if (m.kind === 'person' && (m.ref === 'me' || m.ref === 'peer')) out.push({ kind: 'person', ref: m.ref === 'me' ? 'peer' : 'me', start: m.start, len: m.len })
  }
  return out
}

// ---- the copy ----------------------------------------------------------------

// Both people still each other's contacts, both ways: the precondition of
// anything crossing, checked at every copy (a stop between a contact's end
// and its chats' leaves the chat live until the sweep ends it).
function liveContact(db, half) {
  if (half?.peer_user_id == null || half.peer_host != null) return false
  const mine = db.prepare('SELECT * FROM contacts WHERE user_id=? AND peer_user_id=? AND peer_journal IS NULL').get(half.user_id, half.peer_user_id)
  return isMutual(db, mine)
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
  if (!peopleChatCovers(db, to.user_id)) return { pending: true }
  const raw = typeof payload?.body === 'string' ? payload.body : ''
  if (!raw.trim()) return null
  const body = cutBody(raw)
  const name = userName(db, from.user_id)
  const mentions = copiedMentions(payload.mentions, body)
  const copy = { body, person: { name }, via: sender.startsWith('user:') ? 'user' : 'agent', sent_at: ts, ...(mentions.length ? { mentions } : {}) }
  const copySender = `${PERSON_PREFIX}${name}`
  const r = db.transaction(() => {
    const out = append(db, { userId: to.user_id, convoId: to.convo_id, sender: copySender, type: 'text', payload: copy, idemKey: `pc:${from.ref}:${from.role}:${seq}` })
    db.prepare('UPDATE people_chats SET crossed_seq=MAX(crossed_seq, ?) WHERE id=?').run(seq, from.id)
    return out
  })()
  if (r.duplicate) return r
  safely('copy broadcast', () => broadcastAppended(db, hub, { userId: to.user_id, convoId: to.convo_id, seq: r.seq, ts: r.ts, sender: copySender, type: 'text', payload: copy }))
  if (push && pushPipeline) safely('copy push', () => pushPipeline.onAppend(to.user_id, toEventShape({ seq: r.seq, convo_id: to.convo_id, ts: r.ts, sender: copySender, type: 'text', payload: copy }), null))
  return { ...r, convoId: to.convo_id, sender: copySender, payload: copy }
}

// Delivery of an open half's own messages from its gap (`undelivered_seq`,
// the first not known to have crossed) on, oldest first. Stops at the first
// failure and keeps the gap there; clears it only once everything crossed.
// → {done, copies}: the copies made now (for a grouped push).
function deliverPending(ctx, halfId, { push = true } = {}) {
  const { db } = ctx
  const half = getHalf(db, halfId)
  const copies = []
  if (half?.state !== 'open' || half.undelivered_seq == null) return { done: half?.undelivered_seq == null, copies }
  const twin = twinOf(db, half)
  if (!twin || twin.state !== 'open' || !peopleChatCovers(db, twin.user_id) || !liveContact(db, half)) return { done: false, copies }
  for (const m of ownTexts(db, half, half.undelivered_seq - 1)) {
    let r
    try {
      r = copyOut(ctx, getHalf(db, half.id), m, { push })
    } catch (err) {
      console.error('people chats: copy failed (kept for Retry)', err)
      touch(db, half.id, { undelivered_seq: m.seq })
      announce(ctx, half)
      return { done: false, copies }
    }
    if (r?.pending) { touch(db, half.id, { undelivered_seq: m.seq }); announce(ctx, half); return { done: false, copies } }
    if (r && !r.duplicate) copies.push(r)
  }
  db.prepare('UPDATE people_chats SET undelivered_seq=NULL, updated_at=? WHERE id=? AND undelivered_seq=?').run(Date.now(), half.id, half.undelivered_seq)
  announce(ctx, half)
  return { done: true, copies }
}

// A person's own text events in their half after `afterSeq`, oldest first.
function ownTexts(db, half, afterSeq) {
  const name = userName(db, half.user_id)
  return db.prepare(`SELECT seq, ts, sender, payload FROM events WHERE +user_id=? AND convo_id=? AND type='text' AND sender=? AND seq>?
    ORDER BY seq`).all(half.user_id, half.convo_id, `user:${name}`, afterSeq)
    .map((r) => ({ ...r, payload: (() => { try { return JSON.parse(r.payload) } catch { return null } })() }))
}

// ---- the invite --------------------------------------------------------------

// Sam's half asks Priya: her half, its first lines, the For you item and one
// push. The starter half is `waiting` (or about to be).
function deliverInvite(ctx, starter, now = Date.now()) {
  const { db, pushPipeline } = ctx
  const from = userName(db, starter.user_id)
  const peerContact = db.prepare('SELECT id FROM contacts WHERE user_id=? AND peer_user_id=? AND peer_journal IS NULL').get(starter.peer_user_id, starter.user_id)
  const invitee = db.transaction(() => {
    const id = newId('pc')
    const convoId = createConvo(db, { userId: starter.peer_user_id, chatId: id, title: from, now })
    db.prepare(`INSERT INTO people_chats(id, user_id, convo_id, role, contact_id, peer_user_id, peer_name, ref, peer_convo_id, state, invite_sent_at, created_at, updated_at)
      VALUES(?,?,?,'invitee',?,?,?,?,?,'invited',?,?,?)`).run(id, starter.peer_user_id, convoId, peerContact?.id ?? null, starter.user_id, from, starter.ref, starter.convo_id, starter.invite_sent_at, now, now)
    db.prepare('UPDATE people_chats SET peer_convo_id=? WHERE id=?').run(convoId, starter.id)
    return getHalf(db, id)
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
      safely('first copy', () => copyOut(ctx, getHalf(db, starter.id), { seq: ev.seq, ts: ev.ts, sender: ev.sender, payload }, { push: false }))
    }
  }
  const item = fileMirror(ctx, {
    userId: invitee.user_id, convoId: invitee.convo_id, deviceId: 0, sender: JOURNAL, consent: PEOPLE_CHAT_CONSENT,
    title: invited,
    body: [
      `**${md(invited)}**`,
      ...(first ? ['', `> ${md(sanitizePeerText(first, 1000))}`] : []),
      '',
      `Open the chat to see anything else ${md(from)} writes.${hasBox(db, invitee.user_id) ? ' Your agent stays out unless you ask it with @.' : ''}`,
    ].join('\n'),
    link: { url: consentLink(PEOPLE_CHAT_CONSENT, invitee.id), title: 'People chat' },
    actions: [...INVITE_ACTIONS], idemKey: `people_chat:${invitee.id}:invite`,
  })
  if (item) touch(db, invitee.id, { item_id: item.id })
  // One push, under `people`: the line and the first message, cut.
  if (r && !r.duplicate && pushPipeline) {
    const quote = first ? ` "${sanitizePeerText(first, PUSH_QUOTE_MAX)}"` : ''
    safely('invite push', () => pushPipeline.onAppend(invitee.user_id, toEventShape({
      seq: r.seq, convo_id: invitee.convo_id, ts: r.ts, sender: JOURNAL, type: 'text', payload: { body: `${invited}${quote}`, notice: 'chat.invited' },
    }), null))
  }
  announce(ctx, getHalf(db, starter.id))
  return getHalf(db, invitee.id)
}

// ---- start -----------------------------------------------------------------------

const result = (status, body) => ({ status, body })
const view = (db, id) => ({ people_chat: peopleChatView(db, getHalf(db, id)) })

// The live chat between two people on this journal, as `userId`'s half.
const liveHalfWith = (db, userId, peerUserId) => db.prepare(`SELECT * FROM people_chats WHERE user_id=? AND peer_user_id=?
  AND state IN ('invited','waiting','not_delivered','open') ORDER BY created_at DESC LIMIT 1`).get(userId, peerUserId) ?? null

// POST /people-chats. `who` is a client of a person the switch covers.
export function startPeopleChat(ctx, who, { contact, body = null }, now = Date.now()) {
  const { db } = ctx
  const own = getContactRaw(db, who.userId, contact)
  if (!own) return result(404, { error: 'not_found' })
  if (own.peer_journal) return own.state === 'active' ? result(409, { error: 'federation_off' }) : result(404, { error: 'not_found' })
  if (!isMutual(db, own)) return result(404, { error: 'not_found' })
  const peerId = own.peer_user_id
  const peerName = own.peer_user
  const text = typeof body === 'string' && body.trim() ? body : null

  // An invite of theirs that never reached me (the switch did not cover me
  // then): it reaches me now, and my starting is my answer.
  const theirs = liveHalfWith(db, peerId, who.userId)
  if (theirs?.state === 'not_delivered' && !liveHalfWith(db, who.userId, peerId)) retryPeopleChat(ctx, theirs, now)

  const mine = liveHalfWith(db, who.userId, peerId)
  if (mine) {
    // Both asked: that is mutual consent, and the chat opens.
    if (mine.state === 'invited') {
      const out = openPeopleChat(ctx, who, mine, now)
      if (out.status !== 200) return out
      if (text) sendAsPerson(ctx, who, getHalf(db, mine.id), text)
    }
    return result(200, view(db, mine.id))
  }
  // The re-invite rule: the person who ended a chat may start again at
  // once; otherwise a day after it ended.
  const last = db.prepare("SELECT * FROM people_chats WHERE user_id=? AND peer_user_id=? AND state='ended' ORDER BY ended_at DESC LIMIT 1").get(who.userId, peerId)
  if (last && last.ended_by !== 'me' && now - last.ended_at < REINVITE_COOLDOWN_MS) {
    return result(409, { error: 'conflict', detail: 'cooldown', retry_at: last.ended_at + REINVITE_COOLDOWN_MS, message: `You can ask ${peerName} again tomorrow.` })
  }
  const covered = peopleChatCovers(db, peerId)
  const starter = db.transaction(() => {
    const id = newId('pc')
    const convoId = createConvo(db, { userId: who.userId, chatId: id, title: peerName, now })
    db.prepare(`INSERT INTO people_chats(id, user_id, convo_id, role, contact_id, peer_user_id, peer_name, ref, state, invite_sent_at, created_at, updated_at)
      VALUES(?,?,?,'starter',?,?,?,?,?,?,?,?)`).run(id, who.userId, convoId, own.id, peerId, peerName, id, covered ? 'waiting' : 'not_delivered', covered ? now : null, now, now)
    return getHalf(db, id)
  })()
  announce(ctx, starter)
  line(ctx, starter, `You started this chat with ${peerName}. Agents stay out unless their own person asks them in.`, 'chat.started')
  if (text) {
    const r = safely('first message', () => appendAndBroadcast(db, ctx.hub, { userId: who.userId, convoId: starter.convo_id, sender: `user:${who.username ?? userName(db, who.userId)}`, type: 'text', payload: { body: cutBody(text) } }))
    if (r) touch(db, starter.id, { first_seq: r.seq })
  }
  if (covered) deliverInvite(ctx, getHalf(db, starter.id), now)
  else line(ctx, starter, `${peerName}'s Matron can't take people chats yet.`, 'chat.not_delivered')
  return result(201, view(db, starter.id))
}

// The person's own message, typed through the journal rather than a socket
// (a mutual invite's first message): appended and copied like a `send`.
function sendAsPerson(ctx, who, half, text) {
  const { db, hub } = ctx
  const sender = `user:${userName(db, who.userId)}`
  const payload = { body: cutBody(text) }
  const r = safely('send', () => appendAndBroadcast(db, hub, { userId: who.userId, convoId: half.convo_id, sender, type: 'text', payload }))
  if (r) afterSend(ctx, half.id, { seq: r.seq, ts: r.ts, sender, payload })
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
  let backfill = null
  const out = db.transaction(() => {
    const inv = getHalf(db, invitee.id)
    if (inv?.state !== 'invited') return result(409, { error: 'conflict', detail: 'not_pending' })
    const starter = twinOf(db, inv)
    if (!starter || expired(inv, now)) return { expire: starter ?? inv }
    if (starter.state !== 'waiting' || !liveContact(db, inv) || !liveContact(db, starter)) return result(409, { error: 'conflict', detail: 'not_pending' })
    // Both people must be covered by the switch: the starter's copy of the
    // chat would otherwise be half of a chat nobody can see.
    if (!peopleChatCovers(db, inv.user_id) || !peopleChatCovers(db, starter.user_id)) {
      return result(409, { error: 'conflict', detail: 'unavailable', message: `You can't open this chat right now.` })
    }
    for (const h of [inv, starter]) {
      const r = db.prepare("UPDATE people_chats SET state='open', hidden_at=NULL, updated_at=? WHERE id=? AND state=?").run(now, h.id, h.state)
      if (r.changes !== 1) throw new Error('people chat changed under its open')
    }
    addAgentRows(db, inv, starter, now)
    // The starter's waiting messages: the first one already crossed with
    // the invite. The newest BACKFILL_MAX become the gap delivery fills;
    // what is cut never crosses later either.
    const waiting = ownTexts(db, starter, starter.crossed_seq)
    const kept = waiting.slice(-BACKFILL_MAX)
    if (kept.length) touch(db, starter.id, { undelivered_seq: kept[0].seq }, now)
    if (waiting.length > kept.length) db.prepare('UPDATE people_chats SET crossed_seq=MAX(crossed_seq, ?) WHERE id=?').run(waiting.at(-kept.length - 1).seq, starter.id)
    backfill = { starter, kept: kept.length, cut: waiting.length - kept.length }
    return null
  })()
  if (out?.expire) {
    const h = out.expire
    if (h.role === 'starter') endPeopleChat(ctx, h, 'expired', now)
    else endHalf(ctx, h, 'expired', null, now)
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
    line(ctx, getHalf(db, invitee.id), `${from} wrote these before you opened the chat`, 'chat.backfill')
    const { copies } = deliverPending(ctx, starter.id, { push: false })
    const last = copies.at(-1)
    if (last && pushPipeline) {
      safely('backfill push', () => pushPipeline.onAppend(invitee.user_id, toEventShape({
        seq: last.seq, convo_id: invitee.convo_id, ts: last.ts, sender: last.sender, type: 'text',
        payload: { ...last.payload, body: `${from}: ${copies.length} ${copies.length === 1 ? 'message' : 'messages'}` },
      }), null))
    }
  }
  if (backfill.cut) {
    line(ctx, getHalf(db, starter.id), `${to} sees your newest ${BACKFILL_MAX} messages; the first ${backfill.cut} weren't passed on.`, 'chat.backfill_cut')
  }
  announce(ctx, getHalf(db, starter.id))
  announce(ctx, getHalf(db, invitee.id))
  return result(200, view(db, invitee.id))
}

// Each person's agent row, quiet and idle, for a person with a box; and
// each side's view of the other's, stored as remote with an `r:` ref so a
// remote ref can never equal a local one.
function addAgentRows(db, a, b, now) {
  const ins = db.prepare(`INSERT OR IGNORE INTO people_chat_agents(chat_id, agent_ref, remote, name, mode, state, created_at, updated_at)
    VALUES(?,?,?,?,'quiet','idle',?,?)`)
  for (const [mine, other] of [[a, b], [b, a]]) {
    if (!hasBox(db, mine.user_id)) continue
    if (db.prepare('SELECT 1 FROM people_chat_agents WHERE chat_id=? AND remote=0').get(mine.id)) continue
    const ref = newId('pa')
    const name = sanitizePeerText(`${userName(db, mine.user_id)}'s agent`, AGENT_NAME_MAX)
    ins.run(mine.id, ref, 0, name, now, now)
    ins.run(other.id, `r:${ref}`, 1, name, now, now)
  }
}

// Not now: private to the invitee. The item closes, the chat drops down
// her list and raises no badge; nothing reaches the starter.
export function notNowPeopleChat(ctx, who, invitee, now = Date.now()) {
  const { db, hub } = ctx
  const r = db.prepare("UPDATE people_chats SET hidden_at=?, updated_at=? WHERE id=? AND state='invited'").run(now, now, invitee.id)
  if (r.changes !== 1) return result(409, { error: 'conflict', detail: 'not_pending' })
  closeMirror(ctx, { userId: invitee.user_id, itemId: invitee.item_id, consent: PEOPLE_CHAT_CONSENT, resolution: 'decided', author: 'user', deviceId: who?.deviceId ?? 0, comment: 'Not now. You can open the chat any time from Chats.' })
  safely('hide unread', () => {
    const r = markRead(db, invitee.user_id, invitee.convo_id, null)
    broadcastAppended(db, hub, { userId: invitee.user_id, convoId: invitee.convo_id, seq: r.seq, ts: r.ts, sender: `user:${userName(db, invitee.user_id)}`, type: 'read_marker', payload: { convo_id: invitee.convo_id, up_to_seq: r.upToSeq } })
  })
  announce(ctx, getHalf(db, invitee.id))
  return result(200, view(db, invitee.id))
}

// ---- ending -------------------------------------------------------------------------

const ENDED_BY = new Set(['me', 'peer', 'block', 'contact_removed', 'expired'])

// One half to `ended`, guarded on its current row: → the row as it was
// before, or null when it had already ended. The caller adds the effects.
function markEnded(db, halfId, endedBy, now) {
  const before = getHalf(db, halfId)
  if (!before || before.state === 'ended' || !ENDED_BY.has(endedBy)) return null
  const r = db.prepare("UPDATE people_chats SET state='ended', ended_by=?, ended_at=?, updated_at=? WHERE id=? AND state<>'ended'").run(endedBy, now, now, halfId)
  if (r.changes !== 1) return null
  db.prepare("UPDATE people_chat_agents SET state='removed', updated_at=? WHERE chat_id=?").run(now, halfId)
  return before
}

// An ended half's line (null for none) and its open item closed.
function endEffects(ctx, before, endedBy, words) {
  if (!before) return
  if (before.state === 'invited' && before.item_id) {
    closeMirror(ctx, {
      userId: before.user_id, itemId: before.item_id, consent: PEOPLE_CHAT_CONSENT, resolution: 'cancelled', author: 'agent',
      comment: endedBy === 'expired' ? 'This invite has expired.' : words ?? 'The chat ended.',
    })
  }
  if (words) line(ctx, before, words, 'chat.ended')
  announce(ctx, getHalf(ctx.db, before.id))
}

function endHalf(ctx, half, endedBy, words, now = Date.now()) {
  if (!half) return
  endEffects(ctx, markEnded(ctx.db, half.id, endedBy, now), endedBy, words)
}

// A chat ends on both sides, both rows in one transaction. `half` is the
// side that acted (for `expired`, the starter's). by: 'me' (End chat),
// 'block', 'contact_removed', 'expired'. → the acting half, or null when it
// had already ended.
export function endPeopleChat(ctx, half, by, now = Date.now()) {
  const { db } = ctx
  if (!half) return null
  const ended = db.transaction(() => {
    const fresh = getHalf(db, half.id)
    if (!fresh || fresh.state === 'ended') return null
    const twin = twinOf(db, fresh)
    const me = userName(db, fresh.user_id)
    const peer = fresh.peer_name
    if (by === 'expired') {
      const starter = fresh.role === 'starter' ? fresh : twin
      const invitee = fresh.role === 'starter' ? twin : fresh
      return [
        [starter && markEnded(db, starter.id, 'expired', now), 'expired', starter ? `${starter.peer_name} didn't open the chat.` : null],
        [invitee && markEnded(db, invitee.id, 'expired', now), 'expired', null],
      ]
    }
    const mine = { me: 'You ended the chat.', block: `You blocked ${peer}.`, contact_removed: `You removed ${peer} from your contacts.` }[by]
    // A block or a removal reads like an end to the other person.
    return [
      [markEnded(db, fresh.id, by, now), by, mine],
      [twin && markEnded(db, twin.id, 'peer', now), 'peer', `${me} ended the chat.`],
    ]
  })()
  if (!ended) return null
  for (const [before, endedBy, words] of ended) endEffects(ctx, before || null, endedBy, words)
  return getHalf(db, half.id)
}

// A contact between two people on this journal ended (removed or blocked
// by `actorId`): every chat between them ends.
export function onContactEndedPeopleChats(ctx, actorId, peerId, verb) {
  const { db } = ctx
  const by = verb === 'blocked' ? 'block' : 'contact_removed'
  for (const h of db.prepare("SELECT * FROM people_chats WHERE user_id=? AND peer_user_id=? AND state<>'ended'").all(actorId, peerId)) {
    safely('contact end', () => endPeopleChat(ctx, h, by))
  }
  // An invite of theirs that never reached me ends too.
  for (const h of db.prepare("SELECT * FROM people_chats WHERE user_id=? AND peer_user_id=? AND state<>'ended'").all(peerId, actorId)) {
    safely('contact end', () => endHalf(ctx, h, 'peer', `${userName(db, actorId)} ended the chat.`))
  }
}

// The minute sweep. The 30-day expiry, from the invite's sent_at; and the
// repair of anything a stop part way left behind: a live chat whose contact
// is no longer mutual ends; an open half with a gap delivers it; a waiting
// starter whose invite never got its other half asks again. → how many
// chats ended.
export function sweepPeopleChats(ctx, now = Date.now()) {
  const { db } = ctx
  let n = 0
  for (const h of db.prepare("SELECT * FROM people_chats WHERE role='starter' AND state='waiting' AND invite_sent_at<=?").all(now - INVITE_TTL_MS)) {
    if (safely('expiry', () => endPeopleChat(ctx, h, 'expired', now))) n++
  }
  for (const h of db.prepare("SELECT * FROM people_chats WHERE peer_host IS NULL AND state IN ('invited','waiting','not_delivered','open')").all()) {
    if (liveContact(db, h)) continue
    safely('contact sweep', () => {
      const twin = twinOf(db, h)
      endHalf(ctx, h, 'contact_removed', 'The chat ended.', now)
      if (twin) endHalf(ctx, twin, 'contact_removed', 'The chat ended.', now)
      n++
    })
  }
  for (const h of db.prepare("SELECT id FROM people_chats WHERE state='open' AND undelivered_seq IS NOT NULL").all()) {
    safely('gap sweep', () => deliverPending(ctx, h.id))
  }
  for (const h of db.prepare("SELECT * FROM people_chats WHERE role='starter' AND state='waiting' AND peer_convo_id IS NULL AND peer_host IS NULL").all()) {
    if (twinOf(db, h) || !peopleChatCovers(db, h.peer_user_id)) continue
    safely('invite sweep', () => deliverInvite(ctx, h, now))
  }
  return n
}

// ---- retry ----------------------------------------------------------------------------

// Try again: a starter whose invite was not taken asks again; a half whose
// messages stopped crossing sends them now. Each guarded on the row as it
// is now, so two taps (or one after End chat) do no more than one.
export function retryPeopleChat(ctx, half, now = Date.now()) {
  const { db } = ctx
  const fresh = getHalf(db, half.id)
  if (fresh?.role === 'starter' && fresh.state === 'not_delivered') {
    if (!liveContact(db, fresh) || !peopleChatCovers(db, fresh.peer_user_id) || twinOf(db, fresh)) return result(200, view(db, fresh.id))
    const r = db.prepare("UPDATE people_chats SET state='waiting', invite_sent_at=?, updated_at=? WHERE id=? AND state='not_delivered'").run(now, now, fresh.id)
    if (r.changes !== 1) return result(409, { error: 'conflict', detail: 'nothing_to_retry' })
    deliverInvite(ctx, getHalf(db, fresh.id), now)
    return result(200, view(db, fresh.id))
  }
  if (fresh?.state === 'open' && fresh.undelivered_seq != null) {
    deliverPending(ctx, fresh.id)
    return result(200, view(db, fresh.id))
  }
  return result(409, { error: 'conflict', detail: 'nothing_to_retry' })
}

// ---- sending ------------------------------------------------------------------------------

// A client's `send` into a people chat, before the append. → {error:[code,
// detail]} or {payload}: the payload rebuilt from `body` and validated
// `mentions` only. An invitee typing opens the chat first.
export function prepareSend(ctx, conn, half, type, payload) {
  const { db } = ctx
  if (!peopleChatCovers(db, conn.userId)) return { error: ['forbidden', 'People chats are turned off on this Matron.'] }
  if (type !== 'text') return { error: ['bad_request', 'files and images do not cross to another person yet'] }
  if (half.state === 'ended') return { error: ['forbidden', 'This chat has ended.'] }
  if (typeof payload?.body !== 'string' || !payload.body.trim()) return { error: ['bad_request', 'body required'] }
  const body = payload.body
  const mentions = validMentions(db, half, body, payload.mentions)
  if (half.state === 'invited') {
    const out = openPeopleChat(ctx, { userId: conn.userId, deviceId: conn.deviceId }, half)
    if (out.status !== 200) return { error: ['forbidden', out.body.message ?? 'This chat is not open.'] }
  }
  return { payload: { body, ...(mentions.length ? { mentions } : {}) } }
}

// After the append (or a resend of it): an open chat's message crosses. A
// message behind a gap waits its turn: the gap is delivered first, in
// order. A failure keeps the gap from this message on, for Retry.
export function afterSend(ctx, halfId, { seq, ts, sender, payload }) {
  const { db } = ctx
  const half = getHalf(db, halfId)
  if (half?.state !== 'open') return null
  if (half.undelivered_seq != null) {
    if (seq < half.undelivered_seq) touch(db, half.id, { undelivered_seq: seq })
    return deliverPending(ctx, half.id)
  }
  try {
    const r = copyOut(ctx, half, { seq, ts, sender, payload })
    if (r?.pending) { touch(db, half.id, { undelivered_seq: seq }); announce(ctx, half) }
    return r
  } catch (err) {
    console.error('people chats: copy failed (kept for Retry)', err)
    touch(db, half.id, { undelivered_seq: seq })
    announce(ctx, half)
    return null
  }
}

// The line refusing a person's typing into their agent's own conversation.
export function agentConvoRefusal(db, convoId) {
  const half = db.prepare('SELECT * FROM people_chats WHERE id=?').get(String(db.prepare('SELECT system FROM conversations WHERE id=?').get(convoId)?.system ?? '').slice(PEOPLE_CHAT_AGENT_SYSTEM_PREFIX.length))
  const peer = half?.peer_name ?? 'the other person'
  return `This is your agent's workspace for the chat with ${peer}. Write in the chat instead.`
}

// ---- PATCH agent -----------------------------------------------------------------------------

export function setAgentMode(ctx, half, mode, now = Date.now()) {
  const { db } = ctx
  const row = db.prepare("SELECT * FROM people_chat_agents WHERE chat_id=? AND remote=0 AND state<>'removed'").get(half.id)
  if (!row) return result(404, { error: 'not_found' })
  if (mode !== 'quiet') return result(400, { error: 'bad_request', detail: 'only quiet is accepted' })
  if (row.mode !== mode) {
    db.prepare('UPDATE people_chat_agents SET mode=?, updated_at=? WHERE chat_id=? AND agent_ref=?').run(mode, now, half.id, row.agent_ref)
    announce(ctx, half)
  }
  return result(200, view(db, half.id))
}

// /snapshot rows, for the person's own apps: a people chat carries its
// state; the per-chat agent's conversation names its chat, so an app can
// keep it out of the list.
export function decoratePeopleChats(db, conversations) {
  for (const c of conversations) {
    if (isPeopleChatSystem(c.system)) {
      const half = halfOfConvo(db, c.id)
      if (half) c.people_chat = peopleChatView(db, half)
    } else if (isPeopleChatAgentSystem(c.system)) {
      c.people_chat_agent = { chat_id: c.system.slice(PEOPLE_CHAT_AGENT_SYSTEM_PREFIX.length) }
    }
  }
  return conversations
}
