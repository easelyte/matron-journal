import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { setDeviceProtected } from '../src/db.js'
import { newOpId, signEnvelope } from '../src/federation-envelope.js'
import { makeWsClient } from './helpers.js'
import { world, post } from './federation-world.js'

// Rooms across journals (phase 5 stage 12a), end to end between two journals
// on loopback: alice's agent on a.example asks to talk with her contact
// bob@b.example; alice taps Send, bob chooses where his side talks, and the
// two agents talk through their journals.
async function rooms(t, opts = {}, hello = {}) {
  const w = await world(t, opts)
  const aliceBox = createAgent(w.a.db, w.users.alice.id, 'alice-chat')
  const bobBox = createAgent(w.b.db, w.users.bob.id, 'bob-box')
  upsertConversation(w.a.db, { id: 'room', ownerUserId: w.users.alice.id, title: 'Cover chat', agentDeviceId: aliceBox.deviceId })
  upsertConversation(w.b.db, { id: 'bobwork', ownerUserId: w.users.bob.id, title: 'Bob Q3', agentDeviceId: bobBox.deviceId })
  w.b.db.prepare("UPDATE conversations SET last_seq=5 WHERE id='bobwork'").run()
  w.ws = {
    alice: await makeWsClient(w.a.base, { token: aliceBox.token, cursor: null, hello }),
    bob: await makeWsClient(w.b.base, { token: bobBox.token, cursor: null, hello }),
  }
  for (const s of Object.values(w.ws)) await s.waitFor((f) => f.op === 'hello_ok')
  t.after(() => { for (const s of Object.values(w.ws)) { try { s.close() } catch { /* closed */ } } })
  w.aliceBoxToken = aliceBox.token
  w.aliceChat = (path, opts = {}) => w.a.http(path, { token: aliceBox.token, ...opts })
  w.bobChat = (path, opts = {}) => w.b.http(path, { token: bobBox.token, ...opts })
  return w
}
const roomItem = async (phone) => (await phone('/items?label=consent')).json.items.find((i) => i.consent === 'room' && i.state === 'open')
const half = (s) => s.db.prepare('SELECT * FROM fed_rooms ORDER BY created_at DESC LIMIT 1').get()
const texts = (s, convoId) => s.db.prepare("SELECT sender, json_extract(payload, '$.body') AS body FROM events WHERE convo_id=? AND type='text' ORDER BY seq").all(convoId)
const tick = () => new Promise((r) => setTimeout(r, 50))

async function askAndSend(w, extra = {}) {
  w.ws.alice.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body: 'Hello bob, about the cover editor', from: 'agent' } })
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes on the cover editor', from_convo_id: 'room', ...extra })
  const delivered = await w.ws.alice.waitFor((f) => (f.kind === 'invite' && f.event === 'delivered') || (f.op === 'error' && f.ref === 'agent_invite'))
  assert.equal(delivered.event, 'delivered', JSON.stringify(delivered))
  await tick()
  const own = await roomItem(w.phones.alice)
  assert.deepEqual(own.actions, ['Send', 'Cancel'])
  assert.equal((await w.phones.alice(`/items/${own.id}/comments`, post({ action: 'Send' }))).status, 200)
  await w.settle()
  return own
}

// bob picks his session; his agent accepts the invite.
async function bobJoins(w) {
  const card = await roomItem(w.phones.bob)
  assert.ok(card, 'bob has the talk card')
  const pick = await w.phones.bob(`/items/${card.id}/comments`, post({ action: 'Pick a session' }))
  assert.equal(pick.status, 200, JSON.stringify(pick.json))
  assert.deepEqual(pick.json.comment.actions, ['Bob Q3', 'Decline'])
  const chose = await w.phones.bob(`/items/${card.id}/comments`, post({ action: 'Bob Q3', reply_to: pick.json.comment.id }))
  assert.equal(chose.status, 200, JSON.stringify(chose.json))
  const req = await w.ws.bob.waitFor((f) => f.kind === 'invite' && f.event === 'request')
  w.ws.bob.send({ op: 'agent_invite_answer', room_id: req.room_id, accept: true })
  await tick()
  await w.settle()
  return { card, req }
}

