// The only projection of local chat events onto the relay, and the inverse.
// Never spread an event, device or peer-supplied object into the other log.
import { cleanBody } from './peer-text.js'
import { messageTo, sessionAnswers, userName } from './people-chat-view.js'
import { sentDocs } from './people-chat-doc-rows.js'
import { filesInWords, readSentFiles, sentFiles } from './people-chat-files.js'
import { activeLink, itemRef, sharedItem } from './people-chat-links.js'
import { COPY_BODY_MAX, MENTIONS_MAX, BACKFILL_MAX } from './people-chats.js'

const refPattern = /^pa_[a-f0-9]{18}$/
const record = (v) => v && typeof v === 'object' && !Array.isArray(v)
const validRef = (v) => typeof v === 'string' && refPattern.test(v)
const positive = (v) => Number.isSafeInteger(v) && v > 0
const check = (v) => { if (!v) throw new Error('malformed') }

const validShare = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)

const ROSTER_MAX = 8
const DOCS_MAX = 10
export const REMOTE_AGENT_MAX = 99

function peopleSpans(list, body) {
  const spans = []
  for (const m of list ?? []) {
    if (spans.length >= MENTIONS_MAX) break
    if (m?.kind !== 'person' || !['me', 'peer'].includes(m.ref)) continue
    if (!Number.isSafeInteger(m.start) || m.start < 0 || !positive(m.len) || m.start + m.len > body.length) continue
    if (spans.some(k => m.start < k.start + k.len && k.start < m.start + m.len)) continue
    spans.push({ kind: 'person', ref: m.ref, start: m.start, len: m.len })
  }
  return spans
}

const validChatRef = (ref) => typeof ref === 'string' && /^fr_[a-zA-Z0-9_-]{1,64}$/.test(ref)

export function readChatBody(op, b, now) {
  check(record(b) && validChatRef(b.chat))
  check(Buffer.byteLength(JSON.stringify(b)) <= 128 * 1024)
  if (op === 'chat.invite') {
    check(positive(b.sent_at) && b.sent_at <= now + 300000)
    if (b.after_end !== undefined) check(validChatRef(b.after_end) && b.after_end !== b.chat)
    if (b.first_message !== undefined) {
      check(b.first_message?.backfill === undefined)
      check(b.first_message?.chat === undefined || b.first_message.chat === b.chat)
      check(record(b.first_message) && b.first_message.via === 'user')
      const first = readChatBody('chat.message', { ...b.first_message, chat: b.chat }, now)
      if (first.to === 'own') delete first.to
      // None before the chat is open: nothing could be fetched.
      delete first.files
      return { chat: b.chat, sent_at: b.sent_at, after_end: b.after_end, first_message: first }
    }
  }
  if (op === 'chat.answer') check(b.outcome === 'open')
  if (op === 'chat.mission') {
    check(b.grant === null || (typeof b.grant === 'string' && /^gr_[a-zA-Z0-9_-]{1,64}$/.test(b.grant)))
    check(positive(b.rev))
    return { chat: b.chat, grant: b.grant, rev: b.rev }
  }
  if (op === 'chat.end') check(Object.keys(b).length === 1)
  if (op === 'chat.message') {
    check(positive(b.n) && positive(b.sent_at) && b.sent_at <= now + 300000)
    check(typeof b.body === 'string' && b.body.length <= COPY_BODY_MAX * 4)
    check(b.via === 'user' || b.via === 'agent')
    if (b.via === 'agent') {
      check(record(b.agent) && validRef(b.agent.ref))
      if (b.agent.ordinal !== undefined) check(positive(b.agent.ordinal) && b.agent.ordinal <= REMOTE_AGENT_MAX)
    }
    if (b.mentions !== undefined) check(Array.isArray(b.mentions) && b.mentions.length <= MENTIONS_MAX)
    if (b.docs !== undefined) check(Array.isArray(b.docs) && b.docs.length <= DOCS_MAX && b.docs.every(validShare))
    const files = b.files === undefined ? [] : readSentFiles(b.files)
    check(files)
    if (b.backfill !== undefined) check(positive(b.backfill) && b.backfill <= BACKFILL_MAX)
    // Waiting messages were written before any agent was in the chat, so
    // one that claims to be for an agent is shown like any other.
    const to = b.backfill !== undefined && b.to === 'own' ? undefined : messageTo(b.to)
    const { body, mentions, empty } = cleanBody(b.body, b.via === 'user' || to === 'peer' ? peopleSpans(b.mentions, b.body) : [])
    check(!empty)
    for (const mention of mentions) mention.ref = mention.ref === 'me' ? 'peer' : 'me'
    return { n: b.n, sent_at: b.sent_at, body, via: b.via, ...(to ? { to } : {}),
      ...(b.via === 'agent' ? { agent: { ref: b.agent.ref, ordinal: b.agent.ordinal } } : {}),
      ...(b.via === 'agent' && record(b.work) ? { work: { item: typeof b.work.item === 'string' ? b.work.item : null, file: b.work.file === true } } : {}),
      ...(b.docs?.length ? { docs: b.docs } : {}),
      ...(files.length ? { files } : {}),
      ...(mentions.length ? { mentions } : {}), backfill: b.backfill }
  }
  if (op === 'chat.agents') {
    check(Array.isArray(b.agents) && b.agents.length <= ROSTER_MAX)
    if (b.n !== undefined) check(positive(b.n))
    const seen = new Set()
    for (const a of b.agents) {
      check(record(a) && validRef(a.ref) && !seen.has(a.ref))
      check(positive(a.ordinal) && a.ordinal <= REMOTE_AGENT_MAX && a.mode === 'quiet')
      seen.add(a.ref)
    }
  }
  return b
}

