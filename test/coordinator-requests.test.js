import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { upsertConversation } from '../src/journal.js'
import { startTestServer } from './helpers.js'

const convo = 'coordinator:main'
const base = '/convo/coordinator%3Amain/requests'
const own = 'user:alice'
const bridge = 'agent:box-a'

async function setup(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const agent = createAgent(s.db, alice.id, 'box-a')
  const client = createClientDevice(s.db, alice.id, 'phone')
  for (const id of [convo, 'other']) {
    upsertConversation(s.db, { id, ownerUserId: alice.id, agentDeviceId: agent.deviceId })
  }
  setCoordinatorConvoId(s.db, alice.id, convo)
  const insert = s.db.prepare('INSERT INTO events(user_id, convo_id, seq, ts, sender, type, payload) VALUES(?,?,?,?,?,?,?)')
  let seq = 0
  const event = (sender, type, payload, id = convo) => {
    seq++
    insert.run(alice.id, id, seq, seq * 1000, sender, type, JSON.stringify(payload))
    return seq
  }
  return {
    ...s, alice, agent, event,
    ask: (body, id) => event(own, 'text', { body }, id),
    reply: (body, payload) => event(bridge, 'text', { body, ...payload }),
    read: (path = base) => s.http(path, { token: client.token }),
  }
}

const row = (seq, text) => ({ seq, ts: seq * 1000, text })
const answerPath = (seq, path = base) => `${path}/${seq}/answers`

test('Coordinator request routes require the current Coordinator owner and a client token', async (t) => {
  const { db, http, alice, agent, ask, reply, read, event } = await setup(t)
  const seq = ask('Question')
  const agentSeq = reply('Reply')
  const wrongConvoSeq = ask('Elsewhere', 'other')
  const blankSeq = ask(' ')
  const mirrorSeq = event(own, 'text', { body: 'Mirror', fallback_for: 'item' })
  const bob = await createUser(db, 'bob', 'pw')
  const bobClient = createClientDevice(db, bob.id, 'phone')
  for (const path of [base, answerPath(seq)]) {
    assert.equal((await http(path)).status, 401)
    assert.deepEqual(await http(path, { token: agent.token }), { status: 403, json: { error: 'forbidden' } })
    assert.deepEqual(await http(path, { token: bobClient.token }), { status: 404, json: { error: 'not_found' } })
  }
  assert.deepEqual(await read(), { status: 200, json: { requests: [row(seq, 'Question')] } })
  assert.equal((await read(answerPath(seq))).status, 200)
  for (const anchor of [agentSeq, wrongConvoSeq, blankSeq, mirrorSeq, 999]) {
    assert.deepEqual(await read(answerPath(anchor)), { status: 404, json: { error: 'not_found' } })
  }
  for (const anchor of ['nope', '-1', '0', '1.5', '9007199254740992']) {
    assert.equal((await read(answerPath(anchor))).status, 400)
  }
  assert.equal((await read('/convo/other/requests')).status, 404)
  assert.equal((await read('/convo/missing/requests')).status, 404)
  setCoordinatorConvoId(db, alice.id, 'other')
  assert.equal((await read()).status, 404)
  assert.equal((await read(answerPath(seq))).status, 404)
})

test('request pages skip ineligible rows and summarize attachments and voice notes', async (t) => {
  const { event, ask, reply, read } = await setup(t)
  const text = ask('  Original question  ')
  const file = event(own, 'file', { name: 'notes.txt' })
  const image = event(own, 'image', { caption: ' A screenshot ', name: 'image.png' })
  const voice = event(own, 'file', { content_type: 'audio/mp4' })
  reply('[Voice note transcription]: Spoken question')
  const laterVoice = event(own, 'file', { content_type: 'audio/mp4' })
  const last = ask('Newest')
  reply('[Voice note transcription]: Too late')
  event(own, 'text', { body: 'Item mirror', fallback_for: 'item' })
  event('user:bob', 'text', { body: 'Someone else' })
  event(own, 'file', {})
  ask(' ')
  ask('Different conversation', 'other')
  assert.deepEqual(await read(base + '?limit=3'), {
    status: 200, json: { requests: [row(last, 'Newest'), row(laterVoice, 'Voice note'), row(voice, 'Spoken question')] },
  })
  assert.deepEqual(await read(base + '?limit=3&before_seq=' + voice), {
    status: 200, json: { requests: [row(image, 'A screenshot'), row(file, 'notes.txt'), row(text, 'Original question')] },
  })
  assert.deepEqual(await read(base + '?before_seq=' + text), { status: 200, json: { requests: [] } })
  for (const query of ['limit=0', 'limit=1.5', 'limit=nope', 'before_seq=', 'before_seq=1.5']) {
    assert.equal((await read(base + '?' + query)).status, 400)
  }
})

