// How much the person's own agent may do in a people chat (docs/protocol.md
// "Safety levels"): `strict`, documents and files only and nothing crosses
// without a tap, or what the person set.
//
// Anything but `strict` needs the other person's journal to be on the
// operator's list, MATRON_PEOPLE_CHAT_FULL_TOOLS: comma-separated
// `<journal host>=<key fingerprint>`, the two an invite link carries and
// `matron-admin federation status` prints. Both have to be those the contact
// is pinned to now. This journal is not on it unless it is written there. The
// list is read at start and nothing else changes it.
import { getContactRaw, isLiveRemote } from './contacts.js'
import { keyFingerprint } from './federation-envelope.js'
import { chatServices } from './people-chat-services.js'

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/
const FINGERPRINT = /^[a-z2-7]{26}$/
const LEVELS = new Set(['open', 'careful', 'strict'])

// → [{host, key}]
export function parseFullTools(raw, log = console) {
  const out = []
  if (typeof raw !== 'string') return out
  for (const entry of raw.split(',').map((e) => e.trim()).filter(Boolean)) {
    const [host, key, ...rest] = entry.split('=').map((v) => v.trim().toLowerCase())
    if (rest.length || !HOST.test(host) || !FINGERPRINT.test(key ?? '')) {
      log.error(`people chats: ignoring a malformed MATRON_PEOPLE_CHAT_FULL_TOOLS entry (want <journal host>=<key fingerprint>): ${JSON.stringify(entry.slice(0, 80))}`)
      continue
    }
    out.push({ host, key })
  }
  return out
}

// How this journal is written in another one's list, or its own.
export const fullToolsEntry = (host, fingerprint) => `${host}=${fingerprint}`

// The journal the other person is on, as it is pinned now. Null when that is
// not certain.
function otherJournal(db, h) {
  if (h.peer_user_id != null) return chatServices(db).self ?? null
  const room = db.prepare("SELECT contact_id, peer_name, peer_host FROM fed_rooms WHERE kind='chat' AND id=? AND user_id=?").get(h.id, h.user_id)
  const contact = room && getContactRaw(db, h.user_id, room.contact_id)
  if (!isLiveRemote(db, contact) || contact.peer_user !== room.peer_name || contact.peer_journal !== room.peer_host) return null
  return { host: contact.peer_journal, key: keyFingerprint(contact.peer_journal_key) }
}

// What the person chose for all their people chats. There is no setting yet.
// Before `careful` can be chosen, look at two things in the bridge's guard: a
// new tool of Claude that takes a `path` counts as a file tool, and
// `agent_session_start` and `agent_chat_start` pass without a question, though
// what they start may run commands.
const chosenLevel = (_db, _userId) => 'open'

// The level of this half of a chat now. Asked again for every request.
export function chatLevel(db, h) {
  const other = otherJournal(db, h)
  if (!other || !chatServices(db).fullTools?.some((e) => e.host === other.host && e.key === other.key)) return 'strict'
  const level = chosenLevel(db, h.user_id)
  return LEVELS.has(level) ? level : 'strict'
}
