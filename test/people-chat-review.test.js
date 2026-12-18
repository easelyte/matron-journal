// People chats: the gaps a review found past the first round of tests.
// Each test here failed on the code before its fix.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { world, settle, post, start, chatOf, events, texts, say } from './people-chat-world.js'
import {
  openPeopleChat, notNowPeopleChat, endPeopleChat, retryPeopleChat, getHalf, sweepPeopleChats,
  peopleChatAgentSystem,
} from '../src/people-chats.js'
import { openDb } from '../src/db.js'

const ctxOf = (w) => ({ db: w.s.db, hub: w.s.hub, pushPipeline: w.s.pushPipeline })
const halfOf = (w, userId, state = null) => w.s.db.prepare(`SELECT * FROM people_chats WHERE user_id=?${state ? ' AND state=?' : ''} ORDER BY created_at DESC, rowid DESC`)
  .get(...(state ? [userId, state] : [userId]))
const openItem = async (w, who) => (await w[`${who}Phone`]('/items?label=consent')).json.items.filter((i) => i.consent === 'people_chat' && i.state === 'open')

async function openChat(w, first = 'first') {
  const pc = (await start(w, 'sam', 'priya', first)).json.people_chat
  const ph = halfOf(w, w.priya.id)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  return { pc, ph: getHalf(w.s.db, ph.id) }
}

// ---- /said ----------------------------------------------------------------------

test('/said: no agent of the account verifies or reads a citation into a people chat', async (t) => {
  const w = await world(t)
  const { pc } = await openChat(w)
  const ph = halfOf(w, w.priya.id)
  await say(w, 'priya', ph.convo_id, { body: 'priya private words' })
  await say(w, 'sam', pc.convo_id, { body: 'sam reply' })
  await settle()
  const ev = (await events(w, 'sam', pc.convo_id)).filter((e) => e.type === 'text')
  const own = ev.find((e) => e.payload.body === 'sam reply')
  const peer = ev.find((e) => e.payload.body === 'priya private words')
  const unknown = await w.samBoxHttp('/said/nosuchconvo:1')
  assert.equal(unknown.status, 404)
  for (const agent of [w.samBoxHttp, w.samOtherHttp]) {
    for (const seq of [own.seq, peer.seq]) {
      const r = await agent(`/said/${encodeURIComponent(`${pc.convo_id}:${seq}`)}`)
      assert.equal(r.status, 404, JSON.stringify(r.json))
      assert.deepEqual(r.json, unknown.json)
    }
  }
  // The person's own app still can.
  assert.equal((await w.samPhone(`/said/${encodeURIComponent(`${pc.convo_id}:${own.seq}`)}`)).status, 200)
})

// ---- stale answers and retries -------------------------------------------------------

test('an answer read before the chat ended, or before a block, cannot reopen it', async (t) => {
  const w = await world(t)
  const ctx = ctxOf(w)
  await start(w, 'sam', 'priya', 'first')
  const stale = halfOf(w, w.priya.id)
  endPeopleChat(ctx, halfOf(w, w.sam.id), 'me')
  const r = openPeopleChat(ctx, { userId: w.priya.id, deviceId: w.phoneIds.priya }, stale)
  assert.equal(r.status, 409)
  assert.equal(getHalf(w.s.db, stale.id).state, 'ended')
  assert.equal(halfOf(w, w.sam.id).state, 'ended')
  assert.equal(notNowPeopleChat(ctx, { userId: w.priya.id }, stale).status, 409)

  // Block: Priya blocks Sam (the contact) with the answer still in flight.
  const w2 = await world(t)
  const ctx2 = ctxOf(w2)
  await start(w2, 'sam', 'priya', 'first')
  const stale2 = halfOf(w2, w2.priya.id)
  const ct = w2.s.db.prepare("SELECT id FROM contacts WHERE user_id=? AND peer_user='sam'").get(w2.priya.id).id
  assert.equal((await w2.priyaPhone(`/contacts/${ct}/block`, post({}))).status, 200)
  assert.equal(openPeopleChat(ctx2, { userId: w2.priya.id }, stale2).status, 409)
  assert.equal(getHalf(w2.s.db, stale2.id).state, 'ended')
})

