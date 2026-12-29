import { createAgent } from '../src/auth.js'
import { makeWsClient } from './helpers.js'
import { migratePersonRoomsForChat } from '../src/db.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { world, post } from './federation-world.js'
import { getHalf, sweepPeopleChats, INVITE_TTL_MS, chatAgentLabel, sendIntoPeopleChat } from '../src/people-chats.js'
import { relayChatPost, relayChatAgents } from '../src/federation-chats.js'
import { append } from '../src/journal.js'
import { signEnvelope, newOpId } from '../src/federation-envelope.js'

const links = (s) => s.db.prepare("SELECT * FROM fed_rooms WHERE kind='chat' ORDER BY rowid").all()
const row = (s) => links(s).at(-1)
const side = (s) => getHalf(s.db, row(s).id, row(s).user_id)
const queue = (s) => s.db.prepare("SELECT * FROM fed_outbox WHERE op LIKE 'chat.%' ORDER BY seq").all()
const texts = (s) => s.db.prepare("SELECT sender,payload FROM events WHERE convo_id=? AND type='text' ORDER BY seq").all(row(s).room_id)
  .map((e) => ({ sender: e.sender, ...JSON.parse(e.payload) }))
const copies = (s) => texts(s).filter((e) => e.sender.startsWith('person:'))
const start = (w, body = 'first') => w.phones.alice('/people-chats', post({ contact: 'bob@b.example', body }))
const answer = (w, decision = 'open') => w.phones.bob('/people-chats/' + row(w.b).id + '/answer', post({ decision }))
const retry = (w) => w.phones.alice('/people-chats/' + row(w.a).id + '/retry', post({}))
async function pair(t, opts = {}) {
  const w = await world(t, { peopleChat: 'on', ...opts })
  const r = await start(w)
  assert.equal(r.status, 201, JSON.stringify(r.json))
  await w.settle()
  return w
}
async function opened(t, opts) {
  const w = await pair(t, opts)
  assert.equal(side(w.b)?.state, 'invited')
  const r = await answer(w)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  await w.settle()
  assert.equal(side(w.a).state, 'open')
  return w
}

test('the first message and one client card arrive before consent, then ordered text on isolated halves', async (t) => {
  const w = await pair(t)
  const { a, b } = w
  assert.equal(side(a).state, 'waiting')
  assert.equal(side(b).state, 'invited')
  assert.equal(row(b).ref, row(a).id)
  assert.equal(row(b).invite_sent_at, row(a).invite_sent_at)
  assert.equal(row(b).device_id, null)
  assert.equal(a.db.prepare('SELECT count(*) AS n FROM chat_agents').get().n, 0)
  assert.equal(b.db.prepare('SELECT count(*) AS n FROM chat_agents').get().n, 0)
  assert.deepEqual(copies(b).map((e) => e.body), ['first'])
  assert.match(copies(b)[0].sender, /^person:alice@a\.example$/)
  assert.ok(side(b).item_id)
  assert.equal((await answer(w, 'not_now')).status, 200)
  assert.ok(side(b).hidden_at)
  assert.equal(side(a).state, 'waiting')
  assert.equal((await answer(w)).status, 200)
  await w.settle()
  assert.equal(side(a).state, 'open')
  assert.equal(side(b).state, 'open')
  assert.equal((await start(w)).status, 200)
  assert.equal(links(a).length, 1)
  assert.equal((await w.phones.alice('/person-rooms')).json.person_rooms.length, 0)
  assert.equal((await w.phones.bob('/person-rooms')).json.person_rooms.length, 0)
  assert.deepEqual(copies(b).map((e) => e.body), ['first'])
  assert.ok(queue(a).every((e) => e.subject === 'chat:' + row(a).ref))
  assert.equal(row(a).received_seq, null)
  assert.ok(queue(a).some((e) => e.op === 'chat.agents'))
})

function say(s, body, extra = {}) {
  const h = side(s)
  const sender = 'user:' + s.db.prepare('SELECT name FROM users WHERE id=?').get(h.user_id).name
  return sendIntoPeopleChat(s, h, () => append(s.db, { userId: h.user_id, convoId: h.convo_id, sender, type: 'text', payload: { body, ...extra } }))
}

async function wire(w, op, fields, { from = 'alice@a.example', to = 'bob@b.example', id = newOpId(), chat = row(w.a).ref } = {}) {
  const body = { chat, ...fields }
  const envelope = signEnvelope({ from, to, op, id, body }, w.a.federation.key.privateKey)
  const r = await w.b.http('/federation/v1', post(envelope))
  return { status: r.status, ...r.json }
}

