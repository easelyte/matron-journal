// The session behind a people chat (MATRON_PEOPLE_CHAT_SESSION): the
// person's own agent there is an ordinary session of theirs, on one of their
// boxes, with an ordinary conversation of its own. The person's app draws it
// inside the people chat; nothing of it is ever copied to the other person.
//
// The conversation keeps `system` NULL, so documents, prompts, the queue and
// Stop work in it as in any other. `conversations.people_chat_session` names
// its chat, and is what keeps it out of lists and unread counts.
import { createHash } from 'node:crypto'
import { deviceFeatures } from './db.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { convoMetaPayload } from './convo-title.js'
import { append, appendAndBroadcast, broadcastAppended, CONVO_ID_MAX_CHARS, upsertConversation } from './journal.js'
import { isPanicLocked } from './panic.js'
import { sanitizePeerText, visibleText } from './peer-text.js'
import { wakeIfOffline } from './wake.js'
import { activateChatAgent, chatAvailable, endOldCall, oldAgentOffered, relayChatAgentChange, useAgent } from './people-chat-agents.js'
import { docIdsOf } from './people-chat-doc-rows.js'
import { filesField, filesFor, remoteWords } from './people-chat-files.js'
import { newWorkId, parse } from './people-chat-links.js'
import { contactsOnList, getPeopleChatLimits, levelOf, limitsWith, OPEN, STRICT } from './people-chat-level.js'
import { chatServices } from './people-chat-services.js'
import { dedicatedAgent, dedicatedAgentName, setSessionView, userName } from './people-chat-view.js'
import { broadcastSettings } from './settings.js'
import { nameOf, sendOut, setState, shown, WORK_NOTICE, WORK_REASONS } from './people-chat-work.js'
import { announce, getHalf, peopleChatSessionCovers, twinOf } from './people-chats.js'

// What a bridge offers for each kind of agent it can run such a session with.
export const SESSION_FEATURES = Object.freeze({ claude: 'people_chat_session', codex: 'people_chat_session_codex' })
// Only a bridge that also says this keeps to the chat's level
// (src/people-chat-level.js). One without it would run every request with
// every tool, so it counts as a box that can't run the session.
export const LEVELS_FEATURE = 'people_chat_levels'
// Only a bridge that also says this keeps to the three limits, and asks for
// everything it should at `asks`. With another one a chat has all, as before,
// or the least.
const LIMITS_FEATURE = 'people_chat_limits'
export const sessionKinds = (features) => features?.includes(LEVELS_FEATURE) ? Object.keys(SESSION_FEATURES).filter((kind) => features.includes(SESSION_FEATURES[kind])) : []

export const liveSession = (db, h) => db.prepare('SELECT rowid, * FROM chat_sessions WHERE chat_id=? AND user_id=? AND ended_at IS NULL').get(h.id, h.user_id) ?? null

// The person's boxes that offer one, never a private or protected one: the
// Coordinator's first, then the last one seen.
export function sessionBoxes(db, userId) {
  return db.prepare(`SELECT id, name FROM devices WHERE user_id=? AND kind='agent' AND private=0 AND protected=0 AND features IS NOT NULL
    ORDER BY id IS (SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?) DESC, last_seen_at DESC, id DESC`)
    .all(userId, getCoordinatorConvoId(db, userId), userId)
    .map((d) => ({ ...d, kinds: sessionKinds(deviceFeatures(db, d.id)) })).filter((d) => d.kinds.length)
}

// Whether the box of a session can go on with it, by what its bridge said
// when it was last connected.
const offered = (db, s) => !!db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='agent' AND private=0 AND protected=0").get(s.device_id, s.user_id)
  && sessionKinds(deviceFeatures(db, s.device_id)).includes(s.agent_kind)

// Which agent answers the person in this chat: `session`, or `old`, the
// per-chat agent (src/people-chat-agents.js). Decided here and nowhere else,
// so that it is never both. A chat keeps its session while its box is away,
// but not while its bridge doesn't offer it any more.
export function chatWay(db, h) {
  const s = liveSession(db, h)
  if (s && offered(db, s)) return 'session'
  return peopleChatSessionCovers(db, h.user_id) && sessionBoxes(db, h.user_id).length ? 'session' : 'old'
}

