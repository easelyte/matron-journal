import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { waitForDrain, shouldSkipPing } from '../src/ws.js'

test('hello replays from cursor, then streams live appends', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  for (let i = 1; i <= 3; i++) {
    append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
  }
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })

  const c = await makeWsClient(s.base, { token: login.json.token, cursor: 1 })
  await c.waitFor((f) => f.kind === 'journal' && f.seq === 3)
  assert.deepEqual(c.journal().map((f) => f.seq), [2, 3])

  // a live append (as if from another connection) must be fanned out
  const r = append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'text', payload: { body: 'live' } })
  s.hub.broadcastJournal(alice.id, { kind: 'journal', seq: r.seq, convo_id: 'c1', ts: r.ts, sender: 'agent:a', type: 'text', payload: { body: 'live' } })
  await c.waitFor((f) => f.kind === 'journal' && f.seq === 4)
  c.close()
})

test('hello_ok carries the authenticated device identity (id + name)', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bridge = createAgent(s.db, alice.id, 'box-2')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })

  const agent = await makeWsClient(s.base, { token: bridge.token, cursor: null })
  const aHello = await agent.waitFor((f) => f.op === 'hello_ok')
  assert.ok(Number.isInteger(aHello.device_id), `agent hello_ok device_id must be an integer, got ${JSON.stringify(aHello.device_id)}`)
  assert.equal(aHello.device_id, bridge.deviceId)
  assert.equal(aHello.name, 'box-2')

  const client = await makeWsClient(s.base, { token: login.json.token, cursor: null })
  const cHello = await client.waitFor((f) => f.op === 'hello_ok')
  assert.ok(Number.isInteger(cHello.device_id), `client hello_ok device_id must be an integer, got ${JSON.stringify(cHello.device_id)}`)
  assert.equal(cHello.device_id, login.json.device_id)
  assert.equal(cHello.name, 'mac')

  agent.close()
  client.close()
})

test('bad token gets error control frame', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const c = await makeWsClient(s.base, { token: 'nope', cursor: 0 })
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'auth')
  c.close()
})

test('null and non-JSON frames do not crash the server', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })

  // pre-auth: null frame → closed, no crash
  const raw = new (await import('ws')).default(s.base.replace('http', 'ws') + '/ws')
  await new Promise((r) => raw.on('open', r))
  raw.send('null')
  await new Promise((r) => raw.on('close', r))

  // pre-auth: non-JSON frame → closed
  const raw2 = new (await import('ws')).default(s.base.replace('http', 'ws') + '/ws')
  await new Promise((r) => raw2.on('open', r))
  raw2.send('{not json')
  await new Promise((r) => raw2.on('close', r))

  // post-auth: junk frame ignored, connection survives
  const c = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')
  c.ws.send('null')
  c.ws.send('{bad')
  c.send({ op: 'viewing', convo_id: null })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(c.ws.readyState, 1)
  // and the server still works end-to-end
  assert.equal((await s.http('/snapshot', { token: login.json.token })).status, 200)
  c.close()
})

test('replay of a multi-batch backlog arrives complete and in order', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'big', ownerUserId: alice.id })
  for (let i = 0; i < 1203; i++) {
    append(s.db, { userId: alice.id, convoId: 'big', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
  }
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  await c.waitFor((f) => f.kind === 'journal' && f.seq === 1203, 10000)
  const seqs = c.journal().map((f) => f.seq)
  assert.equal(seqs.length, 1203)
  seqs.forEach((v, i) => assert.equal(v, i + 1))
  c.close()
})

