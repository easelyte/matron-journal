// The user's own name and emoji for a chat, one of each per person and chat
// and synced to every app of theirs. Stored in convo_labels and never written
// into the conversation's title: agents, and people the chat is shared with,
// keep seeing the title. A pin (src/pins.js) shows the same two and has none
// of its own. src/labels-http.js owns auth, validation and the live frame.
//
// `from_pin` marks a label written only through the pin routes: it goes when
// the pin goes. One the user gave the chat itself stays after an unpin.
// A cleared label keeps its row, both parts empty, so `updated_at` versions
// the clearing for `since` reads.
const changeOf = (r) => ({ convo_id: r.convo_id, label: r.label, emoji: r.emoji })
const rowOf = (db, userId, convoId) =>
  db.prepare('SELECT * FROM convo_labels WHERE user_id=? AND convo_id=?').get(userId, convoId)
const isSet = (r) => !!r && (r.label !== '' || r.emoji !== '')

// The user's latest version, 0 with no label ever set.
export const labelVersion = (db, userId) =>
  db.prepare('SELECT MAX(updated_at) AS v FROM convo_labels WHERE user_id=?').get(userId).v ?? 0

export function getLabel(db, userId, convoId) {
  const r = rowOf(db, userId, convoId)
  return isSet(r) ? { label: r.label, emoji: r.emoji } : null
}

// Every change after `since`, clearings included, or — with none, or 0 —
// every label there is. `at` is the value to pass as `since` next time.
export function labelChanges(db, userId, since = 0) {
  const rows = since
    ? db.prepare('SELECT * FROM convo_labels WHERE user_id=? AND updated_at>? ORDER BY updated_at').all(userId, since)
    : db.prepare("SELECT * FROM convo_labels WHERE user_id=? AND (label<>'' OR emoji<>'') ORDER BY updated_at").all(userId)
  return { changes: rows.map(changeOf), at: Math.max(since ?? 0, labelVersion(db, userId)) }
}

// Write one or both parts ('' clears a part, undefined keeps it). Returns the
// change, or null when the label already reads so. Versions only go up, one
// per change, so neither two changes in one millisecond nor a clock stepping
// back can hide one from an app's `since`.
export function writeLabel(db, userId, convoId, { label, emoji }, { fromPin = false, now = Date.now() } = {}) {
  return db.transaction(() => {
    const cur = rowOf(db, userId, convoId)
    const next = { convo_id: convoId, label: label ?? cur?.label ?? '', emoji: emoji ?? cur?.emoji ?? '' }
    if (!cur && !isSet(next)) return null
    const flag = fromPin && (!isSet(cur) || cur.from_pin) ? 1 : 0
    const same = cur && cur.label === next.label && cur.emoji === next.emoji
    if (same && cur.from_pin === flag) return null
    db.prepare(`INSERT INTO convo_labels(user_id, convo_id, label, emoji, from_pin, updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(user_id, convo_id) DO UPDATE SET label=excluded.label, emoji=excluded.emoji, from_pin=excluded.from_pin, updated_at=excluded.updated_at`)
      .run(userId, convoId, next.label, next.emoji, flag, same ? cur.updated_at : Math.max(now, labelVersion(db, userId) + 1))
    return same ? null : next
  })()
}

// The user naming a chat. Throws 'no_convo' for one they do not own.
export function setLabel(db, userId, convoId, fields, { now } = {}) {
  if (!db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?').get(convoId, userId)) throw new Error('no_convo')
  return writeLabel(db, userId, convoId, fields, { now })
}

const CLEARED = { label: '', emoji: '' }

// After an unpin: a label that came with the pin goes with it.
export function dropPinLabel(db, userId, convoId, now) {
  if (rowOf(db, userId, convoId)?.from_pin) writeLabel(db, userId, convoId, CLEARED, { now })
}

// A pin moving to another chat takes the label along. What the target already
// has wins, part by part; a part it did not take over stays where it was,
// unless it came with the pin.
export function movePinLabel(db, userId, fromConvoId, toConvoId, now) {
  const from = rowOf(db, userId, fromConvoId)
  if (!isSet(from)) return
  const to = rowOf(db, userId, toConvoId)
  const kept = isSet(to) ? to : null
  writeLabel(db, userId, toConvoId, { label: kept?.label || from.label, emoji: kept?.emoji || from.emoji },
    { fromPin: !!(kept ? kept.from_pin : from.from_pin), now })
  const left = { label: kept?.label ? undefined : '', emoji: kept?.emoji ? undefined : '' }
  writeLabel(db, userId, fromConvoId, from.from_pin ? CLEARED : left, { now })
}

// Tell the user's open apps what changed after `since`; silent when nothing did.
export function sendLabelsFrame(db, hub, userId, since) {
  try {
    const changed = labelChanges(db, userId, since)
    if (changed.changes.length) hub.sendToClients(userId, { kind: 'labels', ...changed })
  } catch (err) { console.error('labels: live frame failed (saved)', err) }
}
