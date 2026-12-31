// Conversations named after their current mission.
//
// A bridge publishes a generated title, `{marker }[xx] {topic}`. The journal
// keeps that as `auto_title` (with the parsed `session_short` and
// `title_marker` beside it) and composes the DISPLAY title in
// `conversations.title`: while the conversation is on a mission and has a
// short, `{marker }[xx] {mission label}`; otherwise exactly what the bridge
// sent. Every reader of `title` (snapshot, roster, search, push alerts,
// spawn-room tags) therefore gets the mission name with no change of its
// own, and the `[xx]` shape every short parser expects is kept.
//
// Never mission-named (title stays auto_title): system conversations,
// sub-chats (parent_convo_id), rooms of every kind (agent-chat, spawn and
// person rooms, or any title carrying a room marker) and titles with no
// short. A mission born in a private device's conversation never names a
// conversation that is not itself private-owned — the markerTitleAllowed
// rule mission markers already follow.
import { titlePrefix } from './room-title.js'
import { markerTitleAllowed } from './privacy.js'

// missions.name: an optional short name, trimmed, at most this many UTF-16
// code units (JS .length, like the mission TITLE_MAX). The name a mission page
// and search show; a chat title shows it cut to MISSION_LABEL_MAX, so the cap
// on what may be saved is wider than the chat list.
export const MISSION_NAME_MAX = 80
// A conversation's role on its mission (mission_conversations.role): one
// line, trimmed, at most this many UTF-16 code units. Appended to the label
// as " · <role>" so conversations sharing a mission can be told apart.
export const MISSION_ROLE_MAX = 12
const ROLE_SEPARATOR = ' · '
// A mission label (its name, else its title) in a chat title is at most this
// long, "…" included: what fits a narrow chat list.
export const MISSION_LABEL_MAX = 20
const ELLIPSIS = '…'
// The room markers (src/room-title.js TITLE_MARKERS, ↔️ and legacy 🔗): a
// title carrying one is a room's, never a session's.
const ROOM_MARKERS = ['↔️', '🔗']

// The label a mission lends its conversations: its name when set, else its
// title, either cut at a word boundary to MISSION_LABEL_MAX with "…" when
// cut (a name may be up to MISSION_NAME_MAX, so a longer one is cut here). A single
// word longer than the cap is cut mid-word. Iterated by code point so an
// astral character is never split.
export function missionLabel(mission) {
  const name = typeof mission?.name === 'string' ? mission.name.trim().replace(/\s+/g, ' ') : ''
  const title = typeof mission?.title === 'string' ? mission.title.trim().replace(/\s+/g, ' ') : ''
  const text = name || title
  const chars = [...text]
  if (chars.length <= MISSION_LABEL_MAX) return text
  const room = MISSION_LABEL_MAX - ELLIPSIS.length
  let cut = chars.slice(0, room).join('')
  if (chars[room] !== ' ') {
    const space = cut.lastIndexOf(' ')
    if (space > 0) cut = cut.slice(0, space)
  }
  return `${cut.replace(/[\s,.;:!?–—-]+$/u, '')}${ELLIPSIS}`
}

// A role follows the mission name's rule (missions.js validateMissionFields):
// trimmed first, then one short line, so any C0/C1 control or U+2028/2029
// left inside is refused, not folded.
const ROLE_BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
// Format characters (zero-width, bidi overrides such as U+202E) are stripped,
// keeping U+200C/U+200D for emoji sequences, as sanitizeConsentText does.
const ROLE_FORMAT_CHARS = /(?![\u200c\u200d])\p{Cf}/gu
const ROLE_EDGE_JOINERS = /^[\u200c\u200d\s]+|[\u200c\u200d\s]+$/g

// A role as stored: trimmed, format characters stripped, inner whitespace
// folded to one space, ZWNJ/ZWJ at either end dropped; '' when none, or
// when only joiners and spaces are left. → { role } or { detail }:
// 'bad_role' (not a string, or a control character) or 'role_too_long'
// (over MISSION_ROLE_MAX after cleaning).
export function checkRole(raw, { cut = false } = {}) {
  if (raw == null) return { role: '' }
  if (typeof raw !== 'string') return { detail: 'bad_role' }
  const trimmed = raw.trim()
  if (ROLE_BAD_CHARS.test(trimmed)) return { detail: 'bad_role' }
  // Joiners only mean something between two characters, so any at either
  // end go too; a role of only joiners and spaces is then ''.
  const role = trimmed.replace(ROLE_FORMAT_CHARS, '').replace(/\s+/g, ' ').replace(ROLE_EDGE_JOINERS, '')
  if (!role) return { role: '' }
  if (role.length > MISSION_ROLE_MAX) {
    if (!cut) return { detail: 'role_too_long' }
    // Display only: a role saved under an older, longer cap is cut with "…".
    // Counted by code point, so an astral character is never split and "…"
    // is added only when the cut removes text.
    const chars = [...role]
    if (chars.length <= MISSION_ROLE_MAX) return { role }
    return { role: `${chars.slice(0, MISSION_ROLE_MAX - ELLIPSIS.length).join('').replace(ROLE_EDGE_JOINERS, '')}${ELLIPSIS}` }
  }
  return { role }
}

