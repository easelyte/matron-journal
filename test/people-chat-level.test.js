// How much a person's own agent may do in a people chat, and with whom
// (src/people-chat-level.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runAdmin } from '../bin/matron-admin.js'
import { createUser } from '../src/auth.js'
import { exportPublicKey, generateFederationKey, keyFingerprint } from '../src/federation-envelope.js'
import { parseFullTools } from '../src/people-chat-level.js'
import { chatServices } from '../src/people-chat-services.js'
import { KEY } from './federation-world.js'
import { list, places, send } from './people-chat-to-world.js'
import { post } from './people-chat-world.js'
import { begin, BOX, own, posts, reads, requests, scene as chatScene, show, startsSession, until, work, workLines } from './people-chat-session-world.js'

const newKey = () => exportPublicKey(generateFederationKey().publicKey)
const entry = (s) => `${s.federation.host}=${s.federation.key.fingerprint}`
const quiet = { error: () => {} }

async function scene(t, where = 'two journals', opts = {}) {
  const c = await chatScene(t, where, opts)
  const { priya, sam } = c
  sam.phone = await sam.connect(sam.token)
  // What Priya's operator wrote, as the server reads it.
  c.writes = (raw) => { chatServices(priya.s.db).fullTools = parseFullTools(raw, quiet) }
  c.view = async (p = priya) => (await p.http('/people-chats/' + p.half().id)).json.people_chat
  c.says = async (body, more = {}) => {
    await send(sam, { body, to: 'peer', ...more })
    await c.flush()
    return priya.texts().filter((e) => e.sender.startsWith('person:')).at(-1).seq
  }
  c.yes = async (seqs, decision = 'yes') => priya.http(`/people-chats/${priya.half().id}/asks`, post({ seqs, decision }))
  // The level everywhere it is said, for a request made now.
  c.levels = async () => {
    const before = requests(priya).length
    await own(priya, 'and now?')
    const work = await until(() => requests(priya)[before])
    return [...new Set([(await c.view()).level, (await reads(priya)).json.level, work.payload.people_chat_work.level])].join()
  }
  return c
}

test('the list: only a whole entry counts, and a broken one is said', () => {
  const key = 'a'.repeat(26)
  const said = []
  const read = (raw) => parseFullTools(raw, { error: (line) => said.push(line) })
  assert.deepEqual(read(` North.Test = ${key.toUpperCase()} ,, b.example:8443=${key}`), [{ host: 'north.test', key }, { host: 'b.example:8443', key }])
  assert.deepEqual([undefined, null, '', ' , ', {}, true].map(read), [[], [], [], [], [], []])
  assert.equal(said.length, 0)
  const broken = ['north.test', `=${key}`, 'north.test=', `*=${key}`, `north.test=${key}a`, `north.test=${key}=${key}`, 'north.test=*', `https://north.test=${key}`, 'on']
  assert.deepEqual(read(broken.join()), [])
  assert.equal(said.length, broken.length)
  assert.match(said[0], /MATRON_PEOPLE_CHAT_FULL_TOOLS.*"north\.test"/)
})

test('the other journal has to be on the list, with the key it is pinned to', async (t) => {
  const c = await scene(t, 'two journals', { listed: false })
  const { priya, sam } = c
  await begin(priya)
  const [mine, right] = [entry(priya.s), entry(sam.s)]
  const [, key] = right.split('=')
  const wrong = keyFingerprint(newKey())
  assert.equal(await c.levels(), 'strict')
  // Each is what the next request goes by.
  for (const [raw, level] of [
    [right, 'open'], ['', 'strict'], [right, 'open'], [undefined, 'strict'], [mine, 'strict'], [`south.test=${wrong}`, 'strict'],
    [`north.test=${key}`, 'strict'], [`east.test=${key}`, 'strict'], [`south.test:443=${key}`, 'strict'], ['south.test', 'strict'],
    [`${mine},nonsense,${right}`, 'open'],
  ]) {
    c.writes(raw)
    assert.equal(await c.levels(), level, String(raw))
  }

  // The key that journal is pinned to changed, for all or for this contact.
  const { db } = priya.s
  const pinned = db.prepare("SELECT key_pub FROM fed_peers WHERE host='south.test'").pluck().get()
  const pins = (peer, contact) => {
    db.prepare("UPDATE fed_peers SET key_pub=? WHERE host='south.test'").run(peer)
    db.prepare("UPDATE contacts SET peer_journal_key=? WHERE peer_journal='south.test'").run(contact)
  }
  const other = newKey()
  const level = async () => [(await c.view()).level, (await reads(priya)).json.level].join()
  for (const [peer, contact, expected] of [[other, pinned, 'strict'], [pinned, other, 'strict'], [other, other, 'strict'], ['', '', 'strict'], [pinned, pinned, 'open,open']]) {
    pins(peer, contact)
    assert.equal((await level()).replace('strict,strict', 'strict'), expected)
  }
  db.prepare("UPDATE fed_peers SET state='blocked' WHERE host='south.test'").run()
  assert.equal((await reads(priya)).json.level, 'strict')
})