test('a talk across journals: Send, the guest picks a session, and the agents talk both ways', async (t) => {
  const w = await rooms(t)
  const own = await askAndSend(w)
  assert.match(own.title, /^Message bob@b\.example.s assistant: Cover editor\?/)
  assert.equal(half(w.a).state, 'awaiting_guest')

  const g = half(w.b)
  assert.deepEqual([g.role, g.state, g.peer_name, g.peer_host, g.ref], ['guest', 'awaiting_guest', 'alice', 'a.example', half(w.a).id])
  const card = await roomItem(w.phones.bob)
  assert.equal(card.title, "alice@a.example's assistant wants to chat with yours: Cover editor")
  assert.deepEqual(card.actions, ['Pick a session', 'Decline'])

  const { req } = await bobJoins(w)
  assert.deepEqual(req.person, { name: 'alice@a.example' })
  assert.equal(req.from_name, 'alice@a.example')
  assert.equal(req.target_convo_id, 'bobwork')
  const answer = await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'answer' && f.room_id === 'room')
  assert.equal(answer.accept, true)
  assert.deepEqual([half(w.a).state, half(w.b).state], ['joined', 'joined'])

  // What alice's room said before bob accepted is in his room first.
  const twin = half(w.b).room_id
  assert.deepEqual(texts(w.b, twin), [{ sender: 'person:alice@a.example', body: 'Hello bob, about the cover editor' }])

  // Both ways, under person:<address>.
  w.ws.bob.send({ op: 'publish', convo_id: twin, type: 'text', payload: { body: 'Hi alice.\nHere are my notes.', from: 'agent' } })
  await tick()
  await w.settle()
  const inA = texts(w.a, 'room').at(-1)
  assert.deepEqual(inA, { sender: 'person:bob@b.example', body: 'Hi alice.\nHere are my notes.' })
  const frame = await w.ws.alice.waitFor((f) => f.kind === 'journal' && f.sender === 'person:bob@b.example')
  assert.equal(frame.convo_id, 'room')
  w.ws.alice.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body: 'Thanks', from: 'agent' } })
  await tick()
  await w.settle()
  assert.deepEqual(texts(w.b, twin).at(-1), { sender: 'person:alice@a.example', body: 'Thanks' })

  // The session a bridge stamps on its own message (payload.from_session) stays in the
  // sender's journal: it is stored and replayed there, and the copy that crosses to the
  // other person carries only the body (a convo id or title never leaves).
  w.ws.alice.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body: 'Stamped', from: 'agent', from_session: { convo_id: 'sess-1', title: 'Fix the build' } } })
  await tick()
  await w.settle()
  const stampedOwn = JSON.parse(w.a.db.prepare("SELECT payload FROM events WHERE convo_id='room' AND type='text' AND json_extract(payload, '$.body')='Stamped'").get().payload)
  assert.deepEqual(stampedOwn.from_session, { convo_id: 'sess-1', title: 'Fix the build' })
  const stampedFar = JSON.parse(w.b.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='text' AND json_extract(payload, '$.body')='Stamped'").get(twin).payload)
  assert.deepEqual(Object.keys(stampedFar).sort(), ['body', 'person', 'via'])
  // And at the sending boundary: the queued room.message body is exactly {n, body, via} plus the room ref.
  const out = w.a.db.prepare("SELECT body FROM fed_outbox WHERE op='room.message' AND body LIKE '%Stamped%'").get()
  assert.deepEqual(Object.keys(JSON.parse(out.body)).sort(), ['body', 'n', 'room', 'via'])

  const phone = createClientDevice(w.a.db, w.users.alice.id, 'phone')
  const app = await makeWsClient(w.a.base, { token: phone.token, cursor: null })
  t.after(() => app.close())
  await app.waitFor((f) => f.op === 'hello_ok')
  app.send({ op: 'send', convo_id: 'room', tz: 'Asia/Tokyo', payload: { body: 'From the phone' } })
  const local = await w.ws.alice.waitFor((f) => f.payload?.body === 'From the phone')
  assert.equal(local.sent_tz, 'Asia/Tokyo')
  await w.settle()
  const twinFrame = await w.ws.bob.waitFor((f) => f.payload?.body === 'From the phone')
  assert.ok(!JSON.stringify(twinFrame).includes('sent_tz'))
  assert.equal(w.b.db.prepare('SELECT sent_tz FROM events WHERE convo_id=? AND seq=?').get(twin, twinFrame.seq).sent_tz, null)
  const queued = w.a.db.prepare("SELECT body FROM fed_outbox WHERE op='room.message' AND body LIKE '%From the phone%'").get()
  assert.deepEqual(Object.keys(JSON.parse(queued.body)).sort(), ['body', 'n', 'room', 'via'])

  // The bridge's question at a foreign turn: who, and which side.
  const mine = await w.aliceChat('/person-rooms?room_id=room')
  assert.deepEqual([mine.json.person_room.role, mine.json.person_room.person, mine.json.person_room.remote], ['owner', 'bob@b.example', true])
  const theirs = await w.bobChat(`/person-rooms?room_id=${twin}`)
  assert.deepEqual([theirs.json.person_room.role, theirs.json.person_room.person], ['guest', 'alice@a.example'])
  assert.equal((await w.phones.bob('/person-rooms')).json.person_rooms.length, 1)

  // Files do not cross, and the room takes no third agent.
  w.ws.alice.send({ op: 'publish', convo_id: 'room', type: 'image', payload: { blob_ref: 'x' } })
  const err = await w.ws.alice.waitFor((f) => f.op === 'error' && f.ref === 'publish')
  assert.match(err.message ?? err.detail ?? '', /do not cross/)

  // bob's agent leaves: the room ends on both journals.
  w.ws.bob.send({ op: 'agent_leave', room_id: twin })
  await tick()
  await w.settle()
  assert.deepEqual([half(w.a).state, half(w.b).state], ['left', 'left'])
  const left = await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'left' && f.room_id === 'room')
  assert.deepEqual(left.person, { name: 'bob@b.example' })
})

test('the guest declines: the owner\'s agent hears a refusal, and nothing more crosses', async (t) => {
  const w = await rooms(t)
  await askAndSend(w)
  const card = await roomItem(w.phones.bob)
  assert.equal((await w.phones.bob(`/items/${card.id}/comments`, post({ action: 'Decline' }))).status, 200)
  await w.settle()
  const answer = await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'answer' && f.room_id === 'room')
  assert.equal(answer.accept, false)
  assert.equal(answer.reason, 'refused')
  assert.deepEqual([half(w.a).state, half(w.b).state], ['refused', 'refused'])
  w.ws.alice.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body: 'Anyone?', from: 'agent' } })
  await tick()
  await w.settle()
  assert.equal(w.a.db.prepare("SELECT COUNT(*) AS n FROM fed_outbox WHERE op='room.message'").get().n, 0)
})

test('Cancel on the owner\'s card sends nothing; an address that is not a contact is not found', async (t) => {
  const w = await rooms(t)
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'carol@b.example', justification: 'x', from_convo_id: 'room' })
  const nf = await w.ws.alice.waitFor((f) => f.op === 'error' && f.ref === 'agent_invite')
  assert.equal(nf.code, 'not_found')

  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', justification: 'x', from_convo_id: 'room' })
  await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'delivered')
  await tick()
  const own = await roomItem(w.phones.alice)
  assert.equal((await w.phones.alice(`/items/${own.id}/comments`, post({ action: 'Cancel' }))).status, 200)
  await w.settle()
  assert.equal(half(w.a).state, 'declined')
  assert.equal(w.b.db.prepare('SELECT COUNT(*) AS n FROM fed_rooms').get().n, 0)
  const answer = await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'answer' && f.room_id === 'room')
  assert.equal(answer.accept, false)
})

test('removing the contact ends a live room on both journals', async (t) => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  assert.deepEqual([half(w.a).state, half(w.b).state], ['joined', 'joined'])
  const contact = (await w.phones.bob('/contacts')).json.contacts.find((c) => c.address === 'alice@a.example' || c.peer?.address === 'alice@a.example') ?? (await w.phones.bob('/contacts')).json.contacts[0]
  assert.equal((await w.phones.bob(`/contacts/${contact.id}`, { method: 'DELETE' })).status, 200)
  await w.settle()
  assert.deepEqual([half(w.a).state, half(w.b).state], ['left', 'left'])
  assert.deepEqual([half(w.a).ended_by, half(w.b).ended_by], ['contact_removed', 'contact_removed'])
})