test('device zone follows each client turn only to the owning agent, live and on replay', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: box.deviceId })
  const { token } = (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'phone' } })).json
  const connect = async (token, cursor = null) => {
    const ws = await makeWsClient(s.base, { token, cursor })
    t.after(() => ws.close())
    await ws.waitFor((f) => f.op === 'hello_ok')
    return ws
  }
  const agent = await connect(box.token)
  const app = await connect(token)
  const pushed = []
  t.mock.method(s.pushPipeline, 'onAppend', (userId, frame) => pushed.push(frame))
  const send = async (body, tz) => {
    app.send({ op: 'send', convo_id: 'c1', tz, sent_tz: 'Europe/Berlin', payload: { body } })
    const event = await agent.waitFor((f) => f.payload?.body === body)
    assert.deepEqual(event.payload, { body })
    return event
  }
  for (const tz of ['+05:00', 'Bad/Zone', 1, undefined]) {
    const f = await send(String(tz), tz)
    assert.equal('sent_tz' in f, false)
  }
  for (const tz of ['UTC', 'Etc/GMT+5']) assert.equal((await send(tz, tz)).sent_tz, tz)
  assert.equal((await s.http('/settings', { token })).json.time_zone, null)
  const home = 'America/New_York'
  const first = await send('at home', home)
  assert.equal(first.sent_tz, home)
  for (const socket of [app, agent]) {
    assert.equal((await socket.waitFor((f) => f.op === 'settings')).settings.time_zone, home)
  }
  app.send({ op: 'prompt_reply', convo_id: 'c1', target_seq: first.seq, choice: 'yes', tz: 'Asia/Tokyo' })
  const answer = await agent.waitFor((f) => f.type === 'prompt_reply')
  assert.equal(answer.sent_tz, 'Asia/Tokyo')
  const old = await send('no device report', undefined)
  assert.equal('sent_tz' in old, false)
  assert.equal((await s.http('/settings', { token })).json.time_zone, home)
  assert.equal(app.frames.filter((f) => f.op === 'settings').length, 1)
  agent.send({ op: 'publish', convo_id: 'c1', type: 'text', tz: home, sent_tz: home, payload: { body: 'reply' } })
  const reply = await agent.waitFor((f) => f.payload?.body === 'reply')
  assert.equal('sent_tz' in reply, false)
  assert.deepEqual(reply.payload, { body: 'reply' })
  await app.waitFor((f) => f.seq === reply.seq)
  const replay = await connect(box.token, 0)
  const history = await connect(token, 0)
  for (const ws of [replay, history]) await ws.waitFor((f) => f.kind === 'journal' && f.seq === reply.seq)
  assert.equal(replay.journal().find((f) => f.seq === first.seq).sent_tz, home)
  assert.equal(replay.journal().find((f) => f.seq === answer.seq).sent_tz, 'Asia/Tokyo')
  assert.equal(replay.journal().find((f) => f.seq === first.seq).approval_key_id, null)
  assert.ok(pushed.length > 0)
  for (const frames of [app.journal(), history.journal(), pushed]) {
    assert.ok(!JSON.stringify(frames).includes('sent_tz'))
  }
  const search = await s.http('/search?q=home', { token })
  assert.equal(search.status, 200)
  assert.ok(search.json.hits.some((h) => h.seq === first.seq))
  assert.ok(!JSON.stringify(search.json).includes('sent_tz'))
  for (const reader of [token, box.token]) {
    const page = await s.http('/convo/c1/messages', { token: reader })
    assert.equal(page.status, 200)
    assert.ok(page.json.events.some((e) => e.seq === first.seq))
    assert.ok(!JSON.stringify(page.json).includes('sent_tz'))
  }
})

test('send, prompt_reply, read_marker round-trip to a second device', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const l1 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const l2 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'phone' } })
  const mac = await makeWsClient(s.base, { token: l1.json.token, cursor: 0 })
  const phone = await makeWsClient(s.base, { token: l2.json.token, cursor: 0 })

  mac.send({ op: 'send', convo_id: 'c1', payload: { body: 'do it' }, local_id: 'x1' })
  const f = await phone.waitFor((x) => x.kind === 'journal' && x.type === 'text')
  assert.equal(f.payload.body, 'do it')
  assert.equal(f.sender, 'user:alice')
  // a user's own send must not inflate their own unread badge
  assert.equal(s.db.prepare("SELECT unread_count FROM conversations WHERE id='c1'").get().unread_count, 0)

  mac.send({ op: 'read_marker', convo_id: 'c1', up_to_seq: f.seq })
  const rm = await phone.waitFor((x) => x.kind === 'journal' && x.type === 'read_marker')
  // broadcast frame must be byte-identical to the persisted row: username, not user id
  assert.equal(rm.sender, 'user:alice')
  assert.equal(s.db.prepare('SELECT sender FROM events WHERE seq=?').get(rm.seq).sender, rm.sender)

  mac.send({ op: 'ack', cursor: f.seq })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(s.db.prepare('SELECT cursor FROM devices WHERE id=?').get(l1.json.device_id).cursor, f.seq)

  // foreign convo rejected
  const pat = await createUser(s.db, 'pat', 'pw')
  upsertConversation(s.db, { id: 'cp', ownerUserId: pat.id })
  mac.send({ op: 'send', convo_id: 'cp', payload: { body: 'nope' } })
  await mac.waitFor((x) => x.kind === 'control' && x.op === 'error' && x.code === 'forbidden')
  mac.close(); phone.close()
})

