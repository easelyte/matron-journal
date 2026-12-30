import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'

// One user, one conversation owned by an agent box, a prompt to answer, and
// two of the user's devices. `settle` sends a marker message and waits for it
// on every socket, so "nothing more arrived" is read after the journal has
// provably handled everything sent before it.
async function world(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: box.deviceId })
  upsertConversation(s.db, { id: 'c2', ownerUserId: alice.id, agentDeviceId: box.deviceId })
  const prompt = append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-a', type: 'prompt', payload: { question: 'ship it?', options: ['yes', 'no'] } })
  const connect = async (token) => {
    const ws = await makeWsClient(s.base, { token, cursor: null })
    t.after(() => ws.close())
    await ws.waitFor((f) => f.op === 'hello_ok')
    return ws
  }
  const login = async (name) => (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: name } })).json
  const [macLogin, phoneLogin] = [await login('mac'), await login('phone')]
  const agent = await connect(box.token)
  const mac = await connect(macLogin.token)
  const phone = await connect(phoneLogin.token)
  let markers = 0
  const settle = async () => {
    const body = `marker ${++markers}`
    mac.send({ op: 'send', convo_id: 'c1', payload: { body } })
    for (const ws of [agent, mac, phone]) await ws.waitFor((f) => f.kind === 'journal' && f.payload?.body === body)
  }
  const replies = (ws) => ws.journal().filter((f) => f.type === 'prompt_reply')
  const stored = () => s.db.prepare("SELECT seq, convo_id, payload, idem_key FROM events WHERE type='prompt_reply' ORDER BY seq").all()
  const reply = (ws, extra) => ws.send({ op: 'prompt_reply', convo_id: 'c1', target_seq: prompt.seq, choice: 'yes', ...extra })
  return { s, agent, mac, phone, macLogin, phoneLogin, prompt, settle, replies, stored, reply }
}

test('prompt_reply with a local_id is accepted once: a repeat stores nothing and forwards nothing', async (t) => {
  const w = await world(t)
  w.reply(w.mac, { local_id: 'r1' })
  const first = await w.agent.waitFor((f) => f.type === 'prompt_reply')
  assert.deepEqual(first.payload, { target_seq: w.prompt.seq, choice: 'yes', text: null })
  assert.equal(first.sender, 'user:alice')
  // The sender's own echo is its confirmation, as for `send`; the id itself
  // is not on the wire.
  const echo = await w.mac.waitFor((f) => f.type === 'prompt_reply')
  assert.equal(echo.seq, first.seq)
  assert.equal(JSON.stringify(echo).includes('r1'), false)
  await w.settle()

  // The same answer again, and the same id with a different answer: the
  // first one stands.
  w.reply(w.mac, { local_id: 'r1' })
  w.reply(w.mac, { local_id: 'r1', choice: 'no' })
  await w.settle()
  assert.equal(w.stored().length, 1)
  assert.equal(JSON.parse(w.stored()[0].payload).choice, 'yes')
  for (const ws of [w.agent, w.mac, w.phone]) assert.equal(w.replies(ws).length, 1)
  assert.equal(w.mac.frames.some((f) => f.op === 'error'), false)

  // The repeat took no seq: the next reply follows the second marker.
  w.reply(w.mac, { local_id: 'r2', choice: 'no' })
  const second = await w.agent.waitFor((f) => f.type === 'prompt_reply' && f.payload.choice === 'no')
  assert.equal(second.seq, first.seq + 3)
  assert.equal(w.stored().length, 2)
})

test('prompt_reply without a local_id is never deduped', async (t) => {
  const w = await world(t)
  w.reply(w.mac)
  w.reply(w.mac)
  w.reply(w.mac, { local_id: null })
  await w.settle()
  assert.equal(w.stored().length, 3)
  assert.deepEqual(w.stored().map((r) => r.idem_key), [null, null, null])
  assert.equal(w.replies(w.agent).length, 3)
})

test('prompt_reply local_ids are per device, per conversation, and apart from send local_ids', async (t) => {
  const w = await world(t)
  w.reply(w.mac, { local_id: 'same' })
  w.reply(w.phone, { local_id: 'same' })
  // Two sockets: either reply may be handled first, and a marker sent on one
  // says nothing about the other.
  for (const id of [w.macLogin.device_id, w.phoneLogin.device_id]) {
    await w.agent.waitFor((f) => f.type === 'prompt_reply' && f.sender_device_id === id)
  }
  assert.equal(w.stored().length, 2)
  assert.equal(w.replies(w.agent).length, 2)

  // Another conversation is another key space, as for `send`.
  w.mac.send({ op: 'prompt_reply', convo_id: 'c2', target_seq: 1, choice: 'yes', local_id: 'same' })
  await w.agent.waitFor((f) => f.type === 'prompt_reply' && f.convo_id === 'c2')
  assert.equal(w.stored().length, 3)

  // A message and a reply sharing a local_id are both stored, in either
  // order, and each still dedupes against its own kind.
  w.mac.send({ op: 'send', convo_id: 'c1', payload: { body: 'a message' }, local_id: 'same' })
  w.mac.send({ op: 'send', convo_id: 'c1', payload: { body: 'first of its id' }, local_id: 'both' })
  w.reply(w.mac, { local_id: 'both', choice: 'no' })
  w.mac.send({ op: 'send', convo_id: 'c1', payload: { body: 'a message' }, local_id: 'same' })
  w.reply(w.mac, { local_id: 'same' })
  await w.settle()
  assert.equal(w.stored().length, 4)
  const texts = w.agent.journal().filter((f) => f.type === 'text').map((f) => f.payload.body)
  assert.equal(texts.filter((b) => b === 'a message').length, 1)
  assert.equal(texts.filter((b) => b === 'first of its id').length, 1)
})

test('prompt_reply refuses a local_id that is not a usable id, storing nothing', async (t) => {
  const w = await world(t)
  for (const bad of ['', 7, { a: 1 }, ['r1'], true, 'x'.repeat(129)]) {
    const before = w.mac.frames.length
    w.reply(w.mac, { local_id: bad })
    const err = await w.mac.waitFor((f) => w.mac.frames.indexOf(f) >= before && f.op === 'error')
    assert.equal(err.code, 'bad_request')
    assert.equal(err.ref, 'prompt_reply')
  }
  await w.settle()
  assert.equal(w.stored().length, 0)
  w.reply(w.mac, { local_id: 'x'.repeat(128) })
  await w.agent.waitFor((f) => f.type === 'prompt_reply')
})
