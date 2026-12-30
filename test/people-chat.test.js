// People chats on one journal: the switch, the HTTP ops, the state
// machine, the invite item and push, the plain lines, the copy between the
// two halves, and the `people` notify key. Agents have no access at all;
// test/people-chat-locked.test.js sweeps every route and op for that.
import test from 'node:test'
import assert from 'node:assert/strict'
import { world, settle, post, start, chatOf, events, texts, say } from './people-chat-world.js'
import { makeWsClient } from './helpers.js'
import {
  parsePeopleChatSwitch, isPeopleChatSystem, isPeopleChatAgentSystem, peopleChatSystem, peopleChatAgentSystem,
  sweepPeopleChats, INVITE_TTL_MS, REINVITE_COOLDOWN_MS, BACKFILL_MAX,
} from '../src/people-chats.js'
import { NOTIFY_EVENTS, NEEDS_ME, parseNotifyPrefs, allowedForUser } from '../src/notify.js'
import { isInboundSystem } from '../src/inbound.js'
import { isIntegrationSystem } from '../src/integrations.js'

const DAY = 24 * 3600 * 1000
const convoRow = (w, id) => w.s.db.prepare('SELECT * FROM conversations WHERE id=?').get(id)
const halfOf = (w, userId) => w.s.db.prepare('SELECT * FROM chat_sides WHERE user_id=? ORDER BY created_at DESC, id DESC').get(userId)
const openItem = async (w, who) => (await w[`${who}Phone`]('/items?label=consent')).json.items.filter((i) => i.consent === 'people_chat' && i.state === 'open')
const pushesTo = (w, who) => w.apns.calls.filter((c) => c.deviceToken === `${who}-apns` && c.pushType === 'alert')

// ---- pure parts ---------------------------------------------------------

test('switch: off by default, on, or a list of user names', () => {
  assert.deepEqual(parsePeopleChatSwitch(undefined), { mode: 'off', names: [] })
  assert.deepEqual(parsePeopleChatSwitch(''), { mode: 'off', names: [] })
  assert.deepEqual(parsePeopleChatSwitch('off'), { mode: 'off', names: [] })
  assert.deepEqual(parsePeopleChatSwitch('on'), { mode: 'on', names: [] })
  assert.deepEqual(parsePeopleChatSwitch(' ON '), { mode: 'on', names: [] })
  assert.deepEqual(parsePeopleChatSwitch('sam, priya,,'), { mode: 'list', names: ['sam', 'priya'] })
})

test('system prefixes: each recognises its own kind and no other', () => {
  const chat = peopleChatSystem('pr_1')
  const agent = peopleChatAgentSystem('pr_1')
  assert.equal(chat, 'people_chat:pr_1')
  assert.equal(agent, 'people_chat_agent:pr_1')
  assert.ok(isPeopleChatSystem(chat))
  assert.ok(!isPeopleChatSystem(agent))
  assert.ok(isPeopleChatAgentSystem(agent))
  assert.ok(!isPeopleChatAgentSystem(chat))
  for (const s of [null, undefined, 'people', 'inbound:x', 'integration:3']) {
    assert.ok(!isPeopleChatSystem(s) && !isPeopleChatAgentSystem(s), String(s))
  }
  for (const s of [chat, agent]) assert.ok(!isInboundSystem(s) && !isIntegrationSystem(s), s)
})

test('notify: `people` is a key, on in both presets and let through by Needs me', () => {
  assert.ok(NOTIFY_EVENTS.includes('people'))
  assert.ok(NEEDS_ME.has('people'))
  assert.equal(parseNotifyPrefs(null).events.people, true)
  assert.equal(parseNotifyPrefs(JSON.stringify({ mode: 'all' })).events.people, true)
  assert.ok(allowedForUser('people', parseNotifyPrefs(null).events, { level: 'needs_me', mute_until: null }))
})

// ---- the switch -----------------------------------------------------------

test('switch off: every route answers 404, and hello_ok has no features', async (t) => {
  const w = await world(t, { peopleChat: 'off' })
  for (const [path, o] of [['/people-chats', {}], ['/people-chats', post({ contact: 'priya' })], ['/people-chats/pc_x', {}],
    ['/people-chats/pc_x/answer', post({ decision: 'open' })], ['/people-chats/pc_x/retry', post({})],
    ['/people-chats/pc_x/agent', { method: 'PATCH', body: { mode: 'quiet' } }], ['/people-chats/pc_x', { method: 'DELETE' }]]) {
    assert.equal((await w.samPhone(path, o)).status, 404, `${o.method ?? 'GET'} ${path}`)
  }
  assert.equal(w.ws.sam.frames.find((f) => f.op === 'hello_ok').features, undefined)
})

test('switch as a list: only the people named are covered', async (t) => {
  const w = await world(t, { peopleChat: 'sam' })
  assert.equal((await w.samPhone('/people-chats')).status, 200)
  assert.equal((await w.priyaPhone('/people-chats')).status, 404)
  assert.deepEqual(w.ws.sam.frames.find((f) => f.op === 'hello_ok').features, { people_chat: 1, people_chat_to: 1 })
  assert.equal(w.ws.priya.frames.find((f) => f.op === 'hello_ok').features, undefined)
  const phone = await makeWsClient(w.s.base, { token: w.tokens.sam, cursor: null, hello: { features: ['docs'] } })
  t.after(() => phone.close())
  assert.deepEqual((await phone.waitFor(f => f.op === 'hello_ok')).features, { people_chat: 1, people_chat_to: 1, docs: true })
  // An agent's hello never carries it.
  assert.equal(w.ws.samBox.frames.find((f) => f.op === 'hello_ok').features, undefined)
})