test('retry: two retries of one invite make one invitee half; a retry after End chat makes none', async (t) => {
  const w = await world(t, { peopleChat: 'sam' })
  const ctx = ctxOf(w)
  await start(w, 'sam', 'priya', 'first')
  const stale = halfOf(w, w.sam.id)
  assert.equal(stale.state, 'not_delivered')
  w.s.peopleChatSwitch.set('on')
  retryPeopleChat(ctx, stale)
  retryPeopleChat(ctx, stale)
  assert.equal(w.s.db.prepare('SELECT COUNT(*) AS n FROM people_chats WHERE user_id=?').get(w.priya.id).n, 1)
  assert.equal((await openItem(w, 'priya')).length, 1)

  const w2 = await world(t, { peopleChat: 'sam' })
  const ctx2 = ctxOf(w2)
  await start(w2, 'sam', 'priya', 'first')
  const stale2 = halfOf(w2, w2.sam.id)
  endPeopleChat(ctx2, stale2, 'me')
  w2.s.peopleChatSwitch.set('on')
  assert.equal(retryPeopleChat(ctx2, stale2).status, 409)
  assert.equal(w2.s.db.prepare('SELECT COUNT(*) AS n FROM people_chats WHERE user_id=?').get(w2.priya.id).n, 0)
})

test('nothing crosses once the contact is no longer mutual, and the sweep ends the chat', async (t) => {
  const w = await world(t)
  const { pc, ph } = await openChat(w)
  // As after a stop between the contact's end and the chat's.
  w.s.db.prepare("UPDATE contacts SET state='removed' WHERE user_id=? AND peer_user='priya'").run(w.sam.id)
  const before = texts(await events(w, 'priya', ph.convo_id))
  await say(w, 'sam', pc.convo_id, { body: 'after the contact ended' })
  await settle()
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)), before)
  sweepPeopleChats(ctxOf(w))
  assert.equal(getHalf(w.s.db, pc.id).state, 'ended')
  assert.equal(getHalf(w.s.db, ph.id).state, 'ended')
})

// ---- the switch at every transition ----------------------------------------------------

test('switch: an old For you item cannot open or hide the chat for a person no longer covered', async (t) => {
  const w = await world(t)
  await start(w, 'sam', 'priya', 'first')
  const [item] = await openItem(w, 'priya')
  w.s.peopleChatSwitch.set('sam')
  for (const action of ['Open chat', 'Not now']) {
    const r = await w.priyaPhone(`/items/${item.id}/comments`, post({ action }))
    assert.equal(r.status, 404, `${action}: ${JSON.stringify(r.json)}`)
  }
  const ph = halfOf(w, w.priya.id)
  assert.equal(ph.state, 'invited')
  assert.equal(ph.hidden_at, null)
  assert.equal(halfOf(w, w.sam.id).state, 'waiting')
  // History stays readable.
  assert.equal((await w.priyaPhone(`/convo/${ph.convo_id}/messages`)).status, 200)
})

test('switch: an invitee cannot open a chat whose starter is no longer covered', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const ph = halfOf(w, w.priya.id)
  const samBefore = (await events(w, 'sam', pc.convo_id)).length
  w.s.peopleChatSwitch.set('priya')
  const r = await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))
  assert.equal(r.status, 409)
  assert.equal(r.json.detail, 'unavailable')
  const [item] = await openItem(w, 'priya')
  assert.equal((await w.priyaPhone(`/items/${item.id}/comments`, post({ action: 'Open chat' }))).status, 409)
  const f = await say(w, 'priya', ph.convo_id, { body: 'hi' })
  assert.equal(f.op, 'error')
  assert.equal(halfOf(w, w.priya.id).state, 'invited')
  assert.equal(halfOf(w, w.sam.id).state, 'waiting')
  assert.equal((await events(w, 'sam', pc.convo_id)).length, samBefore, 'nothing reaches the starter')
  // Mutual start is the same transition.
  const m = await start(w, 'priya', 'sam', 'hello')
  assert.equal(m.status, 409)
  assert.equal(halfOf(w, w.priya.id).state, 'invited')
})

