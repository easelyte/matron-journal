import { relayChatPost, relayChatAgents } from './federation-chats.js'
import { cleanBody, flattenMessageText } from './peer-text.js'
// A chat binding grants no journal subscription. Only a client send can
// advance the bound. The bridge isolates sessions within the chosen device.
import { randomUUID } from 'node:crypto'
import { deviceFeatures } from './db.js'
import { isPanicLocked } from './panic.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { isWakeableAgent, wakeIfOffline } from './wake.js'
import { append, appendAndBroadcast, broadcastAppended, toEventShape } from './journal.js'
import { chatAgentLabel, DEDICATED_CHAT_AGENT_NAME, userName } from './people-chat-view.js'
import { homeTimeZone } from './time-zone.js'
import {
  getHalf, halfOfConvo, twinOf, peopleChatCovers, liveContact, peopleChatAgentSystem,
  peopleChatSystem, line, announce, sendIntoPeopleChat, COPY_BODY_MAX,
} from './people-chats.js'
import { saveChatCard, publishChatCard } from './people-chat-cards.js'

const HOUR = 3600000
const WINDOW = HOUR / 2
const NO_ANSWER = `${DEDICATED_CHAT_AGENT_NAME} couldn't answer right now. Try again with @${DEDICATED_CHAT_AGENT_NAME}.`
const liveMention = (mentions, ref) => mentions?.some(m => m.kind === 'agent' && m.ref === ref && !m.inert)
const addressesAgent = (mentions) => mentions?.some(m => m.kind === 'agent')
const localAgent = (db, id, uid) => db.prepare(`SELECT * FROM chat_agents WHERE link_id=? AND user_id=?
  AND remote=0 AND source='dedicated' AND state<>'removed'`).get(id, uid)

function available(db, h) {
  return h?.state === 'open' && peopleChatCovers(db, h.user_id) && (h.peer_user_id === null || peopleChatCovers(db, h.peer_user_id))
    && !isPanicLocked(db, h.user_id) && !isPanicLocked(db, h.peer_user_id) && liveContact(db, h)
}

function capable(db, uid, id) {
  return !!db.prepare("SELECT 1 FROM devices WHERE user_id=? AND id=? AND kind='agent' AND private=0 AND protected=0").get(uid, id)
    && !!deviceFeatures(db, id)?.includes('people_chat')
}

// The RPC broker uses the newest connection. An older capable hello must
// never authorize a newer socket which did not offer the feature.
function socket(hub, uid, id) {
  return hub?.connsOf(uid).filter(c => c.deviceId === id && c.ws.readyState === 1)
    .sort((a, b) => b._regSeq - a._regSeq)[0]
}

function reachable({ db, hub, waker }, uid, box) {
  const online = socket(hub, uid, box.id)
  return online ? online.peopleChat : waker?.enabled && isWakeableAgent(db, uid, box)
}

function chooseBox(ctx, uid) {
  const { db } = ctx
  const coord = getCoordinatorConvoId(db, uid)
  const rows = db.prepare(`SELECT id,name,wake_refused_at FROM devices WHERE user_id=? AND kind='agent'
    AND private=0 AND protected=0 AND features IS NOT NULL
    ORDER BY id IS (SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?) DESC,
      last_seen_at DESC, id DESC`).all(uid, coord, uid)
  return rows.find(d => deviceFeatures(db, d.id)?.includes('people_chat') && reachable(ctx, uid, d))
}

// Active means selectable. Neither a device nor a workspace is bound until
// the first live mention. Re-evaluate idle rows after a bridge upgrade.
export function activateChatAgent(ctx, half) {
  if (!available(ctx.db, half)) return
  const a = localAgent(ctx.db, half.id, half.user_id)
  if (a?.state === 'idle' && chooseBox(ctx, half.user_id)) {
    return activate(ctx, half, a)
  }
}

function activate(ctx, half, a) {
  const { db } = ctx
  return db.transaction(() => {
    const changed = db.prepare("UPDATE chat_agents SET state='active' WHERE link_id=? AND agent_ref=? AND state='idle'")
      .run(a.link_id, a.agent_ref).changes > 0
    if (changed) relayChatAgentChange(ctx, half, { kind: 'agents' })
    return changed
  })()
}