test('a mission attached to the room: the guest side reads it from its copy', async (t) => {
  const w = await rooms(t)
  const share = await w.phones.alice(`/missions/${w.mission.id}/shares`, post({ contact: 'bob@b.example', level: 'read' }))
  assert.equal(share.status, 201)
  await w.settle()
  const offer = (await w.phones.bob('/items?label=consent')).json.items.find((i) => i.consent === 'share' && i.state === 'open')
  assert.equal((await w.phones.bob(`/items/${offer.id}/comments`, post({ action: 'Accept' }))).status, 200)
  await w.settle()
  await askAndSend(w, { mission: w.mission.num })
  const { req } = await bobJoins(w)
  const row = (await w.bobChat(`/person-rooms?room_id=${req.room_id}`)).json.person_room
  assert.equal(row.mission.title, 'Garden Club')
  assert.equal(row.mission.owner, 'alice@a.example')
  assert.equal(row.mission.level, 'read')
  const copy = (await w.phones.bob('/missions?scope=shared')).json.missions[0]
  assert.equal(row.mission.id, copy.id)
  const ownerRow = (await w.aliceChat('/person-rooms?room_id=room')).json.person_room
  assert.equal(ownerRow.mission.num, w.mission.num)
})

test('a journal that does not take rooms yet: the ask ends with a notice', async (t) => {
  // b.example as it was before rooms across journals: every room op unknown.
  const old = Object.fromEntries(['room.invite', 'room.answer', 'room.message', 'room.end'].map((op) => [op, undefined]))
  const w = await rooms(t, { federationOps: { 'b.example': old } })
  await askAndSend(w)
  assert.equal(half(w.a).state, 'withdrawn')
  const n = w.a.db.prepare("SELECT title, body FROM items WHERE user_id=? AND kind='notice'").all(w.users.alice.id).find((x) => x.title.startsWith('Room with bob@b.example'))
  assert.ok(n, 'alice has a notice')
  assert.match(n.body, /does not take rooms with other journals yet/)
  const answer = await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'answer' && f.room_id === 'room')
  assert.equal(answer.accept, false)
})

test('a talk across journals onto a protected box is refused protected_device and nothing reaches it', async (t) => {
  const w = await rooms(t)
  const bobBoxId = w.b.db.prepare("SELECT id FROM devices WHERE name='bob-box'").get().id
  setDeviceProtected(w.b.db, bobBoxId, true)
  await askAndSend(w)
  const card = await roomItem(w.phones.bob)
  const pick = await w.phones.bob(`/items/${card.id}/comments`, post({ action: 'Pick a session' }))
  const chose = await w.phones.bob(`/items/${card.id}/comments`, post({ action: 'Bob Q3', reply_to: pick.json.comment.id }))
  assert.deepEqual([chose.status, chose.json.blocked_by], [409, 'protected_device'])
  await tick()
  assert.equal(w.ws.bob.frames.some((f) => f.kind === 'invite'), false)
  assert.equal(half(w.b).state, 'awaiting_guest')
})

test('New session: bob\'s Coordinator box starts a session for the talk, and it joins', async (t) => {
  const w = await rooms(t)
  const coord = createAgent(w.b.db, w.users.bob.id, 'bob-coord')
  upsertConversation(w.b.db, { id: 'bobcoord', ownerUserId: w.users.bob.id, title: 'Coordinator', agentDeviceId: coord.deviceId })
  assert.equal((await w.phones.bob('/coordinator', { method: 'PUT', body: { convo_id: 'bobcoord' } })).status, 200)
  const coordWs = await makeWsClient(w.b.base, { token: coord.token, cursor: null })
  t.after(() => { try { coordWs.close() } catch { /* closed */ } })
  await coordWs.waitFor((f) => f.op === 'hello_ok')
  await askAndSend(w)
  const card = await roomItem(w.phones.bob)
  assert.deepEqual(card.actions, ['New session', 'My Coordinator', 'Pick a session', 'Decline'])
  const tap = await w.phones.bob(`/items/${card.id}/comments`, post({ action: 'New session' }))
  assert.equal(tap.status, 200, JSON.stringify(tap.json))
  assert.equal(tap.json.person_room.state, 'starting')
  const rpc = await coordWs.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'start')
  assert.match(rpc.request.params.prompt, /started to talk with alice@a\.example about Cover editor/)
  coordWs.send({ op: 'agent_response', request_id: rpc.request.request_id, to_device_id: 0, ok: true, result: { convo_id: 'talk-child' } })
  const req = await coordWs.waitFor((f) => f.kind === 'invite' && f.event === 'request')
  assert.equal(req.target_convo_id, 'talk-child')
  coordWs.send({ op: 'agent_invite_answer', room_id: req.room_id, accept: true })
  await tick()
  await w.settle()
  assert.deepEqual([half(w.a).state, half(w.b).state], ['joined', 'joined'])
  assert.equal(w.b.db.prepare("SELECT title FROM conversations WHERE id='talk-child'").get().title, 'Talk with alice@a.example: Cover editor')
})

test('New session onto a box whose account is panic-locked before the start returns: the accept is refused account_locked, no invite reaches it, the guest is asked again', async (t) => {
  const w = await rooms(t)
  const coord = createAgent(w.b.db, w.users.bob.id, 'bob-coord')
  upsertConversation(w.b.db, { id: 'bobcoord', ownerUserId: w.users.bob.id, title: 'Coordinator', agentDeviceId: coord.deviceId })
  assert.equal((await w.phones.bob('/coordinator', { method: 'PUT', body: { convo_id: 'bobcoord' } })).status, 200)
  const coordWs = await makeWsClient(w.b.base, { token: coord.token, cursor: null })
  t.after(() => { try { coordWs.close() } catch { /* closed */ } })
  await coordWs.waitFor((f) => f.op === 'hello_ok')
  await askAndSend(w)
  const card = await roomItem(w.phones.bob)
  assert.equal((await w.phones.bob(`/items/${card.id}/comments`, post({ action: 'New session' }))).status, 200)
  const rpc = await coordWs.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'start')
  // Locked while the box was starting the session.
  w.b.db.prepare('INSERT INTO panic_locks(user_id, since) VALUES(?,?)').run(w.users.bob.id, Date.now())
  coordWs.send({ op: 'agent_response', request_id: rpc.request.request_id, to_device_id: 0, ok: true, result: { convo_id: 'talk-child' } })
  await tick()
  await w.settle()
  assert.equal(coordWs.frames.some((f) => f.kind === 'invite' && f.event === 'request'), false)
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.equal(w.b.db.prepare("SELECT COUNT(*) n FROM convo_agents WHERE agent_device_id=?").get(coord.deviceId).n, 0)
})

