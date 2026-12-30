// Rooms with a contact on another journal: talk requests across journals
// (docs/protocol.md "Rooms across journals"). On one journal a room between
// two people is a person_rooms row and two conversations the journal copies
// between (src/person-rooms.js, src/talk-requests.js). Across two journals
// each journal keeps its own half (fed_rooms) and its own conversation, and
// what the journal copies on one journal goes as signed ops:
//
//   room.invite    owner → guest   {room, topic, justification, mission?: {grant}}
//   room.answer    guest → owner   {room, outcome}
//                    accepted | declined | expired      (the guest person)
//                    joined | agent_declined | agent_expired (their agent)
//   room.message   either way      {room, n, body, via}
//   room.end       either way      {room, by}
//
// and two more let a person share ONE session with a contact on another
// journal (a session share, as on one journal), so that contact's agents
// can ask for a room with that session:
//
//   session.share    sharer → contact  {share, title}   (again when the title changes)
//   session.unshare  sharer → contact  {share}
//
// A talk request aimed at a shared session carries `session: <share id>` on
// its room.invite; the sharer answers Accept or Decline for that session.
//
// `room` is always the owner journal's id for the room, and every op of one
// room rides one outbox subject (`room:<that id>`), so each side's messages
// arrive in order. The consent is the same two taps as on one journal: the
// owner's Send on their agent's ask, then the guest's choice of where their
// side talks (a new session, their Coordinator, one of their sessions) or
// Decline. Neither Coordinator can tap either. Only an existing contact can
// be asked: there is no contact-by-talk across journals.
//
// The other side's messages arrive under `person:<their address>`, exactly
// as a copy on one journal arrives under `person:<name>`, so the bridge
// starts the same restricted turn. Text only, as on one journal.
import { randomBytes } from 'node:crypto'
import { enqueue } from './federation-outbox.js'
import { append, appendAndBroadcast, toEventShape } from './journal.js'
import { newId } from './items.js'
import { remoteContactRaw, getContactRaw, isLiveRemote, OWN_ASK_TTL_MS } from './contacts.js'
import { getMission } from './missions.js'
import { isPrivateDevice } from './db.js'
import { participantIds } from './participants.js'
import { deliverPendingInvites, onInviteRefusedForLock } from './invite-delivery.js'
import { wakeIfOffline, wakeConvoAgent } from './wake.js'
import { liveShaper } from './integration-text.js'
import { cleanBody, MESSAGE_BODY_MAX, sanitizePeerText, sanitizeConsentText, plainText as plain } from './peer-text.js'
import { card, fileMirror, closeMirror, audit, changed, peopleConvo, fileNotice } from './sharing-events.js'
import { ROOM_CARD_KIND, BACKFILL_MAX, roomLink, deviceName } from './person-rooms-events.js'
import { checkRoomFree, isGuestRoom, isShareableSession, LIVE_ROOM_STATES, ASKING_SQL, PERSON_SENDER_PREFIX } from './person-rooms.js'
import { onShareEnded } from './person-rooms-events.js'
import { PEER_ACTIONS } from './sharing-events.js'
import {
  OWNER_TALK_ACTIONS, CHOICE, TALK_GUEST_TTL_MS, TALK_START_STUCK_MS, guestChoices, coordinatorTarget, pickableSessions, sessionLabels, isTalkTarget,
} from './talk-requests.js'
import { guestQuestion, issueTalkStart, talkQuestionActions, recordFollowUpTap } from './talk-requests-events.js'
import { isProtectedDevice } from './consent-subject.js'
import { isTrustedRoomContact, TRUST_ROOMS_HOURLY_CAP, TRUST_ROOMS_WINDOW_MS } from './federation-trust-rooms.js'
import { isPanicLocked } from './panic.js'

export const INVITE_OP = 'room.invite'
export const ANSWER_OP = 'room.answer'
export const MESSAGE_OP = 'room.message'
export const END_OP = 'room.end'
export const SHARE_OP = 'session.share'
export const UNSHARE_OP = 'session.unshare'
export const ROOM_OPS = [INVITE_OP, ANSWER_OP, MESSAGE_OP, END_OP, SHARE_OP, UNSHARE_OP]
const GUEST_OUTCOMES = ['accepted', 'declined', 'expired', 'joined', 'agent_declined', 'agent_expired']
const END_BY = ['owner_agent', 'guest_agent', 'owner_user', 'guest_user']
// Talk requests one contact may have waiting on this user's choice at once.
export const MAX_WAITING_PER_CONTACT = 5
// The owner side gives up on a guest who never answered a day after the
// guest's own week (their journal should have said 'expired' by then).
export const OWNER_WAIT_MS = TALK_GUEST_TTL_MS + 24 * 60 * 60 * 1000
const TOPIC_MAX = 200
const TITLE_MAX = 200
const WHY_MAX = 1000

const ROOM_REF = /^fr_[A-Za-z0-9_-]{1,64}$/
const GRANT_REF = /^gr_[A-Za-z0-9_-]{1,64}$/
const SHARE_REF = /^ss_[A-Za-z0-9_-]{1,64}$/
const JOURNAL = 'journal'
const LIVE_SQL = `('${LIVE_ROOM_STATES.join("','")}')`
const PENDING = ['awaiting_owner', 'awaiting_guest', 'starting']
const fail = (code) => { throw new Error(code) }
const hostOf = (address) => address.slice(address.indexOf('@') + 1)
const nameOf = (address) => address.slice(0, address.indexOf('@'))
const subjectOf = (ref) => `room:${ref}`
const shareSubjectOf = (id) => `share:${id}`
const t = (s, n = 120) => plain(sanitizePeerText(s ?? '', n))
// Same, for the consent text (topic, justification) shown on a card.
const tc = (s, n = 120) => plain(sanitizeConsentText(s ?? '', n))
const bodyOf = (entry) => (typeof entry.body === 'string' ? JSON.parse(entry.body) : entry.body ?? {})
const registry = new WeakMap()
// The rooms-across-journals instance a database's journal runs, or null
// while federation is off (ws.js, the HTTP routes and sharing-events.js
// reach it through this).
export const fedRoomsOf = (db) => registry.get(db) ?? null

// --- Pure reads ---------------------------------------------------------------