function validBinding(db, h, a, deviceId) {
  if (!available(db, h) || !capable(db, h.user_id, deviceId) ||
    a?.source !== 'dedicated' || a.state !== 'active' || a.mode !== 'quiet' ||
    a.device_id !== deviceId || !a.agent_convo_id) return false
  const get = db.prepare('SELECT system FROM conversations WHERE id=? AND owner_user_id=?')
  return get.get(h.convo_id, h.user_id)?.system === peopleChatSystem(h.id)
    && get.get(a.agent_convo_id, h.user_id)?.system === peopleChatAgentSystem(h.id)
}

export function chatAgentAccess(db, convoId, deviceId) {
  const h = halfOfConvo(db, convoId)
  const a = h && localAgent(db, h.id, h.user_id)
  if (!a?.started_at || !a.call_seq || a.pending_seq || !validBinding(db, h, a, deviceId)) return null
  return { read: a.call_seq }
}

// The only HTTP exception. No room membership, activity, markers, idem
// keys, device identity, or context paging through a second query.
export function chatMessages(db, who, convoId, after, limit) {
  if (who.kind !== 'agent' || !peopleChatCovers(db, who.userId) || !/^\d+$/.test(after) || !Number.isSafeInteger(+after)) return null
  const gate = chatAgentAccess(db, convoId, who.deviceId)
  if (!gate) return null
  return db.prepare(`SELECT seq,convo_id,ts,sender,type,payload FROM events
    WHERE user_id=? AND convo_id=? AND type='text' AND seq>? AND seq<=? ORDER BY seq LIMIT ?`)
    .all(who.userId, convoId, +after, gate.read, Math.min(50, limit)).map(e => {
      const payload = JSON.parse(e.payload)
      delete payload.local_id
      return toEventShape({ ...e, payload })
    })
}

function ended(a) {
  return { link_id: a.link_id, agent_ref: a.agent_ref, agent_convo_id: a.agent_convo_id, mode: 'quiet',
    call_seq: null, call_until: null, turn_seq: 0, state: 'ended' }
}

export function agentHelloChats(db, conn) {
  const { userId, deviceId } = conn
  if (!conn.peopleChat || !peopleChatCovers(db, userId) || !capable(db, userId, deviceId) || isPanicLocked(db, userId)) return {}
  const entries = db.prepare(`SELECT d.* FROM chat_agent_departures d JOIN chat_agents a
    ON a.link_id=d.link_id AND a.agent_ref=d.agent_ref WHERE d.device_id=? AND a.user_id=? AND a.remote=0`)
    .all(deviceId, userId).map(ended)
  for (const a of db.prepare('SELECT * FROM chat_agents WHERE user_id=? AND device_id=? AND remote=0').all(userId, deviceId)) {
    const h = getHalf(db, a.link_id, userId)
    if (!h || (h.peer_user_id !== null && !peopleChatCovers(db, h.peer_user_id))) continue
    if (a.state === 'removed' || h.state === 'ended') entries.push(ended(a))
    else if (a.started_at && chatAgentAccess(db, h?.convo_id, deviceId)) {
      entries.push({ ...ended(a), convo_id: h.convo_id, state: a.state, mode: a.mode, call_seq: a.call_seq, call_until: a.call_until, turn_seq: a.turn_seq })
    }
  }
  return { people_chats: entries }
}

function frame(ctx, a, event, extra = {}) {
  const c = socket(ctx.hub, a.user_id, a.device_id)
  if (!c?.peopleChat || isPanicLocked(ctx.db, a.user_id) || !peopleChatCovers(ctx.db, a.user_id)
    || !capable(ctx.db, a.user_id, a.device_id)) return false
  c.ws.send(JSON.stringify({ kind: 'people_chat', event, link_id: a.link_id, agent_ref: a.agent_ref, ...extra }))
  return true
}

// The relay rereads the event or roster from the same transaction.
export function relayChatAgentChange({ db }, half, change) {
  if (half.peer_user_id !== null) return
  if (change.kind === 'post') return relayChatPost(db, half, change.seq)
  if (change.kind === 'agents') return relayChatAgents(db, half)
}

export function endChatAgents(ctx, linkId) {
  const { db } = ctx
  for (const a of db.prepare('SELECT * FROM chat_agents WHERE link_id=? AND remote=0 AND device_id IS NOT NULL').all(linkId)) {
    frame(ctx, a, 'ended')
  }
}