test('relay copies only validated people, drops agent calls, and deduplicates messages beyond envelope receipts', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  const ev = say(a, 'hello there', { mentions: [{ kind: 'person', ref: 'peer', start: 0, len: 5 }] })
  await w.settle()
  assert.equal(copies(b).at(-1).body, 'hello there')
  assert.equal(copies(b).at(-1).mentions[0].ref, 'me')
  const before = texts(b)
  const ref = 'pa_' + '1'.repeat(18)
  b.db.prepare("INSERT INTO chat_agents(link_id,user_id,agent_ref,state,created_at,updated_at) VALUES(?,?,?,'active',1,1)").run(row(b).id, row(b).user_id, ref)
  const body = { n: ev.seq + 10, body: '@agent test', sent_at: Date.now(), via: 'user',
    mentions: [{ kind: 'agent', ref, start: 0, len: 6 }, { kind: 'person', ref: 'peer', start: 7, len: 4, name: 'private' }],
    sender: 'user:bob', device_id: 3, agent_ref: ref }
  const id = newOpId()
  const first = await wire(w, 'chat.message', body, { id })
  assert.equal(first.status, 200, JSON.stringify(first))
  assert.equal(first.result.state, 'open')
  assert.deepEqual(await wire(w, 'chat.message', body, { id }), first)
  assert.equal((await wire(w, 'chat.message', { ...body, body: 'altered' }, { id })).status, 409)
  await wire(w, 'chat.message', { ...body, body: 'changed' })
  await wire(w, 'chat.message', { ...body, n: ev.seq + 1 })
  assert.equal(texts(b).length, before.length + 1)
  assert.deepEqual(copies(b).at(-1).mentions, [{ kind: 'person', ref: 'me', start: 7, len: 4 }])
  assert.ok(!JSON.stringify(copies(b)).includes(ref))
  assert.equal(b.db.prepare('SELECT turn_seq FROM chat_agents WHERE agent_ref=?').get(ref).turn_seq, 0)
  assert.equal(queue(b).filter((e) => e.op === 'chat.message').length, 0)
  for (const bad of [{ n: 0 }, { n: 1.5 }, { body: 33 }, { body: 'x'.repeat(64001) }, { sent_at: 'yesterday' }, { via: 'journal' }, { via: 'agent' }, { via: 'agent', agent: { ref: 'r:' + ref } }, { mentions: Array(9).fill({}) }]) {
    assert.equal((await wire(w, 'chat.message', { ...body, ...bad })).status, 400, JSON.stringify(Object.keys(bad)))
  }
  assert.equal((await wire(w, 'chat.message', body, { from: 'sam@a.example' })).status, 403)
  assert.equal((await wire(w, 'chat.message', body, { chat: 'fr_other' })).result.state, 'unknown')
  assert.equal((await wire(w, 'chat.answer', { outcome: 'open' })).result.ignored, true)
  assert.equal(texts(b).length, before.length + 1)
})

test('remote numbers are local, stable, unique, and reserved after removal, even across a late post', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  const h = side(b)
  const first = a.db.prepare('SELECT agent_ref FROM chat_agents WHERE remote=0').get().agent_ref
  const ref = (n) => n === 1 ? first : 'pa_' + String(n).repeat(18)
  const entry = (n, ordinal) => ({ ref: ref(n), ordinal, mode: 'quiet', name: 'private', source: 'copy' })
  const roster = (n, agents) => wire(w, 'chat.agents', { n, agents })
  const label = (n) => chatAgentLabel(b.db, h, 'r:' + ref(n))
  assert.equal((await roster(10, [entry(1, 1), entry(2, 1)])).status, 200)
  assert.equal(label(1), "alice's agent")
  assert.equal(label(2), "alice's second agent")
  await roster(11, [entry(2, 9)])
  await roster(12, [entry(2, 1), entry(3, 1)])
  await roster(10, [entry(1, 1)])
  assert.equal(label(1), "alice's agent")
  assert.equal(label(2), "alice's second agent")
  assert.equal(label(3), "alice's third agent")
  for (const list of [[entry(4, 100)], [entry(4, 0)], [entry(4, '1')], [entry(4, 1), entry(4, 2)], Array.from({ length: 9 }, (_, i) => entry(i + 1, i + 1))]) {
    assert.equal((await roster(13, list)).status, 400)
  }
  const body = { n: 100, body: 'old author', via: 'agent', sent_at: Date.now(), agent: { ref: ref(1), ordinal: 7, name: 'private' } }
  await wire(w, 'chat.message', body)
  assert.equal(copies(b).at(-1).agent_ref, 'r:' + ref(1))
  assert.equal(label(1), "alice's agent")
  const visible = (await w.phones.bob('/people-chats/' + h.id)).json.people_chat.agents
  assert.deepEqual(visible.map((r) => r.ref), ['r:' + ref(2), 'r:' + ref(3)])
  assert.equal(JSON.stringify(visible).includes('private'), false)
  const mine = a.db.prepare('SELECT * FROM chat_agents WHERE remote=0').get()
  const ev = append(a.db, { userId: mine.user_id, convoId: side(a).convo_id, sender: 'agent:local', type: 'text',
    payload: { agent_ref: mine.agent_ref, body: 'reply', box: 'private', mentions: [{ kind: 'agent' }] } })
  assert.equal(relayChatAgents(a.db, side(a)), true)
  assert.equal(relayChatPost(a.db, side(a), ev.seq), true)
  const rosterBody = JSON.parse(queue(a).filter((e) => e.op === 'chat.agents').at(-1).body)
  assert.deepEqual(rosterBody.agents, [{ ref: mine.agent_ref, ordinal: 1, mode: 'quiet' }])
  const msg = JSON.parse(queue(a).at(-1).body)
  assert.deepEqual(msg.agent, { ref: mine.agent_ref })
  assert.equal(msg.via, 'agent')
  assert.ok(!JSON.stringify(msg).includes('private'))
})

