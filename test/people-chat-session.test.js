// The session behind a people chat: which agent answers, how it starts, what
// it is handed and what it reports.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ask, calls, NEW, places, say, scene } from './people-chat-to-world.js'
import { settle } from './people-chat-world.js'
import { agentRow, begin, BOX, own, reads, report, requests, respond, scene as sessionScene, sessionOf, starts, startsSession, status, until, work, workLines } from './people-chat-session-world.js'
import { createAgent, revokeDevice } from '../src/auth.js'
import { setApnsRegistration } from '../src/db.js'
import { askSession, chatWay, sweepSessions } from '../src/people-chat-session.js'

test('one place decides which agent answers a chat', async (t) => {
  const c = await scene(t, places[0], { session: 'Priya', bridge: [...NEW, 'people_chat_session', 'people_chat_levels'], samBridge: [...NEW, 'people_chat_session', 'people_chat_levels'] })
  const { priya, sam } = c
  const { db } = priya.s
  assert.equal(chatWay(db, priya.half()), 'session')
  assert.equal(chatWay(db, sam.half()), 'old', 'the switch names Priya only')
  priya.s.peopleChatSessionSwitch.set('on')
  assert.equal(chatWay(db, sam.half()), 'session')
  priya.s.peopleChatSwitch.set('Sam')
  assert.equal(chatWay(db, priya.half()), 'old', 'only for people who have people chats')
  priya.s.peopleChatSwitch.set('on')
  for (const features of [NEW, null]) {
    db.prepare('UPDATE devices SET features=? WHERE id=?').run(features && JSON.stringify(features), priya.box.deviceId)
    assert.equal(chatWay(db, priya.half()), 'old')
  }
  db.prepare('UPDATE devices SET features=? WHERE id=?').run(JSON.stringify([...NEW, 'people_chat_session_codex', 'people_chat_levels']), priya.box.deviceId)
  assert.equal(chatWay(db, priya.half()), 'session', 'any kind of agent')
  for (const flag of ['private', 'protected']) {
    db.prepare(`UPDATE devices SET ${flag}=1 WHERE id=?`).run(priya.box.deviceId)
    assert.equal(chatWay(db, priya.half()), 'old')
    db.prepare(`UPDATE devices SET ${flag}=0 WHERE id=?`).run(priya.box.deviceId)
  }
})