// The activity log has no conversation owner device, even on the first
// start. A replacement gets a fresh binding and the same owner-only log.
function workspace(ctx, h) {
  const id = 'pca_' + randomUUID()
  const title = 'Your agent · ' + h.peer_name
  const system = peopleChatAgentSystem(h.id)
  ctx.db.prepare(`INSERT INTO conversations(id,owner_user_id,title,session_state,created_at,system)
    VALUES(?,?,?,'done',?,?)`).run(id, h.user_id, title, Date.now(), system)
  appendAndBroadcast(ctx.db, ctx.hub, { userId: h.user_id, convoId: id, sender: 'journal', type: 'convo_meta',
    payload: { title, system, parent_convo_id: null, people_chat_agent: { chat_id: h.id } } })
  return id
}

function activityEvent(a, body, notice) {
  return { userId: a.user_id, convoId: a.agent_convo_id,
    sender: 'journal', type: 'text', payload: { body, notice, silent: true } }
}

function activity(ctx, a, body, notice) {
  appendAndBroadcast(ctx.db, ctx.hub, activityEvent(a, body, notice))
}

function forgetBox(ctx, h, a) {
  const { db } = ctx
  db.prepare('INSERT OR REPLACE INTO chat_agent_departures VALUES(?,?,?,?)').run(a.device_id, h.id, a.agent_ref, a.agent_convo_id)
  db.prepare(`UPDATE chat_agents SET device_id=NULL, started_at=NULL, call_seq=NULL, call_until=NULL,
    pending_seq=NULL, call_start_seq=NULL, turn_seq=0 WHERE link_id=? AND agent_ref=?`).run(h.id, a.agent_ref)
  frame(ctx, a, 'ended')
  line(ctx, h, 'Your agent will start fresh next time. The computer it ran on is no longer available.', 'chat.agent_gone')
  announce(ctx, h)
}

function closeCall(db, h, a) {
  return db.prepare(`UPDATE chat_agents SET call_until=NULL, pending_seq=NULL
    WHERE link_id=? AND agent_ref=? AND call_seq=? AND call_until IS NOT NULL`).run(h.id, a.agent_ref, a.call_seq)
}

function timeout(ctx, h, a) {
  if (closeCall(ctx.db, h, a).changes) line(ctx, h, NO_ANSWER, 'chat.timeout')
}

export function sweepChatCalls(ctx, now = Date.now()) {
  const { db } = ctx
  if (!db.prepare('SELECT 1 FROM chat_agents WHERE call_until IS NOT NULL LIMIT 1').get()) return
  for (const a of db.prepare("SELECT * FROM chat_agents WHERE call_until<=? AND state='active' LIMIT 100").all(now)) {
    const h = getHalf(db, a.link_id, a.user_id)
    if (available(db, h)) timeout(ctx, h, a)
    else if (peopleChatCovers(db, a.user_id)) {
      db.prepare('UPDATE chat_agents SET call_until=NULL,pending_seq=NULL WHERE link_id=? AND agent_ref=?').run(a.link_id, a.agent_ref)
    }
  }
}

// Offline calls survive a journal restart. Only the original client send
// creates pending_seq. Reconnection cannot create or extend a call.
export function resumeChatStarts(ctx, conn) {
  const { db, hub } = ctx
  const { deviceId, userId } = conn
  if (!conn.peopleChat || !peopleChatCovers(db, userId) || isPanicLocked(db, userId)
    || !capable(db, userId, deviceId) || socket(hub, userId, deviceId) !== conn) return
  for (const a of db.prepare(`SELECT link_id,agent_ref FROM chat_agents WHERE user_id=?
    AND state='idle' AND remote=0 AND source='dedicated'`).all(userId)) {
    const h = getHalf(db, a.link_id, userId)
    if (!available(db, h) || !activate(ctx, h, a)) continue
    announce(ctx, h)
    announce(ctx, twinOf(db, h))
  }
  for (const a of db.prepare(`SELECT * FROM chat_agents WHERE device_id=? AND user_id=?
    AND pending_seq IS NOT NULL AND state='active' AND remote=0`).all(deviceId, userId)) {
    dispatch(ctx, a)
  }
}

function dispatch(ctx, a) {
  deliverCall(ctx, a).catch(err => {
    console.error('people chat start failed', err)
    if (!ctx.db.open) return
    const h = getHalf(ctx.db, a.link_id, a.user_id)
    if (available(ctx.db, h)) timeout(ctx, h, a)
  })
}