// ---- other writes into the two conversations ------------------------------------------

test('prompt_reply, items, missions and milestones cannot target a people chat or its agent conversation', async (t) => {
  const w = await world(t)
  const { pc } = await openChat(w)
  w.s.db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system)
    VALUES('pcagent', ?, 'Agent', 'done', ?, ?)`).run(w.sam.id, Date.now(), peopleChatAgentSystem(pc.id))
  for (const convo of [pc.convo_id, 'pcagent']) {
    const before = w.s.db.prepare('SELECT COUNT(*) AS n FROM events WHERE convo_id=?').get(convo).n
    const sock = w.ws.sam
    const from = sock.frames.length
    sock.send({ op: 'prompt_reply', convo_id: convo, target_seq: 1, text: 'injected' })
    const f = await sock.waitFor((x) => sock.frames.indexOf(x) >= from && x.op === 'error')
    assert.equal(f.code, 'forbidden')
    assert.equal(w.s.db.prepare('SELECT COUNT(*) AS n FROM events WHERE convo_id=?').get(convo).n, before)
    for (const [p, body] of [['/items', { kind: 'task', title: 'x', convo_id: convo }], ['/missions', { convo_id: convo, title: 'x' }], ['/milestones', { convo_id: convo, kind: 'progress', title: 'x' }]]) {
      const r = await w.samPhone(p, post(body))
      assert.equal(r.status, 404, `${p} ${convo}: ${r.status} ${JSON.stringify(r.json)}`)
    }
  }
})

test('metadata routes answer a people chat exactly as an unknown id', async (t) => {
  const w = await world(t)
  const { pc } = await openChat(w)
  w.s.db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system)
    VALUES('pcagent', ?, 'Agent', 'done', ?, ?)`).run(w.sam.id, Date.now(), peopleChatAgentSystem(pc.id))
  for (const convo of [pc.convo_id, 'pcagent']) {
    for (const p of [(c) => `/conversations/${c}/missions`, (c) => `/milestones?convo=${c}`]) {
      const known = await w.samBoxHttp(p(convo))
      const unknown = await w.samBoxHttp(p('nosuchconvo'))
      assert.deepEqual([known.status, known.json], [unknown.status, unknown.json], p(convo))
    }
    for (const op of [{ op: 'agent_join', justification: 'x' }, { op: 'agent_invite', target_person: 'priya', justification: 'x' }]) {
      const ask = async (room) => {
        const sock = w.ws.samBox
        const from = sock.frames.length
        sock.send({ ...op, room_id: room })
        const f = await sock.waitFor((x) => sock.frames.indexOf(x) >= from && x.op === 'error')
        return f.code
      }
      assert.equal(await ask(convo), await ask('nosuchconvo'), `${op.op} ${convo}`)
    }
  }
})

// ---- delivery that fails part way ------------------------------------------------------------

const failCopiesInto = (w, convoId, like = '%') => w.s.db.exec(`CREATE TEMP TRIGGER fail_copy BEFORE INSERT ON events
  WHEN NEW.convo_id = '${convoId}' AND NEW.sender LIKE 'person:%' AND NEW.payload LIKE '${like}'
  BEGIN SELECT RAISE(ABORT, 'copy failed'); END`)
const healCopies = (w) => w.s.db.exec('DROP TRIGGER IF EXISTS fail_copy')

