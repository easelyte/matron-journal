// Who a message in a people chat is for (`to`): between a person and their
// own agent, or for the other person. Priya's agent answers her here; Sam
// reads along. The same scene runs with both people on one journal and with
// each on their own.
import test from 'node:test'
import assert from 'node:assert/strict'
import { world as oneJournal, settle, post, stubApns } from './people-chat-world.js'
import { world as twoJournals } from './federation-world.js'
import { makeWsClient } from './helpers.js'
import { createAgent } from '../src/auth.js'
import { setApnsRegistration } from '../src/db.js'
import { countsAsUnreadSql } from '../src/message-types.js'
import { setNotifyPrefs } from '../src/notify.js'
import { sweepChatCalls } from '../src/people-chat-agents.js'
import { signEnvelope, newOpId } from '../src/federation-envelope.js'

const NEW = ['people_chat', 'people_chat_to']
const OLD = ['people_chat']
const FOLD = { kind: 'chat.own_agent', weight: 'fold' }
const NO_ANSWER = "Claude couldn't answer. It may be offline or at its usage limit. Send your message again, or tap Talk to Sam."
const NO_ANSWERS = NO_ANSWER.replace("couldn't answer.", "couldn't answer your last messages.")
const NO_AGENT = "your agent can't join this chat right now. Tap Talk to Sam to write to Sam"
const places = ['one journal', 'two journals']
const forgeRef = 'pa_' + '1'.repeat(18)

async function people(t, where) {
  const apns = stubApns()
  if (where === 'two journals') {
    const w = await twoJournals(t, { peopleChat: 'on', names: ['Priya', 'Sam'], hosts: ['north.test', 'south.test'], serverOptions: { 'north.test': { spawnStartTimeoutMs: 1000 } }, apnsClients: { 'south.test': apns } })
    const samBox = createAgent(w.b.db, w.users.Sam.id, 'box-s')
    return { w, apns, flush: w.settle,
      priya: { name: 'Priya', s: w.a, id: w.users.Priya.id, token: w.tokens.Priya, box: w.box, contact: 'Sam@south.test' },
      sam: { name: 'Sam', s: w.b, id: w.users.Sam.id, token: w.tokens.Sam, box: samBox, contact: 'Priya@north.test' } }
  }
  const w = await oneJournal(t, { sockets: false, priyaBox: true, spawnStartTimeoutMs: 1000, apnsClient: apns })
  for (const [name, { id }] of [['Priya', w.priya], ['Sam', w.sam]]) {
    w.s.db.prepare('UPDATE users SET name=? WHERE id=?').run(name, id)
    w.s.db.prepare('UPDATE contacts SET peer_user=? WHERE peer_user_id=?').run(name, id)
  }
  const person = (name, id, token, box, contact) => ({ name, s: w.s, id, token, box, contact })
  return { w, apns, flush: () => settle(20),
    priya: person('Priya', w.priya.id, w.tokens.priya, w.priyaBoxDev, 'Sam'),
    sam: person('Sam', w.sam.id, w.tokens.sam, w.samBox, 'Priya') }
}