// The text names the files, whatever the other journal can do with them.
export function messageBody(db, h, ev) {
  const { body: written, peer_body: body = written, mentions, agent_ref, to: stored, chat_work: finished, docs, files } = JSON.parse(ev.payload)
  const to = messageTo(stored)
  if (typeof body !== 'string') return null
  const agentPost = ev.sender.startsWith('agent:')
  const clean = cleanBody(body, (!agentPost || to === 'peer') && Array.isArray(mentions) ? peopleSpans(mentions, body) : [])
  if (clean.empty) return null
  const message = { n: ev.seq, sent_at: ev.ts, body: files ? filesInWords(clean.body, files, userName(db, h.user_id)) : clean.body, via: 'user', ...(to ? { to } : {}) }
  if (clean.mentions.length) message.mentions = clean.mentions
  // The shares they are, if the other journal takes them (federation-chats.js).
  const shares = sentDocs(db, h, docs)
  if (shares.length) message.docs = shares
  // And these, which it fetches when its person asks.
  const offered = sentFiles(files, agentPost)
  if (offered.length) message.files = offered
  if (agentPost) {
    if (!validRef(agent_ref) || !db.prepare('SELECT 1 FROM chat_agents WHERE link_id=? AND user_id=? AND remote=0 AND agent_ref=?')
      .get(h.id, h.user_id, agent_ref)) throw new Error('unknown_agent')
    return { ...message, via: 'agent', agent: { ref: agent_ref }, ...(record(finished) ? { work: workRef(db, h, finished) } : {}) }
  }
  return message
}

// A finished item goes by its owner's id, and only while both can open it.
function workRef(db, h, { item, file }) {
  const link = activeLink(db, h)
  const ref = item && link && sharedItem(db, link, item.id) ? itemRef(db, link, item.id) : null
  return ref ? { item: ref, ...(file ? { file: true } : {}) } : {}
}

// `ready`: a session answers for it (src/people-chat-session.js), so it is in
// the chat before it wrote anything.
export function localRoster(db, h) {
  const answers = sessionAnswers(db, h.id, h.user_id)
  return db.prepare(`SELECT agent_ref AS ref, ordinal, mode, state FROM chat_agents
    WHERE link_id=? AND user_id=? AND remote=0 AND state<>'removed' ORDER BY ordinal LIMIT ?`).all(h.id, h.user_id, ROSTER_MAX)
    .map(({ state, ...a }) => ({ ...a, ...(answers && state === 'active' ? { ready: true } : {}) }))
}

// A removed row is also the immutable author of old messages. The remote
// journal can suggest a free number only on the first sighting of a ref.
export function rememberAgent(db, h, { ref, ordinal }, now, fromRoster = false) {
  return db.transaction(() => {
    const key = 'r:' + ref
    const rows = db.prepare('SELECT agent_ref,ordinal,state FROM chat_agents WHERE link_id=? AND user_id=? AND remote=1')
      .all(h.id, h.user_id)
    const row = rows.find(a => a.agent_ref === key)
    if (row) {
      if (ordinal && ordinal !== row.ordinal) console.warn('people chats: ignored a changed remote agent number')
      if (fromRoster && row.state === 'removed') {
        db.prepare("UPDATE chat_agents SET state='idle',updated_at=? WHERE link_id=? AND agent_ref=? AND remote=1").run(now, h.id, key)
      }
      return key
    }

    const used = new Set(rows.map(a => a.ordinal))
    const highest = Math.max(0, ...used)
    const firstFree = () => {
      let number = 1
      while (used.has(number)) number++
      return number
    }
    const state = fromRoster || rows.filter(a => a.state !== 'removed').length < ROSTER_MAX ? 'idle' : 'removed'
    if (highest < REMOTE_AGENT_MAX) {
      const insert = db.prepare(`INSERT INTO chat_agents(link_id,user_id,agent_ref,remote,ordinal,state,created_at,updated_at)
        VALUES(?,?,?,1,?,?,?,?) ON CONFLICT(link_id,user_id,ordinal) WHERE remote=1 DO NOTHING`)
      let number = ordinal && ordinal <= highest + 1 && !used.has(ordinal) ? ordinal : firstFree()
      while (number <= REMOTE_AGENT_MAX) {
        if (insert.run(h.id, h.user_id, key, number, state, now, now).changes) return key
        used.add(number)
        number = firstFree()
      }
    }
    // A copy still carries the generic agent label at the ceiling.
    console.warn('people chats: remote agent number limit reached')
    return null
  }).immediate()
}

export function receiveRoster(db, h, body, now) {
  const prev = db.prepare("SELECT remote_roster_seq FROM fed_rooms WHERE kind='chat' AND id=?").get(h.id).remote_roster_seq
  const n = body.n ?? (prev ?? 0) + 1
  if (n <= prev) return false
  const setState = db.prepare("UPDATE chat_agents SET state=?, updated_at=? WHERE link_id=? AND remote=1 AND agent_ref=? AND state<>'removed'")
  const refs = new Set(body.agents.toSorted((a, b) => a.ordinal - b.ordinal).map((a) => {
    const key = rememberAgent(db, h, a, now, true)
    setState.run(a.ready === true ? 'active' : 'idle', now, h.id, key)
    return key
  }))
  for (const a of db.prepare("SELECT agent_ref FROM chat_agents WHERE link_id=? AND remote=1 AND state<>'removed'").all(h.id)) {
    if (!refs.has(a.agent_ref)) db.prepare("UPDATE chat_agents SET state='removed', updated_at=? WHERE link_id=? AND remote=1 AND agent_ref=?").run(now, h.id, a.agent_ref)
  }
  db.prepare("UPDATE fed_rooms SET remote_roster_seq=? WHERE kind='chat' AND id=?").run(n, h.id)
  return true
}
