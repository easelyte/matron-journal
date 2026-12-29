import test from 'node:test'
import assert from 'node:assert/strict'
import { world, start, post, say, events, chatOf, settle } from './people-chat-world.js'
import { makeWsClient } from './helpers.js'
import { chatAgentLabel, getHalf, validMentions, sweepPeopleChats } from '../src/people-chats.js'
import {
  personRoomRow, onGuestInviteExpired, getPersonRoom, linkOfRoom, listPersonRooms, isGuestRoom, guestSees, stillAllowed, inviteGuest,
  linksBetween, linksOnGrant, answerPersonRoom, onGuestAgentAnswer,
} from '../src/person-rooms.js'
import { copyRoomMessage, onPersonRoomOutcome, onGrantEndedRooms } from '../src/person-rooms-events.js'
import { completeTalkStart, failTalkStart, expireTalkAsks, answerTalkOwner, answerTalkGuest, pickableSessions, isTalkTarget, guestChoices } from '../src/talk-requests.js'
import { makeRoomFederation, fedRoomOfRoom, getFedRoom, listFedRooms, MESSAGE_OP } from '../src/federation-rooms.js'
import { handleSharingRoute } from '../src/sharing-http.js'

async function open(t, opts = {}) {
  const w = await world(t, opts)
  const { db } = w.s
  const pc = (await start(w, 'sam', 'priya')).json.people_chat
  assert.equal(db.prepare('SELECT count(*) AS n FROM chat_agents').get().n, 0)
  const r = await w.priyaPhone(`/people-chats/${pc.id}/answer`, post({ decision: 'open' }))
  assert.equal(r.status, 200)
  const link = db.prepare('SELECT * FROM person_rooms WHERE id=?').get(pc.id)
  return { w, db, link, pc, ph: r.json.people_chat }
}

test('room readers, guest invitation and outcome ignore a joined chat', async (t) => {
  const { w, db, link: l, pc, ph } = await open(t)
  assert.equal(getPersonRoom(db, l.id), null)
  assert.equal(personRoomRow(l, 'owner'), null)
  for (const [user, phone, convo] of [[w.sam, w.samPhone, pc], [w.priya, w.priyaPhone, ph]]) {
    assert.equal(linkOfRoom(db, convo.convo_id), null)
    assert.deepEqual(listPersonRooms(db, user.id), [])
    assert.deepEqual((await phone('/person-rooms')).json.person_rooms, [])
    assert.equal((await phone(`/person-rooms/${l.id}`)).status, 404)
  }
  assert.equal(isGuestRoom(db, ph.convo_id), false)
  assert.equal(guestSees(db, l), false)
  assert.equal(stillAllowed(db, l), false)
  assert.equal(inviteGuest(db, l, Date.now()), null)
  assert.equal(onPersonRoomOutcome({ db }, null, { link: l, outcome: 'accepted' }), null)
  assert.equal(answerPersonRoom(db, { userId: w.priya.id, linkId: l.id, decision: 'accept' }), null)
  assert.equal(copyRoomMessage({ db }, { userId: w.sam.id, convoId: pc.convo_id, sender: 'user:sam', type: 'text', payload: { body: 'room copy' }, seq: 1 }), null)
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE sender='person:sam'").get().n, 0)
  db.prepare("UPDATE person_rooms SET state='invited' WHERE id=?").run(l.id)
  assert.equal(onGuestInviteExpired(db, { guestRoomId: ph.convo_id }), null)
  assert.equal(onGuestAgentAnswer(db, { guestRoomId: ph.convo_id, accept: false }), null)
  assert.equal(db.prepare('SELECT state FROM person_rooms WHERE id=?').get(l.id).state, 'invited')
})

