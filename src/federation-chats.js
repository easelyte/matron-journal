import { activateChatAgent, endChatAgents } from './people-chat-agents.js'
// Ordered, contact-bound people chat halves. The relay owns signatures,
// receipts and retries. All local state transitions run synchronously in
// the receipt transaction. Only client notifications wait for commit.
import { backoffMs, enqueue } from './federation-outbox.js'
import { journalAllowed } from './federation-identity.js'
import { getContactRaw, isLiveRemote, remoteContactRaw } from './contacts.js'
import { isPanicLocked } from './panic.js'
import { isTrustedRoomContact, TRUST_ROOMS_WINDOW_MS, TRUST_ROOMS_HOURLY_CAP } from './federation-trust-rooms.js'
import { append, broadcastAppended, toEventShape } from './journal.js'
import { closeMirror } from './sharing-events.js'
import { newId } from './items.js'
import { cleanBody, flattenMessageText } from './peer-text.js'
import {
  getHalf, peopleChatCovers, peopleChatEnabled, peopleChatView, INVITE_TTL_MS, REINVITE_COOLDOWN_MS, BACKFILL_MAX,
  PEOPLE_CHAT_CONSENT, announce, line, createConvo, fileInviteItem, addAgentRows, endEffects, sendAsPerson,
  firstMessageArgs, firstMessageReceipt, resumeFirstMessage,
} from './people-chats.js'
import { userName, foldFields, chatMetaEvent } from './people-chat-view.js'
import { arrivedDocs, DOC_BODY, docsField, inWords, showsDocs } from './people-chat-doc-rows.js'
import { arrivedFiles, FILE_BODY, filesField, filesInWords, keepFiles, markSent, showsFiles, withoutWords } from './people-chat-files.js'
import { chatServices } from './people-chat-services.js'
import { notePeerAsk } from './people-chat-peer-asks.js'
import { readChatBody, messageBody, localRoster, rememberAgent, receiveRoster } from './federation-chat-wire.js'
import { itemFromPeer, linkIsCurrent, linksWork, peerConfirmed, receiveLink } from './people-chat-links.js'
import { closeWorkCard } from './people-chat-work.js'

export const CLOSED_REF_MAX = 64
const INVITE_CLOCK_SKEW = 300000
const registry = new WeakMap()
export const chatsOf = (db) => registry.get(db)
const fail = (code) => { throw new Error(code) }
const result = (status, body) => ({ status, body })
const conflict = (detail) => result(409, { error: 'conflict', detail })
const missing = () => result(404, { error: 'not_found' })
const pending = (h) => ['invited', 'waiting', 'not_delivered'].includes(h.state)
const ignored = (state = 'unknown') => ({ ignored: true, state })
const subject = (h) => 'chat:' + h.ref
const fresh = (db, h) => getHalf(db, h.id, h.user_id)
const rowOf = (db, h) => db.prepare("SELECT * FROM fed_rooms WHERE kind='chat' AND id=? AND user_id=?").get(h.id, h.user_id)
const active = (db, c) => db.prepare(`SELECT * FROM fed_rooms WHERE kind='chat' AND user_id=? AND contact_id=?
  AND state IN ('awaiting_guest','joined')`).get(c.user_id, c.id)
const remote = (h) => h?.peer_user_id === null
const textOf = (db, h) => db.prepare("SELECT seq,ts,sender,payload FROM events WHERE user_id=? AND convo_id=? AND type='text' AND seq=?").get(h.user_id, h.convo_id, h.first_seq)
const notice = (ctx, h) => line(ctx, h, `${h.peer_name}'s Matron can't take people chats yet.`, 'chat.not_delivered')

// Call with a committed text seq or after a local roster change.
// Re-read from storage so the caller cannot supply an author or wire fields.
export function relayChatPost(db, half, seq) {
  return chatsOf(db)?.post(half, seq) ?? false
}
export function relayChatAgents(db, half) {
  return chatsOf(db)?.agents(half) ?? false
}