// ---- what the app sees ------------------------------------------------------------

const online = (hub, userId, deviceId) => !!hub?.connsOf(userId).some((c) => c.deviceId === deviceId && c.ws.readyState === 1)
const OPEN_WORK = "chat_id=? AND user_id=? AND kind='session' AND ended_at IS NULL"

// `convo_id` is null until the first request has started one. In an open chat
// there is always a state when a session answers, or would: `none` before its
// first request. Without one it is the per-chat agent.
function sessionView(db, h) {
  if (h.state !== 'open' || !peopleChatSessionCovers(db, h.user_id)) return null
  const { hub } = chatServices(db)
  const live = liveSession(db, h)
  if (live && offered(db, live)) return { convo_id: live.convo_id, state: online(hub, h.user_id, live.device_id) ? 'ready' : 'box_off', kind: live.agent_kind }
  const box = boxFor(db, h)
  if (box) {
    const asked = db.prepare(`SELECT 1 FROM chat_work WHERE ${OPEN_WORK}`).get(h.id, h.user_id)
    return { convo_id: null, state: !asked ? 'none' : online(hub, h.user_id, box.id) ? 'starting' : 'box_off', kind: box.kind }
  }
  return live && !oldAgentOffered(db, h.user_id) ? { convo_id: live.convo_id, state: 'unavailable', kind: live.agent_kind } : null
}
// Whether a box can't keep to these limits, so that the least counts there.
const tooOld = (db, box, limits) => box != null && levelOf(limits) !== levelOf(OPEN) && !same(limits, STRICT) && !deviceFeatures(db, box)?.includes(LIMITS_FEATURE)
const same = (a, b) => JSON.stringify([a.own, a.theirs, a.posts]) === JSON.stringify([b.own, b.theirs, b.posts])
// The limits in this half of a chat now, with the box that answers, or would.
// `old`: the person set others, and that box has to be updated first.
function limitsNow(db, h) {
  const limits = limitsWith(db, h)
  const s = liveSession(db, h)
  const old = tooOld(db, s && offered(db, s) ? s.device_id : boxFor(db, h)?.id, limits)
  return { limits: old ? STRICT : limits, old }
}
export const chatLimits = (db, h) => limitsNow(db, h).limits
// As a bridge and the app are told them.
export const limitFields = (limits) => ({ level: levelOf(limits), limits })
function limitView(db, h) {
  if (!sessionView(db, h)) return {}
  const { limits, old } = limitsNow(db, h)
  return { ...limitFields(limits), ...(old ? { limits_need_update: true } : {}) }
}
// Whether what the person set waits for an update of their computer: in a chat
// it would count for, or, without one, on the box a new chat would use.
function settingWaits(db, userId) {
  if (!contactsOnList(db, userId).length) return false
  const views = db.prepare("SELECT * FROM chat_sides WHERE state='open' AND user_id=?").all(userId).filter((h) => !same(limitsWith(db, h), STRICT)).map((h) => limitView(db, h))
  return views.length ? views.some((v) => v.limits_need_update) : tooOld(db, answeringBox(db, userId)?.id, getPeopleChatLimits(db, userId))
}
setSessionView({
  view: sessionView,
  limits: limitView,
  settingWaits,
  live: (db, chatId, userId) => !!liveSession(db, { id: chatId, user_id: userId }),
  answers: (db, chatId, userId) => chatWay(db, { id: chatId, user_id: userId }) === 'session',
})

const limitPrint = (view) => JSON.stringify([view?.level, view?.limits, view?.limits_need_update])
const answers = (state) => state != null && state !== 'unavailable'

// The state and the limits the apps were last told of in this chat's log. Only
// its newest events are looked at: with none in there they are told again.
function lastTold(db, h) {
  const metas = db.prepare(`SELECT type, payload FROM events WHERE +user_id=? AND convo_id=? ORDER BY seq DESC LIMIT 200`).all(h.user_id, h.convo_id)
  const meta = metas.find((e) => e.type === 'convo_meta')
  const chat = meta && parse(meta.payload, {}).people_chat
  return { state: meta && (chat?.agents?.find((a) => a.mine)?.session?.state ?? null), limits: limitPrint(chat) }
}