test('invites fail closed with the switch off, an old identity, a stale identity or a signed refusal, then Retry rediscovers', async (t) => {
  const w = await world(t)
  const { a, b } = w
  const doc = (s) => s.http('/.well-known/matron-journal')
  const original = (await doc(a)).json
  assert.equal(original.features, undefined)
  assert.equal((await start(w)).status, 404)
  assert.equal(queue(a).length, 0)
  assert.equal(links(a).length, 0)
  a.peopleChatSwitch.set('on')
  assert.deepEqual((await doc(a)).json, { ...original, features: ['people_chat'] })
  const r = await start(w)
  assert.equal(r.json.people_chat.state, 'not_delivered')
  assert.equal(queue(a).length, 0)
  assert.match(texts(a).at(-1).body, /can't take people chats yet/)
  assert.equal((await retry(w)).json.people_chat.state, 'not_delivered')
  b.peopleChatSwitch.set('sam')
  assert.equal((await retry(w)).json.people_chat.state, 'waiting')
  await w.settle()
  assert.equal(side(a).state, 'not_delivered')
  assert.equal(links(b).length, 0)
  assert.equal(queue(a).at(-1).state, 'cancelled')
  assert.equal(queue(a).at(-1).last_error, 'unknown_op')
  assert.equal(a.db.prepare("SELECT count(*) n FROM fed_outbox WHERE state='dead'").get().n, 0)
  b.peopleChatSwitch.set('on')
  await retry(w)
  await w.settle()
  assert.equal(side(b).state, 'invited')
  assert.equal(copies(b)[0].body, 'first')
  assert.equal(links(a).length, 1)
  b.peopleChatSwitch.set('off')
  assert.deepEqual((await doc(b)).json.features, undefined)
  assert.equal((await w.phones.bob('/people-chats')).status, 404)
  assert.equal((await wire(w, 'chat.end', {})).error, 'unknown_op')
  assert.equal(side(b).state, 'invited')
})

test('Not delivered records the earliest failed seq, holds the suffix, and explicit Retry requeues ordered originals', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  b.peopleChatSwitch.set('off')
  const first = say(a, 'retry me')
  say(a, 'two')
  await w.settle()
  assert.equal(side(a).undelivered_seq, first.seq)
  assert.equal(side(a).state, 'open')
  assert.equal(texts(a).at(-1).body, 'Not delivered')
  assert.deepEqual(queue(a).filter((e) => e.op === 'chat.message').map((e) => e.state), ['cancelled', 'cancelled'])
  say(a, 'three')
  b.peopleChatSwitch.set('on')
  sweepPeopleChats(a)
  await w.settle()
  assert.equal(copies(b).length, 1)
  assert.equal((await retry(w)).status, 200)
  await w.settle()
  assert.deepEqual(copies(b).map((e) => e.body), ['first', 'retry me', 'two', 'three'])
  assert.equal(side(a).undelivered_seq, null)
  assert.equal((await retry(w)).status, 409)
  const late = say(a, 'late')
  a.db.prepare("UPDATE fed_outbox SET expires_at=1 WHERE op='chat.message' AND state='queued'").run()
  await w.settle()
  assert.equal(side(a).undelivered_seq, late.seq)
  assert.equal((await retry(w)).status, 200)
  await w.settle()
  assert.equal(copies(b).at(-1).body, 'late')
})

