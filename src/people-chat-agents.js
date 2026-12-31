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
import { agentRuntime, dedicatedAgentName, userName } from './people-chat-view.js'
import { homeTimeZone } from './time-zone.js'
import {
  getHalf, halfOfConvo, twinOf, addAgentRows, peopleChatCovers, liveContact, peopleChatAgentSystem,
  peopleChatSystem, line, announce, sendIntoPeopleChat, COPY_BODY_MAX,
} from './people-chats.js'
import { ASK, saveChatCard, publishChatCard } from './people-chat-cards.js'
import { activeLink, linkChanged, linkForAgent, linksWork, readSharedMission } from './people-chat-links.js'
import { MISSION_CHANGED, startWork } from './people-chat-work.js'
import { askSession, chatWay, liveSession, sessionKind, sessionRefusal } from './people-chat-session.js'

const HOUR = 3600000
const WINDOW = HOUR / 2
const CAPABILITY_WAIT = 90_000
const CALLS_PER_HOUR = 60
const POSTS_PER_MESSAGE = 5
const TAGS_PER_HOUR = 10
const CARDS_PER_HOUR = 20
const READS_PER_HOUR = 60
const liveMention = (mentions, ref) => mentions?.some(m => m.kind === 'agent' && m.ref === ref && !m.inert)
const addressesAgent = (mentions) => mentions?.some(m => m.kind === 'agent')
const localAgent = (db, id, uid) => db.prepare(`SELECT * FROM chat_agents WHERE link_id=? AND user_id=?
  AND remote=0 AND source='dedicated' AND state<>'removed'`).get(id, uid)

export function chatAvailable(db, h) {
  return h?.state === 'open' && peopleChatCovers(db, h.user_id) && (h.peer_user_id === null || peopleChatCovers(db, h.peer_user_id))
    && !isPanicLocked(db, h.user_id) && !isPanicLocked(db, h.peer_user_id) && liveContact(db, h)
}

// Why a message for the person's own agent cannot be taken, or null. Asked
// before the message is saved, so a refusal leaves it in the app's box.
export function ownAgentRefusal(ctx, half) {
  if (half.state !== 'open') return 'your agent can join once the chat is open'
  if (chatWay(ctx.db, half) === 'session') return sessionRefusal(ctx, half)
  activateChatAgent(ctx, half)
  const a = localAgent(ctx.db, half.id, half.user_id)
  if (chatAvailable(ctx.db, half) && a?.state === 'active' && a.mode === 'quiet') return null
  return `your agent can't join this chat right now. Tap Talk to ${half.peer_name} to write to ${half.peer_name}`
}

function eligibleBox(db, uid, id) {
  return db.prepare(`SELECT id,name,wake_refused_at,last_seen_at FROM devices
    WHERE user_id=? AND id=? AND kind='agent' AND private=0 AND protected=0`).get(uid, id)
}

function capable(db, uid, id) {
  return !!eligibleBox(db, uid, id) && !!deviceFeatures(db, id)?.includes('people_chat')
}

// Whether one of the person's boxes offers the per-chat agent at all.
export const oldAgentOffered = (db, uid) => db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='agent' AND features IS NOT NULL").pluck().all(uid).some((id) => capable(db, uid, id))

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

function chooseBox(ctx, uid, excluded = null) {
  const { db } = ctx
  const coord = getCoordinatorConvoId(db, uid)
  const rows = db.prepare(`SELECT id,name,wake_refused_at FROM devices WHERE user_id=? AND kind='agent'
    AND private=0 AND protected=0 AND features IS NOT NULL
    ORDER BY id IS (SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?) DESC,
      last_seen_at DESC, id DESC`).all(uid, coord, uid)
  return rows.find(d => d.id !== excluded && deviceFeatures(db, d.id)?.includes('people_chat') && reachable(ctx, uid, d))
}

// Active means selectable. Neither a device nor a workspace is bound until
// the first live mention. Re-evaluate idle rows after a bridge upgrade. A
// session (src/people-chat-session.js) needs no box that is on: its agent is
// there from the start. → whether something changed.
export function activateChatAgent(ctx, half) {
  if (!chatAvailable(ctx.db, half)) return false
  if (chatWay(ctx.db, half) === 'session') return useAgent(ctx, half, sessionKind(ctx.db, half))
  const a = localAgent(ctx.db, half.id, half.user_id)
  const box = a?.state === 'idle' && chooseBox(ctx, half.user_id)
  return box ? activate(ctx, half, a, box) : false
}

// The agent is called what the bridge that runs it says it is; before the
// first message, the bridge that would run it. → whether the name changed.
function nameAgent(db, a, deviceId) {
  const h = { id: a.link_id, user_id: a.user_id }
  if (liveSession(db, h) || chatWay(db, h) === 'session') return false
  return setRuntime(db, a, agentRuntime(deviceFeatures(db, deviceId)))
}

function setRuntime(db, a, runtime) {
  return db.prepare('UPDATE chat_agents SET runtime=? WHERE link_id=? AND agent_ref=? AND runtime IS NOT ?')
    .run(runtime, a.link_id, a.agent_ref, runtime).changes > 0
}

function activate(ctx, half, a, box) {
  const { db } = ctx
  return db.transaction(() => {
    const changed = db.prepare("UPDATE chat_agents SET state='active' WHERE link_id=? AND agent_ref=? AND state='idle'")
      .run(a.link_id, a.agent_ref).changes > 0
    if (changed) {
      nameAgent(db, a, box.id)
      relayChatAgentChange(ctx, half, { kind: 'agents' })
    }
    return changed
  })()
}

// The person's agent in this chat is now a session of `kind`. Its posts go out
// under the same agent as before, or a first one when the chat had none.
// → whether something changed.
export function useAgent(ctx, half, kind, now = Date.now()) {
  const { db } = ctx
  if (!localAgent(db, half.id, half.user_id)) addAgentRows(db, half, null, now)
  const a = localAgent(db, half.id, half.user_id)
  const active = db.prepare("UPDATE chat_agents SET state='active' WHERE link_id=? AND agent_ref=? AND state='idle'").run(a.link_id, a.agent_ref).changes > 0
  const named = setRuntime(db, a, kind === 'claude' ? null : kind)
  if (active) relayChatAgentChange(ctx, half, { kind: 'agents' })
  return active || named
}

// Inside a transaction: closes the call the per-chat agent still has open.
// → the line about messages it leaves without an answer, or null.
export function endOldCall(db, h) {
  const a = localAgent(db, h.id, h.user_id)
  return a?.call_until != null && closeCall(db, h, a).changes ? closingLine(db, h, a, false) : null
}