test('agent tokens get 403 on every people-chat op', async (t) => {
  const w = await world(t)
  const r = await start(w, 'sam', 'priya', 'hello')
  assert.equal(r.status, 201)
  const id = r.json.people_chat.id
  for (const [path, o] of [['/people-chats', {}], ['/people-chats', post({ contact: 'priya' })], [`/people-chats/${id}`, {}],
    [`/people-chats/${id}/answer`, post({ decision: 'open' })], [`/people-chats/${id}/retry`, post({})],
    [`/people-chats/${id}/agent`, { method: 'PATCH', body: { mode: 'quiet' } }], [`/people-chats/${id}`, { method: 'DELETE' }]]) {
    const a = await w.samBoxHttp(path, o)
    assert.equal(a.status, 403, `${o.method ?? 'GET'} ${path}`)
    assert.deepEqual(a.json, { error: 'forbidden' })
  }
  assert.equal(halfOf(w, w.sam.id).state, 'waiting', 'nothing changed')
})

// ---- start ------------------------------------------------------------------

test('start: Sam waits, Priya is invited with the first message, a For you item and one push', async (t) => {
  const w = await world(t)
  const r = await start(w, 'sam', 'priya', 'Morning! Can we sort the launch examples today?')
  assert.equal(r.status, 201, JSON.stringify(r.json))
  const pc = r.json.people_chat
  assert.equal(pc.state, 'waiting')
  assert.equal(pc.role, 'starter')
  assert.deepEqual(pc.people, [{ name: 'sam', address: 'sam', me: true }, { name: 'priya', address: 'priya', me: false }])
  const samConvo = convoRow(w, pc.convo_id)
  assert.equal(samConvo.system, `people_chat:${pc.id}`)
  assert.equal(samConvo.chat_kind, 'people')
  assert.equal(samConvo.agent_device_id, null)
  assert.equal(samConvo.session_state, 'done')
  assert.equal(samConvo.title, 'priya')
  await settle()
  // Sam's side: the start line, then his message.
  const samEvents = await events(w, 'sam', pc.convo_id)
  assert.deepEqual(texts(samEvents), [
    'You started this chat with priya. Once it opens, what you write goes to your own agent unless you tap priya.',
    'Morning! Can we sort the launch examples today?',
  ])
  assert.equal(samEvents.find((e) => e.type === 'text').payload.notice, 'chat.started')
  // Priya's side.
  const list = (await w.priyaPhone('/people-chats')).json.people_chats
  assert.equal(list.length, 1)
  const ph = list[0]
  assert.equal(ph.state, 'invited')
  assert.equal(ph.role, 'invitee')
  assert.equal(convoRow(w, ph.convo_id).title, 'sam')
  const pEvents = await events(w, 'priya', ph.convo_id)
  assert.deepEqual(texts(pEvents), ['sam wants to chat with you.', 'Morning! Can we sort the launch examples today?'])
  const copy = pEvents.filter((e) => e.type === 'text')[1]
  assert.equal(copy.sender, 'person:sam')
  assert.equal(copy.payload.via, 'user')
  assert.deepEqual(copy.payload.person, { name: 'sam' })
  assert.equal(typeof copy.payload.sent_at, 'number')
  // The item: client-only, two buttons, no Block, no agent sentence (no box).
  const items = await openItem(w, 'priya')
  assert.equal(items.length, 1)
  assert.deepEqual(items[0].actions, ['Open chat', 'Not now'])
  assert.match(items[0].title, /sam wants to chat with you\./)
  assert.match(items[0].body, /Morning! Can we sort the launch examples today\?/)
  assert.match(items[0].body, /Open the chat to see anything else sam writes\./)
  assert.doesNotMatch(items[0].body, /agent/i)
  // One push, under `people` (category attention), to Priya alone.
  const pushes = pushesTo(w, 'priya')
  assert.equal(pushes.length, 1, JSON.stringify(w.apns.calls.map((c) => [c.deviceToken, c.pushType, c.payload])))
  assert.equal(pushes[0].payload.aps.alert.body, 'sam wants to chat with you. "Morning! Can we sort the launch examples today?"')
  assert.equal(pushesTo(w, 'sam').length, 0)
  // Priya's clients heard of the new chat before it filled.
  const meta = w.ws.priya.frames.find((f) => f.kind === 'journal' && f.type === 'convo_meta' && f.convo_id === ph.convo_id)
  assert.equal(meta.payload.chat_kind, 'people')
  assert.equal(meta.payload.people_chat.state, 'invited')
  // The client snapshot carries both too.
  const snap = (await w.priyaPhone('/snapshot')).json.conversations.find((c) => c.id === ph.convo_id)
  assert.equal(snap.chat_kind, 'people')
  assert.equal(snap.people_chat.state, 'invited')
  assert.equal(snap.people_chat.id, ph.id)
})

test('start: a person with a box gets the agent sentence on the item', async (t) => {
  const w = await world(t, { priyaBox: true })
  assert.equal((await start(w, 'sam', 'priya', 'hi')).status, 201)
  await settle()
  const [item] = await openItem(w, 'priya')
  assert.match(item.body, /Once it is open, what you write goes to your agent unless you tap sam\./)
})