test('opening by typing crosses the newest fifty waiting messages only, and the reply follows the answer', async (t) => {
  const w = await pair(t)
  const { a, b } = w
  for (let n = 1; n <= 53; n++) say(a, 'waiting ' + n)
  await w.settle()
  assert.equal(copies(b).length, 1)
  const message = { n: 200, sent_at: Date.now(), body: 'too early', via: 'user' }
  assert.equal((await wire(w, 'chat.message', message)).result.ignored, true)
  assert.equal((await wire(w, 'chat.agents', { agents: [] })).result.ignored, true)
  assert.equal((await wire(w, 'chat.answer', { outcome: 'open' })).result.ignored, true)
  assert.equal(copies(b).length, 1)
  const r = await w.phones.bob('/people-chats', post({ contact: 'alice@a.example', body: 'yes' }))
  assert.equal(r.status, 200, JSON.stringify(r.json))
  await w.settle()
  assert.deepEqual(copies(a).map((e) => e.body), ['yes'])
  assert.equal(queue(b)[0].op, 'chat.answer')
  assert.equal(copies(b).length, 51)
  assert.equal(copies(b)[1].body, 'waiting 4')
  assert.equal(copies(b).at(-1).body, 'waiting 53')
  assert.equal(texts(b).filter((e) => e.notice === 'chat.backfill').length, 1)
  assert.ok(texts(a).some((e) => e.notice === 'chat.backfill_cut'))
  say(a, 'last')
  await w.settle()
  assert.equal(copies(b).length, 52)
})

test('urgent end cancels the subject, stops copies, and applies the one-day peer cooldown', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  say(a, 'never')
  a.db.exec("UPDATE fed_outbox SET next_at=9999999999999 WHERE op='chat.message'")
  const out = await w.phones.alice('/people-chats/' + row(a).id, { method: 'DELETE' })
  assert.equal(out.status, 200)
  assert.equal(queue(a).at(-1).urgent, 1)
  assert.equal(queue(a).at(-2).state, 'cancelled')
  await w.settle()
  assert.equal(side(b).state, 'ended')
  assert.equal(copies(b).length, 1)
  assert.equal((await wire(w, 'chat.message', { n: 100, body: 'late', sent_at: Date.now(), via: 'user' })).result.state, 'ended')
  assert.equal(copies(b).length, 1)
  assert.equal((await w.phones.bob('/people-chats', post({ contact: 'alice@a.example' }))).status, 409)
  assert.equal((await start(w)).status, 201)
  await w.settle()
  assert.equal(side(b).state, 'invited')
  assert.equal(links(b).length, 2)
})

