// The session behind a people chat: which agent answers, how it starts, what
// it is handed and what it reports.
import test from 'node:test'
import assert from 'node:assert/strict'
import { places, scene } from './people-chat-to-world.js'
import { chatWay } from '../src/people-chat-session.js'

const NEW = ['people_chat', 'people_chat_to']

test('one place decides which agent answers a chat', async (t) => {
  const c = await scene(t, places[0], { session: 'Priya', bridge: [...NEW, 'people_chat_session'], samBridge: [...NEW, 'people_chat_session'] })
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
  db.prepare('UPDATE devices SET features=? WHERE id=?').run(JSON.stringify([...NEW, 'people_chat_session_codex']), priya.box.deviceId)
  assert.equal(chatWay(db, priya.half()), 'session', 'any kind of agent')
  for (const flag of ['private', 'protected']) {
    db.prepare(`UPDATE devices SET ${flag}=1 WHERE id=?`).run(priya.box.deviceId)
    assert.equal(chatWay(db, priya.half()), 'old')
    db.prepare(`UPDATE devices SET ${flag}=0 WHERE id=?`).run(priya.box.deviceId)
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
