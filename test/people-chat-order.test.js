// An open app skips an event older than the newest it has, whatever chat it is
// in. So a person's live events must arrive in the order of their seq, and
// every one saved must arrive.
import test from 'node:test'
import assert from 'node:assert/strict'
import { settle, post } from './people-chat-world.js'
import { world } from './federation-world.js'
import { makeWsClient } from './helpers.js'
import { places, scene, people, send, ask, say, done } from './people-chat-to-world.js'

// The person's open app, from here on.
async function app(t, s, userId, token) {
  const sock = await makeWsClient(s.base, { token, cursor: null })
  t.after(() => sock.close())
  await sock.waitFor(f => f.op === 'hello_ok')
  const from = s.db.prepare('SELECT coalesce(max(seq),0) FROM events WHERE user_id=?').pluck().get(userId)
  return {
    async check(label) {
      await settle()
      const saved = s.db.prepare('SELECT seq FROM events WHERE user_id=? AND seq>? ORDER BY seq').pluck().all(userId, from)
      const seen = sock.journal().map(f => f.seq)
      assert.ok(saved.length, label + ': something was saved')
      assert.deepEqual(seen, saved, label)
    },
    // What it shows, in order: a message's words, or the kind of event.
    shows: () => sock.journal().map(f => f.type === 'text' ? f.payload.body : f.type),
  }
}
const personApp = (t, p) => app(t, p.s, p.id, p.token)

for (const where of places) {
  test(`${where}: from the invite to the end, both apps get every event in order`, async t => {
    const c = await people(t, where)
    const apps = { priya: await personApp(t, c.priya), sam: await personApp(t, c.sam) }
    const both = async label => { await c.flush(); for (const [name, a] of Object.entries(apps)) await a.check(`${label}, ${name}`) }
    const http = (p, path, o) => p.s.http(path, { token: p.token, ...o })
    const started = await http(c.priya, '/people-chats', post({ contact: c.priya.contact, body: 'first' }))
    assert.equal(started.status, 201)
    await both('invite')
    for (const a of Object.values(apps)) assert.equal(a.shows()[0], 'convo_meta', 'the chat has its name before its first message')
    assert.deepEqual(apps.priya.shows().filter(x => x !== 'convo_meta'), ['You started this chat with Sam.', 'first'])
    const half = p => p.s.db.prepare('SELECT * FROM chat_sides WHERE user_id=?').get(p.id)
    const phone = await makeWsClient(c.priya.s.base, { token: c.priya.token, cursor: null })
    t.after(() => phone.close())
    await phone.waitFor(f => f.op === 'hello_ok')
    for (const body of ['two', 'three']) phone.send({ op: 'send', convo_id: half(c.priya).convo_id, type: 'text', payload: { body }, local_id: body })
    await phone.waitFor(f => f.payload?.local_id === 'three')
    assert.equal((await http(c.sam, `/people-chats/${half(c.sam).id}/answer`, post({ decision: 'open' }))).status, 200)
    await both('open, with messages that waited')
    const shown = apps.sam.shows()
    const heading = shown.indexOf('Priya wrote these before you opened the chat')
    assert.deepEqual(shown.slice(heading).filter(x => x !== 'convo_meta').slice(0, 3), ['Priya wrote these before you opened the chat', 'two', 'three'])
    assert.equal((await http(c.priya, '/people-chats/' + half(c.priya).id, { method: 'DELETE' })).status, 200)
    await both('end')
  })

  test(`${where}: what an agent writes reaches the other person's open app`, async t => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const apps = [await personApp(t, sam), await personApp(t, priya)]
    const m = await ask(priya, 'tell Sam it is on Friday')
    assert.ok((await say(priya, 'It is on Friday.', { to: 'peer' })).seq)
    assert.ok((await say(priya, 'I told Sam.')).seq)
    await done(priya, m.seq)
    await c.flush()
    for (const a of apps) await a.check('passed on')
    assert.ok(apps[0].shows().includes('@Sam It is on Friday.'))
  })
}

test('after the line was cut, everything that waited arrives in order', async t => {
  const c = await scene(t, 'two journals')
  const { priya, sam } = c
  const a = await personApp(t, sam)
  const hold = priya.s.db.prepare("UPDATE fed_outbox SET next_at=? WHERE state='queued' AND op LIKE 'chat.%'")
  for (const body of ['one', 'two', 'three']) {
    const m = await ask(priya, body)
    hold.run(Date.now() + 3600000)
    assert.ok((await say(priya, 'about ' + body, { to: 'peer', seen_seq: m.seq })).seq)
    hold.run(Date.now() + 3600000)
    await done(priya, m.seq)
  }
  await send(priya, { body: 'from Priya', to: 'peer' })
  hold.run(0)
  await c.flush()
  await a.check('after the cut')
  assert.deepEqual(a.shows().filter(x => x !== 'convo_meta').slice(-7),
    ['one', '@Sam about one', 'two', '@Sam about two', 'three', '@Sam about three', 'from Priya'])
})

test('a new invite after an end that never arrived closes the old chat and shows the new one', async t => {
  const c = await scene(t, 'two journals')
  const { priya, sam } = c
  const a = await personApp(t, sam)
  assert.equal((await priya.http('/people-chats/' + priya.half().id, { method: 'DELETE' })).status, 200)
  priya.s.db.prepare("UPDATE fed_outbox SET state='cancelled' WHERE op='chat.end'").run()
  sam.s.db.prepare("UPDATE fed_rooms SET answered_at=1 WHERE kind='chat'").run()
  assert.equal((await priya.http('/people-chats', post({ contact: priya.contact, body: 'again' }))).status, 201)
  await c.flush()
  await a.check('replaced')
  assert.ok(a.shows().includes('again') && a.shows().includes('Priya ended the chat.'))
})

test('a chat that opens by itself arrives in order', async t => {
  const w = await world(t, { peopleChat: 'on', trustRooms: { 'b.example': 'bob:alice@a.example' } })
  const a = await app(t, w.b, w.users.bob.id, w.tokens.bob)
  assert.equal((await w.phones.alice('/people-chats', post({ contact: 'bob@b.example', body: 'hello' }))).status, 201)
  await w.settle()
  await a.check('opened by itself')
  assert.ok(a.shows().includes('hello'))
})
