// Shared by live updates and the transactional upgrade replay.
import { sanitizePeerText } from './peer-text.js'
export const PEOPLE_CHAT_SYSTEM_PREFIX = 'people_chat:'
export const PEOPLE_CHAT_AGENT_SYSTEM_PREFIX = 'people_chat_agent:'
export const isPeopleChatAgentSystem = (system) => typeof system === 'string' && system.startsWith(PEOPLE_CHAT_AGENT_SYSTEM_PREFIX)
export const outsideChatActivitySql = (system) => `COALESCE(${system}, '') NOT GLOB '${PEOPLE_CHAT_AGENT_SYSTEM_PREFIX}*'`
export const CHAT_KIND = 'people'
export const AGENT_NAME_MAX = 40
// What a person's own agent is called: only these two, by the flag its bridge
// announces. `chat_agents.runtime` is NULL for Claude, as on older rows.
export const agentRuntime = (features) => features?.includes('people_chat_codex') ? 'codex' : null
export const dedicatedAgentName = ({ runtime }) => runtime === 'codex' ? 'Codex' : 'Claude'
// Who a message is for, seen from its author: `own`, between a person and
// their own agent, or `peer`, for the other person. Anything else reads as
// absent, which means the other person, shown in full.
export const messageTo = (v) => v === 'own' || v === 'peer' ? v : undefined
// Only the reader's own journal writes this, on the copy it stores. One that
// brings the reader something to open stays unfolded.
export const foldFields = (to, { docs, files } = {}) => ({ ...(to ? { to } : {}), ...(to === 'own' && !docs && !files ? { notice: { kind: 'chat.own_agent', weight: 'fold' } } : {}) })
export const peopleChatSystem = (id) => `${PEOPLE_CHAT_SYSTEM_PREFIX}${id}`
// The person's own agent in a chat, and the one name every line about it uses.
export const dedicatedAgent = (db, half) => db.prepare(`SELECT * FROM chat_agents WHERE link_id=? AND user_id=?
  AND remote=0 AND source='dedicated' AND state<>'removed'`).get(half.id, half.user_id) ?? null
export const ownAgentName = (db, half) => dedicatedAgentName(dedicatedAgent(db, half) ?? {})
// What the chat is linked to (src/people-chat-links.js), given here so that
// this file, which the database upgrade uses, needs no other.
let linkOf = () => null
export const setLinkView = (fn) => { linkOf = fn }
// The session that is the person's own agent (src/people-chat-session.js):
// what the app sees of it, how much it may do, whether what the person set
// waits for an update, whether there is one, and whether one answers, or would.
let session = { view: () => null, limits: () => ({}), settingWaits: () => false, live: () => false, answers: () => false }
export const setSessionView = (given) => { session = given }
export const chatSettingWaits = (db, userId) => session.settingWaits(db, userId)
export const sessionAnswers = (db, chatId, userId) => session.answers(db, chatId, userId)
// What the other person asked it that waits for a yes (src/people-chat-peer-asks.js).
let asksOf = () => []
export const setAsksView = (fn) => { asksOf = fn }
export const userName = (db, id) => db.prepare('SELECT name FROM users WHERE id=?').get(id)?.name ?? ''