for (const where of places) {
  test(`a box that offers nothing but the session puts its agent in the chat from the start, for both (${where})`, async (t) => {
    const c = await sessionScene(t, where, { bridge: ['people_chat_session', 'people_chat_levels'], samBridge: ['people_chat_session_codex', 'people_chat_levels'] })
    const { priya, sam } = c
    const row = async (p, mine) => {
      const { session, name, state } = (await p.http('/people-chats/' + p.half().id)).json.people_chat.agents.find((a) => a.mine === mine)
      return [name, state, session]
    }
    const none = (kind) => ({ convo_id: null, state: 'none', kind })
    assert.deepEqual([await row(priya, true), await row(sam, true)], [['Claude', 'active', none('claude')], ['Codex', 'active', none('codex')]])
    assert.deepEqual([await row(priya, false), await row(sam, false)], [["Sam's agent", 'active', undefined], ["Priya's agent", 'active', undefined]])
    await begin(priya)
    assert.equal(requests(priya).length, 1)
    // Its bridge comes back without it, and with it: the other person's app
    // is told too.
    const told = () => JSON.parse(sam.s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta' ORDER BY seq DESC LIMIT 1").pluck().get(sam.half().convo_id)).people_chat.agents.find((a) => !a.mine).state === 'active'
    for (const [features, there] of [[[], false], [['people_chat_session', 'people_chat_levels'], true]]) {
      priya.bridge.close()
      await settle()
      priya.bridge = await priya.connect(priya.box.token, features)
      await c.flush()
      assert.equal(told(), there)
    }
  })

  test(`a box that connects after the chat was opened does the same (${where})`, async (t) => {
    const c = await sessionScene(t, where, { boxes: false })
    const { priya, sam } = c
    assert.equal((await agentRow(priya)).state, 'idle')
    priya.s.db.prepare('DELETE FROM chat_agents WHERE user_id=? AND remote=0').run(priya.id)
    priya.bridge = await priya.connect(priya.box.token, ['people_chat_session_codex', 'people_chat_levels'])
    await c.flush()
    const { name, state } = await agentRow(priya)
    assert.deepEqual([name, state], ['Codex', 'active'])
    assert.ok((await sam.http('/people-chats/' + sam.half().id)).json.people_chat.agents.some((a) => !a.mine && a.state === 'active'))
  })
}

test('a box that says nothing of the levels can\'t run the session, for either kind of agent', async (t) => {
  for (const [feature, kind] of [['people_chat_session', 'claude'], ['people_chat_session_codex', 'codex']]) {
    const c = await sessionScene(t, places[0], { bridge: [feature] })
    const { priya, sam } = c
    const { db } = priya.s
    assert.equal(chatWay(db, priya.half()), 'old')
    assert.match((await own(priya, 'make a plan')).detail, /can't join this chat right now/)
    await c.flush()
    assert.deepEqual([starts(priya.bridge), sessionOf(priya)], [[], undefined])
    const back = async (features) => { priya.bridge.close(); await settle(); priya.bridge = await priya.connect(priya.box.token, features); await c.flush() }
    await back([feature, 'people_chat_levels'])
    await begin(priya, 'now make it')
    assert.equal(sessionOf(priya).agent_kind, kind)
    const before = requests(priya).length
    // The box goes back to the version before: neither the person's next
    // request nor one of the other person's reaches its session.
    await back([feature])
    const { session } = await agentRow(priya)
    assert.equal(session.state, 'unavailable')
    await own(priya, 'and shorter')
    await c.flush()
    assert.equal(requests(priya).length, before)
    assert.equal(starts(priya.bridge).length, 0)
  }
})

test('apps and boxes are told who the switch covers', async (t) => {
  const { priya, sam } = await scene(t, places[0], { session: 'Priya', open: false })
  const told = (sock) => sock.frames.find((f) => f.op === 'hello_ok').features?.people_chat_session
  assert.deepEqual([told(priya.phone), told(priya.bridge), told(sam.bridge)], [1, 1, undefined])
})

test('only the journal can start one', async (t) => {
  const { priya } = await scene(t, places[0], { open: false })
  priya.phone.send({ op: 'agent_request', request_id: 'r1', agent_device_id: priya.box.deviceId, method: 'start', params: { people_chat_session: { chat_id: 'x' } } })
  assert.equal((await priya.phone.waitFor((f) => f.request_id === 'r1')).code, 'forbidden')
})

for (const where of places) {
  test(`${where}: a message to the own agent starts the session and is handed over word for word`, async (t) => {
    const c = await sessionScene(t, where)
    const { priya, sam } = c
    const m = await own(priya, 'make the intro\n\n\nshorter  ')
    const started = await priya.bridge.waitFor((f) => f.request?.method === 'start')
    assert.deepEqual([started.request.from_device_id, started.request.params], [0, { workdir: '', agent: 'claude', people_chat_session: { chat_id: priya.half().id, peer: 'Sam', level: 'open', limits: { own: 'anything', theirs: 'files', posts: 'itself' } } }])
    assert.deepEqual((await agentRow(priya)).session, { convo_id: null, state: 'starting', kind: 'claude' })
    const later = await own(priya, '/compact')
    const convo = await startsSession(priya)
    const [first, second] = requests(priya)
    assert.deepEqual([first.sender, first.payload], ['user:Priya', { body: 'make the intro\n\n\nshorter  ', people_chat_work: { v: 2, work_id: work(priya)[0].id, chat_id: priya.half().id, by: 'me', level: 'open', limits: { own: 'anything', theirs: 'files', posts: 'itself' } } }])
    assert.equal(second.payload.body, '/compact')
    assert.equal(requests(priya).length, 2)
    assert.deepEqual(work(priya).map((w) => [w.kind, w.link_id, w.ask_seq, w.state, w.asked_by]), [['session', null, m.seq, 'started', 'me'], ['session', null, later.seq, 'started', 'me']])
    assert.deepEqual((await agentRow(priya)).session, { convo_id: convo, state: 'ready', kind: 'claude' })
    assert.equal(starts(priya.bridge).length, 1)
    assert.deepEqual(calls(priya.bridge), [], 'the per-chat agent is not called')
    assert.deepEqual(workLines(priya), [])
    await c.flush()
    assert.ok(sam.texts().some((e) => e.payload.body.startsWith('make the intro') && e.payload.notice?.weight === 'fold'), 'Sam has it folded, as before')
    assert.equal((await sam.http('/people-chats/' + sam.half().id)).json.people_chat.agents.find((a) => a.mine).session.convo_id, null)
    // The next one goes to the same session.
    await own(priya, 'again')
    await until(() => requests(priya).length === 3)
    assert.equal(starts(priya.bridge).length, 1)
  })

  test(`${where}: ending the chat ends its session and its work, on the box too`, async (t) => {
    const c = await sessionScene(t, where)
    const { priya } = c
    const { convo } = await begin(priya)
    assert.equal((await priya.http('/people-chats/' + priya.half().id, { method: 'DELETE' })).status, 200)
    assert.deepEqual([sessionOf(priya), work(priya)[0].state], [undefined, 'ended'])
    const { request } = await priya.bridge.waitFor((f) => f.request?.method === 'people_chat_session_end')
    assert.deepEqual(request.params, { chat_id: priya.half().id, convo_id: convo })
    assert.deepEqual((await priya.s.http('/chat-work', { token: priya.box.token })).json, { work: [], sessions: [] })
  })
}

test('nothing of the old way goes on: an open call closes, and it is one request', async (t) => {
  const { priya } = await sessionScene(t, places[0], { bridge: ['people_chat', 'people_chat_to'] })
  const { db } = priya.s
  const old = await ask(priya, 'before')
  assert.ok(priya.agent().call_until)
  db.prepare('UPDATE devices SET features=? WHERE id=?').run(JSON.stringify(BOX), priya.box.deviceId)
  await own(priya, 'after')
  await startsSession(priya)
  assert.deepEqual(requests(priya).map((r) => r.payload.body), ['after'])
  assert.equal(priya.agent().call_until, null)
  assert.deepEqual(calls(priya.bridge), [old.seq])
  assert.equal(priya.lines('chat.timeout').length, 1, 'the message left without an answer has its line')
  const late = await say(priya, 'late answer', { seen_seq: old.seq })
  assert.equal(late.error, 'forbidden')
})

test('a message saved just before the journal stopped is asked for once', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  const { db } = priya.s
  await begin(priya)
  const m = await own(priya, 'lost')
  // As if it stopped between saving the message and making the request.
  db.prepare('DELETE FROM chat_work_asks WHERE ask_seq=?').run(m.seq)
  db.prepare('DELETE FROM chat_work WHERE ask_seq=?').run(m.seq)
  const before = requests(priya).length
  const again = () => priya.phone.send({ op: 'send', convo_id: priya.half().convo_id, type: 'text', payload: { body: 'lost', to: 'own' }, local_id: m.payload.local_id })
  again()
  await until(() => requests(priya).length === before + 1)
  again()
  askSession({ db, hub: priya.s.hub }, priya.half(), m.seq)
  await settle(60)
  assert.equal(requests(priya).length, before + 1)
  assert.equal(work(priya).filter((w) => w.ask_seq === m.seq).length, 1)
})

test('a request made but not started survives a restart of the box', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  priya.bridge.close()
  await settle()
  await own(priya, 'one')
  await own(priya, 'two')
  assert.deepEqual(workLines(priya).map((e) => [e.payload.body, e.payload.work_state, e.payload.silent]), [['Claude starts when your computer is back on.', 'box_off', true]], 'said once')
  assert.deepEqual((await agentRow(priya)).session, { convo_id: null, state: 'box_off', kind: 'claude' })
  priya.bridge = await priya.connect(priya.box.token, BOX)
  await startsSession(priya)
  assert.deepEqual(requests(priya).map((r) => r.payload.body), ['one', 'two'])
  // A session whose box goes away stays: it finds the request when it is back.
  priya.bridge.close()
  await settle()
  assert.equal(chatWay(priya.s.db, priya.half()), 'session')
  assert.equal((await agentRow(priya)).session.state, 'box_off')
  await own(priya, 'three')
  assert.equal(requests(priya).length, 3)
  assert.equal(workLines(priya).length, 2)
  const owed = (await priya.s.http('/chat-work', { token: priya.box.token })).json
  assert.deepEqual([owed.work.length, owed.work[2].state, owed.sessions], [3, 'box_off', [{ chat_id: priya.half().id, convo_id: 'session-Priya' }]])
})