// checkRole's role, or null when it refuses one.
export function normalizeRole(raw) {
  const out = checkRole(raw)
  return 'role' in out ? out.role : null
}

// Pure: the display title. `mission` is { name, title, role? } or null; `excluded`
// is the caller's verdict on the row (system, sub-chat, room, private
// mission) — see recomputeConvoTitle.
export function composeTitle({ autoTitle, marker = '', short = '', mission = null, excluded = false }) {
  const base = typeof autoTitle === 'string' ? autoTitle : ''
  if (excluded || !mission || !short) return base
  if (base.includes(' ↔️ ') || ROOM_MARKERS.some((m) => (marker || '').includes(m))) return base
  const label = missionLabel(mission)
  if (!label) return base
  const out = checkRole(mission.role, { cut: true })
  const role = 'role' in out ? out.role : ''
  return `${marker ? `${marker} ` : ''}[${short}] ${label}${role ? `${ROLE_SEPARATOR}${role}` : ''}`
}

// The three columns a published title writes. Stored as NULL, not '', when
// the title carries no short / no marker.
export function autoTitleColumns(title) {
  const { marker, short } = titlePrefix(title)
  return { auto_title: title, session_short: short || null, title_marker: marker || null }
}

// The convo_meta payload for a conversation row — the shape convo_upsert has
// always fanned, plus auto_title (the bridge's own title, for a second line).
export const convoMetaPayload = (c, { deviceChanged = false } = {}) => ({
  title: c.title,
  auto_title: c.auto_title ?? null,
  parent_convo_id: c.parent_convo_id ?? null,
  agent_device_id: c.agent_device_id ?? null,
  ...(deviceChanged ? { agent_device_name: c.agent_device_name ?? null } : {}),
  kind: c.kind ?? null,
  repo: c.repo ?? null,
  // The people chat this conversation is the session of: the apps show it
  // there and in no list.
  ...(c.people_chat_session ? { people_chat_session: c.people_chat_session } : {}),
  // Only on a journal retitle (recomputeConvoTitle): absent otherwise, and a
  // client keeps its stored value when a key is absent.
  ...('mission_num' in c ? { mission_num: c.mission_num ?? null } : {}),
})

// Recompose one conversation's title from its stored columns and write it
// when it changed. Returns the updated row, or null when nothing changed.
// A row with no auto_title (written by something other than
// upsertConversation — person rooms, the People conversation) is never
// touched: its title is the only copy there is.
export function recomputeConvoTitle(db, convoId) {
  const row = db.prepare(`
    SELECT c.id, c.title, c.auto_title, c.session_short, c.title_marker, c.mission_id, c.parent_convo_id, c.system,
      m.name AS mission_name, m.title AS mission_title, m.origin_convo_id AS mission_origin, m.num AS mission_num,
      l.role AS mission_role,
      (EXISTS (SELECT 1 FROM convo_agents ca WHERE ca.convo_id = c.id)
        OR EXISTS (SELECT 1 FROM agent_spawn_requests s WHERE s.room_id = c.id)
        OR EXISTS (SELECT 1 FROM person_rooms pr WHERE pr.owner_room_id = c.id OR pr.guest_room_id = c.id)) AS is_room
    FROM conversations c LEFT JOIN missions m ON m.id = c.mission_id AND m.user_id = c.owner_user_id
    LEFT JOIN mission_conversations l ON l.mission_id = c.mission_id AND l.convo_id = c.id
    WHERE c.id = ?`).get(convoId)
  if (!row || row.auto_title == null) return null
  const excluded = row.system != null || row.parent_convo_id != null || !!row.is_room
  const mission = row.mission_title != null && !excluded && markerTitleAllowed(db, row.mission_origin, row.id)
    ? { name: row.mission_name, title: row.mission_title, role: row.mission_role }
    : null
  const next = composeTitle({ autoTitle: row.auto_title, marker: row.title_marker || '', short: row.session_short || '', mission, excluded })
  if (next === row.title) return null
  db.prepare('UPDATE conversations SET title=? WHERE id=?').run(next, convoId)
  // mission_num rides the retitle fan: the number of the mission that now
  // names the conversation, null when none does. Only a mission allowed to
  // name it is ever sent, so the number reveals nothing the title does not.
  const updated = db.prepare('SELECT * FROM conversations WHERE id=?').get(convoId)
  return { ...updated, mission_num: next !== row.auto_title && mission ? row.mission_num : null }
}

// Every conversation whose CURRENT mission this is — after the mission's
// title or name changed. Returns the rows that changed.
export function recomputeMissionTitles(db, missionId) {
  const ids = db.prepare('SELECT id FROM conversations WHERE mission_id=?').all(missionId).map((r) => r.id)
  return ids.map((id) => recomputeConvoTitle(db, id)).filter(Boolean)
}