// Priya starts and Sam opens, unless told otherwise. Sam's phone has no
// socket, so a wake would be sent to it if anything asked for one.
async function scene(t, where = 'one journal', { bridge = NEW, samBridge = NEW, open = true, boxes = true } = {}) {
  const c = await people(t, where)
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
async function send(p, payload) {
  const local_id = 'm' + ++sent
  p.phone.send({ op: 'send', convo_id: p.half().convo_id, type: 'text', payload, local_id })
  return p.phone.waitFor(f => f.payload?.local_id === local_id || (f.op === 'error' && f.local_id === local_id))
}
const calls = sock => sock.frames.filter(f => f.event === 'called').map(f => f.call_seq)
const agentFrames = sock => sock.frames.filter(f => f.kind === 'people_chat' || f.request?.params?.people_chat)

async function started(sock, ok = true) {
  const { request } = await sock.waitFor(f => f.request?.params?.people_chat)
  sock.send({ op: 'agent_response', request_id: request.request_id, to_device_id: 0, ok, ...(ok ? { result: {} } : { error: { code: 'failed' } }) })
}

async function ask(p, body = 'a question') {
  const first = !p.agent().started_at
  const m = await send(p, { body, to: 'own' })
  assert.equal(m.kind, 'journal', JSON.stringify(m))
  if (first) await started(p.bridge)
  await p.bridge.waitFor(f => f.event === 'called' && f.call_seq === m.seq)
  return m
}

let request = 0
async function op(p, name, args = {}, sock = p.bridge) {
  const request_id = 'q' + ++request
  sock.send({ op: name, link_id: p.half().id, request_id, ...args })
  const { kind, request_id: _, op: reply, ...rest } = await sock.waitFor(f => f.request_id === request_id)
  return reply === 'error' ? { error: rest.code, ...(rest.detail ? { detail: rest.detail } : {}) } : rest
}
const say = (p, body, args = {}) => op(p, 'people_chat_post', { body, idem: 'i' + ++request, ...args })
const done = (p, seen_seq, outcome) => op(p, 'people_chat_turn', { seen_seq, ...(outcome ? { outcome } : {}) })

for (const where of places) {
  test(`${where}: the five payloads, and what each does on the other person's side`, async t => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const before = sam.unread()
    const last = p => p.texts().at(-1)

    const own = await ask(priya, 'make the second reel shorter')
    await c.flush()
    assert.deepEqual(last(priya).payload, { body: 'make the second reel shorter', to: 'own', local_id: own.payload.local_id })
    const { sent_at, ...copy } = last(sam).payload
    assert.equal(sent_at, own.ts)
    assert.deepEqual(copy, { body: 'make the second reel shorter', person: { name: 'Priya' }, via: 'user', to: 'own', notice: FOLD })

    const ref = priya.agent().agent_ref
    const answer = await say(priya, 'I can suggest a cut.')
    assert.equal(answer.to, 'own')
    await c.flush()
    assert.deepEqual(last(priya).payload, { body: 'I can suggest a cut.', agent_ref: ref, to: 'own' })
    const { sent_at: answeredAt, ...folded } = last(sam).payload
    assert.ok(answeredAt)
    assert.deepEqual(folded, { body: 'I can suggest a cut.', person: { name: 'Priya' }, via: 'agent', agent: { ref: 'r:' + ref }, to: 'own', notice: FOLD })
    assert.equal(sam.unread(), before)
    assert.deepEqual(c.toSam(), [], 'a folded copy sends no push and no wake')

    const passed = await say(priya, 'Priya asks: do you like the blue cover?', { to: 'peer' })
    assert.equal(passed.to, 'peer')
    await c.flush()
    assert.deepEqual(last(priya).payload, { body: '@Sam Priya asks: do you like the blue cover?', agent_ref: ref, to: 'peer', mentions: [{ kind: 'person', ref: 'peer', start: 0, len: 4 }] })
    const { sent_at: passedAt, ...tag } = last(sam).payload
    assert.ok(passedAt)
    assert.deepEqual(tag, { body: '@Sam Priya asks: do you like the blue cover?', person: { name: 'Priya' }, via: 'agent', agent: { ref: 'r:' + ref }, to: 'peer', mentions: [{ kind: 'person', ref: 'me', start: 0, len: 4 }] })
    assert.equal(sam.unread(), before + 1)
    assert.equal(c.alerts().length, 1)
    assert.match(c.alerts()[0], /do you like the blue cover/)

    assert.deepEqual(agentFrames(sam.bridge), [], "Sam's agent hears nothing")
    assert.equal(sam.agent().call_seq, null)
  })

  test(`${where}: unread and notifications for each kind of message, with every notification on`, async t => {
    const c = await scene(t, where, { bridge: OLD })
    const { priya, sam } = c
    setNotifyPrefs(sam.s.db, sam.id, { mode: 'all', events: { activity: true, rooms: true, other_done: true } })
    let unread = sam.unread()
    const step = async (act, { counted, alerts }) => {
      c.apns.calls.length = 0
      await act()
      await c.flush()
      assert.equal(sam.unread(), unread += counted)
      if (alerts != null) assert.equal(c.alerts().length, alerts)
      return sam.texts().at(-1).payload
    }
    const own = await step(() => ask(priya), { counted: 0, alerts: 0 })
    assert.deepEqual(own.notice, FOLD)
    assert.deepEqual(c.toSam(), [])
    // A bridge from before `to`: its posts carry none, so nothing is hidden.
    let reply
    const old = await step(async () => { reply = await say(priya, 'an answer', { idem: 'old' }) }, { counted: 1 })
    assert.equal(reply.to, undefined)
    assert.equal(old.to, undefined)
    assert.equal(old.notice, undefined)
    assert.equal(priya.texts().at(-1).payload.to, undefined)
    for (const to of ['peer', undefined]) {
      const p = await step(() => send(priya, { body: 'for Sam', ...(to ? { to } : {}) }), { counted: 1, alerts: 1 })
      assert.equal(p.to, to)
      assert.equal(p.notice, undefined)
    }
    // The same idem again after the bridge was updated is still a duplicate.
    const bridge = await priya.connect(priya.box.token, NEW)
    assert.equal((await op(priya, 'people_chat_post', { body: 'an answer', idem: 'old' }, bridge)).seq, reply.seq)
  })

  test(`${where}: only the agent's own person, writing to it in their own log, starts a turn`, async t => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const mention = ref => [{ kind: 'agent', ref, start: 0, len: 6 }]
    const ref = priya.agent().agent_ref
    // For the other person: no call, even with a live mention.
    const peer = await send(priya, { body: '@agent hi', to: 'peer', mentions: mention(ref) })
    assert.deepEqual(peer.payload.mentions, [{ ...mention(ref)[0], inert: true }])
    await send(priya, { body: 'plain' })
    await c.flush()
    assert.equal(priya.agent().call_seq, null)
    assert.deepEqual(agentFrames(priya.bridge), [])
    // To the agent: one call, no mention needed, and one slot each.
    const first = await ask(priya)
    assert.deepEqual(calls(priya.bridge), [first.seq])
    // Inside the open call a message for the other person is no follow-up.
    await send(priya, { body: '@agent psst', to: 'peer', mentions: mention(ref) })
    const inside = await send(priya, { body: 'and this', to: 'peer' })
    await c.flush()
    assert.equal(priya.agent().call_seq, first.seq)
    const second = await ask(priya)
    assert.deepEqual(calls(priya.bridge), [first.seq, second.seq])
    assert.equal(priya.agent().calls_hour, 2)
    for (const name of ['people_chat_turn', 'people_chat_post', 'foreign_action_request']) {
      assert.deepEqual(await op(priya, name, { seen_seq: inside.seq, body: 'x', what: 'x', why: 'x', idem: name }), { error: 'forbidden' })
    }
    await c.flush()

    // Sam's agent, in a call of his own, still answers none of Priya's words.
    sam.phone = await sam.connect(sam.token)
    const sams = await ask(sam)
    const n = agentFrames(sam.bridge).length
    await send(priya, { body: '@agent do it', to: 'own', mentions: mention(sam.agent().agent_ref) })
    await say(priya, '@Sam now you', { to: 'peer', seen_seq: second.seq })
    await c.flush()
    const [asked, passed] = sam.texts().slice(-2)
    assert.equal(asked.payload.to, 'own')
    assert.equal(passed.payload.to, 'peer')
    assert.equal(sam.agent().call_seq, sams.seq)
    assert.equal(agentFrames(sam.bridge).length, n)
    const later = await ask(sam)
    assert.ok(asked.seq > sams.seq && passed.seq < later.seq)
    for (const { seq } of [asked, passed]) {
      assert.deepEqual(await done(sam, seq), { error: 'forbidden' })
      assert.deepEqual(await say(sam, 'x', { seen_seq: seq }), { error: 'forbidden' })
      assert.deepEqual(await say(sam, 'x', { seen_seq: seq, to: 'peer' }), { error: 'forbidden' })
    }
    assert.deepEqual(calls(sam.bridge), [sams.seq, later.seq])
  })
}

