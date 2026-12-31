// The number on an app's Chats entry (src/people-chat-unread.js): the user's
// people chats with something new in them. Chats, not messages.
import test from 'node:test'
import assert from 'node:assert/strict'
import { world, settle, post, say, start, peerHalf } from './people-chat-world.js'
import { scene } from './people-chat-to-world.js'
import { makeWsClient } from './helpers.js'
import { append, appendAndBroadcast, upsertConversation } from '../src/journal.js'
import { peopleChatUnread, PEOPLE_CHAT_UNREAD_SQL } from '../src/people-chat-unread.js'

const FEATURE = 'people_chat_unread_v1'
const PEOPLE = ['sam', 'priya', 'carol']

async function app(t, w, who, features = [FEATURE]) {
  const sock = await makeWsClient(w.s.base, { token: w.tokens[who], cursor: null, hello: features ? { features } : {} })
  t.after(() => sock.close())
  sock.hello = await sock.waitFor((f) => f.op === 'hello_ok')
  sock.counts = () => sock.frames.filter((f) => f.kind === 'people_chat_unread').map((f) => f.count)
  sock.count = () => sock.counts().at(-1) ?? sock.hello.people_chat_unread
  return sock
}
const snapshotCount = async (w, who) => (await w[`${who}Phone`]('/snapshot')).json.people_chat_unread
const count = (w, who) => peopleChatUnread(w.s.db, w[who].id)

// A chat `from` started and `to` opened, both read up to now.
async function chat(w, from = 'sam', to = 'priya') {
  const made = await start(w, from, to)
  assert.equal(made.status, 201, JSON.stringify(made.json))
  const id = made.json.people_chat.id
  const opened = await w[`${to}Phone`](`/people-chats/${id}/answer`, post({ decision: 'open' }))
  assert.equal(opened.status, 200, JSON.stringify(opened.json))
  const convo = (who) => w.s.db.prepare('SELECT convo_id FROM chat_sides WHERE id=? AND user_id=?').get(id, w[who].id).convo_id
  return { id, convo, a: convo(from), b: convo(to) }
}
async function read(w, sock, who, convoId) {
  const before = sock.frames.length
  sock.send({ op: 'read_marker', convo_id: convoId, up_to_seq: null })
  await sock.waitFor((f) => sock.frames.indexOf(f) >= before && f.type === 'read_marker' && f.convo_id === convoId)
}
const put = (w, who, convoId, sender, payload) => appendAndBroadcast(w.s.db, w.s.hub, { userId: w[who].id, convoId, sender, type: 'text', payload })
const mark = (w, who, convoId, unread) => w[`${who}Phone`]('/unread-marks', post({ convo_ids: [convoId], unread }))

async function setup(t) {
  const w = await world(t)
  const socks = {}
  for (const who of PEOPLE) socks[who] = await app(t, w, who)
  w.ws.carol = socks.carol
  return { w, socks }
}

test('announced to an app that offers it, with 0 when there is nothing', async (t) => {
  const { w, socks } = await setup(t)
  assert.equal(socks.sam.hello.features[FEATURE], true)
  assert.equal(socks.sam.hello.people_chat_unread, 0)
  assert.equal(await snapshotCount(w, 'sam'), 0)
})

test('counts chats, not messages; only the other person’s posts; each user their own', async (t) => {
  const { w, socks } = await setup(t)
  const one = await chat(w)
  const two = await chat(w, 'sam', 'carol')
  for (const [s, c] of [['priya', one.b], ['carol', two.b]]) await read(w, socks[s], s, c)
  await say(w, 'sam', one.a, { body: 'one' })
  await say(w, 'sam', one.a, { body: 'two' })
  await socks.priya.waitFor(() => socks.priya.count() === 1)
  assert.equal(count(w, 'priya'), 1)
  assert.equal(count(w, 'sam'), 0, 'the reader’s own posts')
  assert.equal(count(w, 'carol'), 0, 'not in that chat')
  assert.deepEqual(socks.sam.counts(), [], 'nothing changed for sam')
  await say(w, 'priya', one.b, { body: 'hi' })
  await socks.sam.waitFor(() => socks.sam.count() === 1)
  await say(w, 'sam', two.a, { body: 'hi carol' })
  await socks.carol.waitFor(() => socks.carol.count() === 1)
  assert.equal(count(w, 'sam'), 1)
  const carolConvo = w.s.db.prepare('SELECT convo_id FROM chat_sides WHERE id=? AND user_id=?').get(two.id, w.carol.id).convo_id
  await say(w, 'carol', carolConvo, { body: 'hello' })
  await socks.sam.waitFor(() => socks.sam.count() === 2)
  assert.equal(await snapshotCount(w, 'sam'), 2)
})

