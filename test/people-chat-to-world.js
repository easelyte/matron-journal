// The scene for tests of who a message is for (`to`): Priya's agent answers
// her in a chat with Sam, who reads along. It runs with both people on one
// journal or with each on their own.
import assert from 'node:assert/strict'
import { world as oneJournal, settle, post, stubApns } from './people-chat-world.js'
import { KEY, world as twoJournals } from './federation-world.js'
import { makeWsClient } from './helpers.js'
import { createAgent } from '../src/auth.js'
import { setApnsRegistration } from '../src/db.js'
import { countsAsUnreadSql } from '../src/message-types.js'
import { chatServices } from '../src/people-chat-services.js'

export const NEW = ['people_chat', 'people_chat_to']
export const OLD = ['people_chat']
export const FOLD = { kind: 'chat.own_agent', weight: 'fold' }
export const NO_ANSWER = "Claude couldn't answer. It may be offline or at its usage limit. Send your message again, or tap Talk to Sam."
export const NO_ANSWERS = NO_ANSWER.replace("couldn't answer.", "couldn't answer your last messages.")
export const NO_AGENT = "your agent can't join this chat right now. Tap Talk to Sam to write to Sam"
export const places = ['one journal', 'two journals']
export const forgeRef = 'pa_' + '1'.repeat(18)

// `work`: who may link a chat to a mission (MATRON_PEOPLE_CHAT_WORK), on
// Priya's journal and on Sam's. `session`: whose own agent there is a session
// (MATRON_PEOPLE_CHAT_SESSION). `server`: more options for both journals, and
// `northServer` and `samServer` for one of two. `listed`: whether each journal has
// the other one, or itself, in MATRON_PEOPLE_CHAT_FULL_TOOLS.
export async function people(t, where, { work = 'off', samWork = work, session = 'off', server = {}, samServer = {}, northServer = {}, wrapClient, listed = session !== 'off' } = {}) {
  const apns = stubApns()
  if (where === 'two journals') {
    const w = await twoJournals(t, { peopleChat: 'on', names: ['Priya', 'Sam'], hosts: ['north.test', 'south.test'], wrapClient, serverOptions: { 'north.test': { spawnStartTimeoutMs: 1000, peopleChatWork: work, peopleChatSession: session, ...server, ...northServer }, 'south.test': { spawnStartTimeoutMs: 1000, peopleChatWork: samWork, peopleChatSession: session, ...server, ...samServer } }, apnsClients: { 'south.test': apns } })
    if (listed) list(w.a, w.b)
    const samBox = createAgent(w.b.db, w.users.Sam.id, 'box-s')
    return { w, apns, flush: w.settle,
      priya: { name: 'Priya', s: w.a, id: w.users.Priya.id, token: w.tokens.Priya, box: w.box, contact: 'Sam@south.test' },
      sam: { name: 'Sam', s: w.b, id: w.users.Sam.id, token: w.tokens.Sam, box: samBox, contact: 'Priya@north.test' } }
  }
  const w = await oneJournal(t, { sockets: false, priyaBox: true, spawnStartTimeoutMs: 1000, apnsClient: apns, peopleChatWork: work === samWork ? work : work === 'on' ? 'Priya' : work, peopleChatSession: session, ...(session === 'off' ? {} : { tokenKey: KEY, federationEnv: { federation: 'on', publicUrl: 'https://north.test' } }), ...server })
  if (listed) list(w.s)
  for (const [name, { id }] of [['Priya', w.priya], ['Sam', w.sam]]) {
    w.s.db.prepare('UPDATE users SET name=? WHERE id=?').run(name, id)
    w.s.db.prepare('UPDATE contacts SET peer_user=? WHERE peer_user_id=?').run(name, id)
  }
  const person = (name, id, token, box, contact) => ({ name, s: w.s, id, token, box, contact })
  return { w, apns, flush: () => settle(20),
    priya: person('Priya', w.priya.id, w.tokens.priya, w.priyaBoxDev, 'Sam'),
    sam: person('Sam', w.sam.id, w.tokens.sam, w.samBox, 'Priya') }
}

// What the operator writes at the start, once each journal has its key.
export function list(...journals) {
  const fullTools = journals.map((s) => chatServices(s.db).self)
  for (const s of journals) chatServices(s.db).fullTools = fullTools
}