export function makeChatFederation({ db, hub, pushPipeline, waker, federation, client, trustRooms, trustedPeople }) {
  const ctx = { db, hub, pushPipeline, waker }
  const after = new WeakMap()
  let outbox
  // Multiple enqueues in one commit (including a waiting backfill) need
  // one relay pass, and a rollback leaves nothing visible to that pass.
  let scheduled = false
  function kick() {
    if (scheduled) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      outbox?.kick()
    })
  }
  const half = (row) => row && getHalf(db, row.id, row.user_id)
  const view = (h, status = 200) => result(status, { people_chat: peopleChatView(db, fresh(db, h)) })
  function live(h) {
    const r = rowOf(db, h)
    const c = r && getContactRaw(db, h.user_id, r.contact_id)
    return !!r && isLiveRemote(db, c) && c.user_id === r.user_id &&
      c.peer_user === r.peer_name && c.peer_journal === r.peer_host
  }
  function allowed(h) {
    return h && peopleChatCovers(db, h.user_id) && live(h)
  }
  function queue(h, op, fields = {}, urgent = false) {
    const r = rowOf(db, h)
    if (!r || r.ref !== h.ref) fail('not_active')
    enqueue(db, { userId: h.user_id, from: userName(db, h.user_id) + '@' + federation.host,
      to: r.peer_name + '@' + r.peer_host, op, subject: subject(h), urgent, cancelSubject: urgent,
      body: { chat: h.ref, ...fields }, meta: { id: h.id } })
    kick()
  }
  function cancel(h) {
    db.prepare(`UPDATE fed_outbox SET state='cancelled', ended_at=COALESCE(ended_at,?),
      last_error=COALESCE(last_error,'cancelled') WHERE user_id=? AND peer_host=? AND subject=?
      AND state IN ('queued','dead')`).run(Date.now(), h.user_id, rowOf(db, h).peer_host, subject(h))
  }
  // An app skips an event older than the newest it has, whatever chat it is
  // in, so live events leave in the order of their seq. `out` is what a
  // transaction leaves for its commit: `saved`, the events it appended, sent
  // first and in order; then `effects`, which may append more.
  const outcome = () => ({ saved: [], effects: [] })
  function save(out, args) {
    const r = append(db, args)
    if (!r.duplicate) out.saved.push({ ...args, seq: r.seq, ts: r.ts })
    return r
  }
  const saveMeta = (out, h) => save(out, chatMetaEvent(db, fresh(db, h)))
  const saveLine = (out, h, body, notice) => save(out, { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text', payload: { body, notice } })
  function publish({ saved, effects }) {
    for (const step of [...saved.map((event) => () => broadcastAppended(db, hub, event)), ...effects]) {
      try { step?.() } catch (err) { console.error('people chats: notice failed after commit', err) }
    }
  }
  function closeRef(contactId, ref, now) {
    const added = db.prepare(`INSERT OR IGNORE INTO fed_chat_closed(contact_id,ref,closed_at)
      VALUES(?,?,?)`).run(contactId, ref, now)
    if (!added.changes) return false
    const overflow = db.prepare(`SELECT rowid,closed_at FROM fed_chat_closed WHERE contact_id=?
      ORDER BY closed_at DESC,rowid DESC LIMIT -1 OFFSET ?`).all(contactId, CLOSED_REF_MAX)
    if (!overflow.length) return true
    // An evicted tombstone may still be within the invite window. Preserve
    // a conservative timestamp floor until those invites age out.
    db.prepare('UPDATE contacts SET fed_chat_closed_floor=MAX(COALESCE(fed_chat_closed_floor,0),?) WHERE id=?')
      .run(overflow[0].closed_at + INVITE_CLOCK_SKEW, contactId)
    for (const old of overflow) db.prepare('DELETE FROM fed_chat_closed WHERE rowid=?').run(old.rowid)
    return true
  }
  function create(c, ref, now, sent, role) {
    const id = role === 'owner' ? ref : newId('fr')
    const convo = createConvo(db, { userId: c.user_id, chatId: id, title: c.peer_user, now })
    db.prepare(`INSERT INTO fed_rooms(id,kind,user_id,role,contact_id,peer_host,peer_name,ref,room_id,state,invite_sent_at,created_at,updated_at)
      VALUES(?,'chat',?,?,?,?,?,?,?,'awaiting_guest',?,?,?)`).run(id, c.user_id, role, c.id, c.peer_journal, c.peer_user, ref, convo, sent, now, now)
    return getHalf(db, id, c.user_id)
  }
  // What the contact's journal says it can do; null when it can't be reached.
  async function featuresOf(c) {
    if (!journalAllowed(federation, c.peer_journal)) return []
    try {
      const doc = await client.fetchWellKnown(c.peer_journal)
      return doc.journal === c.peer_journal && doc.pub === c.peer_journal_key && Array.isArray(doc.features) ? doc.features : []
    } catch { return null }
  }
  const supports = async (c, feature = 'people_chat', unreachable = false) => (await featuresOf(c))?.includes(feature) ?? unreachable
  // Whether the other person gets files as such, as the apps are told it: 0,
  // or the message from which on they did. Their journal says so in its answer
  // to each message, because it may be on for some of its people only.
  function noteFiles(h, takes, seq) {
    const was = rowOf(db, h).files_seq
    const now = takes ? was || seq : 0
    if (was === now) return
    db.prepare("UPDATE fed_rooms SET files_seq=? WHERE kind='chat' AND id=?").run(now, h.id)
    return () => announce(ctx, h)
  }
  // What the chat is linked to, for the contact's journal: {grant, rev}. In
  // a queue of its own, so that it neither waits for the chat's messages
  // nor holds them up, and one that is refused changes nothing in the chat
  // (src/people-chat-links.js offers it again). To a journal that can't be
  // reached it goes into the outbox all the same, in place of what waits.
  const linkSubject = (h) => 'chat-link:' + h.ref
  async function mission(side, { grant, rev }) {
    try {
      const c = getContactRaw(db, side.user_id, side.contact_id)
      if (!c || !await supports(c, 'people_chat_work', true) || !db.open) return false
      const h = fresh(db, side)
      if (h?.state !== 'open' || !allowed(h) || !linkIsCurrent(db, h, { grant, rev })) return false
      const r = rowOf(db, h)
      const waits = db.prepare("SELECT body FROM fed_outbox WHERE peer_host=? AND subject=? AND state='queued'").all(r.peer_host, linkSubject(h))
      if (waits.some((e) => linkIsCurrent(db, h, JSON.parse(e.body)))) return true
      enqueue(db, { userId: h.user_id, from: userName(db, h.user_id) + '@' + federation.host, to: r.peer_name + '@' + r.peer_host,
        op: 'chat.mission', subject: linkSubject(h), cancelSubject: true, body: { chat: h.ref, grant, rev }, meta: { id: h.id } })
      kick()
      return true
    } catch (err) {
      console.error('people chats: link not sent (tried again later)', err)
      return false
    }
  }
  function lastEnding(c) {
    return db.prepare(`SELECT * FROM fed_rooms WHERE kind='chat' AND user_id=? AND peer_name=? AND peer_host=?
      AND state IN ('withdrawn','left','expired') AND ended_by<>'mutual' ORDER BY updated_at DESC,rowid DESC LIMIT 1`)
      .get(c.user_id, c.peer_user, c.peer_journal) ?? null
  }
  function cooldown(c, now, actor, last = lastEnding(c)) {
    if (actor === 'peer' && last?.ended_by === 'lost') return
    if (last && last.ended_by !== actor && now - last.updated_at < REINVITE_COOLDOWN_MS) return last.updated_at + REINVITE_COOLDOWN_MS
  }
  function localEndRef(c) {
    return db.prepare(`SELECT ref FROM fed_rooms WHERE kind='chat' AND user_id=? AND contact_id=?
      AND state='left' AND ended_by='me' AND answered_at IS NOT NULL
      ORDER BY updated_at DESC,rowid DESC LIMIT 1`).get(c.user_id, c.id)?.ref
  }
  function invite(h, afterEnd) {
    const ev = h.first_seq && textOf(db, h)
    const first = ev && messageBody(db, h, ev)
    queue(h, 'chat.invite', { sent_at: h.invite_sent_at, ...(first ? { first_message: first } : {}),
      ...(afterEnd ? { after_end: afterEnd } : {}) })
  }
  async function start(who, c, { body, localId }, now) {
    if (!isLiveRemote(db, c) || !peopleChatCovers(db, who.userId)) return missing()
    const cleaned = cleanBody(body)
    if (cleaned.limitError) return result(400, { error: 'bad_request', message: cleaned.limitError })
    const firstBody = cleaned.body.trim() ? cleaned.body : ''
    if (body && !firstBody) return result(400, { error: 'bad_request' })
    const before = active(db, c)
    const supported = !before && await supports(c)
    // Discovery yielded. A contact, lock, switch or simultaneous start may
    // have changed while the peer was answering.
    const cur = getContactRaw(db, who.userId, c.id)
    if (!isLiveRemote(db, cur) || cur.peer_journal_key !== c.peer_journal_key || !peopleChatCovers(db, who.userId)) return missing()
    if (isPanicLocked(db, who.userId)) return result(403, { error: 'account_locked' })
    const mine = half(active(db, c))
    const startView = (h, status, posted) => result(status, {
      people_chat: peopleChatView(db, fresh(db, h)), ...firstMessageReceipt(body, posted),
    })
    if (mine && resumeFirstMessage(ctx, who, mine, localId)) return startView(mine, 200, true)
    if (mine && pending(mine) && now - mine.invite_sent_at >= INVITE_TTL_MS) {
      end(mine, 'expired', now)
      return conflict('expired')
    }
    if (mine) {
      let posted = false
      if (mine.state === 'invited') {
        const opened = open(who, mine, now)
        if (opened.status !== 200) return opened
        if (firstBody) posted = sendAsPerson(ctx, who, fresh(db, mine), firstBody, localId)
      }
      return startView(mine, 200, posted)
    }
    const until = cooldown(c, now, 'me')
    if (until) return result(409, { error: 'conflict', detail: 'cooldown', retry_at: until, message: `You can ask ${c.peer_user} again tomorrow.` })
    const out = outcome()
    const h = db.transaction(() => {
      const h = create(c, newId('fr'), now, now, 'owner')
      if (!supported) db.prepare("UPDATE fed_rooms SET undelivered_at=? WHERE kind='chat' AND id=?").run(now, h.id)
      saveMeta(out, h)
      saveLine(out, h, `You started this chat with ${h.peer_name}.`, 'chat.started')
      if (firstBody) {
        const ev = save(out, firstMessageArgs(db, who, h, firstBody, localId))
        db.prepare("UPDATE fed_rooms SET first_seq=? WHERE id=? AND kind='chat'").run(ev.seq, h.id)
      }
      if (supported) invite(fresh(db, h), localEndRef(c))
      return fresh(db, h)
    })()
    publish(out)
    if (!supported) notice(ctx, h)
    return startView(h, 201, h.first_seq != null)
  }

  function roster(h) {
    const n = db.prepare("UPDATE fed_rooms SET roster_seq=COALESCE(roster_seq,0)+1 WHERE kind='chat' AND id=? RETURNING roster_seq").get(h.id).roster_seq
    queue(h, 'chat.agents', { n, agents: localRoster(db, h) })
  }
  function agents(side) {
    if (!remote(side)) return false
    const h = fresh(db, side)
    if (h?.state !== 'open' || !allowed(h)) return false
    // Retry will send the latest snapshot after requeuing any failed answer.
    if (rowOf(db, h).undelivered_at == null) db.transaction(() => roster(h))()
    return true
  }
  function own(h, from, limit = 1, order = 'ASC') {
    return db.prepare(`SELECT seq,ts,sender,payload FROM events WHERE +user_id=? AND convo_id=? AND type='text'
      AND (sender=? OR (sender LIKE 'agent:%' AND json_extract(payload,'$.agent_ref') IS NOT NULL))
      AND seq>=? ORDER BY seq ${order} LIMIT ?`).all(h.user_id, h.convo_id, 'user:' + userName(db, h.user_id), from, limit)
  }
  function deliver(h, backfill = false) {
    if (!allowed(h) || h.state !== 'open' || h.undelivered_seq == null) return
    const rows = own(h, h.undelivered_seq, BACKFILL_MAX)
    const messages = rows.map(ev => messageBody(db, h, ev)).filter(Boolean)
    for (const [i, msg] of messages.entries()) {
      queue(h, 'chat.message', { ...msg, ...(backfill ? { backfill: messages.length - i } : {}) })
    }
    const last = rows.at(-1)?.seq ?? h.crossed_seq
    const next = rows.length === BACKFILL_MAX ? own(h, last + 1, 1)[0]?.seq : null
    db.prepare("UPDATE fed_rooms SET crossed_seq=?,gap_seq=?,undelivered_at=NULL WHERE kind='chat' AND id=?").run(last, next ?? null, h.id)
  }
  function post(side, seq) {
    if (!remote(side) || !Number.isSafeInteger(seq)) return false
    const h = fresh(db, side)
    if (h?.state !== 'open' || !allowed(h) || seq <= h.crossed_seq) return false
    if (own(h, seq, 1)[0]?.seq !== seq) return false
    db.prepare("UPDATE fed_rooms SET gap_seq=MIN(COALESCE(gap_seq,?),?) WHERE kind='chat' AND id=?").run(seq, seq, h.id)
    if (!rowOf(db, h).undelivered_at) db.transaction(() => deliver(fresh(db, h)))()
    return true
  }
  function send(side, appendIt) {
    const h = fresh(db, side)
    if (!allowed(h) || h.state === 'ended' || h.state === 'invited') fail('not_active')
    if (h.state !== 'open') return appendIt()
    const next = (db.prepare('SELECT seq FROM user_seq WHERE user_id=?').get(h.user_id)?.seq ?? 0) + 1
    db.prepare("UPDATE fed_rooms SET gap_seq=COALESCE(gap_seq,?) WHERE id=? AND kind='chat' AND state='joined'").run(next, h.id)
    try {
      return appendIt()
    } finally {
      // A fan-out may fail after append committed. The durable gap was
      // opened before append, so a failed copy can resume at the same row.
      if (rowOf(db, h).undelivered_at == null) {
        try { db.transaction(() => deliver(fresh(db, h)))() } catch (err) {
          if (err.message !== 'outbox_full') throw err
          failed(h, 'chat.message', next)
        }
      }
    }
  }

  // Both journals use the original owner clock. The answer precedes every
  // guest post on the same subject, including an open by typing.
  function join(h, now, answer = false) {
    db.prepare(`UPDATE fed_rooms SET state='joined',hidden_at=NULL,answered_at=?,updated_at=?,undelivered_at=NULL,mutual_retry_at=NULL,mutual_attempts=NULL
      WHERE kind='chat' AND id=? AND state='awaiting_guest'`).run(now, now, h.id)
    addAgentRows(db, h, null, now)
    if (answer) queue(h, 'chat.answer', { outcome: 'open' })
    if (!activateChatAgent(ctx, fresh(db, h)) && localRoster(db, h).length) roster(h)
    const from = Math.max(h.crossed_seq, h.role === 'starter' ? h.first_seq ?? 0 : 0) + 1
    const kept = own(h, from, BACKFILL_MAX, 'DESC').reverse()
    const cut = kept.length === BACKFILL_MAX ? db.prepare(`SELECT COUNT(*) AS n FROM events
      WHERE convo_id=? AND +user_id=? AND sender=? AND type='text' AND seq>=? AND seq<?`)
      .get(h.convo_id, h.user_id, 'user:' + userName(db, h.user_id), from, kept[0].seq).n : 0
    if (kept.length) {
      db.prepare("UPDATE fed_rooms SET gap_seq=? WHERE id=? AND kind='chat'").run(kept[0].seq, h.id)
      deliver(fresh(db, h), true)
    }
    return () => {
      if (h.item_id) closeMirror(ctx, {
        userId: h.user_id, itemId: h.item_id, consent: PEOPLE_CHAT_CONSENT,
        resolution: 'decided', author: 'user', comment: 'Opened.',
      })
      if (h.role === 'starter') line(ctx, h, `${h.peer_name} opened the chat.`, 'chat.opened')
      if (cut) line(ctx, h, `${h.peer_name} sees your newest ${BACKFILL_MAX} messages; the first ${cut} weren't passed on.`, 'chat.backfill_cut')
      announce(ctx, h)
    }
  }
  function open(who, side, now) {
    const h = fresh(db, side)
    if (!allowed(h) || h.state !== 'invited' || h.user_id !== who.userId || isPanicLocked(db, h.user_id)) return conflict('not_pending')
    if (now - h.invite_sent_at >= INVITE_TTL_MS) {
      end(h, 'expired', now)
      return conflict('expired')
    }
    db.transaction(() => join(h, now, true))()()
    return view(h)
  }
  function finish(h, by, now, notify) {
    const state = by === 'expired' ? 'expired' : h.state === 'open' ? 'left' : 'withdrawn'
    const changed = db.prepare(`UPDATE fed_rooms SET state=?,ended_by=?,updated_at=?,gap_seq=NULL,undelivered_at=NULL,mutual_retry_at=NULL,mutual_attempts=NULL
      WHERE kind='chat' AND id=? AND state IN ('awaiting_guest','joined')`).run(state, by, now, h.id)
    if (!changed.changes) return null
    db.prepare("UPDATE chat_agents SET state='removed',call_seq=NULL,call_until=NULL,pending_seq=NULL,updated_at=? WHERE link_id=?").run(now, h.id)
    if (notify && peopleChatCovers(db, h.user_id)) queue(h, 'chat.end', {}, true)
    else cancel(h)
    return () => {
      endChatAgents(ctx, h.id)
      const words = {
        me: 'You ended the chat.', block: `You blocked ${h.peer_name}.`, contact_removed: `You removed ${h.peer_name} from your contacts.`,
        peer: `${h.peer_name} ended the chat.`, lost: 'Chat ended.',
        expired: h.role === 'starter' ? `${h.peer_name} didn't open the chat.` : null,
      }
      endEffects(ctx, h, by, words[by])
    }
  }
  function end(side, by, now = Date.now()) {
    const h = fresh(db, side)
    if (!h || h.state === 'ended') return null
    const effect = db.transaction(() => finish(h, by, now, by !== 'expired'))()
    effect?.()
    return fresh(db, h)
  }
  function endContactTx(id, reason) {
    const rows = db.prepare("SELECT * FROM fed_rooms WHERE kind='chat' AND contact_id=? AND state IN ('awaiting_guest','joined')").all(id)
    const effects = rows.map((r) => finish(half(r), reason, Date.now(), reason !== 'peer'))
    return () => { for (const effect of effects) effect?.() }
  }
  function sweep(now) {
    // No remote expiry, repair or item changes while the whole journal
    // has the feature off. A later enabled pass uses the same clocks.
    if (!peopleChatEnabled(db)) return 0
    let count = 0
    db.prepare('DELETE FROM fed_chat_closed WHERE closed_at<=?').run(now - INVITE_TTL_MS)
    const sweepRow = (fn) => {
      try { return fn() } catch (err) {
        console.error('people chats: sweep could not repair a half', err)
      }
    }
    const rows = db.prepare(`SELECT * FROM fed_rooms WHERE kind='chat' AND state='awaiting_guest' AND invite_sent_at<=?
      ORDER BY invite_sent_at LIMIT 50`).all(now - INVITE_TTL_MS)
    for (const r of rows) if (sweepRow(() => end(half(r), 'expired', now))) count++
    for (const r of db.prepare(`SELECT r.* FROM fed_rooms r LEFT JOIN contacts c ON c.id=r.contact_id LEFT JOIN fed_peers p ON p.host=r.peer_host
      WHERE r.kind='chat' AND r.state IN ('joined','awaiting_guest') AND (c.state IS NOT 'active' OR p.state IS NOT 'active'
        OR c.peer_journal_key IS NOT p.key_pub OR c.peer_user IS NOT r.peer_name OR c.peer_journal IS NOT r.peer_host) LIMIT 50`).all()) {
      if (sweepRow(() => end(half(r), 'contact_removed', now))) count++
    }
    for (const r of db.prepare(`SELECT * FROM fed_rooms WHERE kind='chat' AND state='awaiting_guest'
      AND mutual_retry_at<=? AND invite_sent_at>? ORDER BY mutual_retry_at LIMIT 50`).all(now, now - INVITE_TTL_MS)) {
      sweepRow(() => db.transaction(() => {
        const h = half(r)
        if (h?.state !== 'waiting' || !allowed(h)) return
        const claimed = db.prepare(`UPDATE fed_rooms SET mutual_retry_at=NULL
          WHERE id=? AND kind='chat' AND state='awaiting_guest' AND mutual_retry_at<=?`).run(r.id, now)
        if (!claimed.changes) return
        // A fresh op id gets a fresh answer. Keep the same invite so
        // a peer that already accepted it recognizes it as a duplicate.
        const last = db.prepare(`SELECT state,body FROM fed_outbox WHERE user_id=? AND peer_host=? AND subject=?
          AND op='chat.invite' ORDER BY seq DESC LIMIT 1`).get(h.user_id, r.peer_host, subject(h))
        if (last?.state === 'queued') return
        if (last) queue(h, 'chat.invite', JSON.parse(last.body))
        else invite(h, localEndRef(getContactRaw(db, h.user_id, r.contact_id)))
        count++
      })())
    }
    for (const r of db.prepare("SELECT * FROM fed_rooms WHERE kind='chat' AND gap_seq IS NOT NULL AND undelivered_at IS NULL AND state='joined' LIMIT 50").all()) {
      sweepRow(() => db.transaction(() => deliver(half(r)))())
    }
    for (const r of db.prepare(`SELECT * FROM fed_rooms WHERE kind='chat' AND role='guest' AND state='awaiting_guest'
      AND item_id IS NULL AND hidden_at IS NULL LIMIT 50`).all()) sweepRow(() => {
      const first = db.prepare(`SELECT json_extract(payload,'$.body') AS body FROM events
        WHERE +user_id=? AND convo_id=? AND type='text' AND sender=? ORDER BY seq LIMIT 1`)
        .get(r.user_id, r.room_id, 'person:' + r.peer_name + '@' + r.peer_host)
      fileInviteItem(ctx, half(r), first?.body)
    })
    for (const r of db.prepare(`SELECT f.* FROM items i JOIN fed_rooms f ON i.id=f.item_id AND i.user_id=f.user_id
      WHERE f.kind='chat' AND i.state='open' AND i.consent='people_chat' AND (f.state<>'awaiting_guest' OR f.hidden_at IS NOT NULL) LIMIT 50`).all()) {
      sweepRow(() => closeMirror(ctx, { userId: r.user_id, itemId: r.item_id, consent: PEOPLE_CHAT_CONSENT, resolution: r.state === 'joined' ? 'decided' : 'cancelled', author: 'agent', comment: 'This invitation has closed.' }))
    }
    return count
  }

  // A failed head blocks its suffix until Retry. Rebuild the suffix from
  // the original journal rows, retaining each message's sequence number.
  function failed(h, op, seq) {
    db.transaction(() => {
      // Queuing advanced crossed_seq before the head failed. Capture the
      // messages that will disappear from the outbox before cancelling it.
      const row = rowOf(db, h)
      const queued = db.prepare(`SELECT MIN(json_extract(body,'$.n')) AS first FROM fed_outbox
        WHERE user_id=? AND peer_host=? AND subject=? AND op='chat.message' AND state IN ('queued','dead')`)
        .get(h.user_id, row.peer_host, subject(h)).first
      const first = Math.min(seq, queued ?? seq, row.gap_seq ?? seq)
      cancel(h)
      if (op === 'chat.invite') {
        db.prepare("UPDATE fed_rooms SET undelivered_at=?,mutual_retry_at=NULL,mutual_attempts=NULL WHERE id=? AND kind='chat' AND state='awaiting_guest'").run(Date.now(), h.id)
      } else {
        db.prepare(`UPDATE fed_rooms SET undelivered_at=?, gap_seq=MIN(COALESCE(gap_seq,?),?),crossed_seq=?
          WHERE id=? AND kind='chat' AND state='joined'`).run(Date.now(), first, first, first - 1, h.id)
      }
    })()
    if (op === 'chat.invite') notice(ctx, h)
    else line(ctx, h, 'Not delivered', 'chat.undelivered')
    announce(ctx, h)
  }
  async function retry(side, now) {
    const r = rowOf(db, side)
    if (!r || !allowed(side)) return missing()
    if (fresh(db, side)?.state !== side.state) return conflict('nothing_to_retry')
    if (side.state === 'not_delivered') {
      const ok = await supports(getContactRaw(db, side.user_id, side.contact_id))
      const h = fresh(db, side)
      if (!allowed(h) || h.state !== 'not_delivered' || isPanicLocked(db, h.user_id)) return conflict('nothing_to_retry')
      if (now - h.invite_sent_at >= INVITE_TTL_MS) {
        end(h, 'expired', now)
        return conflict('expired')
      }
      if (ok) db.transaction(() => {
        db.prepare("UPDATE fed_rooms SET undelivered_at=NULL,updated_at=? WHERE kind='chat' AND id=?").run(now, h.id)
        invite(h, localEndRef(getContactRaw(db, h.user_id, r.contact_id)))
      })()
    } else if (side.state === 'open' && side.undelivered_seq != null) {
      db.transaction(() => {
        if (r.role === 'guest' && r.undelivered_at) queue(side, 'chat.answer', { outcome: 'open' })
        if (r.undelivered_at) roster(side)
        deliver(side)
      })()
    } else return conflict('nothing_to_retry')
    announce(ctx, side)
    return view(side)
  }

  // The other person's agent finished something: which shared item, if this
  // journal has it.
  function finishedWork(h, { via, work }) {
    if (via !== 'agent' || !work) return {}
    const item = work.item ? itemFromPeer(db, h, work.item) : null
    return { chat_work: { state: 'done', ...(item ? { item, ...(work.file ? { file: true } : {}) } : {}) } }
  }

  function storeCopy(h, msg, now, out, { first = false } = {}) {
    const old = rowOf(db, h).received_seq ?? 0
    if (msg.n <= old) return
    const agent = msg.agent && rememberAgent(db, h, msg.agent, now)
    const shows = msg.docs && showsDocs(db, h.user_id)
    const docs = shows ? arrivedDocs(db, h, msg.docs) : []
    const { body, files, rows } = arrivedFiles(db, h, msg)
    const auto = (docs.length && body === DOC_BODY) || (files.length && body === FILE_BODY)
    const payload = { body: msg.docs && !shows ? inWords(body) : body, person: { name: h.peer_name }, via: msg.via, sent_at: msg.sent_at,
      ...docsField(docs), ...filesField(files), ...(auto ? { auto_body: true } : {}), ...foldFields(msg.to, { ...docsField(docs), ...filesField(files) }),
      ...(agent ? { agent: { ref: agent } } : {}), ...(msg.mentions ? { mentions: msg.mentions } : {}), ...finishedWork(h, msg) }
    const sender = 'person:' + h.peer_name + '@' + rowOf(db, h).peer_host
    const args = { userId: h.user_id, convoId: h.convo_id, sender, type: 'text', payload }
    if (agent) saveMeta(out, h)
    const r = save(out, { ...args, idemKey: `chat:${h.id}:${msg.n}` })
    db.prepare("UPDATE fed_rooms SET received_seq=?,updated_at=? WHERE id=? AND kind='chat'").run(msg.n, now, h.id)
    if (!r.duplicate) keepFiles(db, h, r.seq, rows, now)
    if (!r.duplicate && notePeerAsk(db, h, r.seq, payload, now)) saveMeta(out, h)
    if (!r.duplicate && docs.length) out.effects.push(() => { for (const id of msg.docs) chatServices(db).docNoticed?.(h.user_id, id) })
    // One for their own agent sends nothing, not even a background wake.
    if (r.duplicate || first || msg.backfill > 1 || msg.to === 'own' || !pushPipeline) return
    out.effects.push(() => pushPipeline.onAppend(h.user_id, toEventShape({ seq: r.seq, ts: r.ts, convo_id: h.convo_id, sender, type: 'text', payload }), null))
  }

  function trust(c, now) {
    const pair = (list) => isTrustedRoomContact(list, userName(db, c.user_id), c.peer_user, c.peer_journal)
    if ((!pair(trustRooms) && !pair(trustedPeople)) || isPanicLocked(db, c.user_id)) return false
    return db.prepare('SELECT COUNT(*) AS n FROM fed_rooms WHERE contact_id=? AND auto_at>?').get(c.id, now - TRUST_ROOMS_WINDOW_MS).n < TRUST_ROOMS_HOURLY_CAP
  }
  // The peer still had a waiting invite when its journal received our End.
  // Limit recovery to our latest withdrawal before its invite was acknowledged.
  function resumesCrossedInvite(c, b, last) {
    if (!b.after_end || last?.ref !== b.after_end || last.contact_id !== c.id || last.role !== 'owner'
      || last.state !== 'withdrawn' || last.ended_by !== 'me' || b.sent_at > last.updated_at + INVITE_CLOCK_SKEW) return false
    return !!db.prepare(`SELECT 1 FROM fed_outbox WHERE user_id=? AND peer_host=? AND subject=?
      AND op='chat.invite' AND state='cancelled' AND acked_at IS NULL`).get(last.user_id, last.peer_host, 'chat:' + last.ref)
  }

  function receiveInvite(c, b, now, out) {
    const { effects } = out
    if (now - b.sent_at >= INVITE_TTL_MS || b.sent_at <= (c.fed_chat_closed_floor ?? 0)
      || db.prepare('SELECT 1 FROM fed_chat_closed WHERE contact_id=? AND ref=?').get(c.id, b.chat)) return ignored('ended')
    let mine = half(active(db, c))
    // While invited, both timestamps come from the peer. Once open, the
    // answer is on our clock. Use an explicit predecessor when supplied,
    // with a skew margin for older peers that only send timestamps.
    const replacesOpen = mine?.state === 'open' && (b.after_end === mine.ref ||
      b.sent_at > rowOf(db, mine).answered_at + INVITE_CLOCK_SKEW)
    if (replacesOpen || (mine?.state === 'invited' && b.sent_at > mine.invite_sent_at)) {
      // The peer ended this chat, but its End never reached us.
      effects.push(finish(mine, 'peer', now, false))
      mine = null
    }
    if (mine) {
      if (mine.role !== 'starter' || !pending(mine)) {
        closeRef(c.id, b.chat, now)
        return ignored(mine.state)
      }
      if (now - mine.invite_sent_at >= INVITE_TTL_MS) {
        effects.push(finish(mine, 'expired', now, false))
        return ignored('ended')
      }
      // Only a published invitation can win the tie. Keep the local log
      // when adopting the peer's ref, including the original first text.
      if (mine.state !== 'not_delivered' && mine.ref < b.chat) return { state: mine.state, mutual: mine.ref }
      cancel(mine)
      closeRef(c.id, mine.ref, now)
      db.prepare(`UPDATE fed_rooms SET role='guest',ref=?,invite_sent_at=?,undelivered_at=NULL,crossed_seq=NULL,mutual_retry_at=NULL,mutual_attempts=NULL
        WHERE kind='chat' AND id=?`).run(b.chat, b.sent_at, mine.id)
    } else {
      const last = lastEnding(c)
      if (cooldown(c, now, 'peer', last) && !resumesCrossedInvite(c, b, last)) {
        closeRef(c.id, b.chat, now)
        return ignored('ended')
      }
    }
    const h = mine ? fresh(db, mine) : create(c, b.chat, now, b.sent_at, 'guest')
    const auto = !mine && trust(c, now)
    if (auto) db.prepare("UPDATE fed_rooms SET auto_at=? WHERE kind='chat' AND id=?").run(now, h.id)
    const invited = `${h.peer_name} wants to chat with you.`
    if (!mine && !auto) {
      const payload = { body: invited, notice: 'chat.invited' }
      saveMeta(out, h)
      const ev = save(out, { userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text', payload })
      effects.push(() => {
        fileInviteItem(ctx, h, b.first_message?.body)
        const quote = b.first_message ? ` "${flattenMessageText(b.first_message.body, 120)}"` : ''
        pushPipeline?.onAppend(h.user_id, toEventShape({ seq: ev.seq, ts: ev.ts, convo_id: h.convo_id, sender: 'journal', type: 'text', payload: { ...payload, body: invited + quote } }), null)
      })
    }
    if (b.first_message) storeCopy(h, b.first_message, now, out, { first: !auto })
    if (auto && !b.first_message) effects.push(() => line(ctx, h, `${h.peer_name} started a chat with you.`, 'chat.started'))
    if (auto || mine) effects.push(join(h, now, true))
    return { state: fresh(db, h).state }
  }

  function party({ envelope, peer }) {
    const { from, to } = envelope
    const user = db.prepare('SELECT id,name FROM users WHERE name=?').get(to.split('@')[0])
    if (!peopleChatCovers(db, user?.id)) fail('unknown_op')
    const [name, host] = from.split('@')
    const c = remoteContactRaw(db, user.id, name, host)
    if (!c || !isLiveRemote(db, c) || c.peer_journal_key !== peer.key_pub || host !== peer.host || to !== user.name + '@' + federation.host) fail('not_contact')
    return c
  }

  function apply({ envelope, peer, now }) {
    const { op } = envelope
    const c = party({ envelope, peer })
    const host = c.peer_journal
    const name = c.peer_user
    const b = readChatBody(op, envelope.body, now)
    const ref = envelope.body.chat
    const out = outcome()
    const { effects } = out
    after.set(envelope, out)
    const r = db.prepare("SELECT * FROM fed_rooms WHERE kind='chat' AND peer_host=? AND ref=? LIMIT 1").get(host, ref)
    if (!r && db.prepare("SELECT 1 FROM fed_rooms WHERE peer_host=? AND ref=? AND kind<>'chat'").get(host, ref)) return ignored()
    if (r && (r.contact_id !== c.id || r.peer_name !== name || r.user_id !== c.user_id || !r.room_id || r.device_id != null)) return ignored()
    if (op === 'chat.invite' && !r) return receiveInvite(c, b, now, out)
    const h = half(r)
    if (!h || h.state === 'ended') {
      // Urgent End may beat the invite already in flight.
      if (!r && op === 'chat.end' && closeRef(c.id, ref, now)) {
        const waiting = half(active(db, c))
        if (waiting?.state === 'waiting' && now - waiting.invite_sent_at < INVITE_TTL_MS) {
          cancel(waiting)
          invite(waiting, ref)
        }
      }
      return ignored(h?.state)
    }
    if (pending(h) && now - h.invite_sent_at >= INVITE_TTL_MS) {
      effects.push(finish(h, 'expired', now, false))
      return ignored('ended')
    }
    switch (op) {
      case 'chat.invite':
        return h.role === 'invitee' && h.invite_sent_at === b.sent_at ? { state: h.state } : ignored(h.state)
      case 'chat.answer':
        if (h.role !== 'starter') return ignored(h.state)
        if (h.state === 'open') return { state: 'open' }
        if (h.state === 'not_delivered' && !db.prepare(
          "SELECT 1 FROM fed_outbox WHERE op='chat.invite' AND subject=? AND user_id=? AND peer_host=?"
        ).get(subject(h), h.user_id, r.peer_host)) return ignored(h.state)
        if (!pending(h)) return ignored(h.state)
        effects.push(join(h, now))
        return { state: 'open' }
      case 'chat.end':
        effects.push(finish(h, 'peer', now, false))
        return { state: 'ended' }
      case 'chat.message':
        if (h.state !== 'open') return ignored(h.state)
        if (b.backfill && b.n > (r.received_seq ?? 0) && !r.backfill_at) {
          db.prepare("UPDATE fed_rooms SET backfill_at=? WHERE kind='chat' AND id=?").run(now, h.id)
          saveLine(out, h, `${h.peer_name} wrote these before you opened the chat`, 'chat.backfill')
        }
        storeCopy(h, b, now, out)
        return { state: h.state, files: showsFiles(db, h.user_id) }
      case 'chat.mission': {
        if (h.state !== 'open' || !linksWork(db, h)) return ignored(h.state)
        const link = receiveLink(db, h, b, out.saved, now)
        if (!link.ok) return ignored('not_shared')
        if (link.ended) effects.push(() => closeWorkCard(ctx, link.ended))
        break
      }
      case 'chat.agents':
        if (h.state !== 'open') return ignored(h.state)
        if (receiveRoster(db, h, b, now)) effects.push(() => announce(ctx, h))
        break
    }
    return { state: h.state }
  }
  const handler = {
    bindParties: true,
    beforeReceipt: party,
    apply,
    after({ envelope }) {
      const out = after.get(envelope)
      if (out) publish(out)
    },
    errors: { malformed: 400, not_contact: 403, unknown_op: 400, outbox_full: 503 },
  }

  function forEntry(entry, prefix = 'chat:') {
    const r = db.prepare("SELECT * FROM fed_rooms WHERE kind='chat' AND id=? AND user_id=? AND peer_host=?").get(entry.meta?.id ?? null, entry.user_id, entry.peer_host)
    if (!r || entry.subject !== prefix + r.ref || entry.to_addr !== r.peer_name + '@' + r.peer_host ||
        entry.from_addr !== userName(db, r.user_id) + '@' + federation.host || JSON.parse(entry.body).chat !== r.ref) return null
    return half(r)
  }
  function dead(entry) {
    const h = forEntry(entry)
    if (!h || h.state === 'ended' || entry.op === 'chat.end') return
    if (entry.op === 'chat.invite' && h.state !== 'waiting') return
    const seq = entry.op === 'chat.message' ? JSON.parse(entry.body).n : h.crossed_seq + 1
    failed(h, entry.op, seq)
  }
  const hooks = {
    // Documents and files go as such only to a journal that shows them.
    // Settled once, before the first try: the peer knows a message by its id.
    async preflight(row) {
      const body = JSON.parse(row.body)
      const meta = JSON.parse(row.meta ?? '{}')
      const h = row.op === 'chat.message' && (body.docs || body.files) && !meta.asked ? forEntry({ ...row, meta }) : null
      const c = h && getContactRaw(db, h.user_id, h.contact_id)
      if (!c) return
      const features = await featuresOf(c)
      if (!db.open) return
      if (features === null) return { error: 'peer_unreachable' }
      if (!features.includes('people_chat_files')) delete body.files
      if (body.docs && !features.includes('people_chat_docs')) {
        delete body.docs
        // Before the words for the files: a journal that takes those removes
        // them from the end.
        const [files, me] = [body.files ?? [], userName(db, h.user_id)]
        const text = withoutWords(body.body, files, me)
        body.body = filesInWords(text === FILE_BODY ? inWords(DOC_BODY) : inWords(text), files, me)
      }
      db.prepare("UPDATE fed_outbox SET body=?, meta=json_set(meta,'$.asked',1) WHERE seq=? AND state='queued'").run(JSON.stringify(body), row.seq)
    },
    // From here on the other journal may ask for the files of this message.
    onSend(d, entry) {
      const { files } = entry.op === 'chat.message' ? JSON.parse(entry.body) : {}
      if (files) markSent(db, forEntry(entry), files)
    },
    stillAllowed(d, entry) {
      const h = forEntry(entry)
      if (!h) return false
      if (entry.op === 'chat.end') {
        const c = getContactRaw(db, h.user_id, h.contact_id)
        return h.state === 'ended' && peopleChatCovers(db, h.user_id) && c?.peer_journal === entry.peer_host
          && c.peer_journal_key === db.prepare('SELECT key_pub FROM fed_peers WHERE host=?').get(entry.peer_host)?.key_pub
      }
      if (!allowed(h)) return 'unavailable'
      return entry.op === 'chat.invite' ? h.state === 'waiting' && h.invite_sent_at + INVITE_TTL_MS > Date.now() : h.state === 'open'
    },
    onDead(d, entry) {
      dead(entry)
      return 'discard'
    },
    onAcked(d, entry, ack) {
      const h = forEntry(entry)
      if (!h || h.state === 'ended' || entry.op === 'chat.end') return
      if (ack?.ignored === true && ['ended', 'unknown'].includes(ack.state)) {
        return finish(h, 'lost', Date.now(), false)
      }
      if (!allowed(h)) return
      if (entry.op === 'chat.invite') {
        if (h.state !== 'waiting') return
        if (Date.now() - h.invite_sent_at >= INVITE_TTL_MS) return finish(h, 'expired', Date.now(), false)
        if (['open', 'invited'].includes(ack?.state) && !ack.ignored) {
          db.prepare("UPDATE fed_rooms SET crossed_seq=first_seq,mutual_retry_at=NULL,mutual_attempts=NULL WHERE id=? AND kind='chat'").run(h.id)
          if (ack.state === 'open') return join(fresh(db, h), Date.now())
          return
        }
        if (typeof ack?.mutual === 'string' && /^fr_[a-zA-Z0-9_-]{1,64}$/.test(ack.mutual) && ack.mutual < h.ref) {
          const attempts = (rowOf(db, h).mutual_attempts ?? 0) + 1
          db.prepare("UPDATE fed_rooms SET mutual_retry_at=?,mutual_attempts=? WHERE id=? AND kind='chat'")
            .run(Date.now() + backoffMs(attempts), attempts, h.id)
          return
        }
      } else if (ack?.state === 'open' && !ack.ignored) return entry.op === 'chat.message' ? noteFiles(h, ack.files === true, JSON.parse(entry.body).n) : undefined
      // An answer without a valid receipt state cannot confirm delivery.
      return () => dead(entry)
    },
  }
  const linkHalf = (entry) => {
    const h = forEntry(entry, 'chat-link:')
    return h?.state === 'open' && allowed(h) ? h : null
  }
  const linkHooks = {
    stillAllowed(d, entry) {
      const h = linkHalf(entry)
      return !!h && linkIsCurrent(db, h, JSON.parse(entry.body))
    },
    onDead: () => 'discard',
    onAcked(d, entry, ack) {
      const h = linkHalf(entry)
      if (h && ack?.state === 'open' && !ack.ignored && peerConfirmed(db, h, JSON.parse(entry.body))) return () => announce(ctx, h)
    },
  }
  const ops = ['chat.invite', 'chat.answer', 'chat.message', 'chat.agents', 'chat.end']
  const api = {
    start, open, send, post, agents, mission, end, retry, sweep, live, endContactTx,
    inbound: Object.fromEntries([...ops, 'chat.mission'].map((op) => [op, handler])),
    outbound: { ...Object.fromEntries(ops.map((op) => [op, hooks])), 'chat.mission': linkHooks },
    setOutbox(o) { outbox = o },
  }
  registry.set(db, api)
  return api
}