test('send type whitelist and ack validation', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const l = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: l.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')

  c.send({ op: 'send', convo_id: 'c1', type: 'session_status', payload: { state: 'archived' } })
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'forbidden' && f.ref === 'send')
  assert.equal(s.db.prepare("SELECT session_state FROM conversations WHERE id='c1'").get().session_state, 'running')

  c.send({ op: 'ack', cursor: -5 })
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'bad_request')
  c.send({ op: 'ack' })
  await c.waitFor((f) => c.frames.filter((x) => x.code === 'bad_request').length >= 2)
  assert.equal(s.db.prepare('SELECT cursor FROM devices WHERE id=?').get(l.json.device_id).cursor, 0)

  c.send({ op: 'ack', cursor: 7 })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(s.db.prepare('SELECT cursor FROM devices WHERE id=?').get(l.json.device_id).cursor, 7)
  c.close()
})

test('client file/image sends append with blob_ref; media sends without blob_ref rejected', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const l1 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const l2 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'phone' } })
  const mac = await makeWsClient(s.base, { token: l1.json.token, cursor: 0 })
  const phone = await makeWsClient(s.base, { token: l2.json.token, cursor: 0 })

  // file send with a blob_ref: appended, fanned out, blob_ref lands in the COLUMN
  mac.send({
    op: 'send', convo_id: 'c1', type: 'file', blob_ref: 'abc123',
    payload: { blob_ref: 'abc123', name: 'notes.pdf', content_type: 'application/pdf', size: 5 },
    local_id: 'f1',
  })
  const f = await phone.waitFor((x) => x.kind === 'journal' && x.type === 'file')
  assert.equal(f.payload.name, 'notes.pdf')
  assert.equal(f.sender, 'user:alice')
  assert.equal(s.db.prepare('SELECT blob_ref FROM events WHERE seq=?').get(f.seq).blob_ref, 'abc123')

  // image send works the same way
  mac.send({
    op: 'send', convo_id: 'c1', type: 'image', blob_ref: 'img456',
    payload: { blob_ref: 'img456', name: 'shot.png', content_type: 'image/png', size: 9 },
  })
  const img = await phone.waitFor((x) => x.kind === 'journal' && x.type === 'image')
  assert.equal(s.db.prepare('SELECT blob_ref FROM events WHERE seq=?').get(img.seq).blob_ref, 'img456')

  // media send without blob_ref is rejected and appends nothing
  const before = s.db.prepare("SELECT COUNT(*) n FROM events WHERE convo_id='c1'").get().n
  mac.send({ op: 'send', convo_id: 'c1', type: 'file', payload: { name: 'ghost.pdf' } })
  await mac.waitFor((x) => x.kind === 'control' && x.op === 'error' && x.code === 'bad_request' && x.ref === 'send')
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE convo_id='c1'").get().n, before)
  mac.close(); phone.close()
})

test('client send into a child (sub-chat) convo is rejected and appends nothing; parent still writable', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  // A normal parent convo and a child sub-chat (parent_convo_id set): the child
  // mirrors a subagent transcript for durability and is read-only to clients.
  // The composer is hidden client-side, but an old tab or a direct WS caller can
  // still emit op:send here — the server is the authoritative guard.
  upsertConversation(s.db, { id: 'parent', ownerUserId: alice.id })
  upsertConversation(s.db, { id: 'child', ownerUserId: alice.id, parentConvoId: 'parent' })
  const l = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: l.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')

  c.send({ op: 'send', convo_id: 'child', payload: { body: 'sneaky' }, local_id: 'x1' })
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'forbidden' && f.ref === 'send')
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE convo_id='child'").get().n, 0)

  // the read-only guard is scoped to children only — the parent (non-child) convo
  // still accepts a normal client send
  c.send({ op: 'send', convo_id: 'parent', payload: { body: 'allowed' }, local_id: 'x2' })
  const f = await c.waitFor((x) => x.kind === 'journal' && x.type === 'text' && x.convo_id === 'parent')
  assert.equal(f.payload.body, 'allowed')
  assert.equal(f.sender, 'user:alice')
  c.close()
})

test('client prompt_reply into a child (sub-chat) convo is rejected and appends nothing', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  // Same read-only sub-chat contract as op:send — prompt_reply is the other
  // client-write path, so a direct WS caller must not be able to inject a reply
  // into a read-only child transcript either.
  upsertConversation(s.db, { id: 'parent', ownerUserId: alice.id })
  upsertConversation(s.db, { id: 'child', ownerUserId: alice.id, parentConvoId: 'parent' })
  const l = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: l.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')

  c.send({ op: 'prompt_reply', convo_id: 'child', target_seq: 1, choice: 'yes' })
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'forbidden' && f.ref === 'prompt_reply')
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE convo_id='child'").get().n, 0)

  // the parent (non-child) convo still accepts a prompt_reply
  c.send({ op: 'prompt_reply', convo_id: 'parent', target_seq: 1, choice: 'yes' })
  const f = await c.waitFor((x) => x.kind === 'journal' && x.type === 'prompt_reply' && x.convo_id === 'parent')
  assert.equal(f.payload.choice, 'yes')
  c.close()
})