// Tells the apps when a session's state or limits are others than they were told,
// and the other person when that decides whether there is an agent.
const told = new WeakMap()
export function tellStates(ctx, userId = null) {
  const { db } = ctx
  if (!told.has(db)) told.set(db, new Map())
  const last = told.get(db)
  for (const h of db.prepare("SELECT * FROM chat_sides WHERE state='open' AND (? IS NULL OR user_id=?)").all(userId, userId)) {
    const readied = chatWay(db, h) === 'session' && activateChatAgent(ctx, h)
    const state = sessionView(db, h)?.state ?? null
    const limits = limitPrint(limitView(db, h))
    const key = `${h.user_id}:${h.id}`
    const before = last.get(key) ?? lastTold(db, h)
    last.set(key, { state, limits })
    if (before.state === state && before.limits === limits && !readied) continue
    announce(ctx, h)
    if (answers(before.state) === answers(state) && !readied) continue
    relayChatAgentChange(ctx, h, { kind: 'agents' })
    announce(ctx, twinOf(db, h))
  }
  if (userId == null || !peopleChatSessionCovers(db, userId)) return
  const waits = settingWaits(db, userId)
  const before = last.get(userId)
  last.set(userId, waits)
  if (before !== waits) broadcastSettings(db, ctx.hub, userId)
}

// ---- starting and ending --------------------------------------------------------------

function answeringBox(db, userId) {
  const boxes = sessionBoxes(db, userId)
  return boxes.find((d) => online(chatServices(db).hub, userId, d.id)) ?? boxes[0]
}
function boxFor(db, h) {
  const box = answeringBox(db, h.user_id)
  // The kind the chat's agent already is, when the box has it.
  const named = dedicatedAgent(db, h)?.runtime ?? 'claude'
  return box ? { id: box.id, kind: box.kinds.includes(named) ? named : box.kinds[0] } : null
}

// The kind of agent that answers here, or would.
export function sessionKind(db, h) {
  const s = liveSession(db, h)
  return (s && offered(db, s) ? s.agent_kind : boxFor(db, h)?.kind) ?? s?.agent_kind ?? null
}

const tellBox = (db, s) => {
  const { hub, broker, spawnStartTimeoutMs = 30000 } = chatServices(db)
  if (online(hub, s.user_id, s.device_id)) broker?.issue(hub, s.user_id, s.device_id, 'people_chat_session_end', { chat_id: s.chat_id, convo_id: s.convo_id }, { timeoutMs: Math.min(spawnStartTimeoutMs, 5000) })
}

function endSession(ctx, s, now = Date.now()) {
  const { db } = ctx
  if (db.prepare('UPDATE chat_sessions SET ended_at=? WHERE rowid=? AND ended_at IS NULL').run(now, s.rowid).changes) {
    tellBox(db, s)
    failStranded(ctx, s.user_id, now)
  }
}

// Requests nobody works on any more: the session they were given to is over,
// or its box was removed or doesn't offer it now, or there is no box left to
// start one on. Each ends with its line instead of waiting.
function failStranded(ctx, userId = null, now = Date.now()) {
  const { db } = ctx
  for (const work of db.prepare("SELECT * FROM chat_work WHERE kind='session' AND ended_at IS NULL AND (? IS NULL OR user_id=?)").all(userId, userId)) {
    const h = getHalf(db, work.chat_id, work.user_id)
    if (h?.state !== 'open') continue
    const s = liveSession(db, h)
    const stands = work.work_convo_id == null ? chatWay(db, h) === 'session' : s?.convo_id === work.work_convo_id && offered(db, s)
    if (!stands) tellWork(ctx, h, work, 'failed', { now })
  }
}