test('invite expiry uses one original timestamp, refuses stale open and closes the card on both sweeps', async (t) => {
  const w = await pair(t)
  const { a, b } = w
  const at = row(a).invite_sent_at + INVITE_TTL_MS
  for (const s of [a, b]) {
    assert.equal(sweepPeopleChats(s, at - 1), 0)
    assert.equal(sweepPeopleChats(s, at), 1)
    assert.equal(side(s).state, 'ended')
    assert.equal(row(s).ended_by, 'expired')
    assert.equal(queue(s).filter((e) => e.op === 'chat.end').length, 0)
  }
  assert.equal((await answer(w)).status, 409)
  assert.equal(b.db.prepare('SELECT state FROM items WHERE id=?').get(row(b).item_id).state, 'closed')
  assert.match(texts(a).at(-1).body, /didn't open the chat/)
})

for (const verb of ['block', 'remove']) {
  test(verb + ' commits cancellation, end and the urgent op inside the contact transaction', async (t) => {
    const w = await opened(t)
    const { a, b } = w
    say(b, 'never')
    b.db.exec("UPDATE fed_outbox SET next_at=9999999999999 WHERE op='chat.message'")
    const r = verb === 'block' ? await answer(w, 'block') : await w.phones.bob('/contacts/' + row(b).contact_id, { method: 'DELETE' })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(side(b).state, 'ended')
    assert.equal(queue(b).at(-1).op, 'chat.end')
    assert.equal(queue(b).at(-2).state, 'cancelled')
    await w.settle()
    assert.equal(side(a).state, 'ended')
    assert.ok(!JSON.stringify(texts(a)).includes('blocked'))
    assert.equal(copies(a).length, 0)
    assert.equal((await start(w)).status, 404)
  })
}

test('signed operations cannot switch link kind, recipient, contact or direction, even on a receipt hit', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  const room = 'fr_ordinary'
  const r = row(b)
  b.db.prepare(`INSERT INTO fed_rooms(id,user_id,role,contact_id,peer_host,peer_name,ref,state,created_at,updated_at)
    VALUES(?,?,'guest',?,?,?,?,'joined',1,1)`).run('fr_local', r.user_id, r.contact_id, r.peer_host, r.peer_name, room)
  const before = texts(b)
  const body = { n: 300, via: 'user', sent_at: Date.now(), body: 'wrong kind' }
  for (const [op, fields] of Object.entries({
    'chat.invite': { sent_at: Date.now() }, 'chat.answer': { outcome: 'open' },
    'chat.message': body, 'chat.agents': { agents: [] }, 'chat.end': {},
  })) {
    const ack = await wire(w, op, fields, { chat: room })
    assert.equal(ack.result.state, 'unknown', JSON.stringify(ack))
  }
  assert.equal(b.db.prepare("SELECT state FROM fed_rooms WHERE kind='room'").get().state, 'joined')
  for (const [op, fields] of Object.entries({
    'room.invite': { topic: 'topic', justification: 'reason' }, 'room.answer': { outcome: 'joined' },
    'room.message': { n: 1, body: 'wrong kind', via: 'user' }, 'room.end': { by: 'owner_user' },
  })) {
    const ack = await wire(w, op, { room: r.ref, ...fields })
    if (op === 'room.message' || op === 'room.answer') assert.equal(ack.error, 'not_active')
    else assert.ok([400, 200].includes(ack.status), JSON.stringify(ack))
    assert.equal(side(b).state, 'open')
    assert.deepEqual(texts(b), before)
  }
  assert.equal(links(b).length, 1)
  assert.equal(b.db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE kind='room'").get().n, 1)
  assert.equal(queue(a).filter((e) => e.op.startsWith('room.')).length, 0)
  const id = newOpId()
  assert.equal((await wire(w, 'chat.message', body, { id })).status, 200)
  const swapped = await wire(w, 'chat.message', body, { id, from: 'sam@a.example' })
  assert.equal(swapped.status, 403)
  b.peopleChatSwitch.set('off')
  assert.equal((await wire(w, 'chat.message', body, { id })).error, 'unknown_op')
  b.peopleChatSwitch.set('on')
  b.db.prepare("UPDATE contacts SET peer_journal_key='changed' WHERE id=?").run(r.contact_id)
  assert.equal((await wire(w, 'chat.message', body, { id })).status, 403)
  assert.equal((await wire(w, 'chat.end', {})).status, 403)
  assert.equal(copies(b).length, 2)
  assert.equal(sweepPeopleChats(b), 1)
  assert.equal(side(b).state, 'ended')
})

test('crossed starts converge on the smaller owner ref, even with both first messages already queued', async (t) => {
  const w = await world(t, { peopleChat: 'on' })
  const { a, b, client } = w
  const postIt = client.postEnvelope
  let release
  const held = new Promise((resolve) => { release = resolve })
  client.postEnvelope = async (...args) => {
    if (args[1].op === 'chat.invite') await held
    return postIt(...args)
  }
  try {
    await Promise.all([
      start(w, 'from left'),
      w.phones.bob('/people-chats', post({ contact: 'alice@a.example', body: 'from right' })),
    ])
    assert.equal(side(a).state, 'waiting')
    assert.equal(side(b).state, 'waiting')
  } finally { release() }
  const ref = [row(a).id, row(b).id].sort()[0]
  await w.settle()
  for (const s of [a, b]) {
    assert.equal(row(s).ref, ref)
    assert.equal(side(s).state, 'open')
    assert.equal(links(s).length, 1)
    assert.equal(side(s).item_id, null)
    assert.equal(copies(s).length, 1)
  }
  assert.equal(copies(a)[0].body, 'from right')
  assert.equal(copies(b)[0].body, 'from left')
})

test('auto-open requires the exact trusted contact, an unlocked account and remaining hourly allowance', async (t) => {
  const w = await pair(t, { federationLimits: { peerBurst: 150 }, trustRooms: { 'b.example': 'bob:alice@a.example' } })
  const { a, b } = w
  assert.equal(side(a).state, 'open')
  assert.equal(side(b).state, 'open')
  assert.ok(row(b).auto_at)
  assert.equal(row(b).item_id, null)
  assert.equal(b.db.prepare("SELECT count(*) n FROM items WHERE consent='people_chat'").get().n, 0)
  assert.equal(b.db.prepare("SELECT count(*) n FROM devices WHERE kind='agent'").get().n, 0)
  const endIt = async () => {
    await w.phones.alice('/people-chats/' + row(a).id, { method: 'DELETE' })
    await w.settle()
  }
  await endIt()
  b.db.prepare('INSERT INTO panic_locks(user_id,since) VALUES(?,?)').run(row(b).user_id, Date.now())
  await start(w)
  await w.settle()
  assert.equal(side(b).state, 'invited')
  b.db.exec('DELETE FROM panic_locks')
  await endIt()
  for (let i = 0; i < 19; i++) {
    await start(w)
    await w.settle()
    assert.equal(side(b).state, 'open')
    await endIt()
  }
  assert.equal(links(b).filter((h) => h.auto_at != null).length, 20)
  await start(w)
  await w.settle()
  assert.equal(side(b).state, 'invited')
  assert.ok(side(b).item_id)
})

test('unknown or ended acknowledgements repair a missed urgent end, an invite replay cannot bring the chat back', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  const invite = JSON.parse(queue(a)[0].body)
  b.db.prepare("UPDATE fed_rooms SET state='left',ended_by='me' WHERE kind='chat'").run()
  say(a, 'after the end')
  await w.settle()
  assert.equal(side(a).state, 'ended')
  assert.equal(texts(a).at(-1).body, 'Chat ended.')
  assert.equal((await wire(w, 'chat.invite', invite)).result.state, 'ended')
  assert.equal(copies(b).length, 1)
  assert.equal(links(b).length, 1)
  const ref = 'fr_fresh'
  assert.equal((await wire(w, 'chat.end', {}, { chat: ref })).result.state, 'unknown')
  assert.equal((await wire(w, 'chat.invite', { sent_at: Date.now() }, { chat: ref })).result.state, 'ended')
  assert.equal(links(b).length, 1)
})