test('send with a missing or non-object payload is rejected as bad_request, not a crash', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const l = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: l.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')

  c.send({ op: 'send', convo_id: 'c1' }) // no payload at all
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'bad_request' && f.ref === 'send')
  c.send({ op: 'send', convo_id: 'c1', payload: 'not an object' })
  await c.waitFor((f) => c.frames.filter((x) => x.code === 'bad_request' && x.ref === 'send').length >= 2)
  c.send({ op: 'send', convo_id: 'c1', payload: null })
  await c.waitFor((f) => c.frames.filter((x) => x.code === 'bad_request' && x.ref === 'send').length >= 3)
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE convo_id='c1'").get().n, 0)
  assert.equal(c.ws.readyState, 1) // connection survives
  c.close()
})

test('prompt_reply requires an integer target_seq (the ref it answers)', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const l = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: l.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')

  c.send({ op: 'prompt_reply', convo_id: 'c1', target_seq: 'nope', choice: 'yes' })
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'bad_request' && f.ref === 'prompt_reply')
  c.send({ op: 'prompt_reply', convo_id: 'c1', choice: 'yes' }) // target_seq missing entirely
  await c.waitFor((f) => c.frames.filter((x) => x.code === 'bad_request' && x.ref === 'prompt_reply').length >= 2)
  c.send({ op: 'prompt_reply', convo_id: 'c1', target_seq: 1.5, choice: 'yes' })
  await c.waitFor((f) => c.frames.filter((x) => x.code === 'bad_request' && x.ref === 'prompt_reply').length >= 3)
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE type='prompt_reply'").get().n, 0)

  c.send({ op: 'prompt_reply', convo_id: 'c1', target_seq: 3, choice: 'yes' })
  await c.waitFor((f) => f.kind === 'journal' && f.type === 'prompt_reply')
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE type='prompt_reply'").get().n, 1)
  c.close()
})

test('prompt_reply derives queued_release kind from the stored target without replay', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  upsertConversation(s.db, { id: 'c2', ownerUserId: alice.id })
  const seed = (type, payload, convoId = 'c1') => append(s.db, {
    userId: alice.id, convoId, sender: 'agent:a', type, payload,
  }).seq
  const release = seed('prompt', { kind: 'queued_release', question: 'Send queued messages?' })
  const ordinary = seed('prompt', { question: 'Which value?' })
  const nonPrompt = seed('text', { kind: 'queued_release', body: 'send' })
  const otherConvo = seed('prompt', { kind: 'queued_release' }, 'c2')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'phone' } })
  const c = await makeWsClient(s.base, { token: login.json.token, cursor: null })
  t.after(() => c.close())
  await c.waitFor((f) => f.op === 'hello_ok')
  assert.equal(c.journal().length, 0, 'the target cards are not loaded')

  let lastSeq = otherConvo
  for (const [target, choice, text, kind] of [
    [release, 'send', null, 'queued_release'],
    [release, 'cancel:3', null, 'queued_release'],
    [release, null, 'edited message', 'queued_release'],
    [ordinary, 'send', null, undefined],
    [ordinary, null, 'cancel:3', undefined],
    [nonPrompt, 'send', null, undefined],
    [otherConvo, 'send', null, undefined],
    [9999, 'send', null, undefined],
  ]) {
    c.send({ op: 'prompt_reply', convo_id: 'c1', target_seq: target, choice, text, kind: 'queued_release' })
    const reply = await c.waitFor((f) => f.kind === 'journal' && f.type === 'prompt_reply' && f.seq > lastSeq)
    lastSeq = reply.seq
    const expected = { target_seq: target, choice, text }
    if (kind) expected.kind = kind
    assert.deepEqual(reply.payload, expected)
    const stored = s.db.prepare('SELECT payload FROM events WHERE user_id=? AND seq=?').get(alice.id, reply.seq)
    assert.deepEqual(JSON.parse(stored.payload), expected)
  }
})