// The chat ended, and its session with it (src/people-chat-work-schema.js). A
// box that is off finds out when it asks for its sessions.
export function sessionsEnded({ db }, h) {
  for (const s of db.prepare('SELECT * FROM chat_sessions WHERE chat_id=? AND user_id=? AND ended_at IS NOT NULL').all(h.id, h.user_id)) tellBox(db, s)
}

// The live session, unless its box was removed or made private or protected,
// or its conversation is gone: then it ends, and the next request starts one
// on another box. So it does when its bridge doesn't offer it any more and
// another one does; without another one it is kept, unused. A bridge that was paired again takes its conversation over
// under a new device id once the old one is gone.
function usableSession(ctx, h) {
  const { db } = ctx
  const s = liveSession(db, h)
  if (!s) return null
  const box = db.prepare('SELECT private, protected FROM devices WHERE id=? AND user_id=?')
  const owner = db.prepare('SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?').get(s.convo_id, h.user_id)?.agent_device_id
  if (owner != null && !box.get(s.device_id, h.user_id) && box.get(owner, h.user_id)) {
    db.prepare('UPDATE chat_sessions SET device_id=? WHERE rowid=?').run(owner, s.rowid)
    s.device_id = owner
  }
  const at = box.get(s.device_id, h.user_id)
  if (at && !at.private && !at.protected && owner === s.device_id) {
    if (offered(db, s)) return s
    if (!sessionBoxes(db, h.user_id).length) return null
  }
  endSession(ctx, s)
  return null
}

// The live session a box may act for: {s, h}, or null.
export function sessionOfBox(ctx, who, convoId) {
  const { db } = ctx
  const row = db.prepare('SELECT chat_id FROM chat_sessions WHERE convo_id=? AND user_id=? AND ended_at IS NULL').get(convoId, who.userId)
  const h = row && getHalf(db, row.chat_id, who.userId)
  if (!h || !peopleChatSessionCovers(db, who.userId) || isPanicLocked(db, who.userId)) return null
  const s = usableSession(ctx, h)
  return s?.convo_id === convoId && s.device_id === who.deviceId ? { s, h } : null
}

const starting = new WeakMap()
function startSession(ctx, h, waiting, now) {
  const { db } = ctx
  const { hub } = chatServices(db)
  const box = boxFor(db, h)
  if (!box) { for (const w of waiting) tellWork(ctx, h, w, 'failed', { now }); return }
  if (!online(hub, h.user_id, box.id)) {
    for (const w of waiting) if (w.state !== 'box_off') tellWork(ctx, h, w, 'box_off', { now })
    announce(ctx, h)
    wakeIfOffline({ db, hub, waker: chatServices(db).waker }, h.user_id, box.id)
    return
  }
  for (const w of waiting) if (w.state !== 'started') tellWork(ctx, h, w, 'started', { now })
  if (!starting.has(db)) starting.set(db, new Set())
  const busy = starting.get(db)
  const key = `${h.user_id}:${h.id}`
  if (busy.has(key)) return
  busy.add(key)
  announce(ctx, h)
  runStart(ctx, h, box)
    .catch((err) => { console.error('people chat session: start failed', err); return false })
    .then((ok) => {
      busy.delete(key)
      if (!db.open) return
      // The box went away meanwhile: another one, or wait for it.
      if (ok || !online(hub, h.user_id, box.id)) return advanceSession(ctx, h)
      for (const w of unsent(db, h)) tellWork(ctx, h, w, 'failed')
      announce(ctx, h)
    })
    .catch((err) => console.error('people chat session: after start failed', err))
}