test('agent and user labels reach only phone logs even beside an active agent, on the live socket and replay', async (t) => {
  const calls = []
  const w = await pair(t, { wakers: { 'b.example': { enabled: true, wake(...args) { calls.push(args) } } } })
  const { a, b } = w
  const box = createAgent(b.db, row(b).user_id, 'work-box')
  const connect = async () => {
    const ws = await makeWsClient(b.base, { token: box.token, cursor: 0 })
    t.after(() => ws.close())
    await ws.waitFor((f) => f.op === 'hello_ok')
    return ws
  }
  const live = await connect()
  await answer(w)
  await w.settle()
  const ref = b.db.prepare("UPDATE chat_agents SET state='active',device_id=? WHERE remote=0 RETURNING agent_ref").get(box.deviceId).agent_ref
  const hints = { mentions: [{ kind: 'agent', ref, start: 0, len: 5 }] }
  const msg = { n: 300, body: '@quiet listen', via: 'user', sent_at: Date.now(), ...hints }
  calls.length = 0
  await wire(w, 'chat.message', msg)
  await wire(w, 'chat.message', { ...msg, via: 'agent', agent: { ref: 'pa_' + '2'.repeat(18) }, n: 301 })
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(copies(b).at(-1).via, 'agent')
  assert.equal(copies(b).at(-1).mentions, undefined)
  assert.equal(copies(b).at(-2).mentions, undefined)
  assert.ok(!JSON.stringify(live.frames).includes(side(b).convo_id))
  live.close()
  const replay = await connect()
  await new Promise((resolve) => setTimeout(resolve, 70))
  assert.ok(!JSON.stringify(replay.frames).includes(side(b).convo_id))
  replay.close()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal((await wire(w, 'chat.message', { ...msg, n: 302 })).result.state, 'open')
  await new Promise((resolve) => setTimeout(resolve, 70))
  assert.deepEqual(calls, [])
  assert.equal(queue(b).filter((e) => e.op === 'chat.message').length, 0)
  assert.equal(b.db.prepare('SELECT turn_seq FROM chat_agents WHERE remote=0').get().turn_seq, 0)
  assert.equal(side(a).state, 'open')
})

