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
import { openDb, migratePersonRoomsForChat } from '../src/db.js'
import { eventsAfter } from '../src/journal.js'
import { legacySchema } from './people-chat-legacy.js'

const ctxOf = (w) => ({ db: w.s.db, hub: w.s.hub, pushPipeline: w.s.pushPipeline })
const halfOf = (w, userId, state = null) => w.s.db.prepare(`SELECT * FROM chat_sides WHERE user_id=?${state ? ' AND state=?' : ''} ORDER BY created_at DESC, id DESC`)
  .get(...(state ? [userId, state] : [userId]))
const openItem = async (w, who) => (await w[`${who}Phone`]('/items?label=consent')).json.items.filter((i) => i.consent === 'people_chat' && i.state === 'open')

async function openChat(w, first = 'first') {
  const pc = (await start(w, 'sam', 'priya', first)).json.people_chat
  const ph = halfOf(w, w.priya.id)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  return { pc, ph: getHalf(w.s.db, ph.id, w.priya.id) }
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
  assert.equal(getHalf(w.s.db, stale.id, w.priya.id).state, 'ended')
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
  assert.equal(getHalf(w2.s.db, stale2.id, w2.priya.id).state, 'ended')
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
  assert.equal(w.s.db.prepare('SELECT COUNT(*) AS n FROM chat_sides WHERE user_id=?').get(w.priya.id).n, 1)
  assert.equal((await openItem(w, 'priya')).length, 1)

  const w2 = await world(t, { peopleChat: 'sam' })
  const ctx2 = ctxOf(w2)
  await start(w2, 'sam', 'priya', 'first')
  const stale2 = halfOf(w2, w2.sam.id)
  endPeopleChat(ctx2, stale2, 'me')
  w2.s.peopleChatSwitch.set('on')
  assert.equal(retryPeopleChat(ctx2, stale2).status, 409)
  assert.equal(w2.s.db.prepare('SELECT COUNT(*) AS n FROM chat_sides WHERE user_id=?').get(w2.priya.id).n, 0)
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
  assert.equal(getHalf(w.s.db, pc.id, w.sam.id).state, 'ended')
  assert.equal(getHalf(w.s.db, ph.id, w.priya.id).state, 'ended')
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

test('upgrade: rows that broke the new constraints are reconciled before the indexes go on', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-upgrade-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'j.db')
  let db = openDb(file)
  // The schema as it was before the constraints.
  legacySchema(db)
  db.prepare("INSERT INTO users(id, name, password_hash, created_at) VALUES(1,'sam','x',1),(2,'priya','x',1)").run()
  db.exec("INSERT INTO conversations(id,owner_user_id,title,session_state,created_at,system) VALUES('c_f',2,'sam','done',1,'people_chat:pc_f')")
  db.prepare(`INSERT INTO items(id, user_id, num, kind, state, awaiting, rank, title, body, origin_convo_id, origin_device_id, created_by, created_at, updated_at, consent)
    VALUES('it_a', 2, 1, 'question', 'open', 'user', 1, 't', '', 'c_e', 0, 'agent', 1, 1, 'people_chat'), ('it_b', 2, 2, 'question', 'open', 'user', 2, 't', '', 'c_f', 0, 'agent', 1, 1, 'people_chat')`).run()
  db.exec("UPDATE items SET actions='[\"Open chat\",\"Not now\"]' WHERE id='it_b'")
  db.exec('INSERT INTO item_counters(user_id,next_num) VALUES(2,3)')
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
  assert.deepEqual(db.prepare("SELECT guest_room_id FROM person_rooms WHERE kind='chat' AND state='awaiting_guest'").all(), [{ guest_room_id: 'c_f' }])
  assert.equal(db.prepare("SELECT state FROM items WHERE id='it_a'").get().state, 'closed')
  assert.equal(db.prepare("SELECT state FROM items WHERE id='it_b'").get().state, 'closed')
  const link = db.prepare("SELECT id,guest_item_id FROM person_rooms WHERE guest_room_id='c_f'").get()
  const card = db.prepare('SELECT id,state,links,idem_key FROM items WHERE id=?').get(link.guest_item_id)
  assert.equal(card.state, 'open')
  assert.notEqual(card.id, 'it_b')
  assert.ok(JSON.parse(card.links)[0].url.endsWith('/people_chat/' + link.id))
  assert.equal(card.idem_key, `people_chat:${link.id}:invite`)
  assert.equal(db.prepare("SELECT count(*) AS n FROM items WHERE consent='people_chat' AND state='open'").get().n, 1)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
  assert.deepEqual(db.prepare('SELECT agent_ref FROM chat_agents').all(), [{ agent_ref: 'pa_1' }])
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
    if (armed) { armed = false; atStop = getHalf(w.s.db, pc.id, w.sam.id).undelivered_seq; throw new Error('stop') }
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
  w.s.db.exec(`CREATE TEMP TRIGGER fail_invitee BEFORE UPDATE OF guest_room_id ON person_rooms WHEN NEW.kind='chat' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
  const r = await start(w, 'sam', 'priya', 'first')
  assert.equal(r.status, 201, JSON.stringify(r.json))
  w.s.db.exec('DROP TRIGGER fail_invitee')
  assert.equal(halfOf(w, w.sam.id).state, 'waiting')
  const m = await start(w, 'priya', 'sam', 'hello')
  assert.equal(m.status, 200, JSON.stringify(m.json))
  assert.equal(halfOf(w, w.sam.id).state, 'open')
  assert.equal(halfOf(w, w.priya.id).state, 'open')
  assert.equal(w.s.db.prepare("SELECT COUNT(*) AS n FROM chat_sides WHERE state<>'ended'").get().n, 2)
  sweepPeopleChats(ctxOf(w))
  assert.equal(halfOf(w, w.sam.id).state, 'open')
})

test('sweep: repairs an invite that never got its other half, and a gap, and nothing for a person the switch dropped', async (t) => {
  const w = await world(t)
  w.s.db.exec(`CREATE TEMP TRIGGER fail_invitee BEFORE UPDATE OF guest_room_id ON person_rooms WHEN NEW.kind='chat' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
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
  assert.equal(getHalf(w.s.db, pc.id, w.sam.id).undelivered_seq, null)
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
  assert.equal(getHalf(w.s.db, ph.id, w.priya.id).state, 'ended')
})