test('read_marker requires up_to_seq to be null or a non-negative integer', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const l = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: l.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')

  c.send({ op: 'read_marker', convo_id: 'c1', up_to_seq: -1 })
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'bad_request' && f.ref === 'read_marker')
  c.send({ op: 'read_marker', convo_id: 'c1', up_to_seq: 1.5 })
  await c.waitFor((f) => c.frames.filter((x) => x.code === 'bad_request' && x.ref === 'read_marker').length >= 2)
  c.send({ op: 'read_marker', convo_id: 'c1', up_to_seq: 'abc' })
  await c.waitFor((f) => c.frames.filter((x) => x.code === 'bad_request' && x.ref === 'read_marker').length >= 3)
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE type='read_marker'").get().n, 0)

  // null is still valid — resolves server-side to the conversation head
  c.send({ op: 'read_marker', convo_id: 'c1', up_to_seq: null })
  await c.waitFor((f) => f.kind === 'journal' && f.type === 'read_marker')
  // and an explicit non-negative integer (including 0) still works
  c.send({ op: 'read_marker', convo_id: 'c1', up_to_seq: 0 })
  await c.waitFor((f) => f.kind === 'journal' && f.type === 'read_marker' && f.payload.up_to_seq === 0)
  c.close()
})

test('hello with a non-integer, non-null, or negative cursor gets a bad_request error frame and the socket is closed', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  await createUser(s.db, 'alice', 'pw')
  const l = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })

  // Negative integers alongside the pre-existing non-integer/non-null cases:
  // `ack` already rejects a negative cursor (msg.cursor < 0) — hello's own
  // cursor validation must be just as strict, not just "is it an integer".
  for (const badCursor of ['abc', 1.5, {}, [], -1, -5]) {
    const raw = new (await import('ws')).default(s.base.replace('http', 'ws') + '/ws')
    await new Promise((r) => raw.on('open', r))
    const frames = []
    raw.on('message', (d) => frames.push(JSON.parse(d)))
    raw.send(JSON.stringify({ op: 'hello', token: l.json.token, cursor: badCursor }))
    await new Promise((r) => raw.on('close', r))
    assert.ok(
      frames.some((f) => f.kind === 'control' && f.op === 'error' && f.code === 'bad_request' && f.ref === 'hello'),
      `expected a bad_request error frame for cursor=${JSON.stringify(badCursor)}, got ${JSON.stringify(frames)}`
    )
  }
})

test('WS maxPayload (1 MiB) closes a connection that sends an oversized frame', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const l = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: l.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')

  const big = 'x'.repeat(2 * 1024 * 1024) // 2 MiB, over the 1 MiB cap
  c.send({ op: 'send', convo_id: 'c1', payload: { body: big } })
  await new Promise((r) => c.ws.on('close', r))
  assert.equal(c.ws.readyState, 3) // CLOSED
})

test('waitForDrain resolves immediately when already under the threshold', async () => {
  const fakeWs = { readyState: 1, bufferedAmount: 10 }
  const t0 = Date.now()
  await waitForDrain(fakeWs, 1000, 5)
  assert.ok(Date.now() - t0 < 50)
})

test('waitForDrain polls until bufferedAmount drops below the threshold', async () => {
  const fakeWs = { readyState: 1, bufferedAmount: 5000 }
  setTimeout(() => { fakeWs.bufferedAmount = 100 }, 30)
  const t0 = Date.now()
  await waitForDrain(fakeWs, 1000, 5)
  assert.ok(Date.now() - t0 >= 25, 'should have waited for at least one poll cycle before draining')
  assert.ok(fakeWs.bufferedAmount <= 1000)
})

test('waitForDrain gives up once the socket is no longer open, rather than hanging forever', async () => {
  const fakeWs = { readyState: 1, bufferedAmount: 999999999 }
  setTimeout(() => { fakeWs.readyState = 3 }, 20) // CLOSED; bufferedAmount never drains
  const t0 = Date.now()
  await waitForDrain(fakeWs, 1000, 5)
  assert.ok(Date.now() - t0 < 500, 'must not hang forever waiting on a dead socket')
})

test('shouldSkipPing skips the heartbeat for a client that chatted recently and is drained', () => {
  const now = 1_000_000
  const fakeWs = { bufferedAmount: 0, _lastInbound: now - 1000 }
  assert.equal(shouldSkipPing(fakeWs, now, 55000), true)
})

test('shouldSkipPing pings a client that has gone quiet', () => {
  const now = 1_000_000
  assert.equal(shouldSkipPing({ bufferedAmount: 0, _lastInbound: now - 60000 }, now, 55000), false)
  // A socket that has never sent an inbound frame must be pinged, not skipped.
  assert.equal(shouldSkipPing({ bufferedAmount: 0 }, now, 55000), false)
})