const agentOrdinals = ['', '', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth']
function agentLabel({ person, ordinal }) {
  const word = agentOrdinals[ordinal]
  const agent = word ? `${word} agent` : ordinal === 1 ? 'agent' : `agent ${ordinal}`
  return sanitizePeerText(`${person}'s ${agent}`, AGENT_NAME_MAX)
}

// Old posts keep their author even after the agent leaves the roster.
export function chatAgentLabel(db, half, ref) {
  const row = db.prepare(`SELECT a.remote, u.name AS person, a.ordinal FROM chat_agents a JOIN users u ON u.id=a.user_id
    WHERE a.link_id=? AND a.agent_ref=?`)
  const agent = row.get(half.id, ref) ?? (ref.startsWith('r:') ? row.get(half.id, ref.slice(2)) : null)
  if (agent?.remote && half.peer_user_id == null) agent.person = half.peer_name
  return agent ? agentLabel(agent) : null
}

function agentRows(db, half) {
  return db.prepare(`SELECT a.*, u.name AS person, (a.user_id=? AND a.remote=0) AS mine FROM chat_agents a JOIN users u ON u.id=a.user_id
    WHERE link_id=? AND state<>'removed' ORDER BY mine DESC, ordinal`).all(half.user_id, half.id).map((a) => {
    const name = agentLabel(a.remote && half.peer_user_id == null ? { ...a, person: half.peer_name } : a)
    if (!a.mine) return { ref: a.remote ? a.agent_ref : `r:${a.agent_ref}`, name, mine: false,
      ...(a.remote && half.peer_user_id == null ? { label: name, mode: a.mode, state: a.state }
        : a.started_at || session.answers(db, half.id, a.user_id) ? { label: name, mode: a.mode, state: a.state } : {}) }
    const box = a.device_id == null ? null : db.prepare('SELECT name FROM devices WHERE id=? AND user_id=?').get(a.device_id, half.user_id)
    const ownName = a.source === 'dedicated' && a.state === 'active' ? dedicatedAgentName(a) : name
    const own = a.source === 'dedicated' ? session.view(db, half) : null
    return { ref: a.agent_ref, name: ownName, mine: true,
      ...(a.state === 'active' ? { label: 'Your agent' } : {}),
      ...(a.agent_convo_id ? { agent_convo_id: a.agent_convo_id } : {}),
      mode: a.mode, state: a.state, ...(box ? { box: box.name } : {}), ...(own ? { session: own } : {}),
    }
  })
}

// The client's view of one half (convo_meta, /snapshot and the HTTP ops).
export function peopleChatView(db, half) {
  const me = userName(db, half.user_id)
  const room = half.peer_user_id == null ? db.prepare("SELECT peer_name || '@' || peer_host AS address, files_seq FROM fed_rooms WHERE id=? AND kind='chat'").get(half.id) : null
  const peer = half.peer_user_id == null ? room?.address : half.peer_name
  const agents = agentRows(db, half)
  const link = linkOf(db, half)
  const asks = asksOf(db, half)
  const readers = db.prepare(`SELECT agent_ref,remote,user_id,started_at,device_id FROM chat_agents
    WHERE link_id=? AND state='active'`).all(half.id)
    .filter(a => (a.started_at != null && a.device_id != null) || (!a.remote && session.live(db, half.id, a.user_id)))
    .map(a => a.remote || a.user_id === half.user_id ? a.agent_ref : 'r:' + a.agent_ref)
  return {
    id: half.id,
    convo_id: half.convo_id,
    state: half.state,
    role: half.role,
    ...(half.state === 'invited' && half.hidden_at != null ? { hidden: true } : {}),
    ...(half.state === 'ended' ? { ended: true } : {}),
    ...(half.state === 'open' && half.undelivered_seq != null ? { undelivered: true } : {}),
    people: [{ name: me, address: me, me: true }, { name: half.peer_name, address: peer, me: false }],
    agents,
    ...(readers.length && half.state === 'open' ? { readers: ['me', 'peer', ...readers] } : {}),
    ...(link ? { link } : {}),
    ...(asks.length ? { asks } : {}),
    // From which message on the other journal took files; null for names only.
    ...(room?.files_seq != null ? { files_from: room.files_seq || null } : {}),
    ...session.limits(db, half),
    created_at: half.created_at,
    updated_at: half.updated_at,
    ...(half.ended_at != null ? { ended_at: half.ended_at } : {}),
  }
}

export function chatMetaEvent(db, half) {
  return {
    userId: half.user_id, convoId: half.convo_id, sender: 'journal', type: 'convo_meta',
    payload: { title: db.prepare('SELECT title FROM conversations WHERE id=?').get(half.convo_id)?.title ?? '', parent_convo_id: null, system: peopleChatSystem(half.id), chat_kind: CHAT_KIND, people_chat: peopleChatView(db, half) },
  }
}
