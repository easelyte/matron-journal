// What the session behind a people chat posts and reads
// (src/people-chat-posts.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgent } from '../src/auth.js'
import { setApnsRegistration } from '../src/db.js'
import { chatMessages } from '../src/people-chat-agents.js'
import { FOLD, places, send } from './people-chat-to-world.js'
import { post } from './people-chat-world.js'
import { begin, own, posts, reads, scene, sessionOf, show, work } from './people-chat-session-world.js'

const last = (p) => p.texts().at(-1)
const text = 'My notes say 40 people.'

for (const where of places) {
  test(`a post is for both; to the other person it carries their name (${where})`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    await begin(priya)
    const a = await posts(priya, { work_id: work(priya)[0].id, text: 'Here is the plan.', to: 'chat' })
    assert.equal(a.status, 200, JSON.stringify(a.json))
    assert.deepEqual({ ...a.json, seq: 0 }, { seq: 0, shown_to: 'both', docs: [] })
    assert.equal(last(priya).seq, a.json.seq)
    assert.equal(last(priya).sender, 'agent:chat')
    assert.deepEqual(last(priya).payload, { body: 'Here is the plan.', agent_ref: priya.agent().agent_ref, to: 'own' })
    await c.flush()
    assert.equal(last(sam).payload.body, 'Here is the plan.')
    assert.deepEqual(last(sam).payload.notice, FOLD)
    assert.equal(last(sam).payload.via, 'agent')
    assert.equal(c.toSam().length, 0)

    const b = await posts(priya, { text: 'can you look?', to: 'other_person' })
    assert.equal(b.json.shown_to, 'both')
    await c.flush()
    assert.equal(last(sam).payload.body, '@Sam can you look?')
    assert.equal(last(sam).payload.notice, undefined)
    assert.equal(c.alerts().length, 1)
    // The notification says whose agent wrote it, or that the person did.
    await send(priya, { body: 'and this is me', to: 'peer' })
    await c.flush()
    const titles = c.toSam().filter((x) => x.payload.aps.alert).map((x) => x.payload.aps.alert.title)
    assert.deepEqual([titles[0], titles[1].split('@')[0]], ["Priya's agent", 'Priya'])
  })

  test(`what is private stays home, whoever it was meant for (${where})`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const m = await begin(priya)
    const [{ id }] = work(priya)
    const unread = priya.unread()
    for (const to of ['chat', 'other_person', 'only_you']) {
      const body = { work_id: id, text, to, private: to !== 'only_you', used: [{ kind: 'memories' }, { kind: 'connector', name: 'Gmail\u202e' }] }
      const r = await posts(priya, body, { idem: 'home-' + to })
      assert.equal(r.json.shown_to, 'only_you')
      const row = last(priya)
      assert.equal(row.sender, 'journal')
      assert.deepEqual(row.payload, {
        body: text, notice: 'chat.private', agent_ref: priya.agent().agent_ref, ...(to === 'only_you' ? {} : { why: 'private' }),
        used: [{ kind: 'memories' }, { kind: 'connector', name: 'Gmail' }], ask_seq: m.seq,
      })
      assert.equal((await posts(priya, body, { idem: 'home-' + to })).json.duplicate, true)
    }
    assert.equal(priya.unread(), unread + 3)
    // What follows crosses, and so does a gap that is delivered again.
    const table = where === 'two journals' ? 'fed_rooms SET gap_seq' : 'person_rooms SET owner_gap_seq'
    priya.s.db.prepare(`UPDATE ${table}=1 WHERE id=?`).run(priya.half().id)
    await posts(priya, { text: 'after' })
    await send(priya, { body: 'and me', to: 'peer' })
    await c.flush()
    const seen = sam.s.db.prepare('SELECT payload FROM events WHERE user_id=?').pluck().all(sam.id).join('\n')
    assert.ok(seen.includes('and me') && seen.includes('after'))
    assert.ok(!seen.includes(text))
    // The per-chat agent, should it come back, can't repeat it either.
    const { db } = priya.s
    db.prepare('UPDATE chat_agents SET device_id=?, agent_convo_id=?, started_at=1, call_seq=?, pending_seq=NULL WHERE user_id=? AND remote=0').run(priya.box.deviceId, 'log', last(priya).seq, priya.id)
    db.prepare("INSERT INTO conversations(id,owner_user_id,title,session_state,created_at,system) VALUES('log',?,'log','done',1,?)").run(priya.id, 'people_chat_agent:' + priya.half().id)
    const old = chatMessages(db, { kind: 'agent', userId: priya.id, deviceId: priya.box.deviceId }, priya.half().convo_id, '0', 50)
    assert.ok(old.some((e) => e.payload.body === 'after'))
    assert.ok(!JSON.stringify(old).includes(text))
  })

  test(`Show sends the stored text, once (${where})`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    await begin(priya)
    const { json: { seq } } = await posts(priya, { text, private: true })
    const a = await show(priya, seq)
    assert.equal(a.status, 200, JSON.stringify(a.json))
    assert.deepEqual(last(priya).payload, { body: text, to: 'peer', not_typed: true, work_shown: seq })
    assert.equal(last(priya).sender, 'user:Priya')
    assert.deepEqual((await show(priya, seq)).json, a.json)
    await c.flush()
    assert.equal(sam.texts().filter((e) => e.payload.body === text).length, 1)
    assert.equal(last(sam).payload.via, 'user')
    // Only such a row, and only one's own.
    assert.equal((await show(priya, a.json.seq)).status, 404)
    assert.equal((await show(sam, last(sam).seq)).status, 404)
    assert.equal((await priya.http(`/people-chats/${priya.half().id}/show`, post({}))).status, 400)
    await priya.http(`/people-chats/${priya.half().id}`, { method: 'DELETE' })
    assert.equal((await show(priya, seq)).json.error, 'not_open')
  })
}

