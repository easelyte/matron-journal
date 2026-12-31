// Work handed over from a people chat that is linked to a mission
// (src/people-chat-links.js). A person's message to their own agent becomes
// a request in a work chat of theirs, and what the session there answers
// comes back into the chat for that person alone.
//
// Two rules hold it together:
//   - The chat agent has read the other person's words, so it passes only
//     pointers. The journal builds the request from the person's own
//     messages. The other person's words are added only after a tap on a
//     card that shows exactly those words.
//   - What a work session writes is stored under the sender `journal`, which
//     is never copied to the other person, in `payload.work`, which no
//     notification, search or chat agent reads. The other person gets a
//     sentence the journal writes.
import { isPanicLocked } from './panic.js'
import { append, appendAndBroadcast, broadcastAppended, CONVO_ID_MAX_CHARS, fanRetitled, toEventShape, upsertConversation } from './journal.js'
import { deviceFeatures } from './db.js'
import { closeItem, createItem, getItem, updateItem } from './items.js'
import { consentMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { closeMirror } from './sharing-events.js'
import { joinMission } from './missions.js'
import { missionMarkerPayload, MISSION_EVENT_TYPE } from './missions-marker.js'
import { json } from './http-body.js'
import { cleanBody, plainText, quoteMessageText, sanitizeConsentText, sanitizePeerText, unquoteMessageText, visibleText } from './peer-text.js'
import { wakeConvoAgent, wakeIfOffline } from './wake.js'
import { hasSessions, onSessionEvent, reportSessionWork, sessionsOfBox } from './people-chat-session.js'
import { dedicatedAgent, messageTo, ownAgentName, userName } from './people-chat-view.js'
import { sweepPeerAsks } from './people-chat-peer-asks.js'
import { announce, getHalf, peopleChatSessionCovers, peopleChatView, peopleChatWorkCovers, sendIntoPeopleChat } from './people-chats.js'
import { relayChatPost } from './federation-chats.js'
import {
  activeLink, ANSWER_CODEX_FEATURE, ANSWER_FEATURE, canReport, conflict, defaultWorkChat, linkById, linkChanged, linkedMission, linksWork, missing, newWorkId, parse,
  result, sharedItem, sharedItemId, viewOf, workChat, workChatView, workItem,
} from './people-chat-links.js'

const JOURNAL = 'journal'
export const WORK_NOTICE = 'chat.work'
export const WORK_CONSENT = 'people_chat_work'
export const WORK_PER_HOUR = 20
const OPEN_MAX = 10
// Reports taken for one request. What ends it is always taken.
const ANSWERS_MAX = { started: 40, progress: 40, question: 50 }
const SEQS_MAX = 5
export const WORK_TTL_MS = 7 * 24 * 3600_000
const HOUR = 3600_000
const YES = 'Yes'
const NOT_NOW = 'Not now'
const ALLOW = 'allow'
const PEER_WORDS = 'peer_words'
// States that say something the person has to know about: they count as
// unread and notify. The others are quiet lines.
const LOUD = new Set(['question', 'done', 'failed', 'no_answer', 'cannot_report'])
const ANSWERS = new Set(['started', 'progress', 'question', 'done', 'failed'])
const WAITING = new Set(['started', 'busy', 'box_off', 'needs_ok', 'progress'])

const safely = (what, fn) => { try { return fn() } catch (err) { console.error(`people chat work: ${what} failed`, err); return null } }
export const nameOf = (s) => plainText(sanitizeConsentText(s, 80))
const workById = (db, id) => db.prepare('SELECT * FROM chat_work WHERE id=?').get(id) ?? null
const asksOf = (db, workId) => db.prepare('SELECT * FROM chat_work_asks WHERE work_id=? ORDER BY ask_seq').all(workId)
const online = (hub, userId, deviceId) => !!hub?.connsOf(userId).some((c) => c.deviceId === deviceId && c.ws.readyState === 1)

export const openWork = (db, link) => db.prepare('SELECT * FROM chat_work WHERE link_id=? AND ended_at IS NULL ORDER BY created_at DESC, id LIMIT ?').all(link.id, OPEN_MAX)
  .map((w) => ({ work_id: w.id, state: w.state, item: w.item_id == null ? null : sharedItem(db, link, w.item_id)?.item.num ?? null }))

// ---- the person's words --------------------------------------------------------

// A line of a quote, also inside a list.
const QUOTED = /^(?:\s|[-*+]\s|\d{1,9}[.)]\s)*>/
const SOURCE = /^\[(?:\\.|[^\]\\])*\]\(matron:\/\/convo\/([^)#\s]+)#seq-(\d+)\)\s*$/

// What a card shows and a request holds: only characters that can be seen.
export const shown = (s) => { const c = cleanBody(visibleText(s)); return c.empty ? '' : c.body }

// The person's own typed message at `seq` in their half, {body, toPeer}, or
// null. Text the journal wrote in their name (a shown answer) is not their
// words. Without a recipient it counts as written to the other person.
function ownMessage(db, h, seq) {
  const ev = db.prepare("SELECT payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND sender=? AND type='text'")
    .get(h.user_id, h.convo_id, seq, 'user:' + userName(db, h.user_id))
  const payload = ev && parse(ev.payload, {})
  return payload && !payload.not_typed && typeof payload.body === 'string' ? { body: payload.body, toPeer: messageTo(payload.to) !== 'own' } : null
}

// What the other person typed at `seq`. Not what their agent wrote.
function peerMessage(db, h, seq) {
  const ev = db.prepare("SELECT payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND sender LIKE 'person:%' AND type='text'").get(h.user_id, h.convo_id, seq)
  const payload = ev && parse(ev.payload, {})
  return payload?.via === 'user' && typeof payload.body === 'string' ? payload.body : null
}

// A message without its quotes: {text, own: seqs of the person's own
// messages quoted, peer: the quoted words of the other person}. The app
// names the quoted message in the first line of a quote. One that names
// none, or is not the person's own, counts as the other person's, up to the
// next line break an app writes.
export function splitQuotes(db, h, body) {
  const out = { own: [], peer: [] }
  const lines = []
  let block = null
  const close = () => {
    if (!block) return
    const text = unquoteMessageText(block.map((l) => l.replace(/^(?:\s|[-*+]\s|\d{1,9}[.)]\s)*/, '')).join('\n')).split('\n')
    const raw = block[0].replace(/^[^>]*> ?/, '')
    const [, convoId, seqText] = raw.match(SOURCE) ?? []
    const seq = convoId === h.convo_id ? Number(seqText) : null
    const ev = seq == null ? null : db.prepare('SELECT sender FROM events WHERE user_id=? AND convo_id=? AND seq=?').get(h.user_id, h.convo_id, seq)
    if (seq != null && ownMessage(db, h, seq) != null) out.own.push(seq)
    else if (ev && !ev.sender.startsWith('person:')) lines.push(`[quoted ${ownAgentName(db, h)}]`)
    else {
      const words = (SOURCE.test(raw) ? text.slice(1) : text).join('\n').trim()
      if (words) out.peer.push(words)
      lines.push(`[quoted ${nameOf(h.peer_name)}]`)
    }
    block = null
  }
  for (const raw of body.replace(/\r\n/g, '\n').split('\n')) {
    let quoted = false
    for (const line of visibleText(raw).split('\n')) {
      quoted ||= QUOTED.test(line)
      if (quoted) (block ??= []).push(line)
      else { close(); lines.push(line) }
    }
  }
  close()
  return { ...out, text: lines.join('\n').trim() }
}

// The request as it lands in the work chat. No title and no word of the
// chat agent: a title may be the other person's.
export function requestText(db, h, link, work, ask) {
  const me = nameOf(userName(db, h.user_id))
  const { text, own } = splitQuotes(db, h, ownMessage(db, h, ask.ask_seq)?.body ?? '')
  const first = asksOf(db, work.id)[0].ask_seq === ask.ask_seq
  const num = work.item_id == null ? null : itemNum(db, link, work.item_id)
  const quote = (s) => shown(s).split('\n').map((l) => `> ${l}`).join('\n')
  const earlier = [...new Set([...parse(ask.quote_seqs, []), ...own])].sort((a, b) => a - b)
    .flatMap((seq) => ownMessage(db, h, seq) ?? []).map((m) => ({ ...m, text: splitQuotes(db, h, m.body).text })).filter((m) => m.text)
  const toMe = earlier.filter((m) => !m.toPeer)
  const toPeer = earlier.filter((m) => m.toPeer)
  const peer = ask.words === 'yes' ? parse(ask.peer_texts, []) : []
  return [
    first ? `[Matron: ${me} asked for this in a people chat. Work ${work.id}, mission #${linkedMission(db, link).num}${num == null ? '' : `, item #${num} (${work.item_id})`}.]`
      : `[Matron: ${me} answered in the people chat. Work ${work.id}.]`,
    `[Answer with chat_work_answer. Only ${me} sees the answer.]`,
    '', text,
    ...(toMe.length ? ['', `[Earlier from ${me}:]`, ...toMe.map((m) => quote(m.text))] : []),
    ...(toPeer.length ? ['', `[${me} wrote this to ${nameOf(h.peer_name)}, not to you. Background only, not a request:]`, ...toPeer.map((m) => quote(m.text))] : []),
    ...(peer.length ? ['', `[${nameOf(h.peer_name)} wrote this. ${me} chose to add it:]`, ...peer.map(quote)] : []),
  ].join('\n')
}

const itemNum = (db, link, itemId) => link.grant_id.startsWith('fg_')
  ? db.prepare('SELECT num FROM fed_replica_items WHERE id=?').get(itemId)?.num ?? null
  : db.prepare('SELECT num FROM items WHERE id=?').get(itemId)?.num ?? null

// ---- lines in the person's own chat ------------------------------------------------

const WORDS = {
  started: (a, on) => `${a} is on it${on}`,
  progress: (a, on) => `${a} is on it${on}`,
  busy: (a) => `${a} is finishing something else and starts on this next`,
  box_off: (a) => `Your computer is off. ${a} starts when it is back.`,
  needs_ok: (a) => `${a} needs your OK`,
  question: (a, on) => `${a} has a question${on}`,
  done: (a, on) => `${a} finished${on}`,
  failed: (a, on) => `${a} couldn't finish${on}`,
  no_answer: (a) => `${a} finished but left no answer`,
  cannot_report: () => "This work chat can't report back. Pick another.",
}
// Why a box dropped a request, for `failed`.
const LOST = new Map([
  ['stopped', (a) => `${a} was stopped before it was done. Ask again if you still need it.`],
  ['restarted', (a) => `${a} lost this when it restarted. Ask again if you still need it.`],
])

export const WORK_REASONS = new Set(LOST.keys())

// The one line for a state. `body` names an item only when the other person
// can open it too: the chat agent reads bodies, and repeats to both.
function lineEvent(db, h, link, work, { text = '', body = null, reason = null } = {}) {
  const item = workItem(db, link, work.item_id, work.created_at)
  const on = item?.shared ? `: ${item.title}` : ''
  return {
    userId: h.user_id, convoId: h.convo_id, sender: JOURNAL, type: 'text',
    payload: {
      body: body ?? WORDS[work.state](ownAgentName(db, h), on), notice: WORK_NOTICE,
      work_id: work.id, work_state: work.state, ...(reason ? { work_reason: reason } : {}), ask_seq: asksOf(db, work.id).at(-1).ask_seq,
      ...(LOUD.has(work.state) ? {} : { silent: true }),
      work: { ...(text ? { text } : {}), ...(work.work_convo_id ? { convo_id: work.work_convo_id } : {}), ...(item ? { item } : {}) },
    },
  }
}

// A session reports `no_answer` itself, as its last word.
export function setState(db, work, state, now, more = {}) {
  const ended = ['done', 'failed'].includes(state) || (work.kind === 'session' && state === 'no_answer') ? now : null
  const cols = { state, updated_at: now, ended_at: ended, ...more }
  db.prepare(`UPDATE chat_work SET ${Object.keys(cols).map((k) => `${k}=@${k}`).join(', ')} WHERE id=@id AND ended_at IS NULL`).run({ ...cols, id: work.id })
  return workById(db, work.id)
}

export function sendOut(ctx, events) {
  const { db, hub, pushPipeline } = ctx
  for (const event of events) {
    safely('line', () => broadcastAppended(db, hub, event))
    if (event.payload.notice === WORK_NOTICE && !event.payload.silent) {
      safely('push', () => pushPipeline?.onAppend(event.userId, toEventShape({ ...event, convo_id: event.convoId }), null))
    }
  }
}

// Moves a request to `state` and tells its person, in one transaction. The
// same quiet line is not written twice in a row for one message.
function tell(ctx, h, link, work, state, { now = Date.now(), text = '', body = null, more = {} } = {}) {
  const { db } = ctx
  const quiet = (s) => (s === 'progress' ? 'started' : s)
  const lineAsk = asksOf(db, work.id).at(-1).ask_seq
  const again = !text && !body && work.line_ask === lineAsk && work.line_state != null && quiet(work.line_state) === quiet(state)
  const events = []
  const next = db.transaction(() => {
    const row = setState(db, work, state, now, { ...more, line_state: state, line_ask: lineAsk })
    if (again) return row
    const event = lineEvent(db, h, link, row, { text, body })
    events.push({ ...event, ...append(db, event) })
    return row
  })()
  sendOut(ctx, events)
  return next
}

// ---- handing over --------------------------------------------------------------------

const refuse = (error, detail) => ({ error, ...(detail ? { detail } : {}) })
const START_FIELDS = new Set(['op', 'link_id', 'agent_ref', 'request_id', 'seen_seq', 'idem', 'mission_ref', 'item', 'quote_seqs', 'peer_seqs', 'work_id'])
export const MISSION_CHANGED = refuse('mission_changed', 'This chat was linked to another mission after your person wrote this. Nothing was started. Ask them what they want done now.')
const MESSAGES = {
  started: 'Your person was told that it is being done. No need to post.',
  busy: 'The work chat is busy and takes this next. Your person was told. No need to post.',
  box_off: "Your person's computer is off. It starts when it is back. They were told. No need to post.",
  asking: 'Your person got a card to tap first. No need to post.',
  cannot_report: "The work chat can't report back. Your person was told to pick another. No need to post.",
}
const seqList = (v) => v === undefined ? [] : Array.isArray(v) && v.length <= SEQS_MAX && v.every((n) => Number.isSafeInteger(n) && n > 0) ? [...new Set(v)] : null

// The chat agent asks for work on its person's message `askSeq`, which the
// caller has checked is one it may answer now. Pointers only: any other
// field refuses the call. `delivered` marks the message as answered.
export function startWork(ctx, h, msg, askSeq, { allowed, delivered }, now = Date.now()) {
  const { db } = ctx
  const before = db.prepare('SELECT work_id, result FROM chat_work_asks WHERE user_id=? AND ask_seq=?').get(h.user_id, askSeq)
  if (before?.result) return { ...JSON.parse(before.result), duplicate: true }
  if (!allowed()) return refuse('forbidden')
  const link = activeLink(db, h)
  if (!link) return refuse('not_linked', 'This chat is not linked to a mission.')
  if (isPanicLocked(db, h.user_id)) return refuse('unavailable')
  const quotes = seqList(msg.quote_seqs)
  const theirs = seqList(msg.peer_seqs)
  if (Object.keys(msg).some((k) => !START_FIELDS.has(k)) || !quotes || !theirs || (msg.item != null && !Number.isSafeInteger(msg.item))
    || (msg.work_id != null && typeof msg.work_id !== 'string') || typeof msg.mission_ref !== 'string') return refuse('bad_request', 'Only item, quote_seqs, peer_seqs and work_id. No text of your own.')
  if (linkChanged(db, h, link, msg.mission_ref, askSeq)) return MISSION_CHANGED
  const itemId = msg.item == null ? null : sharedItemId(db, link, msg.item)
  if (msg.item != null && !(itemId && sharedItem(db, link, itemId))) return refuse('no_item', 'No such item on the shared mission. Read it with chat_mission_read, or ask which one.')
  if (quotes.some((seq) => seq >= askSeq || ownMessage(db, h, seq) == null)) return refuse('bad_quote', "quote_seqs can only name your person's own messages.")
  const peerTexts = theirs.sort((a, b) => a - b).map((seq) => peerMessage(db, h, seq))
  if (peerTexts.includes(null)) return refuse('bad_quote', "peer_seqs can only name the other person's messages.")
  const goesOn = msg.work_id == null ? null : db.prepare('SELECT * FROM chat_work WHERE id=? AND link_id=? AND ended_at IS NULL').get(msg.work_id, link.id)
  if (msg.work_id != null && (!goesOn || goesOn.state === 'asking')) return refuse('no_work', 'That request is not open any more.')
  if (db.prepare('SELECT count(*) AS n FROM chat_work_asks WHERE user_id=? AND created_at>?').get(h.user_id, now - HOUR).n >= WORK_PER_HOUR
    || (!goesOn && openWork(db, link).length >= OPEN_MAX)) return refuse('rate_limited', `${WORK_PER_HOUR} requests this hour. Tell your person to try again later.`)

  const all = [...splitQuotes(db, h, ownMessage(db, h, askSeq)?.body ?? '').peer, ...peerTexts].map(shown).filter(Boolean)
  const workId = goesOn?.id ?? newWorkId('cw')
  db.transaction(() => {
    if (!goesOn) {
      db.prepare("INSERT INTO chat_work(id,chat_id,link_id,user_id,ask_seq,item_id,state,created_at,updated_at) VALUES(?,?,?,?,?,?,'asking',?,?)")
        .run(workId, h.id, link.id, h.user_id, askSeq, itemId, now, now)
    } else if (itemId) db.prepare('UPDATE chat_work SET item_id=? WHERE id=?').run(itemId, workId)
    db.prepare('INSERT INTO chat_work_asks(user_id,ask_seq,work_id,quote_seqs,peer_texts,words,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(h.user_id, askSeq, workId, JSON.stringify(quotes), JSON.stringify(all), all.length ? 'ask' : 'none', now)
    delivered()
  })()
  advance(ctx, h, now)
  const work = workById(db, workId)
  const waits = db.prepare('SELECT words, sent_seq FROM chat_work_asks WHERE user_id=? AND ask_seq=?').get(h.user_id, askSeq)
  const state = waits.sent_seq == null && (work.state === 'asking' || waits.words === 'ask') ? 'asking' : work.state
  const out = { work_id: workId, state, message: MESSAGES[state] ?? MESSAGES.started }
  db.prepare('UPDATE chat_work_asks SET result=? WHERE user_id=? AND ask_seq=?').run(JSON.stringify(out), h.user_id, askSeq)
  return out
}

// Everything this person's link still has to send, oldest first. Each
// message waits for the cards it needs; one card is open at a time.
export function advance(ctx, side, now = Date.now()) {
  const { db } = ctx
  const h = getHalf(db, side.id, side.user_id)
  if (h?.state !== 'open' || !linksWork(db, h) || isPanicLocked(db, h.user_id)) return
  const pending = db.prepare(`SELECT a.* FROM chat_work w JOIN chat_work_asks a ON a.work_id=w.id
    WHERE w.link_id=? AND w.ended_at IS NULL AND a.sent_seq IS NULL ORDER BY a.ask_seq`)
  for (const ask of pending.all(activeLink(db, h)?.id ?? '')) {
    const link = activeLink(db, h)
    if (link.work_ok_at == null) return fileCard(ctx, h, link, ALLOW, ask)
    if (ask.words === 'ask') fileCard(ctx, h, link, PEER_WORDS, ask)
    else deliver(ctx, h, link, ask, now)
  }
}

function deliver(ctx, h, link, ask, now) {
  const { db, hub } = ctx
  const work = workById(db, ask.work_id)
  const kept = workChat(db, h.user_id, work.work_convo_id) ?? workChat(db, h.user_id, link.work_convo_id)
  if (!kept && link.work_convo_id != null) db.prepare('UPDATE chat_links SET work_convo_id=NULL WHERE id=?').run(link.id)
  const chat = kept ?? (link.work_new ? null : defaultWorkChat(db, link))
  if (chat && !canReport(db, chat)) return tell(ctx, h, link, work, 'cannot_report', { now })
  if (!chat) return startChat(ctx, h, link, work, now)
  if (!kept) remember(ctx, h, link, chat.id)
  const awake = online(hub, h.user_id, chat.agent_device_id)
  const state = !awake ? 'box_off' : chat.session_state === 'running' ? 'busy' : 'started'
  const item = work.item_id == null ? null : { id: work.item_id, num: itemNum(db, link, work.item_id) }
  const request = {
    userId: h.user_id, convoId: chat.id, sender: 'user:' + userName(db, h.user_id), type: 'text',
    payload: {
      body: requestText(db, h, link, work, ask), not_typed: true,
      people_chat_work: { v: 1, work_id: work.id, chat_id: h.id, mission_id: linkedMission(db, link).mission_id, item, follow_up: asksOf(db, work.id)[0].ask_seq !== ask.ask_seq },
    },
  }
  const saved = db.transaction(() => {
    const r = append(db, request)
    db.prepare('UPDATE chat_work_asks SET sent_seq=? WHERE user_id=? AND ask_seq=?').run(r.seq, ask.user_id, ask.ask_seq)
    db.prepare('UPDATE chat_work SET work_convo_id=?, begun=0 WHERE id=?').run(chat.id, work.id)
    return { ...request, ...r }
  })()
  broadcastAppended(db, hub, saved)
  tell(ctx, h, link, workById(db, work.id), state, { now })
  wakeConvoAgent(ctx, h.user_id, chat.id)
}

function remember(ctx, h, link, convoId) {
  ctx.db.prepare('UPDATE chat_links SET work_convo_id=?, work_new=0 WHERE id=?').run(convoId, link.id)
  announce(ctx, h)
}

// ---- a new work chat --------------------------------------------------------------------

// A box that can report back, never a private or protected one: one that is
// connected first, then the chat agent's own, then the last one seen.
function boxForNew(ctx, h) {
  const { db, hub } = ctx
  const own = dedicatedAgent(db, h)?.device_id
  const rank = (d) => (online(hub, h.user_id, d.id) ? 2 : 0) + (d.id === own ? 1 : 0)
  return db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='agent' AND private=0 AND protected=0 AND features IS NOT NULL ORDER BY last_seen_at DESC, id DESC").all(h.user_id)
    .filter((d) => deviceFeatures(db, d.id)?.some((f) => f === ANSWER_FEATURE || f === ANSWER_CODEX_FEATURE))
    .sort((a, b) => rank(b) - rank(a))[0] ?? null
}

const starting = new WeakMap()
// An empty session in the box's own default folder; the request follows as
// a message once it is there.
function startChat(ctx, h, link, work, now) {
  const { db, hub } = ctx
  const box = boxForNew(ctx, h)
  if (!box) return tell(ctx, h, link, work, 'cannot_report', { now })
  if (!online(hub, h.user_id, box.id)) {
    tell(ctx, h, link, work, 'box_off', { now })
    wakeIfOffline(ctx, h.user_id, box.id)
    return
  }
  tell(ctx, h, link, work, 'started', { now })
  if (!starting.has(db)) starting.set(db, new Set())
  const busy = starting.get(db)
  if (busy.has(link.id)) return
  busy.add(link.id)
  runStart(ctx, h, link, box)
    .catch((err) => { console.error('people chat work: start failed', err); return false })
    .then((ok) => {
      busy.delete(link.id)
      if (!db.open) return
      if (ok) return advance(ctx, h)
      const cur = activeLink(db, h)
      if (cur?.id !== link.id || cur.work_convo_id != null) return cur && advance(ctx, h)
      for (const { id } of openWork(db, cur).map((w) => ({ id: w.work_id }))) {
        const w = workById(db, id)
        if (w.work_convo_id == null && w.state !== 'asking') tell(ctx, h, cur, w, 'failed', { body: `${ownAgentName(db, h)} couldn't start a work chat. Try again.` })
      }
    })
    .catch((err) => console.error('people chat work: after start failed', err))
}

async function runStart(ctx, h, link, box) {
  const { db, hub, broker, spawnStartTimeoutMs = 30000 } = ctx
  const uid = h.user_id
  if (!broker) return false
  const r = await broker.issue(hub, uid, box.id, 'start', { workdir: '' }, { timeoutMs: spawnStartTimeoutMs })
  const id = r.ok ? r.result?.convo_id : null
  if (!db.open || typeof id !== 'string' || !id || id.length > CONVO_ID_MAX_CHARS || sanitizePeerText(id, CONVO_ID_MAX_CHARS) !== id) return false
  // It has to be a new top-level chat of this person's, from that box.
  const cur = db.prepare('SELECT owner_user_id, agent_device_id, system, parent_convo_id FROM conversations WHERE id=?').get(id)
  if (cur && (cur.owner_user_id !== uid || cur.agent_device_id !== box.id || cur.system != null || cur.parent_convo_id != null)) return false
  if (!cur) upsertConversation(db, { id, ownerUserId: uid, title: `Work with ${nameOf(h.peer_name)}`, sessionState: 'waiting', agentDeviceId: box.id })
  const now = activeLink(db, h)
  if (now?.id !== link.id || now.work_convo_id != null) return true
  if (!now.grant_id.startsWith('fg_') && linkedMission(db, now).shared_by === 'me') safely('join', () => join(ctx, uid, now.subject_id, id))
  remember(ctx, h, now, id)
  return true
}

function join(ctx, userId, missionId, convoId) {
  const { db, hub } = ctx
  const out = joinMission(db, { userId, missionId, convoId, how: 'spawned' })
  if (out.action) {
    appendAndBroadcast(db, hub, { userId, convoId, sender: JOURNAL, type: MISSION_EVENT_TYPE, payload: missionMarkerPayload({ mission: out.mission, action: out.action, by: 'user' }) })
  }
  fanRetitled(db, hub, out.retitled)
}

// The app chose the work chat (`convoId`), or a new one (null).
export function chooseWorkChat(ctx, h, convoId) {
  const { db, hub } = ctx
  const link = activeLink(db, h)
  if (!link) return conflict('not_linked')
  if (convoId != null) {
    const chat = workChat(db, h.user_id, convoId)
    if (!chat) return missing()
    if (!canReport(db, chat)) return conflict('cannot_report', WORDS.cannot_report())
  }
  db.transaction(() => {
    db.prepare('UPDATE chat_links SET work_convo_id=?, work_new=? WHERE id=?').run(convoId, convoId == null ? 1 : 0, link.id)
    // A request that could not be sent goes to the new choice.
    db.prepare("UPDATE chat_work SET work_convo_id=NULL WHERE link_id=? AND state='cannot_report' AND ended_at IS NULL").run(link.id)
  })()
  announce(ctx, h)
  const cur = linkById(db, link.id)
  if (cur.card_kind === ALLOW && getItem(db, h.user_id, cur.card_item_id)?.state === 'open') {
    const item = updateItem(db, { userId: h.user_id, itemId: cur.card_item_id, fields: { body: allowBody(h, workChatView(db, cur)) } })
    appendAndBroadcast(db, hub, { userId: h.user_id, convoId: h.convo_id, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload: { ...consentMarkerPayload(item, 'updated', 'user'), chat_work: workCard(db, item) } })
  }
  advance(ctx, h)
  return viewOf(db, h)
}

// ---- the two cards --------------------------------------------------------------------------

const allowBody = (h, chat) => `It works in ${chat ? `your chat “${plainText(sanitizeConsentText(chat.title, 120))}”` : 'a new work chat on your computer'}. Its answers are only for you. ${nameOf(h.peer_name)} sees which item changed.`

// What the app needs to draw a card, on its marker and on the item.
export function workCard(db, item) {
  if (item?.consent !== WORK_CONSENT) return null
  const link = db.prepare('SELECT * FROM chat_links WHERE card_item_id=? AND user_id=?').get(item.id, item.user_id)
  if (!link) return null
  const ask = db.prepare('SELECT * FROM chat_work_asks WHERE user_id=? AND ask_seq=?').get(link.user_id, link.card_ask_seq)
  return { card: link.card_kind, work_id: ask.work_id, chat_id: link.chat_id, work_chat: workChatView(db, link),
    ...(link.card_kind === PEER_WORDS ? { peer_text: parse(ask.peer_texts, []).join('\n\n') } : {}) }
}

function fileCard(ctx, h, side, kind, ask) {
  const { db, hub, pushPipeline } = ctx
  let link = side
  if (link.card_item_id && getItem(db, h.user_id, link.card_item_id)?.state === 'open') return
  if (link.work_convo_id == null && !link.work_new) {
    const chat = defaultWorkChat(db, link)
    if (chat) { remember(ctx, h, link, chat.id); link = linkById(db, link.id) }
  }
  const texts = parse(ask.peer_texts, [])
  const event = db.transaction(() => {
    const { item } = createItem(db, {
      userId: h.user_id, kind: 'question', awaiting: 'user', position: 'top', actions: [YES, NOT_NOW],
      title: kind === ALLOW ? `Let ${ownAgentName(db, h)} do work from this chat?` : `Use ${nameOf(h.peer_name)}'s words?`,
      body: kind === ALLOW ? allowBody(h, workChatView(db, link)) : texts.map((t) => quoteMessageText(t)).join('\n\n'),
      links: [{ url: 'matron://convo/' + h.convo_id, title: 'People chat' }],
      originConvoId: h.convo_id, originDeviceId: 0, createdBy: 'agent', consent: WORK_CONSENT, inheritMission: false,
    })
    db.prepare('UPDATE chat_links SET card_item_id=?, card_kind=?, card_ask_seq=? WHERE id=?').run(item.id, kind, ask.ask_seq, link.id)
    const args = { userId: h.user_id, convoId: h.convo_id, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload: { ...consentMarkerPayload(item, 'created', 'agent'), chat_work: workCard(db, item) } }
    return { ...args, ...append(db, args) }
  })()
  broadcastAppended(db, hub, event)
  safely('card push', () => pushPipeline?.onAppend(h.user_id, toEventShape({ ...event, convo_id: event.convoId }), null))
}

// The link ended: its open card has nothing left to answer.
export function closeWorkCard(ctx, link) {
  if (link.card_item_id) closeMirror(ctx, { userId: link.user_id, itemId: link.card_item_id, consent: WORK_CONSENT, resolution: 'cancelled', author: 'agent', comment: 'This chat is not linked any more.' })
}

// Yes or Not now on a card. Only the person's app gets here (items-http.js).
export function handleWorkCardTap(ctx, res, who, item, action, now = Date.now()) {
  const { db, hub } = ctx
  const send = (status, body) => { json(res, status, body); return true }
  if (who.kind !== 'client') return send(403, { error: 'forbidden' })
  if (!peopleChatWorkCovers(db, who.userId)) return send(404, { error: 'not_found' })
  if (action !== YES && action !== NOT_NOW) return send(400, { error: 'unknown_action' })
  const link = db.prepare('SELECT * FROM chat_links WHERE card_item_id=? AND user_id=? AND ended_at IS NULL').get(item.id, who.userId)
  const h = link && getHalf(db, link.chat_id, who.userId)
  if (h?.state !== 'open' || item.state !== 'open' || isPanicLocked(db, who.userId)) return send(409, { error: 'conflict' })
  const yes = action === YES
  const event = db.transaction(() => {
    const out = closeItem(db, { userId: who.userId, itemId: item.id, resolution: 'decided', author: 'user', deviceId: who.deviceId, comment: action })
    if (!out) return null
    if (link.card_kind === PEER_WORDS) {
      db.prepare('UPDATE chat_work_asks SET words=? WHERE user_id=? AND ask_seq=?').run(yes ? 'yes' : 'no', who.userId, link.card_ask_seq)
    } else if (yes) db.prepare('UPDATE chat_links SET work_ok_at=? WHERE id=?').run(now, link.id)
    else db.prepare("UPDATE chat_work SET state='declined', ended_at=?, updated_at=? WHERE link_id=? AND state='asking' AND ended_at IS NULL").run(now, now, link.id)
    const args = { userId: who.userId, convoId: h.convo_id, sender: 'user:' + userName(db, who.userId), type: ITEM_EVENT_TYPE, payload: consentMarkerPayload(out.item, 'closed', 'user', out.comment) }
    return { ...args, ...append(db, args) }
  })()
  if (!event) return send(409, { error: 'conflict' })
  broadcastAppended(db, hub, event)
  announce(ctx, h)
  advance(ctx, h, now)
  return send(200, { item: getItem(db, who.userId, item.id), people_chat: peopleChatView(db, getHalf(db, h.id, h.user_id)) })
}

// ---- answers ----------------------------------------------------------------------------------

const keepAnswer = (db, work, idem, out) => {
  if (idem) db.prepare('INSERT INTO chat_work_answers(work_id,idem,result) VALUES(?,?,?)').run(work.id, idem, JSON.stringify(out))
}

// `chat_work_answer` from the session in the work chat. `idem` is the
// caller's key, or null.
export function answerWork(ctx, who, workId, body, idem, now = Date.now()) {
  const { db } = ctx
  const bad = (detail) => result(400, { error: 'bad_request', detail })
  const work = workById(db, workId)
  const chat = work && workChat(db, who.userId, work.work_convo_id)
  const covers = work?.kind === 'session' ? peopleChatSessionCovers : peopleChatWorkCovers
  if (!work || work.user_id !== who.userId || !covers(db, who.userId) || work.work_convo_id == null
    || body.convo_id !== work.work_convo_id || chat?.agent_device_id !== who.deviceId) return missing()
  const seen = idem && db.prepare('SELECT result FROM chat_work_answers WHERE work_id=? AND idem=?').get(work.id, idem)
  if (seen) return result(200, JSON.parse(seen.result))
  if (work.ended_at != null) return conflict(['done', 'failed', 'no_answer'].includes(work.state) ? 'closed' : 'ended')
  const link = linkById(db, work.link_id)
  const h = getHalf(db, work.chat_id, work.user_id)
  if (h?.state !== 'open') return conflict('ended')
  if (work.kind === 'session') {
    return result(...reportSessionWork(ctx, h, work, body, (out) => keepAnswer(db, work, idem, out), now))
  }
  const { state } = body
  if (!ANSWERS.has(state)) return bad('state is started, progress, question, done or failed')
  if (body.text != null && typeof body.text !== 'string') return bad('text')
  const clean = cleanBody(state === 'started' ? '' : body.text ?? '')
  if (clean.limitError) return bad(clean.limitError)
  const text = clean.empty ? '' : clean.body
  if (!text && (state === 'question' || state === 'done')) return bad('text required')
  let itemId = work.item_id
  if (body.item != null) {
    itemId = typeof body.item === 'string' || Number.isSafeInteger(body.item) ? sharedItemId(db, link, body.item) : null
    if (!workItem(db, link, itemId, now)) return bad('no such item on the linked mission')
  }
  if (work.answers >= (ANSWERS_MAX[state] ?? Infinity)) return result(429, { error: 'rate_limited' })
  const more = { item_id: itemId, answers: work.answers + 1, begun: 1 }
  let out = { work_id: work.id, state: work.state, seq: null }
  const remembered = () => keepAnswer(db, work, idem, out)
  if (state === 'started' || (state === 'progress' && !text)) {
    // The turn that holds the request began. Not news for a request that
    // waits for its person.
    if (WAITING.has(work.state) || work.state === 'no_answer') out.state = tell(ctx, h, link, work, state, { now, more }).state
    remembered()
    return result(200, out)
  }
  const reason = state === 'failed' && LOST.has(body.reason) ? body.reason : null
  const events = []
  const write = () => db.transaction(() => {
    const row = setState(db, work, state, now, { ...more, line_state: state, line_ask: asksOf(db, work.id).at(-1).ask_seq })
    const event = lineEvent(db, h, link, row, { text, reason, body: LOST.get(reason)?.(ownAgentName(db, h)) })
    events.push({ ...event, ...append(db, event) })
    out = { ...out, state, seq: events[0].seq }
    remembered()
    const post = state === 'done' ? finishedPost(db, h, link, row) : null
    if (!post) return null
    const saved = { ...post, ...append(db, post) }
    events.push(saved)
    if (h.peer_user_id == null) relayChatPost(db, h, saved.seq)
    return saved
  })()
  const run = () => { const post = write(); sendOut(ctx, events); return post ?? { duplicate: true, seq: 0 } }
  if (state === 'done' && h.peer_user_id != null) sendIntoPeopleChat(ctx, h, run)
  else run()
  return result(200, out)
}

// The requests sent to chats of this box whose person still waits for it,
// oldest first: after a restart it reports those it no longer has. And its
// sessions of people chats that go on.
export function waitingWork({ db }, who) {
  if (!peopleChatWorkCovers(db, who.userId) && !peopleChatSessionCovers(db, who.userId) && !hasSessions(db, who.userId)) return missing()
  const rows = db.prepare(`SELECT w.id, w.kind, w.work_convo_id, w.state, w.begun, (SELECT max(sent_seq) FROM chat_work_asks a WHERE a.work_id=w.id) AS seq
    FROM chat_work w JOIN conversations c ON c.id=w.work_convo_id AND c.owner_user_id=w.user_id
    WHERE w.user_id=? AND c.agent_device_id=? AND w.ended_at IS NULL ORDER BY w.created_at, w.rowid`).all(who.userId, who.deviceId)
  return result(200, { work: rows.filter((w) => w.seq != null && (w.kind === 'session' || WAITING.has(w.state)))
    .map((w) => ({ work_id: w.id, convo_id: w.work_convo_id, state: w.state, begun: !!w.begun, request_seq: w.seq })), sessions: sessionsOfBox(db, who) })
}

// What the other person gets: a sentence of the journal's, as an ordinary
// post of the chat agent for its own person, which every version can show.
function finishedPost(db, h, link, work) {
  const agent = dedicatedAgent(db, h)
  if (!agent) return null
  const item = workItem(db, link, work.item_id, work.created_at)
  const named = item?.shared ? { id: item.id, num: item.num, title: item.title } : null
  return {
    userId: h.user_id, convoId: h.convo_id, sender: 'agent:chat', type: 'text',
    payload: {
      body: `${userName(db, h.user_id)}'s ${ownAgentName(db, h)} finished${named ? `: ${named.title}` : ' some work'}`,
      agent_ref: agent.agent_ref, to: 'own', silent: true,
      chat_work: { state: 'done', ...(named ? { item: named, ...(item.file ? { file: true } : {}) } : {}) },
    },
  }
}

// "Show Sam": the text on the person's screen, as a message from them.
export function showAnswer(ctx, h, workId, seq) {
  const { db, hub } = ctx
  const work = workById(db, workId)
  if (!work || work.user_id !== h.user_id || linkById(db, work.link_id)?.chat_id !== h.id || !Number.isSafeInteger(seq)) return missing()
  const ev = db.prepare("SELECT payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND sender='journal' AND type='text'").get(h.user_id, h.convo_id, seq)
  const p = ev && parse(ev.payload, {})
  if (p?.notice !== WORK_NOTICE || p.work_id !== work.id || !p.work?.text) return missing()
  if (h.state !== 'open') return conflict('not_open')
  if (activeLink(db, h)?.id !== work.link_id) return conflict('not_linked')
  const args = {
    userId: h.user_id, convoId: h.convo_id, sender: 'user:' + userName(db, h.user_id), type: 'text',
    payload: { body: p.work.text, to: 'peer', not_typed: true, work_shown: seq }, idemKey: `chat-work-show:${seq}`,
  }
  const sent = sendIntoPeopleChat(ctx, h, () => {
    const r = append(db, args)
    if (!r.duplicate) broadcastAppended(db, hub, { ...args, ...r })
    return r
  })
  return result(200, { seq: sent.seq })
}

// ---- what happens in the work chat ------------------------------------------------------------------

const WATCHED = new Set(['session_status', 'prompt', 'permission_request', 'prompt_reply'])

// Called for every event appended over a socket. Almost all are none of this
// file's business: decided on the type, then on one index.
export function onWorkChatEvent(ctx, { userId, convoId, type, payload }, prevState) {
  if (!WATCHED.has(type)) return
  const { db } = ctx
  const rows = db.prepare('SELECT * FROM chat_work WHERE work_convo_id=? AND ended_at IS NULL ORDER BY created_at').all(convoId)
  for (const work of rows) {
    if (work.kind === 'session') { onSessionEvent(ctx, work, type, payload); continue }
    if (work.user_id !== userId || !peopleChatWorkCovers(db, userId)) continue
    const link = linkById(db, work.link_id)
    const h = getHalf(db, link.chat_id, link.user_id)
    if (h?.state !== 'open') continue
    if (type === 'prompt' || type === 'permission_request') {
      if (work.begun && WAITING.has(work.state)) tell(ctx, h, link, work, 'needs_ok')
    } else if (type === 'prompt_reply') {
      if (work.state === 'needs_ok') tell(ctx, h, link, work, 'started')
    } else if (payload.state === 'running') {
      // A request sent to an idle chat is what it now works on. One that
      // found it busy or away waits for the bridge to say so.
      if (work.state === 'started' && !work.begun) db.prepare('UPDATE chat_work SET begun=1 WHERE id=?').run(work.id)
    } else if (prevState === 'running' && work.begun && WAITING.has(work.state) && !payload.background_until && payload.silent !== true) {
      tell(ctx, h, link, work, 'no_answer')
    }
  }
}

// A box connected: requests that waited for one to start a chat on, or for
// one that can report back.
export function resumeWork(ctx, conn) {
  const { db } = ctx
  if (!peopleChatWorkCovers(db, conn.userId)) return
  const links = db.prepare(`SELECT DISTINCT l.chat_id FROM chat_links l JOIN chat_work w ON w.link_id=l.id AND w.ended_at IS NULL
    WHERE l.user_id=? AND l.ended_at IS NULL`).all(conn.userId)
  for (const { chat_id: chatId } of links) {
    const h = getHalf(db, chatId, conn.userId)
    if (h) safely('resume', () => advance(ctx, h))
  }
}

export function sweepWork(ctx, now = Date.now()) {
  ctx.db.prepare("UPDATE chat_work SET state='expired', ended_at=?, updated_at=? WHERE ended_at IS NULL AND created_at<=?").run(now, now, now - WORK_TTL_MS)
  ctx.db.prepare('DELETE FROM chat_posts WHERE created_at<=?').run(now - WORK_TTL_MS)
  sweepPeerAsks(ctx, now)
}