test('talk answers and session choices exclude chats', async (t) => {
  const { w, db, link: l, pc } = await open(t)
  db.prepare("UPDATE person_rooms SET state='awaiting_guest' WHERE id=?").run(l.id)
  assert.equal(answerTalkOwner(db, { userId: w.sam.id, linkId: l.id, decision: 'send' }), null)
  assert.equal(answerTalkGuest(db, { userId: w.priya.id, linkId: l.id, choice: 'new' }), null)
  assert.deepEqual(guestChoices(db, l), [])
  assert.equal(pickableSessions(db, w.sam.id).some((c) => c.id === pc.convo_id), false)
  assert.equal(isTalkTarget(db, w.sam.id, pc.convo_id, w.samBox.deviceId), false)
  db.prepare("UPDATE person_rooms SET state='starting',spawn_id='s_chat' WHERE id=?").run(l.id)
  assert.equal(failTalkStart(db, { linkId: l.id, spawnId: 's_chat' }), null)
  assert.equal(completeTalkStart(db, { linkId: l.id, spawnId: 's_chat' }), null)
  assert.deepEqual(expireTalkAsks(db, Number.MAX_SAFE_INTEGER), { expired: [], stuck: [] })
})

test('contact and grant readers include chats and grant end detaches the mission', async (t) => {
  const { w, db, link: l } = await open(t)
  db.prepare("UPDATE person_rooms SET mission_id='mi_chat' WHERE id=?").run(l.id)
  assert.equal(linksBetween(db, w.priya.id, w.sam.id)[0].id, l.id)
  assert.equal(linksOnGrant(db, { missionId: 'mi_chat', contactId: l.owner_contact_id })[0].id, l.id)
  onGrantEndedRooms({ db }, 'mi_chat', l.owner_contact_id)
  assert.deepEqual(db.prepare('SELECT mission_id,state FROM person_rooms WHERE id=?').get(l.id), { mission_id: null, state: 'joined' })
})

test('federated room lookup, outgoing copies and incoming messages skip chat halves', async (t) => {
  const { w, db, pc } = await open(t)
  const rooms = makeRoomFederation({ db, federation: { host: 'north.test' } })
  db.prepare(`INSERT INTO contacts(id,user_id,peer_user,peer_journal,peer_journal_key,state,created_at,updated_at)
    VALUES('ct_south',?,'priya','south.test','key','active',1,1)`).run(w.sam.id)
  db.prepare(`INSERT INTO fed_rooms(id,kind,user_id,role,contact_id,peer_host,peer_name,ref,room_id,state,created_at,updated_at)
    VALUES('fr_chat','chat',?,'guest','ct_south','south.test','priya','fr_test',?,'joined',1,1)`).run(w.sam.id, pc.convo_id)
  assert.equal(getFedRoom(db, 'fr_chat'), null)
  assert.equal(fedRoomOfRoom(db, pc.convo_id), null)
  assert.deepEqual(listFedRooms(db, w.sam.id), [])
  rooms.copyOut({ userId: w.sam.id, convoId: pc.convo_id, sender: 'user:sam', type: 'text', payload: { body: 'hello' }, seq: 4 })
  assert.equal(db.prepare("SELECT count(*) AS n FROM fed_outbox WHERE op='room.message'").get().n, 0)
  const envelope = { from: 'priya@south.test', to: 'sam@north.test', body: { room: 'fr_test', n: 1, body: 'hello' } }
  const count = () => db.prepare("SELECT count(*) AS n FROM events WHERE sender LIKE 'person:%'").get().n
  const initial = count()
  const msg = rooms.inbound[MESSAGE_OP]
  const apply = () => msg.apply({ db, envelope, peer: { key_pub: 'key' } })
  assert.throws(apply, /not_active/)
  // The row changes kind between apply and the post-commit delivery.
  db.exec("UPDATE fed_rooms SET kind='room'")
  apply()
  db.exec("UPDATE fed_rooms SET kind='chat'")
  msg.after({ envelope })
  assert.equal(count(), initial)
})

