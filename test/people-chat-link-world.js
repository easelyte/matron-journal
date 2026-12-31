// The scene of test/people-chat-to-world.js with a mission the two people
// share, for tests of a linked people chat (MATRON_PEOPLE_CHAT_WORK). Priya
// is on "one journal" with Sam, or each on their own.
import assert from 'node:assert/strict'
import { post, settle } from './people-chat-world.js'
import { scene as chatScene, ask, op as chatOp, done } from './people-chat-to-world.js'
import { upsertConversation } from '../src/journal.js'
import { createItem } from '../src/items.js'

export const CHAT = ['people_chat', 'people_chat_to', 'people_chat_work', 'chat_work_answer']
export const ON = { work: 'on', bridge: CHAT, samBridge: CHAT }
export const put = (body) => ({ method: 'PUT', body })
export const JSONof = (r) => JSON.stringify(r.json)

// The other journal is asked what it knows before a link is sent to it, so
// there is nothing to deliver at once.
export async function scene(t, where, opts = {}) {
  const c = await chatScene(t, where, { ...ON, ...opts })
  const deliver = c.flush
  c.flush = async () => { await settle(40); await deliver(); await settle(20) }
  return c
}

// `p`'s own chat on their box, as a bridge names it.
export function workConvo(p, id, { title = 'Reels edit', box = p.box, state = 'waiting', kind = 'claude' } = {}) {
  upsertConversation(p.s.db, { id, ownerUserId: p.id, title, agentDeviceId: box.deviceId, sessionState: state, agentKind: kind })
  return id
}

// A mission of `owner`'s, shared with the other person and accepted.
export async function shareMission(c, owner, other, { title = 'Reels', convo = (title === 'Reels' ? 'edit-' : title + '-') + owner.name, items = ['Reel 1', 'Reel 2'] } = {}) {
  const { db } = owner.s
  if (!db.prepare('SELECT 1 FROM conversations WHERE id=?').get(convo)) workConvo(owner, convo)
  const made = await owner.s.http('/missions', { token: owner.box.token, ...post({ convo_id: convo, title }) })
  assert.equal(made.status, 201, JSONof(made))
  const { mission } = made.json
  const ids = items.map((name) => createItem(db, { userId: owner.id, kind: 'task', title: name, missionId: mission.id, originConvoId: convo, originDeviceId: owner.box.deviceId, createdBy: 'agent' }).item)
  const shared = await owner.http(`/missions/${mission.id}/shares`, post({ contact: owner.contact, level: 'read' }))
  assert.equal(shared.status, 201, JSONof(shared))
  await c.flush()
  const remote = owner.s !== other.s
  const pending = remote ? other.s.db.prepare("SELECT id FROM fed_grants_in WHERE state='pending'").get().id : shared.json.grant.id
  const taken = await other.http(`/grants/${pending}/answer`, post({ decision: 'approve' }))
  assert.equal(taken.status, 200, JSONof(taken))
  await c.flush()
  const theirs = remote ? other.s.db.prepare('SELECT id FROM fed_replica_missions WHERE fg_id=?').get(pending)?.id : mission.id
  assert.ok(theirs, 'the other person has the mission')
  c.apns.calls.length = 0
  return { mission, items: ids, grant: shared.json.grant.id, idFor: (p) => p === owner ? mission.id : theirs }
}

export const linkOf = async (p) => (await p.http('/people-chats/' + p.half().id)).json.people_chat.link ?? null
export const link = (p, missionId) => p.http(`/people-chats/${p.half().id}/link`, put({ mission_id: missionId }))
export const unlink = (p) => p.http(`/people-chats/${p.half().id}/link`, { method: 'DELETE' })
export const pick = (p, body) => p.http(`/people-chats/${p.half().id}/work-chat`, put(body))

// A linked chat. `owner` is who has the mission.
export async function linked(t, where, { owner = 'priya', by = 'priya', ...opts } = {}) {
  const c = await scene(t, where, opts)
  const m = await shareMission(c, c[owner], c[owner === 'priya' ? 'sam' : 'priya'])
  const r = await link(c[by], m.idFor(c[by]))
  assert.equal(r.status, 200, JSONof(r))
  await c.flush()
  return { ...c, m }
}

export const card = (p) => p.s.db.prepare("SELECT * FROM items WHERE user_id=? AND consent='people_chat_work' AND state='open'").get(p.id)
export const tap = (p, action, item = card(p)) => p.http(`/items/${item.id}/comments`, post({ action }))

// The link `p`'s agent was told of when it was called for `seq`.
export const toldRef = (p, seq) => p.bridge.frames.find((f) => f.event === 'called' && f.call_seq === seq)?.link?.mission.ref
// An op of the chat agent, with that link named as the bridge does.
export const op = (p, name, args = {}) => chatOp(p, name, { mission_ref: toldRef(p, args.seen_seq), ...args })

// The person writes to their agent, which hands it over.
export async function handOver(p, body, args = {}) {
  const m = await ask(p, body)
  const reply = await op(p, 'people_chat_work_start', { seen_seq: m.seq, ...args })
  return { ...reply, ask: m.seq }
}
export const finishTurn = (p, h) => done(p, h.ask)

export const requests = (p, convo) => p.s.db.prepare("SELECT seq, sender, payload FROM events WHERE convo_id=? AND type='text' ORDER BY seq").all(convo)
  .map((e) => ({ ...e, payload: JSON.parse(e.payload) })).filter((e) => e.payload.people_chat_work)
export const workLines = (p) => p.texts().filter((e) => e.payload.notice === 'chat.work')

let idem = 0
export const answer = (p, workId, body, { token = p.box.token, key = 'a' + ++idem } = {}) =>
  p.s.http(`/chat-work/${workId}/answer`, { token, ...post(body), headers: key ? { 'idempotency-key': key } : {} })

// The bridge's word on the session in a work chat.
export async function sessionState(p, convo, state) {
  const { db } = p.s
  const before = db.prepare('SELECT max(seq) FROM events WHERE user_id=?').pluck().get(p.id)
  p.bridge.send({ op: 'convo_upsert', convo_id: convo, title: 'Reels edit', session_state: state, agent_kind: 'claude' })
  for (let i = 0; i < 100; i++) {
    if (db.prepare("SELECT 1 FROM events WHERE user_id=? AND seq>? AND convo_id=? AND type='session_status'").get(p.id, before, convo)) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail('no status event')
}
