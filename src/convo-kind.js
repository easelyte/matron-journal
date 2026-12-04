// Which conversations are channels: ones a script posts into (alerts, digests) under an id it
// chose, with no agent behind them. Every other id format is minted by the journal or a bridge:
//   - UUIDs: every bridge session (Claude, Codex, the Coordinator) and agent-chat room;
//   - `<parent>:sub:<id>` and `<parent>:codex:<run>`: a session's sub-chats (a repair upsert can
//     reach the journal before the one that carries the parent, so the id alone must rule it out);
//   - `bridge-<host>`: a bridge's own control conversation (new / list / help);
//   - `people_`, `inbound_`, `room_` + 24 hex: People, inbound sources and guest rooms (journal).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const JOURNAL_ID = /^(?:people|inbound|room)_[0-9a-f]{24}$/
const SUBCHAT_ID = /:(?:sub|codex):/
const CONTROL_ID = /^bridge-/

export function conversationKind({ id, agentKind, parentConvoId, kind }) {
  if (kind === 'channel') return 'channel'
  return agentKind == null && parentConvoId == null &&
    !UUID.test(id) && !JOURNAL_ID.test(id) && !SUBCHAT_ID.test(id) && !CONTROL_ID.test(id)
    ? 'channel' : null
}