test('shouldSkipPing pings a chatty client that is not draining, so the replay stall bound still applies', () => {
  // The replay-backpressure case: the peer keeps sending cheap inbound ops
  // while never reading, so `_lastInbound` is always fresh. Skipping here
  // would let it renew its own liveness forever and park the replay loop in
  // waitForDrain past the documented ~2×pingMs bound.
  const now = 1_000_000
  const fakeWs = { bufferedAmount: 4 * 1024 * 1024, _lastInbound: now - 10 }
  assert.equal(shouldSkipPing(fakeWs, now, 55000), false)
})

test('replay backpressure wait-loop is wired into a real connection: even at a tiny threshold, replay stays complete and in order', async (t) => {
  // A threshold this small means the drain-wait loop is exercised at every
  // batch boundary (ws.bufferedAmount is essentially always "over" 1 byte
  // right after a send). The client here reads normally, so bufferedAmount
  // drains quickly and this stays fast and deterministic.
  const s = await startTestServer({ replayBackpressureBytes: 1 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'big', ownerUserId: alice.id })
  for (let i = 0; i < 1203; i++) {
    append(s.db, { userId: alice.id, convoId: 'big', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
  }
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  await c.waitFor((f) => f.kind === 'journal' && f.seq === 1203, 10000)
  const seqs = c.journal().map((f) => f.seq)
  assert.equal(seqs.length, 1203)
  seqs.forEach((v, i) => assert.equal(v, i + 1))
  c.close()
})

test('snapshot_required: a replay gap over MATRON_MAX_REPLAY sends the control frame instead of replaying and closes 4009', async (t) => {
  const s = await startTestServer({ maxReplay: 5 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  for (let i = 0; i < 10; i++) {
    append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
  }
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })

  const raw = new (await import('ws')).default(s.base.replace('http', 'ws') + '/ws')
  await new Promise((r) => raw.on('open', r))
  const frames = []
  raw.on('message', (d) => frames.push(JSON.parse(d)))
  let closeCode = null
  raw.on('close', (code) => { closeCode = code })
  raw.send(JSON.stringify({ op: 'hello', token: login.json.token, cursor: 0 })) // gap = 10 - 0 = 10 > 5
  await new Promise((r) => raw.on('close', r))

  assert.ok(frames.some((f) => f.kind === 'control' && f.op === 'hello_ok'), 'hello_ok should still be sent before the valve trips')
  assert.ok(frames.some((f) => f.kind === 'control' && f.op === 'snapshot_required'), 'expected a snapshot_required control frame')
  assert.equal(frames.filter((f) => f.kind === 'journal').length, 0, 'no journal frames should be replayed once the gap valve trips')
  assert.equal(closeCode, 4009)
  assert.equal(s.hub.connsOf(alice.id).length, 0, 'a snapshot_required socket must never be registered in the hub')
})

test('snapshot_required: a replay gap at or under MATRON_MAX_REPLAY still replays normally', async (t) => {
  const s = await startTestServer({ maxReplay: 100 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  for (let i = 0; i < 10; i++) {
    append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
  }
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  await c.waitFor((f) => f.kind === 'journal' && f.seq === 10)
  assert.equal(c.journal().length, 10)
  assert.ok(!c.frames.some((f) => f.op === 'snapshot_required'))
  assert.equal(s.hub.connsOf(alice.id).length, 1)
  c.close()
})

test('hello max_replay: client ceiling, boundaries and compatibility', async (t) => {
  const cases = [
    { name: 'lower ceiling requires snapshot', max: 5, snapshot: true },
    { name: 'equal gap replays', max: 8 },
    { name: 'cannot raise server ceiling', max: 1000, serverMax: 5, snapshot: true },
    { name: 'zero with backlog requires snapshot', max: 0, snapshot: true },
    { name: 'zero at head stays live', max: 0, cursor: 10 },
    { name: 'null cursor stays live', max: 0, cursor: null },
    { name: 'omitted cursor stays live', max: 0, cursor: undefined },
    { name: 'omitted ceiling uses server limit' },
    ...[-1, 2.5, '3', null, true, [], {}].map((max) => ({ name: `ignores ${JSON.stringify(max)}`, max })),
    { name: 'agent ignores client ceiling', max: 0, agent: true },
  ]
  for (const c of cases) await t.test(c.name, { timeout: 5000 }, async (t) => {
    const s = await startTestServer({ maxReplay: c.serverMax ?? 100 })
    t.after(() => s.close())
    const alice = await createUser(s.db, 'alice', 'pw')
    upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
    for (let i = 0; i < 10; i++) {
      append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
    }
    const login = c.agent
      ? createAgent(s.db, alice.id, 'test')
      : (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'test' } })).json
    const cursor = Object.hasOwn(c, 'cursor') ? c.cursor : 2
    const client = await makeWsClient(s.base, { token: login.token, cursor, hello: { max_replay: c.max } })
    t.after(() => client.close())
    if (c.snapshot) {
      const code = await new Promise((resolve) => client.ws.once('close', resolve))
      assert.deepEqual(client.frames.map((f) => f.op), ['hello_ok', 'snapshot_required'])
      assert.equal(client.frames[0].seq, 10)
      assert.equal(code, 4009)
      assert.equal(s.hub.connsOf(alice.id).length, 0)
    } else {
      const expected = cursor == null ? [] : Array.from({ length: 10 - cursor }, (_, i) => cursor + i + 1)
      await client.waitFor((f) => expected.length ? f.kind === 'journal' && f.seq === 10 : f.op === 'hello_ok')
      assert.deepEqual(client.journal().map((f) => f.seq), expected)
      assert.equal(client.frames.some((f) => f.op === 'snapshot_required'), false)
      assert.equal(s.hub.connsOf(alice.id).length, 1)
    }
  })
})

test('revoked device: its next WS frame gets error {code:"revoked"} and closes 4001; the same token also 401s over HTTP', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  await c.waitFor((f) => f.op === 'hello_ok')
  assert.equal(s.hub.connsOf(alice.id).length, 1)

  // A normal frame still works fine before revocation (proves the per-frame
  // device recheck doesn't itself break the happy path).
  c.send({ op: 'viewing', convo_id: 'c1' })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(c.ws.readyState, 1)

  // Revoke the device (what `matron-admin device revoke` does under the hood).
  s.db.prepare('DELETE FROM devices WHERE id=?').run(login.json.device_id)

  let closeCode = null
  c.ws.on('close', (code) => { closeCode = code })
  c.send({ op: 'viewing', convo_id: 'c1' })
  await c.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'revoked')
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(closeCode, 4001)
  assert.equal(s.hub.connsOf(alice.id).length, 0, 'a revoked connection must be unregistered from the hub')

  // HTTP handlers look up by token hash per request — the deleted row kills
  // the token there too, with no separate revocation-list bookkeeping needed.
  const httpAfter = await s.http('/snapshot', { token: login.json.token })
  assert.equal(httpAfter.status, 401)
})