// Priya starts and Sam opens, unless told otherwise. Sam's phone has no
// socket, so a wake would be sent to it if anything asked for one.
export async function scene(t, where = 'one journal', { bridge = NEW, samBridge = NEW, open = true, boxes = true, ...more } = {}) {
  const c = await people(t, where, more)
  for (const p of [c.priya, c.sam]) {
    p.http = (path, o = {}) => p.s.http(path, { token: p.token, ...o })
    p.connect = async (token, features) => {
      const sock = await makeWsClient(p.s.base, { token, cursor: null, hello: features ? { features } : {} })
      t.after(() => sock.close())
      await sock.waitFor(f => f.op === 'hello_ok')
      return sock
    }
    p.half = () => p.s.db.prepare('SELECT * FROM chat_sides WHERE user_id=?').get(p.id)
    p.agent = () => p.s.db.prepare('SELECT * FROM chat_agents WHERE user_id=? AND remote=0').get(p.id)
    p.texts = () => p.s.db.prepare("SELECT seq,sender,payload FROM events WHERE convo_id=? AND type='text' ORDER BY seq").all(p.half().convo_id)
      .map(e => ({ ...e, payload: JSON.parse(e.payload) }))
    p.lines = notice => p.texts().filter(e => e.sender === 'journal' && (!notice || e.payload.notice === notice)).map(e => e.payload.body)
    p.unread = () => {
      const { db } = p.s
      const live = db.prepare('SELECT unread_count AS n FROM conversations WHERE id=?').get(p.half().convo_id).n
      const recount = db.prepare(`SELECT count(*) AS n FROM events e JOIN conversations c ON c.id=e.convo_id WHERE c.id=? AND ${countsAsUnreadSql('e', 'c.system')}`).get(p.half().convo_id).n
      assert.equal(live, recount, 'live unread and recount agree')
      return live
    }
  }
  const { priya, sam } = c
  if (boxes) {
    priya.bridge = await priya.connect(priya.box.token, bridge)
    sam.bridge = await sam.connect(sam.box.token, samBridge)
  }
  priya.phone = await priya.connect(priya.token)
  const r = await priya.http('/people-chats', post({ contact: priya.contact, body: 'hi', to: 'own' }))
  assert.equal(r.status, 201, JSON.stringify(r.json))
  await c.flush()
  if (open) {
    assert.equal((await sam.http(`/people-chats/${sam.half().id}/answer`, post({ decision: 'open' }))).status, 200)
    await c.flush()
  }
  if (where === 'two journals') {
    const phone = sam.s.db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='client'").get(sam.id)
    setApnsRegistration(sam.s.db, phone.id, { apnsToken: 'sam-apns', apnsEnv: 'prod' })
  }
  await c.flush()
  c.apns.calls.length = 0
  c.toSam = () => c.apns.calls.filter(x => x.deviceToken === 'sam-apns')
  c.alerts = () => c.toSam().filter(x => x.payload.aps.alert).map(x => x.payload.aps.alert.body)
  return c
}

let sent = 0
export async function send(p, payload) {
  const local_id = 'm' + ++sent
  p.phone.send({ op: 'send', convo_id: p.half().convo_id, type: 'text', payload, local_id })
  return p.phone.waitFor(f => f.payload?.local_id === local_id || (f.op === 'error' && f.local_id === local_id))
}
export const calls = sock => sock.frames.filter(f => f.event === 'called').map(f => f.call_seq)
export const agentFrames = sock => sock.frames.filter(f => f.kind === 'people_chat' || f.request?.params?.people_chat)

export async function started(sock, ok = true) {
  const { request } = await sock.waitFor(f => f.request?.params?.people_chat)
  sock.send({ op: 'agent_response', request_id: request.request_id, to_device_id: 0, ok, ...(ok ? { result: {} } : { error: { code: 'failed' } }) })
}

export async function ask(p, body = 'a question') {
  const first = !p.agent().started_at
  const m = await send(p, { body, to: 'own' })
  assert.equal(m.kind, 'journal', JSON.stringify(m))
  if (first) await started(p.bridge)
  await p.bridge.waitFor(f => f.event === 'called' && f.call_seq === m.seq)
  return m
}

let request = 0
export async function op(p, name, args = {}, sock = p.bridge) {
  const request_id = 'q' + ++request
  sock.send({ op: name, link_id: p.half().id, request_id, ...args })
  const { kind, request_id: _, op: reply, ...rest } = await sock.waitFor(f => f.request_id === request_id)
  return reply === 'error' ? { error: rest.code, ...(rest.detail ? { detail: rest.detail } : {}) } : rest
}
export const say = (p, body, args = {}) => op(p, 'people_chat_post', { body, idem: 'i' + ++request, ...args })
export const done = (p, seen_seq, outcome) => op(p, 'people_chat_turn', { seen_seq, ...(outcome ? { outcome } : {}) })