test('start: again returns the same chat; unknown, not mutual and remote contacts are refused', async (t) => {
  const w = await world(t)
  const a = await start(w, 'sam', 'priya', 'one')
  const b = await start(w, 'sam', 'priya')
  assert.equal(b.status, 200)
  assert.equal(b.json.people_chat.id, a.json.people_chat.id)
  assert.equal((await start(w, 'sam', 'nobody')).status, 404)
  assert.equal((await start(w, 'priya', 'carol')).status, 404, 'not a contact')
  assert.equal((await w.samPhone('/people-chats', post({}))).status, 400)
  // A live contact on another journal: federation is not built yet.
  w.s.db.prepare(`INSERT INTO contacts(id, user_id, peer_user, peer_journal, state, created_at, updated_at)
    VALUES('ct_remote', ?, 'pat', 'harbor.test', 'active', 1, 1)`).run(w.sam.id)
  const remote = await start(w, 'sam', 'pat@harbor.test', 'hi')
  assert.equal(remote.status, 409)
  assert.equal(remote.json.error, 'federation_off')
  // A panic-locked account: the journal's lock answers before the route
  // (423 account_locked for every client request), and nothing starts.
  w.s.db.prepare('INSERT INTO panic_locks(user_id, since) VALUES(?, ?)').run(w.sam.id, Date.now())
  const locked = await start(w, 'sam', 'carol')
  assert.equal(locked.status, 423)
  assert.equal(locked.json.error, 'account_locked')
  assert.equal(w.s.db.prepare('SELECT COUNT(*) AS n FROM chat_sides WHERE peer_user_id=?').get(w.carol.id).n, 0)
})

test('start: a peer the switch does not cover leaves Sam not_delivered; Retry once covered', async (t) => {
  const w = await world(t, { peopleChat: 'sam' })
  const r = await start(w, 'sam', 'priya', 'first')
  assert.equal(r.status, 201)
  assert.equal(r.json.people_chat.state, 'not_delivered')
  assert.ok(texts(await events(w, 'sam', r.json.people_chat.convo_id)).includes("priya's Matron can't take people chats yet."))
  assert.equal(w.s.db.prepare('SELECT COUNT(*) AS n FROM chat_sides WHERE user_id=?').get(w.priya.id).n, 0)
  // Still not covered: Retry stays not_delivered.
  assert.equal((await w.samPhone(`/people-chats/${r.json.people_chat.id}/retry`, post({}))).json.people_chat.state, 'not_delivered')
  // Covered now.
  w.s.peopleChatSwitch.set('on')
  const again = await w.samPhone(`/people-chats/${r.json.people_chat.id}/retry`, post({}))
  assert.equal(again.status, 200)
  assert.equal(again.json.people_chat.state, 'waiting')
  const ph = halfOf(w, w.priya.id)
  assert.equal(ph.state, 'invited')
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)), ['sam wants to chat with you.', 'first'])
  // Retry on a waiting chat is a conflict.
  assert.equal((await w.samPhone(`/people-chats/${r.json.people_chat.id}/retry`, post({}))).status, 409)
})

// ---- before Open chat -----------------------------------------------------------

test('waiting: Sam types, nothing crosses; Open chat sends the waiting messages under their own line', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  for (const m of ['two', 'three']) {
    const f = await say(w, 'sam', pc.convo_id, { body: m }, { tz: 'Asia/Tokyo' })
    assert.equal(f.kind, 'journal', JSON.stringify(f))
    assert.equal('sent_tz' in f, false)
    assert.equal(w.s.db.prepare('SELECT sent_tz FROM events WHERE convo_id=? AND seq=?').get(pc.convo_id, f.seq).sent_tz, null)
  }
  const ph = halfOf(w, w.priya.id)
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)), ['sam wants to chat with you.', 'first'])
  w.apns.calls.length = 0
  const ans = await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))
  assert.equal(ans.status, 200, JSON.stringify(ans.json))
  assert.equal(ans.json.people_chat.state, 'open')
  await settle()
  assert.equal((await chatOf(w, 'sam', pc.id)).state, 'open')
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)), [
    'sam wants to chat with you.', 'first', 'sam wrote these before you opened the chat', 'two', 'three',
  ])
  assert.deepEqual(texts(await events(w, 'sam', pc.convo_id)).slice(-1), ['priya opened the chat.'])
  // The item closed; the backfill pushed once, as a group.
  assert.equal((await openItem(w, 'priya')).length, 0)
  const pushes = pushesTo(w, 'priya')
  assert.equal(pushes.length, 1, JSON.stringify(pushes.map((p) => p.payload.aps)))
  assert.equal(pushes[0].payload.aps.alert.body, 'sam: 2 messages')
  // Agent rows: Sam has boxes, Priya has none.
  const agents = (await chatOf(w, 'sam', pc.id)).agents
  assert.equal(agents.length, 1)
  assert.equal(agents[0].mine, true)
  assert.equal(agents[0].mode, 'quiet')
  assert.equal(agents[0].state, 'idle')
  assert.equal(agents[0].name, "sam's agent")
  assert.match(agents[0].ref, /^pa_/)
  const pAgents = (await chatOf(w, 'priya', ph.id)).agents
  assert.equal(pAgents.length, 1)
  assert.equal(pAgents[0].mine, false)
  assert.match(pAgents[0].ref, /^r:pa_/)
  // Now messages cross both ways, as person copies, and push as `people`.
  w.apns.calls.length = 0
  await say(w, 'priya', ph.convo_id, { body: 'Morning Sam!' })
  await say(w, 'sam', pc.convo_id, { body: 'Hello Priya' })
  await settle()
  const samSide = (await events(w, 'sam', pc.convo_id)).filter((e) => e.type === 'text').slice(-2)
  assert.deepEqual(samSide.map((e) => [e.sender, e.payload.body]), [['person:priya', 'Morning Sam!'], ['user:sam', 'Hello Priya']])
  const priyaSide = (await events(w, 'priya', ph.convo_id)).filter((e) => e.type === 'text').slice(-1)
  assert.deepEqual(priyaSide.map((e) => [e.sender, e.payload.body]), [['person:sam', 'Hello Priya']])
  assert.equal(pushesTo(w, 'sam').length, 1)
  assert.equal(pushesTo(w, 'priya').length, 1)
})

