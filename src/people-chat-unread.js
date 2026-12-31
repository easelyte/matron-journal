// The number on an app's Chats entry: the user's people chats with something
// new in them, counting chats, not messages. It only counts a chat whose row
// the user can find with an unread mark on it. So: the user marked it unread,
// or the row is unread and one of the unread messages that marked it is from
// the other person or their agent. A folded post, which marks no row, never
// counts, nor do the journal's own lines, the user's own posts or those of the
// user's agent. Never an archived chat, never an invite put off with Not now
// (its row shows no mark), never ordinary chats or agent rooms. An ended chat
// counts as any other, as its own unread mark does.
//
// Sent to the apps that offer the feature below in `hello`, and to nobody
// else: in hello_ok, then as a frame when it changes. GET /snapshot carries
// it for a person's app too.
import { countsAsUnreadSql } from './message-types.js'
import { peopleChatCovers } from './people-chats.js'

export const PEOPLE_CHAT_UNREAD_FEATURE = 'people_chat_unread_v1'

// What marks a row unread (src/message-types.js), so a folded post does not.
const counted = countsAsUnreadSql('e', 'c.system')

// Every step is an index seek: the user's people chats (the system names
// from 'people_chat:' up to 'people_chat;', which leaves out the per-chat
// agents' conversations), then in each its archive flag, whether it is an
// invite put off, its mark, and the latest read marker with the other side's
// messages after it. The indexes are in src/db.js.
export const PEOPLE_CHAT_UNREAD_SQL = `SELECT COUNT(*) AS n FROM conversations c INDEXED BY idx_conversations_system
  WHERE c.owner_user_id=? AND c.system>='people_chat:' AND c.system<'people_chat;'
    AND NOT EXISTS (SELECT 1 FROM convo_archive a
      WHERE a.user_id=c.owner_user_id AND a.convo_id=c.id AND a.archived_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM person_rooms r
      WHERE r.guest_room_id=c.id AND r.kind='chat' AND r.state='awaiting_guest' AND r.hidden_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM fed_rooms f
      WHERE f.room_id=c.id AND f.kind='chat' AND f.role='guest' AND f.state='awaiting_guest' AND f.hidden_at IS NOT NULL)
    AND (
      EXISTS (SELECT 1 FROM convo_unread_marks m
        WHERE m.user_id=c.owner_user_id AND m.convo_id=c.id AND m.marked_at IS NOT NULL)
      OR (c.unread_count>0 AND EXISTS (SELECT 1 FROM events e INDEXED BY idx_events_from_person
        WHERE e.convo_id=c.id AND e.sender GLOB 'person:*' AND ${counted} AND e.seq>COALESCE((
          SELECT json_extract(e.payload,'$.up_to_seq') FROM events e INDEXED BY idx_events_read_marker
          WHERE e.convo_id=c.id AND e.type='read_marker' ORDER BY e.seq DESC LIMIT 1), 0))))`

export const peopleChatUnread = (db, userId) => db.prepare(PEOPLE_CHAT_UNREAD_SQL).get(userId).n

// What can move the number: a post, a read, a chat beginning or ending (all
// journal frames), and a manual mark or archiving (frames of their own).
const MOVES = new Set(['text', 'image', 'file', 'read_marker', 'convo_meta'])

// Sends the number to the user's apps that have an old one, after the frame
// that may have moved it. Several changes in one turn are sent once.
export function watchPeopleChatUnread(db, hub) {
  const due = new Set()
  const wanting = (userId) => hub.connsOf(userId).filter((c) => c.kind === 'client' && c.peopleChatUnread && c.ws.readyState === 1)
  function send(userId) {
    due.delete(userId)
    if (!db.open) return
    try {
      const conns = wanting(userId)
      if (!conns.length) return
      const count = peopleChatCovers(db, userId) ? peopleChatUnread(db, userId) : 0
      for (const c of conns) {
        if (c.peopleChatUnreadSent === count) continue
        c.peopleChatUnreadSent = count
        c.ws.send(JSON.stringify({ kind: 'people_chat_unread', count }))
      }
    } catch (err) {
      console.error('people chats: unread number not sent', err)
    }
  }
  function changed(userId) {
    if (due.has(userId) || !wanting(userId).length) return
    due.add(userId)
    queueMicrotask(() => send(userId))
  }
  hub.watchFrames((userId, frame) => {
    if (frame.kind === 'unread_marks' || frame.kind === 'archive' || (frame.kind === 'journal' && MOVES.has(frame.type))) changed(userId)
  })
  return { changed }
}