test('reading takes a chat off the number, and a reconnect gets it in hello_ok', async (t) => {
  const { w, socks } = await setup(t)
  const c = await chat(w)
  await say(w, 'sam', c.a, { body: 'one' })
  await socks.priya.waitFor(() => socks.priya.count() === 1)
  assert.equal((await app(t, w, 'priya')).hello.people_chat_unread, 1)
  await read(w, socks.priya, 'priya', c.b)
  await socks.priya.waitFor(() => socks.priya.count() === 0)
  assert.equal((await app(t, w, 'priya')).hello.people_chat_unread, 0)
})

test('own agent’s posts and private rows never count; the other person’s agent’s do', async (t) => {
  const { w, socks } = await setup(t)
  const c = await chat(w)
  await read(w, socks.priya, 'priya', c.b)
  put(w, 'priya', c.b, 'agent:chat', { body: 'my own agent answers' })
  put(w, 'priya', c.b, 'journal', { body: 'for me alone', notice: 'chat.private' })
  put(w, 'priya', c.b, 'journal', { body: 'Your agent has a question', notice: 'chat.work', work_state: 'question' })
  put(w, 'priya', c.b, 'journal', { body: 'a quiet line', notice: 'chat.work', silent: true })
  await settle()
  assert.equal(count(w, 'priya'), 0)
  put(w, 'priya', c.b, 'person:sam', { body: 'from their agent', via: 'agent', sent_at: Date.now() })
  assert.equal(count(w, 'priya'), 1)
  await read(w, socks.priya, 'priya', c.b)
  put(w, 'priya', c.b, 'person:sam', { body: 'folded', via: 'agent', sent_at: Date.now(), notice: { kind: 'chat.own_agent', weight: 'fold' } })
})

test('a folded post never counts, even on a row the reader’s own agent marked', async (t) => {
  const { w, socks } = await setup(t)
  const c = await chat(w)
  await read(w, socks.priya, 'priya', c.b)
  const fold = { kind: 'chat.own_agent', weight: 'fold' }
  put(w, 'priya', c.b, 'person:sam', { body: 'to my own agent', via: 'user', sent_at: Date.now(), notice: fold })
  put(w, 'priya', c.b, 'person:sam', { body: 'its folded answer', via: 'agent', sent_at: Date.now(), notice: fold })
  assert.equal(count(w, 'priya'), 0)
  put(w, 'priya', c.b, 'agent:chat', { body: 'my own agent answers me' })
  assert.ok(w.s.db.prepare('SELECT unread_count AS n FROM conversations WHERE id=?').get(c.b).n > 0, 'the row is marked')
  assert.equal(count(w, 'priya'), 0, 'not marked by the other person')
  put(w, 'priya', c.b, 'person:sam', { body: 'to you', via: 'user', sent_at: Date.now() })
  assert.equal(count(w, 'priya'), 1)
})

test('an invite put off with Not now does not count, marked by hand or not: its row shows no mark', async (t) => {
  const { w, socks } = await setup(t)
  const made = await start(w, 'sam', 'priya', 'hello')
  const id = made.json.people_chat.id
  await socks.priya.waitFor(() => socks.priya.count() === 1)
  assert.equal((await w.priyaPhone(`/people-chats/${id}/answer`, post({ decision: 'not_now' }))).status, 200)
  await socks.priya.waitFor(() => socks.priya.count() === 0)
  const convo = w.s.db.prepare('SELECT convo_id FROM chat_sides WHERE id=? AND user_id=?').get(id, w.priya.id).convo_id
  assert.equal((await mark(w, 'priya', convo, true)).status, 200)
  assert.equal(count(w, 'priya'), 0)
})