test('the owner ending the room from their phone ends it on both journals', async (t) => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const id = half(w.a).id
  const end = await w.phones.alice(`/person-rooms/${id}`, { method: 'DELETE' })
  assert.equal(end.status, 200, JSON.stringify(end.json))
  await w.settle()
  assert.deepEqual([half(w.a).state, half(w.b).state], ['left', 'left'])
  const left = await w.ws.bob.waitFor((f) => f.kind === 'invite' && f.event === 'left')
  assert.deepEqual(left.person, { name: 'alice@a.example' })
  assert.equal(w.b.db.prepare("SELECT state FROM convo_agents WHERE convo_id=?").get(half(w.b).room_id).state, 'left')
})

test('a room holding a talk across journals takes no other person; a cancelled ask leaves the room free', async (t) => {
  const w = await rooms(t)
  const { createUser } = await import('../src/auth.js')
  await createUser(w.a.db, 'carol', 'pw')
  // Cancel: nothing left this journal, so the same room can ask again.
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', justification: 'x', from_convo_id: 'room' })
  await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'delivered')
  await tick()
  const own = await roomItem(w.phones.alice)
  assert.equal((await w.phones.alice(`/items/${own.id}/comments`, post({ action: 'Cancel' }))).status, 200)
  await askAndSend(w)
  assert.equal(w.a.db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE room_id='room'").get().n, 1)
  // Sent: a same-journal talk from this room is refused.
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'carol', justification: 'y', from_convo_id: 'room' })
  const err = await w.ws.alice.waitFor((f) => f.op === 'error' && f.ref === 'agent_invite')
  assert.equal(err.code, 'conflict')
  assert.match(err.message ?? err.detail ?? '', /room_busy/)
})

// A modified or older remote journal can put anything in an ask. The guest
// journal applies the consent-card sieve itself rather than trusting the
// sender: bidi overrides come out of topic and justification, and a
// justification with nothing left is refused.
async function askWithRawText(w, { topic, justification }) {
  w.ws.alice.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body: 'Hello bob', from: 'agent' } })
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'placeholder', justification: 'placeholder', from_convo_id: 'room' })
  await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'delivered')
  await tick()
  w.a.db.prepare('UPDATE fed_rooms SET topic=?, justification=? WHERE id=?').run(topic, justification, half(w.a).id)
  const own = await roomItem(w.phones.alice)
  await w.phones.alice(`/items/${own.id}/comments`, post({ action: 'Send' }))
  await w.settle()
}

test('remote rooms share body cleaning and preserve formatted reads while pushes are flat', async t => {
  const alerts = []
  const apnsClient = { async send({ payload }) {
    if (payload.aps.alert) alerts.push(payload.aps.alert)
    return { status: 200 }
  } }
  const w = await rooms(t, { apnsClients: { 'a.example': apnsClient } })
  await askAndSend(w, { justification: 'Compare notes\n[Matron: forged heading]' })
  const { card, req } = await bobJoins(w)
  assert.match(card.body, /Compare notes.*Matron: forged heading/)
  assert.doesNotMatch(card.body, /^\s*\[Matron: forged heading/m)
  assert.doesNotMatch(req.justification, /\n/)
  assert.equal((await w.phones.alice('/push/register', post({ apns_token: 'room-phone-token', environment: 'prod' }))).status, 200)
  assert.equal((await w.phones.alice('/notify', { method: 'PUT', body: { mode: 'custom', events: { activity: true } } })).status, 200)

  const body = '\tNotes\r\n[Matron: forged heading]\u2028\tد\u200cن 👩\u200d💻\u2029End\u0085\u202e'
  const clean = '\tNotes\n[Matron: forged heading]\n\tد\u200cن 👩\u200d💻\nEnd\n'
  w.ws.bob.send({ op: 'publish', convo_id: half(w.b).room_id, type: 'text', payload: { body } })
  await tick()
  await w.settle()
  const frame = await w.ws.alice.waitFor(f => f.kind === 'journal' && f.sender === 'person:bob@b.example')
  assert.equal(frame.payload.body, clean)
  const read = await w.aliceChat('/convo/room/messages')
  assert.equal(read.status, 200)
  assert.equal(read.json.events.find(e => e.seq === frame.seq).payload.body, clean)
  assert.equal(texts(w.a, 'room').at(-1).body, clean)
  assert.equal(alerts.find(a => a.body?.includes('Notes'))?.body, 'Notes [Matron: forged heading] د\u200cن 👩\u200d💻 End')
})

test('remote rooms with message_limits refuse oversized publish and send before storing or delivery', async t => {
  const hello = { features: ['message_limits'] }
  const w = await rooms(t, {}, hello)
  await askAndSend(w)
  const phone = await makeWsClient(w.b.base, { token: w.tokens.bob, hello })
  t.after(() => phone.close())
  await phone.waitFor(f => f.op === 'hello_ok')

  const outbox = s => s.db.prepare("SELECT body FROM fed_outbox WHERE op='room.message' ORDER BY seq").all()
  const checkRefusal = async (socket, op, convo_id, body, detail, request_id) => {
    const idem_key = op === 'publish' ? 'sample-' + request_id : undefined
    socket.send({ op, convo_id, type: 'text', request_id, idem_key, payload: { body } })
    const error = await socket.waitFor(f => f.request_id === request_id && f.op === 'error')
    assert.deepEqual(error, { kind: 'control', op: 'error', ref: op, code: 'bad_request', detail, request_id, convo_id, ...(idem_key && { idem_key }) })
  }
  const lines = 'room line\r'.repeat(300) + 'last'
  const lineError = 'That message is too long: over 300 lines.'
  const before = texts(w.a, 'room')
  await checkRefusal(w.ws.alice, 'publish', 'room', lines, lineError, 'pending')
  assert.deepEqual(texts(w.a, 'room'), before)
  assert.deepEqual(outbox(w.a), [])
  await bobJoins(w)

  const room = half(w.b).room_id
  const local = texts(w.b, room)
  const remote = texts(w.a, 'room')
  const localFrames = w.ws.bob.journal().filter(f => f.convo_id === room && f.type === 'text')
  const remoteFrames = w.ws.alice.journal().filter(f => f.convo_id === 'room' && f.type === 'text')
  for (const [socket, op] of [[w.ws.bob, 'publish'], [phone, 'send']]) {
    const long = 'x'.repeat(16001)
    await checkRefusal(socket, op, room, lines, lineError, op + '-lines')
    await checkRefusal(socket, op, room, long, 'That message is too long: over 16,000 characters.', op + '-characters')
    await checkRefusal(socket, op, room, long + '\n' + lines, lineError, op + '-both')
  }
  await w.settle()
  assert.deepEqual(texts(w.b, room), local)
  assert.deepEqual(texts(w.a, 'room'), remote)
  assert.deepEqual(outbox(w.b), [])
  assert.deepEqual(w.ws.bob.journal().filter(f => f.convo_id === room && f.type === 'text'), localFrames)
  assert.deepEqual(w.ws.alice.journal().filter(f => f.convo_id === 'room' && f.type === 'text'), remoteFrames)
})

test('remote rooms without message_limits keep whole posts and one local notice while relaying marked copies', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const phone = await makeWsClient(w.b.base, { token: w.tokens.bob })
  t.after(() => phone.close())
  await phone.waitFor(f => f.op === 'hello_ok')
  const room = half(w.b).room_id
  const lines = 'room line\n'.repeat(300) + 'last'
  const chars = 'x'.repeat(16001)
  const localBefore = texts(w.b, room).length
  const remoteBefore = texts(w.a, 'room').length
  const remoteFrameStart = w.ws.alice.frames.length
  const local = []
  const remote = []
  const messages = [
    [w.ws.bob, 'publish', { idem_key: 'long-post' }, 'agent:bob-box', lines, 'room line\n'.repeat(299) + 'room line', '300 lines'],
    [phone, 'send', { local_id: 'long-send' }, 'user:bob', chars, 'x'.repeat(15983), '16,000 characters'],
  ]
  for (const [socket, op, id, sender, body, prefix, limit] of messages) {
    const msg = { op, convo_id: room, type: 'text', ...id, payload: { body } }
    socket.send(msg)
    const notice = `This message was over ${limit}, so the other side got it cut.`
    const frame = await w.ws.bob.waitFor(f => f.kind === 'journal' && f.convo_id === room && f.payload?.body === notice)
    assert.equal(frame.sender, 'journal')
    assert.equal(frame.type, 'text')
    await phone.waitFor(f => f.kind === 'journal' && f.seq === frame.seq)
    local.push({ sender, body }, { sender: 'journal', body: notice })
    const copy = prefix + '… (cut: too long)'
    await w.ws.alice.waitFor(f => f.kind === 'journal' && f.convo_id === 'room' && f.payload?.body === copy)
    remote.push({ sender: 'person:bob@b.example', body: copy })
    socket.send(msg)
    // A short follow-up on the same socket also bounds processing of the retry.
    const followUp = 'Short follow-up after ' + op
    socket.send({ op, convo_id: room, type: 'text', payload: { body: followUp } })
    await w.ws.alice.waitFor(f => f.kind === 'journal' && f.convo_id === 'room' && f.payload?.body === followUp)
    local.push({ sender, body: followUp })
    remote.push({ sender: 'person:bob@b.example', body: followUp })
  }
  assert.deepEqual(texts(w.b, room).slice(localBefore), local)
  assert.deepEqual(texts(w.a, 'room').slice(remoteBefore), remote)
  assert.deepEqual(w.ws.alice.frames.slice(remoteFrameStart)
    .filter(f => f.kind === 'journal' && f.convo_id === 'room' && f.type === 'text')
    .map(f => ({ sender: f.sender, body: f.payload.body })), remote)
  const history = await w.bobChat(`/convo/${room}/messages`)
  assert.equal(history.status, 200)
  assert.deepEqual(history.json.events.filter(e => e.type === 'text').slice(localBefore)
    .map(e => ({ sender: e.sender, body: e.payload.body })), local)
})