test('revocation sweep: a silently-listening revoked device is closed (error frame + 4001) within the sweep interval; other connections stay registered and functional', async (t) => {
  // A revoked device that never sends another frame would otherwise keep
  // receiving live journal broadcasts forever — the per-frame recheck only
  // fires on ITS OWN next inbound frame. The sweep is the backstop for
  // silent listeners (lost/compromised devices).
  const s = await startTestServer({ revocationSweepMs: 60 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id })
  const l1 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'lost-phone' } })
  const l2 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const lost = await makeWsClient(s.base, { token: l1.json.token, cursor: 0 })
  const mac = await makeWsClient(s.base, { token: l2.json.token, cursor: 0 })
  await lost.waitFor((f) => f.op === 'hello_ok')
  await mac.waitFor((f) => f.op === 'hello_ok')
  assert.equal(s.hub.connsOf(alice.id).length, 2)

  let lostCloseCode = null
  lost.ws.on('close', (code) => { lostCloseCode = code })

  // Revoke the lost device's row directly; the lost connection sends NOTHING
  // from here on — only the sweep can enforce this.
  s.db.prepare('DELETE FROM devices WHERE id=?').run(l1.json.device_id)
  await lost.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'revoked', 3000)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(lostCloseCode, 4001)

  // The other device survived the sweep: still registered and fully functional.
  assert.equal(s.hub.connsOf(alice.id).length, 1)
  mac.send({ op: 'send', convo_id: 'c1', payload: { body: 'still here' } })
  const f = await mac.waitFor((x) => x.kind === 'journal' && x.type === 'text')
  assert.equal(f.payload.body, 'still here')
  assert.equal(mac.ws.readyState, 1)
  mac.close()
})