const starting = new WeakMap()
async function deliverCall(ctx, a) {
  const { db, hub, broker, spawnStartTimeoutMs } = ctx
  const h = getHalf(db, a.link_id, a.user_id)
  if (!a.pending_seq || a.call_until <= Date.now() ||
    !validBinding(db, h, a, a.device_id) || !socket(hub, a.user_id, a.device_id)?.peopleChat) return
  if (!a.started_at) {
    let pending = starting.get(db)
    if (!pending) starting.set(db, pending = new Set())
    const key = a.agent_ref + ':' + a.device_id
    if (pending.has(key)) return
    pending.add(key)
    let reply
    try {
      const people_chat = {
        link_id: h.id, agent_ref: a.agent_ref, convo_id: h.convo_id, person: userName(db, h.user_id), peer_label: h.peer_name,
      }
      reply = await broker.issue(hub, h.user_id, a.device_id, 'start', { people_chat }, { timeoutMs: spawnStartTimeoutMs })
    } finally {
      pending.delete(key)
    }
    if (!db.open) return
    const current = localAgent(db, h.id, h.user_id)
    const half = getHalf(db, h.id, h.user_id)
    if (current?.agent_ref !== a.agent_ref || !current.pending_seq || half?.convo_id !== h.convo_id ||
      !validBinding(db, half, current, a.device_id)) return
    if (!reply.ok || current.call_until <= Date.now()) return timeout(ctx, h, current)
    db.transaction(() => {
      db.prepare('UPDATE chat_agents SET started_at=? WHERE link_id=? AND agent_ref=?').run(Date.now(), h.id, a.agent_ref)
      relayChatAgentChange(ctx, h, { kind: 'agents' })
    })()
    a = current
    announce(ctx, h)
    announce(ctx, twinOf(db, h))
  }
  if (!available(db, getHalf(db, h.id, h.user_id)) || a.call_until <= Date.now()) return
  const called = { convo_id: h.convo_id, call_seq: a.call_seq, from_seq: a.turn_seq, call_until: a.call_until }
  // An owner can follow up while the start RPC is still in flight. Deliver
  // the initiating mention before the newer follow-up.
  if (a.pending_seq !== a.call_seq && !frame(ctx, a, 'called', { ...called, call_seq: a.pending_seq })) return
  if (frame(ctx, a, 'called', called)) {
    db.prepare('UPDATE chat_agents SET pending_seq=NULL WHERE link_id=? AND agent_ref=? AND pending_seq=?').run(h.id, a.agent_ref, a.pending_seq)
  }
}

function usage(db, a, kind, now, max) {
  db.prepare('DELETE FROM chat_agent_usage WHERE link_id=? AND agent_ref=? AND kind=? AND at<=?').run(a.link_id, a.agent_ref, kind, now - HOUR)
  const rows = db.prepare('SELECT at FROM chat_agent_usage WHERE link_id=? AND agent_ref=? AND kind=? ORDER BY at').all(a.link_id, a.agent_ref, kind)
  if (rows.length >= max) return rows[0].at + HOUR
  db.prepare('INSERT INTO chat_agent_usage VALUES(?,?,?,?)').run(a.link_id, a.agent_ref, kind, now)
  return null
}