test('a chat that ended while its session was starting keeps none', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  await own(priya, 'hello')
  const { request } = await priya.bridge.waitFor((f) => f.request?.method === 'start')
  await priya.http('/people-chats/' + priya.half().id, { method: 'DELETE' })
  respond(priya.bridge, request, { convo_id: 'late' })
  await priya.bridge.waitFor((f) => f.request?.method === 'people_chat_session_end' && f.request.params.convo_id === 'late')
  assert.equal(sessionOf(priya), undefined)
  assert.equal(requests(priya, 'late').length, 0)
  assert.equal((await priya.http('/snapshot')).json.conversations.find((x) => x.id === 'late').people_chat_session, priya.half().id, 'and it stays hidden')
})

test('a start that fails is said, and the next message tries again', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  await own(priya, 'one')
  respond(priya.bridge, starts(priya.bridge)[0] ?? (await priya.bridge.waitFor((f) => f.request?.method === 'start')).request, null)
  await until(() => workLines(priya).length)
  assert.deepEqual([workLines(priya)[0].payload.body, work(priya)[0].state], ["Claude couldn't finish this.", 'failed'])
  priya.bridge.frames.length = 0
  await own(priya, 'two')
  await startsSession(priya)
  assert.deepEqual(requests(priya).map((r) => r.payload.body), ['two'])
  // Another chat's session is not taken for this one.
  priya.s.db.prepare("UPDATE chat_sessions SET ended_at=1").run()
  priya.s.db.prepare("UPDATE conversations SET people_chat_session='pr_other' WHERE id='session-Priya'").run()
  priya.bridge.frames.length = 0
  await own(priya, 'three')
  respond(priya.bridge, (await priya.bridge.waitFor((f) => f.request?.method === 'start')).request, { convo_id: 'session-Priya' })
  await until(() => work(priya)[2].state === 'failed')
  assert.equal(sessionOf(priya), undefined)
})