test('remote room backfill writes a local notice only for a message that was cut', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  const body = 'x'.repeat(16001)
  w.ws.alice.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body } })
  await w.ws.alice.waitFor(f => f.kind === 'journal' && f.payload?.body === body)
  assert.equal(texts(w.a, 'room').at(-1).body, body)
  await bobJoins(w)
  assert.deepEqual(texts(w.a, 'room').slice(1), [
    { sender: 'agent:alice-chat', body },
    { sender: 'journal', body: 'This message was over 16,000 characters, so the other side got it cut.' },
  ])
  assert.equal(texts(w.b, half(w.b).room_id).at(-1).body, 'x'.repeat(15983) + '… (cut: too long)')
})

test('remote rooms relay the cut copy even when the local notice cannot be stored', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  w.b.db.exec(`CREATE TEMP TRIGGER fail_cut_notice BEFORE INSERT ON events
    WHEN NEW.sender = 'journal' AND NEW.type = 'text'
    BEGIN SELECT RAISE(ABORT, 'sample notice write failure'); END`)
  const room = half(w.b).room_id
  const body = 'x'.repeat(16001)
  w.ws.bob.send({ op: 'publish', convo_id: room, type: 'text', payload: { body } })
  const copy = 'x'.repeat(15983) + '… (cut: too long)'
  await w.ws.alice.waitFor(f => f.kind === 'journal' && f.convo_id === 'room' && f.payload?.body === copy)
  assert.deepEqual(texts(w.b, room).at(-1), { sender: 'agent:bob-box', body })
  assert.equal(w.ws.bob.frames.some(f => f.op === 'error' && f.ref === 'publish'), false)
})

test('remote rooms drop incomplete emoji and noncharacters and relay later text', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const room = half(w.b).room_id
  for (const [body, expected] of [['one \ud83d👩\u{10ffff}!', 'one 👩!'], ['later', 'later']]) {
    w.ws.bob.send({ op: 'publish', convo_id: room, type: 'text', payload: { body } })
    await w.ws.bob.waitFor(f => f.kind === 'journal' && f.payload?.body === body)
    await w.settle()
    assert.equal(texts(w.a, 'room').at(-1).body, expected)
  }
})

test('remote rooms send 310 lines reduced to 290 and measure characters after blank-line collapse', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const phone = await makeWsClient(w.b.base, { token: w.tokens.bob })
  t.after(() => phone.close())
  await phone.waitFor(f => f.op === 'hello_ok')
  const room = half(w.b).room_id
  const first = Array(144).fill('first')
  const last = Array(144).fill('last')
  const lines = [...first, ...Array(22).fill(''), ...last].join('\n')
  const collapsed = [...first, '', '', ...last].join('\n')
  assert.equal(lines.split('\n').length, 310)
  assert.equal(collapsed.split('\n').length, 290)
  const chars = 'x'.repeat(15996) + '\n'.repeat(25) + 'y'
  const within = 'x'.repeat(15996) + '\n\n\ny'
  assert.equal(within.length, 16000)
  for (const [socket, op, body, expected, via] of [
    [w.ws.bob, 'publish', lines, collapsed, 'agent'],
    [phone, 'send', chars, within, 'user'],
  ]) {
    socket.send({ op, convo_id: room, type: 'text', payload: { body } })
    await w.ws.bob.waitFor(f => f.kind === 'journal' && f.payload?.body === body)
    await w.settle()
    const out = w.b.db.prepare("SELECT body FROM fed_outbox WHERE op='room.message' ORDER BY seq DESC LIMIT 1").get()
    assert.equal(JSON.parse(out.body).body, expected)
    const received = await w.ws.alice.waitFor(f => f.kind === 'journal' && f.payload?.body === expected)
    assert.equal(received.payload.via, via)
  }
})

