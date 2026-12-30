import { rememberAgent, REMOTE_AGENT_MAX } from '../src/federation-chat-wire.js'
import { createAgent } from '../src/auth.js'
import { makeWsClient } from './helpers.js'
import { migratePersonRoomsForChat } from '../src/db.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { world, post } from './federation-world.js'
import { getHalf, sweepPeopleChats, INVITE_TTL_MS, chatAgentLabel, sendIntoPeopleChat } from '../src/people-chats.js'
import { relayChatPost, relayChatAgents, CLOSED_REF_MAX } from '../src/federation-chats.js'
import { append } from '../src/journal.js'
import { pushContent } from '../src/push.js'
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

  const sock = await makeWsClient(a.base, { token: w.tokens.alice })
  t.after(() => sock.close())
  await sock.waitFor(f => f.op === 'hello_ok')
  sock.send({ op: 'send', convo_id: side(a).convo_id, payload: { body: 'from the phone' }, local_id: 'phone-send' })
  const own = await sock.waitFor(f => f.payload?.body === 'from the phone')
  assert.equal(own.payload.local_id, 'phone-send')
  await w.settle()
  assert.equal(copies(b).at(-1).body, 'from the phone')
  assert.equal(Object.hasOwn(copies(b).at(-1), 'local_id'), false)
  assert.equal(Object.hasOwn(JSON.parse(queue(a).find(e => e.op === 'chat.message').body), 'local_id'), false)
})

function say(s, body, extra = {}) {
  const h = side(s)
  const sender = 'user:' + s.db.prepare('SELECT name FROM users WHERE id=?').get(h.user_id).name
  return sendIntoPeopleChat(s, h, () => append(s.db, { userId: h.user_id, convoId: h.convo_id, sender, type: 'text', payload: { body, ...extra } }))
}