test('backfill keeps the newest 50 and tells Sam how many were cut', async (t) => {
  const w = await world(t, { sockets: false })
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const sock = await makeWsClient(w.s.base, { token: w.tokens.sam, cursor: null })
  t.after(() => sock.close())
  await sock.waitFor((f) => f.op === 'hello_ok')
  for (let i = 1; i <= BACKFILL_MAX + 12; i++) sock.send({ op: 'send', convo_id: pc.convo_id, type: 'text', payload: { body: `m${i}` } })
  await sock.waitFor((f) => f.kind === 'journal' && f.payload?.body === `m${BACKFILL_MAX + 12}`, 5000)
  const ph = halfOf(w, w.priya.id)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  const got = texts(await events(w, 'priya', ph.convo_id))
  assert.equal(got.length, 3 + BACKFILL_MAX)
  assert.equal(got[3], 'm13')
  assert.equal(got.at(-1), `m${BACKFILL_MAX + 12}`)
  assert.ok(texts(await events(w, 'sam', pc.convo_id)).includes("priya sees your newest 50 messages; the first 12 weren't passed on."))
})

test('Priya opens by typing', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  const f = await say(w, 'priya', ph.convo_id, { body: 'Sure, go ahead' })
  assert.equal(f.kind, 'journal')
  await settle()
  assert.equal((await chatOf(w, 'sam', pc.id)).state, 'open')
  assert.equal((await chatOf(w, 'priya', ph.id)).state, 'open')
  const samTexts = texts(await events(w, 'sam', pc.convo_id))
  assert.ok(samTexts.includes('priya opened the chat.'))
  assert.equal(samTexts.at(-1), 'Sure, go ahead')
  assert.equal((await openItem(w, 'priya')).length, 0)
})

test('Not now: private, hidden, no unread; the item closes; Open still works later', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  assert.ok(convoRow(w, ph.convo_id).unread_count > 0)
  await start(w, 'sam', 'carol', 'another chat')
  const starter = async () => ({
    get: await chatOf(w, 'sam', pc.id),
    list: (await w.samPhone('/people-chats')).json.people_chats,
    snapshot: (await w.samPhone('/snapshot')).json.conversations,
    events: await events(w, 'sam', pc.convo_id),
  })
  const samBefore = await starter()
  const r = await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'not_now' }))
  assert.equal(r.status, 200)
  assert.equal(r.json.people_chat.state, 'invited')
  assert.equal(r.json.people_chat.hidden, true)
  assert.equal(convoRow(w, ph.convo_id).unread_count, 0)
  assert.equal((await openItem(w, 'priya')).length, 0)
  assert.equal((await chatOf(w, 'sam', pc.id)).state, 'waiting')
  assert.deepEqual(await starter(), samBefore)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  assert.equal((await chatOf(w, 'priya', ph.id)).hidden, undefined)
})

test('the For you item: Open chat and Not now taps answer the invite', async (t) => {
  const w = await world(t)
  await start(w, 'sam', 'priya', 'first')
  const [item] = await openItem(w, 'priya')
  // An agent cannot tap it.
  assert.equal((await w.samBoxHttp(`/items/${item.id}/comments`, post({ action: 'Open chat' }))).status, 404)
  const tap = await w.priyaPhone(`/items/${item.id}/comments`, post({ action: 'Not now' }))
  assert.equal(tap.status, 200, JSON.stringify(tap.json))
  assert.equal(halfOf(w, w.priya.id).state, 'invited')
  assert.ok(halfOf(w, w.priya.id).hidden_at)
  assert.equal((await w.samPhone('/people-chats')).json.people_chats[0].state, 'waiting')
  // A second invite (Sam ended and started again at once) is opened from its item.
  const pcId = (await w.samPhone('/people-chats')).json.people_chats[0].id
  assert.equal((await w.samPhone(`/people-chats/${pcId}`, { method: 'DELETE' })).status, 200)
  assert.equal((await start(w, 'sam', 'priya', 'again')).status, 201)
  const [item2] = await openItem(w, 'priya')
  const open = await w.priyaPhone(`/items/${item2.id}/comments`, post({ action: 'Open chat' }))
  assert.equal(open.status, 200, JSON.stringify(open.json))
  assert.equal(halfOf(w, w.priya.id).state, 'open')
  assert.equal(halfOf(w, w.sam.id).state, 'open')
})

test('Block from the banner: the contact is blocked, both halves end, one plain line each', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  const r = await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'block' }))
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(r.json.people_chat.state, 'ended')
  await settle()
  assert.equal(w.s.db.prepare("SELECT state FROM contacts WHERE user_id=? AND peer_user='sam'").get(w.priya.id).state, 'blocked')
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'You blocked sam.')
  assert.equal(texts(await events(w, 'sam', pc.convo_id)).at(-1), 'priya ended the chat.')
  assert.equal((await chatOf(w, 'sam', pc.id)).state, 'ended')
  assert.equal((await openItem(w, 'priya')).length, 0)
  assert.equal(halfOf(w, w.priya.id).ended_by, 'block')
  assert.equal(halfOf(w, w.sam.id).ended_by, 'peer')
})

