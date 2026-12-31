// The number on an app's Chats entry: the user's people chats with something
// new in them, counting chats, not messages. A chat is new when the other
// person, or their agent, posted after the user's read position, or when the
// user marked it unread. The journal's own lines, the user's own posts and
// those of the user's agent never make it new. Ordinary chats and agent rooms
// are never counted. Archiving or ending a chat changes nothing, as with the
// chat's own unread mark.
//
// Sent to the apps that offer the feature below in `hello`, and to nobody
// else: in hello_ok, then as a frame when it changes. GET /snapshot carries
// it for a person's app too.
import { peopleChatCovers } from './people-chats.js'

export const PEOPLE_CHAT_UNREAD_FEATURE = 'people_chat_unread_v1'

// Every step is an index seek: the user's people chats (the system names
// from 'people_chat:' up to 'people_chat;', which leaves out the per-chat
// agents' conversations), then in each the latest read marker and whether
// the other side posted after it. The indexes are in src/db.js.
export const PEOPLE_CHAT_UNREAD_SQL = `SELECT COUNT(*) AS n FROM conversations c INDEXED BY idx_conversations_system
  WHERE c.owner_user_id=? AND c.system>='people_chat:' AND c.system<'people_chat;' AND (
    EXISTS (SELECT 1 FROM convo_unread_marks m
      WHERE m.user_id=c.owner_user_id AND m.convo_id=c.id AND m.marked_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM events e INDEXED BY idx_events_from_person
      WHERE e.convo_id=c.id AND e.sender GLOB 'person:*' AND e.type='text' AND e.seq>COALESCE((
        SELECT json_extract(e.payload,'$.up_to_seq') FROM events e INDEXED BY idx_events_read_marker
        WHERE e.convo_id=c.id AND e.type='read_marker' ORDER BY e.seq DESC LIMIT 1), 0)))`

export const peopleChatUnread = (db, userId) => db.prepare(PEOPLE_CHAT_UNREAD_SQL).get(userId).n

// What can move the number: a post, a read, a chat beginning or ending (all
// journal frames), and a manual mark (the unread_marks frame).
const MOVES = new Set(['text', 'read_marker', 'convo_meta'])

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
    if (frame.kind === 'unread_marks' || (frame.kind === 'journal' && MOVES.has(frame.type))) changed(userId)
  })
  return { changed }
}