test('a manual unread mark counts, and clearing it or reading takes it off', async (t) => {
  const { w, socks } = await setup(t)
  const c = await chat(w)
  await read(w, socks.sam, 'sam', c.a)
  assert.equal(count(w, 'sam'), 0)
  assert.equal((await mark(w, 'sam', c.a, true)).status, 200)
  await socks.sam.waitFor(() => socks.sam.count() === 1)
  assert.equal((await mark(w, 'sam', c.a, false)).status, 200)
  await socks.sam.waitFor(() => socks.sam.count() === 0)
  await mark(w, 'sam', c.a, true)
  await socks.sam.waitFor(() => socks.sam.count() === 1)
  await read(w, socks.sam, 'sam', c.a)
  await socks.sam.waitFor(() => socks.sam.count() === 0)
})

test('an ended chat keeps counting until read, like its row’s unread mark', async (t) => {
  const { w, socks } = await setup(t)
  const c = await chat(w)
  await say(w, 'sam', c.a, { body: 'bye' })
  await socks.priya.waitFor(() => socks.priya.count() === 1)
  assert.equal((await w.samPhone(`/people-chats/${c.id}`, { method: 'DELETE' })).status, 200)
  await settle()
  assert.equal(count(w, 'priya'), 1)
  await read(w, socks.priya, 'priya', c.b)
  await socks.priya.waitFor(() => socks.priya.count() === 0)
})

test('an archived chat never counts, unread or marked, and comes back with a new message', async (t) => {
  const { w, socks } = await setup(t)
  const c = await chat(w)
  const archive = (archived) => w.priyaPhone('/archive', post({ convo_ids: [c.b], archived }))
  await say(w, 'sam', c.a, { body: 'one' })
  await socks.priya.waitFor(() => socks.priya.count() === 1)
  assert.equal((await archive(true)).status, 200)
  await socks.priya.waitFor(() => socks.priya.count() === 0)
  assert.equal(await snapshotCount(w, 'priya'), 0)
  await mark(w, 'priya', c.b, true)
  assert.equal(count(w, 'priya'), 0, 'marked by hand')
  assert.equal((await archive(false)).status, 200)
  await socks.priya.waitFor(() => socks.priya.count() === 1)
  await archive(true)
  await socks.priya.waitFor(() => socks.priya.count() === 0)
  await say(w, 'sam', c.a, { body: 'two' })
  await socks.priya.waitFor(() => socks.priya.count() === 1)
})

test('ordinary chats and agent rooms never count', async (t) => {
  const { w, socks } = await setup(t)
  upsertConversation(w.s.db, { id: 'room', ownerUserId: w.sam.id, title: 'Room', agentDeviceId: w.samBox.deviceId })
  append(w.s.db, { userId: w.sam.id, convoId: 'work', sender: 'agent:box-b', type: 'text', payload: { body: 'done' } })
  put(w, 'sam', 'room', 'person:priya', { body: 'in a room', via: 'agent' })
  await mark(w, 'sam', 'work', true)
  await settle()
  assert.equal(count(w, 'sam'), 0)
  assert.deepEqual(socks.sam.counts(), [])
})

test('an app without the feature and every agent get nothing', async (t) => {
  const { w, socks } = await setup(t)
  const old = await app(t, w, 'priya', null)
  const agent = await makeWsClient(w.s.base, { token: w.samBox.token, cursor: null, hello: { features: [FEATURE, 'people_chat'] } })
  t.after(() => agent.close())
  const hello = await agent.waitFor((f) => f.op === 'hello_ok')
  assert.equal(hello.features[FEATURE], undefined)
  assert.equal(hello.people_chat_unread, undefined)
  assert.equal((await w.samBoxHttp('/snapshot')).json.people_chat_unread, undefined)
  assert.equal(old.hello.features[FEATURE], undefined)
  assert.equal(old.hello.people_chat_unread, undefined)
  const c = await chat(w)
  await say(w, 'sam', c.a, { body: 'one' })
  await say(w, 'priya', c.b, { body: 'two' })
  await socks.sam.waitFor(() => socks.sam.count() === 1)
  assert.deepEqual(old.counts(), [])
  assert.equal(agent.frames.some((f) => f.kind === 'people_chat_unread'), false)
})

