// "Priya asks Claude": the other person writes in the chat for this person's
// own agent. Nothing of it reaches the agent by itself. A message that names
// the agent gets a card on this side (`chat_peer_asks`, the `asks` of
// peopleChatView), and a yes hands over exactly the messages it was for, one
// time, marked as the other person's words. The message menu asks the same
// for any other message of theirs.
import { append, broadcastAppended } from './journal.js'
import { chatAvailable, chatPost, useAgent } from './people-chat-agents.js'
import { chatLevel } from './people-chat-level.js'
import { askSession, chatWay, peerRequest, sessionKind } from './people-chat-session.js'
import { dedicatedAgent, dedicatedAgentName, messageTo, ownAgentName, peopleChatView, setAsksView, userName } from './people-chat-view.js'
import { nameOf, shown } from './people-chat-work.js'
import { announce, getHalf, sendIntoPeopleChat } from './people-chats.js'

const SEQS_MAX = 5
// A yes is for what its card shows in full: characters of one message.
export const ASK_MAX = 2000
const TTL_MS = 7 * 24 * 3600 * 1000
const result = (status, body) => ({ status, body })
const conflict = (error) => result(409, { error })
const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// At `strict` the other person's requests are never the agent's.
const takesAsks = (db, h) => chatWay(db, h) === 'session' && chatLevel(db, h) !== 'strict'

// Whether `text`, as the person sees it, names their agent.
export function namesAgent(text, me, agent) {
  const names = ['your\\s+agent', `${literal(me)}['’]s\\s+agent`, literal(agent)]
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${names.join('|')})(?![\\p{L}\\p{N}_])`, 'iu').test(text)
}

// In the transaction that stores a copy of the other person's message at
// `seq`. → whether it is an ask now, which the caller then announces.
export function notePeerAsk(db, side, seq, payload, now = Date.now()) {
  if (payload.via !== 'user' || messageTo(payload.to) === 'own') return false
  const h = getHalf(db, side.id, side.user_id)
  if (!chatAvailable(db, h) || !takesAsks(db, h)) return false
  if (!namesAgent(shown(payload.body), nameOf(userName(db, h.user_id)), dedicatedAgentName({ runtime: sessionKind(db, h) }))) return false
  return db.prepare(`INSERT INTO chat_peer_asks(user_id,chat_id,seq,print,state,created_at) VALUES(?,?,?,?,'open',?) ON CONFLICT DO NOTHING`)
    .run(h.user_id, h.id, seq, peerRequest(db, h, [seq]).print, now).changes > 0
}

setAsksView((db, h) => h.state !== 'open' || !takesAsks(db, h) ? []
  : db.prepare("SELECT seq FROM chat_peer_asks WHERE user_id=? AND chat_id=? AND state='open' ORDER BY seq").all(h.user_id, h.id)
    .map(({ seq }) => ({ seq, ...(peerRequest(db, h, [seq])?.longest > ASK_MAX ? { too_long: true } : {}) })))

// POST /people-chats/:id/asks {seqs, decision}
export function answerPeerAsks(ctx, half, { seqs, decision }, now = Date.now()) {
  const { db } = ctx
  if (!Array.isArray(seqs) || seqs.length < 1 || seqs.length > SEQS_MAX || !seqs.every((n) => Number.isSafeInteger(n) && n > 0)
    || new Set(seqs).size < seqs.length || (decision !== 'yes' && decision !== 'no')) return result(400, { error: 'bad_request' })
  const h = getHalf(db, half.id, half.user_id)
  if (!chatAvailable(db, h)) return conflict('not_open')
  const list = [...seqs].sort((a, b) => a - b)
  const rowOf = db.prepare('SELECT state, print FROM chat_peer_asks WHERE user_id=? AND seq=?')
  const request = peerRequest(db, h, list)
  // Nor what is not, or no longer, the message the card was for.
  if (!request || list.some((seq) => { const row = rowOf.get(h.user_id, seq); return row && row.print !== peerRequest(db, h, [seq]).print })) return result(404, { error: 'not_found' })
  if (list.some((seq) => ['yes', 'no'].includes(rowOf.get(h.user_id, seq)?.state))) return conflict('decided')
  const settle = (workId) => {
    const save = db.prepare(`INSERT INTO chat_peer_asks(user_id,chat_id,seq,print,state,work_id,created_at,decided_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id,seq) DO UPDATE SET state=excluded.state, work_id=excluded.work_id, decided_at=excluded.decided_at`)
    for (const seq of list) save.run(h.user_id, h.id, seq, peerRequest(db, h, [seq]).print, decision, workId, now, now)
  }
  if (decision === 'yes' && request.longest > ASK_MAX) return result(409, { error: 'too_long', max: ASK_MAX })
  let workId = null
  if (decision === 'no') db.transaction(() => settle(null))()
  else {
    if (chatWay(db, h) !== 'session') return conflict('no_agent')
    if (!takesAsks(db, h)) return conflict('strict')
    db.transaction(() => useAgent(ctx, h, sessionKind(db, h), now))()
    workId = askSession(ctx, h, list.at(-1), 'peer', { peerSeqs: list, print: request.print, also: settle }, now)
    if (!workId) return conflict('no_agent')
    sayYes(ctx, h, workId)
  }
  announce(ctx, h)
  return result(200, { people_chat: peopleChatView(db, getHalf(db, h.id, h.user_id)), work_id: workId })
}

// Both people see that it was allowed. The one who just tapped gets no alert.
function sayYes(ctx, h, workId) {
  const { db, hub } = ctx
  const me = nameOf(userName(db, h.user_id))
  const event = chatPost(h, dedicatedAgent(db, h), `You said yes. ${ownAgentName(db, h)} is on it.`, `chat-yes:${workId}`, { to: 'peer' })
  Object.assign(event.payload, { peer_body: `${me} said yes. ${me}'s agent is on it.`, silent: true })
  sendIntoPeopleChat(ctx, h, () => {
    const saved = append(db, event)
    broadcastAppended(db, hub, { ...event, ...saved })
    return saved
  })
}

// A card nobody answered goes after a week. The menu still asks.
export function sweepPeerAsks(ctx, now = Date.now()) {
  const { db } = ctx
  const chats = db.prepare("SELECT DISTINCT user_id, chat_id FROM chat_peer_asks WHERE state='open' AND created_at<=?").all(now - TTL_MS)
  db.prepare("UPDATE chat_peer_asks SET state='gone', decided_at=? WHERE state='open' AND created_at<=?").run(now, now - TTL_MS)
  for (const c of chats) {
    const h = getHalf(db, c.chat_id, c.user_id)
    if (h?.state === 'open') announce(ctx, h)
  }
}