async function runStart(ctx, h, box) {
  const { db } = ctx
  const { hub, broker, spawnStartTimeoutMs = 30000 } = chatServices(db)
  const uid = h.user_id
  if (!broker) return false
  const r = await broker.issue(hub, uid, box.id, 'start',
    { workdir: '', agent: box.kind, people_chat_session: { chat_id: h.id, peer: nameOf(h.peer_name), ...limitFields(chatLimits(db, h)) } }, { timeoutMs: spawnStartTimeoutMs })
  const id = r.ok ? r.result?.convo_id : null
  if (!db.open || !validConvoId(id)) return false
  // It has to be a top-level chat of this person's, from that box, and of no
  // other people chat.
  const cur = db.prepare('SELECT owner_user_id, agent_device_id, system, parent_convo_id, people_chat_session FROM conversations WHERE id=?').get(id)
  if (cur && (cur.owner_user_id !== uid || cur.agent_device_id !== box.id || cur.system != null || cur.parent_convo_id != null
    || (cur.people_chat_session ?? h.id) !== h.id)) return false
  const now = Date.now()
  const half = getHalf(db, h.id, uid)
  const s = { chat_id: h.id, user_id: uid, convo_id: id, device_id: box.id }
  const wanted = half?.state === 'open' && peopleChatSessionCovers(db, uid) && !liveSession(db, h)
  db.transaction(() => {
    if (!cur) upsertConversation(db, { id, ownerUserId: uid, title: `Chat with ${nameOf(h.peer_name)}`, sessionState: 'waiting', agentDeviceId: box.id, agentKind: box.kind })
    db.prepare('UPDATE conversations SET people_chat_session=?, unread_count=0 WHERE id=?').run(h.id, id)
    // One that is no longer wanted is kept too, ended: it stays hidden.
    db.prepare(`INSERT INTO chat_sessions(chat_id,user_id,convo_id,device_id,agent_kind,created_at,ended_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(convo_id) DO UPDATE SET device_id=excluded.device_id, agent_kind=excluded.agent_kind, ended_at=excluded.ended_at`)
      .run(h.id, uid, id, box.id, box.kind, now, wanted ? null : now)
    if (wanted) useAgent(ctx, half, box.kind, now)
  })()
  const convo = db.prepare('SELECT * FROM conversations WHERE id=?').get(id)
  appendAndBroadcast(db, hub, { userId: uid, convoId: id, sender: 'journal', type: 'convo_meta', payload: { ...convoMetaPayload(convo), agent_kind: convo.agent_kind ?? null } })
  if (!wanted) { tellBox(db, s); return true }
  // An app that has the chat on screen follows its session from here on.
  for (const c of hub.connsOf(uid)) if (c.kind === 'client' && c.viewingConvoIds?.has(half.convo_id)) c.viewingConvoIds.add(id)
  tellStates(ctx, uid)
  announce(ctx, twinOf(db, half))
  return true
}

const validConvoId = (id) => typeof id === 'string' && !!id && id.length <= CONVO_ID_MAX_CHARS && sanitizePeerText(id, CONVO_ID_MAX_CHARS) === id

// The conversations an app is really looking at when it looks at these: the
// session of a people chat comes with its chat.
export function withSessions(db, userId, convoIds) {
  const found = [...convoIds].filter(Boolean).flatMap((id) => db.prepare(`SELECT s.convo_id FROM chat_sides h JOIN chat_sessions s ON s.chat_id=h.id AND s.user_id=h.user_id AND s.ended_at IS NULL
    WHERE h.convo_id=? AND h.user_id=?`).pluck().all(id, userId))
  return new Set([...convoIds, ...found])
}

// ---- a request ---------------------------------------------------------------------------

const unsent = (db, h) => db.prepare(`SELECT w.* FROM chat_work w JOIN chat_work_asks a ON a.work_id=w.id AND a.sent_seq IS NULL
  WHERE w.chat_id=? AND w.user_id=? AND w.kind='session' AND w.ended_at IS NULL ORDER BY w.rowid`).all(h.id, h.user_id)

export function sessionRefusal(ctx, h) {
  if (canAsk(ctx.db, h)) return null
  return `your agent can't join this chat right now. Tap Talk to ${h.peer_name} to write to ${h.peer_name}`
}
const canAsk = (db, h) => chatAvailable(db, h) && peopleChatSessionCovers(db, h.user_id)