test('from another journal: no field starts a turn, and only our own rule folds', async t => {
  const c = await scene(t, 'two journals')
  const { priya, sam } = c
  sam.phone = await sam.connect(sam.token)
  await ask(sam)
  const bound = sam.agent()
  const heard = agentFrames(sam.bridge).length
  let n = 1000
  const wire = async fields => {
    const envelope = signEnvelope({ from: 'Priya@north.test', to: 'Sam@south.test', op: 'chat.message', id: newOpId(),
      body: { chat: priya.half().ref, n: n++, sent_at: Date.now(), body: '@agent @Sam go', via: 'user', ...fields } }, priya.s.federation.key.privateKey)
    const r = await sam.s.http('/federation/v1', post(envelope))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    return sam.texts().findLast(e => e.sender.startsWith('person:')).payload
  }
  const mentions = [{ kind: 'agent', ref: bound.agent_ref, start: 0, len: 6 }, { kind: 'person', ref: 'peer', start: 7, len: 4 }]
  const forged = { mentions, notice: { kind: 'chat.updates', weight: 'fold' }, sender: 'user:Sam', agent_ref: bound.agent_ref }
  const agent = { via: 'agent', agent: { ref: forgeRef } }
  const me = [{ kind: 'person', ref: 'me', start: 7, len: 4 }]
  for (const [fields, to, fold, spans] of [
    [{ to: 'own' }, 'own', true, me], [{ to: 'peer' }, 'peer', false, me], [{}, undefined, false, me],
    [{ to: 'both' }, undefined, false, me], [{ to: 7 }, undefined, false, me], [{ to: { own: 1 } }, undefined, false, me], [{ to: null }, undefined, false, me],
    [{ to: 'own', ...agent }, 'own', true, undefined], [{ to: 'peer', ...agent }, 'peer', false, me], [agent, undefined, false, undefined],
    // A waiting message was written before any agent was in the chat.
    [{ to: 'own', backfill: 1 }, undefined, false, me], [{ to: 'peer', backfill: 1 }, 'peer', false, me],
  ]) {
    const label = JSON.stringify(fields)
    const p = await wire({ ...forged, ...fields })
    assert.equal(p.body, '@agent @Sam go', label)
    assert.equal(p.to, to, label)
    assert.deepEqual(p.notice, fold ? FOLD : undefined, label)
    assert.deepEqual(p.mentions, spans, label)
    assert.equal(p.agent_ref, undefined)
  }
  sam.unread()
  await settle()
  assert.equal(agentFrames(sam.bridge).length, heard)
  assert.deepEqual(sam.agent(), bound)
})