test('a copy that fails is recorded; resending the same message or Retry delivers it once', async (t) => {
  const w = await world(t)
  const { pc, ph } = await openChat(w)
  failCopiesInto(w, ph.convo_id)
  const sock = w.ws.sam
  sock.send({ op: 'send', convo_id: pc.convo_id, type: 'text', payload: { body: 'one' }, local_id: 'lone' })
  await sock.waitFor((f) => f.kind === 'journal' && f.payload?.body === 'one')
  await settle()
  assert.equal((await chatOf(w, 'sam', pc.id)).undelivered, true)
  // A later message does not jump the gap.
  await say(w, 'sam', pc.convo_id, { body: 'two' })
  healCopies(w)
  // The app resends with the same local id: the copy resumes.
  sock.send({ op: 'send', convo_id: pc.convo_id, type: 'text', payload: { body: 'one' }, local_id: 'lone' })
  await settle(150)
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)).slice(-2), ['one', 'two'])
  assert.equal((await chatOf(w, 'sam', pc.id)).undelivered, undefined)
  // Retry, while it still fails, keeps the gap; once healed, closes it.
  failCopiesInto(w, ph.convo_id)
  await say(w, 'sam', pc.convo_id, { body: 'three' })
  assert.equal((await w.samPhone(`/people-chats/${pc.id}/retry`, post({}))).json.people_chat.undelivered, true)
  healCopies(w)
  assert.equal((await w.samPhone(`/people-chats/${pc.id}/retry`, post({}))).json.people_chat.undelivered, undefined)
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)).slice(-3), ['one', 'two', 'three'])
})

test('a backfill that fails part way is finished by Retry, in order, once', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  for (const m of ['m1', 'm2', 'm3']) await say(w, 'sam', pc.convo_id, { body: m })
  const ph = halfOf(w, w.priya.id)
  failCopiesInto(w, ph.convo_id, '%m2%')
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'm1')
  assert.equal((await chatOf(w, 'sam', pc.id)).undelivered, true)
  healCopies(w)
  assert.equal((await w.samPhone(`/people-chats/${pc.id}/retry`, post({}))).status, 200)
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)).slice(-3), ['m1', 'm2', 'm3'])
})

// ---- schema ------------------------------------------------------------------------------------

