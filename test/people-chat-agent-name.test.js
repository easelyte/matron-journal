// A person's own agent is called Claude or Codex, after the bridge that runs
// it. The other person sees neither.
import test from 'node:test'
import assert from 'node:assert/strict'
import { scene, places, send, ask, op, done, started, NEW } from './people-chat-to-world.js'
import { createAgent } from '../src/auth.js'
import { migratePersonRoomsForChat } from '../src/db.js'
import { sweepChatCalls } from '../src/people-chat-agents.js'
import { peopleChatView } from '../src/people-chat-view.js'

const CODEX = [...NEW, 'people_chat_codex']
const view = p => peopleChatView(p.s.db, p.half())
const own = p => view(p).agents.find(a => a.mine)
const log = p => p.s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='text' ORDER BY seq").all(p.agent().agent_convo_id)
  .map(e => JSON.parse(e.payload).body)
const shown = (p, name) => p.phone.waitFor(f => f.type === 'convo_meta' && f.payload.people_chat?.agents.some(a => a.mine && a.name === name))

for (const where of places) {
  test(`${where}: each person's agent has its own name, and the other person sees neither`, async t => {
    const c = await scene(t, where, { bridge: CODEX })
    const { priya, sam } = c
    assert.deepEqual([own(priya).name, own(priya).label], ['Codex', 'Your agent'])
    assert.equal(own(sam).name, 'Claude')
    const m = await ask(priya)
    await op(priya, 'people_chat_post', { body: 'an answer', idem: 'a' })
    await done(priya, m.seq)
    await c.flush()
    assert.deepEqual(log(priya), ['Priya called Codex.', 'an answer', 'Codex finished answering.'])
    assert.equal(view(sam).agents.find(a => !a.mine).name, "Priya's agent")
    assert.equal(view(priya).agents.find(a => !a.mine).name, "Sam's agent")
    assert.doesNotMatch(JSON.stringify([view(sam), sam.texts()]), /codex/i)
    assert.doesNotMatch(JSON.stringify(view(priya)), /claude|runtime/i)
  })
}

test('the journal uses the name in all its own lines', async t => {
  const { priya } = await scene(t, 'one journal', { bridge: CODEX })
  const m = await ask(priya)
  await op(priya, 'foreign_notice', { text: 'a note', idem: 'n' })
  await op(priya, 'foreign_action_request', { what: 'a task', why: 'a reason', idem: 'r' })
  await done(priya, m.seq)
  const second = await ask(priya)
  await done(priya, second.seq, 'failed')
  assert.deepEqual(log(priya), ['Priya called Codex.', 'Codex sent you a notice.', 'Codex sent you a request.', 'Codex finished answering.',
    'Priya called Codex.', "Codex couldn't finish answering."])
  assert.deepEqual(priya.lines('chat.timeout'), ["Codex couldn't answer. It may be offline or at its usage limit. Send your message again, or tap Talk to Sam."])

  const { agent_ref: ref } = priya.agent()
  const mention = { body: '@Codex help', mentions: [{ kind: 'agent', ref, start: 0, len: 6 }] }
  const third = await send(priya, mention)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === third.seq)
  await done(priya, third.seq, 'failed')
  assert.equal(priya.lines('chat.timeout').at(-1), "Codex couldn't answer right now. Try again with @Codex.")

  const use = priya.s.db.prepare("INSERT INTO chat_agent_usage VALUES(?,?,'call',?)")
  for (let i = 0; i < 60; i++) use.run(priya.half().id, ref, Date.now())
  await send(priya, { body: 'one more', to: 'own' })
  assert.match(priya.lines('chat.break')[0], /^Codex is taking a break /)
})

test('only the one flag of a bridge changes the name; anything else is Claude', async t => {
  const { priya, sam } = await scene(t, 'one journal', { bridge: [...NEW, 'codex', 'people_chat_gemini', 'people_chat_codex_2'] })
  assert.equal(own(priya).name, 'Claude')
  // Neither an app of theirs nor the other person's bridge has a say.
  await priya.connect(priya.token, CODEX)
  await sam.connect(sam.box.token, CODEX)
  assert.equal(own(priya).name, 'Claude')
  assert.equal(own(sam).name, 'Codex')
})

test('the name follows the bridge when it changes, before and after the first message', async t => {
  const { priya } = await scene(t)
  const change = async features => {
    priya.bridge.close()
    priya.bridge = await priya.connect(priya.box.token, features)
  }
  assert.equal(own(priya).name, 'Claude')
  await change(CODEX)
  await shown(priya, 'Codex')
  assert.equal(own(priya).name, 'Codex')
  const m = await ask(priya)
  await done(priya, m.seq)
  assert.equal(priya.agent().device_id, priya.box.deviceId)
  await change(NEW)
  assert.equal(own(priya).name, 'Claude')
  // While the bridge cannot run any agent the last name stays.
  await change(CODEX)
  await change([])
  assert.equal(own(priya).name, 'Codex')
})

test('a chat that moves to another computer takes the name from there', async t => {
  const { priya } = await scene(t, 'one journal', { bridge: CODEX })
  const m = await ask(priya)
  await done(priya, m.seq)
  const { db } = priya.s
  const other = createAgent(db, priya.id, 'box-b')
  const bridge = await priya.connect(other.token, NEW)
  assert.equal(own(priya).name, 'Codex', 'another bridge does not rename a bound agent')
  db.prepare('UPDATE devices SET private=1 WHERE id=?').run(priya.box.deviceId)
  await send(priya, { body: 'still there?', to: 'own' })
  await started(bridge)
  await shown(priya, 'Claude')
  assert.equal(priya.agent().device_id, other.deviceId)
  assert.equal(log(priya).at(-1), 'Priya called Claude.')
})

test('a computer that takes over an open question gives the agent its name', async t => {
  const { priya } = await scene(t, 'one journal', { bridge: CODEX })
  await ask(priya)
  const other = createAgent(priya.s.db, priya.id, 'box-b')
  const bridge = await priya.connect(other.token, NEW)
  priya.bridge.close()
  await priya.connect(priya.box.token, [])
  const { db, hub, broker } = priya.s
  sweepChatCalls({ db, hub, broker, spawnStartTimeoutMs: 1000 }, priya.agent().capability_wait_until)
  await started(bridge)
  assert.equal(priya.agent().device_id, other.deviceId)
  await shown(priya, 'Claude')
})

test('agents saved before the name was stored are Claude until their bridge says otherwise', async t => {
  const { priya } = await scene(t)
  const { db } = priya.s
  db.exec('ALTER TABLE chat_agents DROP COLUMN runtime')
  migratePersonRoomsForChat(db)
  assert.equal(own(priya).name, 'Claude')
  await priya.connect(priya.box.token, CODEX)
  assert.equal(own(priya).name, 'Codex')
})