test('a first message that claims to be for an agent is shown like any other', async t => {
  const { w, priya, sam } = await people(t, 'two journals')
  const body = { chat: 'fr_forged', sent_at: Date.now(), first_message: { n: 1, sent_at: Date.now(), body: 'hello', via: 'user', to: 'own', notice: FOLD } }
  const envelope = signEnvelope({ from: 'Priya@north.test', to: 'Sam@south.test', op: 'chat.invite', id: newOpId(), body }, priya.s.federation.key.privateKey)
  assert.equal((await w.b.http('/federation/v1', post(envelope))).status, 200)
  const row = sam.s.db.prepare("SELECT payload FROM events WHERE user_id=? AND sender LIKE 'person:%' AND type='text'").get(sam.id)
  const copy = JSON.parse(row.payload)
  assert.equal(copy.body, 'hello')
  assert.equal(copy.to, undefined)
  assert.equal(copy.notice, undefined)
})

test('Retry after "Not delivered" keeps who each message was for', async t => {
  const c = await scene(t, 'two journals')
  const { priya, sam } = c
  sam.s.peopleChatSwitch.set('off')
  await ask(priya, 'to my agent')
  await say(priya, 'an answer')
  await say(priya, 'pass it on', { to: 'peer' })
  await send(priya, { body: 'to Sam', to: 'peer' })
  await c.flush()
  assert.deepEqual(priya.lines('chat.undelivered'), ['Not delivered'])
  sam.s.peopleChatSwitch.set('on')
  assert.equal((await priya.http(`/people-chats/${priya.half().id}/retry`, post({}))).status, 200)
  await c.flush()
  assert.deepEqual(sam.texts().slice(-4).map(e => [e.payload.body, e.payload.to, !!e.payload.notice, e.payload.mentions?.length]), [
    ['to my agent', 'own', true, undefined], ['an answer', 'own', true, undefined], ['@Sam pass it on', 'peer', false, 1], ['to Sam', 'peer', false, undefined],
  ])
})

test('`to` is own, peer or absent; the first message is always for the other person', async t => {
  const { priya, sam } = await scene(t)
  const hello = priya.phone.frames.find(f => f.op === 'hello_ok')
  assert.deepEqual(hello.features, { people_chat: 1, people_chat_to: 1 })
  assert.equal(priya.bridge.frames.find(f => f.op === 'hello_ok').features, undefined)
  // POST /people-chats was sent `to: 'own'`, which it does not take.
  for (const p of [priya, sam]) assert.equal(p.texts().find(e => e.payload.body === 'hi').payload.to, 'peer')
  const count = priya.texts().length
  for (const to of ['me', '', null, 1, true, ['own'], { own: true }]) {
    const r = await send(priya, { body: 'x', to })
    assert.deepEqual([r.op, r.code, r.detail], ['error', 'bad_request', 'bad to'])
  }
  assert.equal(priya.texts().length, count)
  await ask(priya)
  for (const to of ['own', 'me', null, 1]) assert.deepEqual(await say(priya, 'x', { to }), { error: 'bad_request' })
})

test('passing on: the name once, one per request, ten an hour, and no other name', async t => {
  const { priya } = await scene(t)
  const tag = (body, args) => say(priya, body, { to: 'peer', ...args })
  const last = () => priya.texts().at(-1).payload
  const first = await ask(priya)
  // The finished text is what is measured.
  const long = 'x'.repeat(15998)
  assert.equal((await tag(long)).detail, 'That message is too long: over 16,000 characters.')
  assert.equal((await tag(' \n ')).error, 'bad_request')
  const one = await tag('see you at four', { idem: 'one' })
  assert.equal(last().body, '@Sam see you at four')
  const again = await tag('see you at four', { idem: 'one' })
  assert.equal(again.seq, one.seq)
  assert.equal(again.to, 'peer')
  assert.deepEqual(await tag('something else', { idem: 'one' }), { error: 'conflict' })
  assert.deepEqual(await say(priya, '@Sam see you at four', { idem: 'one' }), { error: 'conflict' })
  assert.deepEqual(await tag('and this'), { error: 'forbidden', detail: 'You already passed on a message for this request.' })
  // A repeat answers with what was stored the first time.
  const plain = await say(priya, 'an ordinary answer', { idem: 'two' })
  assert.equal(plain.to, 'own')
  const repeat = await say(priya, 'an ordinary answer', { idem: 'two' })
  assert.deepEqual([repeat.seq, repeat.to], [plain.seq, 'own'])
  assert.equal(priya.agent().tagged_ask_seq, first.seq)

  const second = await ask(priya)
  await tag('@Sam, are you in?')
  assert.equal(last().body, '@Sam, are you in?')
  // An earlier request that is still open cannot be used for another one.
  assert.equal((await tag('back door', { seen_seq: first.seq })).detail, 'You already passed on a message for this request.')
  await done(priya, second.seq)
  await ask(priya)
  await tag('@Samantha says hi')
  assert.equal(last().body, '@Sam @Samantha says hi')
  assert.deepEqual(last().mentions, [{ kind: 'person', ref: 'peer', start: 0, len: 4 }])
  for (let i = 4; i <= 10; i++) {
    await ask(priya)
    assert.equal((await tag('number ' + i)).to, 'peer')
  }
  await ask(priya)
  assert.deepEqual(await tag('number 11'), { error: 'forbidden', detail: "You passed on 10 messages this hour. Tell your person to tap the other person's name instead." })
  assert.equal((await say(priya, 'tap their name')).to, 'own')
})

