// Pinned desk chats: the user's own sidebar entries for standing
// conversations (an inbox desk, a help desk, an ops desk), drawn
// under the Coordinator in every app. Pure reads and writes over convo_pins;
// src/pins-http.js owns auth, validation and the live frame.
//
// A pin follows a CONVERSATION. A desk's conversation id survives idle reaps,
// restarts, /switch and the box sleeping; only a deliberate new session gets a
// new id. For that case each pin carries a `successor` hint — the newest
// top-level session started on the pinned conversation's box after it last
// spoke — which the apps offer as "move pin here?". Nothing moves on its own:
// a box often runs more than one session.
//
// A pin's label and emoji are the chat's own (src/labels.js); the row here
// keeps the position and the hint. convo_pins.label and .emoji hold a copy of
// what the pin shows, written with every change (storeShownLabel): it tells
// whether a retitle changed the shown name, and a server rolled back to before
// convo_labels shows current names. Names edited while rolled back are not
// carried into convo_labels afterwards.
import { MESSAGE_TYPES, MESSAGE_TYPES_SQL } from './message-types.js'
import { sanitizePeerText } from './peer-text.js'
import { dropPinLabel, getLabel, movePinLabel, writeLabel } from './labels.js'

export const PIN_LIMIT = 5
export const PIN_LABEL_MAX = 24
export const PIN_EMOJI_MAX = 16

// Label: one clean line of 1..24 characters (code points, so an emoji in a
// label counts once, as the apps count it). Returns '' when unusable.
export function cleanLabel(s) {
  if (typeof s !== 'string' || s.length > 4 * PIN_LABEL_MAX) return ''
  const label = sanitizePeerText(s, 4 * PIN_LABEL_MAX)
  return Array.from(label).length <= PIN_LABEL_MAX ? label : ''
}
// Emoji: one short token, no whitespace. '' clears it (the apps draw the
// label's first letter instead). Returns null when unusable.
export function cleanEmoji(s) {
  if (s === '') return ''
  if (typeof s !== 'string' || s.length > PIN_EMOJI_MAX || /[\s\u0000-\u001f\u007f]/.test(s)) return null
  return s
}

const ownedConvo = (db, userId, convoId) =>
  db.prepare('SELECT id, title, agent_device_id, session_state, created_at FROM conversations WHERE id=? AND owner_user_id=?').get(convoId, userId)

// What a pin shows. A pin always has a name: a chat without one of its own
// lends the start of its title, without the session tag.
function pinLabel(db, userId, convoId, convo) {
  const own = getLabel(db, userId, convoId)
  const title = () => Array.from(sanitizePeerText(String(convo?.title ?? '').replace(/^\[\w+\]\s*/, ''), 4 * PIN_LABEL_MAX)).slice(0, PIN_LABEL_MAX).join('').trim()
  return { label: own?.label || title() || 'Chat', emoji: own?.emoji ?? '' }
}

const lastMessageTs = (db, convoId) =>
  db.prepare(`SELECT ts FROM events WHERE convo_id=? AND type IN (${MESSAGE_TYPES_SQL}) ORDER BY seq DESC LIMIT 1`).get(convoId)?.ts ?? null

// The newest session on `deviceId` that could have replaced the pinned one:
// top-level, not a system conversation, not an agent room or a guest room,
// not itself pinned, started after both the pin and the pinned
// conversation's last message, and not the one the user dismissed.
function successorFor(db, userId, pin, convo) {
  const deviceId = convo?.agent_device_id ?? pin.device_id
  if (deviceId == null) return null
  const since = Math.max(pin.created_at, convo ? (lastMessageTs(db, convo.id) ?? convo.created_at) : 0)
  const row = db.prepare(
    `SELECT c.id, c.title, c.created_at FROM conversations c
     WHERE c.owner_user_id=? AND c.agent_device_id=? AND c.id<>?
       AND c.parent_convo_id IS NULL AND c.system IS NULL AND c.created_at>?
       AND NOT EXISTS(SELECT 1 FROM convo_agents ca WHERE ca.convo_id=c.id)
       AND NOT EXISTS(SELECT 1 FROM person_rooms pr WHERE pr.guest_room_id=c.id)
       AND NOT EXISTS(SELECT 1 FROM convo_pins p WHERE p.user_id=? AND p.convo_id=c.id)
     ORDER BY c.created_at DESC LIMIT 1`
  ).get(userId, deviceId, pin.convo_id, since, userId)
  if (!row || row.id === pin.hint_dismissed_id) return null
  return { convo_id: row.id, title: row.title, created_at: row.created_at }
}