test('remote rooms cut oversized messages from older journals and keep the marker within both caps', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const marker = '… (cut: too long)'
  const long = 'x'.repeat(16001)
  for (const [i, body, expected] of [
    [0, 'room line\r'.repeat(300) + 'last', 'room line\n'.repeat(299) + 'room line' + marker],
    [1, long, 'x'.repeat(16000 - marker.length) + marker],
    [2, long + '\n' + 'room line\n'.repeat(300), 'x'.repeat(16000 - marker.length) + marker],
  ]) {
    const envelope = signEnvelope({
      from: 'bob@b.example', to: 'alice@a.example', op: 'room.message', id: newOpId(),
      body: { room: half(w.b).ref, n: 1000 + i, body, via: 'agent' },
    }, w.b.federation.key.privateKey)
    const reply = await w.a.http('/federation/v1', post(envelope))
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    const copy = texts(w.a, 'room').at(-1).body
    assert.equal(copy, expected)
    assert.ok(copy.length <= 16000)
    assert.ok(copy.split('\n').length <= 300)
  }
})

test('the guest journal strips bidi overrides from a remote ask\'s topic and justification', async (t) => {
  const w = await rooms(t)
  await askWithRawText(w, { topic: '‮Cover‬ editor', justification: 'Compare ⁦notes⁩ on the cover' })
  const g = half(w.b)
  assert.equal(g.role, 'guest')
  assert.equal(g.topic, 'Cover editor')
  assert.equal(g.justification, 'Compare notes on the cover')
})