// The message at `seq` becomes a request for the person's own agent. Safe to
// call again: one message is one request, whatever happened after it was
// saved. `also(workId)` runs in its transaction.
export function askSession(ctx, half, seq, askedBy = 'me', { peerSeqs = [], print = null, also = null } = {}, now = Date.now()) {
  const { db, hub } = ctx
  const h = getHalf(db, half.id, half.user_id)
  if (!canAsk(db, h)) return null
  const find = db.prepare("SELECT id FROM chat_work WHERE user_id=? AND ask_seq=? AND kind='session'").pluck()
  const lost = db.transaction(() => {
    if (find.get(h.user_id, seq)) return null
    const workId = newWorkId('cw')
    db.prepare(`INSERT INTO chat_work(id,chat_id,kind,user_id,ask_seq,asked_by,peer_seqs,peer_print,state,created_at,updated_at)
      VALUES(?,?,'session',?,?,?,?,?,'started',?,?)`).run(workId, h.id, h.user_id, seq, askedBy, JSON.stringify(peerSeqs), print, now, now)
    db.prepare("INSERT INTO chat_work_asks(user_id,ask_seq,work_id,words,created_at) VALUES(?,?,?,'none',?)").run(h.user_id, seq, workId, now)
    also?.(workId)
    // From here on the per-chat agent has nothing left to do in this chat.
    return endOldCall(db, h)
  })()
  if (lost) broadcastAppended(db, hub, lost)
  advanceSession(ctx, h, now)
  return find.get(h.user_id, seq)
}

// Hands over what waits, oldest first, and starts the session if there is
// none.
export function advanceSession(ctx, side, now = Date.now()) {
  const { db } = ctx
  const h = getHalf(db, side.id, side.user_id)
  if (!h || !canAsk(db, h)) return
  const waiting = unsent(db, h)
  if (!waiting.length) return
  const s = usableSession(ctx, h)
  if (!s) return startSession(ctx, h, waiting, now)
  for (const work of waiting) deliver(ctx, h, s, work, now)
}

// Messages of the other person's as a request: what the agent is told, a print
// of what a yes was for, and the length of the longest one. Null when one of them is not a message they
// wrote that stands open in the chat.
export function peerRequest(db, h, seqs) {
  const get = db.prepare("SELECT payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND sender LIKE 'person:%' AND type='text'")
  const list = []
  for (const seq of seqs) {
    const row = get.get(h.user_id, h.convo_id, seq)
    const p = row && parse(row.payload, null)
    if (p?.via !== 'user' || p.notice || typeof p.body !== 'string') return null
    list.push({ text: shown(p.body + remoteWords(p.files)), length: [...shown(p.body)].length, files: p.files ?? [], docs: docIdsOf(p.docs) })
  }
  const print = createHash('sha256').update(JSON.stringify(list.map((m) => [m.text, m.files.map((f) => [f.id, f.blob_ref]), m.docs]))).digest('hex')
  const [me, peer] = [userName(db, h.user_id), h.peer_name].map(nameOf)
  const quotes = list.map((m) => m.text.split('\n').map((l) => `> ${l}`).join('\n'))
  const docs = [...new Set(list.flatMap((m) => m.docs))]
  return {
    print, longest: Math.max(...list.map((m) => m.length)), body: [`[${peer} wrote this. ${me} said yes to exactly this, one time:]`, quotes.join('\n\n')].join('\n'),
    ...filesField(filesFor(list.flatMap((m) => m.files))), ...(docs.length ? { docs } : {}),
  }
}

// The request as the session gets it, or null when it can't be made any more.
function requestFor(db, h, work) {
  if (work.asked_by === 'peer') {
    const { print, longest: _, ...request } = peerRequest(db, h, parse(work.peer_seqs, [])) ?? {}
    return print && print === work.peer_print ? request : null
  }
  const ev = db.prepare("SELECT payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND type='text'").get(h.user_id, h.convo_id, work.ask_seq)
  const message = ev && parse(ev.payload, null)
  if (typeof message?.body !== 'string') return null
  // The person's own words. A quote in them can hold the other person's
  // hidden characters, which nobody saw.
  const docs = docIdsOf(message.docs)
  return { body: visibleText(message.body), ...filesField(filesFor(message.files)), ...(docs.length ? { docs } : {}) }
}

