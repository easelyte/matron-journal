// What a person sets for all their people chats (src/settings.js people_chat,
// src/people-chat-level.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createUser } from '../src/auth.js'
import { exportPublicKey, generateFederationKey } from '../src/federation-envelope.js'
import { chatServices } from '../src/people-chat-services.js'
import { places, send } from './people-chat-to-world.js'
import { post } from './people-chat-world.js'
import { begin, BOX, own, posts, reads, requests, scene as chatScene, show, startsSession, until, work, workLines } from './people-chat-session-world.js'

const OPEN = { own: 'anything', theirs: 'files', posts: 'itself' }
const CAREFUL = { ...OPEN, own: 'asks' }
const STRICT = { own: 'files', theirs: 'never', posts: 'ok' }
const MIXES = ['anything', 'asks', 'files'].flatMap((own) => ['files', 'never'].flatMap((theirs) => ['itself', 'ok'].map((posts) => ({ own, theirs, posts }))))
// The strictest named level any of the three belongs to.
const named = (l) => l.own === 'files' || l.theirs === 'never' || l.posts === 'ok' ? 'strict' : l.own === 'asks' ? 'careful' : 'open'
const both = (l) => ({ level: named(l), limits: l })
const pick = ({ level, limits }) => ({ level, limits })
// A bridge from before the three limits.
const OLD = BOX.filter((f) => f !== 'people_chat_limits')

async function scene(t, where = 'two journals', opts = {}) {
  const c = await chatScene(t, where, opts)
  const { priya, sam } = c
  sam.phone = await sam.connect(sam.token)
  c.set = (people_chat, more = {}) => priya.http('/settings', { method: 'PATCH', body: { people_chat }, ...more })
  c.settings = async (token = priya.token) => (await priya.s.http('/settings', { token })).json
  c.chat = async () => (await priya.http('/people-chats/' + priya.half().id)).json.people_chat
  c.says = async (body) => {
    await send(sam, { body, to: 'peer' })
    await c.flush()
    return priya.texts().filter((e) => e.sender.startsWith('person:')).at(-1).seq
  }
  c.yes = (seqs) => priya.http(`/people-chats/${priya.half().id}/asks`, post({ seqs, decision: 'yes' }))
  // What counts now, everywhere it is said, for a request made now.
  c.inForce = async () => {
    const n = requests(priya).length
    await own(priya, 'and now?')
    const request = await until(() => requests(priya)[n])
    const said = [await c.chat(), (await reads(priya)).json, request.payload.people_chat_work].map(pick)
    assert.deepEqual(said, [said[0], said[0], said[0]])
    return said[0]
  }
  return c
}
const reconnects = async (p, features) => {
  p.bridge.close()
  await until(() => p.s.hub.connsOf(p.id).every((x) => x.kind !== 'agent'))
  p.bridge = await p.connect(p.box.token, features)
}

for (const where of places) {
  test(`every mix of the three counts part by part (${where})`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    await begin(priya)
    assert.deepEqual([(await c.settings()).people_chat, await c.inForce()], [OPEN, both(OPEN)])
    for (const limits of MIXES) {
      const name = JSON.stringify(limits)
      const r = await c.set(limits)
      assert.deepEqual([r.status, r.json.people_chat], [200, limits])
      assert.deepEqual(await c.inForce(), both(limits), name)

      const seq = await c.says('Claude, tidy up')
      const offered = !!(await c.chat()).asks?.some((a) => a.seq === seq)
      const n = requests(priya).length
      const said = await c.yes([seq])
      assert.deepEqual([offered, said.status, said.json.error], limits.theirs === 'files' ? [true, 200, undefined] : [false, 409, 'strict'], name)
      if (limits.theirs === 'files') assert.deepEqual(pick(requests(priya)[n].payload.people_chat_work), both(limits), name)
      else assert.equal(requests(priya).length, n)

      await c.flush()
      const before = sam.texts().length
      const { json } = await posts(priya, { text: 'All tidy.' })
      await c.flush()
      assert.deepEqual([json.shown_to, sam.texts().length - before], limits.posts === 'itself' ? ['both', 1] : ['only_you', 0], name)
      if (limits.posts === 'itself') continue
      assert.equal(priya.texts().at(-1).payload.why, 'strict')
      assert.equal((await show(priya, json.seq)).status, 200)
      await c.flush()
      assert.equal(sam.texts().length, before + 1)
    }
  })
}