function validAssignment(db, h, a, deviceId) {
  if (!chatAvailable(db, h) || !eligibleBox(db, h.user_id, deviceId) ||
    a?.source !== 'dedicated' || a.state !== 'active' || a.mode !== 'quiet' ||
    a.device_id !== deviceId || !a.agent_convo_id) return false
  const get = db.prepare('SELECT system FROM conversations WHERE id=? AND owner_user_id=?')
  return get.get(h.convo_id, h.user_id)?.system === peopleChatSystem(h.id)
    && get.get(a.agent_convo_id, h.user_id)?.system === peopleChatAgentSystem(h.id)
}

function validBinding(db, h, a, deviceId) {
  return validAssignment(db, h, a, deviceId) && deviceFeatures(db, deviceId)?.includes('people_chat')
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
  // `+user_id` in this file's events queries keeps SQLite on (convo_id, seq),
  // as in inbound.js: it otherwise reads every event the user has.
  // A `chat.private` row, which a later version writes, is for its person
  // alone; this agent could repeat it to the other one.
  return db.prepare(`SELECT seq,convo_id,ts,sender,type,payload FROM events
    WHERE +user_id=? AND convo_id=? AND type='text' AND seq>? AND seq<=?
    AND json_extract(payload,'$.notice') IS NOT 'chat.private' ORDER BY seq LIMIT ?`)
    .all(who.userId, convoId, +after, gate.read, Math.min(50, limit)).map(e => {
      const payload = JSON.parse(e.payload)
      delete payload.local_id
      // What a work session wrote is for its person alone; this agent could
      // repeat it to the other one (src/people-chat-work.js).
      delete payload.work
      return toEventShape({ ...e, payload })
    })
}

function inactiveEntry(a, state) {
  return { link_id: a.link_id, agent_ref: a.agent_ref, agent_convo_id: a.agent_convo_id, mode: 'quiet',
    call_seq: null, call_until: null, turn_seq: 0, state }
}

export function agentHelloChats(db, conn) {
  const { userId, deviceId } = conn
  if (!conn.peopleChat || !peopleChatCovers(db, userId) || !capable(db, userId, deviceId) || isPanicLocked(db, userId)) return {}
  const entries = db.prepare(`SELECT d.*, a.state AS agent_state, h.state AS chat_state FROM chat_agent_departures d
    JOIN chat_agents a ON a.link_id=d.link_id AND a.agent_ref=d.agent_ref
    JOIN chat_sides h ON h.id=a.link_id AND h.user_id=a.user_id
    WHERE d.device_id=? AND a.user_id=? AND a.remote=0`).all(deviceId, userId)
    .map(a => inactiveEntry(a, a.agent_state === 'removed' || a.chat_state === 'ended' ? 'ended' : 'detached'))
  for (const a of db.prepare('SELECT * FROM chat_agents WHERE user_id=? AND device_id=? AND remote=0').all(userId, deviceId)) {
    const h = getHalf(db, a.link_id, userId)
    if (!h || (h.peer_user_id !== null && !peopleChatCovers(db, h.peer_user_id))) continue
    if (a.state === 'removed' || h.state === 'ended') entries.push(inactiveEntry(a, 'ended'))
    else if (requeueAsks(db, h, a)) continue
    else if (a.started_at && chatAgentAccess(db, h?.convo_id, deviceId)) {
      const delivered = a.call_until == null ? [] : deliveredAsks(db, a)
      entries.push({ ...inactiveEntry(a, a.state), convo_id: h.convo_id, mode: a.mode, call_seq: a.call_seq,
        call_until: a.call_until, turn_seq: a.turn_seq, ...(a.posted_ask_seq === a.call_seq ? { posted: true } : {}),
        ...(delivered.length ? { delivered_seqs: delivered } : {}), ...linkField(db, conn, h) })
    }
  }
  return { people_chats: entries }
}

// The hello entry names only the newest message of an open call. When earlier
// ones for the agent have no finished turn, queue from the oldest: each is
// called by name once the socket is registered, and a bridge ignores a call
// it already works on. → whether the call is queued.
function requeueAsks(db, h, a) {
  if (!a.started_at || a.state !== 'active' || !(a.call_until > Date.now())) return false
  const [oldest] = ownAsks(db, h, a)
  if (!(oldest < (a.pending_seq ?? a.call_seq))) return false
  db.prepare('UPDATE chat_agents SET pending_seq=? WHERE link_id=? AND agent_ref=?').run(oldest, a.link_id, a.agent_ref)
  return true
}

// What the chat is linked to, for a bridge whose chat agent can use it.
function linkField(db, conn, h) {
  const link = conn.peopleChatWork ? linkForAgent(db, h) : null
  return link ? { link } : {}
}