// The whole list, in the user's order, as every app and GET /pins see it.
// `missing` marks a pin whose conversation row no longer exists (the apps
// grey it out with Move pin… and Unpin rather than dropping it silently).
export function listPins(db, userId) {
  const pins = db.prepare('SELECT * FROM convo_pins WHERE user_id=? ORDER BY position, created_at').all(userId)
  return pins.map((p) => {
    const convo = ownedConvo(db, userId, p.convo_id)
    const successor = successorFor(db, userId, p, convo)
    return {
      convo_id: p.convo_id,
      ...pinLabel(db, userId, p.convo_id, convo),
      position: p.position,
      device_id: convo?.agent_device_id ?? p.device_id ?? null,
      ...(convo ? {} : { missing: true }),
      ...(successor ? { successor } : {}),
      created_at: p.created_at,
      updated_at: p.updated_at,
    }
  })
}

// convo_id → {label, emoji}, for decorating roster rows.
export function pinLabels(db, userId) {
  const out = new Map()
  for (const { convo_id: id } of db.prepare('SELECT convo_id FROM convo_pins WHERE user_id=?').all(userId)) {
    out.set(id, pinLabel(db, userId, id, ownedConvo(db, userId, id)))
  }
  return out
}

const pinRow = (db, userId, convoId) =>
  db.prepare('SELECT label, emoji FROM convo_pins WHERE user_id=? AND convo_id=?').get(userId, convoId)

// After a write to a chat's label or title: keep the pin row's copy of what
// the pin shows. Returns true when that changed, false also with no pin.
export function storeShownLabel(db, userId, convoId) {
  const row = pinRow(db, userId, convoId)
  if (!row) return false
  const shown = pinLabel(db, userId, convoId, ownedConvo(db, userId, convoId))
  if (shown.label === row.label && shown.emoji === row.emoji) return false
  db.prepare('UPDATE convo_pins SET label=?, emoji=? WHERE user_id=? AND convo_id=?').run(shown.label, shown.emoji, userId, convoId)
  return true
}

// Pin, or rename/re-icon an existing pin. A label of '' leaves the chat without
// a name of its own, so the pin shows its title. A new pin goes last, and needs
// a label ('no_label') unless the chat already has a name. Throws
// 'no_convo' for a conversation the user does not own, 'pin_limit' past the cap.
export function upsertPin(db, userId, convoId, { label, emoji }, now = Date.now()) {
  return db.transaction(() => {
    if (pinRow(db, userId, convoId)) {
      db.prepare('UPDATE convo_pins SET updated_at=? WHERE user_id=? AND convo_id=?').run(now, userId, convoId)
      writeLabel(db, userId, convoId, { label, emoji }, { fromPin: true, now })
      storeShownLabel(db, userId, convoId)
      return
    }
    const convo = ownedConvo(db, userId, convoId)
    if (!convo) throw new Error('no_convo')
    if (label == null && !getLabel(db, userId, convoId)?.label) throw new Error('no_label')
    const { n, top } = db.prepare('SELECT COUNT(*) AS n, MAX(position) AS top FROM convo_pins WHERE user_id=?').get(userId)
    if (n >= PIN_LIMIT) throw new Error('pin_limit')
    db.prepare(`INSERT INTO convo_pins(user_id, convo_id, label, emoji, position, device_id, created_at, updated_at)
      VALUES(?,?,'','',?,?,?,?)`).run(userId, convoId, (top ?? -1) + 1, convo.agent_device_id ?? null, now, now)
    writeLabel(db, userId, convoId, { label, emoji }, { fromPin: true, now })
    storeShownLabel(db, userId, convoId)
  })()
}

// Returns false when there was no such pin.
export function removePin(db, userId, convoId, now = Date.now()) {
  return db.transaction(() => {
    const r = db.prepare('DELETE FROM convo_pins WHERE user_id=? AND convo_id=?').run(userId, convoId)
    if (r.changes) dropPinLabel(db, userId, convoId, now)
    return r.changes > 0
  })()
}

// `order` must name every pin exactly once. Throws 'bad_order' otherwise.
export function reorderPins(db, userId, order, now = Date.now()) {
  db.transaction(() => {
    const have = db.prepare('SELECT convo_id FROM convo_pins WHERE user_id=?').all(userId).map((r) => r.convo_id)
    if (order.length !== have.length || new Set(order).size !== order.length || order.some((id) => !have.includes(id))) throw new Error('bad_order')
    const set = db.prepare('UPDATE convo_pins SET position=?, updated_at=? WHERE user_id=? AND convo_id=?')
    order.forEach((id, i) => set.run(i, now, userId, id))
  })()
}