test('a bridge that did not offer it cannot pass a message on', async t => {
  const c = await scene(t, 'one journal', { bridge: OLD })
  await ask(c.priya)
  const r = await say(c.priya, 'psst', { to: 'peer' })
  assert.equal(r.to, undefined)
  assert.equal(c.priya.texts().at(-1).payload.body, 'psst')
  assert.equal(c.sam.texts().at(-1).payload.mentions, undefined)
  assert.deepEqual(c.alerts(), [])
})

test('five posts for each message, and the request card line is between the person and their agent', async t => {
  const { priya, sam } = await scene(t)
  for (let round = 0; round < 2; round++) {
    await ask(priya)
    for (let i = 0; i < 5; i++) assert.ok((await say(priya, 'part ' + i)).seq)
    assert.deepEqual(await say(priya, 'part 6'), { error: 'forbidden' })
  }
  assert.ok((await op(priya, 'foreign_action_request', { what: 'cut the reel', why: 'she asked', idem: 'card' })).seq)
  const body = "I can't do that from this chat. I sent you a card: tap “Ask my Coordinator about this” to get it done."
  assert.deepEqual(priya.texts().at(-1).payload, { body, agent_ref: priya.agent().agent_ref, to: 'own' })
  assert.deepEqual(sam.texts().at(-1).payload.notice, FOLD)
})

// ---- when the agent can't answer ---------------------------------------------

async function refused(p, detail) {
  const count = p.texts().length
  const r = await send(p, { body: 'are you there', to: 'own' })
  assert.deepEqual([r.op, r.code, r.detail], ['error', 'forbidden', detail])
  assert.equal(p.texts().length, count, 'nothing is saved')
}

for (const where of places) {
  test(`${where}: refused before saving while the chat is not open, by either person`, async t => {
    const { priya, sam } = await scene(t, where, { open: false })
    sam.phone = await sam.connect(sam.token)
    await refused(priya, 'your agent can join once the chat is open')
    await refused(sam, 'your agent can join once the chat is open')
    assert.equal(sam.half().state, 'invited', 'the refused message opened nothing')
    assert.equal(priya.half().state, 'waiting')
  })
}

test('refused before saving when the agent cannot run', async t => {
  const { priya, sam } = await scene(t, 'one journal', { bridge: [] })
  await refused(priya, NO_AGENT)
  // Her computer is updated: the next one goes through.
  priya.bridge = await priya.connect(priya.box.token, NEW)
  const { db } = priya.s
  db.prepare("INSERT INTO panic_locks(user_id,since,source,alert) VALUES(?,?,'test','test')").run(sam.id, Date.now())
  await refused(priya, NO_AGENT)
  db.prepare('DELETE FROM panic_locks').run()
  await ask(priya)
  db.prepare("UPDATE chat_agents SET state='removed' WHERE user_id=?").run(priya.id)
  await refused(priya, NO_AGENT)
})

const failures = {
  'the start fails': async p => {
    await send(p, { body: 'x', to: 'own' })
    await started(p.bridge, false)
    await p.phone.waitFor(f => f.payload?.notice === 'chat.timeout')
  },
  'the run fails': async p => { await done(p, (await ask(p)).seq, 'failed') },
  'half an hour passes': async p => {
    await ask(p)
    sweepChatCalls({ db: p.s.db, hub: p.s.hub }, p.agent().call_until)
  },
  'it finishes without posting': async p => {
    const m = await ask(p)
    assert.equal((await done(p, m.seq)).seen_seq, m.seq)
  },
  'it finishes the first of two without posting': async p => {
    const m = await ask(p)
    const next = await ask(p)
    await done(p, m.seq)
    await say(p, 'answer', { seen_seq: next.seq })
    await done(p, next.seq)
  },
  'it only files a private notice': async p => {
    const m = await ask(p)
    await op(p, 'foreign_notice', { text: 'just so you know', idem: 'n' })
    await done(p, m.seq)
  },
  'its computer is offline': async p => {
    await done(p, (await ask(p)).seq, 'failed')
    p.s.db.prepare("DELETE FROM events WHERE json_extract(payload,'$.notice')='chat.timeout'").run()
    p.bridge.close()
    await settle()
    p.s.db.prepare('UPDATE devices SET last_seen_at=1 WHERE id=?').run(p.box.deviceId)
    await send(p, { body: 'x', to: 'own' })
  },
  'its computer is gone': async p => {
    p.s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(p.box.deviceId)
    await send(p, { body: 'x', to: 'own' })
  },
}
for (const [when, act] of Object.entries(failures)) {
  test(`one line, on the sender's side only, when ${when}`, async t => {
    const { priya, sam } = await scene(t)
    const before = sam.lines()
    await act(priya)
    await settle()
    assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWER])
    assert.deepEqual(sam.lines(), before)
  })
}

