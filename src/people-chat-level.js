// How much the person's own agent may do in a people chat (docs/protocol.md
// "Safety levels"): the least, documents and files only and nothing crosses
// without a tap, or what the person set.
//
// Anything but the least needs the other person's journal to be on the
// operator's list, MATRON_PEOPLE_CHAT_FULL_TOOLS: comma-separated
// `<journal host>=<key fingerprint>`, the two an invite link carries and
// `matron-admin federation status` prints. Both have to be those the contact
// is pinned to now. This journal is not on it unless it is written there. The
// list is read at start and nothing else changes it.
import { getContactRaw, isLiveRemote, isMutual, listContacts } from './contacts.js'
import { keyFingerprint } from './federation-envelope.js'
import { chatServices } from './people-chat-services.js'

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/
const FINGERPRINT = /^[a-z2-7]{26}$/

// The three limits, each with its values and the level it belongs to: what
// the person's own request may do, the other person's, and whether what the
// agent writes for both crosses by itself.
const PARTS = {
  own: { anything: 'open', asks: 'careful', files: 'strict' },
  theirs: { files: 'open', never: 'strict' },
  posts: { itself: 'open', ok: 'strict' },
}
const KEYS = Object.keys(PARTS)
export const OPEN = Object.freeze({ own: 'anything', theirs: 'files', posts: 'itself' })
export const STRICT = Object.freeze({ own: 'files', theirs: 'never', posts: 'ok' })

// All three, each with one of its values, and nothing else.
export const isLimits = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === KEYS.length
  && KEYS.every((k) => Object.hasOwn(v, k) && typeof v[k] === 'string' && Object.hasOwn(PARTS[k], v[k]))

// The strictest level one of the three belongs to: what a bridge goes by that
// knows only levels.
export const levelOf = (limits) => ['strict', 'careful'].find((level) => KEYS.some((k) => PARTS[k][limits[k]] === level)) ?? 'open'

// What the person set for all their people chats. Nothing yet is `open`; what
// can't be read is the least.
export function getPeopleChatLimits(db, userId) {
  const raw = db.prepare('SELECT people_chat FROM user_settings WHERE user_id=?').pluck().get(userId)
  if (raw == null) return OPEN
  let v = null
  try { v = JSON.parse(raw) } catch { /* the least */ }
  return isLimits(v) ? { own: v.own, theirs: v.theirs, posts: v.posts } : STRICT
}

export function setPeopleChatLimits(db, userId, { own, theirs, posts }, now = Date.now()) {
  db.prepare(`INSERT INTO user_settings(user_id, people_chat, updated_at) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET people_chat=excluded.people_chat, updated_at=excluded.updated_at`)
    .run(userId, JSON.stringify({ own, theirs, posts }), now)
}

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

const listed = (db, at) => !!at && !!chatServices(db).fullTools?.some((e) => e.host === at.host && e.key === at.key)
const journalOf = (contact) => ({ host: contact.peer_journal, key: keyFingerprint(contact.peer_journal_key) })

// The journal the other person is on, as it is pinned now. Null when that is
// not certain.
function otherJournal(db, h) {
  if (h.peer_user_id != null) return chatServices(db).self ?? null
  const room = db.prepare("SELECT contact_id, peer_name, peer_host FROM fed_rooms WHERE kind='chat' AND id=? AND user_id=?").get(h.id, h.user_id)
  const contact = room && getContactRaw(db, h.user_id, room.contact_id)
  if (!isLiveRemote(db, contact) || contact.peer_user !== room.peer_name || contact.peer_journal !== room.peer_host) return null
  return journalOf(contact)
}

// The limits in this half of a chat now, for a bridge that keeps to them.
// Asked again for every request.
export const limitsWith = (db, h) => listed(db, otherJournal(db, h)) ? getPeopleChatLimits(db, h.user_id) : STRICT

// The names of the contacts whose chats go by what the person set.
export const contactsOnList = (db, userId) => listContacts(db, userId, { state: 'active' }).filter((c) => {
  const row = getContactRaw(db, userId, c.id)
  return row.peer_journal ? isLiveRemote(db, row) && listed(db, journalOf(row)) : isMutual(db, row) && listed(db, chatServices(db).self)
}).map((c) => c.display_name).sort((a, b) => a.localeCompare(b))