function frame(ctx, a, event, extra = {}) {
  const c = socket(ctx.hub, a.user_id, a.device_id)
  if (!c?.peopleChat || isPanicLocked(ctx.db, a.user_id) || !peopleChatCovers(ctx.db, a.user_id)
    || (event !== 'detached' && !capable(ctx.db, a.user_id, a.device_id))) return false
  c.ws.send(JSON.stringify({ kind: 'people_chat', event, link_id: a.link_id, agent_ref: a.agent_ref, ...extra,
    ...(event === 'called' ? linkField(ctx.db, c, getHalf(ctx.db, a.link_id, a.user_id)) : {}) }))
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
  for (const a of db.prepare(`SELECT link_id, user_id, agent_ref, device_id FROM chat_agents
    WHERE link_id=@id AND remote=0 AND device_id IS NOT NULL
    UNION SELECT a.link_id, a.user_id, a.agent_ref, d.device_id FROM chat_agent_departures d
    JOIN chat_agents a ON a.link_id=d.link_id AND a.agent_ref=d.agent_ref
    WHERE d.link_id=@id AND a.remote=0`).all({ id: linkId })) {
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

function forgetBox(ctx, h, a, replacement = null, announceLoss = true) {
  const { db } = ctx
  const waiting = replacement && unanswered(db, h, a)[0]
  db.transaction(() => {
    db.prepare('INSERT OR REPLACE INTO chat_agent_departures VALUES(?,?,?,?)').run(a.device_id, h.id, a.agent_ref, a.agent_convo_id)
    db.prepare(`UPDATE chat_agents SET device_id=?, started_at=NULL, call_seq=?, call_until=?,
      pending_seq=?, call_start_seq=?, turn_seq=0, turn_seq_at_ask=0, capability_wait_until=NULL, posts_in_call=?
      WHERE link_id=? AND agent_ref=?`).run(replacement?.id ?? null,
      replacement ? a.call_seq : null, replacement ? a.call_until : null,
      replacement ? waiting ?? (a.pending_seq > a.turn_seq && !hasDelivery(db, a, a.pending_seq) ? a.pending_seq : a.call_seq) : null,
      replacement ? a.call_start_seq : null,
      replacement ? a.posts_in_call : 0, h.id, a.agent_ref)
    if (replacement) {
      clearDeparture(db, a, replacement.id)
      nameAgent(db, a, replacement.id)
    }
  })()
  frame(ctx, a, 'detached', { state: 'detached' })
  if (announceLoss) line(ctx, h, 'Your agent will start fresh next time. The computer it ran on is no longer available.', 'chat.agent_gone')
  announce(ctx, h)
}

function clearDeparture(db, a, deviceId) {
  db.prepare('DELETE FROM chat_agent_departures WHERE device_id=? AND link_id=? AND agent_ref=?')
    .run(deviceId, a.link_id, a.agent_ref)
}

function closeCall(db, h, a) {
  return db.prepare(`UPDATE chat_agents SET call_until=NULL, pending_seq=NULL, capability_wait_until=NULL
    WHERE link_id=? AND agent_ref=? AND call_seq=? AND call_until IS NOT NULL`).run(h.id, a.agent_ref, a.call_seq)
}

function repliedToLatestAsk(db, h, a) {
  if (hasDelivery(db, a, a.call_seq)) return true
  if (a.posted_ask_seq != null) return a.posted_ask_seq === a.call_seq
  // Calls already open when the journal was upgraded have no ask on their posts.
  return db.prepare(`SELECT 1 FROM events WHERE +user_id=? AND convo_id=? AND seq>?
    AND sender='agent:chat' AND type='text' LIMIT 1`).get(h.user_id, h.convo_id, a.call_seq)
}

// The owner's own message at `seq` in their own log: its payload, or null.
function ownerMessage(db, h, seq) {
  const ev = db.prepare("SELECT payload FROM events WHERE user_id=? AND convo_id=? AND seq=? AND sender=? AND type='text'")
    .get(h.user_id, h.convo_id, seq, 'user:' + userName(db, h.user_id))
  return ev ? JSON.parse(ev.payload) : null
}

// A message without `to` that is for the agent: a live mention, or one that
// goes on with a call that began with a mention.
const isOldAsk = (db, h, a, seq, { to, mentions }) => to == null && seq <= a.call_seq && (liveMention(mentions, a.agent_ref) ||
  (a.call_start_seq != null && seq > a.call_start_seq && !addressesAgent(mentions) && !beganWithOwn(db, h, a)))

// The owner's messages to their own agent in the call that are not settled,
// oldest first. Each gets a turn of its own. One without `to` counts when a
// message with `to: "own"` comes next: a later one of its own kind takes its
// place, but that one does not.
function ownAsks(db, h, a, through = a.call_seq ?? 0) {
  const asks = db.prepare(`SELECT seq, payload FROM events e WHERE +user_id=? AND convo_id=? AND type='text' AND sender=?
    AND seq>? AND json_extract(payload,'$.to') IS NOT 'peer'
    AND NOT EXISTS (SELECT 1 FROM chat_agent_settled s WHERE s.link_id=? AND s.agent_ref=? AND s.ask_seq=e.seq) ORDER BY seq`)
    .all(h.user_id, h.convo_id, 'user:' + userName(db, h.user_id), Math.max(a.turn_seq, (a.call_start_seq ?? 0) - 1), a.link_id, a.agent_ref)
    .map(({ seq, payload }) => ({ ...JSON.parse(payload), seq }))
    .filter(m => m.to === 'own' || isOldAsk(db, h, a, m.seq, m))
  return asks.filter((m, i) => m.seq <= through && (m.to === 'own' || asks[i + 1]?.to === 'own')).map(m => m.seq)
}

const unanswered = (db, h, a, through) => ownAsks(db, h, a, through).filter(seq => !hasDelivery(db, a, seq))

// A message is settled once its turn finished or its sender got a line about
// it. It is never called again, whatever happens to the call or the computer.
function settle(db, a, seqs) {
  const add = db.prepare('INSERT OR IGNORE INTO chat_agent_settled VALUES(?,?,?)')
  for (const seq of seqs) add.run(a.link_id, a.agent_ref, seq)
}

const lastSettled = (db, a) => db.prepare('SELECT max(ask_seq) FROM chat_agent_settled WHERE link_id=? AND agent_ref=?').pluck()
  .get(a.link_id, a.agent_ref) ?? 0
const isSettled = (db, a, seq) => !!db.prepare('SELECT 1 FROM chat_agent_settled WHERE link_id=? AND agent_ref=? AND ask_seq=?')
  .get(a.link_id, a.agent_ref, seq)

// Why the agent got no turn, when its bridge says its sign-in ended: on a
// failed turn, as the error of a refused start, or in the hello, where
// `people_chat_signed_out` stands in for `people_chat`. Any other reason
// reads as none.
const SIGNED_OUT = 'signed_out'
const SIGNED_OUT_FEATURE = 'people_chat_signed_out'
function signInEnded(db, a) {
  const boxes = (a.device_id != null ? [{ id: a.device_id }]
    : db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='agent' AND private=0 AND protected=0 AND features IS NOT NULL").all(a.user_id))
    .map(d => deviceFeatures(db, d.id) ?? [])
  return !boxes.some(f => f.includes('people_chat')) && boxes.some(f => f.includes(SIGNED_OUT_FEATURE))
}

// `count`: how many messages to the agent the line is about. The words fit the
// app that asked: one that sends no `to` (0) has only the @mention to try
// again with.
function noAnswerEvent(h, a, count, signedOut) {
  const name = dedicatedAgentName(a)
  const body = signedOut ? `${name} needs to sign in again on your computer. ${count
    ? `Then send your ${count > 1 ? 'last messages' : 'message'} again, or tap Talk to ${h.peer_name}.` : `Then try again with @${name}.`}`
    : count ? `${name} couldn't answer${count > 1 ? ' your last messages' : ''}. It may be offline or at its usage limit. Send your message again, or tap Talk to ${h.peer_name}.`
    : `${name} couldn't answer right now. Try again with @${name}.`
  return { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text', payload: { body, notice: 'chat.timeout', ...(signedOut ? { reason: SIGNED_OUT } : {}) } }
}

// The line about messages that get no turn, saved with the messages settled.
function refuseAsks(ctx, h, a, seqs, event) {
  const { db, hub } = ctx
  const saved = db.transaction(() => {
    settle(db, a, seqs)
    return append(db, event)
  })()
  broadcastAppended(db, hub, { ...event, ...saved })
}

// Inside the transaction that closes a call: settles all its messages, and
// appends the one line about those still without an answer, if any.
function closingLine(db, h, a, signedOut = signInEnded(db, a)) {
  const open = unanswered(db, h, a)
  const silent = open.length > 0 || !repliedToLatestAsk(db, h, a)
  settle(db, a, ownAsks(db, h, a))
  if (!silent) return null
  const event = noAnswerEvent(h, a, open.length, signedOut)
  return { ...event, ...append(db, event) }
}

function timeout(ctx, h, a, signedOut) {
  const { db, hub } = ctx
  const notice = db.transaction(() => closeCall(db, h, a).changes ? closingLine(db, h, a, signedOut) : null)()
  if (notice) broadcastAppended(db, hub, notice)
}

function expireCapabilityWait(ctx, h, a) {
  const waits = unanswered(ctx.db, h, a).length > 0 || !repliedToLatestAsk(ctx.db, h, a)
  const replacement = !waits ? null : chooseBox(ctx, h.user_id, a.device_id)
  if (!replacement) timeout(ctx, h, a)
  forgetBox(ctx, h, a, replacement, !!replacement)
  if (replacement && !wakeIfOffline(ctx, h.user_id, replacement.id)) dispatch(ctx, localAgent(ctx.db, h.id, h.user_id))
}

export function sweepChatCalls(ctx, now = Date.now()) {
  const { db } = ctx
  for (const a of db.prepare("SELECT * FROM chat_agents WHERE call_until<=? AND state='active' ORDER BY call_until LIMIT 100").all(now)) {
    const h = getHalf(db, a.link_id, a.user_id)
    if (chatAvailable(db, h)) timeout(ctx, h, a)
    else if (peopleChatCovers(db, a.user_id)) closeCall(db, h, a)
  }
  for (const a of db.prepare(`SELECT * FROM chat_agents WHERE capability_wait_until<=?
    AND state='active' ORDER BY capability_wait_until LIMIT 100`).all(now)) {
    const h = getHalf(db, a.link_id, a.user_id)
    if (chatAvailable(db, h) && a.call_until > now) expireCapabilityWait(ctx, h, a)
    else if (peopleChatCovers(db, a.user_id)) closeCall(db, h, a)
  }
}

// A persisted deadline survives restart. Keep one timer for the next due
// wait, so capability recovery does not depend on the slower expiry sweep.
const capabilityTimers = new WeakMap()
export function scheduleChatCapabilityWait(ctx, after = 0) {
  const { db } = ctx
  const at = db.prepare(`SELECT min(capability_wait_until) AS at FROM chat_agents
    WHERE capability_wait_until>? AND state='active'`).get(after).at
  const scheduled = capabilityTimers.get(db)
  if (at == null || (scheduled && scheduled.at <= at)) return
  clearTimeout(scheduled?.timer)
  const timer = setTimeout(() => {
    capabilityTimers.delete(db)
    if (!db.open) return
    try {
      const now = Date.now()
      sweepChatCalls(ctx, now)
      // Disabled accounts keep their existing rows. The periodic sweep
      // picks them up if they become eligible again.
      scheduleChatCapabilityWait(ctx, now)
    } catch (err) {
      console.error('people chat capability wait failed', err)
    }
  }, Math.max(1, at - Date.now()))
  timer.unref()
  capabilityTimers.set(db, { at, timer })
}

export function restoreChatCapabilityWaits(ctx, now = Date.now()) {
  const until = now + CAPABILITY_WAIT
  ctx.db.prepare(`UPDATE chat_agents SET capability_wait_until=?
    WHERE capability_wait_until IS NOT NULL AND call_until>? AND state='active'`).run(until, now)
  sweepChatCalls(ctx, now)
  scheduleChatCapabilityWait(ctx)
}

// Offline calls survive a journal restart. Reconnection can queue an
// existing call for redelivery without opening a new call or moving its deadline.
export function resumeChatStarts(ctx, conn) {
  const { db, hub } = ctx
  const { deviceId, userId } = conn
  if (!peopleChatCovers(db, userId) || isPanicLocked(db, userId) ||
    !eligibleBox(db, userId, deviceId) || socket(hub, userId, deviceId) !== conn) return
  const now = Date.now()
  if (!conn.peopleChat) {
    for (const a of db.prepare(`SELECT * FROM chat_agents WHERE device_id=? AND user_id=?
      AND state='active' AND remote=0 AND source='dedicated' AND call_until>? AND capability_wait_until IS NULL`).all(deviceId, userId, now)) {
      if (!chatAvailable(db, getHalf(db, a.link_id, userId))) continue
      db.prepare(`UPDATE chat_agents SET capability_wait_until=?, pending_seq=COALESCE(pending_seq, call_seq)
        WHERE link_id=? AND agent_ref=?`).run(now + CAPABILITY_WAIT, a.link_id, a.agent_ref)
    }
    scheduleChatCapabilityWait(ctx)
    return
  }
  const next = chooseBox(ctx, userId) ?? { id: deviceId }
  for (const a of db.prepare(`SELECT link_id,agent_ref,device_id FROM chat_agents WHERE user_id=?
    AND state='active' AND remote=0 AND source='dedicated' AND (device_id IS NULL OR device_id=?)`).all(userId, deviceId)) {
    const h = getHalf(db, a.link_id, userId)
    if (chatAvailable(db, h) && nameAgent(db, a, a.device_id ?? next.id)) announce(ctx, h)
  }
  for (const a of db.prepare(`SELECT link_id,agent_ref FROM chat_agents WHERE user_id=?
    AND state='idle' AND remote=0 AND source='dedicated'`).all(userId)) {
    const h = getHalf(db, a.link_id, userId)
    if (!chatAvailable(db, h) || !activate(ctx, h, a, next)) continue
    announce(ctx, h)
    announce(ctx, twinOf(db, h))
  }
  for (const a of db.prepare(`SELECT * FROM chat_agents WHERE device_id=? AND user_id=?
    AND pending_seq IS NOT NULL AND state='active' AND remote=0 AND source='dedicated'`).all(deviceId, userId)) {
    const h = getHalf(db, a.link_id, userId)
    if (!chatAvailable(db, h) || a.call_until <= now) continue
    if (a.capability_wait_until != null && a.capability_wait_until <= now) expireCapabilityWait(ctx, h, a)
    else dispatch(ctx, a)
  }
}

function dispatch(ctx, a) {
  deliverCall(ctx, a).catch(err => {
    console.error('people chat start failed', err)
    if (!ctx.db.open) return
    const h = getHalf(ctx.db, a.link_id, a.user_id)
    if (chatAvailable(ctx.db, h)) timeout(ctx, h, a)
  })
}

const starting = new WeakMap()
async function deliverCall(ctx, a) {
  const { db, hub, broker, spawnStartTimeoutMs } = ctx
  const h = getHalf(db, a.link_id, a.user_id)
  const now = Date.now()
  if (!a.pending_seq || a.call_until <= now || (a.capability_wait_until != null && a.capability_wait_until <= now) ||
    !validBinding(db, h, a, a.device_id) || !socket(hub, a.user_id, a.device_id)?.peopleChat) return
  const clearWait = () => {
    if (a.capability_wait_until != null) {
      db.prepare('UPDATE chat_agents SET capability_wait_until=NULL WHERE link_id=? AND agent_ref=?').run(h.id, a.agent_ref)
    }
  }
  if (!a.started_at) {
    let pending = starting.get(db)
    if (!pending) starting.set(db, pending = new Set())
    const key = a.agent_ref + ':' + a.device_id
    if (pending.has(key)) return
    pending.add(key)
    let reply
    try {
      clearWait()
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
    if (current.capability_wait_until != null || current.call_start_seq !== a.call_start_seq) {
      // A capability check or a new call superseded this start RPC.
      if (socket(hub, a.user_id, a.device_id)?.peopleChat) dispatch(ctx, current)
      return
    }
    if (!reply.ok || current.call_until <= Date.now()) return timeout(ctx, h, current, reply.error?.code === SIGNED_OUT || undefined)
    db.transaction(() => {
      db.prepare('UPDATE chat_agents SET started_at=? WHERE link_id=? AND agent_ref=?').run(Date.now(), h.id, a.agent_ref)
      relayChatAgentChange(ctx, h, { kind: 'agents' })
    })()
    a = current
    announce(ctx, h)
    announce(ctx, twinOf(db, h))
  } else clearWait()
  if (!chatAvailable(db, getHalf(db, h.id, h.user_id)) || a.call_until <= Date.now()) return
  const called = seq => frame(ctx, a, 'called', { convo_id: h.convo_id, call_seq: seq, from_seq: a.turn_seq,
    call_until: a.call_until, ...(a.posted_ask_seq === seq ? { posted: true } : {}),
    ...(hasDelivery(db, a, seq) ? { delivered: true } : {}) })
  // An owner can write again while the start RPC is still in flight. Deliver
  // the initiating message, then every later one meant for the agent.
  const waiting = [...new Set([a.pending_seq, ...ownAsks(db, h, a).filter(seq => seq > a.pending_seq), a.call_seq])]
  if (waiting.every(called)) {
    db.prepare('UPDATE chat_agents SET pending_seq=NULL WHERE link_id=? AND agent_ref=? AND pending_seq=?').run(h.id, a.agent_ref, a.pending_seq)
  }
}

// Counts one use, unless the hour is full: then → when a slot frees.
function usage(db, a, kind, now, max) {
  const until = usageFull(db, a, kind, now, max)
  if (!until) db.prepare('INSERT INTO chat_agent_usage VALUES(?,?,?,?)').run(a.link_id, a.agent_ref, kind, now)
  return until
}

function usageFull(db, a, kind, now, max) {
  db.prepare('DELETE FROM chat_agent_usage WHERE link_id=? AND agent_ref=? AND kind=? AND at<=?').run(a.link_id, a.agent_ref, kind, now - HOUR)
  const rows = db.prepare('SELECT at FROM chat_agent_usage WHERE link_id=? AND agent_ref=? AND kind=? ORDER BY at').all(a.link_id, a.agent_ref, kind)
  return rows.length >= max ? rows[0].at + HOUR : null
}

// Called only after the socket's client send has committed. Read the stored
// event back so a duplicate, a different sender or a forged chip cannot
// borrow authority from the inbound frame. Only a message the owner wrote to
// their own agent (or, from an app that sends no `to`, a live mention) opens a
// call. Copies never come through here, whatever fields they carry.
export function onChatOwnerSend(ctx, conn, half, sent) {
  const { db } = ctx
  if (conn.kind !== 'client' || sent.duplicate || conn.userId !== half.user_id) return
  const h = getHalf(db, half.id, conn.userId)
  if (!chatAvailable(db, h) || h.convo_id !== half.convo_id) return
  const message = ownerMessage(db, h, sent.seq)
  if (!message || message.to === 'peer') return
  const a = localAgent(db, h.id, h.user_id)
  if (!a && chatWay(db, h) !== 'session') return
  const { mentions } = message
  const own = message.to === 'own'
  if (chatWay(db, h) === 'session') {
    if (own || liveMention(mentions, a?.agent_ref)) askSession(ctx, h, sent.seq)
    return
  }
  const mentioned = own || liveMention(mentions, a.agent_ref)
  if (a.state === 'idle' && mentions?.some(m => m.kind === 'agent' && m.ref === a.agent_ref)) return unavailable(ctx, h)
  if (a.state !== 'active' || a.mode !== 'quiet' || sent.seq <= (a.call_seq ?? 0)) return
  const now = Date.now()
  const boundBox = a.device_id == null ? null : eligibleBox(db, h.user_id, a.device_id)
  const online = boundBox && socket(ctx.hub, h.user_id, boundBox.id)
  const keptBox = boundBox && deviceFeatures(db, boundBox.id)?.includes('people_chat') && (!online || online.peopleChat)
  const probing = !!(boundBox && (online ? !keptBox : boundBox.last_seen_at > now - CAPABILITY_WAIT)
    && (a.capability_wait_until == null || a.capability_wait_until > now))
  const continuing = (keptBox || probing) && a.call_until > now
  if (!mentioned) {
    if (!continuing || addressesAgent(mentions) || beganWithOwn(db, h, a)) return
    const startsTurn = a.turn_seq >= (a.call_start_seq ?? a.call_seq) && a.turn_seq > (a.turn_seq_at_ask ?? 0)
    if (startsTurn && !takeCallSlot(ctx, h, a, now, sent.seq)) return
    db.prepare(`UPDATE chat_agents SET call_seq=?,pending_seq=COALESCE(pending_seq, ?),
      call_start_seq=COALESCE(call_start_seq, ?),turn_seq_at_ask=?,updated_at=? WHERE link_id=? AND agent_ref=?`)
      .run(sent.seq, sent.seq, a.call_seq, a.turn_seq, now, h.id, a.agent_ref)
    dispatch(ctx, localAgent(db, h.id, h.user_id))
    return
  }
  const box = keptBox || probing ? boundBox : chooseBox(ctx, h.user_id, a.device_id)
  if (keptBox && !probing && !reachable(ctx, h.user_id, box)) {
    const expired = a.call_until != null && a.call_until <= now
    const lost = expired ? unanswered(db, h, a) : []
    if (expired) closeCall(db, h, a)
    return refuseAsks(ctx, h, a, [...lost, sent.seq], noAnswerEvent(h, a, lost.length + (own ? 1 : 0), false))
  }
  if (a.call_until && a.call_until <= now) timeout(ctx, h, a)
  if (!box) {
    const lost = a.call_until > now ? unanswered(db, h, a) : []
    const signedOut = signInEnded(db, a)
    if (a.device_id != null) forgetBox(ctx, h, a, null, false)
    return own ? refuseAsks(ctx, h, a, [...lost, sent.seq], noAnswerEvent(h, a, lost.length + 1, signedOut)) : unavailable(ctx, h)
  }
  // Checked here too: what an unbound chat would run on may have changed.
  const renamed = !probing && nameAgent(db, a, box.id)
  if (renamed) announce(ctx, h)
  if (!takeCallSlot(ctx, h, renamed ? localAgent(db, h.id, h.user_id) : a, now, sent.seq)) return
  // Messages to the agent that still wait go first, on a new box too.
  const open = a.call_until > now
  const waiting = !open ? null : !continuing ? unanswered(db, h, a)[0]
    : a.pending_seq && ownAsks(db, h, a).find(seq => seq >= a.pending_seq)
  const callStart = continuing ? a.call_start_seq : waiting ?? sent.seq
  if (a.device_id != null && !keptBox && !probing) forgetBox(ctx, h, a)
  const log = a.agent_convo_id ?? workspace(ctx, h)
  const waitUntil = probing ? (a.capability_wait_until ?? now + CAPABILITY_WAIT) : null
  db.prepare(`UPDATE chat_agents SET device_id=?,agent_convo_id=?,call_seq=?,call_until=?,pending_seq=?,
    call_start_seq=?,posts_in_call=?,capability_wait_until=?,turn_seq_at_ask=?,updated_at=? WHERE link_id=? AND agent_ref=?`)
    .run(box.id, log, sent.seq, now + WINDOW, waiting ?? sent.seq, callStart,
      continuing ? a.posts_in_call : 0, waitUntil, keptBox || probing ? a.turn_seq : 0, now, h.id, a.agent_ref)
  clearDeparture(db, a, box.id)
  if (!continuing) clearDeliveries(db, a, callStart - 1)
  const bound = localAgent(db, h.id, h.user_id)
  activity(ctx, bound, `${userName(db, h.user_id)} called ${dedicatedAgentName(bound)}.`, 'chat.called')
  if (a.device_id !== box.id) {
    announce(ctx, h)
    announce(ctx, twinOf(db, h))
  }
  if (probing) scheduleChatCapabilityWait(ctx)
  if ((!probing || keptBox) && !wakeIfOffline(ctx, h.user_id, box.id)) dispatch(ctx, bound)
}

// The app sends a message again that the journal saved. If the journal stopped
// before it got to the call, the call opens now. Not for a message older than
// one already called or settled, nor once its sender was told to send it again.
export function resumeOwnerSend(ctx, conn, half, { seq }) {
  const { db } = ctx
  const h = getHalf(db, half.id, conn.userId)
  const a = h && (localAgent(db, h.id, h.user_id) ?? (chatWay(db, h) === 'session' ? { link_id: h.id, turn_seq: 0 } : null))
  if (!a || seq <= Math.max(a.call_seq ?? 0, a.turn_seq, a.posted_ask_seq ?? 0, lastSettled(db, a)) || ownerMessage(db, h, seq)?.to !== 'own') return
  if (db.prepare('SELECT ts FROM events WHERE user_id=? AND seq=?').get(h.user_id, seq).ts <= Date.now() - WINDOW) return
  onChatOwnerSend(ctx, conn, half, { seq })
}

// A message without `to` is for the other person. It goes on with a call only
// when the call began the old way, with a mention.
const beganWithOwn = (db, h, a) => ownerMessage(db, h, a.call_start_seq ?? a.call_seq)?.to === 'own'

function takeCallSlot(ctx, h, a, now, seq) {
  const { db } = ctx
  const until = usage(db, a, 'call', now, CALLS_PER_HOUR)
  if (!until) {
    db.prepare(`UPDATE chat_agents SET calls_hour=(SELECT count(*) FROM chat_agent_usage
      WHERE link_id=? AND agent_ref=? AND kind='call') WHERE link_id=? AND agent_ref=?`)
      .run(h.id, a.agent_ref, h.id, a.agent_ref)
    return true
  }
  refuseAsks(ctx, h, a, [seq], breakEvent(db, h, a, until, now))
  return false
}

// After every message that found the hour full, on the owner's side only.
function breakEvent(db, h, a, until, now) {
  const zone = homeTimeZone(db, h.user_id)
  const minutes = Math.max(1, Math.ceil((until - now) / 60000))
  const when = zone
    ? 'until ' + new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(until)
    : `for about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  return { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text',
    payload: { body: `${dedicatedAgentName(a)} is taking a break ${when}. Your message was not answered.`, notice: 'chat.break' } }
}

function unavailable(ctx, h) {
  line(ctx, h, "Your agent can't join right now: none of your computers can run it.", 'chat.unavailable')
}

const forbidden = { error: 'forbidden' }
const validIdem = (idem) => typeof idem === 'string' && !!idem.trim() && idem.length <= 128

export function chatPost(h, a, body, idemKey, { to, mentions } = {}) {
  return { userId: h.user_id, convoId: h.convo_id, sender: 'agent:chat', type: 'text',
    payload: { body, agent_ref: a.agent_ref, ...(to ? { to } : {}), ...(mentions ? { mentions } : {}) }, idemKey }
}

// A message passed on to the other person starts with their name. The
// journal writes it, so the agent can address nobody else.
export function addressPeer(h, body) {
  const tag = '@' + h.peer_name
  const text = body.trimStart()
  const tagged = text.startsWith(tag) && /^(?:[\s,:]|$)/.test(text.slice(tag.length))
  return { body: tagged ? text : `${tag} ${text}`, mentions: [{ kind: 'person', ref: 'peer', start: 0, len: tag.length }] }
}

export function publishPost(ctx, event, saved) {
  broadcastAppended(ctx.db, ctx.hub, { ...event, ...saved })
  ctx.pushPipeline?.onAppend(event.userId, toEventShape({ ...event, ...saved, convo_id: event.convoId }), null)
}

// No generic publish, attachment handling or inherited payload. The gap
// and retry path copies the stamped text exactly as it copies human text.
// `to` is null for a bridge that does not say who a post is for.
function post(ctx, h, a, text, idem, askSeq, to) {
  const { db, hub } = ctx
  if (typeof text !== 'string' || !validIdem(idem) || !cleanBody(text).body.trim()) return { error: 'bad_request' }
  const forPeer = to === 'peer'
  const { body, mentions } = forPeer ? addressPeer(h, text) : { body: text }
  const { limitError } = cleanBody(body)
  if (limitError) return { error: 'bad_request', detail: limitError }
  const userId = h.user_id
  const convoId = h.convo_id
  const idemKey = 'chat-post:' + a.agent_ref + ':' + idem
  const previous = db.prepare('SELECT seq,payload FROM events WHERE user_id=? AND convo_id=? AND idem_key=?').get(userId, convoId, idemKey)
  if (previous) {
    const saved = JSON.parse(previous.payload)
    if (saved.body !== body || (saved.to === 'peer') !== forPeer) return { error: 'conflict' }
    return { seq: previous.seq, duplicate: true, ...(saved.to ? { to: saved.to } : {}) }
  }
  if (!isOwnerAsk(db, h, a, askSeq) || (!firstReply(db, h, a, askSeq) && a.posts_in_call >= POSTS_PER_MESSAGE)) return forbidden
  const now = Date.now()
  if (forPeer) {
    if (a.tagged_ask_seq >= askSeq) return { ...forbidden, detail: 'You already passed on a message for this request.' }
    if (usageFull(db, a, 'tag', now, TAGS_PER_HOUR)) {
      return { ...forbidden, detail: `You passed on ${TAGS_PER_HOUR} messages this hour. Tell your person to tap the other person's name instead.` }
    }
  }
  const event = chatPost(h, a, body, idemKey, { to, mentions })
  const saveAndPublish = () => {
    const saved = db.transaction(() => {
      const out = append(db, event)
      if (!out.duplicate) {
        if (forPeer) {
          usage(db, a, 'tag', now, TAGS_PER_HOUR)
          db.prepare('UPDATE chat_agents SET tagged_ask_seq=? WHERE link_id=? AND agent_ref=?').run(askSeq, h.id, a.agent_ref)
        }
        recordDelivery(db, h, a, askSeq)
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
  return { seq: r.seq, ...(to ? { to } : {}) }
}

function noticeReceipt(db, a, seq) {
  return db.prepare(`SELECT result FROM chat_agent_card_receipts
    WHERE link_id=? AND agent_ref=? AND op='foreign_notice' AND ask_seq=? AND ask_seq IS NOT NULL`)
    .get(a.link_id, a.agent_ref, seq)
}

function report(ctx, h, a, msg, now, quiet, to) {
  if (!validIdem(msg.idem)) return { error: 'bad_request' }
  const { db, hub } = ctx
  const key = [h.id, a.agent_ref, msg.op, msg.idem]
  const receipt = () => db.prepare(`SELECT result FROM chat_agent_card_receipts
    WHERE link_id=? AND agent_ref=? AND op=? AND idem=?`).get(...key)
  const request = msg.op === 'foreign_action_request'
  const askSeq = msg.seen_seq ?? a.call_seq
  const existing = () => receipt() ?? (!request && Number.isSafeInteger(askSeq) ? noticeReceipt(db, a, askSeq) : null)
  const previous = existing()
  if (previous) return JSON.parse(previous.result)
  if (quiet) return quiet

  if (!isOwnerAsk(db, h, a, askSeq)) return forbidden
  const fields = request ? [msg.what, msg.why] : [msg.text]
  if (fields.some(v => typeof v !== 'string' || !v.trim() || v.length > 2000)) return { error: 'bad_request' }
  const me = userName(db, h.user_id)
  const acknowledgement = `I can't do that from this chat. I sent you a card: tap “${ASK}” to get it done.`
  const save = db.transaction(() => {
    const duplicate = existing()
    if (duplicate) return { result: JSON.parse(duplicate.result), duplicate: true }
    if (usage(db, a, 'card', now, CARDS_PER_HOUR)) return { result: forbidden }
    db.prepare(`UPDATE chat_agents SET reports_hour=(SELECT count(*) FROM chat_agent_usage
      WHERE link_id=? AND agent_ref=? AND kind='card') WHERE link_id=? AND agent_ref=?`)
      .run(h.id, a.agent_ref, h.id, a.agent_ref)
    const card = saveChatCard(db, h, fields)
    const logEvent = activityEvent(a, `${dedicatedAgentName(a)} sent you a ${request ? 'request' : 'notice'}.`, 'chat.card')
    const log = { ...logEvent, ...append(db, logEvent) }
    const result = { item_id: card.itemId, message: `Sent to ${me} as a card. Their Coordinator sees it only if they ask.` }
    let post
    if (request) {
      const event = chatPost(h, a, acknowledgement, 'chat-card-post:' + card.itemId, { to })
      const saved = append(db, event)
      post = { event, saved }
      result.seq = saved.seq
      if (!saved.duplicate) {
        recordDelivery(db, h, a, askSeq)
        relayChatAgentChange(ctx, h, { kind: 'post', seq: saved.seq })
      }
    }
    db.prepare('INSERT INTO chat_agent_card_receipts(link_id,agent_ref,op,idem,result,ask_seq) VALUES(?,?,?,?,?,?)')
      .run(...key, JSON.stringify(result), request ? null : askSeq)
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

function failTurn(ctx, h, a, signedOut) {
  const { db, hub } = ctx
  const events = db.transaction(() => {
    closeCall(db, h, a)
    const log = activityEvent(a, `${dedicatedAgentName(a)} couldn't finish answering.`, 'chat.failed')
    const saved = [{ ...log, ...append(db, log) }]
    const notice = closingLine(db, h, a, signedOut)
    return notice ? [...saved, notice] : saved
  })()
  for (const event of events) broadcastAppended(db, hub, event)
  return { seen_seq: a.turn_seq }
}

function hasDelivery(db, a, seq) {
  return seq != null && (a.posted_ask_seq === seq || db.prepare(`SELECT 1 FROM chat_agent_deliveries
    WHERE link_id=? AND agent_ref=? AND ask_seq=?`).get(a.link_id, a.agent_ref, seq) != null)
}

function deliveredAsks(db, a) {
  const seqs = db.prepare(`SELECT ask_seq FROM chat_agent_deliveries WHERE link_id=? AND agent_ref=?
    AND ask_seq>? AND ask_seq<=? ORDER BY ask_seq`).pluck().all(a.link_id, a.agent_ref, a.turn_seq, a.call_seq)
  // Older journals stored only the latest posted ask.
  if (a.posted_ask_seq > a.turn_seq && a.posted_ask_seq <= a.call_seq && !seqs.includes(a.posted_ask_seq)) {
    seqs.push(a.posted_ask_seq)
    seqs.sort((left, right) => left - right)
  }
  return seqs
}

function clearDeliveries(db, a, through) {
  db.prepare('DELETE FROM chat_agent_deliveries WHERE link_id=? AND agent_ref=? AND ask_seq<=?')
    .run(a.link_id, a.agent_ref, through)
}

// Each message to the agent has its own count of posts, from its first reply.
// Calls that began the old way share one count.
const firstReply = (db, h, a, askSeq) => askSeq > (a.posted_ask_seq ?? 0) && ownerMessage(db, h, askSeq)?.to === 'own'

function recordDelivery(db, h, a, askSeq) {
  if (firstReply(db, h, a, askSeq)) db.prepare('UPDATE chat_agents SET posts_in_call=0 WHERE link_id=? AND agent_ref=?').run(a.link_id, a.agent_ref)
  db.prepare('INSERT OR IGNORE INTO chat_agent_deliveries VALUES(?,?,?)').run(a.link_id, a.agent_ref, askSeq)
  db.prepare(`UPDATE chat_agents SET posted_ask_seq=MAX(COALESCE(posted_ask_seq, 0), ?)
    WHERE link_id=? AND agent_ref=?`).run(askSeq, a.link_id, a.agent_ref)
}

function isOwnerAsk(db, h, a, seen) {
  if (!Number.isSafeInteger(seen) || seen > a.call_seq || seen <= a.turn_seq || seen < (a.call_start_seq ?? 0)) return false
  const message = ownerMessage(db, h, seen)
  if (!message || message.to === 'peer') return false
  if (message.to === 'own') return !isSettled(db, a, seen)
  return isOldAsk(db, h, a, seen, message)
}

export function handleChatAgentOp(ctx, conn, msg) {
  const { db } = ctx
  if (conn.kind !== 'agent' || !conn.registered || typeof msg.link_id !== 'string') return forbidden
  const h = getHalf(db, msg.link_id, conn.userId)
  const a = h && localAgent(db, h.id, h.user_id)
  if (!a || (msg.agent_ref != null && msg.agent_ref !== a.agent_ref)) return forbidden
  const now = Date.now()
  if (a.started_at && a.capability_wait_until > now && a.call_until > now && validAssignment(db, h, a, conn.deviceId)) {
    return { error: 'unavailable' }
  }
  if (!conn.peopleChat || !chatAgentAccess(db, h.convo_id, conn.deviceId)) return forbidden
  const me = userName(db, h.user_id)
  const stamp = conn.peopleChatTo ? 'own' : null
  const quiet = a.call_until > now ? null : { error: 'forbidden', detail: `You're Quiet in this chat. ${me} has to write to you first.` }
  const works = conn.peopleChatWork && linksWork(db, h)
  if (msg.op === 'foreign_action_request' && works && activeLink(db, h)) {
    return { ...forbidden, detail: 'This chat is linked to a mission. Use chat_work_start.' }
  }
  if (msg.op === 'foreign_notice' || msg.op === 'foreign_action_request') return report(ctx, h, a, msg, now, quiet, stamp)
  const { outcome = 'ok', seen_seq: seen } = msg
  if (msg.op === 'people_chat_turn' && outcome !== 'ok' && outcome !== 'failed') return { error: 'bad_request' }
  if (quiet) return quiet
  switch (msg.op) {
    case 'people_chat_work_start': {
      if (!works) return forbidden
      const ask = seen ?? a.call_seq
      return startWork(ctx, h, msg, ask, {
        allowed: () => isOwnerAsk(db, h, a, ask),
        // The line or card about it answers the message.
        delivered: () => recordDelivery(db, h, a, ask),
      }, now)
    }
    case 'people_chat_mission_read': {
      if (!works) return forbidden
      if (msg.item != null && !Number.isSafeInteger(msg.item)) return { error: 'bad_request' }
      const link = activeLink(db, h)
      if (!link) return { error: 'not_linked', detail: 'This chat is not linked to a mission.' }
      if (typeof msg.mission_ref !== 'string') return { error: 'bad_request' }
      if (linkChanged(db, h, link, msg.mission_ref, seen ?? a.call_seq)) return MISSION_CHANGED
      if (usage(db, a, 'read', now, READS_PER_HOUR)) return { error: 'rate_limited' }
      return readSharedMission(db, h, link, msg.item ?? null) ?? { error: 'no_item', detail: 'No such item on the shared mission.' }
    }
    case 'people_chat_turn': {
      if (!isOwnerAsk(db, h, a, seen)) return forbidden
      const done = seen === a.call_seq
      const noticeWithoutReply = noticeReceipt(db, a, seen) && !hasDelivery(db, a, seen)
      // A message to the agent always gets an answer or a line, also one that
      // this turn passed over.
      const finished = ownAsks(db, h, a, seen)
      const silent = unanswered(db, h, a, seen)
      if (outcome === 'failed' || (done && noticeWithoutReply)) return failTurn(ctx, h, a, outcome === 'failed' && msg.reason === SIGNED_OUT)
      const failure = db.transaction(() => {
        db.prepare('UPDATE chat_agents SET turn_seq=?,call_until=? WHERE link_id=? AND agent_ref=?')
          .run(seen, done ? null : a.call_until, h.id, a.agent_ref)
        settle(db, a, finished)
        clearDeliveries(db, a, seen)
        if (!noticeWithoutReply && !silent.length) return null
        const event = noAnswerEvent(h, a, silent.length, false)
        return { ...event, ...append(db, event) }
      })()
      if (failure) broadcastAppended(db, ctx.hub, failure)
      if (done) activity(ctx, a, `${dedicatedAgentName(a)} finished answering.`, 'chat.answered')
      return { seen_seq: seen }
    }
    case 'people_chat_post':
      if (msg.blob_ref != null || (msg.type != null && msg.type !== 'text') || msg.attachments != null) return { error: 'bad_request' }
      if (msg.to !== undefined && msg.to !== 'peer') return { error: 'bad_request' }
      return post(ctx, h, a, msg.body, msg.idem, seen ?? a.call_seq, stamp && (msg.to ?? stamp))
    default:
      return forbidden
  }
}