test('an answer, or a message passed on, leaves no line', async t => {
  const { priya } = await scene(t)
  for (const args of [{}, { to: 'peer' }]) {
    const m = await ask(priya)
    await say(priya, 'done', args)
    await done(priya, m.seq)
  }
  assert.deepEqual(priya.lines('chat.timeout'), [])
  assert.deepEqual(await say(priya, 'one more'), { error: 'forbidden', detail: "You're Quiet in this chat. Priya has to write to you first." })
})

test('the 61st message in an hour gets a break line, and so does the 62nd', async t => {
  const { priya, sam } = await scene(t)
  const { db } = priya.s
  await ask(priya)
  const use = db.prepare("INSERT INTO chat_agent_usage VALUES(?,?,'call',?)")
  const { link_id, agent_ref } = priya.agent()
  for (let i = 0; i < 58; i++) use.run(link_id, agent_ref, Date.now())
  const sixtieth = await ask(priya)
  assert.deepEqual(priya.lines('chat.break'), [])
  await priya.http('/settings', { method: 'PATCH', body: { time_zone: 'Asia/Tokyo' } })
  const before = sam.lines()
  for (const body of ['61', '62']) await send(priya, { body, to: 'own' })
  await settle()
  const lines = priya.lines('chat.break')
  assert.equal(lines.length, 2)
  for (const l of lines) assert.match(l, /^Claude is taking a break until \d\d:\d\d\. Your message was not answered\.$/)
  assert.equal(priya.agent().call_seq, sixtieth.seq)
  assert.deepEqual(sam.lines(), before)
  // The other person is always reachable.
  assert.equal((await send(priya, { body: 'to Sam', to: 'peer' })).kind, 'journal')
})

test('messages sent while the agent starts are each delivered, in order', async t => {
  const { priya } = await scene(t)
  const seqs = []
  for (const body of ['one', 'two', 'three']) seqs.push((await send(priya, { body, to: 'own' })).seq)
  const aside = await send(priya, { body: 'aside', to: 'peer' })
  await started(priya.bridge)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === seqs.at(-1))
  assert.deepEqual(calls(priya.bridge), seqs)
  assert.ok(!calls(priya.bridge).includes(aside.seq))
  for (const seen_seq of seqs) {
    assert.equal((await say(priya, 'answer', { seen_seq })).to, 'own')
    assert.equal((await done(priya, seen_seq)).seen_seq, seen_seq)
  }
  assert.equal(priya.agent().call_until, null)
  assert.deepEqual(priya.lines('chat.timeout'), [])
})

test('a new computer gets the messages the old one left unanswered', async t => {
  const { priya } = await scene(t)
  const answered = await ask(priya)
  await say(priya, 'answer')
  await done(priya, answered.seq)
  const left = await ask(priya)
  const other = createAgent(priya.s.db, priya.id, 'box-q')
  const next = await priya.connect(other.token, NEW)
  priya.s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(priya.box.deviceId)
  const m = await send(priya, { body: 'still there?', to: 'own' })
  await started(next)
  await next.waitFor(f => f.event === 'called' && f.call_seq === m.seq)
  assert.deepEqual(calls(next), [left.seq, m.seq])
})

const askAll = async (p, ...bodies) => {
  const seqs = []
  for (const body of bodies) seqs.push((await ask(p, body)).seq)
  return seqs
}
async function reconnect(p) {
  p.bridge.close()
  await settle()
  return async () => { p.bridge = await p.connect(p.box.token, NEW) }
}

test('a message sent while the computer reconnects does not replace the one before it', async t => {
  const { priya } = await scene(t)
  const a = await ask(priya, 'first question')
  const back = await reconnect(priya)
  const b = await send(priya, { body: 'second question', to: 'own' })
  await back()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === b.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, b.seq])
  for (const seen_seq of [a.seq, b.seq]) {
    assert.ok((await say(priya, 'answer', { seen_seq })).seq)
    assert.equal((await done(priya, seen_seq)).seen_seq, seen_seq)
  }
  assert.deepEqual(priya.lines('chat.timeout'), [])
})