test('a notification of what the own agent says has its name', async (t) => {
  const c = await scene(t, 'one journal', { bridge: ['people_chat_session_codex', 'people_chat_levels'] })
  const { priya, sam } = c
  await begin(priya)
  const phone = priya.s.db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='client'").get(priya.id)
  setApnsRegistration(priya.s.db, phone.id, { apnsToken: 'priya-apns', apnsEnv: 'prod' })
  priya.phone.close()
  await c.flush()
  c.apns.calls.length = 0
  await posts(priya, { text })
  await posts(priya, { text, private: true })
  await posts(priya, { text, to: 'other_person' })
  await c.flush()
  const titles = (token) => c.apns.calls.filter((x) => x.deviceToken === token && x.payload.aps.alert).map((x) => x.payload.aps.alert.title)
  assert.deepEqual([titles('priya-apns'), titles('sam-apns')], [['Codex', 'Codex', 'Codex'], ["Priya's agent"]])
  sam.phone = await sam.connect(sam.token)
  await send(sam, { body: 'hello', to: 'peer' })
  await c.flush()
  assert.equal(titles('priya-apns').at(-1), 'Sam')
})

test('only the box that runs the session posts and reads', async (t) => {
  const { priya, sam } = await scene(t)
  const { convo } = await begin(priya)
  const other = createAgent(priya.s.db, priya.id, 'box-other')
  for (const token of [other.token, sam.box.token]) {
    assert.equal((await posts(priya, { text }, { token })).status, 404)
    assert.equal((await reads(priya, '', { token })).status, 404)
    assert.equal((await reads(priya, '/messages', { token })).status, 404)
  }
  assert.equal((await posts(priya, { text }, { token: priya.token })).status, 403)
  assert.equal((await posts(priya, { text }, { convo: 'nothing' })).status, 404)
  priya.s.peopleChatSessionSwitch.set('off')
  assert.equal((await posts(priya, { text })).status, 404)
  assert.equal((await reads(priya)).status, 404)
  priya.s.peopleChatSessionSwitch.set('on')
  assert.equal((await reads(priya)).status, 200)
  await priya.http(`/people-chats/${priya.half().id}`, { method: 'DELETE' })
  assert.deepEqual([(await posts(priya, { text }, { convo })).json, (await posts(priya, { text }, { convo, token: other.token })).status], [{ error: 'not_open' }, 404])
})

