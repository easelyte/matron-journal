// A world for people chat tests: Sam and Priya on one journal, mutual
// contacts, each with a phone; Sam also has two boxes (the Coordinator's and
// another) and Priya none unless asked. Carol is a third person, a contact
// of Sam's, for "two chats for one user". The switch is on for everyone
// unless the test passes its own.
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { setApnsRegistration } from '../src/db.js'

export const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms))
export const post = (body) => ({ method: 'POST', body })

// A stub APNs client recording every send.
export function stubApns() {
  const calls = []
  return { calls, send(opts) { calls.push(opts); return Promise.resolve({ status: 200, reason: null }) } }
}

export async function befriend(w, a, b) {
  const r = await w[`${a}Phone`]('/contacts', post({ user: b }))
  assert.equal(r.status, 201, JSON.stringify(r.json))
  const theirs = (await w[`${b}Phone`]('/contacts')).json.contacts.find((c) => c.address === a)
  assert.ok(theirs, `no contact row for ${a} on ${b}'s side`)
  assert.equal((await w[`${b}Phone`](`/contacts/${theirs.id}/answer`, post({ decision: 'approve' }))).status, 200)
}

export async function world(t, { peopleChat = 'on', priyaBox = false, sockets = true, bridgeFeatures = {}, ...opts } = {}) {
  const apns = stubApns()
  const s = await startTestServer({ peopleChat, apnsClient: apns, ...opts })
  t.after(() => s.close())
  const sam = await createUser(s.db, 'sam', 'pw')
  const priya = await createUser(s.db, 'priya', 'pw')
  const carol = await createUser(s.db, 'carol', 'pw')
  const samBox = createAgent(s.db, sam.id, 'box-a')
  const samOther = createAgent(s.db, sam.id, 'box-b')
  const priyaBoxDev = priyaBox ? createAgent(s.db, priya.id, 'box-p') : null
  upsertConversation(s.db, { id: 'coord', ownerUserId: sam.id, title: 'Coordinator', agentDeviceId: samBox.deviceId })
  upsertConversation(s.db, { id: 'work', ownerUserId: sam.id, title: 'Work', agentDeviceId: samOther.deviceId })
  const login = async (name) => (await s.http('/login', { method: 'POST', body: { username: name, password: 'pw', device_name: `${name}-phone` } })).json
  const phones = { sam: await login('sam'), priya: await login('priya'), carol: await login('carol') }
  for (const [name, p] of Object.entries(phones)) setApnsRegistration(s.db, p.device_id, { apnsToken: `${name}-apns`, apnsEnv: 'prod' })
  const http = (token) => (path, o = {}) => s.http(path, { token, ...o })
  const w = {
    s, sam, priya, carol, apns,
    samBox, samOther, priyaBoxDev,
    samPhone: http(phones.sam.token), priyaPhone: http(phones.priya.token), carolPhone: http(phones.carol.token),
    samBoxHttp: http(samBox.token), samOtherHttp: http(samOther.token),
    tokens: { sam: phones.sam.token, priya: phones.priya.token, carol: phones.carol.token },
    phoneIds: { sam: phones.sam.device_id, priya: phones.priya.device_id, carol: phones.carol.device_id },
    ws: {},
  }
  assert.equal((await w.samPhone('/coordinator', { method: 'PUT', body: { convo_id: 'coord' } })).status, 200)
  await befriend(w, 'sam', 'priya')
  await befriend(w, 'sam', 'carol')
  // The contact requests' own pushes are not what a test counts.
  apns.calls.length = 0
  if (sockets) {
    for (const [k, token] of Object.entries({ sam: phones.sam.token, priya: phones.priya.token, samBox: samBox.token, samOther: samOther.token })) {
      w.ws[k] = await makeWsClient(s.base, { token, cursor: null, hello: bridgeFeatures[k] ? { features: bridgeFeatures[k] } : {} })
      await w.ws[k].waitFor((f) => f.op === 'hello_ok')
    }
    t.after(() => { for (const c of Object.values(w.ws)) { try { c.close() } catch { /* closed */ } } })
  }
  return w
}

// The events of one conversation, oldest first, as the owner's app reads them.
export async function events(w, who, convoId) {
  const r = await w[`${who}Phone`](`/convo/${convoId}/messages?limit=200`)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  return r.json.events
}

export const texts = (evs) => evs.filter((e) => e.type === 'text').map((e) => e.payload.body)

// Send a client message over the person's own socket and wait for its echo
// (or the error frame).
export async function say(w, who, convoId, payload, { type = 'text', ...extra } = {}) {
  const sock = w.ws[who]
  const localId = `l${Math.random().toString(36).slice(2, 10)}`
  const before = sock.frames.length
  sock.send({ op: 'send', convo_id: convoId, type, payload, local_id: localId, ...extra })
  return sock.waitFor((f) => sock.frames.indexOf(f) >= before && ((f.kind === 'journal' && f.convo_id === convoId && f.sender === `user:${who}` && f.type === type)
    || (f.kind === 'control' && f.op === 'error')))
}

export async function start(w, who = 'sam', contact = 'priya', body) {
  const r = await w[`${who}Phone`]('/people-chats', post({ contact, ...(body !== undefined ? { body } : {}) }))
  return r
}

export async function chatOf(w, who, id) {
  const r = await w[`${who}Phone`](`/people-chats/${id}`)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  return r.json.people_chat
}

// The other person's half of a chat, from their list.
export async function peerHalf(w, who) {
  const r = await w[`${who}Phone`]('/people-chats')
  assert.equal(r.status, 200)
  return r.json.people_chats
}