test('schema: one live chat per pair, one twin per ref, one local agent per half; rows survive a reopen', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-schema-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'j.db')
  let db = openDb(file)
  db.prepare("INSERT INTO users(id, name, password_hash, created_at) VALUES(1,'sam','x',1),(2,'priya','x',1)").run()
  db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at) VALUES('plain', 1, 'Plain', 'done', 1)`).run()
  const ins = db.prepare(`INSERT INTO people_chats(id, user_id, convo_id, role, peer_user_id, peer_name, ref, state, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,1,1)`)
  ins.run('pc_a', 1, 'c_a', 'starter', 2, 'priya', 'pc_a', 'waiting')
  assert.throws(() => ins.run('pc_b', 1, 'c_b', 'starter', 2, 'priya', 'pc_b', 'open'), /UNIQUE/, 'a second live chat for the pair')
  ins.run('pc_c', 1, 'c_c', 'starter', 2, 'priya', 'pc_c', 'ended')
  ins.run('pc_d', 1, 'c_d', 'starter', 2, 'priya', 'pc_d', 'ended')
  ins.run('pc_e', 2, 'c_e', 'invitee', 1, 'sam', 'pc_a', 'invited')
  assert.throws(() => ins.run('pc_f', 2, 'c_f', 'invitee', 1, 'sam', 'pc_a', 'ended'), /UNIQUE/, 'a second twin for one ref')
  const ag = db.prepare("INSERT INTO people_chat_agents(chat_id, agent_ref, remote, name, created_at, updated_at) VALUES(?,?,?,'a',1,1)")
  ag.run('pc_a', 'pa_1', 0)
  ag.run('pc_a', 'r:pa_2', 1)
  assert.throws(() => ag.run('pc_a', 'pa_3', 0), /UNIQUE/, 'a second local agent')
  db.close()
  db = openDb(file)
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM people_chats').get().n, 4)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM people_chat_agents').get().n, 2)
  assert.equal(db.prepare("SELECT chat_kind FROM conversations WHERE id='plain'").get().chat_kind, null)
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('people_chats','people_chat_agents')").all().map((r) => r.name)
  for (const n of ['idx_people_chats_live_pair', 'idx_people_chats_twin', 'idx_people_chat_agents_local', 'idx_people_chats_item']) assert.ok(idx.includes(n), n)
})

// ---- round two ---------------------------------------------------------------------------------

test('upgrade: rows that broke the new constraints are reconciled before the indexes go on', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-upgrade-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'j.db')
  let db = openDb(file)
  // The schema as it was before the constraints.
  for (const n of ['idx_people_chats_live_pair', 'idx_people_chats_twin', 'idx_people_chat_agents_local', 'idx_people_chats_item']) db.exec(`DROP INDEX ${n}`)
  db.prepare("INSERT INTO users(id, name, password_hash, created_at) VALUES(1,'sam','x',1),(2,'priya','x',1)").run()
  db.prepare(`INSERT INTO items(id, user_id, num, kind, state, awaiting, rank, title, body, origin_convo_id, origin_device_id, created_by, created_at, updated_at, consent)
    VALUES('it_a', 2, 1, 'question', 'open', 'user', 1, 't', '', 'c_e', 0, 'agent', 1, 1, 'people_chat'), ('it_b', 2, 2, 'question', 'open', 'user', 2, 't', '', 'c_f', 0, 'agent', 1, 1, 'people_chat')`).run()
  const ins = db.prepare(`INSERT INTO people_chats(id, user_id, convo_id, role, peer_user_id, peer_name, ref, state, item_id, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
  // A stale double retry: one starter, two invited halves for its ref.
  ins.run('pc_s', 1, 'c_s', 'starter', 2, 'priya', 'pc_s', 'waiting', null, 1, 1)
  ins.run('pc_e', 2, 'c_e', 'invitee', 1, 'sam', 'pc_s', 'invited', 'it_a', 2, 2)
  ins.run('pc_f', 2, 'c_f', 'invitee', 1, 'sam', 'pc_s', 'invited', 'it_b', 3, 3)
  // And an ended duplicate twin of an older chat.
  ins.run('pc_o', 1, 'c_o', 'starter', 2, 'priya', 'pc_o', 'ended', null, 0, 0)
  ins.run('pc_p', 2, 'c_p', 'invitee', 1, 'sam', 'pc_o', 'ended', null, 0, 0)
  ins.run('pc_q', 2, 'c_q', 'invitee', 1, 'sam', 'pc_o', 'ended', null, 0, 0)
  const ag = db.prepare("INSERT INTO people_chat_agents(chat_id, agent_ref, remote, name, created_at, updated_at) VALUES(?,?,?,'a',?,?)")
  ag.run('pc_s', 'pa_1', 0, 1, 1)
  ag.run('pc_s', 'pa_2', 0, 2, 2)
  ag.run('pc_e', 'r:pa_1', 1, 1, 1)
  ag.run('pc_e', 'r:pa_2', 1, 2, 2)
  db.close()
  db = openDb(file)
  t.after(() => db.close())
  const live = db.prepare("SELECT id FROM people_chats WHERE user_id=2 AND state<>'ended'").all().map((r) => r.id)
  assert.deepEqual(live, ['pc_f'], 'the newest invited half stays')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM people_chats WHERE ref='pc_s'").get().n, 2, 'one twin per ref')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM people_chats WHERE ref='pc_o'").get().n, 2)
  assert.equal(db.prepare("SELECT state FROM items WHERE id='it_a'").get().state, 'closed', "the dropped half's item closes")
  assert.equal(db.prepare("SELECT state FROM items WHERE id='it_b'").get().state, 'open')
  assert.deepEqual(db.prepare("SELECT agent_ref FROM people_chat_agents WHERE chat_id='pc_s'").all().map((r) => r.agent_ref), ['pa_1'])
  // The dropped half's rows go; so does the mirror of the dropped agent.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM people_chat_agents WHERE chat_id='pc_e' OR agent_ref='r:pa_2'").get().n, 0)
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name)
  for (const n of ['idx_people_chats_live_pair', 'idx_people_chats_twin', 'idx_people_chat_agents_local']) assert.ok(idx.includes(n), n)
})