// ---- round three -------------------------------------------------------------------------------

test('upgrade: the accepted invite and its open chat survive a newer duplicate invite', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-upgrade-open-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'j.db')
  let db = openDb(file)
  legacySchema(db)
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
  assert.deepEqual(db.prepare("SELECT owner_room_id,guest_room_id,state FROM person_rooms WHERE state='joined'").all(),
    [{ owner_room_id: 'c_s', guest_room_id: 'c_old', state: 'joined' }])
  assert.equal(db.prepare("SELECT state FROM person_rooms WHERE owner_room_id='c_new'").get().state, 'expired')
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
    db.prepare(`INSERT INTO person_rooms(id,kind,owner_user_id,guest_user_id,owner_room_id,guest_room_id,state,owner_gap_seq,created_at,updated_at)
      VALUES(?,'chat',?,?,?,?,'joined',1,?,?)`).run(`pr_0${i}`, uid, w.priya.id, `c_stuck${i}`, `g_stuck${i}`, now, now)
    db.prepare(`INSERT INTO contacts(id,user_id,peer_user,peer_user_id,state,created_at,updated_at) VALUES(?,?,?,?,'active',1,1)`)
      .run(`ct_a${i}`, uid, 'priya', w.priya.id)
    db.prepare(`INSERT INTO contacts(id,user_id,peer_user,peer_user_id,state,created_at,updated_at) VALUES(?,?,?,?,'active',1,1)`)
      .run(`ct_b${i}`, w.priya.id, `u${i}`, uid)
  }
  const { pc, ph } = await openChat(w)
  w.s.peopleChatSwitch.set('sam,priya')
  failCopiesInto(w, ph.convo_id)
  await say(w, 'sam', pc.convo_id, { body: 'behind the queue' })
  healCopies(w)
  for (let i = 0; i < 3; i++) sweepPeopleChats(ctxOf(w))
  assert.equal(texts(await events(w, 'priya', ph.convo_id)).at(-1), 'behind the queue')
})

