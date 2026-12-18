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