// Re-point a pin at another conversation (the new session on a desk box),
// keeping label, emoji and position. Throws 'no_pin', 'no_convo', or
// 'already_pinned' when the target already has its own pin.
export function movePin(db, userId, fromConvoId, toConvoId, now = Date.now()) {
  db.transaction(() => {
    const pin = db.prepare('SELECT 1 FROM convo_pins WHERE user_id=? AND convo_id=?').get(userId, fromConvoId)
    if (!pin) throw new Error('no_pin')
    if (fromConvoId === toConvoId) return
    const convo = ownedConvo(db, userId, toConvoId)
    if (!convo) throw new Error('no_convo')
    if (db.prepare('SELECT 1 FROM convo_pins WHERE user_id=? AND convo_id=?').get(userId, toConvoId)) throw new Error('already_pinned')
    db.prepare(`UPDATE convo_pins SET convo_id=?, device_id=?, hint_dismissed_id=NULL, created_at=?, updated_at=?
      WHERE user_id=? AND convo_id=?`).run(toConvoId, convo.agent_device_id ?? null, now, now, userId, fromConvoId)
    movePinLabel(db, userId, fromConvoId, toConvoId, now)
    storeShownLabel(db, userId, toConvoId)
  })()
}

// "Not this one": hide the current successor hint until a newer session starts.
export function dismissSuccessor(db, userId, convoId, successorId, now = Date.now()) {
  const r = db.prepare('UPDATE convo_pins SET hint_dismissed_id=?, updated_at=? WHERE user_id=? AND convo_id=?')
    .run(successorId, now, userId, convoId)
  if (!r.changes) throw new Error('no_pin')
}

// The successor hint a pin on `convoId` shows right now: its id, null when
// the pin shows none, undefined when the conversation is not pinned. Read
// before a message lands in a pinned conversation — the message can retract
// the hint (a successor must start after the desk last spoke), and ws.js then
// sends a fresh `pins` frame. One primary-key lookup for an unpinned convo.
export function pinSuccessorId(db, userId, convoId) {
  const pin = db.prepare('SELECT * FROM convo_pins WHERE user_id=? AND convo_id=?').get(userId, convoId)
  if (!pin) return undefined
  return successorFor(db, userId, pin, ownedConvo(db, userId, convoId))?.convo_id ?? null
}

// Every append path that can land a message wraps it in these two: read
// before the append whether a pin on `convoId` shows a hint (the message may
// retract it), then, after a non-duplicate append, send the apps a fresh list
// when it did. Best-effort on both sides — never blocks or fails the append.
export function pinHintBeforeAppend(db, userId, convoId, type) {
  if (!MESSAGE_TYPES.includes(type)) return false
  try { return Boolean(pinSuccessorId(db, userId, convoId)) } catch (err) { console.error('pins: hint check failed', err); return false }
}
export function sendPinsFrame(db, hub, userId) {
  try { hub.sendToClients(userId, { kind: 'pins', pins: listPins(db, userId) }) } catch (err) { console.error('pins: live frame failed (saved)', err) }
}

// Every path that fans an event calls this once it is committed: a
// `convo_meta` may be a retitle, and a pin on a chat the user gave no name
// shows the title. One primary-key lookup for an unpinned conversation.
export function pinAfterAppend(db, hub, userId, convoId, type) {
  if (type !== 'convo_meta') return
  try { if (storeShownLabel(db, userId, convoId)) sendPinsFrame(db, hub, userId) } catch (err) { console.error('pins: retitle check failed', err) }
}

// After a conversation is created or retitled on `deviceId`: does any of the
// user's pins now suggest it as a successor? (ws.js sends a fresh `pins`
// frame when so.) Cheap when the box has no pins.
export function isSuccessorOfAPin(db, userId, deviceId, convoId) {
  const onBox = db.prepare(
    `SELECT 1 FROM convo_pins p LEFT JOIN conversations c ON c.id=p.convo_id
     WHERE p.user_id=? AND COALESCE(c.agent_device_id, p.device_id)=? LIMIT 1`
  ).get(userId, deviceId)
  if (!onBox) return false
  return listPins(db, userId).some((p) => p.successor?.convo_id === convoId)
}