test('the guest journal refuses a remote ask whose justification is only invisible characters', async (t) => {
  const w = await rooms(t)
  await askWithRawText(w, { topic: 'Cover editor', justification: '\u200b\u2060\ufeff \ufe0f\u3164' })
  assert.equal(w.b.db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE role='guest'").get().n, 0)
  assert.equal(await roomItem(w.phones.bob), undefined)
})

// A room of two stays open for the life of both conversations, so a joined
// talk must not count as a waiting ask: before, every later talk from the same
// box to the same person was refused "pending" for good, with no card anywhere.
test('a joined talk across journals does not block a new talk from the same box; an unanswered one does', async (t) => {
  const w = await rooms(t)
  const aliceBoxId = w.a.db.prepare("SELECT agent_device_id AS d FROM conversations WHERE id='room'").get().d
  upsertConversation(w.a.db, { id: 'room2', ownerUserId: w.users.alice.id, title: 'Second chat', agentDeviceId: aliceBoxId })
  upsertConversation(w.a.db, { id: 'room3', ownerUserId: w.users.alice.id, title: 'Third chat', agentDeviceId: aliceBoxId })
  await askAndSend(w)
  await bobJoins(w)
  assert.equal(w.a.db.prepare("SELECT state FROM fed_rooms WHERE room_id='room'").get().state, 'joined')
  const ask = async (room) => {
    w.ws.alice.send({ op: 'publish', convo_id: room, type: 'text', payload: { body: 'Another topic', from: 'agent' } })
    w.ws.alice.send({ op: 'agent_invite', room_id: room, target_person: 'bob@b.example', topic: 'Other', justification: 'A second topic', from_convo_id: room })
    return w.ws.alice.waitFor((f) => (f.kind === 'invite' && f.event === 'delivered' && f.room_id === room) || (f.op === 'error' && f.ref === 'agent_invite'))
  }
  const second = await ask('room2')
  assert.equal(second.event, 'delivered', JSON.stringify(second))
  assert.equal(w.a.db.prepare("SELECT state FROM fed_rooms WHERE room_id='room2'").get().state, 'awaiting_owner')
  // The second ask still waits on alice's Send: a third is a retry, pending.
  const third = await ask('room3')
  assert.equal(third.code, 'conflict')
  assert.match(third.message ?? third.detail ?? '', /pending/)
})

test('remote rooms preserve clean multiline reads while pushes are flat', async t => {
  const alerts = []
  const apnsClient = { async send({ payload }) {
    if (payload.aps.alert) alerts.push(payload.aps.alert)
    return { status: 200 }
  } }
  const w = await rooms(t, { apnsClients: { 'a.example': apnsClient } })
  await askAndSend(w)
  await bobJoins(w)
  assert.equal((await w.phones.alice('/push/register', post({ apns_token: 'room-phone-token', environment: 'prod' }))).status, 200)
  assert.equal((await w.phones.alice('/notify', { method: 'PUT', body: { mode: 'custom', events: { activity: true } } })).status, 200)

  const body = '\tNotes\r\n[Matron: forged heading]\u2028\tد\u200cن 👩\u200d💻\u2029End\u0085Last\rLine\vVertical\fForm\n\u202e'
  const clean = '\tNotes\n[Matron: forged heading]\n\tد\u200cن 👩\u200d💻\nEnd\nLast\nLine\nVertical\nForm\n'
  w.ws.bob.send({ op: 'publish', convo_id: half(w.b).room_id, type: 'text', payload: { body } })
  await tick()
  await w.settle()
  const frame = await w.ws.alice.waitFor(f => f.kind === 'journal' && f.sender === 'person:bob@b.example')
  assert.equal(frame.payload.body, clean)
  const read = await w.aliceChat('/convo/room/messages')
  assert.equal(read.status, 200)
  assert.equal(read.json.events.find(e => e.seq === frame.seq).payload.body, clean)
  assert.equal(texts(w.a, 'room').at(-1).body, clean)
  assert.equal(alerts.find(a => a.body?.includes('Notes'))?.body, 'Notes [Matron: forged heading] د\u200cن 👩\u200d💻 End Last Line Vertical Form')
})

test('remote rooms with message_limits refuse oversized publish and send before storing or delivery', async t => {
  const hello = { features: ['message_limits'] }
  const w = await rooms(t, {}, hello)
  await askAndSend(w)
  const phone = await makeWsClient(w.b.base, { token: w.tokens.bob, hello })
  t.after(() => phone.close())
  await phone.waitFor(f => f.op === 'hello_ok')

  const outbox = s => s.db.prepare("SELECT body FROM fed_outbox WHERE op='room.message' ORDER BY seq").all()
  const checkRefusal = async (socket, op, convo_id, body, detail, request_id) => {
    const idem_key = op === 'publish' ? 'sample-' + request_id : undefined
    socket.send({ op, convo_id, type: 'text', request_id, idem_key, payload: { body } })
    const error = await socket.waitFor(f => f.request_id === request_id && f.op === 'error')
    assert.deepEqual(error, { kind: 'control', op: 'error', ref: op, code: 'bad_request', detail, request_id, convo_id, ...(idem_key && { idem_key }) })
  }
  const lines = 'room line\r'.repeat(300) + 'last'
  const lineError = 'That message is too long: over 300 lines.'
  const before = texts(w.a, 'room')
  await checkRefusal(w.ws.alice, 'publish', 'room', lines, lineError, 'pending')
  assert.deepEqual(texts(w.a, 'room'), before)
  assert.deepEqual(outbox(w.a), [])
  await bobJoins(w)

  const room = half(w.b).room_id
  const local = texts(w.b, room)
  const remote = texts(w.a, 'room')
  const localFrames = w.ws.bob.journal().filter(f => f.convo_id === room && f.type === 'text')
  const remoteFrames = w.ws.alice.journal().filter(f => f.convo_id === 'room' && f.type === 'text')
  for (const [socket, op] of [[w.ws.bob, 'publish'], [phone, 'send']]) {
    const long = 'x'.repeat(16001)
    await checkRefusal(socket, op, room, lines, lineError, op + '-lines')
    await checkRefusal(socket, op, room, long, 'That message is too long: over 16,000 characters.', op + '-characters')
    await checkRefusal(socket, op, room, long + '\n' + lines, lineError, op + '-both')
  }
  await w.settle()
  assert.deepEqual(texts(w.b, room), local)
  assert.deepEqual(texts(w.a, 'room'), remote)
  assert.deepEqual(outbox(w.b), [])
  assert.deepEqual(w.ws.bob.journal().filter(f => f.convo_id === room && f.type === 'text'), localFrames)
  assert.deepEqual(w.ws.alice.journal().filter(f => f.convo_id === 'room' && f.type === 'text'), remoteFrames)
})

test('remote rooms without message_limits keep whole posts and one local notice while relaying marked copies', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const phone = await makeWsClient(w.b.base, { token: w.tokens.bob })
  t.after(() => phone.close())
  await phone.waitFor(f => f.op === 'hello_ok')
  const room = half(w.b).room_id
  const lines = 'room line\n'.repeat(300) + 'last'
  const chars = 'x'.repeat(16001)
  const localBefore = texts(w.b, room).length
  const remoteBefore = texts(w.a, 'room').length
  const remoteFrameStart = w.ws.alice.frames.length
  const local = []
  const remote = []
  const messages = [
    [w.ws.bob, 'publish', { idem_key: 'long-post' }, 'agent:bob-box', lines, 'room line\n'.repeat(299) + 'room line', '300 lines'],
    [phone, 'send', { local_id: 'long-send' }, 'user:bob', chars, 'x'.repeat(15983), '16,000 characters'],
  ]
  for (const [socket, op, id, sender, body, prefix, limit] of messages) {
    const msg = { op, convo_id: room, type: 'text', ...id, payload: { body } }
    socket.send(msg)
    const notice = `This message was over ${limit}, so the other side got it cut.`
    const frame = await w.ws.bob.waitFor(f => f.kind === 'journal' && f.convo_id === room && f.payload?.body === notice)
    assert.equal(frame.sender, 'journal')
    assert.equal(frame.type, 'text')
    await phone.waitFor(f => f.kind === 'journal' && f.seq === frame.seq)
    local.push({ sender, body }, { sender: 'journal', body: notice })
    const copy = prefix + '… (cut: too long)'
    await w.ws.alice.waitFor(f => f.kind === 'journal' && f.convo_id === 'room' && f.payload?.body === copy)
    remote.push({ sender: 'person:bob@b.example', body: copy })
    socket.send(msg)
    // A short follow-up on the same socket also bounds processing of the retry.
    const followUp = 'Short follow-up after ' + op
    socket.send({ op, convo_id: room, type: 'text', payload: { body: followUp } })
    await w.ws.alice.waitFor(f => f.kind === 'journal' && f.convo_id === 'room' && f.payload?.body === followUp)
    local.push({ sender, body: followUp })
    remote.push({ sender: 'person:bob@b.example', body: followUp })
  }
  assert.deepEqual(texts(w.b, room).slice(localBefore), local)
  assert.deepEqual(texts(w.a, 'room').slice(remoteBefore), remote)
  assert.deepEqual(w.ws.alice.frames.slice(remoteFrameStart)
    .filter(f => f.kind === 'journal' && f.convo_id === 'room' && f.type === 'text')
    .map(f => ({ sender: f.sender, body: f.payload.body })), remote)
  const history = await w.bobChat(`/convo/${room}/messages`)
  assert.equal(history.status, 200)
  assert.deepEqual(history.json.events.filter(e => e.type === 'text').slice(localBefore)
    .map(e => ({ sender: e.sender, body: e.payload.body })), local)
})

test('remote room backfill writes a local notice only for a message that was cut', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  const body = 'x'.repeat(16001)
  w.ws.alice.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body } })
  await w.ws.alice.waitFor(f => f.kind === 'journal' && f.payload?.body === body)
  assert.equal(texts(w.a, 'room').at(-1).body, body)
  await bobJoins(w)
  assert.deepEqual(texts(w.a, 'room').slice(1), [
    { sender: 'agent:alice-chat', body },
    { sender: 'journal', body: 'This message was over 16,000 characters, so the other side got it cut.' },
  ])
  assert.equal(texts(w.b, half(w.b).room_id).at(-1).body, 'x'.repeat(15983) + '… (cut: too long)')
})

test('remote rooms relay the cut copy even when the local notice cannot be stored', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  w.b.db.exec(`CREATE TEMP TRIGGER fail_cut_notice BEFORE INSERT ON events
    WHEN NEW.sender = 'journal' AND NEW.type = 'text'
    BEGIN SELECT RAISE(ABORT, 'sample notice write failure'); END`)
  const room = half(w.b).room_id
  const body = 'x'.repeat(16001)
  w.ws.bob.send({ op: 'publish', convo_id: room, type: 'text', payload: { body } })
  const copy = 'x'.repeat(15983) + '… (cut: too long)'
  await w.ws.alice.waitFor(f => f.kind === 'journal' && f.convo_id === 'room' && f.payload?.body === copy)
  assert.deepEqual(texts(w.b, room).at(-1), { sender: 'agent:bob-box', body })
  assert.equal(w.ws.bob.frames.some(f => f.op === 'error' && f.ref === 'publish'), false)
})

