// A chat agent whose sign-in ended says so, instead of "It may be offline or
// at its usage limit". The bridge gives the reason; one that gives none, or
// one this journal does not know, keeps the old line.
import test from 'node:test'
import assert from 'node:assert/strict'
import { settle } from './people-chat-world.js'
import { ask, NEW, NO_ANSWER, NO_ANSWERS, op, places, say, scene, send } from './people-chat-to-world.js'

const SIGN_IN = 'Claude needs to sign in again on your computer. Then send your message again, or tap Talk to Sam.'
const last = (p) => p.texts().filter((e) => e.sender === 'journal').at(-1).payload
const turn = (p, seen_seq, args) => op(p, 'people_chat_turn', { seen_seq, ...args })

for (const where of places) {
  test(`${where}: a turn that failed because the sign-in ended`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const m = await ask(priya)
    assert.equal((await turn(priya, m.seq, { outcome: 'failed', reason: 'signed_out' })).error, undefined)
    assert.deepEqual(last(priya), { body: SIGN_IN, notice: 'chat.timeout', reason: 'signed_out' })
    await c.flush()
    assert.ok(!JSON.stringify(sam.texts()).includes('sign in'), 'only its person is told')
    // Signed in again: the next message is answered as before.
    const n = await ask(priya, 'and now?')
    await say(priya, 'here', { seen_seq: n.seq })
    await turn(priya, n.seq)
    assert.equal(priya.lines('chat.timeout').length, 1)
  })
}

test('several messages that waited get one line', async (t) => {
  const { priya } = await scene(t)
  const m = await ask(priya)
  await ask(priya, 'another')
  await turn(priya, m.seq, { outcome: 'failed', reason: 'signed_out' })
  assert.deepEqual(priya.lines('chat.timeout'), ['Claude needs to sign in again on your computer. Then send your last messages again, or tap Talk to Sam.'])
})

test('no reason, an unknown one, and one on a finished turn keep the old line', async (t) => {
  const { priya } = await scene(t)
  for (const args of [{ outcome: 'failed' }, { outcome: 'failed', reason: 'moon' }, { outcome: 'failed', reason: { a: 1 } }, { outcome: 'ok', reason: 'signed_out' }]) {
    const m = await ask(priya)
    await turn(priya, m.seq, args)
    assert.deepEqual(last(priya), { body: NO_ANSWER, notice: 'chat.timeout' }, JSON.stringify(args))
  }
})

test('a start refused because the sign-in ended', async (t) => {
  for (const [code, body] of [['signed_out', SIGN_IN], ['failed', NO_ANSWER]]) {
    const { priya } = await scene(t)
    await send(priya, { body: 'a question', to: 'own' })
    const { request } = await priya.bridge.waitFor((f) => f.request?.params?.people_chat)
    priya.bridge.send({ op: 'agent_response', request_id: request.request_id, to_device_id: 0, ok: false, error: { code } })
    await priya.phone.waitFor((f) => f.payload?.notice === 'chat.timeout')
    assert.equal(last(priya).body, body)
    assert.equal(last(priya).reason, code === 'signed_out' ? code : undefined)
  }
})

test('a bridge that comes back signed out says so in its hello', async (t) => {
  for (const [features, bodies] of [
    [['people_chat_signed_out'], [SIGN_IN.replace('your message', 'your last messages'), SIGN_IN]],
    [[], [NO_ANSWERS, NO_ANSWER]],
  ]) {
    const { priya } = await scene(t)
    const m = await ask(priya)
    await say(priya, 'done', { seen_seq: m.seq })
    await turn(priya, m.seq)
    priya.bridge.close()
    await settle(50)
    const { db } = priya.s
    priya.bridge = await priya.connect(priya.box.token, features)
    // It has 90 seconds to come back capable; here they are over.
    await send(priya, { body: 'one', to: 'own' })
    await send(priya, { body: 'two', to: 'own' })
    assert.deepEqual(priya.lines('chat.timeout'), [])
    db.prepare('UPDATE chat_agents SET capability_wait_until=1 WHERE user_id=? AND remote=0').run(priya.id)
    const { sweepChatCalls } = await import('../src/people-chat-agents.js')
    sweepChatCalls({ db, hub: priya.s.hub })
    assert.deepEqual(priya.lines('chat.timeout'), [bodies[0]])
    await send(priya, { body: 'three', to: 'own' })
    assert.deepEqual(priya.lines('chat.timeout'), bodies, 'known by now, so at once')
    // Signed in again.
    priya.bridge.close()
    await settle(50)
    priya.bridge = await priya.connect(priya.box.token, NEW)
    await send(priya, { body: 'four', to: 'own' })
    await priya.bridge.waitFor((f) => f.request?.params?.people_chat || f.event === 'called')
    assert.equal(priya.lines('chat.timeout').length, 2)
  }
})