test('answer: only the invitee, only known decisions', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  assert.equal((await w.samPhone(`/people-chats/${pc.id}/answer`, post({ decision: 'open' }))).status, 409)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'declined' }))).status, 400)
  assert.equal(pc.id, ph.id)
  assert.match(pc.id, /^pr_/)
  assert.equal((await w.carolPhone(`/people-chats/${ph.id}`)).status, 404)
})

// ---- ending -------------------------------------------------------------------

test('End chat while waiting: both end, Priya\'s item closes, the lines are plain', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  const r = await w.samPhone(`/people-chats/${pc.id}`, { method: 'DELETE' })
  assert.equal(r.status, 200)
  assert.equal(r.json.people_chat.state, 'ended')
  assert.equal(r.json.people_chat.ended, true)
  await settle()
  assert.equal(texts(await events(w, 'sam', pc.convo_id)).at(-1), 'You ended the chat.')
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'sam ended the chat.')
  assert.equal((await openItem(w, 'priya')).length, 0)
  assert.equal((await w.samPhone(`/people-chats/${pc.id}`, { method: 'DELETE' })).status, 409)
  // Neither can write in it again.
  for (const [who, convo] of [['sam', pc.convo_id], ['priya', ph.convo_id]]) {
    const f = await say(w, who, convo, { body: 'still there?' })
    assert.equal(f.op, 'error')
    assert.equal(f.code, 'forbidden')
    assert.equal(f.detail, 'This chat has ended.')
  }
})