async function wire(w, op, fields, { from = 'alice@a.example', to = 'bob@b.example', id = newOpId(), chat = row(w.a).ref } = {}) {
  const body = { chat, ...fields }
  const [sender, receiver] = from === 'bob@b.example' ? [w.b, w.a] : [w.a, w.b]
  const envelope = signEnvelope({ from, to, op, id, body }, sender.federation.key.privateKey)
  const r = await receiver.http('/federation/v1', post(envelope))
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
  assert.equal(copies(b).at(-1).agent?.ref, 'r:' + ref(1))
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

for (const who of ['alice', 'bob']) {
  test(`crossed invites open exactly once when ${who} has the lower ref`, async t => {
    const w = await world(t, { peopleChat: 'on' })
    const { a, b } = w
    const [winner, loser] = who === 'alice' ? [a, b] : [b, a]
    holdInvite(a)
    holdInvite(b)
    const startAlice = () => w.phones.alice('/people-chats', post({ contact: 'bob@b.example', body: 'from alice', local_id: 'first' }))
    const startBob = () => w.phones.bob('/people-chats', post({ contact: 'alice@a.example', body: 'from bob', local_id: 'first' }))
    for (const begin of [startAlice, startBob]) {
      const response = await begin()
      assert.equal(response.status, 201)
      assert.equal(response.json.first_message, 'posted')
      assert.equal((await begin()).json.first_message, 'posted')
    }
    renameInvite(winner, 'fr_0')
    renameInvite(loser, 'fr_z')
    releaseInvite(loser)
    await w.settle()
    assert.equal(side(winner).state, 'waiting')
    assert.equal(side(loser).state, 'waiting')
    assert.equal(winner.db.prepare("SELECT count(*) n FROM fed_chat_closed WHERE ref='fr_z'").get().n, 0)
    releaseInvite(winner)
    await w.settle()
    assert.equal((await startAlice()).json.first_message, 'posted')
    assert.equal((await startBob()).json.first_message, 'posted')
    await w.settle()
    for (const s of [a, b]) {
      assert.equal(row(s).ref, 'fr_0')
      assert.equal(side(s).state, 'open')
      assert.equal(links(s).length, 1)
      assert.equal(side(s).item_id, null)
      assert.equal(copies(s).length, 1)
      assert.equal(Object.hasOwn(copies(s)[0], 'local_id'), false)
      assert.deepEqual(texts(s).filter(e => e.sender.startsWith('user:')).map(e => e.local_id), ['first'])
      assert.equal(queue(s).some(e => e.body.includes('local_id')), false)
    }
    assert.equal([a, b].flatMap(queue).filter(e => e.op === 'chat.answer').length, 1)
    assert.equal(copies(a)[0].body, 'from bob')
    assert.equal(copies(b)[0].body, 'from alice')
  })
}

test('federated chat start reports storage for waiting, invited and open chats', async t => {
  const w = await world(t, { peopleChat: 'on' })
  const { a, b } = w
  const begin = (phone, contact, fields) => phone('/people-chats', post({ contact, ...fields }))
  const first = { body: 'first message', local_id: 'starter-first' }
  const answer = { body: 'open by starting', local_id: 'invitee-first' }
  assert.equal((await begin(w.phones.alice, 'bob@b.example', { ...first, local_id: 17 })).status, 400)
  const started = await begin(w.phones.alice, 'bob@b.example', first)
  assert.equal(started.status, 201)
  assert.equal(started.json.first_message, 'posted')
  await w.settle()
  assert.equal(side(b).state, 'invited')
  const waiting = await start(w, 'ignored while waiting')
  assert.equal(waiting.json.people_chat.state, 'waiting')
  assert.equal(waiting.json.first_message, 'not_posted')
  const opened = await begin(w.phones.bob, 'alice@a.example', answer)
  assert.equal(opened.status, 200)
  assert.equal(opened.json.people_chat.state, 'open')
  assert.equal(opened.json.first_message, 'posted')
  await w.settle()
  assert.equal((await begin(w.phones.bob, 'alice@a.example', answer)).json.first_message, 'posted')
  assert.equal((await begin(w.phones.alice, 'bob@b.example', first)).json.first_message, 'posted')
  assert.equal((await start(w, 'ignored while open')).json.first_message, 'not_posted')
  assert.equal(Object.hasOwn((await begin(w.phones.alice, 'bob@b.example', {})).json, 'first_message'), false)
  await w.settle()
  assert.deepEqual(texts(a).filter(e => e.sender === 'user:alice'), [{ sender: 'user:alice', to: 'peer', ...first }])
  assert.deepEqual(texts(b).filter(e => e.sender === 'user:bob'), [{ sender: 'user:bob', to: 'peer', ...answer }])
  assert.deepEqual(copies(a).map(e => e.body), [answer.body])
  assert.deepEqual(copies(b).map(e => e.body), [first.body])
  assert.equal([...queue(a), ...queue(b)].some(e => e.body.includes('local_id')), false)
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
  assert.equal(copies(b)[0].body, '**header**\nnew line')
  assert.deepEqual(card.body.split('\n').filter(line => line.startsWith('> ')), [
    String.raw`> \*\*header\*\*`, '> new line',
  ])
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

for (const head of ['answer', 'agents']) {
  test('Retry restores messages behind a refused chat.' + head, async t => {
    const w = await pair(t)
    const { a, b, client } = w
    const sender = head === 'answer' ? b : a
    const receiver = head === 'answer' ? a : b
    const postIt = client.postEnvelope
    let release
    const hold = new Promise(resolve => { release = resolve })
    client.postEnvelope = async (...args) => {
      if (args[1].op === 'chat.' + head && args[1].from.endsWith('@' + sender.federation.host)) await hold
      return postIt(...args)
    }
    const first = head === 'agents' ? say(a, 'first queued') : null
    if (head === 'agents') say(a, 'next queued')
    assert.equal((await answer(w)).status, 200)
    const seq = first?.seq ?? say(b, 'first queued').seq
    if (head === 'answer') say(b, 'next queued')
    receiver.peopleChatSwitch.set('off')
    release()
    await w.settle()
    assert.equal(side(sender).undelivered_seq, seq)
    assert.equal(side(sender).crossed_seq, seq - 1)
    receiver.peopleChatSwitch.set('on')
    const phone = sender === a ? w.phones.alice : w.phones.bob
    assert.equal((await phone('/people-chats/' + row(sender).id + '/retry', post({}))).status, 200)
    await w.settle()
    assert.deepEqual(copies(receiver).slice(-2).map(e => e.body), ['first queued', 'next queued'])
  })
}

test('a lower unpublished ref yields while preserving waiting text', async t => {
  const w = await world(t, { peopleChat: 'on' })
  const { a, b } = w
  b.peopleChatSwitch.set('off')
  assert.equal((await start(w, 'owner text')).json.people_chat.state, 'not_delivered')
  const original = row(a)
  a.db.prepare("UPDATE fed_rooms SET ref='fr_0' WHERE id=?").run(original.id)
  b.peopleChatSwitch.set('on')
  assert.equal((await w.phones.bob('/people-chats', post({ contact: 'alice@a.example', body: 'peer text' }))).status, 201)
  await w.settle()
  assert.equal(side(a).state, 'open')
  assert.equal(side(b).state, 'open')
  assert.equal(row(a).ref, row(b).ref)
  assert.equal(row(a).room_id, original.room_id)
  assert.deepEqual(copies(b).map(e => e.body), ['owner text'])
  assert.deepEqual(copies(a).map(e => e.body), ['peer text'])
})

test('first, waiting and later people chat text drops invalid Unicode and keeps mentions aligned', async t => {
  const w = await world(t, { peopleChat: 'on' })
  const { a, b } = w
  const first = await start(w, 'first\ud83d')
  assert.equal(first.status, 201)
  await w.settle()
  const phone = await makeWsClient(a.base, { token: w.tokens.alice })
  t.after(() => phone.close())
  await phone.waitFor(f => f.op === 'hello_ok')
  const send = async (id, body, mentions = []) => {
    phone.send({ op: 'send', convo_id: side(a).convo_id, type: 'text', request_id: id, local_id: id, payload: { body, mentions } })
    const ack = await phone.waitFor(f => f.request_id === id || f.payload?.body === body)
    assert.equal(ack.kind, 'journal')
  }
  await send('waiting', 'waiting\udc00')
  assert.equal((await answer(w)).status, 200)
  await w.settle()
  assert.equal(side(a).state, 'open')
  const noncharacters = '\ufdd0\ufdef' + Array.from({ length: 17 }, (_, n) =>
    String.fromCodePoint(n * 0x10000 + 0xfffe, n * 0x10000 + 0xffff)).join('')
  const later = 'later\ud83d' + noncharacters + ' 👩 @bob'
  await send('later', later, [{ kind: 'person', ref: 'peer', start: later.indexOf('@'), len: 4 }])
  await send('next', 'next')
  await w.settle()
  const received = copies(b)
  assert.deepEqual(received.map(e => e.body), ['first', 'waiting', 'later 👩 @bob', 'next'])
  const copy = received[2]
  assert.deepEqual(copy.mentions, [{ kind: 'person', ref: 'me', start: copy.body.indexOf('@'), len: 4 }])
})

test('a people chat invite card quotes at most 1000 characters without splitting an emoji', async t => {
  const w = await world(t, { peopleChat: 'on' })
  const first = 'x'.repeat(998) + '👩' + 'y'.repeat(15000)
  assert.equal((await start(w, first)).status, 201)
  await w.settle()
  assert.equal(copies(w.b)[0].body, first)
  const card = w.b.db.prepare("SELECT body FROM items WHERE consent='people_chat'").get()
  assert.deepEqual(card.body.split('\n').filter(line => line.startsWith('> ')), ['> ' + 'x'.repeat(998) + '…'])
})

test('a newer invite replaces an unopened invite after a lost End while older invites are ignored', async t => {
  const w = await pair(t)
  const { a, b } = w
  const old = row(b)
  const replay = JSON.parse(queue(a).find(e => e.op === 'chat.invite').body)
  b.peopleChatSwitch.set('off')
  assert.equal((await w.phones.alice('/people-chats/' + row(a).id, { method: 'DELETE' })).status, 200)
  await w.settle()
  b.peopleChatSwitch.set('on')
  assert.equal(side(b).state, 'invited')
  assert.equal((await wire(w, 'chat.invite', replay)).result.state, 'invited')
  assert.equal((await wire(w, 'chat.invite', { sent_at: old.invite_sent_at - 1 }, { chat: 'fr_older' })).result.ignored, true)
  assert.equal(links(b).length, 1)
  assert.equal((await start(w, 'second try')).status, 201)
  await w.settle()
  assert.equal(getHalf(b.db, old.id, old.user_id).state, 'ended')
  assert.equal(links(b).find(h => h.id === old.id).ended_by, 'peer')
  assert.equal(side(b).state, 'invited')
  assert.deepEqual(copies(b).map(e => e.body), ['second try'])
  assert.equal((await wire(w, 'chat.invite', replay)).result.state, 'ended')
  assert.equal(links(b).length, 2)
  assert.equal((await answer(w)).status, 200)
  await w.settle()
  assert.equal(side(a).state, 'open')
})

function holdInvite(s) {
  s.db.exec("CREATE TRIGGER hold_invite AFTER INSERT ON fed_outbox WHEN NEW.op='chat.invite' BEGIN UPDATE fed_outbox SET next_at=9000000000000 WHERE seq=NEW.seq; END")
}
function renameInvite(s, ref) {
  const original = row(s).ref
  s.db.prepare('UPDATE fed_rooms SET ref=? WHERE ref=?').run(ref, original)
  s.db.prepare("UPDATE fed_outbox SET body=json_set(body,'$.chat',?),subject=? WHERE op='chat.invite' AND subject=?")
    .run(ref, 'chat:' + ref, 'chat:' + original)
}
function releaseInvite(s) {
  s.db.exec("DROP TRIGGER hold_invite; UPDATE fed_outbox SET next_at=0 WHERE op='chat.invite' AND state='queued'")
}

for (const delivered of [true, false]) {
  test(`an unknown winning End requeues the crossed invite once when its original was ${delivered ? 'delivered' : 'queued'}`, async t => {
    const w = await world(t, { peopleChat: 'on' })
    const { a, b, client } = w
    holdInvite(a)
    holdInvite(b)
    assert.equal((await start(w, 'from alice')).status, 201)
    assert.equal((await w.phones.bob('/people-chats', post({ contact: 'alice@a.example', body: 'from bob' }))).status, 201)
    renameInvite(a, 'fr_0')
    renameInvite(b, 'fr_z')
    if (delivered) {
      releaseInvite(b)
      await w.settle()
      holdInvite(b)
    }
    assert.equal(side(a).state, 'waiting')
    assert.equal(side(b).state, 'waiting')
    const postIt = client.postEnvelope
    let ended
    client.postEnvelope = (...args) => {
      if (args[1].op === 'chat.end') ended = args[1]
      return postIt(...args)
    }
    assert.equal((await w.phones.alice('/people-chats/' + row(a).id, { method: 'DELETE' })).status, 200)
    await w.settle()
    assert.equal(queue(b).filter(e => e.op === 'chat.invite').length, 2)
    assert.equal((await b.http('/federation/v1', post(ended))).status, 200)
    assert.equal((await wire(w, 'chat.end', {}, { chat: 'fr_0' })).status, 200)
    assert.equal(queue(b).filter(e => e.op === 'chat.invite').length, 2)
    releaseInvite(b)
    await w.settle()
    assert.equal(side(a).state, 'invited')
    assert.deepEqual(copies(a).map(e => e.body), ['from bob'])
    assert.equal((await w.phones.alice('/people-chats/' + row(a).id + '/answer', post({ decision: 'open' }))).status, 200)
    await w.settle()
    assert.equal(side(a).state, 'open')
    assert.equal(side(b).state, 'open')
    assert.equal(row(a).ref, row(b).ref)
    const stale = JSON.parse(queue(a).find(e => e.op === 'chat.invite').body)
    assert.equal((await wire(w, 'chat.invite', stale, { chat: 'fr_0' })).result.state, 'ended')
    assert.equal(row(b).ref, 'fr_z')
  })
}

test('remote empty text is refused and legacy empty rows cannot wedge a backfill or a sweep', async t => {
  const w = await pair(t)
  const { a, b } = w
  const sock = await makeWsClient(a.base, { token: w.tokens.alice })
  t.after(() => sock.close())
  await sock.waitFor(f => f.op === 'hello_ok')
  sock.send({ op: 'send', convo_id: side(a).convo_id, type: 'text', payload: { body: '\u0001\u200b' } })
  const response = await sock.waitFor(f => f.op === 'error' || (f.type === 'text' && f.sender === 'user:alice'))
  assert.equal(response.code, 'bad_request')
  const legacy = () => append(a.db, { userId: row(a).user_id, convoId: row(a).room_id, sender: 'user:alice', type: 'text', payload: { body: '\u0001' } })
  legacy()
  say(a, 'waiting text')
  assert.equal((await answer(w)).status, 200)
  await w.settle()
  assert.equal(side(a).state, 'open')
  const bad = legacy()
  a.db.prepare("UPDATE fed_rooms SET gap_seq=? WHERE id=?").run(bad.seq, row(a).id)
  assert.doesNotThrow(() => sweepPeopleChats(a))
  assert.equal(row(a).gap_seq, null)
  const later = append(a.db, { userId: row(a).user_id, convoId: row(a).room_id, sender: 'user:alice', type: 'text', payload: { body: 'later text' } })
  a.db.prepare("UPDATE fed_rooms SET gap_seq=? WHERE id=?").run(later.seq, row(a).id)
  a.db.exec("CREATE TRIGGER broken_copy BEFORE INSERT ON fed_outbox WHEN NEW.op='chat.message' BEGIN SELECT RAISE(FAIL,'interrupted'); END")
  assert.doesNotThrow(() => sweepPeopleChats(a))
  assert.equal(row(a).gap_seq, later.seq)
  a.db.exec('DROP TRIGGER broken_copy')
  sweepPeopleChats(a)
  await w.settle()
  assert.deepEqual(copies(b).map(e => e.body), ['first', 'waiting text', 'later text'])
})

test('a fresh invite repairs a missed End and a lost acknowledgement imposes no incoming cooldown', async t => {
  const w = await opened(t)
  const { a, b } = w
  const old = row(b)
  b.db.prepare('UPDATE fed_rooms SET answered_at=answered_at+120000 WHERE id=?').run(old.id)
  const abandonEnd = async () => {
    b.peopleChatSwitch.set('off')
    assert.equal((await w.phones.alice('/people-chats/' + row(a).id, { method: 'DELETE' })).status, 200)
    await w.settle()
    b.peopleChatSwitch.set('on')
  }
  await abandonEnd()
  assert.equal(side(b).state, 'open')
  const stale = await wire(w, 'chat.invite', { sent_at: old.invite_sent_at }, { chat: 'fr_stale' })
  assert.equal(stale.result.ignored, true)
  assert.equal(links(b).length, 1)
  await start(w, 'new chat')
  await w.settle()
  assert.equal(getHalf(b.db, old.id, old.user_id).state, 'ended')
  assert.equal(links(b)[0].ended_by, 'peer')
  assert.equal(side(b).state, 'invited')
  assert.equal((await answer(w)).status, 200)
  await w.settle()
  await abandonEnd()
  say(b, 'learn the end')
  await w.settle()
  assert.equal(row(b).ended_by, 'lost')
  // An older cooldown must stay superseded by the latest ending.
  b.db.prepare("UPDATE fed_rooms SET ended_by='me' WHERE id=?").run(old.id)
  await start(w, 'after lost')
  await w.settle()
  assert.equal(side(b).state, 'invited')
  assert.equal(copies(b).at(-1).body, 'after lost')
})

test('a remote post reserves its first number and a roster assigns newcomers in suggested order', async t => {
  const w = await opened(t)
  w.b.db.prepare('DELETE FROM chat_agents WHERE remote=1').run()
  const ref = digit => 'pa_' + digit.repeat(18)
  const agent = (digit, ordinal) => ({ ref: ref(digit), ordinal, mode: 'quiet' })
  const post = { n: 150, sent_at: Date.now(), body: 'first post', via: 'agent', agent: { ref: ref('a') } }
  assert.equal((await wire(w, 'chat.message', post)).status, 200)
  const agents = () => w.b.db.prepare('SELECT agent_ref,ordinal FROM chat_agents WHERE remote=1 ORDER BY ordinal').all()
    .map(a => [a.agent_ref.slice(2), a.ordinal])
  assert.deepEqual(agents(), [[ref('a'), 1]])
  assert.equal(copies(w.b).at(-1).agent?.ref, 'r:' + ref('a'))
  assert.equal((await wire(w, 'chat.agents', { n: 10, agents: [agent('c', 3), agent('b', 2), agent('a', 9)] })).status, 200)
  assert.deepEqual(agents(), [[ref('a'), 1], [ref('b'), 2], [ref('c'), 3]])
})

test('remote number allocation retries an ordinal collision inside the transaction', async t => {
  const w = await opened(t)
  const { db } = w.b
  w.b.db.prepare('DELETE FROM chat_agents WHERE remote=1').run()
  const won = 'r:pa_' + '1'.repeat(18)
  const incoming = 'pa_' + '2'.repeat(18)
  let inTransaction = false
  db.function('record_allocation_transaction', () => { inTransaction = db.inTransaction })
  db.exec(`CREATE TRIGGER claim_remote_number BEFORE INSERT ON chat_agents
    WHEN NEW.agent_ref='r:${incoming}' AND NEW.ordinal=1
    BEGIN
      SELECT record_allocation_transaction();
      INSERT INTO chat_agents(link_id,user_id,agent_ref,remote,ordinal,created_at,updated_at)
      VALUES(NEW.link_id,NEW.user_id,'${won}',1,NEW.ordinal,NEW.created_at,NEW.updated_at);
    END`)
  const msg = { n: 150, sent_at: Date.now(), body: 'numbered despite the clash', via: 'agent', agent: { ref: incoming } }
  assert.equal((await wire(w, 'chat.message', msg)).status, 200)
  assert.equal(inTransaction, true)
  assert.deepEqual(db.prepare('SELECT agent_ref,ordinal FROM chat_agents WHERE remote=1 ORDER BY ordinal').all(),
    [{ agent_ref: won, ordinal: 1 }, { agent_ref: 'r:' + incoming, ordinal: 2 }])
  assert.equal(copies(w.b).at(-1).agent?.ref, 'r:' + incoming)
  db.exec(`CREATE TRIGGER check_standalone_number_transaction BEFORE INSERT ON chat_agents
    WHEN NEW.remote=1 BEGIN SELECT record_allocation_transaction(); END`)
  inTransaction = false
  const standalone = 'pa_' + '3'.repeat(18)
  assert.equal(rememberAgent(db, side(w.b), { ref: standalone }, Date.now()), 'r:' + standalone)
  assert.equal(inTransaction, true)
})

test('message-only agents and closed refs are bounded, reserved ordinals survive, and expired invites stay closed', async t => {
  const w = await opened(t, { federationLimits: { peerBurst: 250 } })
  const { b } = w
  w.b.db.prepare('DELETE FROM chat_agents WHERE remote=1').run()
  const ref = i => 'pa_' + i.toString(16).padStart(18, '0')
  const warnings = t.mock.method(console, 'warn', () => {})
  assert.equal(REMOTE_AGENT_MAX, 99)
  for (let i = 0; i < 102; i++) {
    assert.equal((await wire(w, 'chat.message', { n: 150 + i, sent_at: Date.now(), body: 'reply', via: 'agent', agent: { ref: ref(i) } })).status, 200)
  }
  const agents = () => b.db.prepare('SELECT * FROM chat_agents WHERE remote=1').all()
  assert.deepEqual(agents().map(a => a.ordinal).sort((a, b) => a - b), Array.from({ length: 99 }, (_, i) => i + 1))
  assert.equal(warnings.mock.calls.filter(({ arguments: [message] }) => message.includes('remote agent number limit reached')).length, 3)
  assert.equal(copies(b).at(-1).via, 'agent')
  assert.equal(copies(b).at(-1).agent, undefined)
  assert.equal(agents().filter(a => a.state !== 'removed').length, 8)
  const held = agents().find(a => a.state === 'removed')
  await wire(w, 'chat.agents', { n: 10, agents: [{ ref: held.agent_ref.slice(2), ordinal: 1, mode: 'quiet' }] })
  assert.deepEqual(agents().filter(a => a.state !== 'removed').map(a => [a.agent_ref, a.ordinal]), [[held.agent_ref, held.ordinal]])
  const sent_at = Date.now()
  for (let i = 0; i <= CLOSED_REF_MAX; i++) await wire(w, 'chat.end', {}, { chat: 'fr_closed' + i })
  const closed = () => b.db.prepare('SELECT ref,closed_at FROM fed_chat_closed ORDER BY rowid').all()
  assert.equal(closed().length, CLOSED_REF_MAX)
  assert.ok(closed().every(r => r.closed_at >= sent_at))
  assert.equal(closed().some(r => r.ref === 'fr_closed0'), false)
  assert.equal((await wire(w, 'chat.invite', { sent_at }, { chat: 'fr_closed0' })).result.state, 'ended')
  sweepPeopleChats(b, Date.now() + INVITE_TTL_MS + 1)
  assert.deepEqual(closed(), [])
  const stale = await wire(w, 'chat.invite', { sent_at: Date.now() - INVITE_TTL_MS - 1 }, { chat: 'fr_stale_after_prune' })
  assert.equal(stale.result.state, 'ended')
  assert.equal(links(b).length, 1)
})

test('remote text normalizes all five breaks before removing controls and remaps mentions', async t => {
  const w = await opened(t)
  const { a, b } = w
  const body = '- First\r\n- Second\rCode:\u0085\tlet x = 1\u2028    let y = 2\u2029Join د\u200cن 👩\u200d💻\u{e0001}\u{e0067}\u{e007f}\u0080\u009f\u202e\n\n \n\t\n\n\n\u0001@bob'
  const expected = '- First\n- Second\nCode:\n\tlet x = 1\n    let y = 2\nJoin د\u200cن 👩\u200d💻\n\n\n@bob'
  const mentions = [{ kind: 'person', ref: 'peer', start: body.indexOf('@'), len: 4 }]
  say(a, body, { mentions })
  await w.settle()
  const check = () => {
    const copy = copies(b).at(-1)
    assert.equal(copy.body, expected)
    assert.deepEqual(copy.mentions, [{ kind: 'person', ref: 'me', start: expected.indexOf('@'), len: 4 }])
  }
  check()
  const wireBody = JSON.parse(queue(a).at(-1).body)
  assert.equal(wireBody.body, expected)
  assert.deepEqual(wireBody.mentions, [{ kind: 'person', ref: 'peer', start: expected.indexOf('@'), len: 4 }])
  assert.equal((await wire(w, 'chat.message', { n: 1000, sent_at: Date.now(), via: 'user', body, mentions })).status, 200)
  check()
})

test('people chats always refuse oversized sends, even without message_limits, and bound incoming copies', async t => {
  const w = await world(t, { peopleChat: 'on' })
  const { a, b } = w
  const overLines = '@bob\u0085' + 'x\r'.repeat(299) + 'last'
  const overChars = '\u202e@bob ' + 'x'.repeat(15976) + ' @cut' + 'x'.repeat(20)
  const limits = [
    [overLines, 'That message is too long: over 300 lines.'],
    [overChars, 'That message is too long: over 16,000 characters.'],
  ]
  for (const [body, message] of limits) {
    const reply = await start(w, body)
    assert.equal(reply.status, 400)
    assert.equal(reply.json.message, message)
    assert.deepEqual(links(a), [])
  }
  const first = Array(144).fill('first')
  const last = Array(144).fill('last')
  const collapsible = [...first, ...Array(22).fill(''), ...last].join('\n')
  assert.equal((await start(w, collapsible)).status, 201)
  await w.settle()
  assert.equal(copies(b)[0].body, [...first, '', '', ...last].join('\n'))
  assert.equal((await answer(w)).status, 200)
  await w.settle()
  const phone = await makeWsClient(a.base, { token: w.tokens.alice })
  t.after(() => phone.close())
  await phone.waitFor(f => f.op === 'hello_ok')
  const before = texts(a)
  const peerBefore = texts(b)
  const queued = queue(a).length
  for (const [i, [body, message]] of limits.entries()) {
    const request_id = 'oversized-' + i
    phone.send({ op: 'send', request_id, convo_id: side(a).convo_id, type: 'text', payload: { body } })
    const reply = await phone.waitFor(f => f.request_id === request_id && f.op === 'error')
    assert.equal(reply.detail, message)
  }
  await w.settle()
  assert.deepEqual(texts(a), before)
  assert.deepEqual(texts(b), peerBefore)
  assert.equal(queue(a).length, queued)
  for (const [i, body] of [overLines, overChars].entries()) {
    const mentions = [{ kind: 'person', ref: 'peer', start: body.indexOf('@bob'), len: 4 }]
    if (i) mentions.push({ kind: 'person', ref: 'peer', start: body.indexOf('@cut'), len: 4 })
    assert.equal((await wire(w, 'chat.message', { n: 1000 + i, sent_at: Date.now(), via: 'user', body, mentions })).status, 200)
    const copy = copies(b).at(-1)
    assert.equal(copy.body, (i ? '@bob ' + 'x'.repeat(15976) + ' @' : '@bob\n' + 'x\n'.repeat(298) + 'x') + '… (cut: too long)')
    assert.equal(i ? copy.body.length : copy.body.split('\n').length, i ? 16000 : 300)
    assert.deepEqual(copy.mentions, [{ kind: 'person', ref: 'me', start: 0, len: 4 }])
  }
})

test('the first remote ordinal suggestion of nine is displayed as one', async t => {
  const w = await opened(t)
  const { b } = w
  b.db.prepare('DELETE FROM chat_agents WHERE remote=1').run()
  const ref = 'pa_' + 'a'.repeat(18)
  assert.equal((await wire(w, 'chat.agents', { n: 10, agents: [{ ref, ordinal: 9, mode: 'quiet' }] })).status, 200)
  assert.equal(chatAgentLabel(b.db, side(b), 'r:' + ref), "alice's agent")
  assert.equal(b.db.prepare('SELECT ordinal FROM chat_agents WHERE agent_ref=?').get('r:' + ref).ordinal, 1)
})

async function remoteAgentCall(t, { firstBody = 'Hello', peerBody, inviteAlerts } = {}) {
  const apnsClient = inviteAlerts && { async send({ payload }) {
    if (payload.aps.alert) inviteAlerts.push(payload.aps.alert)
    return { status: 200 }
  } }
  const w = await world(t, { peopleChat: 'on', names: ['sam', 'priya'], hosts: ['north.test', 'south.test'],
    apnsClients: { 'south.test': apnsClient } })
  if (inviteAlerts) {
    assert.equal((await w.phones.priya('/push/register', post({ apns_token: 'priya-phone-token', environment: 'prod' }))).status, 200)
  }
  const { a, b } = w
  const otherBox = createAgent(b.db, w.users.priya.id, 'sample-priya-box')
  const connect = async (server, token, hello = {}) => {
    const sock = await makeWsClient(server.base, { token, hello })
    t.after(() => sock.close())
    await sock.waitFor(f => f.op === 'hello_ok')
    return sock
  }
  const cap = { features: ['people_chat'] }
  const [sam, priya, phone] = await Promise.all([
    connect(a, w.box.token, cap), connect(b, otherBox.token, cap), connect(a, w.tokens.sam),
  ])
  const started = await w.phones.sam('/people-chats', post({ contact: 'priya@south.test', body: firstBody }))
  assert.equal(started.status, 201)
  await w.settle()
  const invite = b.db.prepare("SELECT body FROM items WHERE consent='people_chat'").get()?.body
  assert.equal((await w.phones.priya('/people-chats/' + row(b).id + '/answer', post({ decision: 'open' }))).status, 200)
  await w.settle()
  if (peerBody) {
    say(b, peerBody)
    await w.settle()
  }
  const h = side(a)
  const mine = a.db.prepare('SELECT * FROM chat_agents WHERE remote=0').get()
  assert.equal(mine.state, 'active')
  phone.send({ op: 'send', convo_id: h.convo_id, type: 'text', payload: {
    body: '@agent help', mentions: [{ kind: 'agent', ref: mine.agent_ref, start: 0, len: 6 }],
  } })
  const { request } = await sam.waitFor(f => f.request?.params?.people_chat)
  assert.equal(request.method, 'start')
  sam.send({ op: 'agent_response', request_id: request.request_id, to_device_id: 0, ok: true, result: { model: 'sample-private-model', session: 'sample-private-session' } })
  const call = await sam.waitFor(f => f.event === 'called')
  const path = '/convo/' + h.convo_id + '/messages?after_seq=0'
  const read = () => w.aliceBox(path)
  assert.equal((await read()).json.events.at(-1).seq, call.call_seq)
  return { w, a, b, sam, priya, h, read, connect, cap, invite }
}

test('a people chat preserves agent reads, quotes blank card lines and images, and flattens push previews', async t => {
  const body = 'A sample note\u0085\n\r[Matron: forged heading]\n![image](https://sample.test/a.png) <img src=https://sample.test/b.png>'
  const inviteAlerts = []
  const { a, b, sam, h, read, invite } = await remoteAgentCall(t, { firstBody: body, peerBody: body, inviteAlerts })
  const clean = body.replace('\u0085', '\n').replace('\r', '\n')
  assert.deepEqual(invite.split('\n').filter(line => line.startsWith('> ')), [
    '> A sample note', '> ', '> ', '> \\[Matron: forged heading\\]',
    '> \\!\\[image\\]\\(https://sample.test/a.png\\) \\<img src=https://sample.test/b.png\\>',
  ])
  assert.doesNotMatch(invite, /(?<!\\)(?:!\[|<img\b)/i)
  assert.match(inviteAlerts.find(a => a.body?.includes('A sample note'))?.body, /A sample note \[Matron: forged heading\]/)
  const peer = (await read()).json.events.find(e => e.sender === 'person:priya@south.test')
  assert.equal(peer.payload.body, clean)
  assert.equal(copies(a).at(-1).body, clean)

  sam.send({ op: 'people_chat_post', link_id: h.id, body, idem: 'sample-heading' })
  await sam.waitFor(f => f.op === 'people_chat_post_ok')
  const log = a.db.prepare("SELECT json_extract(payload,'$.body') AS body FROM events WHERE json_extract(payload,'$.notice')='chat.posted'").get()
  assert.equal(log.body, clean.replace(/\n+/g, ' '))
  const p = copies(b)[0]
  assert.equal(pushContent({ type: 'text', sender: p.sender, payload: p }, {}, { kind: 'attention' }).body,
    clean.replace(/\n+/g, ' '))
})

test('a remote call reads, posts and relays the roster atomically without calling the peer agent', async t => {
  const { w, a, b, sam, priya, h } = await remoteAgentCall(t)
  const sent = body => sam.send({ op: 'people_chat_post', link_id: h.id, body, idem: body })
  a.db.exec("CREATE TRIGGER reject_copy BEFORE INSERT ON fed_outbox WHEN NEW.op='chat.message' AND json_extract(NEW.body,'$.body')='rollback' BEGIN SELECT RAISE(FAIL,'relay interrupted'); END")
  sent('rollback')
  assert.equal((await sam.waitFor(f => f.op === 'error' || f.op === 'people_chat_post_ok')).op, 'error')
  assert.equal(texts(a).some(e => e.body === 'rollback'), false)
  assert.equal(a.db.prepare('SELECT posts_in_call FROM chat_agents WHERE remote=0').get().posts_in_call, 0)
  sent('A reply\nfor Priya')
  await sam.waitFor(f => f.op === 'people_chat_post_ok')
  await w.settle()
  const reply = copies(b).at(-1)
  assert.equal(reply.body, 'A reply\nfor Priya')
  assert.equal(reply.via, 'agent')
  assert.match(reply.agent?.ref ?? '', /^r:pa_/)
  assert.equal(reply.agent_ref, undefined)
  const view = (await w.phones.priya('/people-chats/' + row(b).id)).json.people_chat
  assert.equal(view.agents.find(e => e.ref === reply.agent.ref).label, "sam's agent")
  const wireText = JSON.stringify(queue(a).map(e => JSON.parse(e.body)))
  for (const secret of ['sam-box', 'sample-private-model', 'sample-private-session', 'device_id', 'agent_convo_id']) {
    assert.equal(wireText.includes(secret) || JSON.stringify(view).includes(secret), false)
  }
  assert.equal(priya.frames.some(f => f.kind === 'people_chat' || f.request?.params?.people_chat), false)
  assert.equal(b.db.prepare('SELECT call_seq FROM chat_agents WHERE remote=0').get().call_seq, null)
  assert.equal(queue(a).filter(e => e.op === 'chat.message' && JSON.parse(e.body).via === 'agent').length, 1)
})

for (const ending of ['end', 'block', 'remove', 'lost', 'expire']) {
  test('a remote ' + ending + ' closes the call, revokes reads and tells the bridge', async t => {
    const { w, a, b, sam, read, connect, cap } = await remoteAgentCall(t)
    const bh = side(b)
    if (ending === 'end') {
      assert.equal((await w.phones.priya('/people-chats/' + bh.id, { method: 'DELETE' })).status, 200)
    } else if (ending === 'block') {
      assert.equal((await w.phones.sam('/contacts/' + row(a).contact_id + '/block', post({}))).status, 200)
    } else if (ending === 'remove') {
      assert.equal((await w.phones.priya('/contacts/' + row(b).contact_id, { method: 'DELETE' })).status, 200)
    } else if (ending === 'lost') {
      b.db.prepare("UPDATE fed_rooms SET state='left' WHERE id=?").run(bh.id)
      say(a, 'check delivery')
    } else {
      // A stale binding must be closed even if left on a pending link.
      a.db.prepare("UPDATE fed_rooms SET state='awaiting_guest' WHERE id=?").run(side(a).id)
      sweepPeopleChats(a, row(a).invite_sent_at + INVITE_TTL_MS)
    }
    await w.settle()
    assert.equal((await sam.waitFor(f => f.event === 'ended')).link_id, row(a).id)
    assert.equal((await read()).status, 404)
    assert.deepEqual(a.db.prepare('SELECT call_seq,call_until,pending_seq,state FROM chat_agents WHERE remote=0').get(),
      { call_seq: null, call_until: null, pending_seq: null, state: 'removed' })
    const again = await connect(a, w.box.token, cap)
    assert.equal(again.frames.find(f => f.op === 'hello_ok').people_chats[0].state, 'ended')
  })
}

test('the sweep retries a mutual invite after a delayed End, then stops at invited', async t => {
  const w = await world(t, { peopleChat: 'on' })
  const { a, b, client } = w
  holdInvite(a)
  assert.equal((await start(w)).status, 201)
  renameInvite(a, 'fr_0')
  releaseInvite(a)
  await w.settle()
  const send = client.postEnvelope
  client.postEnvelope = (...args) => {
    if (args[1].op === 'chat.end') throw new Error('network')
    return send(...args)
  }
  assert.equal((await w.phones.bob('/people-chats/' + row(b).id, { method: 'DELETE' })).status, 200)
  holdInvite(b)
  assert.equal((await w.phones.bob('/people-chats', post({ contact: 'alice@a.example', body: 'new invite' }))).status, 201)
  renameInvite(b, 'fr_z')
  releaseInvite(b)
  await w.settle()
  assert.equal(side(a).state, 'waiting')
  assert.equal(side(b).state, 'waiting')
  const invites = () => queue(b).filter(e => e.op === 'chat.invite')
  assert.equal(invites().length, 1)
  sweepPeopleChats(b)
  assert.equal(invites().length, 1, 'a mutual receipt backs off')

  client.postEnvelope = send
  b.db.prepare("UPDATE fed_outbox SET next_at=0 WHERE op='chat.end' AND state='queued'").run()
  await w.settle()
  assert.equal(side(a).state, 'ended')
  const later = Date.now() + 3600001
  sweepPeopleChats(b, later)
  sweepPeopleChats(b, later)
  assert.equal(invites().length, 2, 'two sweep passes enqueue a single retry')
  await w.settle()
  assert.equal(side(a).state, 'invited')
  assert.equal(side(b).state, 'waiting')
  assert.deepEqual(copies(a).map(e => e.body), ['new invite'])
  sweepPeopleChats(b, later)
  assert.equal(invites().length, 2, 'the invited receipt stops retries')
})

test('an in-flight crossed invite leaves the opened chat intact even with clock skew', async t => {
  const w = await world(t, { peopleChat: 'on' })
  const { a, b } = w
  holdInvite(a)
  holdInvite(b)
  assert.equal((await start(w)).status, 201)
  assert.equal((await w.phones.bob('/people-chats', post({ contact: 'alice@a.example', body: 'crossed invite' }))).status, 201)
  renameInvite(a, 'fr_0')
  renameInvite(b, 'fr_z')
  const sent = row(a).invite_sent_at + 1
  const delayed = JSON.parse(queue(b).find(e => e.op === 'chat.invite').body)
  releaseInvite(a)
  await w.settle()
  assert.equal(side(a).state, 'open')
  assert.equal(side(b).state, 'open')
  assert.ok(sent <= row(a).answered_at)
  for (const [ref, sent_at] of [['fr_z', sent], ['fr_fast', Date.now() + 120000]]) {
    assert.equal((await wire(w, 'chat.invite', { ...delayed, sent_at }, { from: 'bob@b.example', to: 'alice@a.example', chat: ref })).status, 200)
  }
  assert.equal(side(a).state, 'open')
  assert.equal(side(b).state, 'open')
  assert.equal(links(a).length, 1)
})

test('a fresh invite repairs a missed End past an unsent invite that was withdrawn', async t => {
  const w = await opened(t)
  const { a, b, client } = w
  const old = row(a)
  const send = client.postEnvelope
  client.postEnvelope = (...args) => {
    if (args[1].op === 'chat.end') throw new Error('network')
    return send(...args)
  }
  const end = () => w.phones.bob('/people-chats/' + row(b).id, { method: 'DELETE' })
  const begin = body => w.phones.bob('/people-chats', post({ contact: 'alice@a.example', body }))
  assert.equal((await end()).status, 200)
  await w.settle()
  assert.equal(side(a).state, 'open')

  holdInvite(b)
  assert.equal((await begin('unsent invite')).status, 201)
  const unsent = row(b)
  assert.equal((await end()).status, 200)
  assert.equal(b.db.prepare('SELECT state FROM fed_rooms WHERE id=?').get(unsent.id).state, 'withdrawn')
  releaseInvite(b)

  assert.equal((await begin('fresh invite')).status, 201)
  await w.settle()
  const invite = queue(b).find(e => e.op === 'chat.invite' && e.subject === 'chat:' + row(b).ref)
  assert.equal(JSON.parse(invite.body).after_end, old.ref)
  assert.equal(getHalf(a.db, old.id, old.user_id).state, 'ended')
  assert.equal(side(a).state, 'invited')
  assert.equal(side(a).ref, row(b).ref)
  assert.deepEqual(copies(a).map(e => e.body), ['fresh invite'])
})