function deliver(ctx, h, s, work, now) {
  const { db } = ctx
  const { hub, waker } = chatServices(db)
  const limits = chatLimits(db, h)
  const request = limits.theirs === 'never' && work.asked_by === 'peer' ? null : requestFor(db, h, work)
  if (!request) return tellWork(ctx, h, work, 'failed', { now })
  const { body, ...more } = request
  const event = {
    userId: h.user_id, convoId: s.convo_id, sender: 'user:' + userName(db, h.user_id), type: 'text',
    payload: { body, ...(work.asked_by === 'peer' ? { not_typed: true } : {}), people_chat_work: { v: 2, work_id: work.id, chat_id: h.id, by: work.asked_by, ...limitFields(limits), ...more } },
  }
  const running = db.prepare('SELECT session_state FROM conversations WHERE id=?').get(s.convo_id).session_state === 'running'
  const state = !online(hub, h.user_id, s.device_id) ? 'box_off' : running ? 'busy' : 'started'
  const saved = db.transaction(() => {
    // What the session was told up to now: the chat as it stood when the last
    // request it began was handed over. What came after is new to it.
    const before = db.prepare(`SELECT max(a.sent_seq) FROM chat_work w JOIN chat_work_asks a ON a.work_id=w.id
      WHERE w.work_convo_id=? AND (w.begun=1 OR w.ended_at IS NOT NULL)`).pluck().get(s.convo_id)
    if (before) {
      db.prepare('UPDATE chat_sessions SET read_seq=max(read_seq, ?) WHERE rowid=?')
        .run(db.prepare('SELECT max(seq) FROM events WHERE convo_id=? AND seq<=?').pluck().get(h.convo_id, before) ?? 0, s.rowid)
    }
    const r = append(db, event)
    db.prepare('UPDATE chat_work_asks SET sent_seq=? WHERE user_id=? AND ask_seq=?').run(r.seq, h.user_id, work.ask_seq)
    db.prepare('UPDATE chat_work SET work_convo_id=?, begun=0 WHERE id=?').run(s.convo_id, work.id)
    return { ...event, ...r }
  })()
  broadcastAppended(db, hub, saved)
  tellWork(ctx, h, work, state, { now })
  wakeIfOffline({ db, hub, waker }, h.user_id, s.device_id)
}

// The person doesn't let their agent work for the others any more: every Yes
// they gave ends here, for good. One a box has already is no longer among the
// open ones, and its bridge asks for those before each step.
export function endPeerRequests(ctx, userId, now = Date.now()) {
  const { db } = ctx
  for (const work of db.prepare("SELECT * FROM chat_work WHERE user_id=? AND kind='session' AND asked_by='peer' AND ended_at IS NULL").all(userId)) {
    const h = getHalf(db, work.chat_id, userId)
    if (h) tellWork(ctx, h, work, 'failed', { now })
  }
}
export const openRequests = (db, h) => db.prepare(`SELECT id FROM chat_work WHERE ${OPEN_WORK} ORDER BY rowid`).pluck().all(h.id, h.user_id)

// The session itself shows how a request goes. The person gets a line in the
// chat only for what nothing live can say.
const LINES = {
  box_off: (a) => `${a} starts when your computer is back on.`,
  failed: (a) => `${a} couldn't finish this.`,
  no_answer: (a) => `${a} finished but left no answer.`,
}
const RESTARTED = (a) => `${a} lost this when it restarted. Ask again if you still need it.`