test('what the box reports moves the request, and only what nothing shows gets a line', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  const { convo } = await begin(priya)
  const [first] = work(priya)
  const state = () => work(priya).at(-1).state
  assert.equal((await report(priya, first.id, { state: 'started' })).json.state, 'started')
  priya.bridge.send({ op: 'publish', convo_id: convo, type: 'permission_request', payload: { tool: 'Bash' } })
  await until(() => state() === 'needs_ok')
  priya.bridge.send({ op: 'publish', convo_id: convo, type: 'prompt', payload: { question: 'Which?', kind: 'queued_release' } })
  priya.bridge.send({ op: 'publish', convo_id: convo, type: 'prompt', payload: { question: 'Which?' } })
  await until(() => state() === 'question')
  const seq = priya.s.db.prepare("SELECT max(seq) FROM events WHERE type='prompt'").pluck().get()
  priya.phone.send({ op: 'prompt_reply', convo_id: convo, target_seq: seq, choice: 'a' })
  await until(() => state() === 'started')
  assert.equal((await report(priya, first.id, { state: 'done', text: 'words' })).status, 400, 'words go another way')
  assert.equal((await report(priya, first.id, { state: 'question' })).status, 400)
  assert.equal((await report(priya, first.id, { state: 'done' }, { token: priya.token })).status, 403)
  const done = await report(priya, first.id, { state: 'done' }, { idem: 'same' })
  assert.deepEqual([done.status, done.json], [200, { work_id: first.id, state: 'done', seq: null }])
  assert.deepEqual((await report(priya, first.id, { state: 'done' }, { idem: 'same' })).json, done.json)
  assert.equal((await report(priya, first.id, { state: 'done' })).json.detail, 'closed')
  assert.deepEqual(workLines(priya), [])
  for (const [body, line] of [[{ state: 'failed', reason: 'restarted' }, 'Claude lost this when it restarted. Ask again if you still need it.'],
    [{ state: 'failed' }, "Claude couldn't finish this."], [{ state: 'no_answer' }, 'Claude finished but left no answer.']]) {
    await own(priya, 'next')
    await until(() => state() === 'started')
    const r = await report(priya, work(priya).at(-1).id, body)
    const last = workLines(priya).at(-1)
    assert.deepEqual([r.json.seq, last.payload.body, last.payload.work_reason, !!work(priya).at(-1).ended_at], [last.seq, line, body.reason, true])
  }
  // A second message while the first one runs.
  await status(priya, 'running')
  await own(priya, 'meanwhile')
  assert.equal(state(), 'busy')
})