// Called only after the socket's client send has committed. Read the stored
// event back so a duplicate, a different sender or a forged chip cannot
// borrow authority from the inbound frame.
export function onChatOwnerSend(ctx, conn, half, sent) {
  const { db } = ctx
  if (conn.kind !== 'client' || sent.duplicate || conn.userId !== half.user_id) return
  const h = getHalf(db, half.id, conn.userId)
  if (!available(db, h) || h.convo_id !== half.convo_id) return
  const ev = db.prepare("SELECT sender,payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND type='text'").get(h.user_id, h.convo_id, sent.seq)
  if (ev?.sender !== 'user:' + userName(db, h.user_id)) return
  const a = localAgent(db, h.id, h.user_id)
  if (!a) return
  const mentions = JSON.parse(ev.payload).mentions
  const mentioned = liveMention(mentions, a.agent_ref)
  if (a.state === 'idle' && mentions?.some(m => m.kind === 'agent' && m.ref === a.agent_ref)) return unavailable(ctx, h)
  if (a.state !== 'active' || a.mode !== 'quiet' || sent.seq <= (a.call_seq ?? 0)) return
  const now = Date.now()
  const keptBox = a.device_id != null && capable(db, h.user_id, a.device_id)
  const continuing = keptBox && a.call_until > now
  if (!mentioned) {
    if (!continuing || addressesAgent(mentions)) return
    db.prepare(`UPDATE chat_agents SET call_seq=?,call_until=?,pending_seq=COALESCE(pending_seq, ?),
      call_start_seq=COALESCE(call_start_seq, ?),updated_at=? WHERE link_id=? AND agent_ref=?`)
      .run(sent.seq, now + WINDOW, sent.seq, a.call_seq, now, h.id, a.agent_ref)
    dispatch(ctx, localAgent(db, h.id, h.user_id))
    return
  }
  const fresh = a.device_id != null && !keptBox
  const box = keptBox
    ? db.prepare('SELECT id,name,wake_refused_at FROM devices WHERE id=?').get(a.device_id)
    : chooseBox(ctx, h.user_id)
  if (keptBox && !reachable(ctx, h.user_id, box)) {
    if (a.call_until != null && a.call_until <= now) closeCall(db, h, a)
    return line(ctx, h, NO_ANSWER, 'chat.timeout')
  }
  if (a.call_until && a.call_until <= now) timeout(ctx, h, a)
  if (fresh) forgetBox(ctx, h, a)
  if (!box) return unavailable(ctx, h)
  const until = usage(db, a, 'call', now, 20)
  if (until) {
    if (a.break_until !== until) {
      db.prepare('UPDATE chat_agents SET break_until=? WHERE link_id=? AND agent_ref=?').run(until, h.id, a.agent_ref)
      breakLine(ctx, h, DEDICATED_CHAT_AGENT_NAME, until, now)
      const peer = twinOf(db, h)
      if (peer) breakLine(ctx, peer, chatAgentLabel(db, peer, a.agent_ref), until, now)
    }
    return
  }
  const log = a.agent_convo_id ?? workspace(ctx, h)
  db.prepare(`UPDATE chat_agents SET device_id=?,agent_convo_id=?,call_seq=?,call_until=?,pending_seq=?,
    call_start_seq=?,posts_in_call=?,calls_hour=?,updated_at=? WHERE link_id=? AND agent_ref=?`)
    .run(box.id, log, sent.seq, now + WINDOW, sent.seq, continuing ? a.call_start_seq : sent.seq, continuing ? a.posts_in_call : 0,
      db.prepare("SELECT count(*) n FROM chat_agent_usage WHERE link_id=? AND agent_ref=? AND kind='call'").get(h.id, a.agent_ref).n,
      now, h.id, a.agent_ref)
  db.prepare('DELETE FROM chat_agent_departures WHERE device_id=? AND link_id=? AND agent_ref=?').run(box.id, h.id, a.agent_ref)
  const bound = localAgent(db, h.id, h.user_id)
  activity(ctx, bound, `${userName(db, h.user_id)} called ${DEDICATED_CHAT_AGENT_NAME}.`, 'chat.called')
  if (a.device_id !== box.id) {
    announce(ctx, h)
    announce(ctx, twinOf(db, h))
  }
  if (!wakeIfOffline(ctx, h.user_id, box.id)) dispatch(ctx, bound)
}

