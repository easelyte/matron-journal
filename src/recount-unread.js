import { countsAsUnreadSql } from './message-types.js'

export function recountUnread(db, { dryRun = false } = {}) {
  const recount = db.transaction(() => {
    const conversations = db.prepare(`SELECT c.id, c.owner_user_id, c.system, c.unread_count, m.bumped
      FROM conversations c
      LEFT JOIN convo_unread_marks m ON m.user_id=c.owner_user_id AND m.convo_id=c.id AND m.marked_at IS NOT NULL
      WHERE c.parent_convo_id IS NULL AND c.people_chat_session IS NULL AND c.unread_count>0`).all()
    const latestRead = db.prepare(`SELECT CASE WHEN json_valid(payload) THEN json_extract(payload, '$.up_to_seq') END AS cursor
      FROM events WHERE convo_id=? AND type='read_marker' ORDER BY seq DESC LIMIT 1`)
    const countUnread = db.prepare(`SELECT COUNT(*) AS count FROM events
      WHERE convo_id=? AND seq>? AND ${countsAsUnreadSql('', '?')}`)
    const updateCount = db.prepare('UPDATE conversations SET unread_count=? WHERE id=?')
    const updateMark = db.prepare('UPDATE convo_unread_marks SET bumped=? WHERE user_id=? AND convo_id=?')
    let changed = 0
    let before = 0
    let after = 0
    for (const convo of conversations) {
      const cursor = latestRead.get(convo.id)?.cursor
      const { count } = countUnread.get(convo.id, Number.isInteger(cursor) ? cursor : 0, convo.system)
      const bumped = Number(convo.bumped != null && count === 0)
      const next = Math.min(convo.unread_count, count + bumped)
      const countChanged = next !== convo.unread_count
      const markChanged = convo.bumped != null && bumped !== convo.bumped
      before += convo.unread_count
      after += next
      if (countChanged || markChanged) changed++
      if (!dryRun) {
        if (countChanged) updateCount.run(next, convo.id)
        if (markChanged) updateMark.run(bumped, convo.owner_user_id, convo.id)
      }
    }
    return { changed, before, after }
  })
  return dryRun ? recount.deferred() : recount.immediate()
}
