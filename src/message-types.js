import { isPeopleChatAgentSystem, outsideChatActivitySql } from './people-chat-view.js'

// The event types that update the conversation snippet and count as
// activity for last_ts (/snapshot, /roster)
// and a mission's last_activity_at (missions.js). Its own module so
// missions.js can use it without importing journal.js (which imports
// missions.js).
export const MESSAGE_TYPES = [
  'text', 'tool_output', 'diff', 'prompt', 'permission_request', 'file', 'image', 'spawn_outcome',
]

// A silent event is content the user can read in the chat but is never told
// about: `silent: true` on the payload of any message type. It sends no
// push, never counts as unread and is never listed as unseen. For a card
// that only records something, such as the reminder an agent set itself.
// Strictly `true`, so a client that sends something else changes nothing.
export const isSilentEvent = (payload) =>
  !!payload && typeof payload === 'object' && payload.silent === true

// A quiet event: an integration's message that sends no push, on any
// transport, yet stays unread (unlike a silent one). `quiet: true` is set
// by the journal on a message whose integration is quiet or that asked for
// `level: 'quiet'` (src/integration-api.js); honoured only on an
// `integration:` sender, so no other writer can mute itself this way.
export const isQuietEvent = (sender, payload) =>
  typeof sender === 'string' && sender.startsWith('integration:') &&
  !!payload && typeof payload === 'object' && payload.quiet === true

// The same test in SQL, for an events row aliased `alias` (or unaliased).
// json_type, not json_extract: that reads both `true` and `1` as 1.
export const notSilentSql = (alias = '') =>
  `json_type(${alias ? alias + '.' : ''}payload, '$.silent') IS NOT 'true'`

// SQL literal of MESSAGE_TYPES for correlated last-message subqueries
// (snapshot in journal.js, roster in http.js, mission activity in
// missions.js). Safe to inline — a compile-time constant of bare
// identifiers, and a placeholder spread inside a correlated subquery would
// force every caller to append the same arguments.
export const MESSAGE_TYPES_SQL = MESSAGE_TYPES.map((t) => `'${t}'`).join(',')

const isJsonObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// Keep these two predicates in sync. Only messages addressed to the user
// count as unread.
export function countsAsUnread(sender, type, payload, system = null) {
  if (isPeopleChatAgentSystem(system) || !MESSAGE_TYPES.includes(type) || sender.startsWith('user:') || isSilentEvent(payload)) return false
  if (type === 'tool_output' || type === 'diff') return false
  if (type === 'spawn_outcome') return payload?.outcome === 'failed'
  if (type !== 'text') return true
  return !isJsonObject(payload?.notice) && !isJsonObject(payload?.step)
    && !(typeof payload?.fallback_for === 'string' && payload.fallback_for !== '')
    && payload?.from !== 'agent' && !isJsonObject(payload?.from_session)
    // Another person's agent in a room talks to our agent. The same agent in a
    // people chat (its copies carry `sent_at`) talks to the user.
    && !(sender.startsWith('person:') && payload?.via === 'agent' && payload.sent_at == null)
}

// SQL twin for an events row. Guard JSON functions against malformed rows.
export function countsAsUnreadSql(alias = '', system = 'NULL') {
  const prefix = alias ? alias + '.' : ''
  const type = prefix + 'type'
  const payload = prefix + 'payload'
  return `(${outsideChatActivitySql(system)} AND ${type} IN (${MESSAGE_TYPES_SQL})
    AND ${type} NOT IN ('tool_output', 'diff')
    AND substr(${prefix}sender, 1, 5) IS NOT 'user:'
    AND CASE
      WHEN NOT json_valid(${payload}) THEN ${type} IS NOT 'spawn_outcome'
      WHEN NOT (${notSilentSql(alias)}) THEN 0
      WHEN ${type} IS 'spawn_outcome' THEN json_extract(${payload}, '$.outcome') IS 'failed'
      WHEN ${type} IS 'text' THEN
        json_type(${payload}, '$.notice') IS NOT 'object'
        AND json_type(${payload}, '$.step') IS NOT 'object'
        AND NOT (json_type(${payload}, '$.fallback_for') IS 'text'
          AND json_extract(${payload}, '$.fallback_for') IS NOT '')
        AND json_extract(${payload}, '$.from') IS NOT 'agent'
        AND json_type(${payload}, '$.from_session') IS NOT 'object'
        AND NOT (substr(${prefix}sender, 1, 7) IS 'person:'
          AND json_extract(${payload}, '$.via') IS 'agent'
          AND json_extract(${payload}, '$.sent_at') IS NULL)
      ELSE 1
    END)`
}