test('End chat while open, by the invitee', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}`, { method: 'DELETE' })).status, 200)
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'You ended the chat.')
  assert.equal(texts(await events(w, 'sam', pc.convo_id)).at(-1), 'priya ended the chat.')
  // The agent rows lose everything.
  assert.deepEqual(w.s.db.prepare('SELECT DISTINCT state FROM chat_agents').all().map((r) => r.state), ['removed'])
})

test('removing the contact ends the chat on both sides', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))
  const ct = w.s.db.prepare("SELECT id FROM contacts WHERE user_id=? AND peer_user='priya'").get(w.sam.id).id
  assert.equal((await w.samPhone(`/contacts/${ct}`, { method: 'DELETE' })).status, 200)
  await settle()
  assert.equal((await chatOf(w, 'sam', pc.id)).state, 'ended')
  assert.equal(texts(await events(w, 'sam', pc.convo_id)).at(-1), 'You removed priya from your contacts.')
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'sam ended the chat.')
})

test('expiry: 30 days after the invite, both end; Sam is told, Priya gets no line; Open is refused', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  const priyaBefore = texts(await events(w, 'priya', ph.convo_id))
  // Not yet.
  sweepPeopleChats({ db: w.s.db, hub: w.s.hub }, Date.now() + INVITE_TTL_MS - DAY)
  assert.equal(halfOf(w, w.sam.id).state, 'waiting')
  // Lazily, at the tap.
  w.s.db.prepare('UPDATE person_rooms SET invite_sent_at=invite_sent_at-?').run(INVITE_TTL_MS + 1000)
  const r = await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))
  assert.equal(r.status, 409)
  assert.deepEqual(r.json, { error: 'conflict', detail: 'expired', message: 'This invite has expired.' })
  assert.equal(halfOf(w, w.sam.id).state, 'ended')
  assert.equal(halfOf(w, w.sam.id).ended_by, 'expired')
  assert.equal(texts(await events(w, 'sam', pc.convo_id)).at(-1), "priya didn't open the chat.")
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)), priyaBefore, 'no line for Priya')
  assert.equal((await openItem(w, 'priya')).length, 0)
})

test('expiry by the sweep', async (t) => {
  const w = await world(t)
  await start(w, 'sam', 'priya', 'first')
  const n = sweepPeopleChats({ db: w.s.db, hub: w.s.hub }, Date.now() + INVITE_TTL_MS + 1000)
  assert.equal(n, 1)
  assert.equal(halfOf(w, w.sam.id).state, 'ended')
  assert.equal(halfOf(w, w.priya.id).state, 'ended')
  assert.equal((await openItem(w, 'priya')).length, 0)
})

test('re-invite: the one who ended may start again at once; the other waits a day', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  assert.equal((await w.samPhone(`/people-chats/${pc.id}`, { method: 'DELETE' })).status, 200)
  // Priya did not end it: cooldown.
  const cool = await start(w, 'priya', 'sam', 'hey')
  assert.equal(cool.status, 409)
  assert.equal(cool.json.error, 'conflict')
  assert.equal(cool.json.detail, 'cooldown')
  assert.equal(cool.json.message, 'You can ask sam again tomorrow.')
  assert.ok(cool.json.retry_at > Date.now() + REINVITE_COOLDOWN_MS - 60000)
  // Sam ended it: at once. Two chats for one user, one ended (the unique index).
  const again = await start(w, 'sam', 'priya', 'again')
  assert.equal(again.status, 201)
  assert.notEqual(again.json.people_chat.convo_id, pc.convo_id)
  const list = (await w.samPhone('/people-chats')).json.people_chats
  assert.deepEqual(list.map((c) => c.state).sort(), ['ended', 'waiting'])
  // After a day, Priya may too (once the open one is gone).
  assert.equal((await w.samPhone(`/people-chats/${again.json.people_chat.id}`, { method: 'DELETE' })).status, 200)
  w.s.db.prepare('UPDATE person_rooms SET updated_at=updated_at-?').run(REINVITE_COOLDOWN_MS + 1000)
  assert.equal((await start(w, 'priya', 'sam', 'hey')).status, 201)
})

test('mutual invite: Priya starting while invited opens the same chat', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const r = await start(w, 'priya', 'sam', 'hi back')
  assert.equal(r.status, 200)
  assert.equal(r.json.people_chat.state, 'open')
  assert.equal((await chatOf(w, 'sam', pc.id)).state, 'open')
  assert.equal(w.s.db.prepare("SELECT COUNT(*) AS n FROM person_rooms WHERE kind='chat'").get().n, 1, 'no second chat')
  assert.equal(texts(await events(w, 'sam', pc.convo_id)).at(-1), 'hi back')
})

test('local chat start reports storage and dedupes the first message across waiting and open', async t => {
  const w = await world(t)
  const begin = (phone, contact, fields) => phone('/people-chats', post({ contact, ...fields }))
  const first = { body: 'first message', local_id: 'x'.repeat(128) }
  const answer = { body: 'mutual invite', local_id: 'invitee-first' }
  for (const local_id of ['', {}, 'x'.repeat(129)]) {
    assert.equal((await begin(w.samPhone, 'priya', { ...first, local_id })).status, 400)
  }
  assert.equal((await begin(w.samPhone, 'priya', { local_id: 'missing-body' })).status, 400)
  const empty = await begin(w.samPhone, 'carol', {})
  assert.equal(empty.status, 201)
  assert.equal(Object.hasOwn(empty.json, 'first_message'), false)
  const started = await begin(w.samPhone, 'priya', first)
  assert.equal(started.status, 201)
  assert.equal(started.json.first_message, 'posted')
  const mine = started.json.people_chat
  assert.equal((await w.ws.sam.waitFor(f => f.payload?.body === first.body)).payload.local_id, first.local_id)
  for (const [fields, expected] of [[first, 'posted'], [{ body: 'waiting duplicate', local_id: 'unused' }, 'not_posted'], [{}, undefined]]) {
    const reply = await begin(w.samPhone, 'priya', fields)
    assert.equal(reply.status, 200)
    assert.equal(reply.json.people_chat.state, 'waiting')
    assert.equal(reply.json.first_message, expected)
    assert.equal(Object.hasOwn(reply.json, 'first_message'), expected !== undefined)
  }
  const opened = await begin(w.priyaPhone, 'sam', answer)
  assert.equal(opened.status, 200)
  assert.equal(opened.json.first_message, 'posted')
  assert.equal(opened.json.people_chat.state, 'open')
  const theirs = opened.json.people_chat
  assert.equal((await begin(w.priyaPhone, 'sam', answer)).json.first_message, 'posted')
  assert.equal((await begin(w.samPhone, 'priya', first)).json.first_message, 'posted')
  assert.equal((await begin(w.samPhone, 'priya', { body: 'open duplicate', local_id: 'unused' })).json.first_message, 'not_posted')
  for (const [who, chat, own, peer] of [['sam', mine, first, answer], ['priya', theirs, answer, first]]) {
    const messages = (await events(w, who, chat.convo_id)).filter(e => e.type === 'text' && e.sender !== 'journal')
    assert.equal(messages.length, 2)
    assert.deepEqual(messages.find(e => e.sender === `user:${who}`).payload, { ...own, to: 'peer' })
    assert.equal(Object.hasOwn(messages.find(e => e.payload.body === peer.body).payload, 'local_id'), false)
  }
  // HTTP and WebSocket use the same per-device key in the conversation.
  w.ws.sam.send({ op: 'send', convo_id: mine.convo_id, payload: { body: first.body }, local_id: first.local_id })
  await say(w, 'sam', mine.convo_id, { body: 'barrier' }, { local_id: 'barrier' })
  assert.equal((await events(w, 'sam', mine.convo_id)).filter(e => e.payload?.body === first.body).length, 1)
  assert.equal((await begin(w.samPhone, 'priya', { body: 'barrier', local_id: 'barrier' })).json.first_message, 'posted')
  const second = (await w.s.http('/login', post({ username: 'sam', password: 'pw', device_name: 'second-phone' }))).json
  const fromSecond = await w.s.http('/people-chats', {
    token: second.token, ...post({ contact: 'priya', ...first }),
  })
  assert.equal(fromSecond.status, 200)
  assert.equal(fromSecond.json.first_message, 'not_posted')
})

test('local chat start reports not_posted when the first text cannot be stored', async t => {
  const w = await world(t)
  w.s.db.exec(`CREATE TEMP TRIGGER fail_first_chat_text BEFORE INSERT ON events
    WHEN NEW.type = 'text' AND NEW.sender = 'user:sam'
    BEGIN SELECT RAISE(ABORT, 'sample text write failure'); END`)
  const started = await w.samPhone('/people-chats', post({ contact: 'priya', body: 'unsaved text', local_id: 'failed-first' }))
  assert.equal(started.status, 201)
  assert.equal(started.json.first_message, 'not_posted')
  const mine = started.json.people_chat.convo_id
  assert.equal((await events(w, 'sam', mine)).some(e => e.sender === 'user:sam'), false)
  assert.equal(halfOf(w, w.sam.id).first_seq, null)
})

// ---- sends ----------------------------------------------------------------------

test('send: payload rebuilt from body and mentions; files refused; mentions validated and swapped', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))
  const samAgent = (await chatOf(w, 'sam', pc.id)).agents.find((a) => a.mine).ref
  const body = 'Agreed. @Agent and @priya, warmer?'
  const local_id = 'mention-message'
  const f = await say(w, 'sam', pc.convo_id, {
    body, via: 'agent', agent: { ref: 'x', name: 'y' }, notice: 'chat.ended', person: { name: 'z' }, agent_ref: 'pa_x',
    mentions: [
      { kind: 'agent', ref: samAgent, start: 8, len: 6 },
      { kind: 'person', ref: 'peer', start: 19, len: 6 },
      { kind: 'agent', ref: 'pa_other', start: 9, len: 3 }, // overlaps: dropped
      { kind: 'agent', ref: 'pa_far', start: 100, len: 2 }, // out of range: dropped
      { kind: 'bogus', ref: 'x', start: 0, len: 1 },
    ],
  }, { local_id })
  assert.equal(f.kind, 'journal')
  // Sam’s idle agent mention is inert on his own copy.
  assert.deepEqual(f.payload, {
    body, local_id,
    mentions: [{ kind: 'agent', ref: samAgent, start: 8, len: 6, inert: true }, { kind: 'person', ref: 'peer', start: 19, len: 6 }],
  })
  await settle()
  const copy = (await events(w, 'priya', ph.convo_id)).filter((e) => e.type === 'text').at(-1)
  assert.equal(copy.payload.body, body)
  assert.equal(copy.payload.via, 'user')
  assert.equal(copy.payload.agent, undefined)
  assert.equal(copy.payload.notice, undefined)
  assert.deepEqual(copy.payload.mentions, [
    { kind: 'person', ref: 'me', start: 19, len: 6 },
  ])
  // Files and images do not cross.
  const img = await say(w, 'sam', pc.convo_id, { caption: '' }, { type: 'image', blob_ref: 'b1' })
  assert.equal(img.op, 'error')
  assert.equal(img.code, 'bad_request')
  assert.equal(img.detail, 'files and images do not cross to another person yet')
  // No more than 8 mentions.
  const many = Array.from({ length: 10 }, (_, i) => ({ kind: 'person', ref: 'peer', start: i, len: 1 }))
  const g = await say(w, 'sam', pc.convo_id, { body: 'abcdefghijkl', mentions: many })
  assert.equal(g.payload.mentions.length, 8)
})

test('switch turned off for a person: their chats are read-only, and nothing new reaches them', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))
  w.s.peopleChatSwitch.set('sam')
  const f = await say(w, 'priya', ph.convo_id, { body: 'hello?' })
  assert.equal(f.op, 'error')
  assert.equal(f.detail, 'People chats are turned off on this Matron.')
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}`)).status, 404)
  const before = (await events(w, 'priya', ph.convo_id)).length
  await say(w, 'sam', pc.convo_id, { body: 'are you there' })
  await settle()
  assert.equal((await events(w, 'priya', ph.convo_id)).length, before, 'not copied to a person the switch does not cover')
  assert.equal((await chatOf(w, 'sam', pc.id)).undelivered, true)
  // Back on: Sam's Retry sends what was held.
  w.s.peopleChatSwitch.set('on')
  assert.equal((await w.samPhone(`/people-chats/${pc.id}/retry`, post({}))).status, 200)
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'are you there')
  assert.equal((await chatOf(w, 'sam', pc.id)).undelivered, undefined)
})