test('a message committed just before a stop crosses before any later one', async (t) => {
  const w = await world(t)
  const { pc, ph } = await openChat(w)
  // The stop: the sender's message is saved, then its fan-out throws, so
  // nothing after the append runs for it.
  // The row at the moment of the stop must already say a message is
  // pending, or a stop there loses it for good.
  const real = w.s.hub.broadcastJournal.bind(w.s.hub)
  let armed = true
  let atStop
  w.s.hub.broadcastJournal = (...a) => {
    if (armed) { armed = false; atStop = getHalf(w.s.db, pc.id).undelivered_seq; throw new Error('stop') }
    return real(...a)
  }
  failCopiesInto(w, ph.convo_id)
  w.ws.sam.send({ op: 'send', convo_id: pc.convo_id, type: 'text', payload: { body: 'early' }, local_id: 'early' })
  await settle(100)
  w.s.hub.broadcastJournal = real
  healCopies(w)
  const early = (await events(w, 'sam', pc.convo_id)).find((e) => e.payload?.body === 'early')
  assert.ok(early)
  assert.ok(atStop != null && atStop <= early.seq, `pending at the stop: ${atStop}`)
  await say(w, 'sam', pc.convo_id, { body: 'late' })
  await settle()
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)).slice(-2), ['early', 'late'])
})

test('a resend of a message the backfill cut does not cross later', async (t) => {
  const w = await world(t)
  const pc = (await start(w, 'sam', 'priya', 'first')).json.people_chat
  const sock = w.ws.sam
  sock.send({ op: 'send', convo_id: pc.convo_id, type: 'text', payload: { body: 'oldest' }, local_id: 'oldest' })
  await sock.waitFor((f) => f.kind === 'journal' && f.payload?.body === 'oldest')
  for (let i = 0; i < 50; i++) await say(w, 'sam', pc.convo_id, { body: `n${i}` })
  const ph = halfOf(w, w.priya.id)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  const before = texts(await events(w, 'priya', ph.convo_id))
  assert.ok(!before.includes('oldest'))
  sock.send({ op: 'send', convo_id: pc.convo_id, type: 'text', payload: { body: 'oldest' }, local_id: 'oldest' })
  await settle(100)
  assert.deepEqual(texts(await events(w, 'priya', ph.convo_id)), before)
})

test('a start against a stranded invite of the other person repairs it and opens the chat', async (t) => {
  const w = await world(t)
  // Sam's invite saved, its other half never made (a stop, or a failure).
  w.s.db.exec(`CREATE TEMP TRIGGER fail_invitee BEFORE INSERT ON people_chats WHEN NEW.role='invitee' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
  const r = await start(w, 'sam', 'priya', 'first')
  assert.equal(r.status, 201, JSON.stringify(r.json))
  w.s.db.exec('DROP TRIGGER fail_invitee')
  assert.equal(halfOf(w, w.sam.id).state, 'waiting')
  const m = await start(w, 'priya', 'sam', 'hello')
  assert.equal(m.status, 200, JSON.stringify(m.json))
  assert.equal(halfOf(w, w.sam.id).state, 'open')
  assert.equal(halfOf(w, w.priya.id).state, 'open')
  assert.equal(w.s.db.prepare("SELECT COUNT(*) AS n FROM people_chats WHERE state<>'ended'").get().n, 2)
  sweepPeopleChats(ctxOf(w))
  assert.equal(halfOf(w, w.sam.id).state, 'open')
})

test('sweep: repairs an invite that never got its other half, and a gap, and nothing for a person the switch dropped', async (t) => {
  const w = await world(t)
  w.s.db.exec(`CREATE TEMP TRIGGER fail_invitee BEFORE INSERT ON people_chats WHEN NEW.role='invitee' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
  await start(w, 'sam', 'priya', 'first')
  w.s.db.exec('DROP TRIGGER fail_invitee')
  sweepPeopleChats(ctxOf(w))
  const ph = halfOf(w, w.priya.id)
  assert.equal(ph?.state, 'invited', 'the sweep made her half')
  assert.equal((await openItem(w, 'priya')).length, 1)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  const pc = halfOf(w, w.sam.id)
  failCopiesInto(w, ph.convo_id)
  await say(w, 'sam', pc.convo_id, { body: 'gap' })
  healCopies(w)
  // Sam is no longer covered: his queued words stay with him.
  w.s.peopleChatSwitch.set('priya')
  sweepPeopleChats(ctxOf(w))
  assert.ok(!texts(await events(w, 'priya', ph.convo_id)).includes('gap'))
  w.s.peopleChatSwitch.set('on')
  sweepPeopleChats(ctxOf(w))
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'gap')
  assert.equal(getHalf(w.s.db, pc.id).undelivered_seq, null)
})