test('the remote ordinal index is additive on a populated database and reserved ordinals survive a restart', async (t) => {
  const w = await opened(t)
  const { db } = w.b
  const h = side(w.b)
  const prior = db.prepare("SELECT * FROM fed_rooms WHERE kind='chat'").get()
  db.exec('DROP INDEX idx_chat_agents_remote_ordinal')
  db.prepare(`INSERT INTO chat_agents(link_id,user_id,agent_ref,remote,ordinal,state,created_at,updated_at)
    VALUES(?,?,'r:pa_prior',1,1,'removed',?,?)`).run(h.id, h.user_id, Date.now() + 1, Date.now() + 1)
  db.exec('DROP VIEW temp.chat_sides')
  migratePersonRoomsForChat(db)
  migratePersonRoomsForChat(db)
  assert.deepEqual(db.prepare("SELECT * FROM fed_rooms WHERE kind='chat'").get(), prior)
  assert.deepEqual(side(w.b), h)
  assert.equal(db.prepare("SELECT ordinal FROM chat_agents WHERE agent_ref='r:pa_prior'").get().ordinal, 2)
  assert.throws(() => db.prepare(`INSERT INTO chat_agents(link_id,user_id,agent_ref,remote,ordinal,created_at,updated_at)
    VALUES(?,?,'r:pa_stale',1,1,1,1)`).run(h.id, h.user_id), /UNIQUE.*ordinal/)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
})

test('the relay holds delivery when the contact changes before dispatch, and a failed notice cannot roll back a block', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  say(a, 'before block')
  a.db.exec("UPDATE fed_outbox SET next_at=9999999999999 WHERE op='chat.message'")
  a.db.exec(`CREATE TRIGGER stop_notice BEFORE INSERT ON events WHEN NEW.type='text'
    AND json_extract(NEW.payload,'$.notice')='chat.ended' BEGIN SELECT RAISE(FAIL,'notice interrupted'); END`)
  const id = row(a).contact_id
  const r = await w.phones.alice('/contacts/' + id + '/block', post({}))
  assert.equal(r.status, 200)
  assert.equal(side(a).state, 'ended')
  assert.equal(a.db.prepare('SELECT state FROM contacts WHERE id=?').get(id).state, 'blocked')
  assert.equal(queue(a).find((e) => e.op === 'chat.message').state, 'cancelled')
  assert.equal(queue(a).at(-1).op, 'chat.end')
  await w.settle()
  assert.equal(copies(b).length, 1)
  assert.equal(side(b).state, 'ended')
  assert.equal(relayChatAgents(a.db, side(a)), false)
  assert.equal(relayChatPost(a.db, side(a), 999), false)
})

test('trusted answers and escaped invite previews are bound to the person, the clock and the contact key', async (t) => {
  const w = await world(t, { peopleChat: 'on', trustRooms: { 'b.example': 'sam:alice@a.example' } })
  const { a, b, client } = w
  const discover = client.fetchWellKnown
  let lookups = 0
  client.fetchWellKnown = async (host) => {
    lookups++
    return { ...await discover(host), pub: 'changed' }
  }
  await start(w, '**header**\nnew line\u0000')
  assert.equal(side(a).state, 'not_delivered')
  assert.equal(queue(a).length, 0)
  client.fetchWellKnown = discover
  assert.equal(lookups, 1)
  await retry(w)
  await w.settle()
  assert.equal(side(b).state, 'invited')
  const card = b.db.prepare('SELECT body FROM items WHERE id=?').get(side(b).item_id)
  assert.ok(!card.body.includes('**header**'))
  assert.ok(!card.body.includes('\u0000'))
  assert.ok(!copies(b)[0].body.includes('\n'))
  const signed = JSON.parse(queue(a).at(-1).body)
  for (const fields of [{ sent_at: -1 }, { sent_at: Number.MAX_SAFE_INTEGER }, { first_message: [] }, { first_message: { ...signed.first_message, via: 'agent' } }]) {
    assert.equal((await wire(w, 'chat.invite', { ...signed, ...fields })).status, 400)
  }
  const before = texts(b)
  await wire(w, 'chat.invite', { ...signed, first_message: { ...signed.first_message, body: 'rewritten' } })
  assert.deepEqual(texts(b), before)
  assert.equal(links(b).length, 1)
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM items WHERE consent='people_chat'").get().n, 1)
})

test('inactive contact and expired queue guards run after enqueue, and signed unknown never creates a message', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  const key = row(a).contact_id
  say(a, 'pending when disconnected')
  a.db.prepare("UPDATE contacts SET state='removed' WHERE id=?").run(key)
  await w.settle()
  assert.equal(copies(b).length, 1)
  assert.equal(side(a).state, 'open')
  assert.ok(side(a).undelivered_seq)
  assert.equal((await retry(w)).status, 404)
  assert.equal(sweepPeopleChats(a), 1)
  assert.equal(side(a).state, 'ended')
  assert.equal(row(a).gap_seq, null)
  await w.settle()
  assert.equal(copies(b).length, 1)
})