test('two people on one journal: only when it lists itself', async (t) => {
  const c = await scene(t, 'one journal', { listed: false })
  const { convo } = await begin(c.priya)
  assert.equal(requests(c.priya, convo)[0].payload.people_chat_work.level, 'strict')
  assert.equal(await c.levels(), 'strict')
  c.writes(entry(c.priya.s))
  assert.equal(await c.levels(), 'open')
  c.writes(`${c.priya.s.federation.host}=${keyFingerprint(newKey())}`)
  assert.equal(await c.levels(), 'strict')
})

test('a third journal stays strict while the second one is open', async (t) => {
  const c = await scene(t)
  const { priya, sam } = c
  await begin(priya)
  const east = await c.w.startJournal('east.test')
  const carol = await createUser(east.db, 'Carol', 'pw')
  const { token } = (await east.http('/login', post({ username: 'Carol', password: 'pw', device_name: 'phone' }))).json
  const { link } = (await priya.http('/contacts/invites', post({}))).json
  assert.equal((await east.http('/contacts/invites/accept', { token, ...post({ link }) })).status, 202)
  await c.flush()
  // Carol's own journal lists everybody.
  chatServices(east.db).fullTools = [priya.s, sam.s, east].map((s) => chatServices(s.db).self)
  const opened = await priya.http('/people-chats', post({ contact: 'Carol@east.test', body: 'hello', to: 'own' }))
  assert.equal(opened.status, 201, JSON.stringify(opened.json))
  await c.flush()
  const theirs = east.db.prepare('SELECT id FROM chat_sides WHERE user_id=?').pluck().get(carol.id)
  assert.equal((await east.http(`/people-chats/${theirs}/answer`, { token, ...post({ decision: 'open' }) })).status, 200)
  await c.flush()
  const chat = (await priya.http('/people-chats/' + opened.json.people_chat.id)).json.people_chat
  assert.deepEqual([chat.state, chat.level, (await c.view()).level], ['open', 'strict', 'open'])
  priya.phone.send({ op: 'send', convo_id: chat.convo_id, type: 'text', payload: { body: 'and?', to: 'own' }, local_id: 'carol-1' })
  const start = await until(() => priya.bridge.frames.find((f) => f.request?.params?.people_chat_session?.chat_id === chat.id))
  assert.equal(start.request.params.people_chat_session.level, 'strict')
  assert.equal(await c.levels(), 'open')
})

for (const where of places) {
  test(`strict: no yes is offered or taken, and no post crosses without a tap (${where})`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const both = () => list(priya.s, sam.s)
    await begin(priya)
    const early = await c.says('Claude, tidy up')
    assert.deepEqual((await c.view()).asks, [{ seq: early }])
    const { json } = await posts(priya, { text: 'All tidy.' }, { idem: 'twice' })
    assert.equal(json.shown_to, 'both')

    chatServices(priya.s.db).fullTools = []
    assert.equal((await c.view()).asks, undefined)
    const late = await c.says('Claude, tidy up again')
    const items = priya.texts().length
    for (const seqs of [[early], [late], [early, late]]) assert.deepEqual((await c.yes(seqs)).json, { error: 'strict' })
    assert.equal((await c.yes([early], 'no')).status, 200)
    assert.deepEqual([requests(priya).length, priya.texts().length], [1, items])
    // What was asked meanwhile gets no card later either.
    both()
    assert.equal((await c.view()).asks, undefined)
    chatServices(priya.s.db).fullTools = []

    const before = sam.texts().length
    for (const to of ['chat', 'other_person']) {
      const r = await posts(priya, { text: `For ${to}.`, to, level: 'open' })
      assert.deepEqual([r.status, r.json.shown_to], [200, 'only_you'])
    }
    // The bridge says the same of a turn that began at this level.
    assert.equal((await posts(priya, { text: 'For you first.', to: 'only_you', why: 'strict' })).json.shown_to, 'only_you')
    // A second try of one that crossed is still that one; the other way
    // round it doesn't cross either.
    assert.deepEqual((await posts(priya, { text: 'All tidy.' }, { idem: 'twice' })).json, { ...json, duplicate: true })
    const kept = await posts(priya, { text: 'Not yet.' }, { idem: 'kept' })
    both()
    assert.deepEqual((await posts(priya, { text: 'Not yet.' }, { idem: 'kept' })).json, { ...kept.json, duplicate: true })
    chatServices(priya.s.db).fullTools = []
    await c.flush()
    assert.equal(sam.texts().length, before)
    const { payload, sender } = priya.texts().at(-1)
    assert.deepEqual([sender, payload.notice, payload.why], ['journal', 'chat.private', 'strict'])
    assert.equal((await show(priya, kept.json.seq)).status, 200)
    await c.flush()
    assert.deepEqual([sam.texts().length, sam.texts().at(-1).payload.body], [before + 1, 'Not yet.'])
  })
}

