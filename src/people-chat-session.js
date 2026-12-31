// The session behind a people chat (MATRON_PEOPLE_CHAT_SESSION): the
// person's own agent there is an ordinary session of theirs, on one of their
// boxes, with an ordinary conversation of its own. The person's app draws it
// inside the people chat; nothing of it is ever copied to the other person.
//
// The conversation keeps `system` NULL, so documents, prompts, the queue and
// Stop work in it as in any other. `conversations.people_chat_session` names
// its chat, and is what keeps it out of lists and unread counts.
import { deviceFeatures } from './db.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { peopleChatSessionCovers } from './people-chats.js'

// What a bridge offers for each kind of agent it can run such a session with.
export const SESSION_FEATURES = Object.freeze({ claude: 'people_chat_session', codex: 'people_chat_session_codex' })
export const sessionKinds = (features) => Object.keys(SESSION_FEATURES).filter((kind) => features?.includes(SESSION_FEATURES[kind]))

export const liveSession = (db, h) => db.prepare('SELECT rowid, * FROM chat_sessions WHERE chat_id=? AND user_id=? AND ended_at IS NULL').get(h.id, h.user_id) ?? null

// The person's boxes that offer one, never a private or protected one: the
// Coordinator's first, then the last one seen.
export function sessionBoxes(db, userId) {
  return db.prepare(`SELECT id, name FROM devices WHERE user_id=? AND kind='agent' AND private=0 AND protected=0 AND features IS NOT NULL
    ORDER BY id IS (SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?) DESC, last_seen_at DESC, id DESC`)
    .all(userId, getCoordinatorConvoId(db, userId), userId)
    .map((d) => ({ ...d, kinds: sessionKinds(deviceFeatures(db, d.id)) })).filter((d) => d.kinds.length)
}

// Which agent answers the person in this chat: `session`, or `old`, the
// per-chat agent (src/people-chat-agents.js). Decided here and nowhere else,
// so that it is never both. A chat keeps its session while its box is away.
export function chatWay(db, h) {
  if (liveSession(db, h)) return 'session'
  return peopleChatSessionCovers(db, h.user_id) && sessionBoxes(db, h.user_id).length ? 'session' : 'old'
}