test('delivery stays closed on an invalid reply shape or a change of state while a signed response is in flight', async (t) => {
  const w = await opened(t)
  const { client, a, b } = w
  const postIt = client.postEnvelope
  client.postEnvelope = async (...args) => {
    const res = await postIt(...args)
    if (args[1].op === 'chat.message') return { ...res, body: { ok: true, result: { ignored: 'yes', state: 'ended' } } }
    return res
  }
  say(a, 'ack lost')
  await w.settle()
  assert.equal(side(a).state, 'open')
  assert.ok(side(a).undelivered_seq)
  client.postEnvelope = postIt
  await retry(w)
  await w.settle()
  assert.equal(copies(b).filter((e) => e.body === 'ack lost').length, 1)
  assert.equal(side(a).undelivered_seq, null)
  let release
  let started
  const pending = new Promise((resolve) => { started = resolve })
  const held = new Promise((resolve) => { release = resolve })
  client.postEnvelope = async (...args) => {
    if (args[1].op === 'chat.message') { started(); await held }
    return postIt(...args)
  }
  say(a, 'in flight')
  try {
    await pending
    await w.phones.bob('/people-chats/' + row(b).id, { method: 'DELETE' })
    await b.federationOutbox.tick()
    assert.equal(side(a).state, 'ended')
  } finally { release() }
  await w.settle()
  assert.equal(queue(a).at(-1).state, 'cancelled')
  assert.equal(copies(b).length, 2)
  assert.equal(row(a).gap_seq, null)
})

test('a contact update that aborts after cancellation restores the same queued subject and both live halves', async (t) => {
  const w = await opened(t)
  const { a, b } = w
  say(a, 'held until commit')
  a.db.exec(`CREATE TRIGGER stop_end BEFORE INSERT ON fed_outbox WHEN NEW.op='chat.end' BEGIN SELECT RAISE(FAIL,'interrupt end'); END`)
  const id = row(a).contact_id
  const out = await w.phones.alice('/contacts/' + id, { method: 'DELETE' })
  assert.equal(out.status, 500)
  assert.equal(a.db.prepare('SELECT state FROM contacts WHERE id=?').get(id).state, 'active')
  assert.equal(side(a).state, 'open')
  assert.equal(queue(a).at(-1).state, 'queued')
  assert.equal(a.db.prepare('SELECT state FROM chat_agents WHERE remote=0').get().state, 'idle')
  await w.settle()
  assert.equal(copies(b).at(-1).body, 'held until commit')
})

test('oversize and stale operations, invalid directions, removed refs and changed op ids cannot republish', async (t) => {
  const w = await pair(t)
  const { a, b } = w
  const now = Date.now()
  const msg = { n: 500, body: 'x'.repeat(16500), via: 'user', sent_at: now }
  assert.equal((await wire(w, 'chat.agents', { agents: {}, n: 3 })).status, 400)
  const invite = JSON.parse(queue(a)[0].body)
  assert.equal((await wire(w, 'chat.answer', { outcome: 'decline' })).status, 400)
  const expired = await wire(w, 'chat.invite', { sent_at: now - INVITE_TTL_MS }, { chat: 'fr_expired' })
  assert.equal(expired.result.state, 'ended')
  assert.equal(links(b).length, 1)
  assert.equal((await wire(w, 'chat.message', msg)).result.state, 'invited')
  assert.equal((await wire(w, 'chat.end', { by: 'owner_user' })).status, 400)
  await answer(w)
  await w.settle()
  assert.equal((await wire(w, 'chat.message', msg)).status, 200)
  assert.equal(copies(b).at(-1).body.length, 16000)
  const oldest = { ...msg, n: 499, body: 'secret' }
  assert.equal((await wire(w, 'chat.message', oldest)).status, 200)
  assert.equal(copies(b).length, 2)
  assert.equal((await wire(w, 'chat.invite', invite)).result.state, 'open')
  assert.equal(copies(b).length, 2)
  const h = side(b)
  b.db.prepare("UPDATE fed_rooms SET peer_name='sam' WHERE kind='chat'").run()
  assert.equal((await wire(w, 'chat.end', {})).result.state, 'unknown')
  assert.equal(getHalf(b.db, h.id, h.user_id).state, 'open')
  assert.equal(sweepPeopleChats(b), 1)
})