test('PATCH agent: own agent only, quiet only', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  // Not open yet: no agent row.
  assert.equal((await w.samPhone(`/people-chats/${pc.id}/agent`, { method: 'PATCH', body: { mode: 'quiet' } })).status, 404)
  await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))
  const ok = await w.samPhone(`/people-chats/${pc.id}/agent`, { method: 'PATCH', body: { mode: 'quiet' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.people_chat.agents.find((a) => a.mine).mode, 'quiet')
  assert.equal((await w.samPhone(`/people-chats/${pc.id}/agent`, { method: 'PATCH', body: { mode: 'listening' } })).status, 400)
  // Priya has no box, so no agent of her own.
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/agent`, { method: 'PATCH', body: { mode: 'quiet' } })).status, 404)
})

test('client send into a per-chat agent conversation is refused with a plain line', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  w.s.db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system)
    VALUES('pcagent', ?, 'Agent', 'done', ?, ?)`).run(w.sam.id, Date.now(), peopleChatAgentSystem(pc.id))
  const f = await say(w, 'sam', 'pcagent', { body: 'hi' })
  assert.equal(f.op, 'error')
  assert.equal(f.code, 'forbidden')
  assert.equal(f.detail, "This is your agent's workspace for the chat with priya. Write in the chat instead.")
})