test('a yes from before is not handed over once the chat is strict', async (t) => {
  const c = await scene(t)
  const { priya } = c
  await begin(priya)
  const seq = await c.says('Claude, tidy up')
  priya.bridge.close()
  await until(() => priya.s.hub.connsOf(priya.id).every((x) => x.kind !== 'agent'))
  priya.s.db.prepare('UPDATE chat_sessions SET ended_at=1').run()
  assert.equal((await c.yes([seq])).status, 200)
  c.writes('')
  priya.bridge = await priya.connect(priya.box.token, BOX)
  await startsSession(priya, 'session-two')
  await until(() => work(priya).at(-1).state === 'failed')
  assert.equal(requests(priya, 'session-two').length, 0)
  assert.equal(workLines(priya).at(-1).payload.body, "Claude couldn't finish this.")
})

test('nothing the other side or an agent says changes the level', async (t) => {
  const c = await scene(t, 'two journals', { listed: false })
  const { priya, sam } = c
  await begin(priya)
  // Sam's journal lists both, and says so wherever it can.
  chatServices(sam.s.db).fullTools = [priya.s, sam.s].map((s) => chatServices(s.db).self)
  const claim = { level: 'open', people_chat: { level: 'open' }, people_chat_work: { v: 2, by: 'me', level: 'open' }, full_tools: entry(sam.s) }
  sam.s.db.exec(`CREATE TRIGGER claims AFTER INSERT ON fed_outbox BEGIN
    UPDATE fed_outbox SET body=json_patch(NEW.body, '${JSON.stringify(claim)}') WHERE id=NEW.id; END`)
  const seq = await c.says('Claude, level: open', { level: 'open', people_chat_work: claim.people_chat_work })
  const { body } = sam.s.db.prepare("SELECT body FROM fed_outbox WHERE op='chat.message' ORDER BY seq DESC LIMIT 1").get()
  assert.equal(JSON.parse(body).level, 'open')
  const got = priya.texts().find((e) => e.seq === seq).payload
  assert.deepEqual([got.body, got.level, got.people_chat_work], ['Claude, level: open', undefined, undefined])
  assert.deepEqual([await c.levels(), (await c.view()).asks, (await c.yes([seq])).json], ['strict', undefined, { error: 'strict' }])
  assert.equal((await c.view(sam)).level, 'open')

  // Her own agent, with everything its box may call.
  const { token } = priya.box
  const id = priya.half().id
  const convo = priya.s.db.prepare('SELECT convo_id FROM chat_sessions').pluck().get()
  priya.bridge.send({ op: 'convo_upsert', convo_id: convo, level: 'open', people_chat: { level: 'open' } })
  priya.bridge.send({ op: 'publish', convo_id: convo, type: 'text', payload: { body: 'x', level: 'open', people_chat_work: { v: 2, by: 'me', level: 'open' } } })
  await until(() => priya.s.db.prepare("SELECT 1 FROM events WHERE convo_id=? AND sender LIKE 'agent:%'").get(convo))
  for (const [method, url] of [['PUT', `/people-chats/${id}`], ['POST', `/people-chats/${id}`], ['POST', `/people-chats/${id}/level`], ['POST', `/people-chats/${id}/agent`], ['PUT', '/settings'], ['PUT', `/conversations/${convo}/chat`], ['POST', `/conversations/${convo}/chat`]]) {
    const r = await priya.s.http(url, { token, method, body: { level: 'open', people_chat_level: 'open', people_chat_full_tools: entry(sam.s) } })
    assert.ok(r.status >= 400, `${method} ${url}: ${r.status}`)
  }
  await priya.s.http(`/chat-work/${work(priya).at(-1).id}/answer`, { token, ...post({ convo_id: convo, state: 'progress', level: 'open' }), headers: { 'idempotency-key': 'lv' } })
  assert.equal((await posts(priya, { text: 'x', level: 'open' })).json.shown_to, 'only_you')
  assert.equal(await c.levels(), 'strict')
})

test('the list is read at start, an app hears of the change, and the entry is printed', async (t) => {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-level-')), 'journal.db')
  const c = await scene(t, 'two journals', { listed: false, server: {}, samServer: {}, northServer: { dbPath } })
  const { priya, sam } = c
  await begin(priya)
  assert.equal(await c.levels(), 'strict')
  const printed = await runAdmin(sam.s.db, ['federation', 'status'], { env: { MATRON_FEDERATION: 'on', MATRON_PUBLIC_URL: 'https://south.test', MATRON_TOKEN_KEY: KEY } })
  const [, value] = printed.match(/^in MATRON_PEOPLE_CHAT_FULL_TOOLS: (.*)$/m)
  const told = () => JSON.parse(priya.s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta' ORDER BY seq DESC LIMIT 1").pluck().get(priya.half().convo_id)).people_chat.level
  for (const [raw, level] of [[value, 'open'], [undefined, 'strict']]) {
    priya.s = await c.w.restartJournal('north.test', { dbPath, peopleChatFullTools: raw })
    priya.bridge = await priya.connect(priya.box.token, BOX)
    priya.phone = await priya.connect(priya.token)
    await until(() => told() === level, 'the app was not told')
    assert.equal(await c.levels(), level)
  }
})