test('an unpublished legacy invite can be retried immediately after upgrade', async (t) => {
  const w = await world(t, { sockets: false })
  const { db } = w.s
  legacySchema(db)
  const now = Date.now()
  db.prepare(`INSERT INTO conversations(id,owner_user_id,title,session_state,created_at,system,chat_kind)
    VALUES('c_lost',?,'priya','done',?,'people_chat:pc_lost','people')`).run(w.sam.id, now)
  db.prepare(`INSERT INTO people_chats(id,user_id,convo_id,role,peer_user_id,peer_name,ref,state,created_at,updated_at)
    VALUES('pc_lost',?,'c_lost','starter',?,'priya','pc_lost','not_delivered',?,?)`).run(w.sam.id, w.priya.id, now, now)
  migratePersonRoomsForChat(db)
  assert.equal(halfOf(w, w.sam.id).state, 'ended')
  const retry = await start(w, 'sam', 'priya', 'hello')
  assert.equal(retry.status, 201, JSON.stringify(retry.json))
  assert.equal(retry.json.people_chat.state, 'waiting')
})

test('sweep plans use chat indexes among ten thousand ordinary rooms', async (t) => {
  const w = await world(t, { sockets: false })
  const { db } = w.s
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO person_rooms(id,owner_user_id,guest_user_id,owner_room_id,guest_room_id,owner_device_id,state,created_at,updated_at)
    SELECT 'pr_'||i,?,?, 'owner_'||i,'guest_'||i,5,'joined',1,1 FROM n`).run(w.sam.id, w.priya.id)
  db.exec('ANALYZE')
  const plans = []
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => {
    const stmt = prepare(sql)
    if (/person_rooms|chat_sides/.test(sql)) {
      const all = stmt.all.bind(stmt)
      stmt.all = (...args) => {
        plans.push(prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map((r) => r.detail).join(' | '))
        return all(...args)
      }
    }
    return stmt
  }
  try {
    assert.equal(sweepPeopleChats(ctxOf(w)), 0)
  } finally {
    db.prepare = prepare
  }
  const plan = plans.join('\n')
  t.diagnostic(plan)
  for (const index of ['pair', 'gap', 'invite', 'unfiled', 'expiry', 'item']) assert.ok(plan.includes('idx_chat_' + index), index)
  assert.equal(plans.filter((line) => line.includes('idx_chat_gap')).length, 2)
  for (const line of plans) {
    assert.match(line, /idx_chat_/)
    assert.doesNotMatch(line, /idx_person_rooms|TEMP B-TREE|SCAN (?:p|person_rooms)\b(?! USING INDEX idx_chat_)/)
  }
})

for (const peopleChat of ['off', 'on']) {
  test(`upgrade keeps the invitee's hide time private with chats ${peopleChat}`, async (t) => {
    const w = await world(t, { peopleChat, sockets: false })
    const { db } = w.s
    legacySchema(db)
    const sent = 1700000000000
    const hidden = sent + 12345
    const convo = db.prepare(`INSERT INTO conversations(id,owner_user_id,title,session_state,created_at,system,chat_kind)
      VALUES(?,?,?,'done',?,?,'people')`)
    convo.run('c_start', w.sam.id, 'priya', sent, 'people_chat:pc_start')
    convo.run('c_guest', w.priya.id, 'sam', sent, 'people_chat:pc_guest')
    const add = db.prepare(`INSERT INTO people_chats(id,user_id,convo_id,role,peer_user_id,peer_name,ref,state,created_at,updated_at,invite_sent_at,hidden_at)
      VALUES(?,?,?,?,?,?,'pc_start',?,?,?,?,?)`)
    add.run('pc_start', w.sam.id, 'c_start', 'starter', w.priya.id, 'priya', 'waiting', sent, sent, sent, null)
    add.run('pc_guest', w.priya.id, 'c_guest', 'invitee', w.sam.id, 'sam', 'invited', sent, hidden, sent, hidden)
    migratePersonRoomsForChat(db)
    const starter = halfOf(w, w.sam.id)
    const guest = halfOf(w, w.priya.id)
    const snapshot = (await w.samPhone('/snapshot')).json.conversations.find((c) => c.id === starter.convo_id)
    const row = db.prepare('SELECT * FROM conversations WHERE id=?').get(starter.convo_id)
    const meta = eventsAfter(db, w.sam.id, 0).find((e) => e.convo_id === starter.convo_id && e.type === 'convo_meta')
    const get = await w.samPhone('/people-chats/' + starter.id)
    assert.equal(get.status, peopleChat === 'on' ? 200 : 404)
    if (peopleChat === 'on') assert.deepEqual(get.json.people_chat, snapshot.people_chat)
    assert.deepEqual(meta.payload.people_chat, snapshot.people_chat)
    assert.equal(guest.hidden_at, hidden)
    assert.equal(guest.updated_at, hidden)
    assert.equal(starter.hidden_at, null)
    for (const [label, value] of Object.entries({ starter, snapshot, row, meta, get: get.json })) {
      assert.ok(!JSON.stringify(value).includes(String(hidden)), label)
    }
    assert.equal(starter.updated_at, sent)
    assert.equal(snapshot.people_chat.updated_at, sent)
  })
}