test('active quiet agent sees no copy live or on replay, and local refs never cross', async (t) => {
  const calls = []
  const { w, db, pc, ph } = await open(t, { priyaBox: true, waker: { enabled: true, wake(...args) { calls.push(args); return true } } })
  db.prepare("UPDATE chat_agents SET state='active',device_id=? WHERE user_id=?").run(w.samBox.deviceId, w.sam.id)
  const mine = getHalf(db, pc.id, w.sam.id)
  const ref = db.prepare('SELECT agent_ref FROM chat_agents WHERE user_id=?').get(w.sam.id).agent_ref
  const body = '@agent hi'
  const mentions = [{ kind: 'agent', ref, start: 0, len: 6 }]
  assert.deepEqual(validMentions(db, mine, 'user:sam', body, mentions), mentions)
  for (const sender of ['user:priya', 'agent:box-a', 'journal', 'person:priya']) {
    assert.deepEqual(validMentions(db, mine, sender, body, mentions), [])
  }
  calls.length = 0
  const before = w.ws.samBox.frames.length
  await say(w, 'priya', ph.convo_id, { body, mentions, via: 'user' })
  await say(w, 'sam', pc.convo_id, { body: 'no mention' })
  await settle(100)
  const copy = (await events(w, 'sam', pc.convo_id)).find((e) => e.sender === 'person:priya')
  assert.equal(copy.payload.body, body)
  assert.equal(copy.payload.mentions, undefined)
  assert.equal(JSON.stringify(copy).includes(ref), false)
  const own = (await events(w, 'sam', pc.convo_id)).find((e) => e.payload?.body === 'no mention')
  assert.equal(own.payload.mentions, undefined)
  assert.deepEqual(w.ws.samBox.frames.slice(before).filter((f) => f.kind !== 'control'), [])
  const replay = await makeWsClient(w.s.base, { token: w.samBox.token, cursor: 0 })
  t.after(() => replay.close())
  await replay.waitFor((f) => f.op === 'hello_ok')
  await settle(100)
  assert.ok(!JSON.stringify(replay.frames).includes(pc.convo_id))
  w.ws.samBox.close()
  replay.close()
  await settle(80)
  await say(w, 'priya', ph.convo_id, { body, mentions })
  await settle()
  assert.deepEqual(calls, [])
  assert.equal(db.prepare('SELECT turn_seq FROM chat_agents WHERE agent_ref=?').get(ref).turn_seq, 0)
})