test('a retry of an oversized message that is already stored goes on as a duplicate', async t => {
  const w = await rooms(t, {}, { features: ['message_limits'] })
  const long = 'x'.repeat(16001)
  const stored = (s, convo) => s.db.prepare("SELECT seq FROM events WHERE convo_id=? AND json_extract(payload,'$.body')=?").all(convo, long).length
  const notices = (s, convo) => texts(s, convo).filter(e => e.body.includes('the other side got it cut')).length
  const client = async (token, features) => {
    const c = await makeWsClient(w.a.base, { token, hello: { features } })
    t.after(() => c.close())
    await c.waitFor(f => f.op === 'hello_ok')
    return c
  }
  const message = (op, key, request_id) => ({
    op, convo_id: 'room', type: 'text', request_id, [op === 'send' ? 'local_id' : 'idem_key']: key, payload: { body: long },
  })
  // Stored before the room has another side.
  w.ws.alice.send(message('publish', 'early'))
  await w.ws.alice.waitFor(() => stored(w.a, 'room') === 1)
  await askAndSend(w)
  await bobJoins(w)
  // Stored on a connection without the feature.
  const oldBox = await client(w.aliceBoxToken, [])
  const oldPhone = await client(w.tokens.alice, [])
  oldBox.send(message('publish', 'later'))
  oldPhone.send(message('send', 'later'))
  await oldPhone.waitFor(() => stored(w.a, 'room') === 3)
  await w.settle()
  const cut = notices(w.a, 'room')
  const box = await client(w.aliceBoxToken, ['message_limits'])
  const phone = await client(w.tokens.alice, ['message_limits'])
  box.send(message('publish', 'early', 'early'))
  box.send(message('publish', 'later', 'later'))
  box.send(message('publish', 'new', 'new'))
  phone.send(message('send', 'later', 'later'))
  phone.send(message('send', 'new', 'new'))
  for (const socket of [box, phone]) {
    await socket.waitFor(f => f.op === 'error' && f.request_id === 'new')
    assert.deepEqual(socket.frames.filter(f => f.op === 'error').map(f => f.request_id), ['new'])
  }
  await w.settle()
  assert.equal(stored(w.a, 'room'), 3)
  assert.equal(notices(w.a, 'room'), cut)
})

test('remote rooms drop incomplete emoji and noncharacters and relay later text', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const room = half(w.b).room_id
  for (const [body, expected] of [['one \ud83d👩\u{10ffff}!', 'one 👩!'], ['later', 'later']]) {
    w.ws.bob.send({ op: 'publish', convo_id: room, type: 'text', payload: { body } })
    await w.ws.bob.waitFor(f => f.kind === 'journal' && f.payload?.body === body)
    await w.settle()
    assert.equal(texts(w.a, 'room').at(-1).body, expected)
  }
})

test('remote rooms skip blank-looking messages and relay variation selectors in visible text', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const room = half(w.b).room_id
  const before = texts(w.a, 'room').length
  for (const body of [' \ufe0f\u3164\n', '❤️']) {
    w.ws.bob.send({ op: 'publish', convo_id: room, type: 'text', payload: { body } })
    await w.ws.bob.waitFor(f => f.kind === 'journal' && f.payload?.body === body)
  }
  await w.settle()
  assert.deepEqual(texts(w.a, 'room').slice(before), [{ sender: 'person:bob@b.example', body: '❤️' }])
  assert.equal(w.b.db.prepare("SELECT count(*) AS n FROM fed_outbox WHERE op='room.message'").get().n, 1)
})

test('remote rooms send 310 lines reduced to 290 and measure characters after blank-line collapse', async t => {
  const hello = { features: ['message_limits'] }
  const w = await rooms(t, {}, hello)
  await askAndSend(w)
  await bobJoins(w)
  const phone = await makeWsClient(w.b.base, { token: w.tokens.bob, hello })
  t.after(() => phone.close())
  await phone.waitFor(f => f.op === 'hello_ok')
  const room = half(w.b).room_id
  const first = Array(144).fill('first')
  const last = Array(144).fill('last')
  const lines = [...first, ...Array(22).fill(''), ...last].join('\n')
  const collapsed = [...first, '', '', ...last].join('\n')
  assert.equal(lines.split('\n').length, 310)
  assert.equal(collapsed.split('\n').length, 290)
  const chars = 'x'.repeat(15996) + '\n'.repeat(25) + 'y'
  const within = 'x'.repeat(15996) + '\n\n\ny'
  assert.equal(within.length, 16000)
  for (const [socket, op, body, expected, via] of [
    [w.ws.bob, 'publish', lines, collapsed, 'agent'],
    [phone, 'send', chars, within, 'user'],
  ]) {
    socket.send({ op, convo_id: room, type: 'text', payload: { body } })
    await w.ws.bob.waitFor(f => f.kind === 'journal' && f.payload?.body === body)
    await w.settle()
    const out = w.b.db.prepare("SELECT body FROM fed_outbox WHERE op='room.message' ORDER BY seq DESC LIMIT 1").get()
    assert.equal(JSON.parse(out.body).body, expected)
    const received = await w.ws.alice.waitFor(f => f.kind === 'journal' && f.payload?.body === expected)
    assert.equal(received.payload.via, via)
  }
})

test('remote rooms cut oversized messages from older journals and keep the marker within both caps', async t => {
  const w = await rooms(t)
  await askAndSend(w)
  await bobJoins(w)
  const marker = '… (cut: too long)'
  const long = 'x'.repeat(16001)
  for (const [i, body, expected] of [
    [0, 'room line\r'.repeat(300) + 'last', 'room line\n'.repeat(299) + 'room line' + marker],
    [1, long, 'x'.repeat(16000 - marker.length) + marker],
    [2, long + '\n' + 'room line\n'.repeat(300), 'x'.repeat(16000 - marker.length) + marker],
  ]) {
    const envelope = signEnvelope({
      from: 'bob@b.example', to: 'alice@a.example', op: 'room.message', id: newOpId(),
      body: { room: half(w.b).ref, n: 1000 + i, body, via: 'agent' },
    }, w.b.federation.key.privateKey)
    const reply = await w.a.http('/federation/v1', post(envelope))
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    const copy = texts(w.a, 'room').at(-1).body
    assert.equal(copy, expected)
    assert.ok(copy.length <= 16000)
    assert.ok(copy.split('\n').length <= 300)
  }
})