test('all three together or nothing, and only for a person with such chats', async (t) => {
  const c = await scene(t)
  const { priya, sam } = c
  assert.equal((await c.set(CAREFUL)).status, 200)
  for (const bad of [null, true, 'strict', [], {}, { own: 'files' }, { own: 'files', theirs: 'never' }, { ...OPEN, own: 'all' }, { ...OPEN, theirs: ['files'] }, { ...OPEN, posts: null }, { ...OPEN, more: 1 }, { ...OPEN, own: 'constructor' }, [['own', 'anything']]]) {
    assert.equal((await c.set(bad)).status, 400, JSON.stringify(bad))
  }
  for (const body of [{ people_chat: OPEN, nope: 1 }, { people_chat: OPEN, notices: 'yes' }, { people_chat_with: ['Sam'] }, { people_chat: OPEN, people_chat_with: [] }]) {
    assert.equal((await priya.http('/settings', { method: 'PATCH', body })).status, 400, JSON.stringify(body))
  }
  assert.deepEqual((await c.settings()).people_chat, CAREFUL)
  // The others stay as they are, and Sam's are Sam's.
  await priya.http('/settings', { method: 'PATCH', body: { notices: false } })
  assert.deepEqual([(await c.settings()).people_chat, (await sam.http('/settings')).json.people_chat], [CAREFUL, OPEN])

  const off = await scene(t, 'one journal', { session: 'off' })
  assert.equal((await off.set(OPEN)).status, 400)
  assert.deepEqual(Object.keys(await off.settings()).filter((k) => k.startsWith('people')), [])
})

test('what is stored and can\'t be read is the least', async (t) => {
  const c = await scene(t)
  const { priya } = c
  await begin(priya)
  await c.set(OPEN)
  const store = (raw) => priya.s.db.prepare('UPDATE user_settings SET people_chat=? WHERE user_id=?').run(raw, priya.id)
  for (const raw of ['', '{', 'null', '[]', '"open"', '{"own":"anything"}', JSON.stringify({ ...OPEN, posts: undefined }), JSON.stringify({ ...OPEN, own: 'all' })]) {
    store(raw)
    assert.deepEqual([(await c.settings()).people_chat, await c.inForce()], [STRICT, both(STRICT)], raw)
  }
  store(null)
  assert.deepEqual([(await c.settings()).people_chat, await c.inForce()], [OPEN, both(OPEN)])
})

test('no box can change it, or is told it', async (t) => {
  const c = await scene(t)
  const { priya, sam } = c
  await begin(priya)
  await c.set(STRICT)
  for (const method of ['PATCH', 'PUT']) {
    const r = await priya.s.http('/settings', { token: priya.box.token, method, body: { people_chat: OPEN } })
    assert.deepEqual([r.status, r.json], [403, { error: 'forbidden' }])
  }
  assert.equal((await priya.s.http('/settings', { token: 'nope', method: 'PATCH', body: { people_chat: OPEN } })).status, 401)
  priya.bridge.send({ op: 'settings', settings: { people_chat: OPEN } })
  priya.bridge.send({ op: 'convo_upsert', convo_id: 'session-Priya', people_chat: OPEN, limits: OPEN })
  await posts(priya, { text: 'x', limits: OPEN, people_chat: OPEN })
  // Nor does what the other person has count here.
  assert.equal((await sam.http('/settings', { method: 'PATCH', body: { people_chat: OPEN } })).status, 200)
  assert.deepEqual([(await c.settings()).people_chat, await c.inForce()], [STRICT, both(STRICT)])

  const of = (view) => Object.keys(view).filter((k) => k.startsWith('people'))
  assert.deepEqual(of(await c.settings(priya.box.token)), [])
  const [phone, box] = [await priya.connect(priya.token), await priya.connect(priya.box.token, BOX)]
  const hello = (sock) => sock.frames.find((f) => f.op === 'hello_ok')
  assert.deepEqual([hello(phone).features.people_chat_settings, hello(box).features.people_chat_settings], [1, undefined])
  assert.deepEqual([hello(phone).settings.people_chat, hello(phone).settings.people_chat_with, of(hello(box).settings)], [STRICT, ['Sam'], []])
  await c.set(CAREFUL)
  const live = await phone.waitFor((f) => f.op === 'settings' && f.settings.people_chat.own === 'asks')
  assert.deepEqual([live.settings.people_chat, live.settings.people_chat_with], [CAREFUL, ['Sam']])
  const boxes = await until(() => box.frames.filter((f) => f.op === 'settings').at(-1))
  assert.deepEqual(of(boxes.settings), [])
})

test('who it counts for: contacts on a listed journal with the key they are pinned to', async (t) => {
  const c = await scene(t)
  const { priya, sam } = c
  await begin(priya)
  await c.set(CAREFUL)
  const { db } = priya.s
  const services = chatServices(db)
  const whom = async () => (await c.settings()).people_chat_with
  const list = services.fullTools
  assert.deepEqual([await whom(), await c.inForce()], [['Sam'], both(CAREFUL)])
  services.fullTools = [services.self]
  assert.deepEqual([await whom(), await c.inForce()], [[], both(STRICT)])
  services.fullTools = list
  const pinned = db.prepare("SELECT key_pub FROM fed_peers WHERE host='south.test'").pluck().get()
  const pin = db.prepare("UPDATE fed_peers SET key_pub=? WHERE host='south.test'")
  pin.run(exportPublicKey(generateFederationKey().publicKey))
  assert.deepEqual(await whom(), [])
  pin.run(pinned)
  assert.deepEqual(await whom(), ['Sam'])
  // Somebody on this journal counts only when it lists itself.
  const here = await createUser(db, 'Ada', 'pw')
  const add = db.prepare(`INSERT INTO contacts(id,user_id,peer_user,peer_user_id,display_name,state,created_at,updated_at) VALUES(?,?,?,?,?,'active',1,1)`)
  add.run('ct_ada', priya.id, 'Ada', here.id, 'Ada')
  assert.deepEqual(await whom(), ['Sam'])
  services.fullTools = [...list, services.self]
  assert.deepEqual(await whom(), ['Sam'])
  add.run('ct_back', here.id, 'Priya', priya.id, 'Priya')
  assert.deepEqual(await whom(), ['Ada', 'Sam'])
  assert.equal((await priya.http('/contacts/' + sam.name + '@south.test', { method: 'DELETE' })).status, 200)
  assert.deepEqual(await whom(), ['Ada'])
})