test('the session is hidden: marked, never unread, and only what it asks notifies', async (t) => {
  const c = await sessionScene(t, places[0])
  const { priya } = c
  const phone = priya.s.db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='client'").get(priya.id)
  setApnsRegistration(priya.s.db, phone.id, { apnsToken: 'priya-apns', apnsEnv: 'prod' })
  const { convo } = await begin(priya)
  priya.phone.close()
  await settle()
  c.apns.calls.length = 0
  const chat = priya.half()
  const meta = priya.s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta' ORDER BY seq DESC").get(convo)
  assert.equal(JSON.parse(meta.payload).people_chat_session, chat.id)
  priya.bridge.send({ op: 'convo_upsert', convo_id: convo, title: 'Renamed', session_state: 'running' })
  priya.bridge.send({ op: 'publish', convo_id: convo, type: 'text', payload: { body: 'thinking aloud' } })
  priya.bridge.send({ op: 'convo_upsert', convo_id: convo, session_state: 'waiting' })
  priya.bridge.send({ op: 'publish', convo_id: convo, type: 'prompt', payload: { question: 'Which one?' } })
  await until(() => priya.s.db.prepare("SELECT 1 FROM events WHERE convo_id=? AND type='prompt'").get(convo))
  await settle()
  const row = (await priya.http('/snapshot')).json.conversations.find((x) => x.id === convo)
  assert.deepEqual([row.people_chat_session, row.unread_count, row.system], [chat.id, 0, undefined])
  await priya.bridge.send({ op: 'read_marker', convo_id: convo, up_to_seq: 1 })
  await settle()
  assert.equal(priya.s.db.prepare('SELECT unread_count FROM conversations WHERE id=?').get(convo).unread_count, 0, 'a recount agrees')
  const alerts = c.apns.calls.filter((x) => x.payload.aps.alert)
  assert.deepEqual(alerts.map((x) => [x.payload.aps.alert, x.payload.aps['thread-id']]), [[{ title: 'Claude', body: '? Which one?' }, chat.convo_id]])
  assert.ok(!JSON.stringify(c.apns.calls).includes(convo))
})

test('looking at the chat is looking at its session', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  const chat = priya.half().convo_id
  priya.phone.send({ op: 'viewing', convo_id: chat })
  const { convo } = await begin(priya)
  const activity = (state) => priya.bridge.send({ op: 'activity', convo_id: convo, state })
  const seen = (state) => priya.phone.waitFor((f) => f.convo_id === convo && f.activity?.state === state)
  activity('thinking')
  await seen('thinking')
  priya.phone.send({ op: 'viewing', convo_ids: [] })
  await settle()
  activity('tool')
  await settle(100)
  assert.ok(!priya.phone.frames.some((f) => f.activity?.state === 'tool'))
  priya.phone.send({ op: 'viewing', convo_ids: [chat] })
  await seen('tool')
})

test('the mission link is switched off where the session answers', async (t) => {
  const { priya } = await sessionScene(t, places[0], { work: 'on', bridge: [...BOX, 'people_chat_work', 'chat_work_answer'] })
  const at = `/people-chats/${priya.half().id}`
  for (const [path, opts] of [['/link', {}], ['/link', { method: 'PUT', body: { mission_id: 'x' } }], ['/work-chat', { method: 'PUT', body: { new: true } }]]) assert.equal((await priya.http(at + path, opts)).status, 404)
  priya.s.peopleChatSessionSwitch.set('off')
  assert.equal((await priya.http(at + '/link')).status, 200)
})

test('a session whose box was removed or made private is replaced', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  const { db } = priya.s
  await begin(priya)
  const other = createAgent(db, priya.id, 'box-q')
  const next = await priya.connect(other.token, BOX)
  db.prepare('UPDATE devices SET private=1 WHERE id=?').run(priya.box.deviceId)
  await own(priya, 'elsewhere')
  await startsSession(priya, 'second', { sock: next })
  assert.deepEqual([sessionOf(priya).device_id, requests(priya).map((r) => r.payload.body)], [other.deviceId, ['elsewhere']])
  // Switched off for her: it ends, and the per-chat agent answers again.
  priya.s.peopleChatSessionSwitch.set('Sam')
  db.prepare('UPDATE devices SET private=0 WHERE id=?').run(priya.box.deviceId)
  assert.match((await own(priya, 'x')).detail, /can't join/)
  sweepSessions({ db, hub: priya.s.hub })
  assert.deepEqual([sessionOf(priya), chatWay(db, priya.half())], [undefined, 'old'])
  await next.waitFor((f) => f.request?.method === 'people_chat_session_end' && f.request.params.convo_id === 'second')
})

