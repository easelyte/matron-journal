// The only projection of local chat events onto the relay, and the inverse.
// Never spread an event, device or peer-supplied object into the other log.
import { sanitizePeerText } from './peer-text.js'
import { copiedMentions, COPY_BODY_MAX, MENTIONS_MAX, BACKFILL_MAX } from './people-chats.js'

const refPattern = /^pa_[a-f0-9]{18}$/
const record = (v) => v && typeof v === 'object' && !Array.isArray(v)
const validRef = (v) => typeof v === 'string' && refPattern.test(v)
const positive = (v) => Number.isSafeInteger(v) && v > 0
const check = (v) => { if (!v) throw new Error('malformed') }

export function readChatBody(op, b, now) {
  check(record(b) && typeof b.chat === 'string' && /^fr_[a-zA-Z0-9_-]{1,64}$/.test(b.chat))
  check(Buffer.byteLength(JSON.stringify(b)) <= 128 * 1024)
  if (op === 'chat.invite') {
    check(positive(b.sent_at) && b.sent_at <= now + 300000)
    if (b.first_message !== undefined) {
      check(b.first_message?.backfill === undefined)
      check(b.first_message?.chat === undefined || b.first_message.chat === b.chat)
      check(record(b.first_message) && b.first_message.via === 'user')
      const first = readChatBody('chat.message', { ...b.first_message, chat: b.chat }, now)
      return { chat: b.chat, sent_at: b.sent_at, first_message: first }
    }
  }
  if (op === 'chat.answer') check(b.outcome === 'open')
  if (op === 'chat.end') check(Object.keys(b).length === 1)
  if (op === 'chat.message') {
    check(positive(b.n) && positive(b.sent_at) && b.sent_at <= now + 300000)
    check(typeof b.body === 'string' && b.body.length <= COPY_BODY_MAX * 4)
    check(b.via === 'user' || b.via === 'agent')
    if (b.via === 'agent') {
      check(record(b.agent) && validRef(b.agent.ref))
      if (b.agent.ordinal !== undefined) check(positive(b.agent.ordinal) && b.agent.ordinal <= 99)
    }
    if (b.mentions !== undefined) check(Array.isArray(b.mentions) && b.mentions.length <= MENTIONS_MAX)
    if (b.backfill !== undefined) check(positive(b.backfill) && b.backfill <= BACKFILL_MAX)
    const body = sanitizePeerText(b.body, COPY_BODY_MAX)
    check(body)
    const mentions = copiedMentions(b.mentions, body).filter((m, i, all) =>
      !all.slice(0, i).some((k) => m.start < k.start + k.len && k.start < m.start + m.len))
    return { n: b.n, sent_at: b.sent_at, body, via: b.via,
      ...(b.via === 'agent' ? { agent: { ref: b.agent.ref, ordinal: b.agent.ordinal } } : {}),
      ...(mentions.length ? { mentions } : {}), backfill: b.backfill }
  }
  if (op === 'chat.agents') {
    check(Array.isArray(b.agents) && b.agents.length <= 8)
    if (b.n !== undefined) check(positive(b.n))
    const seen = new Set()
    for (const a of b.agents) {
      check(record(a) && validRef(a.ref) && !seen.has(a.ref))
      check(positive(a.ordinal) && a.ordinal <= 99 && a.mode === 'quiet')
      seen.add(a.ref)
    }
  }
  return b
}

export function messageBody(db, h, ev) {
  const { body, mentions, agent_ref } = JSON.parse(ev.payload)
  const text = sanitizePeerText(body, COPY_BODY_MAX)
  if (!text) throw new Error('empty_message')
  const message = { n: ev.seq, sent_at: ev.ts, body: text, via: 'user' }
  if (ev.sender.startsWith('agent:')) {
    if (!validRef(agent_ref) || !db.prepare('SELECT 1 FROM chat_agents WHERE link_id=? AND user_id=? AND remote=0 AND agent_ref=?')
      .get(h.id, h.user_id, agent_ref)) throw new Error('unknown_agent')
    return { ...message, via: 'agent', agent: { ref: agent_ref } }
  }
  if (Array.isArray(mentions)) {
    const people = mentions.filter((m) => m?.kind === 'person' && ['me', 'peer'].includes(m.ref)).slice(0, MENTIONS_MAX)
      .map(({ ref, start, len }) => ({ kind: 'person', ref, start, len }))
    if (people.length) message.mentions = people
  }
  return message
}

export function localRoster(db, h) {
  return db.prepare(`SELECT agent_ref AS ref, ordinal, mode FROM chat_agents
    WHERE link_id=? AND user_id=? AND remote=0 AND state<>'removed' ORDER BY ordinal LIMIT 8`).all(h.id, h.user_id)
}

// A removed row is also the immutable author of old messages. The remote
// journal can suggest a free number only on the first sighting of a ref.
export function rememberAgent(db, h, { ref, ordinal }, now) {
  const key = 'r:' + ref
  const row = db.prepare('SELECT ordinal FROM chat_agents WHERE link_id=? AND user_id=? AND remote=1 AND agent_ref=?').get(h.id, h.user_id, key)
  if (row) {
    if (ordinal && ordinal !== row.ordinal) console.warn('people chats: ignored a changed remote agent number')
    return key
  }
  const used = new Set(db.prepare('SELECT ordinal FROM chat_agents WHERE link_id=? AND user_id=? AND remote=1').pluck().all(h.id, h.user_id))
  let number = ordinal ?? 1
  if (used.has(number)) {
    number = 1
    while (used.has(number)) number++
  }
  check(number <= 99)
  db.prepare(`INSERT INTO chat_agents(link_id,user_id,agent_ref,remote,ordinal,created_at,updated_at)
    VALUES(?,?,?,1,?,?,?)`).run(h.id, h.user_id, key, number, now, now)
  return key
}

export function receiveRoster(db, h, body, now) {
  const prev = db.prepare("SELECT remote_roster_seq FROM fed_rooms WHERE kind='chat' AND id=?").get(h.id).remote_roster_seq
  const n = body.n ?? (prev ?? 0) + 1
  if (n <= prev) return false
  const refs = new Set(body.agents.map((a) => rememberAgent(db, h, a, now)))
  for (const a of db.prepare("SELECT agent_ref FROM chat_agents WHERE link_id=? AND remote=1 AND state<>'removed'").all(h.id)) {
    if (!refs.has(a.agent_ref)) db.prepare("UPDATE chat_agents SET state='removed', updated_at=? WHERE link_id=? AND remote=1 AND agent_ref=?").run(now, h.id, a.agent_ref)
  }
  db.prepare("UPDATE fed_rooms SET remote_roster_seq=? WHERE kind='chat' AND id=?").run(n, h.id)
  return true
}