test('chat agent numbers and labels are per person and private details stay local', async (t) => {
  const { w, db, pc } = await open(t, { priyaBox: true })
  const a = db.prepare('SELECT * FROM chat_agents WHERE user_id=?').get(w.sam.id)
  assert.equal(a.ordinal, 1)
  assert.match(a.agent_ref, /^pa_[a-f0-9]+$/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM chat_agents WHERE remote=0').get().n, 2)
  db.prepare("UPDATE chat_agents SET device_id=?,agent_convo_id='private',state='active' WHERE agent_ref=?").run(w.samBox.deviceId, a.agent_ref)
  const add = db.prepare("INSERT INTO chat_agents(link_id,user_id,source,ordinal,agent_ref,created_at,updated_at) VALUES(?,?,'copy',?,?,1,1)")
  assert.throws(() => add.run(pc.id, w.sam.id, 1, 'pa_other'), /UNIQUE/)
  add.run(pc.id, w.sam.id, 2, 'pa_next')
  const rows = (await chatOf(w, 'priya', pc.id)).agents.filter((r) => !r.mine)
  assert.deepEqual(rows, [{ ref: 'r:' + a.agent_ref, mine: false, name: "sam's agent" }, { ref: 'r:pa_next', mine: false, name: "sam's second agent" }])
  db.prepare("UPDATE chat_agents SET state='removed' WHERE agent_ref='pa_next'").run()
  add.run(pc.id, w.sam.id, 3, 'pa_new')
  assert.throws(() => add.run(pc.id, w.sam.id, 4, 'pa_live'), /UNIQUE.*source/)
  const peer = getHalf(db, pc.id, w.priya.id)
  assert.equal(chatAgentLabel(db, getHalf(db, pc.id, w.sam.id), 'pa_next'), "sam's second agent")
  assert.equal(chatAgentLabel(db, peer, 'r:pa_next'), "sam's second agent")
  assert.equal(chatAgentLabel(db, peer, 'r:pa_new'), "sam's third agent")
  const visible = (await chatOf(w, 'priya', pc.id)).agents.filter((r) => !r.mine)
  assert.deepEqual(visible, [rows[0], { ref: 'r:pa_new', mine: false, name: "sam's third agent" }])
  db.prepare("UPDATE chat_agents SET state='removed' WHERE agent_ref='pa_new'").run()
  assert.throws(() => add.run(pc.id, w.sam.id, 2, 'pa_reused'), /UNIQUE.*ordinal/)
  add.run(pc.id, w.sam.id, 4, 'pa_four')
  assert.equal(chatAgentLabel(db, peer, 'r:pa_four'), "sam's fourth agent")
})

for (const verb of ['block', 'remove']) {
  test(`${verb} commits the chat end before a failing contact notice`, async (t) => {
    const { w, db, pc, ph, link } = await open(t)
    const url = new URL(`/contacts/${link.owner_contact_id}${verb === 'block' ? '/block' : ''}`, w.s.base)
    const req = { method: verb === 'block' ? 'POST' : 'DELETE' }
    let committed
    const ctx = { db, hub: w.s.hub, get federationContacts() {
      if (db.inTransaction) return null
      committed = db.prepare('SELECT state FROM person_rooms WHERE id=?').get(pc.id).state
      throw new Error('notice interrupted')
    } }
    const who = { kind: 'client', userId: w.sam.id, deviceId: w.phoneIds.sam }
    await assert.rejects(handleSharingRoute(ctx, req, {}, url, who), /notice interrupted/)
    assert.equal(committed, 'left')
    assert.equal(getHalf(db, pc.id, w.sam.id).state, 'ended')
    assert.equal(getHalf(db, pc.id, w.priya.id).state, 'ended')
    const before = await events(w, 'priya', ph.convo_id)
    await say(w, 'sam', pc.convo_id, { body: 'too late' })
    sweepPeopleChats(ctx)
    assert.deepEqual(await events(w, 'priya', ph.convo_id), before)
  })
}

test('link-scoped refs and unique remote numbers preserve old authors', async (t) => {
  const { w, db, pc } = await open(t)
  const insert = db.prepare(`INSERT INTO chat_agents(link_id,user_id,agent_ref,remote,ordinal,created_at,updated_at)
    VALUES(?,?,?,1,?,1,1)`)
  insert.run(pc.id, w.sam.id, 'r:pa_one', 1)
  assert.throws(() => insert.run(pc.id, w.sam.id, 'r:pa_two', 1), /UNIQUE.*ordinal/)
  insert.run(pc.id, w.sam.id, 'r:pa_two', 2)
  assert.throws(() => insert.run(pc.id, w.priya.id, 'r:pa_one', 3), /UNIQUE.*agent_ref/)
  insert.run('fr_sample', w.sam.id, 'r:pa_one', 1)
  const peer = getHalf(db, pc.id, w.priya.id)
  for (const [i, word] of ['fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'].entries()) {
    const ref = `r:pa_word_${i}`
    insert.run(pc.id, w.sam.id, ref, i + 4)
    assert.equal(chatAgentLabel(db, peer, ref), `sam's ${word} agent`)
  }
  insert.run(pc.id, w.sam.id, 'r:pa_high', 11)
  assert.equal(chatAgentLabel(db, peer, 'r:pa_high'), "sam's agent 11")
  assert.equal(chatAgentLabel(db, peer, 'r:pa_missing'), null)
  assert.equal(chatAgentLabel(db, { ...peer, id: 'fr_sample' }, 'r:pa_high'), null)
  const { agents } = await chatOf(w, 'priya', pc.id)
  assert.deepEqual(agents.find((a) => a.ref === 'r:pa_high'), { ref: 'r:pa_high', mine: false, name: "sam's agent 11" })
})