test('before its first use the app is told which agent would answer', async (t) => {
  const { priya, sam } = await sessionScene(t, places[0], { session: 'Priya' })
  const none = { convo_id: null, state: 'none', kind: 'claude' }
  const told = () => JSON.parse(priya.s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta' ORDER BY seq DESC LIMIT 1").pluck().get(priya.half().convo_id)).people_chat.agents.find((a) => a.mine).session
  assert.deepEqual((await agentRow(priya)).session, none)
  assert.equal((await agentRow(sam)).session, undefined, 'the switch does not cover Sam')
  // Its box comes back without the feature, and with it again.
  for (const [features, session] of [[NEW, undefined], [BOX, none]]) {
    priya.bridge.close()
    await settle()
    priya.bridge = await priya.connect(priya.box.token, features)
    await settle()
    assert.deepEqual((await agentRow(priya)).session, session)
    assert.deepEqual(told(), session)
  }
  priya.bridge.close()
  await settle()
  assert.deepEqual((await agentRow(priya)).session, none, 'also while its box is off')
})

for (const old of [true, false]) {
  test(`a bridge that doesn't offer the session any more: ${old ? 'the per-chat agent answers' : 'the person is told'}`, async (t) => {
    const { priya } = await sessionScene(t, places[0])
    const { db } = priya.s
    const { convo } = await begin(priya)
    await own(priya, 'in hand')
    const back = async (features) => {
      priya.bridge.close()
      await settle()
      priya.bridge = await priya.connect(priya.box.token, features)
      await settle()
    }
    await back(old ? NEW : [])
    // What it had is over, and said at once.
    assert.deepEqual(work(priya).map((w) => w.state), ['failed', 'failed'])
    assert.equal(workLines(priya).at(-1).payload.body, "Claude couldn't finish this.")
    assert.deepEqual((await agentRow(priya)).session, old ? undefined : { convo_id: convo, state: 'unavailable', kind: 'claude' })
    const meta = db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta' ORDER BY seq DESC LIMIT 1").pluck().get(priya.half().convo_id)
    assert.equal(JSON.parse(meta).people_chat.agents.find((a) => a.mine).session?.state, old ? undefined : 'unavailable', 'the app is told')
    assert.equal((await reads(priya, '', { convo })).status, 404)

    if (old) {
      const m = await ask(priya, 'anyone there?')
      assert.deepEqual(calls(priya.bridge), [m.seq])
    } else {
      await own(priya, 'anyone there?')
      assert.match(priya.lines('chat.timeout').at(-1), /^Claude couldn't answer\. It may be offline/)
    }
    assert.equal(requests(priya, convo).length, 2)

    // It goes on with the same session once the bridge offers it again.
    await back(BOX)
    assert.equal((await agentRow(priya)).session.state, 'ready')
    await own(priya, 'and now?')
    assert.equal(requests(priya).at(-1).payload.body, 'and now?')
    assert.equal(sessionOf(priya).convo_id, convo)
    assert.equal(starts(priya.bridge).length, 0)
  })
}

test('another box takes over from one that offers no session any more', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  await begin(priya)
  const other = createAgent(priya.s.db, priya.id, 'box-q')
  const next = await priya.connect(other.token, BOX)
  priya.bridge.close()
  priya.bridge = await priya.connect(priya.box.token, NEW)
  await own(priya, 'elsewhere')
  await startsSession(priya, 'second', { sock: next })
  assert.deepEqual([sessionOf(priya).device_id, requests(priya).map((r) => r.payload.body)], [other.deviceId, ['elsewhere']])
  assert.deepEqual(calls(priya.bridge), [])
})

test('a request whose box was removed fails, and does not wait', async (t) => {
  const { priya } = await sessionScene(t, places[0])
  const { db } = priya.s
  await begin(priya)
  priya.bridge.close()
  await settle()
  // One whose box is only off goes on waiting.
  sweepSessions({ db, hub: priya.s.hub })
  assert.equal(work(priya)[0].state, 'started')
  revokeDevice(db, priya.box.deviceId)
  sweepSessions({ db, hub: priya.s.hub })
  assert.equal(work(priya)[0].state, 'failed')
  assert.equal(workLines(priya).at(-1).payload.body, "Claude couldn't finish this.")
})