function breakLine(ctx, h, name, until, now) {
  const zone = homeTimeZone(ctx.db, h.user_id)
  const minutes = Math.max(1, Math.ceil((until - now) / 60000))
  const when = zone
    ? 'until ' + new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(until)
    : `for about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  line(ctx, h, `${name} is taking a break ${when}.`, 'chat.break')
}

function unavailable(ctx, h) {
  line(ctx, h, "Your agent can't join right now: none of your computers can run it.", 'chat.unavailable')
}

const forbidden = { error: 'forbidden' }
const validIdem = (idem) => typeof idem === 'string' && !!idem.trim() && idem.length <= 128

function chatPost(h, a, body, idemKey) {
  return { userId: h.user_id, convoId: h.convo_id, sender: 'agent:chat', type: 'text',
    payload: { body, agent_ref: a.agent_ref }, idemKey }
}

function publishPost(ctx, event, saved) {
  broadcastAppended(ctx.db, ctx.hub, { ...event, ...saved })
  ctx.pushPipeline?.onAppend(event.userId, toEventShape({ ...event, ...saved, convo_id: event.convoId }), null)
}

// No generic publish, attachment handling or inherited payload. The gap
// and retry path copies the stamped text exactly as it copies human text.
function post(ctx, h, a, body, idem) {
  const { db, hub } = ctx
  if (typeof body !== 'string' || !validIdem(idem)) return { error: 'bad_request' }
  const cleaned = cleanBody(body)
  if (cleaned.limitError) return { error: 'bad_request', detail: cleaned.limitError }
  if (!cleaned.body.trim()) return { error: 'bad_request' }
  const userId = h.user_id
  const convoId = h.convo_id
  const idemKey = 'chat-post:' + a.agent_ref + ':' + idem
  const previous = db.prepare('SELECT seq,payload FROM events WHERE user_id=? AND convo_id=? AND idem_key=?').get(userId, convoId, idemKey)
  if (previous) return JSON.parse(previous.payload).body === body ? { seq: previous.seq, duplicate: true } : { error: 'conflict' }
  if (a.posts_in_call >= 5) return forbidden
  const event = chatPost(h, a, body, idemKey)
  const saveAndPublish = () => {
    const saved = db.transaction(() => {
      const out = append(db, event)
      if (!out.duplicate) {
        db.prepare('UPDATE chat_agents SET posts_in_call=posts_in_call+1 WHERE link_id=? AND agent_ref=?').run(h.id, a.agent_ref)
        const log = activityEvent(a, flattenMessageText(body, COPY_BODY_MAX), 'chat.posted')
        out.log = { ...log, ...append(db, log) }
        relayChatAgentChange(ctx, h, { kind: 'post', seq: out.seq })
      }
      return out
    })()
    if (!saved.duplicate) {
      publishPost(ctx, event, saved)
      broadcastAppended(db, hub, saved.log)
    }
    return saved
  }
  const r = h.peer_user_id === null ? saveAndPublish() : sendIntoPeopleChat(ctx, h, saveAndPublish)
  return { seq: r.seq }
}

function report(ctx, h, a, msg, now, quiet) {
  if (!validIdem(msg.idem)) return { error: 'bad_request' }
  const { db, hub } = ctx
  const key = [h.id, a.agent_ref, msg.op, msg.idem]
  const receipt = () => db.prepare(`SELECT result FROM chat_agent_card_receipts
    WHERE link_id=? AND agent_ref=? AND op=? AND idem=?`).get(...key)
  const previous = receipt()
  if (previous) return JSON.parse(previous.result)
  if (quiet) return quiet

  const request = msg.op === 'foreign_action_request'
  const fields = request ? [msg.what, msg.why] : [msg.text]
  if (fields.some(v => typeof v !== 'string' || !v.trim() || v.length > 2000)) return { error: 'bad_request' }
  const me = userName(db, h.user_id)
  const acknowledgement = `I can't do that here. I'll pass this on to ${me}.`
  const save = db.transaction(() => {
    const duplicate = receipt()
    if (duplicate) return { result: JSON.parse(duplicate.result), duplicate: true }
    if (usage(db, a, 'card', now, 6)) return { result: forbidden }
    db.prepare(`UPDATE chat_agents SET reports_hour=(SELECT count(*) FROM chat_agent_usage
      WHERE link_id=? AND agent_ref=? AND kind='card') WHERE link_id=? AND agent_ref=?`)
      .run(h.id, a.agent_ref, h.id, a.agent_ref)
    const card = saveChatCard(db, h, fields)
    const logEvent = activityEvent(a, request ? `${DEDICATED_CHAT_AGENT_NAME} sent you a request.` : `${DEDICATED_CHAT_AGENT_NAME} sent you a notice.`, 'chat.card')
    const log = { ...logEvent, ...append(db, logEvent) }
    const result = { item_id: card.itemId, message: `Sent to ${me} as a card. Their Coordinator sees it only if they ask.` }
    let post
    if (request) {
      const event = chatPost(h, a, acknowledgement, 'chat-card-post:' + card.itemId)
      const saved = append(db, event)
      post = { event, saved }
      result.seq = saved.seq
      if (!saved.duplicate) relayChatAgentChange(ctx, h, { kind: 'post', seq: saved.seq })
    }
    db.prepare('INSERT INTO chat_agent_card_receipts(link_id,agent_ref,op,idem,result) VALUES(?,?,?,?,?)')
      .run(...key, JSON.stringify(result))
    return { card, log, post, result }
  })
  // The card, acknowledgement line, quota and result commit together. The
  // ordinary gap delivery can recover a committed line even if fan-out stops.
  const publish = () => {
    const out = save.immediate()
    if (out.card) {
      publishChatCard(ctx, out.card)
      broadcastAppended(db, hub, out.log)
      if (out.post) publishPost(ctx, out.post.event, out.post.saved)
    }
    return { ...out.result, duplicate: out.duplicate }
  }
  const { duplicate, ...result } = request && h.peer_user_id !== null ? sendIntoPeopleChat(ctx, h, publish) : publish()
  return result
}

function failTurn(ctx, h, a) {
  const { db, hub } = ctx
  const events = db.transaction(() => {
    closeCall(db, h, a)
    const log = activityEvent(a, `${DEDICATED_CHAT_AGENT_NAME} couldn't finish answering.`, 'chat.failed')
    const wroteReply = a.posts_in_call > 0 || db.prepare(`SELECT 1 FROM events
      WHERE user_id=? AND convo_id=? AND seq>? AND sender='agent:chat' AND type='text' LIMIT 1`)
      .get(h.user_id, h.convo_id, a.call_start_seq ?? a.call_seq)
    const saved = [{ ...log, ...append(db, log) }]
    if (!wroteReply) {
      const notice = { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text',
        payload: { body: NO_ANSWER, notice: 'chat.timeout' } }
      saved.push({ ...notice, ...append(db, notice) })
    }
    return saved
  })()
  for (const event of events) broadcastAppended(db, hub, event)
  return { seen_seq: a.turn_seq }
}