test('answers use tagged attribution and the untagged contiguous span', async (t) => {
  const { event, ask, reply, read } = await setup(t)
  const seq = ask('Question')
  const tag = { kind: 'user_message', ref: `${convo}:${seq}` }
  const first = reply('First untagged answer')
  reply('Queued', { notice: { kind: 'queue' } })
  const second = reply('Second untagged answer', { turn_causes: [] })
  reply('Other trigger', { turn_causes: [{ kind: 'routine' }] })
  reply('Wrong kind', { turn_causes: [{ ...tag, kind: 'item_reply' }] })
  reply('Wrong ref', { turn_causes: [{ ...tag, ref: `other:${seq}` }] })
  reply('Tagged mirror', { fallback_for: 'item', turn_causes: [tag] })
  reply('[Voice note transcription]: Words', { turn_causes: [tag] })
  reply(' ', { turn_causes: [tag] })
  event('user:bob', 'text', { body: 'Not an agent', turn_causes: [tag] })
  reply('Background', { notice: { kind: 'routine' }, turn_causes: [tag] })
  reply('Untagged after notice')
  const next = ask('Next question')
  const late = reply('Late tagged answer', { turn_causes: [{ kind: 'alert' }, tag] })
  const nextAnswer = reply('Answer to the next question')
  const attachment = event(own, 'file', { name: 'notes.txt' })
  reply('Untagged after next request')
  assert.deepEqual(await read(answerPath(seq)), {
    status: 200, json: { answers: [row(first, 'First untagged answer'), row(second, 'Second untagged answer'), row(late, 'Late tagged answer')] },
  })
  assert.deepEqual(await read(answerPath(next)), { status: 200, json: { answers: [row(nextAnswer, 'Answer to the next question')] } })
  assert.equal((await read(answerPath(attachment))).status, 200)
})

test('request and answer pages enforce result limits and count all events toward the answer scan cap', async (t) => {
  const { db, event, ask, reply, read } = await setup(t)
  const first = ask('First')
  const replies = []
  db.transaction(() => {
    for (let i = 0; i < 21; i++) replies.push(reply('Answer'))
    for (let i = 0; i < 201; i++) ask('Request')
  })()
  const distant = ask('Distant answers')
  db.transaction(() => {
    for (let i = 0; i < 3999; i++) event(bridge, 'tool_output', {})
    for (let i = 0; i < 3; i++) event(bridge, 'text', { body: 'Elsewhere' }, 'other')
  })()
  const edge = reply('Last event inside scan')
  reply('Outside scan', { turn_causes: [{ kind: 'user_message', ref: `${convo}:${distant}` }] })
  const recent = await read()
  const capped = await read(base + '?limit=1000')
  assert.equal(recent.json.requests.length, 50)
  assert.equal(capped.json.requests.length, 200)
  assert.deepEqual(recent.json.requests, capped.json.requests.slice(0, 50))
  assert.equal(capped.json.requests[0].seq, distant)
  assert.equal((await read(base + '?before_seq=' + capped.json.requests.at(-1).seq)).json.requests.length, 3)
  assert.deepEqual((await read(answerPath(first))).json.answers, replies.slice(0, 20).map((seq) => row(seq, 'Answer')))
  assert.deepEqual((await read(answerPath(distant))).json.answers, [row(edge, 'Last event inside scan')])
})
