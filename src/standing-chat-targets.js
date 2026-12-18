// Standing chat targets (MATRON_STANDING_CHAT_TARGETS, empty by default): a
// short list of agent boxes that the user's own sessions may open a chat
// with at once, with no consent card and no wait for the Coordinator. Meant
// for sessions whose every action already sits behind a gate of its own (a
// merge queue that merges only on the user's tap, a read-only query desk,
// the Coordinator itself), where the card adds nothing.
//
// The journal approves such a chat ask itself, right after parking it, when
// ALL of these hold (standingChatApproval below); otherwise the ask gets its
// card exactly as before:
//   - the invitee is a listed box, and is one of the asking user's devices;
//   - it is an invite (agent_invite), not a request to join a room;
//   - the room, its box, the asking box and every box already in the room are
//     the user's own; none is user-only, protected or private;
//   - every conversation the ask names is the user's;
//   - no other person or other journal is in the room;
//   - nothing in the ask's history came from an integration;
//   - the account is not panic-locked;
//   - fewer than MATRON_STANDING_CHAT_DAILY_CAP of these approvals in the
//     last 24 h (default 200; 0 = no cap).
// Each approval is written like the journal's other automatic approvals: a
// consent_decisions row with cause_kind 'setting' and cause_ref
// 'standing_chat_targets', the security log's chat_approved line, and a
// client-only consent_decision event in the room carrying that cause.
import { isUserOnlyChat, chatAskInvolvesPrivate, CONSENT_DAILY_WINDOW_MS } from './consent.js'
import { getParticipant } from './participants.js'
import { integrationAskRefusal } from './cause-hops.js'
import { panicLock } from './panic.js'

export const STANDING_CHAT_REF = 'standing_chat_targets'
export const STANDING_CHAT_REASON = 'auto-approved (standing chat target)'
export const STANDING_CHAT_DAILY_CAP_DEFAULT = 200

// "12, 34,56" → Set{12, 34, 56}. Entries that are not positive integers are
// left out and returned in `bad` so the caller can log them; an empty or
// unset value is an empty set (the feature is off).
export function parseStandingChatTargets(raw) {
  const targets = new Set()
  const bad = []
  if (typeof raw !== 'string') return { targets, bad }
  for (const part of raw.split(',')) {
    const s = part.trim()
    if (!s) continue
    if (/^[1-9]\d{0,15}$/.test(s)) targets.add(Number(s))
    else bad.push(s)
  }
  return { targets, bad }
}

export function standingChatApprovalsSince(db, userId, since) {
  return db.prepare("SELECT COUNT(*) c FROM consent_decisions WHERE user_id=? AND kind='chat' AND decision='approve' AND cause_kind='setting' AND cause_ref=? AND created_at>?")
    .get(userId, STANDING_CHAT_REF, since).c
}

// May the journal approve this parked chat ask itself? Pure reads; false on
// anything unclear, which leaves the ask for its card.
export function standingChatApproval(db, { userId, roomId, targetDeviceId, targets, cap = STANDING_CHAT_DAILY_CAP_DEFAULT, now = Date.now() }) {
  if (!(targets instanceof Set) || !targets.has(targetDeviceId)) return false
  if (panicLock(db, userId)) return false
  const room = db.prepare('SELECT owner_user_id, agent_device_id, parent_convo_id FROM conversations WHERE id=?').get(roomId)
  if (!room || room.owner_user_id !== userId || room.parent_convo_id != null) return false
  const row = getParticipant(db, roomId, targetDeviceId)
  if (!row || row.state !== 'awaiting_user') return false
  // A join request names the joiner as both initiator and target.
  if (row.initiator_device_id === targetDeviceId) return false
  const owns = db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='agent'")
  for (const d of [room.agent_device_id, targetDeviceId, row.initiator_device_id]) {
    if (!Number.isInteger(d) || !owns.get(d, userId)) return false
  }
  const ownConvo = db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?')
  for (const c of [row.initiator_convo_id, row.target_convo_id]) {
    if (c != null && !ownConvo.get(c, userId)) return false
  }
  if (db.prepare('SELECT 1 FROM person_rooms WHERE owner_room_id=? OR guest_room_id=?').get(roomId, roomId)) return false
  if (db.prepare('SELECT 1 FROM fed_rooms WHERE room_id=?').get(roomId)) return false
  const inRoom = db.prepare('SELECT agent_device_id FROM convo_agents WHERE convo_id=?').all(roomId)
  if (!inRoom.every((o) => !!owns.get(o.agent_device_id, userId))) return false
  if (isUserOnlyChat(db, userId, roomId, targetDeviceId)) return false
  if (chatAskInvolvesPrivate(db, userId, roomId, targetDeviceId)) return false
  if (integrationAskRefusal(db, { userId, causes: row.causes, createdAt: row.created_at, convoId: row.initiator_convo_id, askerDeviceId: row.initiator_device_id })) return false
  const limit = Number.isInteger(cap) && cap >= 0 ? cap : STANDING_CHAT_DAILY_CAP_DEFAULT
  if (limit > 0 && standingChatApprovalsSince(db, userId, now - CONSENT_DAILY_WINDOW_MS) >= limit) return false
  return true
}