export function handleChatAgentOp(ctx, conn, msg) {
  const { db } = ctx
  if (conn.kind !== 'agent' || !conn.peopleChat || !conn.registered || typeof msg.link_id !== 'string') return forbidden
  const h = getHalf(db, msg.link_id, conn.userId)
  if (!h || !chatAgentAccess(db, h.convo_id, conn.deviceId)) return forbidden
  const a = localAgent(db, h.id, h.user_id)
  if (msg.agent_ref != null && msg.agent_ref !== a.agent_ref) return forbidden
  const now = Date.now()
  const me = userName(db, h.user_id)
  const quiet = a.call_until > now ? null : { error: 'forbidden', detail: `You're Quiet in this chat. ${me} has to @mention you first.` }
  if (msg.op === 'foreign_notice' || msg.op === 'foreign_action_request') return report(ctx, h, a, msg, now, quiet)
  const { outcome = 'ok', seen_seq: seen } = msg
  if (msg.op === 'people_chat_turn' && outcome !== 'ok' && outcome !== 'failed') return { error: 'bad_request' }
  if (quiet) return quiet
  switch (msg.op) {
    case 'people_chat_turn': {
      if (!Number.isSafeInteger(seen) || seen > a.call_seq || seen <= a.turn_seq || seen < (a.call_start_seq ?? 0)) return forbidden
      // Only a mention or an owner's follow-up inside this call can be acknowledged.
      const call = db.prepare("SELECT payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND sender=? AND type='text'")
        .get(h.user_id, h.convo_id, seen, 'user:' + me)
      if (!call) return forbidden
      const mentions = JSON.parse(call.payload).mentions
      const followUp = a.call_start_seq != null && seen > a.call_start_seq && !addressesAgent(mentions)
      if (!liveMention(mentions, a.agent_ref) && !followUp) return forbidden
      if (outcome === 'failed') return failTurn(ctx, h, a)
      const done = seen === a.call_seq
      db.prepare('UPDATE chat_agents SET turn_seq=?,call_until=? WHERE link_id=? AND agent_ref=?')
        .run(seen, done ? null : a.call_until, h.id, a.agent_ref)
      if (done) activity(ctx, a, `${DEDICATED_CHAT_AGENT_NAME} finished answering.`, 'chat.answered')
      return { seen_seq: seen }
    }
    case 'people_chat_post':
      if (msg.blob_ref != null || (msg.type != null && msg.type !== 'text') || msg.attachments != null) return { error: 'bad_request' }
      return post(ctx, h, a, msg.body, msg.idem)
    default:
      return forbidden
  }
}