test('a people-chat send ID reaches only the sender’s clients, including after reconnect', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'hello')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  const phone = (await w.s.http('/login', post({ username: 'sam', password: 'pw', device_name: 'second-phone' }))).json
  const second = await makeWsClient(w.s.base, { token: phone.token, cursor: null })
  t.after(() => second.close())
  await second.waitFor((f) => f.op === 'hello_ok')

  const local_id = 'x'.repeat(128)
  const body = 'a message to match'
  const f = await say(w, 'sam', pc.convo_id, { body, local_id: 'forged' }, { local_id })
  const find = (e) => e.type === 'text' && e.payload?.body === body
  const live = await second.waitFor(find)
  const peer = await w.ws.priya.waitFor(find)
  const replay = await makeWsClient(w.s.base, { token: phone.token, cursor: f.seq - 1 })
  t.after(() => replay.close())
  const replayed = await replay.waitFor(find)
  const mine = (await events(w, 'sam', pc.convo_id)).find(find)
  const theirs = (await events(w, 'priya', ph.convo_id)).find(find)
  const snapshot = async (who, id) => (await w[`${who}Phone`]('/snapshot')).json.conversations.find((c) => c.id === id)
  for (const e of [f, live, replayed, mine]) assert.deepEqual(e.payload, { body, local_id })
  assert.deepEqual((await snapshot('sam', pc.convo_id)).last_message, { seq: f.seq, payload: { local_id } })
  for (const e of [peer, theirs]) assert.equal(Object.hasOwn(e.payload, 'local_id'), false)
  assert.equal((await snapshot('priya', ph.convo_id)).last_message, undefined)

  for (const invalid of [{}, 'x'.repeat(129)]) {
    const err = await say(w, 'sam', pc.convo_id, { body: 'invalid ID' }, { local_id: invalid })
    assert.equal(err.code, 'bad_request')
    assert.equal(Object.hasOwn(err, 'local_id'), false)
  }
  for (const [type, payload] of [['image', {}], ['text', {}], ['unknown', {}], ['text', null]]) {
    const err = await say(w, 'sam', pc.convo_id, payload, { type, local_id: 'refused' })
    assert.equal(err.op, 'error')
    assert.equal(err.local_id, 'refused')
  }

  w.s.peopleChatSwitch.set(undefined)
  const disabled = await say(w, 'sam', pc.convo_id, { body: 'switched off' }, { local_id: 'disabled' })
  assert.equal(disabled.local_id, 'disabled')
  assert.equal(disabled.detail, 'People chats are turned off on this Matron.')
  const ordinary = await say(w, 'sam', 'work', { body: 'ordinary' }, { local_id: 'ordinary' })
  assert.deepEqual(ordinary.payload, { body: 'ordinary' })
  assert.deepEqual((await events(w, 'sam', 'work')).find((e) => e.seq === ordinary.seq).payload, ordinary.payload)
  assert.equal((await snapshot('sam', 'work')).last_message, undefined)
  const from = w.ws.sam.frames.length
  w.ws.sam.send({ op: 'send', convo_id: 'work', payload: { body: 'ordinary' }, local_id: 'ordinary' })
  const ordinaryError = await say(w, 'sam', 'work', {}, { type: 'image', local_id: 'ordinary-error' })
  assert.equal(ordinaryError.code, 'bad_request')
  assert.equal(Object.hasOwn(ordinaryError, 'local_id'), false)
  assert.deepEqual(w.ws.sam.frames.slice(from).filter(f => f.kind === 'journal' && f.convo_id === 'work'), [])
})

for (const state of ['ended', 'expired', 'switched off']) {
  test(`a saved people-chat send remains a silent duplicate when the chat is ${state}`, async t => {
    const w = await world(t)
    const pc = (await start(w, 'sam', 'priya', 'hello')).json.people_chat
    const ph = halfOf(w, w.priya.id)
    if (state !== 'expired') {
      assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
    }
    const local_id = 'saved-send'
    const body = 'saved message'
    const msg = { op: 'send', convo_id: pc.convo_id, payload: { body }, local_id }
    const original = await say(w, 'sam', pc.convo_id, { body }, { local_id })
    assert.deepEqual(original.payload, { body, local_id })
    if (state === 'ended') {
      assert.equal((await w.samPhone(`/people-chats/${pc.id}`, { method: 'DELETE' })).status, 200)
    } else if (state === 'expired') {
      assert.equal(sweepPeopleChats(w.s, Date.now() + INVITE_TTL_MS + 1000), 1)
    } else {
      w.s.peopleChatSwitch.set(undefined)
    }
    const sock = w.ws.sam
    const from = sock.frames.length
    sock.send(msg)
    sock.send({ ...msg, payload: null })
    sock.send({ ...msg, local_id: 'fresh-send' })
    const blocked = await sock.waitFor(f => f.op === 'error' && f.local_id === 'fresh-send')
    assert.equal(blocked.code, 'forbidden')
    assert.deepEqual(sock.frames.slice(from).filter(f => f.op === 'error').map(f => f.local_id), ['fresh-send'])
    assert.equal(sock.frames.slice(from).some(f => f.seq === original.seq), false)
    const mine = (await events(w, 'sam', pc.convo_id)).filter(e => e.payload?.body === body)
    assert.deepEqual(mine.map(e => e.seq), [original.seq])
    const copies = (await events(w, 'priya', ph.convo_id)).filter(e => e.payload?.body === body)
    assert.equal(copies.length, state === 'expired' ? 0 : 1)
    if (state === 'switched off') {
      const login = await w.s.http('/login', post({ username: 'sam', password: 'pw', device_name: 'other-phone' }))
      const other = await makeWsClient(w.s.base, { token: login.json.token, cursor: null })
      t.after(() => other.close())
      await other.waitFor(f => f.op === 'hello_ok')
      other.send(msg)
      const refused = await other.waitFor(f => f.op === 'error')
      assert.equal(refused.code, 'forbidden')
      assert.equal(refused.local_id, local_id)
    }
  })
}
