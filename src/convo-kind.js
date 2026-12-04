// Journal-generated non-UUID ids: People, inbound sources, and local or
// federated guest rooms. All use 12 random bytes encoded as hex.
const JOURNAL_ID = /^(?:people|inbound|room)_[0-9a-f]{24}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function conversationKind({ id, agentKind, parentConvoId, kind }) {
  if (kind === 'channel') return 'channel'
  return agentKind == null && parentConvoId == null && !UUID.test(id) && !JOURNAL_ID.test(id)
    ? 'channel' : null
}