for (const [side, state] of [['owner', 'left'], ['guest', 'withdrawn']]) {
  test(`upgrade repairs a ${state} chat ended by ${side}_user exactly once`, async (t) => {
    const w = await world(t, { sockets: false, priyaBox: true })
    const { db } = w.s
    const pc = (await start(w, 'sam', 'priya', 'hello')).json.people_chat
    const guest = getHalf(db, pc.id, w.priya.id)
    assert.ok(guest.item_id)
    // The old room handler left the card open and both agent rows intact.
    const now = Date.now()
    db.prepare(`UPDATE person_rooms SET state=?,ended_by=?,updated_at=? WHERE id=?`).run(state, side + '_user', now, pc.id)
    db.prepare(`INSERT INTO person_rooms(id,kind,owner_room_id,owner_user_id,guest_user_id,owner_device_id,state,ended_by,created_at,updated_at)
      VALUES('pr_session','session','normal',?,?,?,?,?,1,?)`).run(w.sam.id, w.priya.id, w.samBox.deviceId, state, side + '_user', now)
    const session = () => db.prepare("SELECT rowid,* FROM person_rooms WHERE id='pr_session'").get()
    const ordinary = session()
    const agents = db.prepare('INSERT INTO chat_agents(link_id,user_id,agent_ref,remote,created_at,updated_at) VALUES(?,?,?,?,1,1)')
    agents.run(pc.id, w.sam.id, 'pa_one', 0)
    agents.run(pc.id, w.priya.id, 'pa_two', 0)
    agents.run(pc.id, w.priya.id, 'r:pa_three', 1)
    const cursor = (user) => db.prepare('SELECT max(seq) AS seq FROM events WHERE user_id=?').get(user.id).seq
    const cursors = [cursor(w.sam), cursor(w.priya)]
    const actor = side === 'owner' ? 'sam' : 'priya'
    const peer = side === 'owner' ? 'priya' : 'sam'
    migratePersonRoomsForChat(db)
    const room = db.prepare('SELECT * FROM person_rooms WHERE id=?').get(pc.id)
    assert.equal(room.ended_by, side)
    assert.equal(room.state, state)
    assert.equal(room.updated_at, now)
    assert.equal(getHalf(db, pc.id, w[actor].id).ended_by, 'me')
    assert.equal(getHalf(db, pc.id, w[peer].id).ended_by, 'peer')
    assert.deepEqual(db.prepare('SELECT state FROM chat_agents WHERE link_id=? ORDER BY agent_ref').pluck().all(pc.id), ['removed', 'removed', 'idle'])
    assert.equal(db.prepare('SELECT state FROM items WHERE id=?').get(guest.item_id).state, 'closed')
    assert.deepEqual(session(), ordinary)
    const after = [w.sam, w.priya].map((u, i) => eventsAfter(db, u.id, cursors[i]))
    for (const frames of after) {
      const metas = frames.filter((e) => e.type === 'convo_meta').map((e) => e.payload.people_chat)
      assert.equal(metas.length, 1)
      assert.equal(metas[0].id, pc.id)
      assert.equal(metas[0].state, 'ended')
      assert.deepEqual(metas[0].agents.map((a) => a.ref), ['r:pa_three'])
    }
    const before = db.serialize()
    migratePersonRoomsForChat(db)
    assert.ok(db.serialize().equals(before), 'second migration changed the database')
    assert.deepEqual([w.sam, w.priya].map((u, i) => eventsAfter(db, u.id, cursors[i])), after)
    assert.equal((await start(w, peer, actor)).status, 409)
    assert.equal((await start(w, actor, peer)).status, 201)
  })
}