test('revoking a device from another device closes its open sockets at once, without waiting for the sweep', async (t) => {
  const s = await startTestServer({ revocationSweepMs: 3_600_000 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const l1 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'lost-phone' } })
  const l2 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const lost = await makeWsClient(s.base, { token: l1.json.token, cursor: 0 })
  const mac = await makeWsClient(s.base, { token: l2.json.token, cursor: 0 })
  await lost.waitFor((f) => f.op === 'hello_ok')
  await mac.waitFor((f) => f.op === 'hello_ok')
  let lostCloseCode = null
  lost.ws.on('close', (code) => { lostCloseCode = code })
  const r = await s.http(`/devices/${l1.json.device_id}/revoke`, { method: 'POST', token: l2.json.token, body: {} })
  assert.equal(r.status, 200)
  await lost.waitFor((f) => f.kind === 'control' && f.op === 'error' && f.code === 'revoked', 2000)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(lostCloseCode, 4001)
  assert.equal(mac.ws.readyState, 1, 'the device that revoked it stays connected')
  mac.close()
})

test("sweep tick catches a DB error instead of throwing (uncaught exception on an unref'd timer would kill the process)", async (t) => {
  const s = await startTestServer({ revocationSweepMs: 60 })
  t.after(() => s.close())

  const logged = []
  const originalConsoleError = console.error
  console.error = (...args) => { logged.push(args) }
  t.after(() => { console.error = originalConsoleError })

  // Shutdown-race / SQLITE_BUSY stand-in: closing the db makes every query
  // inside the sweep body (expireInvites, the per-row owner lookup, the
  // revocation scan) throw "database connection is not open". Before this
  // fix that exception was uncaught on the sweep's setInterval callback —
  // fatal to the whole process, since the timer is unref'd and nothing else
  // observes it. This test simply running to its assertion (instead of
  // crashing the whole `node --test` run) is half the proof; the explicit
  // log check below is the other half.
  s.db.close()
  await new Promise((r) => setTimeout(r, 200))

  assert.ok(
    logged.some(([label]) => label === 'sweep failed'),
    'the sweep must catch and log a DB error inside its body, not throw'
  )
})

test('an agent that leaves a room mid-replay gets none of the pages after that', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const owner = createAgent(s.db, alice.id, 'box-a')
  const guest = createAgent(s.db, alice.id, 'box-b')
  upsertConversation(s.db, { id: 'room', ownerUserId: alice.id, agentDeviceId: owner.deviceId })
  s.db.prepare("INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, created_at) VALUES('room', ?, ?, 'joined', 0)").run(guest.deviceId, owner.deviceId)
  for (let i = 1; i <= 520; i++) {
    append(s.db, { userId: alice.id, convoId: 'room', sender: 'user:alice', type: 'text', payload: { body: `m${i}` }, sentTz: 'Asia/Tokyo' })
  }
  // The guest leaves just before the second page is read.
  const prepare = s.db.prepare.bind(s.db)
  let pages = 0
  s.db.prepare = (sql) => {
    if (/^SELECT \* FROM events WHERE user_id=\? AND seq>\? ORDER BY seq/.test(sql) && ++pages === 2) {
      prepare("UPDATE convo_agents SET state='left' WHERE convo_id='room' AND agent_device_id=?").run(guest.deviceId)
    }
    return prepare(sql)
  }
  const ws = await makeWsClient(s.base, { token: guest.token, cursor: 0 })
  t.after(() => ws.close())
  for (let i = 0; i < 200 && !s.hub.connsOf(alice.id).length; i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(s.hub.connsOf(alice.id).length, 1)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(pages, 2)
  assert.equal(ws.journal().at(-1).seq, 500)
})

test('a socket that closes mid-replay is never left registered in the hub', async (t) => {
  // replayBackpressureBytes: -1 parks the replay loop in waitForDrain at the
  // first batch boundary indefinitely (bufferedAmount >= 0 is always > -1)
  // until the socket stops being open — a deterministic stand-in for a peer
  // that stops reading during a large replay, with no dependence on real
  // kernel buffer sizes.
  const s = await startTestServer({ replayBackpressureBytes: -1 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  upsertConversation(s.db, { id: 'big', ownerUserId: alice.id })
  for (let i = 0; i < 520; i++) {
    append(s.db, { userId: alice.id, convoId: 'big', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
  }
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const c = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  // Receiving seq 500 (the batch-1 boundary) proves the server has sent the
  // whole first batch and moved on to the drain wait, where it is now parked.
  await c.waitFor((f) => f.kind === 'journal' && f.seq === 500, 10000)
  assert.equal(s.hub.connsOf(alice.id).length, 0, 'precondition: registration must not have happened mid-replay')
  // Close while the server is parked mid-replay. Its 'close' handler runs
  // before registration — the bug was that replay then completed and
  // registered a permanently-dead conn nothing would ever prune.
  c.ws.terminate()
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(s.hub.connsOf(alice.id).length, 0, 'a closed socket must never remain registered')
})