test('after a reconnect every message without a finished turn is named again, an answered one as answered', async t => {
  const { priya } = await scene(t)
  const [a, b, c] = await askAll(priya, 'a', 'b', 'c')
  const named = () => priya.bridge.frames.filter(f => f.event === 'called').map(f => [f.call_seq, !!f.delivered])
  await (await reconnect(priya))()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === c)
  assert.deepEqual(named(), [[a, false], [b, false], [c, false]])
  await say(priya, 'answer', { seen_seq: a })
  await (await reconnect(priya))()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === c)
  assert.deepEqual(named(), [[a, true], [b, false], [c, false]])
  await done(priya, a)
  await (await reconnect(priya))()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === c)
  assert.deepEqual(named(), [[b, false], [c, false]])
})

test('a turn that skips earlier messages writes the line for them, once', async t => {
  const { priya, sam } = await scene(t)
  const [, b] = await askAll(priya, 'a', 'b')
  const [, , e] = await askAll(priya, 'c', 'd', 'e')
  await say(priya, 'answer to b', { seen_seq: b })
  await done(priya, b)
  assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWER])
  await say(priya, 'answer to e', { seen_seq: e })
  await done(priya, e)
  assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWER, NO_ANSWERS])
  assert.deepEqual(sam.lines('chat.timeout'), [])
})

test('messages that wait together have five posts each', async t => {
  const { priya } = await scene(t)
  const seqs = await askAll(priya, '1', '2', '3', '4', '5', '6')
  for (const seen_seq of seqs) {
    assert.ok((await say(priya, 'answer', { seen_seq })).seq)
    await done(priya, seen_seq)
  }
  const [a, b] = await askAll(priya, 'a', 'b')
  for (let i = 0; i < 4; i++) assert.ok((await say(priya, 'part ' + i, { seen_seq: a })).seq)
  // One that arrives meanwhile gives the running one no more.
  const c = (await ask(priya, 'c')).seq
  assert.ok((await say(priya, 'part 4', { seen_seq: a })).seq)
  assert.deepEqual(await say(priya, 'part 5', { seen_seq: a }), { error: 'forbidden' })
  await done(priya, a)
  assert.ok((await say(priya, 'one', { seen_seq: b })).seq)
  assert.equal((await say(priya, 'see you', { seen_seq: b, to: 'peer' })).to, 'peer')
  for (let i = 0; i < 3; i++) assert.ok((await say(priya, 'more ' + i, { seen_seq: b })).seq)
  // The line that goes with a card starts the next message's count too.
  await done(priya, b)
  assert.ok((await op(priya, 'foreign_action_request', { what: 'x', why: 'y', idem: 'c', seen_seq: c })).seq)
  for (let i = 0; i < 5; i++) assert.ok((await say(priya, 'last ' + i, { seen_seq: c })).seq)
  assert.deepEqual(await say(priya, 'over', { seen_seq: c }), { error: 'forbidden' })
})

for (const how of ['a failed turn', 'the time limit']) {
  test(`${how} with several messages waiting closes the call with one line for all`, async t => {
    const { priya } = await scene(t)
    const [a, b, c] = await askAll(priya, 'a', 'b', 'c')
    if (how === 'a failed turn') await done(priya, a, 'failed')
    else sweepChatCalls({ db: priya.s.db, hub: priya.s.hub }, priya.agent().call_until)
    assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWERS])
    assert.equal(priya.agent().call_until, null)
    for (const seen_seq of [b, c]) assert.equal((await say(priya, 'late', { seen_seq })).error, 'forbidden')
    // Only the one still without an answer: the line speaks of one message.
    const [d, e] = await askAll(priya, 'd', 'e')
    await say(priya, 'answer', { seen_seq: d })
    await done(priya, d, 'failed')
    assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWERS, NO_ANSWER])
    assert.equal((await done(priya, e, 'failed')).error, 'forbidden')
  })
}

for (const how of ['every computer is gone', 'the computer is offline and the time is up']) {
  test(`the line speaks of the earlier messages too when ${how}`, async t => {
    const { priya } = await scene(t)
    const { db } = priya.s
    await askAll(priya, 'a', 'b')
    if (how === 'every computer is gone') db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(priya.box.deviceId)
    else {
      priya.bridge.close()
      await settle()
      db.prepare('UPDATE devices SET last_seen_at=1 WHERE id=?').run(priya.box.deviceId)
      db.prepare('UPDATE chat_agents SET call_until=1 WHERE user_id=? AND remote=0').run(priya.id)
    }
    await send(priya, { body: 'c', to: 'own' })
    await settle()
    assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWERS])
    assert.equal(priya.agent().call_until, null)
  })
}