test('a post is checked, and the same key gives the same answer', async (t) => {
  const { priya, sam } = await scene(t)
  await begin(priya)
  const before = priya.texts().length
  const no = [{ text: null }, { text: ' ' }, { text: '\u200b' }, { text: 'x'.repeat(16001) }, { text, to: 'all' }, { text, private: 'yes' }, { text, auto: 1 }, { text, why: 'x' }, { text, work_id: 'cw_x' },
    { text, used: [{ kind: 'x' }] }, { text, used: Array(9).fill({ kind: 'search' }) }, { text: 'x'.repeat(15999), to: 'other_person' }]
  for (const body of no) {
    const r = await posts(priya, body)
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80))
    assert.ok(r.json.detail)
  }
  assert.equal((await posts(priya, { text }, { idem: null })).status, 400)
  assert.equal(priya.texts().length, before)
  const a = await posts(priya, { text }, { idem: 'one' })
  assert.deepEqual((await posts(priya, { text }, { idem: 'one' })).json, { ...a.json, duplicate: true })
  assert.deepEqual([(await posts(priya, { text, private: true }, { idem: 'one' })).status, (await posts(priya, { text: 'x' }, { idem: 'one' })).json], [409, { error: 'conflict' }])
  assert.equal(priya.texts().length, before + 1)
  assert.equal(sam.texts().filter((e) => e.payload.body === text).length, 1)
})

test('the session reads the chat: who wrote what, and what is new to it', async (t) => {
  const { priya, sam } = await scene(t)
  sam.phone = await sam.connect(sam.token)
  const m = await begin(priya, 'first')
  await posts(priya, { text: 'to both' })
  await posts(priya, { text: 'just you', private: true })
  await send(sam, { body: 'Loo\u200bks \u202egood', to: 'peer' })
  await send(sam, { body: 'and this', to: 'peer' })
  let chat = (await reads(priya)).json
  assert.deepEqual(chat, { chat_id: priya.half().id, level: 'open', limits: { own: 'anything', theirs: 'files', posts: 'itself' }, work: [work(priya)[0].id], me: 'Priya', peer: 'Sam', new: { count: 2, after: 0 }, docs: [] })

  const all = (await reads(priya, '/messages')).json
  assert.equal(all.more, false)
  assert.deepEqual(all.messages.map(({ from, to, text, private: p }) => [from, to, text, p]), [
    ['me', 'peer', 'hi', undefined], ['me', 'own', 'first', undefined], ['my_agent', 'own', 'to both', undefined],
    ['my_agent', 'own', 'just you', true], ['peer', 'peer', 'Looks good', undefined], ['peer', 'peer', 'and this', undefined],
  ])
  assert.ok(all.messages.every((e) => e.ts > 0 && Array.isArray(e.files) && Array.isArray(e.docs)))
  const pick = async (q) => { const r = (await reads(priya, '/messages?' + q)).json; return [r.messages.map((e) => e.text), r.more] }
  assert.deepEqual(await pick('limit=2'), [['Looks good', 'and this'], true])
  assert.deepEqual(await pick(`after=${m.seq}&limit=2`), [['to both', 'just you'], true])
  assert.deepEqual(await pick(`before=${m.seq}`), [['hi'], false])
  for (const q of ['limit=0', 'after=x', 'after=1&before=2']) assert.equal((await reads(priya, '/messages?' + q)).status, 400)

  // Reading changes nothing. The next request does, from what the last one saw.
  assert.equal((await reads(priya)).json.new.count, 2)
  priya.s.db.prepare('UPDATE chat_work SET begun=1').run()
  await own(priya, 'second')
  chat = (await reads(priya)).json
  assert.equal(chat.new.count, 2)
  assert.ok(chat.new.after >= m.seq && chat.new.after < all.messages[2].seq)
  assert.equal(sessionOf(priya).read_seq, chat.new.after)
})