test('nothing for someone the people chat switch does not cover', async (t) => {
  const w = await world(t, { peopleChat: 'sam', sockets: false })
  const priya = await app(t, w, 'priya')
  assert.equal(priya.hello.features[FEATURE], undefined)
  assert.equal(priya.hello.people_chat_unread, undefined)
  assert.equal(await snapshotCount(w, 'priya'), undefined)
})

test('a person on another journal counts the same way', async (t) => {
  const c = await scene(t, 'two journals')
  const { priya, sam } = c
  const open = async (p) => {
    const sock = await p.connect(p.token, [FEATURE])
    sock.count = () => sock.frames.filter((f) => f.kind === 'people_chat_unread').at(-1)?.count ?? sock.frames.find((f) => f.op === 'hello_ok').people_chat_unread
    return sock
  }
  const [a, b] = [await open(priya), await open(sam)]
  // A first message crosses between journals without `to`: it shows on Sam's
  // side, marks Sam's row and counts.
  assert.ok(sam.unread() > 0)
  assert.equal(peopleChatUnread(sam.s.db, sam.id), 1)
  b.send({ op: 'read_marker', convo_id: sam.half().convo_id, up_to_seq: null })
  await b.waitFor(() => b.count() === 0)
  // What Priya then writes to their own agent is folded there: no mark, no number.
  a.send({ op: 'send', convo_id: priya.half().convo_id, type: 'text', payload: { body: 'for my agent', to: 'own' }, local_id: 'own1' })
  await settle()
  await c.flush()
  assert.equal(sam.s.db.prepare('SELECT unread_count AS n FROM conversations WHERE id=?').get(sam.half().convo_id).n, 0, 'no mark on the row')
  assert.equal(peopleChatUnread(sam.s.db, sam.id), 0)
  a.send({ op: 'read_marker', convo_id: priya.half().convo_id, up_to_seq: null })
  await c.flush()
  b.send({ op: 'send', convo_id: sam.half().convo_id, type: 'text', payload: { body: 'from the other journal' }, local_id: 'far1' })
  await settle()
  await c.flush()
  await a.waitFor(() => a.count() === 1)
  assert.equal(peopleChatUnread(sam.s.db, sam.id), 0)
  a.send({ op: 'read_marker', convo_id: priya.half().convo_id, up_to_seq: null })
  await a.waitFor(() => a.count() === 0)
})

test('the count reads indexes only: the user’s people chats, never every message', async (t) => {
  const w = await world(t, { sockets: false })
  const plan = w.s.db.prepare('EXPLAIN QUERY PLAN ' + PEOPLE_CHAT_UNREAD_SQL).all(w.sam.id).map((r) => r.detail)
  const reads = plan.filter((d) => /^(SEARCH|SCAN) /.test(d))
  assert.ok(reads.every((d) => d.startsWith('SEARCH ')), plan.join('; '))
  assert.match(plan.join('; '), /idx_conversations_system \(owner_user_id=\? AND system>\? AND system<\?\)/)
  assert.match(plan.join('; '), /idx_events_from_person \(convo_id=\? AND seq>\?\)/)
  assert.match(plan.join('; '), /idx_events_read_marker \(convo_id=\?\)/)
  assert.match(plan.join('; '), /SEARCH a USING INDEX sqlite_autoindex_convo_archive_1 \(user_id=\? AND convo_id=\?\)/)
  assert.match(plan.join('; '), /SEARCH r USING .*idx_person_rooms_guest_room \(guest_room_id=\?\)/)
  assert.match(plan.join('; '), /SEARCH f USING .*idx_fed_rooms_room \(room_id=\?\)/)
})