test('a message told it was not answered is never called later', async t => {
  const { priya } = await scene(t)
  const { db } = priya.s
  const a = await send(priya, { body: 'a', to: 'own' })
  const { link_id, agent_ref } = priya.agent()
  for (let i = 0; i < 59; i++) db.prepare("INSERT INTO chat_agent_usage VALUES(?,?,'call',?)").run(link_id, agent_ref, Date.now())
  const x = await send(priya, { body: 'x', to: 'own' })
  await settle()
  assert.equal(priya.lines('chat.break').length, 1)
  db.prepare('UPDATE chat_agent_usage SET at=1 WHERE rowid=(SELECT min(rowid) FROM chat_agent_usage)').run()
  const d = await send(priya, { body: 'd', to: 'own' })
  await started(priya.bridge)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === d.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, d.seq])
  await (await reconnect(priya))()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === d.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, d.seq])
  assert.equal((await say(priya, 'late', { seen_seq: x.seq })).error, 'forbidden')
  for (const seen_seq of [a.seq, d.seq]) { await say(priya, 'answer', { seen_seq }); await done(priya, seen_seq) }
  assert.deepEqual(priya.lines('chat.timeout'), [], 'its break line is the only one')
})

test('two computer moves never repeat an answered message', async t => {
  const { priya } = await scene(t)
  const { db, hub } = priya.s
  const [a, b, c] = await askAll(priya, 'a', 'b', 'c')
  for (const seen_seq of [a, b]) { await say(priya, 'answer', { seen_seq }); await done(priya, seen_seq) }
  for (const name of ['box-2', 'box-3']) {
    const box = createAgent(db, priya.id, name)
    const sock = await priya.connect(box.token, NEW)
    db.prepare('UPDATE chat_agents SET capability_wait_until=1 WHERE user_id=? AND remote=0').run(priya.id)
    db.prepare("UPDATE devices SET features='[]' WHERE user_id=? AND kind='agent' AND id<>?").run(priya.id, box.deviceId)
    sweepChatCalls({ db, hub, broker: priya.s.broker, spawnStartTimeoutMs: 1000 })
    assert.equal(priya.agent().pending_seq, c)
    await started(sock)
    await sock.waitFor(f => f.event === 'called' && f.call_seq === c)
    assert.deepEqual(calls(sock), [c], name)
  }
})

test('a message without `to` continues only a call that began with a mention', async t => {
  const { priya } = await scene(t)
  const mentions = [{ kind: 'agent', ref: priya.agent().agent_ref, start: 0, len: 6 }]
  const a = await ask(priya, 'for my agent')
  const plain = await send(priya, { body: 'Sam, see you at four' })
  await settle()
  assert.deepEqual(calls(priya.bridge), [a.seq])
  const b = await ask(priya, 'again')
  assert.deepEqual(await say(priya, 'x', { seen_seq: plain.seq, to: 'peer' }), { error: 'forbidden' })
  await say(priya, 'answer', { seen_seq: a.seq })
  await done(priya, a.seq)
  await say(priya, 'answer', { seen_seq: b.seq })
  await done(priya, b.seq)
  // An older app: the mention opens a call, and a plain message continues it.
  const c = await send(priya, { body: '@agent help', mentions })
  const d = await send(priya, { body: 'one more thing' })
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === d.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, b.seq, c.seq, d.seq])
})

test('a resend calls the agent for a message the journal saved but never got to', async t => {
  const { priya } = await scene(t)
  const { db } = priya.s
  const m = await ask(priya, 'a')
  const again = async () => {
    const n = priya.texts().length
    priya.phone.send({ op: 'send', convo_id: priya.half().convo_id, type: 'text', payload: { body: 'other words', to: 'own' }, local_id: m.payload.local_id })
    await settle()
    assert.equal(priya.texts().length, n)
    return calls(priya.bridge)
  }
  // What a stop between saving and calling leaves behind.
  const forget = () => db.prepare('UPDATE chat_agents SET call_seq=NULL,call_until=NULL,pending_seq=NULL,call_start_seq=NULL WHERE user_id=? AND remote=0').run(priya.id)
  assert.deepEqual(await again(), [m.seq], 'already called')
  forget()
  assert.deepEqual(await again(), [m.seq, m.seq])
  await say(priya, 'answer')
  await done(priya, m.seq)
  forget()
  assert.deepEqual(await again(), [m.seq, m.seq], 'already answered')
  const next = await ask(priya, 'b')
  await done(priya, next.seq, 'failed')
  const after = calls(priya.bridge)
  forget()
  assert.deepEqual(await again(), after, 'older than a finished one')
})

test('the first lines promise nothing about who a message goes to', async t => {
  const { priya, sam } = await scene(t, 'one journal', { open: false })
  assert.deepEqual(priya.lines('chat.started'), ['You started this chat with Sam.'])
  const card = sam.s.db.prepare("SELECT body FROM items WHERE user_id=? AND consent='people_chat' AND state='open' ORDER BY num DESC").get(sam.id).body
  assert.match(card, /Open the chat to see anything else Priya writes\.$/)
  assert.doesNotMatch(card, /agent/i)
})
