// Marked unread conversations: the user's own view flag, synced to
// every app like archive. Stored in convo_unread_marks, counting as 1
// unread when the conversation has no unread messages;
// src/unread-marks-http.js owns auth, validation and the live frame.
// A client read marker clears the flag; a bridge read marker does not.
export const UNREAD_MARK_BATCH_MAX = 500
const changeOf = (r) => ({ convo_id: r.convo_id, marked_unread: r.marked_at != null, unread_count: r.unread_count })

// Every change at or after `since` (ms), clears included, or — with
// no `since` — every conversation marked unread now. `at` is the value
// to pass as `since` next time; the boundary millisecond comes again.
export function unreadMarkChanges(db, userId, since = null) {
  const select = `SELECT m.*, c.unread_count FROM convo_unread_marks m
    JOIN conversations c ON c.id=m.convo_id AND c.owner_user_id=m.user_id WHERE m.user_id=?`
  const rows = since == null
    ? db.prepare(select + ' AND m.marked_at IS NOT NULL ORDER BY m.updated_at').all(userId)
    : db.prepare(select + ' AND m.updated_at>=? ORDER BY m.updated_at').all(userId, since)
  const at = rows.reduce((m, r) => Math.max(m, r.updated_at), since ?? 0)
  return { changes: rows.map(changeOf), at }
}

// The version to store a change under: the clock, but never earlier than
// the user's latest stored change, so a clock stepping back cannot slip a
// change in under an app's `since`. Callers that send a frame use the
// same value as its `at`.
export function markVersion(db, userId, now = Date.now()) {
  const last = db.prepare('SELECT MAX(updated_at) AS v FROM convo_unread_marks WHERE user_id=?').get(userId).v
  return Math.max(now, last ?? 0)
}

// Mark or unmark a batch of the user's own conversations. Ids the user
// does not own and conversations already in the asked state are skipped,
// and so is marking a sub-chat: it never counts as unread, so a mark
// would show nothing. Clearing a sub-chat's old mark still works.
export function setMarkedUnread(db, userId, convoIds, marked, { now = Date.now() } = {}) {
  return db.transaction(() => {
    now = markVersion(db, userId, now)
    const owned = db.prepare('SELECT unread_count, parent_convo_id FROM conversations WHERE id=? AND owner_user_id=?')
    const current = db.prepare('SELECT marked_at, bumped FROM convo_unread_marks WHERE user_id=? AND convo_id=?')
    const mark = db.prepare(`INSERT INTO convo_unread_marks(user_id, convo_id, marked_at, updated_at, bumped)
      VALUES(?,?,?,?,?)
      ON CONFLICT(user_id, convo_id) DO UPDATE SET marked_at=excluded.marked_at, updated_at=excluded.updated_at, bumped=excluded.bumped`)
    const clear = db.prepare('UPDATE convo_unread_marks SET marked_at=NULL, updated_at=?, bumped=0 WHERE user_id=? AND convo_id=?')
    const bump = db.prepare('UPDATE conversations SET unread_count=1 WHERE id=?')
    const unbump = db.prepare('UPDATE conversations SET unread_count=MAX(unread_count-1, 0) WHERE id=?')
    const changes = []
    for (const id of new Set(convoIds)) {
      const convo = owned.get(id, userId)
      if (!convo) continue
      const previous = current.get(userId, id)
      const isMarked = previous?.marked_at != null
      if (marked === isMarked) continue
      if (marked && convo.parent_convo_id != null) continue
      let count = convo.unread_count
      if (marked) {
        const bumped = count === 0 ? 1 : 0
        if (bumped) { bump.run(id); count = 1 }
        mark.run(userId, id, now, now, bumped)
      } else {
        if (previous.bumped) { unbump.run(id); count = Math.max(count - 1, 0) }
        clear.run(now, userId, id)
      }
      changes.push({ convo_id: id, marked_unread: marked, unread_count: count })
    }
    return changes
  })()
}

// Called inside a client's read_marker transaction, before recomputing unread.
export function clearOnRead(db, userId, convoId, now) {
  return setMarkedUnread(db, userId, [convoId], false, { now })[0] ?? null
}

// `at` is the change time, the app's next `since`.
export function sendUnreadMarkFrame(hub, userId, changes, at) {
  if (!changes?.length) return
  try { hub.sendToClients(userId, { kind: 'unread_marks', changes, at }) } catch (err) { console.error('unread marks: live frame failed (saved)', err) }
}