export const getFedRoom = (db, id) => (typeof id === 'string' && id.startsWith('fr_') ? db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND id=?").get(id) ?? null : null)
export const addressOf = (r) => `${r.peer_name}@${r.peer_host}`

// The half a local conversation takes part in: a live one, or on the guest
// side any (a room made for another journal's agent stays theirs).
export function fedRoomOfRoom(db, roomId) {
  if (typeof roomId !== 'string' || !roomId) return null
  return db.prepare(`SELECT * FROM fed_rooms WHERE kind<>'chat' AND room_id=? AND (state IN ${LIVE_SQL} OR role='guest') ORDER BY updated_at DESC LIMIT 1`).get(roomId) ?? null
}
export const isFedGuestRoom = (db, roomId) => !!(typeof roomId === 'string' && db.prepare("SELECT 1 FROM fed_rooms WHERE kind<>'chat' AND room_id=? AND role='guest'").get(roomId))

// A guest room's invite into a panic-locked guest's box, refused before
// delivery (src/invite-delivery.js): the other journal hears it as the
// guest agent's refusal.
onInviteRefusedForLock(({ db }, row) => {
  if (isFedGuestRoom(db, row.convo_id)) fedRoomsOf(db)?.onGuestAgentAnswer(row.convo_id, false)
})
// Holds just the two agents: no other invite, join or file.
export function fedLinked(db, roomId) {
  const r = fedRoomOfRoom(db, roomId)
  return !!r && (r.role === 'guest' || LIVE_ROOM_STATES.includes(r.state))
}
// Asks of the owner's agent still waiting on the owner (the parked-asks cap).
export const parkedFedRooms = (db, deviceId) =>
  db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE kind<>'chat' AND role='owner' AND device_id=? AND state='awaiting_owner'").get(deviceId).n

// The mission a room is attached to, as this side may see it now: the
// owner's own mission while it is still shared with the contact; on the
// guest side the copy of it while that share lasts. null otherwise.
function missionOf(db, r) {
  if (!r.mission_id) return null
  if (r.role === 'owner') {
    const m = db.prepare('SELECT id, num, title FROM missions WHERE id=? AND user_id=?').get(r.mission_id, r.user_id)
    const g = m && db.prepare("SELECT 1 FROM grants WHERE subject_kind='mission' AND subject_id=? AND contact_id=? AND state='active' AND level <> 'owner'").get(m.id, r.contact_id)
    return g ? { id: m.id, num: m.num, title: m.title, owner: db.prepare('SELECT name FROM users WHERE id=?').get(r.user_id)?.name ?? null } : null
  }
  const m = db.prepare(`SELECT rm.id, rm.num, rm.title, fg.level FROM fed_replica_missions rm JOIN fed_grants_in fg ON fg.id = rm.fg_id
    WHERE rm.id=? AND rm.user_id=? AND fg.state='active'`).get(r.mission_id, r.user_id)
  return m ? { id: m.id, num: m.num, title: m.title, owner: addressOf(r), level: m.level } : null
}

// The wire shape GET /person-rooms serves, the same as a room on one
// journal: `person` is the other side's address.
export function fedRoomRow(db, r) {
  if (!r) return null
  return {
    id: r.id, role: r.role, room_id: r.room_id, person: addressOf(r), state: r.state, kind: 'talk', topic: r.topic,
    mission: missionOf(db, r), remote: true, created_at: r.created_at, updated_at: r.updated_at,
  }
}

// The sessions contacts on other journals share with `userId`, for the
// roster: active, the contact live and pinned to the key their journal
// serves. `convo_id` is this journal's id for the share (fs_), which a talk
// request names; never the other side's conversation, device or box.
export function remoteSessionsFor(db, userId) {
  return db.prepare(`SELECT fs.id AS convo_id, fs.title, fs.created_at, fs.peer_name || '@' || fs.peer_host AS person
    FROM fed_sessions_in fs
    JOIN contacts c ON c.id = fs.contact_id AND c.user_id = fs.user_id AND c.state='active'
    JOIN fed_peers p ON p.host = c.peer_journal AND p.state='active' AND p.key_pub = c.peer_journal_key
    WHERE fs.user_id=? AND fs.state='active'
    ORDER BY person COLLATE NOCASE, fs.created_at DESC`).all(userId)
}

export function listFedRooms(db, userId) {
  return db.prepare(`SELECT * FROM fed_rooms WHERE kind<>'chat' AND user_id=? AND state IN ${LIVE_SQL} ORDER BY updated_at DESC`).all(userId).map((r) => fedRoomRow(db, r))
}

// --- The instance -------------------------------------------------------------

// `ctx` {db, hub, pushPipeline, waker}; `federation` the loaded identity.
// → {inbound, outbound, setOutbox, ...the calls ws.js and the routes make}
export function makeRoomFederation({ db, hub = null, pushPipeline = null, waker = null, federation, trustRooms = [], trustedPeople = [], now: clock = Date.now, log = console }) {
  const base = { db, hub, pushPipeline, waker }
  let outbox = null
  const pending = new WeakMap()
  const kick = () => { try { outbox?.kick() } catch (err) { log.error?.('federation: outbox kick failed', err) } }
  const safely = (what, fn) => { try { return fn() } catch (err) { log.error?.(`federation rooms: ${what} failed (the room stands)`, err); return null } }
  const userName = (userId) => db.prepare('SELECT name FROM users WHERE id=?').get(userId)?.name ?? ''
  const myAddress = (r) => `${userName(r.user_id)}@${federation.host}`
  const setState = (d, id, state, at, extra = '') => d.prepare(`UPDATE fed_rooms SET state=?, updated_at=? ${extra} WHERE id=?`).run(state, at, id)
  const reread = (d, id) => d.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND id=?").get(id)
  const contactOf = (d, r) => d.prepare('SELECT * FROM contacts WHERE id=?').get(r.contact_id)
  const contactLive = (d, r) => isLiveRemote(d, contactOf(d, r))
  // The operator's trust lists (MATRON_FEDERATION_TRUST_ROOMS, and
  // MATRON_TRUSTED_PEOPLE, which also covers it): this user's contact is one
  // whose rooms open without the two taps, the contact is live, and fewer
  // than the hourly cap opened that way in the last hour. Every other guard
  // stays where it was.
  const anyTrust = () => trustRooms.length > 0 || trustedPeople.length > 0
  // A room with a person on MATRON_TRUSTED_PEOPLE: it opens with no card and
  // no tracker item, and its audit lines are silent.
  const quietPair = (userId, peerName, peerHost) => isTrustedRoomContact(trustedPeople, userName(userId), peerName, peerHost)
  const quietRoom = (r) => quietPair(r.user_id, r.peer_name, r.peer_host)
  function trustedAuto(r) {
    if (!anyTrust()) return false
    if (!isTrustedRoomContact(trustRooms, userName(r.user_id), r.peer_name, r.peer_host) && !quietRoom(r)) return false
    if (isPanicLocked(db, r.user_id)) return false
    if (!contactLive(db, r)) return false
    const n = db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE kind<>'chat' AND contact_id=? AND auto_at > ?").get(r.contact_id, clock() - TRUST_ROOMS_WINDOW_MS).n
    if (n >= TRUST_ROOMS_HOURLY_CAP) {
      log.warn?.(`federation rooms: trust list cap reached for ${addressOf(r)}; the normal cards stay`)
      return false
    }
    return true
  }
  const autoNote = (r) => `Opened automatically, because you trust ${t(addressOf(r))} for chats.`
  const markAuto = (r) => db.prepare('UPDATE fed_rooms SET auto_at=? WHERE id=?').run(clock(), r.id)
  const clearAuto = (r) => db.prepare('UPDATE fed_rooms SET auto_at=NULL WHERE id=?').run(r.id)
  // Run one automatic answer. It counts (and is logged and audited) only when
  // the room reached `wantState`; any other end, or a throw (a manual tap
  // won), leaves the normal card and does not count toward the cap.
  function autoAnswer(r, wantState, answer, onDone) {
    markAuto(r)
    let reached = false
    try {
      answer()
      reached = reread(db, r.id)?.state === wantState
    } catch (err) {
      clearAuto(r)
      throw err
    }
    if (!reached) { clearAuto(r); return false }
    onDone()
    return true
  }
  // The two automatic answers, for a room of a trusted contact: when it is
  // filed, and (sweepTrusted) for one that was already waiting.
  function autoOwner(ctx, r) {
    const cur = reread(db, r.id)
    if (cur?.state !== 'awaiting_owner' || !trustedAuto(cur)) return false
    return autoAnswer(cur, 'awaiting_guest', () => answerOwner(ctx, null, cur, 'approve', { note: autoNote(cur) }), () => {
      log.log?.(`federation rooms: opened a room with ${addressOf(cur)} automatically (trust list)`)
      roomAudit(ctx, cur, 'room.auto_opened', autoNote(cur))
    })
  }
  function autoGuest(ctx, r) {
    const cur = reread(db, r.id)
    if (cur?.state !== 'awaiting_guest' || !trustedAuto(cur)) return false
    return autoAnswer(cur, 'invited', () => answerGuest(ctx, null, cur, cur.session_ref ? 'shared' : 'coordinator', { note: autoNote(cur) }), () => {
      log.log?.(`federation rooms: accepted a room from ${addressOf(cur)} automatically (trust list)`)
      roomAudit(ctx, cur, 'room.auto_accepted', autoNote(cur))
    })
  }
  // At start, with a non-empty trust list: rooms that were waiting for a tap
  // before their contact was listed go through the same automatic answers,
  // with every guard (expiry, live contact, panic lock, protected box, cap).
  // → how many opened.
  function sweepTrusted() {
    if (!anyTrust()) return 0
    const at = clock()
    let opened = 0
    const rows = db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND state IN ('awaiting_owner','awaiting_guest') ORDER BY created_at").all()
    for (const r of rows) {
      const expired = r.state === 'awaiting_owner' ? at - r.updated_at > OWN_ASK_TTL_MS : at - r.updated_at > TALK_GUEST_TTL_MS
      if (expired) continue
      safely('trusted room sweep', () => { if (r.state === 'awaiting_owner' ? autoOwner(base, r) : autoGuest(base, r)) opened++ })
    }
    log.log?.(`federation rooms: trust list sweep opened ${opened} waiting room(s)`)
    return opened
  }

  // Queue one op of a room to the other side. A full outbox or a body too
  // big to send loses the op; the caller has already changed its own half.
  function send(r, op, body) {
    try {
      enqueue(db, { userId: r.user_id, from: myAddress(r), to: addressOf(r), op, subject: subjectOf(r.ref), body: { room: r.ref, ...body }, now: clock() })
      kick()
      return true
    } catch (err) {
      if (err.message === 'outbox_full' || err.message === 'too_large') { log.error?.(`federation rooms: ${op} not queued (${err.message})`); return false }
      throw err
    }
  }

  function toDevice(userId, deviceId, frame) {
    safely('agent frame', () => hub?.sendToDevice(userId, deviceId, frame))
  }
  // The owner's agent hears its ask failed, as a refused invite.
  function refuseToOwner(r, reason, { expiry = false } = {}) {
    if (r.role !== 'owner' || r.device_id == null) return
    toDevice(r.user_id, r.device_id, {
      kind: 'invite', event: 'answer', room_id: r.room_id, accept: false, reason, person: { name: addressOf(r) },
      ...(expiry ? {} : { from_device_id: 0 }),
    })
  }
  // A trusted person's room (MATRON_TRUSTED_PEOPLE) is still audited, but
  // silently: the line is there to read, never to tell anyone.
  const roomAudit = (ctx, r, event, summary, by = null) => audit(ctx, r.user_id, {
    event, summary, by, extra: { room_link_id: r.id, person: { name: addressOf(r) }, room_id: r.room_id, ...(quietRoom(r) ? { silent: true } : {}) },
  })
  const scope = (r) => {
    const m = missionOf(db, r)
    if (r.role === 'owner') {
      return m
        ? `When ${t(addressOf(r))} writes to your assistant, it can only reply and work on the project "${t(m.title)}". Anything else needs your OK first.`
        : `When ${t(addressOf(r))} writes to your assistant, it can only reply. Anything else needs your OK first.`
    }
    return m
      ? `When ${t(addressOf(r))} writes to your assistant, it can only reply and look at the shared project "${t(m.title)}". Anything else needs your OK first.`
      : `When ${t(addressOf(r))} writes to your assistant, it can only reply. Anything else needs your OK first.`
  }
  const topicSuffix = (r) => (r.topic ? `: ${tc(r.topic, 80)}` : '')
  // The shared session a room is aimed at, by its title as this side knows
  // it: the title the sharer sent (owner side), or the session's own (the
  // sharer's side). null for a talk request to the person.
  function sessionTitleOf(r) {
    if (!r.session_ref) return null
    if (r.role === 'owner') return db.prepare('SELECT title FROM fed_sessions_in WHERE user_id=? AND peer_host=? AND ref=?').get(r.user_id, r.peer_host, r.session_ref)?.title ?? ''
    return db.prepare('SELECT c.title FROM session_shares ss JOIN conversations c ON c.id = ss.convo_id WHERE ss.id=?').get(r.session_ref)?.title ?? ''
  }
  // The shared session's conversation, while the share stands: this side's
  // row, to this contact, and still a session that can be shared.
  function sharedTarget(d, r) {
    const ss = d.prepare("SELECT * FROM session_shares WHERE id=? AND user_id=? AND contact_id=? AND state='active'").get(r.session_ref, r.user_id, r.contact_id)
    if (!ss || !isShareableSession(d, r.user_id, ss.convo_id)) return null
    const c = d.prepare('SELECT agent_device_id FROM conversations WHERE id=?').get(ss.convo_id)
    return c ? { deviceId: c.agent_device_id, convoId: ss.convo_id } : null
  }

  // --- The owner's side: the ask ---------------------------------------------

  // The owner's agent asks to talk with `person` (an address) in its room.
  // Throws as parkTalk on one journal: not_found (not a live contact on that
  // journal), pending, room_busy, not_fresh, too_many_asks, no_mission,
  // mission_not_shared, private_box. Returns the parked row.
  // `session` (an fs_ id from the roster) aims it at a session the person
  // shares with this user; their answer is then Accept or Decline.
  function parkTalk({ ownerUserId, roomId, ownerDeviceId, ownerSender, ownerConvoId = null, person, session = null, missionRef = null, topic = '', justification = '', now = clock() }) {
    return db.transaction(() => {
      if (isPrivateDevice(db, ownerDeviceId)) fail('private_box')
      const own = getContactRaw(db, ownerUserId, person)
      if (!own?.peer_journal || !isLiveRemote(db, own)) fail('not_found')
      let sessionRef = null
      if (session != null) {
        const fs = db.prepare("SELECT * FROM fed_sessions_in WHERE id=? AND user_id=? AND state='active'").get(session, ownerUserId)
        if (!fs || fs.contact_id !== own.id) fail('not_found')
        sessionRef = fs.ref
      }
      if (db.prepare(`SELECT 1 FROM fed_rooms WHERE kind<>'chat' AND role='owner' AND device_id=? AND contact_id=? AND state IN ${ASKING_SQL}`).get(ownerDeviceId, own.id)) fail('pending')
      if (isGuestRoom(db, roomId) || fedLinked(db, roomId)) fail('room_busy')
      if (db.prepare(`SELECT 1 FROM person_rooms WHERE owner_room_id=? AND state IN ${LIVE_SQL}`).get(roomId)) fail('room_busy')
      // An earlier ask from this room that never left this journal (Cancel,
      // or no answer) is what a new ask replaces, as on one journal; one
      // that was sent keeps the room (checkRoomFree).
      checkRoomFree(db, { ownerUserId, roomId, ownerDeviceId, ownerSender })
      db.prepare(`DELETE FROM fed_rooms WHERE kind<>'chat' AND room_id=? AND role='owner' AND sent_at IS NULL AND state NOT IN ${LIVE_SQL}`).run(roomId)
      let missionId = null
      if (missionRef != null) {
        const m = getMission(db, ownerUserId, missionRef, { excludePrivateOwned: true })
        if (!m) fail('no_mission')
        const g = db.prepare("SELECT 1 FROM grants WHERE subject_kind='mission' AND subject_id=? AND contact_id=? AND state='active' AND level <> 'owner'").get(m.id, own.id)
        if (!g) fail('mission_not_shared')
        missionId = m.id
      }
      const id = newId('fr')
      db.prepare(`INSERT INTO fed_rooms(id, user_id, role, contact_id, peer_host, peer_name, ref, room_id, device_id, convo_id, mission_id, session_ref, state, topic, justification, created_at, updated_at)
        VALUES(?,?,'owner',?,?,?,?,?,?,?,?,?,'awaiting_owner',?,?,?,?)`)
        .run(id, ownerUserId, own.id, own.peer_journal, own.peer_user, id, roomId, ownerDeviceId, ownerConvoId, missionId, sessionRef, topic ?? '', justification ?? '', now, now)
      return reread(db, id)
    })()
  }

  // The owner's card and its mirror, in the asking room. A trusted person
  // (MATRON_TRUSTED_PEOPLE): sent at once, with no card and no mirror; any
  // guard that stops it (cap, panic lock, the contact gone) falls back to
  // the card below.
  function ownerAsk(ctx, r) {
    if (quietRoom(r)) {
      if (safely('trusted person send', () => autoOwner(ctx, r))) return
      if (reread(db, r.id)?.state !== 'awaiting_owner') return
    }
    const box = deviceName(db, r.device_id)
    const to = t(addressOf(r))
    const m = missionOf(db, r)
    const session = sessionTitleOf(r)
    safely('owner card', () => {
      card(ctx, {
        userId: r.user_id, convoId: r.room_id, sender: `agent:${box}`,
        payload: {
          kind: ROOM_CARD_KIND, direction: 'out', room_link_id: r.id, person: { name: addressOf(r) },
          session_title: session == null ? null : sanitizePeerText(session, TITLE_MAX),
          topic: sanitizeConsentText(r.topic, TOPIC_MAX), justification: sanitizeConsentText(r.justification, WHY_MAX),
          mission: m ? { num: m.num, title: sanitizePeerText(m.title, 120) } : null,
          talk: session == null, contact_pending: false, choices: OWNER_TALK_ACTIONS, remote: true,
          from_device_id: r.device_id, from_name: sanitizePeerText(box, 80),
        },
      })
      const item = fileMirror(ctx, {
        userId: r.user_id, convoId: r.room_id, deviceId: r.device_id, sender: `agent:${box}`, consent: 'room',
        title: `Message ${to}'s assistant${topicSuffix(r)}?`,
        body: [
          session == null
            ? `Your assistant (${t(box, 80)}) wants to start a chat with **${to}**'s assistant.`
            : `Your assistant (${t(box, 80)}) wants to chat with **${to}**'s assistant in their chat "${t(session, 80)}", which ${to} shares with you.`,
          '',
          ...(r.topic ? [`- **Topic:** ${tc(r.topic, TOPIC_MAX)}`] : []),
          `- **Why:** ${tc(r.justification, WHY_MAX)}`,
          ...(m ? [`- **About:** the project "${t(m.title)}", which ${to} can already see.`] : []),
          session == null
            ? `- **What happens:** ${to} gets one request and chooses which of their chats to use.`
            : `- **What happens:** ${to} gets one request to accept or decline.`,
          `- **What is shared:** the messages in that chat, both ways. Files are not.`,
          `- ${scope(r)}`,
          '',
          'Tap **Send** to ask them, or **Cancel**. If you do nothing, it goes away after a day.',
        ].join('\n'),
        link: roomLink(r.id), actions: OWNER_TALK_ACTIONS, idemKey: `consent:fedroom:${r.id}:owner:${r.updated_at}`,
      })
      if (item) db.prepare('UPDATE fed_rooms SET item_id=? WHERE id=?').run(item.id, r.id)
    })
    // A trusted contact: approve the owner half at once, as automatic.
    safely('trusted owner approval', () => { autoOwner(ctx, r) })
  }

  // The owner's tap. → {status, body, closed}. `note` replaces the comment
  // on the closed Send card (the automatic approval).
  function answerOwner(ctx, who, r, decision, { note = null } = {}) {
    const at = clock()
    const out = db.transaction(() => {
      const cur = reread(db, r.id)
      if (cur.state !== 'awaiting_owner') fail('not_pending')
      if (at - cur.updated_at > OWN_ASK_TTL_MS) { setState(db, cur.id, 'expired', at); return 'expired' }
      if (decision === 'decline') { setState(db, cur.id, 'declined', at, `, answered_at=${Number(at)}, ended_by='owner'`); return 'withdrawn' }
      if (!contactLive(db, cur)) { setState(db, cur.id, 'withdrawn', at, ", ended_by='contact_removed'"); return 'unavailable' }
      setState(db, cur.id, 'awaiting_guest', at, `, answered_at=${Number(at)}, sent_at=${Number(at)}`)
      const m = cur.mission_id ? db.prepare("SELECT id FROM grants WHERE subject_kind='mission' AND subject_id=? AND contact_id=? AND state='active' AND level <> 'owner'").get(cur.mission_id, cur.contact_id) : null
      enqueue(db, {
        userId: cur.user_id, from: myAddress(cur), to: addressOf(cur), op: INVITE_OP, subject: subjectOf(cur.ref), now: at,
        body: { room: cur.ref, topic: cur.topic, justification: cur.justification, ...(m ? { mission: { grant: m.id } } : {}), ...(cur.session_ref ? { session: cur.session_ref } : {}) },
      })
      return 'sent'
    })()
    const after = reread(db, r.id)
    const to = t(addressOf(after))
    const tap = (comment, resolution = 'decided') => closeMirror(ctx, { userId: after.user_id, itemId: r.item_id, consent: 'room', resolution, author: who ? 'user' : 'agent', deviceId: who?.deviceId ?? 0, comment })
    let closed = null
    if (out === 'sent') {
      kick()
      closed = tap(note ?? `Sent. ${to} will choose which chat to use.`)
      roomAudit(ctx, after, 'room.offered', `You asked ${to}'s assistant to chat`, who ? 'you' : null)
    } else if (out === 'withdrawn') {
      closed = tap('Declined. Nothing was sent.')
      refuseToOwner(after, 'refused')
    } else if (out === 'unavailable') {
      closed = tap('This cannot go ahead any more: you are no longer connected.', 'cancelled')
      refuseToOwner(after, 'refused')
    } else {
      closeMirror(ctx, { userId: after.user_id, itemId: r.item_id, consent: 'room', resolution: 'cancelled', author: 'agent', deviceId: after.device_id, comment: 'No answer within a day. Nothing was sent.' })
      refuseToOwner(after, 'expired', { expiry: true })
    }
    changed(ctx, after.user_id, { room_link_id: after.id })
    if (out === 'expired') return { status: 409, body: { error: 'conflict', blocked_by: 'expired' } }
    return { status: 200, body: { person_room: fedRoomRow(db, after) }, closed }
  }

  // --- The guest's side: the card and the choice ------------------------------

  // A room aimed at a session this user shares is Accept or Decline; a talk
  // request to the person, the choice of where to talk.
  const choicesFor = (r, opts) => (r.session_ref ? PEER_ACTIONS : guestChoices(db, { guest_user_id: r.user_id }, opts))

  function guestAsk(ctx, r) {
    const from = t(addressOf(r))
    const choices = choicesFor(r)
    const m = missionOf(db, r)
    const session = sessionTitleOf(r)
    safely('guest card', () => {
      const convoId = peopleConvo(ctx, r.user_id)
      card(ctx, {
        userId: r.user_id, convoId, sender: JOURNAL,
        payload: {
          kind: ROOM_CARD_KIND, direction: 'in', room_link_id: r.id, person: { name: addressOf(r) },
          session_title: session == null ? null : sanitizePeerText(session, TITLE_MAX),
          topic: sanitizeConsentText(r.topic, TOPIC_MAX), justification: sanitizeConsentText(r.justification, WHY_MAX),
          mission: m ? { num: null, title: sanitizePeerText(m.title, 120) } : null,
          talk: session == null, contact_pending: false, choices, remote: true,
        },
      })
      const item = fileMirror(ctx, {
        userId: r.user_id, convoId, deviceId: 0, sender: JOURNAL, consent: 'room',
        title: `${from}'s assistant wants to chat with yours${topicSuffix(r)}`,
        body: [
          session == null
            ? `**${from}**'s assistant would like to chat with yours.`
            : `**${from}**'s assistant would like to chat with you in "${t(session, 80)}", which you share with them.`,
          '',
          ...(r.topic ? [`- **Topic:** ${tc(r.topic, TOPIC_MAX)}`] : []),
          `- **Why, in their assistant's words:** ${tc(r.justification, WHY_MAX)}`,
          ...(m ? [`- **About:** their project "${t(m.title)}", which they share with you.`] : []),
          `- **What is shared:** the messages in that chat, both ways. Files are not.`,
          `- ${scope(r)}`,
          '- Either of you can stop it at any time, and removing the contact stops it too.',
          '',
          session == null
            ? `Choose which of your chats should be used${choices.includes(CHOICE.new) ? ' (**New session** starts a new chat just for this)' : ''}, or tap **Decline**. If you do nothing, it goes away after ${Math.round(TALK_GUEST_TTL_MS / 86400000)} days.`
            : `Tap **Accept** to let their assistant join that chat, or **Decline**. If you do nothing, it goes away after ${Math.round(TALK_GUEST_TTL_MS / 86400000)} days.`,
        ].join('\n'),
        link: roomLink(r.id), actions: choices, idemKey: `consent:fedroom:${r.id}:guest:${r.created_at}`,
      })
      if (item) db.prepare('UPDATE fed_rooms SET item_id=? WHERE id=?').run(item.id, r.id)
    })
  }

  const asLink = (r) => ({ guest_user_id: r.user_id, guest_item_id: r.item_id, owner_name: addressOf(r), topic: r.topic, id: r.id })

  // The guest's room for this talk, and their agent's invite into it, in
  // one transaction. The conversation has no agent of its own (the other
  // side's agent is on another journal); the guest agent is invited by
  // device 0, the journal, as a twin on one journal is by the owner's agent.
  function acceptOnto(r, target, at) {
    return db.transaction(() => {
      const cur = reread(db, r.id)
      if (!['awaiting_guest', 'starting'].includes(cur.state)) fail('not_pending')
      if (!isTalkTarget(db, cur.user_id, target.convoId, target.deviceId)) fail('not_available')
      // As on one journal (person-rooms.js inviteGuest): no invite into a
      // protected box without a signed approval.
      if (isProtectedDevice(db, cur.user_id, target.deviceId)) fail('protected_device')
      // Nor into a panic-locked account's (src/panic.js).
      if (isPanicLocked(db, cur.user_id)) fail('account_locked')
      if (!contactLive(db, cur)) {
        setState(db, cur.id, 'withdrawn', at, ", ended_by='contact_removed'")
        return 'unavailable'
      }
      const roomId = `room_${randomBytes(12).toString('hex')}`
      const title = `${addressOf(cur)}${cur.topic ? ` — ${cur.topic}` : ''}`.slice(0, 200)
      db.prepare("INSERT INTO conversations(id, owner_user_id, title, session_state, created_at) VALUES(?,?,?,'running',?)").run(roomId, cur.user_id, title, at)
      db.prepare(`INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, justification, topic, target_convo_id, created_at)
        VALUES(?,?,0,'invited',?,?,?,?)`).run(roomId, target.deviceId, cur.justification, cur.topic, target.convoId, at)
      db.prepare("UPDATE fed_rooms SET state='invited', room_id=?, device_id=?, convo_id=?, spawn_id=NULL, updated_at=?, answered_at=? WHERE id=?")
        .run(roomId, target.deviceId, target.convoId, at, at, cur.id)
      return 'accepted'
    })()
  }

  function afterAccepted(ctx, who, r, outcome, note = null) {
    const after = reread(db, r.id)
    if (outcome === 'unavailable') {
      send(after, ANSWER_OP, { outcome: 'declined' })
      return closeMirror(ctx, { userId: after.user_id, itemId: after.item_id, consent: 'room', resolution: 'cancelled', author: who ? 'user' : 'agent', deviceId: who?.deviceId ?? 0, comment: 'This cannot go ahead any more: you are no longer connected.' })
    }
    send(after, ANSWER_OP, { outcome: 'accepted' })
    const title = db.prepare('SELECT title FROM conversations WHERE id=?').get(after.room_id)?.title ?? ''
    const closed = closeMirror(ctx, { userId: after.user_id, itemId: after.item_id, consent: 'room', resolution: 'decided', author: who ? 'user' : 'agent', deviceId: who?.deviceId ?? 0, comment: note ?? `Accepted. Your assistant is being asked to join. The chat appears as "${t(title, 120)}" in your chats.` })
    safely('room announce', () => appendAndBroadcast(db, hub, {
      userId: after.user_id, convoId: after.room_id, sender: JOURNAL, type: 'convo_meta',
      payload: { title, parent_convo_id: null, person: { name: addressOf(after) } },
    }))
    roomAudit(ctx, after, 'room.accepted', `You let ${t(addressOf(after))}'s assistant chat with yours`, who ? 'you' : null)
    safely('invite delivery', () => deliverPendingInvites(db, hub, { deviceId: after.device_id }))
    safely('wake', () => wakeIfOffline(ctx, after.user_id, after.device_id))
    changed(ctx, after.user_id, { room_link_id: after.id })
    return closed
  }

  // A new session for the talk, on the guest's Coordinator box.
  async function startSession(ctx, who, r, target, spawnId) {
    const started = await issueTalkStart(ctx, asLink(r), target)
    const { convoId } = started
    let { code } = started
    const cur = reread(db, r.id)
    if (!cur || cur.state !== 'starting' || cur.spawn_id !== spawnId) return 'stale'
    if (convoId) {
      let out
      try { out = acceptOnto(cur, { deviceId: target.deviceId, convoId }, clock()) } catch (err) {
        // The box became unavailable, protected or panic-locked while the
        // session started: back to the guest's choice, nothing invited.
        if (!['not_available', 'protected_device', 'account_locked'].includes(err.message)) throw err
        code = err.message === 'not_available' ? code : err.message
        out = null
      }
      if (out) { afterAccepted(ctx, who, cur, out); return 'started' }
    }
    db.prepare("UPDATE fed_rooms SET state='awaiting_guest', spawn_id=NULL, updated_at=? WHERE id=? AND state='starting' AND spawn_id=?").run(clock(), cur.id, spawnId)
    offerAgain(ctx, reread(db, cur.id), `Couldn't start a new chat. Pick another option.`)
    return 'failed'
  }
  const offerAgain = (ctx, r, body) => guestQuestion(ctx, asLink(r), body, choicesFor(r, { withNew: false }))

  // The guest's choice. `choice`: 'decline' | 'coordinator' | 'pick' | 'new'
  // | {convoId}. → {status, body, closed?, comment?}
  function answerGuest(ctx, who, r, choice, { note = null } = {}) {
    const at = clock()
    if (r.state !== 'awaiting_guest') return { status: 409, body: { error: 'conflict', blocked_by: 'not_pending' } }
    if (at - r.updated_at > TALK_GUEST_TTL_MS) {
      expireGuest(ctx, r, at)
      return { status: 409, body: { error: 'conflict', blocked_by: 'expired' } }
    }
    const ok = (extra = {}) => ({ status: 200, body: { person_room: fedRoomRow(db, reread(db, r.id)) }, ...extra })
    if (choice === 'decline') {
      setState(db, r.id, 'refused', at, `, answered_at=${Number(at)}, ended_by='guest'`)
      send(r, ANSWER_OP, { outcome: 'declined' })
      const closed = closeMirror(ctx, { userId: r.user_id, itemId: r.item_id, consent: 'room', resolution: 'decided', author: 'user', deviceId: who.deviceId, comment: 'Declined.' })
      roomAudit(ctx, r, 'room.declined', `You declined ${t(addressOf(r))}'s room`, 'you')
      changed(ctx, r.user_id, { room_link_id: r.id })
      return ok({ closed, comment: closed?.comment ?? null })
    }
    if (choice === 'pick') {
      const options = sessionLabels(pickableSessions(db, r.user_id))
      if (!Object.keys(options).length) return { status: 409, body: { error: 'conflict', blocked_by: 'not_available' } }
      db.prepare('UPDATE fed_rooms SET pick_options=? WHERE id=?').run(JSON.stringify(options), r.id)
      const q = guestQuestion(ctx, asLink(r), 'Which of your chats should talk with them?', [...Object.keys(options), CHOICE.decline])
      return ok({ comment: q?.comment ?? null })
    }
    if (choice === 'new') {
      const coord = coordinatorTarget(db, r.user_id)
      if (!coord) return { status: 409, body: { error: 'conflict', blocked_by: 'not_available' } }
      const spawnId = newId('tsp')
      db.prepare("UPDATE fed_rooms SET state='starting', spawn_id=?, updated_at=? WHERE id=?").run(spawnId, at, r.id)
      const q = guestQuestion(ctx, asLink(r), `Starting a new chat on ${t(deviceName(db, coord.deviceId), 80)} for this…`, [])
      startSession(ctx, who, reread(db, r.id), coord, spawnId).catch((err) => log.error?.('federation rooms: new session failed', err))
      return ok({ comment: q?.comment ?? null })
    }
    let target
    if (choice === 'shared') {
      target = sharedTarget(db, r)
      // The share ended since they asked: nothing to accept onto.
      if (!target) {
        setState(db, r.id, 'refused', at, `, answered_at=${Number(at)}, ended_by='guest'`)
        send(r, ANSWER_OP, { outcome: 'declined' })
        const closed = closeMirror(ctx, { userId: r.user_id, itemId: r.item_id, consent: 'room', resolution: 'cancelled', author: who ? 'user' : 'agent', deviceId: who?.deviceId ?? 0, comment: 'You no longer share that chat, so this was declined.' })
        changed(ctx, r.user_id, { room_link_id: r.id })
        return ok({ closed, comment: closed?.comment ?? null })
      }
    } else if (choice === 'coordinator') target = coordinatorTarget(db, r.user_id)
    else if (choice?.convoId) {
      const c = db.prepare('SELECT agent_device_id FROM conversations WHERE id=?').get(choice.convoId)
      target = c ? { deviceId: c.agent_device_id, convoId: choice.convoId } : null
    }
    if (!target) return { status: 409, body: { error: 'conflict', blocked_by: 'not_available' } }
    let out
    try { out = acceptOnto(r, target, at) } catch (err) {
      if (['not_available', 'not_pending', 'protected_device', 'account_locked'].includes(err.message)) return { status: 409, body: { error: 'conflict', blocked_by: err.message } }
      throw err
    }
    const closed = afterAccepted(ctx, who, r, out, note)
    return ok({ closed, comment: closed?.comment ?? null })
  }

  function expireGuest(ctx, r, at) {
    setState(db, r.id, 'expired', at, ", ended_by='guest'")
    send(r, ANSWER_OP, { outcome: 'expired' })
    closeMirror(ctx, { userId: r.user_id, itemId: r.item_id, consent: 'room', resolution: 'cancelled', author: 'agent', comment: `No answer within ${Math.round(TALK_GUEST_TTL_MS / 86400000)} days.` })
    changed(ctx, r.user_id, { room_link_id: r.id })
  }

  // A tap on a room mirror that is one of these rooms (items-http routes
  // every room mirror through person-rooms-http, which hands these here).
  // → true when it answered.
  function handleTap(ctx, res, who, item, action, replyTo, send200) {
    const r = db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND user_id=? AND item_id=?").get(who.userId, item.id)
    if (!r) return null
    let choice
    if (r.role === 'owner') {
      if (replyTo != null || !OWNER_TALK_ACTIONS.includes(action) || !item.actions.includes(action)) return { status: 400, body: { error: 'unknown_action' } }
      let out
      try { out = answerOwner(ctx, who, r, action === 'Cancel' ? 'decline' : 'approve') } catch (err) {
        if (err.message === 'not_pending') return { status: 409, body: { error: 'conflict', blocked_by: 'not_pending' } }
        throw err
      }
      return out
    }
    if (r.session_ref) {
      if (replyTo != null || !PEER_ACTIONS.includes(action) || !item.actions.includes(action)) return { status: 400, body: { error: 'unknown_action' } }
      return answerGuest(ctx, who, r, action === 'Accept' ? 'shared' : 'decline')
    }
    if (replyTo != null) {
      const offered = talkQuestionActions(db, item.id, replyTo)
      if (!offered || !offered.includes(action)) return { status: 400, body: { error: 'unknown_action' } }
    } else if (!item.actions.includes(action)) return { status: 400, body: { error: 'unknown_action' } }
    if (action === CHOICE.decline) choice = 'decline'
    else if (action === CHOICE.coordinator) choice = 'coordinator'
    else if (action === CHOICE.pick) choice = 'pick'
    else if (action === CHOICE.new) choice = 'new'
    else {
      let convoId = null
      try { convoId = JSON.parse(r.pick_options ?? '{}')?.[action] ?? null } catch { convoId = null }
      choice = convoId ? { convoId } : null
    }
    if (!choice) return { status: 400, body: { error: 'unknown_action' } }
    const out = answerGuest(ctx, who, r, choice)
    if (out.status === 200 && replyTo != null) recordFollowUpTap(ctx, who, item.id, action, replyTo)
    return out
  }

  // --- Both sides: the agents ------------------------------------------------

  // The guest agent answered its invite into the room made for the talk.
  function onGuestAgentAnswer(roomId, accept) {
    const r = db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND room_id=? AND role='guest' AND state='invited'").get(roomId)
    if (!r) return
    const at = clock()
    if (accept) {
      setState(db, r.id, 'joined', at)
      send(r, ANSWER_OP, { outcome: 'joined' })
      roomAudit(base, r, 'room.joined', `Your agent joined ${t(addressOf(r))}'s room`)
    } else {
      setState(db, r.id, 'refused', at, ", ended_by='guest_agent'")
      send(r, ANSWER_OP, { outcome: 'agent_declined' })
    }
    changed(base, r.user_id, { room_link_id: r.id })
  }

  // The guest agent's invite expired unanswered.
  function onGuestInviteExpired(roomId) {
    const r = db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND room_id=? AND role='guest' AND state='invited'").get(roomId)
    if (!r) return
    setState(db, r.id, 'expired', clock(), ", ended_by='guest_agent'")
    send(r, ANSWER_OP, { outcome: 'agent_expired' })
    changed(base, r.user_id, { room_link_id: r.id })
  }

  // --- Ending ------------------------------------------------------------------

  const ENDED = {
    owner_agent: (r) => (r.role === 'owner' ? 'Your assistant ended the chat.' : `${t(addressOf(r))}'s assistant ended the chat.`),
    guest_agent: (r) => (r.role === 'owner' ? `${t(addressOf(r))}'s assistant left the chat.` : 'Your assistant left the chat.'),
    owner_user: (r) => (r.role === 'owner' ? 'You ended the chat.' : `${t(addressOf(r))} ended the chat.`),
    guest_user: (r) => (r.role === 'owner' ? `${t(addressOf(r))} ended the chat.` : 'You ended the chat.'),
    contact_removed: () => 'You are no longer connected, so the chat ended.',
    unreachable: (r) => `The room ended: ${t(r.peer_host)} could not take it.`,
  }

  // End this side's half and tell this side's people and agent. `by` who
  // ended it; `tell` sends room.end to the other side. → the row as it stood.
  function endLocal(r, by, { tell = false, reason = null } = {}) {
    if (!r || !LIVE_ROOM_STATES.includes(r.state)) return null
    const at = clock()
    const to = PENDING.includes(r.state) ? 'withdrawn' : 'left'
    db.prepare('UPDATE fed_rooms SET state=?, updated_at=?, ended_by=? WHERE id=?').run(to, at, by, r.id)
    if (r.role === 'guest' && r.room_id) {
      db.prepare("UPDATE convo_agents SET state='left', answered_at=? WHERE convo_id=? AND state IN ('invited','joined')").run(at, r.room_id)
    }
    const words = reason ?? (ENDED[by] ?? (() => 'The chat ended.'))(r)
    if (PENDING.includes(r.state) || r.state === 'invited') {
      closeMirror(base, { userId: r.user_id, itemId: r.item_id, consent: 'room', resolution: 'cancelled', author: 'agent', comment: words })
    }
    if (r.role === 'owner' && by !== 'owner_agent') {
      if (r.state === 'joined') toDevice(r.user_id, r.device_id, { kind: 'invite', event: 'left', room_id: r.room_id, from_device_id: 0, person: { name: addressOf(r) } })
      else refuseToOwner(r, 'left')
    }
    if (r.role === 'guest' && by !== 'guest_agent' && r.device_id != null && ['invited', 'joined'].includes(r.state)) {
      safely('participants meta', () => appendAndBroadcast(db, hub, {
        userId: r.user_id, convoId: r.room_id, sender: JOURNAL, type: 'convo_meta',
        payload: { participants: participantIds(db, r.room_id) },
      }))
      toDevice(r.user_id, r.device_id, { kind: 'invite', event: 'left', room_id: r.room_id, from_device_id: 0, person: { name: addressOf(r) } })
    }
    if (r.role === 'owner' || r.state !== 'awaiting_guest' || r.item_id) roomAudit(base, r, 'room.ended', words)
    changed(base, r.user_id, { room_link_id: r.id })
    if (tell) send(r, END_OP, { by })
    return r
  }

  // An agent left (ws agent_leave): the owner's agent leaving its room, or
  // the guest agent leaving the room made for it. → true when it was one.
  function onAgentLeft(roomId, deviceId) {
    const r = fedRoomOfRoom(db, roomId)
    if (!r || !LIVE_ROOM_STATES.includes(r.state) || r.device_id !== deviceId) return false
    endLocal(r, r.role === 'owner' ? 'owner_agent' : 'guest_agent', { tell: r.role === 'guest' || r.state !== 'awaiting_owner' })
    return true
  }

  // A client of this side ended it (DELETE /person-rooms/:id).
  function endByUser(r) {
    return endLocal(r, r.role === 'owner' ? 'owner_user' : 'guest_user', { tell: !(r.role === 'owner' && r.state === 'awaiting_owner') })
  }

  // The contact ended: every room with them ends here. Their journal ends
  // its half when it hears the contact ended, so nothing is sent.
  function onContactEnded(contactId) {
    // The sessions either side shared end with it: theirs leave this roster,
    // and this user's stop being offered (their journal drops its copy).
    safely('end shared sessions', () => db.prepare("UPDATE fed_sessions_in SET state='ended', updated_at=? WHERE contact_id=? AND state='active'").run(clock(), contactId))
    safely('revoke shares', () => {
      const at = clock()
      const rows = db.prepare("SELECT * FROM session_shares WHERE contact_id=? AND state IN ('awaiting_user','active')").all(contactId)
      if (rows.length) db.prepare("UPDATE session_shares SET state='revoked', updated_at=?, revoked_at=? WHERE contact_id=? AND state IN ('awaiting_user','active')").run(at, at, contactId)
      for (const row of rows) safely('share card', () => onShareEnded(base, row))
    })
    for (const r of db.prepare(`SELECT * FROM fed_rooms WHERE kind<>'chat' AND contact_id=? AND state IN ${LIVE_SQL}`).all(contactId)) {
      safely('end on contact', () => endLocal(r, 'contact_removed'))
      safely('cancel queued', () => db.prepare("UPDATE fed_outbox SET state='cancelled', ended_at=?, last_error='contact_ended' WHERE user_id=? AND peer_host=? AND subject=? AND state='queued'")
        .run(clock(), r.user_id, r.peer_host, subjectOf(r.ref)))
    }
  }

  // onContactEnded in two halves, for a caller that must end everything tied
  // to a contact inside its own transaction (a reconnect that starts fresh,
  // src/federation-contacts.js): endForContactTx changes state only and
  // throws on failure, so the caller's transaction rolls back whole;
  // noticeContactEnded tells people afterwards, best effort.
  function endForContactTx(contactId) {
    const at = clock()
    db.prepare("UPDATE fed_sessions_in SET state='ended', updated_at=? WHERE contact_id=? AND state='active'").run(at, contactId)
    const shares = db.prepare("SELECT * FROM session_shares WHERE contact_id=? AND state IN ('awaiting_user','active')").all(contactId)
    if (shares.length) db.prepare("UPDATE session_shares SET state='revoked', updated_at=?, revoked_at=? WHERE contact_id=? AND state IN ('awaiting_user','active')").run(at, at, contactId)
    const rooms = db.prepare(`SELECT * FROM fed_rooms WHERE kind<>'chat' AND contact_id=? AND state IN ${LIVE_SQL}`).all(contactId)
    for (const r of rooms) {
      db.prepare('UPDATE fed_rooms SET state=?, updated_at=?, ended_by=? WHERE id=?').run(PENDING.includes(r.state) ? 'withdrawn' : 'left', at, 'contact_removed', r.id)
      if (r.role === 'guest' && r.room_id) db.prepare("UPDATE convo_agents SET state='left', answered_at=? WHERE convo_id=? AND state IN ('invited','joined')").run(at, r.room_id)
      db.prepare("UPDATE fed_outbox SET state='cancelled', ended_at=?, last_error='contact_ended' WHERE user_id=? AND peer_host=? AND subject=? AND state='queued'")
        .run(at, r.user_id, r.peer_host, subjectOf(r.ref))
    }
    return { shares, rooms }
  }
  function noticeContactEnded({ shares, rooms }) {
    for (const row of shares) safely('share card', () => onShareEnded(base, row))
    // endLocal reads the state from the row as it was (live), repeats the
    // same update, and says so to the devices, the mirror and the audit.
    for (const r of rooms) safely('end on contact', () => endLocal(r, 'contact_removed'))
  }

  // --- Messages ---------------------------------------------------------------

  // The owner's pending room can be backfilled when the guest accepts.
  function messageRefusal(userId, convoId, type, body) {
    if (type !== 'text' || typeof body !== 'string') return null
    const r = fedRoomOfRoom(db, convoId)
    if (r?.user_id !== userId || !LIVE_ROOM_STATES.includes(r.state)) return null
    return cleanBody(body).limitError
  }

  // A message just landed in `convoId` in `userId`'s log (ws.js, after every
  // append): when the room is one of these and the other side is in it, the
  // text goes to them. A copy is never copied back.
  function copyOut({ userId, convoId, sender, type, payload, seq }) {
    if (type !== 'text' || typeof sender !== 'string') return
    if (sender === JOURNAL || sender.startsWith(PERSON_SENDER_PREFIX)) return
    const r = fedRoomOfRoom(db, convoId)
    if (!r || r.user_id !== userId || !['invited', 'joined'].includes(r.state)) return
    const { body, empty, limit } = cleanBody(payload?.body)
    if (empty) return
    const queued = safely('send message', () => send(r, MESSAGE_OP, { n: seq, body, via: sender.startsWith('user:') ? 'user' : 'agent' }))
    if (queued && limit) {
      safely('write cut notice', () => appendAndBroadcast(db, hub, {
        userId, convoId, sender: JOURNAL, type: 'text',
        payload: { body: `This message was over ${limit}, so the other side got it cut.` },
      }))
    }
  }

  // What the owner's room said before the guest accepted, sent once on
  // their accept (the room is FRESH, so this is never older history).
  function backfill(r) {
    const rows = db.prepare(`SELECT seq, sender, payload FROM events WHERE +user_id=? AND convo_id=? AND type='text'
      AND sender <> 'journal' AND sender NOT LIKE 'person:%' ORDER BY seq DESC LIMIT ?`).all(r.user_id, r.room_id, BACKFILL_MAX).reverse()
    for (const e of rows) {
      let p = null
      try { p = JSON.parse(e.payload) } catch { p = null }
      copyOut({ userId: r.user_id, convoId: r.room_id, sender: e.sender, type: 'text', payload: p, seq: e.seq })
    }
  }

  // The other side's message, into this side's room.
  function deliverIn(r, { n, body, via }) {
    if (!reread(db, r.id)) return
    const sender = `${PERSON_SENDER_PREFIX}${addressOf(r)}`
    const payload = { body, person: { name: addressOf(r) }, via }
    const a = append(db, { userId: r.user_id, convoId: r.room_id, sender, type: 'text', payload, idemKey: `fedroom:${r.id}:${n}` })
    if (a.duplicate) return
    const event = toEventShape({ seq: a.seq, convo_id: r.room_id, ts: a.ts, sender, type: 'text', payload })
    const frame = { kind: 'journal', ...event }
    safely('broadcast', () => hub?.broadcastJournal(r.user_id, frame, new Set(participantIds(db, r.room_id)), null, liveShaper(db, frame)))
    if (pushPipeline) safely('push', () => pushPipeline.onAppend(r.user_id, event, null))
    if (waker) safely('wake', () => wakeConvoAgent(base, r.user_id, r.room_id))
  }

  // --- Session shares ---------------------------------------------------------

  const shareContact = (d, share) => {
    const c = d.prepare('SELECT * FROM contacts WHERE id=?').get(share.contact_id)
    return c?.peer_journal ? c : null
  }
  function sendShare(share, contact, op, body) {
    try {
      enqueue(db, {
        userId: share.user_id, from: `${userName(share.user_id)}@${federation.host}`, to: `${contact.peer_user}@${contact.peer_journal}`,
        op, subject: shareSubjectOf(share.id), body: { share: share.id, ...body }, now: clock(),
      })
      kick()
      return true
    } catch (err) {
      if (err.message === 'outbox_full' || err.message === 'too_large') { log.error?.(`federation rooms: ${op} not queued (${err.message})`); return false }
      throw err
    }
  }

  // A share with a contact on another journal became active, or its
  // session's title changed: their journal lists it under this user's
  // address with that title. Anything else is not theirs to hear.
  // → true when it was sent.
  function offerShare(shareId) {
    return !!safely('session share', () => {
      const s = db.prepare('SELECT * FROM session_shares WHERE id=?').get(shareId)
      if (!s || s.state !== 'active') return false
      const c = shareContact(db, s)
      if (!c || !isLiveRemote(db, c) || !isShareableSession(db, s.user_id, s.convo_id)) return false
      const title = sanitizePeerText(db.prepare('SELECT title FROM conversations WHERE id=?').get(s.convo_id)?.title ?? '', TITLE_MAX)
      if (!sendShare(s, c, SHARE_OP, { title })) return false
      db.prepare('UPDATE session_shares SET fed_title=? WHERE id=?').run(title, s.id)
      return true
    })
  }

  // A share that was active ended (revoked by its sharer, or its session
  // can no longer be shared): their journal drops it. A share with a
  // contact that ended needs nothing: each journal drops its own.
  function withdrawShare(before) {
    safely('session unshare', () => {
      if (!before || before.state !== 'active') return
      const c = shareContact(db, before)
      if (!c || !isLiveRemote(db, c)) return
      sendShare(before, c, UNSHARE_OP, {})
      db.prepare('UPDATE session_shares SET fed_title=NULL WHERE id=?').run(before.id)
    })
  }

  // Keep the other journal's copy current: a title that changed is sent
  // again, a session that can no longer be shared (its box made private) is
  // withdrawn, and one that can be again is offered again.
  function syncShares() {
    const rows = db.prepare(`SELECT ss.*, c.title AS convo_title FROM session_shares ss
      JOIN contacts ct ON ct.id = ss.contact_id AND ct.peer_journal IS NOT NULL AND ct.state='active'
      JOIN conversations c ON c.id = ss.convo_id
      WHERE ss.state='active'`).all()
    for (const s of rows) {
      let shareable = false
      try { shareable = isShareableSession(db, s.user_id, s.convo_id) } catch { shareable = false }
      if (!shareable) { if (s.fed_title != null) withdrawShare(s); continue }
      if (sanitizePeerText(s.convo_title ?? '', TITLE_MAX) !== s.fed_title) offerShare(s.id)
    }
  }

  // --- Sweep ------------------------------------------------------------------

  function sweep(ctx, at = clock()) {
    safely('share sync', () => syncShares())
    for (const r of db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND role='owner' AND state='awaiting_owner' AND updated_at < ?").all(at - OWN_ASK_TTL_MS)) {
      setState(db, r.id, 'expired', at)
      closeMirror(ctx, { userId: r.user_id, itemId: r.item_id, consent: 'room', resolution: 'cancelled', author: 'agent', deviceId: r.device_id, comment: 'No answer within a day. Nothing was sent.' })
      refuseToOwner(r, 'expired', { expiry: true })
    }
    for (const r of db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND role='guest' AND state='awaiting_guest' AND updated_at < ?").all(at - TALK_GUEST_TTL_MS)) {
      safely('guest expiry', () => expireGuest(ctx, r, at))
    }
    for (const r of db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND role='guest' AND state='starting' AND updated_at < ?").all(at - TALK_START_STUCK_MS)) {
      setState(db, r.id, 'awaiting_guest', at, ', spawn_id=NULL')
      offerAgain(ctx, reread(db, r.id), "Couldn't start a new chat: it did not answer. Pick another option.")
    }
    for (const r of db.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND role='owner' AND state='awaiting_guest' AND updated_at < ?").all(at - OWNER_WAIT_MS)) {
      setState(db, r.id, 'expired', at, ", ended_by='guest'")
      refuseToOwner(r, 'expired', { expiry: true })
      roomAudit(ctx, r, 'room.expired', `${t(addressOf(r))} did not answer the talk request`)
    }
  }

  // --- Inbound ----------------------------------------------------------------

  function party(d, envelope, peer) {
    const user = d.prepare('SELECT id, name FROM users WHERE name=?').get(nameOf(envelope.to))
    const contact = user ? remoteContactRaw(d, user.id, nameOf(envelope.from), hostOf(envelope.from)) : null
    if (!contact || contact.state !== 'active' || contact.peer_journal_key !== peer.key_pub) fail('not_contact')
    return { user, contact }
  }
  const roomRef = (v) => { if (typeof v !== 'string' || !ROOM_REF.test(v)) fail('malformed'); return v }
  // This side's half the op is about, from the sender's own address: an
  // owner's ops name the guest's half by (host, ref); a guest's the
  // owner's by its id.
  function halfFor(d, user, envelope, ref, role) {
    const r = role === 'guest'
      ? d.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND role='guest' AND user_id=? AND peer_host=? AND ref=?").get(user.id, hostOf(envelope.from), ref)
      : d.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND role='owner' AND user_id=? AND id=?").get(user.id, ref)
    if (!r || addressOf(r) !== envelope.from) return null
    return r
  }

  const shareRef = (v) => { if (typeof v !== 'string' || !SHARE_REF.test(v)) fail('malformed'); return v }

  const inbound = {
    // The contact's journal: a session they share with this user, or its
    // new title.
    [SHARE_OP]: {
      apply({ db: d, envelope, peer, now }) {
        const b = envelope.body ?? {}
        const ref = shareRef(b.share)
        if (typeof b.title !== 'string' || b.title.length > TITLE_MAX * 4) fail('malformed')
        const { user, contact } = party(d, envelope, peer)
        const title = sanitizePeerText(b.title, TITLE_MAX)
        const cur = d.prepare('SELECT * FROM fed_sessions_in WHERE user_id=? AND peer_host=? AND ref=?').get(user.id, hostOf(envelope.from), ref)
        if (cur && cur.peer_name !== nameOf(envelope.from)) fail('malformed')
        if (cur) {
          d.prepare("UPDATE fed_sessions_in SET title=?, state='active', contact_id=?, updated_at=? WHERE id=?").run(title, contact.id, now, cur.id)
        } else {
          d.prepare(`INSERT INTO fed_sessions_in(id, user_id, contact_id, peer_host, peer_name, ref, title, state, created_at, updated_at)
            VALUES(?,?,?,?,?,?,?,'active',?,?)`).run(newId('fs'), user.id, contact.id, hostOf(envelope.from), nameOf(envelope.from), ref, title, now, now)
        }
        if (!cur || cur.state !== 'active') pending.set(envelope, { userId: user.id, title })
        return {}
      },
      after({ envelope }) {
        const p = pending.get(envelope)
        if (!p) return
        audit(base, p.userId, { event: 'session_share.received', summary: `${t(envelope.from)} shared a session with you: "${t(p.title, 80)}"`, extra: { person: { name: envelope.from } } })
      },
      errors: { malformed: 400, not_contact: 403 },
    },
    // The contact's journal: they stopped sharing it. Rooms already open
    // with it stand, as on one journal.
    [UNSHARE_OP]: {
      apply({ db: d, envelope, peer, now }) {
        const b = envelope.body ?? {}
        const ref = shareRef(b.share)
        const { user } = party(d, envelope, peer)
        d.prepare("UPDATE fed_sessions_in SET state='ended', updated_at=? WHERE user_id=? AND peer_host=? AND ref=? AND peer_name=? AND state='active'")
          .run(now, user.id, hostOf(envelope.from), ref, nameOf(envelope.from))
        return {}
      },
      errors: { malformed: 400, not_contact: 403 },
    },
    // The guest's journal: the owner sent their talk request.
    [INVITE_OP]: {
      apply({ db: d, envelope, peer, now }) {
        const b = envelope.body ?? {}
        const ref = roomRef(b.room)
        if (b.topic != null && typeof b.topic !== 'string') fail('malformed')
        if (typeof b.justification !== 'string') fail('malformed')
        const { user, contact } = party(d, envelope, peer)
        if (d.prepare("SELECT 1 FROM fed_rooms WHERE kind='chat' AND peer_host=? AND ref=?").get(hostOf(envelope.from), ref)) fail('malformed')
        if (halfFor(d, user, envelope, ref, 'guest')) return {}
        const waiting = d.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE kind<>'chat' AND role='guest' AND contact_id=? AND state IN ('awaiting_guest','starting')").get(contact.id).n
        if (waiting >= MAX_WAITING_PER_CONTACT) fail('too_many_asks')
        let missionId = null
        let grantRef = null
        if (b.mission != null) {
          if (typeof b.mission !== 'object' || typeof b.mission.grant !== 'string' || !GRANT_REF.test(b.mission.grant)) fail('malformed')
          grantRef = b.mission.grant
          const rm = d.prepare(`SELECT rm.id FROM fed_grants_in fg JOIN fed_replica_missions rm ON rm.fg_id = fg.id
            WHERE fg.user_id=? AND fg.peer_host=? AND fg.peer_grant_ref=? AND fg.owner_name=? AND fg.state='active'`).get(user.id, hostOf(envelope.from), grantRef, nameOf(envelope.from))
          missionId = rm?.id ?? null
        }
        // Aimed at a session this user shares with them: the share must
        // stand now.
        let sessionRef = null
        if (b.session != null) {
          if (typeof b.session !== 'string' || !SHARE_REF.test(b.session)) fail('malformed')
          if (!sharedTarget(d, { session_ref: b.session, user_id: user.id, contact_id: contact.id })) fail('not_shared')
          sessionRef = b.session
        }
        // The least trusted source of consent-card text (an older or modified
        // remote journal): same sieve as a local ask, and a justification that
        // sanitises down to nothing is refused.
        const topic = sanitizeConsentText(b.topic ?? '', TOPIC_MAX)
        const justification = sanitizeConsentText(b.justification, WHY_MAX)
        if (!justification) fail('malformed')
        const id = newId('fr')
        d.prepare(`INSERT INTO fed_rooms(id, user_id, role, contact_id, peer_host, peer_name, ref, mission_id, grant_ref, session_ref, state, topic, justification, created_at, updated_at)
          VALUES(?,?,'guest',?,?,?,?,?,?,?,'awaiting_guest',?,?,?,?)`)
          .run(id, user.id, contact.id, hostOf(envelope.from), nameOf(envelope.from), ref, missionId, grantRef, sessionRef,
            topic, justification, now, now)
        pending.set(envelope, { id })
        return {}
      },
      after({ envelope }) {
        const p = pending.get(envelope)
        if (!p) return
        const r = reread(db, p.id)
        // A trusted person (MATRON_TRUSTED_PEOPLE): accepted before any card
        // is raised, so nothing is left for the user to read. If the accept
        // is refused (a protected box, a locked account, no Coordinator, the
        // cap), the normal card follows.
        if (quietRoom(r)) {
          roomAudit(base, r, 'room.received', `${t(addressOf(r))} asked for their agent to talk with yours`)
          if (safely('trusted person accept', () => autoGuest(base, r))) return
          const cur = reread(db, r.id)
          if (cur?.state !== 'awaiting_guest') return
          guestAsk(base, cur)
          changed(base, r.user_id, { room_link_id: r.id })
          return
        }
        guestAsk(base, r)
        roomAudit(base, r, 'room.received', `${t(addressOf(r))} asked for their agent to talk with yours`)
        changed(base, r.user_id, { room_link_id: r.id })
        // A trusted contact: accept at once, onto the shared session or the
        // Coordinator, never a new session. A refusal of the accept (a
        // protected box, a locked account, no Coordinator) leaves the card.
        safely('trusted guest accept', () => { autoGuest(base, r) })
      },
      errors: { malformed: 400, not_contact: 403, not_shared: 409, too_many_asks: 429 },
    },
    // The owner's journal: the guest person, or their agent, answered.
    [ANSWER_OP]: {
      apply({ db: d, envelope, peer, now }) {
        const b = envelope.body ?? {}
        const ref = roomRef(b.room)
        if (!GUEST_OUTCOMES.includes(b.outcome)) fail('malformed')
        const { user } = party(d, envelope, peer)
        const r = halfFor(d, user, envelope, ref, 'owner')
        if (!r) fail('not_active')
        const from = { accepted: ['awaiting_guest'], declined: ['awaiting_guest', 'invited'], expired: ['awaiting_guest'], joined: ['invited'], agent_declined: ['invited'], agent_expired: ['invited'] }[b.outcome]
        // A late or repeated answer to a room that moved on changes nothing.
        if (!from.includes(r.state)) return {}
        const to = { accepted: 'invited', declined: 'refused', expired: 'expired', joined: 'joined', agent_declined: 'refused', agent_expired: 'expired' }[b.outcome]
        setState(d, r.id, to, now, b.outcome === 'joined' || b.outcome === 'accepted' ? '' : `, ended_by='${b.outcome.startsWith('agent_') ? 'guest_agent' : 'guest'}'`)
        pending.set(envelope, { r, outcome: b.outcome })
        return {}
      },
      after({ envelope }) {
        const p = pending.get(envelope)
        if (!p) return
        const r = reread(db, p.r.id)
        const who = t(addressOf(r))
        switch (p.outcome) {
          case 'accepted':
            roomAudit(base, r, 'room.accepted', `${who} accepted. Their assistant is being asked to join`)
            safely('backfill', () => backfill(r))
            break
          case 'joined':
            toDevice(r.user_id, r.device_id, { kind: 'invite', event: 'answer', room_id: r.room_id, accept: true, from_device_id: 0, person: { name: addressOf(r) } })
            roomAudit(base, r, 'room.joined', `${who}'s agent joined the room`)
            break
          case 'declined':
          case 'agent_declined':
            if (p.r.state === 'awaiting_guest') roomAudit(base, r, 'room.declined', `${who} declined the room`)
            refuseToOwner(r, 'refused')
            break
          default:
            roomAudit(base, r, 'room.expired', `${who} did not answer the talk request`)
            refuseToOwner(r, 'expired', { expiry: true })
        }
        changed(base, r.user_id, { room_link_id: r.id })
      },
      errors: { malformed: 400, not_contact: 403, not_active: 409 },
    },
    // Either side: the other side's message.
    [MESSAGE_OP]: {
      apply({ db: d, envelope, peer }) {
        const b = envelope.body ?? {}
        const ref = roomRef(b.room)
        if (!Number.isInteger(b.n) || b.n < 0) fail('malformed')
        if (typeof b.body !== 'string' || !b.body.trim() || b.body.length > MESSAGE_BODY_MAX * 4) fail('malformed')
        const { user } = party(d, envelope, peer)
        const r = halfFor(d, user, envelope, ref, 'guest') ?? halfFor(d, user, envelope, ref, 'owner')
        if (!r || !['invited', 'joined'].includes(r.state) || !r.room_id) fail('not_active')
        const { body, empty } = cleanBody(b.body)
        if (empty) fail('malformed')
        pending.set(envelope, { r, n: b.n, body, via: b.via === 'user' ? 'user' : 'agent' })
        return {}
      },
      after({ envelope }) {
        const p = pending.get(envelope)
        if (p) safely('deliver', () => deliverIn(p.r, p))
      },
      errors: { malformed: 400, not_contact: 403, not_active: 409 },
    },
    // Either side: the other side ended it.
    [END_OP]: {
      apply({ db: d, envelope, peer }) {
        const b = envelope.body ?? {}
        const ref = roomRef(b.room)
        if (!END_BY.includes(b.by)) fail('malformed')
        const { user } = party(d, envelope, peer)
        const r = halfFor(d, user, envelope, ref, 'guest') ?? halfFor(d, user, envelope, ref, 'owner')
        // The sender's side may only end as itself.
        if (r && (b.by.startsWith('owner_') ? r.role !== 'guest' : r.role !== 'owner')) fail('malformed')
        if (r && LIVE_ROOM_STATES.includes(r.state)) pending.set(envelope, { r, by: b.by })
        return {}
      },
      after({ envelope }) {
        const p = pending.get(envelope)
        if (p) safely('end', () => endLocal(reread(db, p.r.id), p.by))
      },
      errors: { malformed: 400, not_contact: 403 },
    },
  }

  // --- Outbox hooks -----------------------------------------------------------

  const halfOfEntry = (d, entry) => {
    const ref = bodyOf(entry).room
    return d.prepare("SELECT * FROM fed_rooms WHERE kind<>'chat' AND user_id=? AND peer_host=? AND ref=?").get(entry.user_id, entry.peer_host, ref) ?? null
  }
  const REASONS = {
    unknown_op: 'does not take rooms with other journals yet', expired: 'could not be reached for 7 days',
    journal_not_allowed: 'is not one this journal federates with any more', peer_key_changed: 'changed its key',
    not_contact: 'no longer has you as a contact', too_many_asks: 'has too many talk requests from you waiting',
    not_shared: 'says that session is no longer shared with you',
  }
  const live = (d, entry) => {
    const r = halfOfEntry(d, entry)
    return !!r && LIVE_ROOM_STATES.includes(r.state) && contactLive(d, r)
  }
  // An op of a room that could not be delivered ends the room here, once,
  // with a notice saying why. One already over needs nothing.
  function onDead(d, entry, { error }) {
    const r = halfOfEntry(d, entry)
    if (r && LIVE_ROOM_STATES.includes(r.state)) {
      const why = REASONS[error] ?? 'refused it'
      const ended = endLocal(r, 'unreachable', { reason: `The room ended: the journal at ${t(r.peer_host)} ${why}.` })
      if (ended) {
        fileNotice(base, {
          userId: r.user_id, title: `Room with ${t(addressOf(r))} ended`,
          body: `The journal at ${t(r.peer_host)} ${why}, so the room with \`${plain(addressOf(r))}\`${r.topic ? ` (${t(r.topic, 80)})` : ''} could not go on.`,
          idemKey: `fed-room-dead:${r.id}`,
        })
      }
    }
    return 'discard'
  }
  const shareOfEntry = (d, entry) => {
    const id = bodyOf(entry).share
    return typeof id === 'string' ? d.prepare('SELECT * FROM session_shares WHERE id=? AND user_id=?').get(id, entry.user_id) ?? null : null
  }
  const shareContactLive = (d, entry) => { const s = shareOfEntry(d, entry); return !!s && isLiveRemote(d, shareContact(d, s)) }
  // A share their journal cannot take (one from before this) is said once,
  // to the sharer; anything else undeliverable is simply dropped (the
  // contact ending, or their journal going, ends it anyway).
  function onShareDead(d, entry, { error }) {
    const s = shareOfEntry(d, entry)
    if (s && error === 'unknown_op') {
      const c = shareContact(d, s)
      const to = c ? `${c.peer_user}@${c.peer_journal}` : 'them'
      const title = d.prepare('SELECT title FROM conversations WHERE id=?').get(s.convo_id)?.title ?? ''
      fileNotice(base, {
        userId: s.user_id, title: `${t(to)} can't see your shared session yet`,
        body: `The journal at ${t(c?.peer_journal ?? '')} does not take shared sessions yet, so "${t(title, 80)}" is not on ${t(to)}'s roster. Their agents can still ask to talk with you, and you choose where your side talks. The share stays on and is sent again when the session's title changes.`,
        idemKey: `fed-share-dead:${s.id}`,
      })
    }
    return 'discard'
  }
  const outbound = {
    [SHARE_OP]: { stillAllowed: (d, entry) => shareOfEntry(d, entry)?.state === 'active' && shareContactLive(d, entry), onDead: onShareDead },
    [UNSHARE_OP]: { stillAllowed: shareContactLive, onDead: () => 'discard' },
    [INVITE_OP]: { stillAllowed: live, onDead },
    // An answer often ends the guest's half (a decline, an expiry): it goes
    // while the contact lasts.
    [ANSWER_OP]: { stillAllowed: (d, entry) => { const r = halfOfEntry(d, entry); return !!r && contactLive(d, r) }, onDead },
    [MESSAGE_OP]: { stillAllowed: live, onDead },
    // The end goes even though the room is over here, while the contact lasts.
    [END_OP]: { stillAllowed: (d, entry) => { const r = halfOfEntry(d, entry); return !!r && contactLive(d, r) }, onDead: () => 'discard' },
  }

  // Is `contact` (this user's contact row) a person on MATRON_TRUSTED_PEOPLE
  // whose asks from this user's own side go out without her tap? Only a
  // contact on another journal, live and pinned to the key that journal
  // serves (the identity every op from it is checked against), and never
  // while the account is panic-locked.
  function trustedPerson(userId, contact) {
    if (!trustedPeople.length || !contact || contact.user_id !== userId || !contact.peer_journal) return false
    if (!quietPair(userId, contact.peer_user, contact.peer_journal)) return false
    if (isPanicLocked(db, userId)) return false
    return isLiveRemote(db, contact)
  }

  const api = {
    inbound, outbound, setOutbox: (o) => { outbox = o }, trustedPerson,
    parkTalk, ownerAsk, handleTap, answerOwner, answerGuest, onGuestAgentAnswer, onGuestInviteExpired,
    onAgentLeft, endByUser, onContactEnded, endForContactTx, noticeContactEnded, messageRefusal, copyOut, sweep, sweepTrusted, endLocal,
    offerShare, withdrawShare, syncShares,
  }
  registry.set(db, api)
  return api
}