test('a bridge from before the three limits has everything or the least', async (t) => {
  const c = await scene(t, 'two journals', { bridge: OLD })
  const { priya } = c
  const start = await begin(priya)
  assert.deepEqual(await c.inForce(), both(OPEN))
  assert.equal(start.convo, 'session-Priya')
  for (const limits of MIXES.slice(1)) {
    await c.set(limits)
    assert.deepEqual(await c.inForce(), both(STRICT), JSON.stringify(limits))
  }
  // Also in the app: nothing it offers would come to nothing.
  await c.set(CAREFUL)
  const seq = await c.says('Claude, tidy up')
  assert.deepEqual([(await c.chat()).asks, (await c.yes([seq])).json, (await posts(priya, { text: 'x' })).json.shown_to], [undefined, { error: 'strict' }, 'only_you'])
  // Once it is a new one, what was set counts, and back.
  await reconnects(priya, BOX)
  assert.deepEqual(await c.inForce(), both(CAREFUL))
  await reconnects(priya, OLD)
  assert.deepEqual(await c.inForce(), both(STRICT))
  await c.set(OPEN)
  assert.deepEqual(await c.inForce(), both(OPEN))
})

test('the start of a session says it too', async (t) => {
  const c = await scene(t)
  const { priya } = c
  const mix = { own: 'asks', theirs: 'never', posts: 'itself' }
  await c.set(mix)
  assert.deepEqual(pick(await c.chat()), both(mix))
  await own(priya, 'hello')
  const { request } = await priya.bridge.waitFor((f) => f.request?.params?.people_chat_session)
  assert.deepEqual(pick(request.params.people_chat_session), both(mix))
  await startsSession(priya)
})

test('a change while a turn runs: its request keeps what it said, the next has the new, and the app hears at once', async (t) => {
  const c = await scene(t)
  const { priya } = c
  await begin(priya)
  const phone = await priya.connect(priya.token)
  const told = () => phone.frames.filter((f) => f.type === 'convo_meta' && f.convo_id === priya.half().convo_id).map((f) => pick(f.payload.people_chat))
  const [first] = requests(priya)
  for (const [limits, n] of [[STRICT, 1], [OPEN, 2], [{ ...OPEN, posts: 'ok' }, 3], [{ ...OPEN, theirs: 'never' }, 4]]) {
    await c.set(limits)
    await until(() => told().length >= n, 'the app was not told')
    assert.deepEqual(told().at(-1), both(limits))
    assert.deepEqual(pick((await reads(priya)).json), both(limits))
  }
  // Setting the same again is no news.
  const n = told().length
  await c.set({ ...OPEN, theirs: 'never' })
  await c.flush()
  assert.equal(told().length, n)
  assert.deepEqual(pick(requests(priya)[0].payload.people_chat_work), both(OPEN))
  assert.equal(requests(priya)[0].seq, first.seq)
})

test('what waits when `theirs` turns to never can\'t be approved, or handed over', async (t) => {
  const c = await scene(t)
  const { priya } = c
  await begin(priya)
  const never = { ...OPEN, theirs: 'never' }
  const waits = await c.says('Claude, tidy up')
  const approved = await c.says('Claude, tidy that up too')
  assert.deepEqual((await c.chat()).asks, [{ seq: waits }, { seq: approved }])
  // One had its yes while no box was there to take it.
  priya.bridge.close()
  await until(() => priya.s.hub.connsOf(priya.id).every((x) => x.kind !== 'agent'))
  priya.s.db.prepare('UPDATE chat_sessions SET ended_at=1').run()
  assert.equal((await c.yes([approved])).status, 200)
  await c.set(never)
  assert.equal((await c.chat()).asks, undefined)
  assert.deepEqual([(await c.yes([waits])).status, (await c.yes([waits])).json], [409, { error: 'strict' }])
  priya.bridge = await priya.connect(priya.box.token, BOX)
  await startsSession(priya, 'session-two')
  await until(() => work(priya).at(-1).state === 'failed')
  assert.equal(requests(priya, 'session-two').length, 0)
  assert.equal(workLines(priya).at(-1).payload.body, "Claude couldn't finish this.")
  // Her own still arrive. Set back, the one without an answer has its card
  // again, and still needs a yes.
  await own(priya, 'and mine?')
  await until(() => requests(priya, 'session-two').length === 1)
  await c.set(OPEN)
  assert.deepEqual([(await c.chat()).asks, requests(priya, 'session-two').length], [[{ seq: waits }], 1])
})