// Moves a request to `state`, with its line if it has one. `also(seq)` runs in
// the same transaction. → the line's seq.
export function tellWork(ctx, h, work, state, { now = Date.now(), reason = null, more = {}, also = () => {} } = {}) {
  const { db } = ctx
  // One line about a computer that is off covers everything that waits for it.
  const told = state === 'box_off' && db.prepare(`SELECT 1 FROM chat_work WHERE ${OPEN_WORK} AND state='box_off' AND line_state='box_off'`).get(h.id, h.user_id)
  const words = told ? null : LINES[state]
  const event = db.transaction(() => {
    setState(db, work, state, now, { ...more, ...(words ? { line_state: state, line_ask: work.ask_seq } : {}) })
    if (!words) { also(null); return null }
    const name = dedicatedAgentName({ runtime: liveSession(db, h)?.agent_kind ?? dedicatedAgent(db, h)?.runtime })
    const line = { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text', payload: {
      body: (reason === 'restarted' ? RESTARTED : words)(name), notice: WORK_NOTICE, work_id: work.id, work_state: state,
      ...(reason ? { work_reason: reason } : {}), ask_seq: work.ask_seq, ...(state === 'box_off' ? { silent: true } : {}), work: {},
    } }
    const saved = append(db, line)
    also(saved.seq)
    return { ...line, ...saved }
  })()
  if (event) sendOut({ ...ctx, pushPipeline: ctx.pushPipeline ?? chatServices(db).pushPipeline }, [event])
  return event?.seq ?? null
}

// ---- what the box reports ---------------------------------------------------------------------

const REPORTS = new Set(['started', 'progress', 'done', 'failed', 'no_answer'])

// POST /chat-work/:wid/answer for a session's request. Its words go through
// chat-posts. `remember(out)` keeps the answer for a second call with the
// same key. → [status, body]
export function reportSessionWork(ctx, h, work, body, remember, now = Date.now()) {
  const bad = (detail) => [400, { error: 'bad_request', detail }]
  if (!REPORTS.has(body.state)) return bad('state is started, progress, done, failed or no_answer')
  if (body.text != null) return bad('text goes through chat-posts')
  if (body.item != null) return bad('item')
  const reason = body.state === 'failed' && WORK_REASONS.has(body.reason) ? body.reason : null
  const state = body.state === 'progress' ? 'started' : body.state
  const out = { work_id: work.id, state, seq: null }
  tellWork(ctx, h, work, state, { now, reason, more: { answers: work.answers + 1, begun: 1 }, also: (seq) => { out.seq = seq; remember(out) } })
  return [200, out]
}

// A prompt, an answer to one or a new status in the session's conversation.
export function onSessionEvent({ db }, work, type, payload, now = Date.now()) {
  if (type === 'session_status') {
    if (payload.state === 'running' && work.state === 'started' && !work.begun) db.prepare('UPDATE chat_work SET begun=1 WHERE id=?').run(work.id)
    return
  }
  if (!work.begun || (type === 'prompt' && payload.kind === 'queued_release')) return
  setState(db, work, type === 'prompt' ? 'question' : type === 'permission_request' ? 'needs_ok' : 'started', now)
}

export const sessionsOfBox = (db, who) => db.prepare(`SELECT s.chat_id, s.convo_id FROM chat_sessions s JOIN conversations c ON c.id=s.convo_id
  WHERE s.user_id=? AND c.agent_device_id=? AND s.ended_at IS NULL ORDER BY s.created_at`).all(who.userId, who.deviceId)
export const hasSessions = (db, userId) => !!db.prepare('SELECT 1 FROM chat_sessions WHERE user_id=? LIMIT 1').get(userId)

// A box connected: what waited for one goes out, and its sessions are ready.
export function resumeSessions(ctx, conn) {
  const { db } = ctx
  if (!peopleChatSessionCovers(db, conn.userId)) return
  failStranded(ctx, conn.userId)
  for (const chatId of db.prepare(`SELECT DISTINCT w.chat_id FROM chat_work w JOIN chat_work_asks a ON a.work_id=w.id AND a.sent_seq IS NULL
    WHERE w.user_id=? AND w.kind='session' AND w.ended_at IS NULL`).pluck().all(conn.userId)) {
    const h = getHalf(db, chatId, conn.userId)
    if (h) advanceSession(ctx, h)
  }
  tellStates(ctx, conn.userId)
}

// Someone the switch no longer covers gets the per-chat agent back.
export function sweepSessions(ctx, now = Date.now()) {
  const { db } = ctx
  for (const s of db.prepare('SELECT rowid, * FROM chat_sessions WHERE ended_at IS NULL').all()) {
    if (!peopleChatSessionCovers(db, s.user_id)) endSession(ctx, s, now)
  }
  failStranded(ctx, null, now)
  tellStates(ctx)
}