test('sweep: files a For you item that was never filed, and closes one left open by an answer', async (t) => {
  const w = await world(t)
  w.s.db.exec(`CREATE TEMP TRIGGER fail_item BEFORE INSERT ON items WHEN NEW.consent='people_chat' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
  assert.equal((await start(w, 'sam', 'priya', 'first')).status, 201)
  w.s.db.exec('DROP TRIGGER fail_item')
  assert.equal((await openItem(w, 'priya')).length, 0)
  sweepPeopleChats(ctxOf(w))
  const [item] = await openItem(w, 'priya')
  assert.ok(item, 'the sweep filed the item')
  const ph = halfOf(w, w.priya.id)
  assert.equal(ph.item_id, item.id)
  // Opened, as if the stop came before the item closed.
  w.s.db.exec(`CREATE TEMP TRIGGER keep_item BEFORE UPDATE OF state ON items WHEN NEW.id='${item.id}' BEGIN SELECT RAISE(IGNORE); END`)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  w.s.db.exec('DROP TRIGGER keep_item')
  assert.equal((await openItem(w, 'priya')).length, 1)
  sweepPeopleChats(ctxOf(w))
  assert.equal((await openItem(w, 'priya')).length, 0)
})

test('an answer whose body arrives after the chat ended is refused', async (t) => {
  const w = await world(t)
  await start(w, 'sam', 'priya', 'first')
  const ph = halfOf(w, w.priya.id)
  const { request } = await import('node:http')
  const res = new Promise((resolve, reject) => {
    const req = request(`${w.s.base}/people-chats/${ph.id}/answer`, {
      method: 'POST', headers: { authorization: `Bearer ${w.tokens.priya}`, 'content-type': 'application/json' },
    }, (r) => { let b = ''; r.on('data', (c) => { b += c }); r.on('end', () => resolve({ status: r.statusCode, body: b })) })
    req.on('error', reject)
    req.write('{"decision":')
    setTimeout(async () => {
      assert.equal((await w.samPhone(`/people-chats/${halfOf(w, w.sam.id).id}`, { method: 'DELETE' })).status, 200)
      req.end('"open"}')
    }, 100)
  })
  const r = await res
  assert.equal(r.status, 409, r.body)
  assert.equal(getHalf(w.s.db, ph.id).state, 'ended')
})

// ---- round three -------------------------------------------------------------------------------

test('upgrade: the accepted invite and its open chat survive a newer duplicate invite', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-upgrade-open-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'j.db')
  let db = openDb(file)
  for (const n of ['idx_people_chats_live_pair', 'idx_people_chats_twin', 'idx_people_chat_agents_local']) db.exec(`DROP INDEX ${n}`)
  db.prepare("INSERT INTO users(id, name, password_hash, created_at) VALUES(1,'sam','x',1),(2,'priya','x',1)").run()
  const ins = db.prepare(`INSERT INTO people_chats(id, user_id, convo_id, role, peer_user_id, peer_name, ref, peer_convo_id, state, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
  // A retry ran twice; then the older invite was opened.
  ins.run('pc_s', 1, 'c_s', 'starter', 2, 'priya', 'pc_s', 'c_new', 'open', 1, 1)
  ins.run('pc_old', 2, 'c_old', 'invitee', 1, 'sam', 'pc_s', 'c_s', 'open', 2, 2)
  ins.run('pc_new', 2, 'c_new', 'invitee', 1, 'sam', 'pc_s', 'c_s', 'invited', 3, 3)
  db.close()
  db = openDb(file)
  t.after(() => db.close())
  const state = (id) => db.prepare('SELECT state FROM people_chats WHERE id=?').get(id).state
  assert.equal(state('pc_old'), 'open', 'the accepted half stays')
  assert.equal(state('pc_new'), 'ended')
  assert.equal(state('pc_s'), 'open')
  assert.equal(db.prepare("SELECT peer_convo_id FROM people_chats WHERE id='pc_s'").get().peer_convo_id, 'c_old', "the starter's link follows the survivor")
})

test('invite repair publishes nothing for a starter the switch no longer covers', async (t) => {
  const w = await world(t)
  // Her half is made; the first copy and the item fail.
  w.s.db.exec(`CREATE TEMP TRIGGER fail_first BEFORE INSERT ON events WHEN NEW.sender LIKE 'person:%' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
  w.s.db.exec(`CREATE TEMP TRIGGER fail_item BEFORE INSERT ON items WHEN NEW.consent='people_chat' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
  assert.equal((await start(w, 'sam', 'priya', 'zqxquote')).status, 201)
  w.s.db.exec('DROP TRIGGER fail_first')
  w.s.db.exec('DROP TRIGGER fail_item')
  assert.equal((await openItem(w, 'priya')).length, 0)
  w.s.peopleChatSwitch.set('priya')
  sweepPeopleChats(ctxOf(w))
  const items = (await w.priyaPhone('/items?label=consent')).json.items
  assert.ok(!JSON.stringify(items).includes('zqxquote'), 'no quote of Sam reaches her')
  assert.equal(items.filter((i) => i.consent === 'people_chat').length, 0)
})

test('an invite that never reached her is not delivered by her start while its starter is not covered', async (t) => {
  const w = await world(t, { peopleChat: 'sam' })
  await start(w, 'sam', 'priya', 'zqxquote')
  assert.equal(halfOf(w, w.sam.id).state, 'not_delivered')
  w.s.peopleChatSwitch.set('priya')
  await start(w, 'priya', 'sam', 'hello')
  const items = (await w.priyaPhone('/items?label=consent')).json.items
  assert.ok(!JSON.stringify(items).includes('zqxquote'))
  assert.equal(halfOf(w, w.sam.id, 'not_delivered')?.state, 'not_delivered', "Sam's invite stays undelivered")
})

test('sweep: gaps that cannot be delivered do not hold up one that can', async (t) => {
  const w = await world(t)
  const db = w.s.db
  // Fifty open halves with a gap that cannot cross, saved first.
  const now = Date.now()
  for (let i = 0; i < 50; i++) {
    const uid = db.prepare("INSERT INTO users(name, password_hash, created_at) VALUES(?, 'x', 1)").run(`u${i}`).lastInsertRowid
    db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system, chat_kind) VALUES(?, ?, 'x', 'done', ?, ?, 'people')`).run(`c_stuck${i}`, uid, now, `people_chat:pc_stuck${i}`)
    // (A contact on another journal: the contact pass leaves it alone.)
    db.prepare(`INSERT INTO people_chats(id, user_id, convo_id, role, peer_host, peer_name, ref, state, undelivered_seq, created_at, updated_at)
      VALUES(?, ?, ?, 'starter', 'example.com', 'priya', ?, 'open', 1, ?, ?)`).run(`pc_stuck${i}`, uid, `c_stuck${i}`, `pc_stuck${i}`, now, now)
  }
  const { pc, ph } = await openChat(w)
  failCopiesInto(w, ph.convo_id)
  await say(w, 'sam', pc.convo_id, { body: 'behind the queue' })
  healCopies(w)
  for (let i = 0; i < 3; i++) sweepPeopleChats(ctxOf(w))
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'behind the queue')
})
