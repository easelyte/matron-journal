import test from 'node:test'
import assert from 'node:assert/strict'
import { getParticipant, inviteParticipant, answerInvite, leaveConvo } from '../src/participants.js'
import { append, upsertConversation } from '../src/journal.js'
import { createUser, createAgent } from '../src/auth.js'
import { setDeviceConsentUserOnly } from '../src/db.js'
import { createItem, addComment } from '../src/items.js'
import { traceAsk } from '../src/own-lineage.js'
import { fleet, parkInviteAsk, answer, settle } from './consent-fleet.js'

// MATRON_COORDINATOR_OWN_SESSION_CHATS=1: a chat between the user's own
// sessions opens without a card whatever started it, the Coordinator's own
// ask included, but only while nothing that led to it came from another
// person or their agent (src/own-lineage.js). Every case goes through the
// sockets: the post that started the turn is published, the ask is sent.

const opts = { ownSessionChats: true }
const decisions = (f) => f.s.db.prepare("SELECT cause_kind, cause_ref FROM consent_decisions WHERE kind='chat' ORDER BY id").all()
const state = (f, room = 'room') => getParticipant(f.s.db, room, f.targetDev.deviceId)?.state
const opened = (f, room, msg) => {
  assert.equal(state(f, room), 'invited', msg)
  assert.deepEqual(decisions(f).at(-1), { cause_kind: 'setting', cause_ref: 'own_session_chats' }, msg)
}
const waits = async (f, room, msg) => {
  await settle(50)
  assert.equal(state(f, room), 'awaiting_user', msg)
  assert.deepEqual(decisions(f), [], msg)
}

// A room of the user's own two sessions: `ask` (its box owns it) and `coord`.
const join = (f, room, dev, convo, by = 'ask') => {
  inviteParticipant(f.s.db, { convoId: room, agentDeviceId: dev.deviceId, initiatorDeviceId: f.askerDev.deviceId, targetConvoId: convo, initiatorConvoId: by })
  answerInvite(f.s.db, { convoId: room, agentDeviceId: dev.deviceId, accept: true })
}
const hub = (f, id = 'hub') => {
  upsertConversation(f.s.db, { id, ownerUserId: f.alice.id, title: id, agentDeviceId: f.askerDev.deviceId })
  join(f, id, f.coordDev, 'coord')
}
const post = async (f, ws, room, from, causes) => {
  const before = f.s.db.prepare('SELECT MAX(seq) AS m FROM events').get().m ?? 0
  ws.send({ op: 'publish', convo_id: room, type: 'text', payload: { body: 'please ask opal' }, ...(from ? { from_convo_id: from } : {}), ...(causes ? { causes } : {}) })
  for (let i = 0; i < 100; i++) {
    const row = f.s.db.prepare("SELECT seq FROM events WHERE convo_id=? AND seq>? AND type='text' ORDER BY seq DESC").get(room, before)
    if (row) return row.seq
    await settle(10)
  }
  assert.fail('publish did not land')
}
const cite = (room, seq) => [{ kind: 'room_message', ref: `room:${room}@${seq}` }]
// The Coordinator's own ask, in a room its box owns.
const coordAsk = (f, causes) => {
  upsertConversation(f.s.db, { id: 'croom', ownerUserId: f.alice.id, title: 'croom', agentDeviceId: f.coordDev.deviceId })
  return parkInviteAsk(f, { ws: f.coord, room: 'croom', from: 'coord', causes })
}
const approve = (f, room) => answer(f, f.coordDev.token, { kind: 'chat', id: `${room}/${f.targetDev.deviceId}`, decision: 'approve', reason: 'own sessions' })
const personRoom = async (f, room, st = 'joined') => {
  const bob = await createUser(f.s.db, 'bob', 'pw')
  f.s.db.prepare("INSERT INTO person_rooms(id, owner_user_id, owner_room_id, owner_device_id, guest_user_id, state, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, 1, 1)").run(`pr_${room}`, f.alice.id, room, f.askerDev.deviceId, bob.id, st)
  return bob
}
const fedRoom = (f, room, st = 'joined') => f.s.db.prepare("INSERT INTO fed_rooms(id, user_id, role, contact_id, peer_host, peer_name, ref, room_id, state, created_at, updated_at) VALUES(?, ?, 'owner', 'c1', 'peer.example', 'p', ?, ?, ?, 1, 1)").run(`fr_${room}`, f.alice.id, `r_${room}`, room, st)

test('the Coordinator\'s own chat, started by a message in a room of the user\'s own sessions, opens at once', async (t) => {
  const f = await fleet(t, opts)
  hub(f)
  const seq = await post(f, f.asker, 'hub', 'ask', [{ kind: 'other' }])
  await coordAsk(f, cite('hub', seq))
  opened(f, 'croom')
})

test('another session\'s chat, started by the Coordinator\'s message, opens at once', async (t) => {
  const f = await fleet(t, opts)
  hub(f)
  const seq = await post(f, f.coord, 'hub', 'coord', [{ kind: 'reminder' }])
  await parkInviteAsk(f, { causes: cite('hub', seq) })
  opened(f, 'room')
})

test('with the setting off the Coordinator\'s own ask waits, and it cannot approve it', async (t) => {
  const f = await fleet(t)
  hub(f)
  const seq = await post(f, f.asker, 'hub', 'ask')
  await coordAsk(f, cite('hub', seq))
  await waits(f, 'croom')
  const r = await approve(f, 'croom')
  assert.equal(r.status, 403)
  assert.equal(r.json.detail, 'own_ask_unverified')
})

test('the Coordinator may approve its own waiting ask when only own sessions led to it', async (t) => {
  const f = await fleet(t, opts)
  hub(f)
  const seq = await post(f, f.asker, 'hub', 'ask')
  f.s.db.exec("CREATE TRIGGER hold BEFORE UPDATE OF state ON convo_agents WHEN NEW.state='invited' BEGIN SELECT RAISE(ABORT, 'test hold'); END")
  await coordAsk(f, cite('hub', seq))
  await waits(f, 'croom')
  f.s.db.exec('DROP TRIGGER hold')
  assert.equal((await approve(f, 'croom')).status, 200)
  opened(f, 'croom')
})

test('another person in the starting room, now or before, by any kind of room: the ask waits', async (t) => {
  const cases = {
    'person room': (f) => personRoom(f, 'hub'),
    'person room they left': (f) => personRoom(f, 'hub', 'left'),
    'room across journals': (f) => fedRoom(f, 'hub'),
    'room across journals they left': (f) => fedRoom(f, 'hub', 'left'),
    'their box joined later': async (f) => {
      const bob = await createUser(f.s.db, 'bob', 'pw')
      join(f, 'hub', createAgent(f.s.db, bob.id, 'box-b'), null)
    },
    'their box joined and left': async (f) => {
      const bob = await createUser(f.s.db, 'bob', 'pw')
      const box = createAgent(f.s.db, bob.id, 'box-b')
      join(f, 'hub', box, null)
      leaveConvo(f.s.db, { convoId: 'hub', agentDeviceId: box.deviceId })
    },
  }
  for (const [name, add] of Object.entries(cases)) {
    const f = await fleet(t, opts)
    hub(f)
    // Posted while the room was the user's alone, so the post itself is clean.
    const seq = await post(f, f.asker, 'hub', 'ask')
    assert.equal(f.s.db.prepare("SELECT own FROM room_post_lineage WHERE room_id='hub' AND seq=?").get(seq).own, 1, name)
    await add(f)
    await coordAsk(f, cite('hub', seq))
    await waits(f, 'croom', name)
    const r = await approve(f, 'croom')
    assert.equal(r.status, 403, name)
    assert.equal(r.json.detail, 'own_ask_unverified', name)
    await parkInviteAsk(f, { causes: cite('hub', seq) })
    await waits(f, 'room', name)
  }
})

test('a person\'s words passed on through the user\'s own rooms: the ask waits, however many hops', async (t) => {
  const f = await fleet(t, opts)
  hub(f, 'theirs'); hub(f, 'one'); hub(f, 'two')
  await personRoom(f, 'theirs')
  const s0 = append(f.s.db, { userId: f.alice.id, convoId: 'theirs', sender: 'person:bob', type: 'text', payload: { body: 'hi' } }).seq
  const s1 = await post(f, f.asker, 'one', 'ask', cite('theirs', s0))
  const s2 = await post(f, f.coord, 'two', 'coord', cite('one', s1))
  assert.deepEqual(f.s.db.prepare("SELECT own, person FROM room_post_lineage WHERE room_id='two'").all(), [{ own: 0, person: 1 }])
  await coordAsk(f, cite('one', s1))
  await waits(f, 'croom')
  await parkInviteAsk(f, { causes: cite('two', s2) })
  await waits(f, 'room')
})

test('another cause beside it does not clear a person\'s words', async (t) => {
  const f = await fleet(t, opts)
  hub(f, 'theirs')
  await personRoom(f, 'theirs')
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'ask', sender: 'user:alice', type: 'text', payload: { body: 'talk to opal' } })
  const s0 = append(f.s.db, { userId: f.alice.id, convoId: 'theirs', sender: 'person:bob', type: 'text', payload: { body: 'hi' } }).seq
  await parkInviteAsk(f, { causes: [{ kind: 'user_message', ref: `ask:${seq}` }, ...cite('theirs', s0)] })
  await waits(f, 'room')
})

test('a turn that does not say what started it waits only for a session another person has reached', async (t) => {
  const cases = {
    'in a person room': async (f) => { hub(f, 'theirs'); await personRoom(f, 'theirs') },
    'in a room across journals': async (f) => { hub(f, 'theirs'); fedRoom(f, 'theirs', 'left') },
    'a person wrote on its item': (f) => {
      const { item } = createItem(f.s.db, { userId: f.alice.id, createdBy: 'agent', originDeviceId: f.askerDev.deviceId, originConvoId: 'ask', kind: 'task', title: 'x', body: '' })
      f.s.db.prepare("INSERT INTO item_comments(id, item_id, user_id, author, device_id, kind, body, meta, created_at) VALUES('ic_1', ?, ?, 'agent', 0, 'comment', 'hi', ?, 1)").run(item.id, f.alice.id, JSON.stringify({ contributor: { name: 'bob', via: 'agent' } }))
    },
    'a person\'s words passed on in a room it is in': async (f) => {
      hub(f, 'mine')
      upsertConversation(f.s.db, { id: 'theirs', ownerUserId: f.alice.id, title: 'theirs', agentDeviceId: f.coordDev.deviceId })
      await personRoom(f, 'theirs')
      const s0 = append(f.s.db, { userId: f.alice.id, convoId: 'theirs', sender: 'person:bob', type: 'text', payload: { body: 'hi' } }).seq
      await post(f, f.coord, 'mine', 'coord', cite('theirs', s0))
    },
    'started by a session a person reached': async (f) => {
      hub(f, 'theirs')
      upsertConversation(f.s.db, { id: 'theirs2', ownerUserId: f.alice.id, title: 'x', agentDeviceId: f.coordDev.deviceId })
      await personRoom(f, 'theirs2')
      f.s.db.prepare("INSERT INTO agent_spawn_requests(id, user_id, from_device_id, from_convo_id, target_device_id, workdir, task, state, child_convo_id, created_at) VALUES('sp1', ?, ?, 'coord', ?, '/w', 't', 'started', 'ask', 1)").run(f.alice.id, f.coordDev.deviceId, f.askerDev.deviceId)
      f.s.db.prepare("UPDATE agent_spawn_requests SET causes=? WHERE id='sp1'").run(JSON.stringify([{ kind: 'room_message', ref: 'room:theirs2@1' }]))
    },
  }
  for (const [name, reach] of Object.entries(cases)) {
    for (const causes of [undefined, [{ kind: 'other' }]]) {
      const f = await fleet(t, opts)
      await reach(f)
      await parkInviteAsk(f, { causes })
      await waits(f, 'room', name)
    }
  }
  for (const causes of [undefined, [{ kind: 'other' }], [{ kind: 'reminder' }], [{ kind: 'alert' }]]) {
    const f = await fleet(t, opts)
    await parkInviteAsk(f, { causes })
    opened(f, 'room')
  }
})

test('a cause that cannot be checked: the ask waits', async (t) => {
  const f = await fleet(t, opts)
  hub(f)
  const unnamed = await post(f, f.asker, 'hub', null)
  // A room whose one message is clean: a cite that names none may not borrow it.
  hub(f, 'clean')
  await post(f, f.asker, 'clean', 'ask')
  const bad = {
    'no such room': cite('nowhere', 1),
    'no such message': cite('hub', 999999),
    'a reversed span': [{ kind: 'room_message', ref: 'room:hub@9-3' }],
    'no ref': [{ kind: 'room_message' }],
    'a room without its message': [{ kind: 'room_message', ref: 'room:clean' }],
    'a message not published yet': [{ kind: 'room_message', ref: 'room:clean#abcdefgh1234' }],
    'a carry-on without a record': [{ kind: 'carry_on' }],
    'a post that named no session': cite('hub', unnamed),
    'a cut list': [{ kind: 'other', ref: 'truncated' }],
    'no such spawn': [{ kind: 'spawn_outcome', ref: 'spawn:nope' }],
    'no such carry-on': [{ kind: 'carry_on', ref: 'carry_on:co_0123456789abcdef' }],
    'no such routine': [{ kind: 'routine', ref: 'routine:nope@2026-11-02T10:00:00.000Z' }],
    'no such item': [{ kind: 'item_reply', ref: 'item:7@2026-11-02T10:00:00.000Z' }],
    'no such user message': [{ kind: 'user_message', ref: 'ask:999999' }],
  }
  for (const [name, causes] of Object.entries(bad)) {
    f.s.db.prepare("DELETE FROM convo_agents WHERE convo_id='room'").run()
    await parkInviteAsk(f, { causes })
    await waits(f, 'room', name)
  }
})

test('a room the asking session is not in: the ask waits', async (t) => {
  const f = await fleet(t, opts)
  upsertConversation(f.s.db, { id: 'other', ownerUserId: f.alice.id, title: 'other', agentDeviceId: f.coordDev.deviceId })
  const seq = await post(f, f.coord, 'other', 'coord')
  await parkInviteAsk(f, { causes: cite('other', seq) })
  await waits(f, 'room')
})

test('the user\'s own reply on an item is fine; another person\'s comment is not', async (t) => {
  const f = await fleet(t, opts)
  const { item } = createItem(f.s.db, { userId: f.alice.id, createdBy: 'agent', originDeviceId: f.askerDev.deviceId, originConvoId: 'ask', kind: 'task', title: 'x', body: '' })
  const { comment } = addComment(f.s.db, { userId: f.alice.id, itemId: item.id, author: 'user', deviceId: f.askerDev.deviceId, body: 'talk to opal' })
  const ref = (at) => [{ kind: 'item_reply', ref: `item:${item.num}@${new Date(at).toISOString()}` }]
  await parkInviteAsk(f, { causes: ref(comment.created_at) })
  opened(f, 'room')
  f.s.db.prepare('DELETE FROM consent_decisions').run()
  f.s.db.prepare('DELETE FROM convo_agents').run()
  f.s.db.prepare("INSERT INTO item_comments(id, item_id, user_id, author, device_id, kind, body, meta, created_at) VALUES('ic_p', ?, ?, 'agent', 0, 'comment', 'hi', ?, 5000)").run(item.id, f.alice.id, JSON.stringify({ contributor: { name: 'bob', via: 'user' } }))
  await parkInviteAsk(f, { causes: ref(5000) })
  await waits(f, 'room')
})

test('a protected, user-only or private box keeps the Coordinator\'s own ask waiting, a member of the room included', async (t) => {
  for (const [name, set] of Object.entries({
    'user-only target': (f) => setDeviceConsentUserOnly(f.s.db, f.targetDev.deviceId, true),
    'protected target': (f) => f.s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(f.targetDev.deviceId),
    'user-only member': (f) => {
      upsertConversation(f.s.db, { id: 'croom', ownerUserId: f.alice.id, title: 'croom', agentDeviceId: f.coordDev.deviceId })
      join(f, 'croom', f.askerDev, 'ask', 'coord')
      setDeviceConsentUserOnly(f.s.db, f.askerDev.deviceId, true)
    },
  })) {
    const f = await fleet(t, opts)
    hub(f)
    const seq = await post(f, f.asker, 'hub', 'ask')
    set(f)
    await coordAsk(f, cite('hub', seq))
    await waits(f, 'croom', name)
  }
})

test('another user\'s session as the invitee is never opened by the setting', async (t) => {
  const f = await fleet(t, opts)
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const box = createAgent(f.s.db, bob.id, 'box-b')
  f.asker.send({ op: 'agent_invite', room_id: 'room', target_device_id: box.deviceId, justification: 'x', topic: 'y', from_convo_id: 'ask' })
  await settle(200)
  assert.deepEqual(decisions(f), [])
  assert.equal(getParticipant(f.s.db, 'room', box.deviceId)?.state ?? null, null)
})

test('a routine with an envelope keeps its limits for the Coordinator\'s own chat; one without sets none', async (t) => {
  for (const [envelope, ok] of [[null, true], [{ spawns_per_fire: 1, chats: true, boxes: null }, true], [{ spawns_per_fire: 1, chats: false, boxes: null }, false], [{ spawns_per_fire: 1, chats: true, boxes: ['elsewhere'] }, false]]) {
    const f = await fleet(t, opts)
    f.s.db.prepare("INSERT INTO routines(id, user_id, name, title, schedule, tz, prompt, enabled, origin, envelope, created_at, updated_at) VALUES('rt_1', ?, 'digest', 'd', '0 9 * * *', 'UTC', 'p', 1, 'user', ?, 1, 1)").run(f.alice.id, envelope ? JSON.stringify(envelope) : null)
    await coordAsk(f, [{ kind: 'routine', ref: 'routine:digest@2026-11-02T10:00:00.000Z' }])
    if (ok) opened(f, 'croom', JSON.stringify(envelope))
    else await waits(f, 'croom', JSON.stringify(envelope))
    // The same through a spawn the routine's turn had made.
    const g = await fleet(t, opts)
    g.s.db.prepare("INSERT INTO routines(id, user_id, name, title, schedule, tz, prompt, enabled, origin, envelope, created_at, updated_at) VALUES('rt_1', ?, 'digest', 'd', '0 9 * * *', 'UTC', 'p', 1, 'user', ?, 1, 1)").run(g.alice.id, envelope ? JSON.stringify(envelope) : null)
    g.s.db.prepare("INSERT INTO agent_spawn_requests(id, user_id, from_device_id, from_convo_id, target_device_id, workdir, task, state, causes, created_at) VALUES('sp1', ?, ?, 'coord', ?, '/w', 't', 'started', ?, 1)").run(g.alice.id, g.coordDev.deviceId, g.askerDev.deviceId, JSON.stringify([{ kind: 'routine', ref: 'routine:digest@2026-11-02T10:00:00.000Z' }]))
    await coordAsk(g, [{ kind: 'spawn_outcome', ref: 'spawn:sp1' }])
    if (ok) opened(g, 'croom', `spawn ${JSON.stringify(envelope)}`)
    else await waits(g, 'croom', `spawn ${JSON.stringify(envelope)}`)
  }
})

test('a routine\'s limits hold through room posts, as they are when the chat is asked for', async (t) => {
  const run = async (posted, now) => {
    const f = await fleet(t, opts)
    hub(f, 'one'); hub(f, 'two')
    f.s.db.prepare("INSERT INTO routines(id, user_id, name, title, schedule, tz, prompt, enabled, origin, envelope, created_at, updated_at) VALUES('rt_1', ?, 'digest', 'd', '0 9 * * *', 'UTC', 'p', 1, 'user', ?, 1, 1)").run(f.alice.id, JSON.stringify({ spawns_per_fire: 1, chats: posted, boxes: null }))
    const s1 = await post(f, f.coord, 'one', 'coord', [{ kind: 'routine', ref: 'routine:digest@2026-11-02T10:00:00.000Z' }])
    const s2 = await post(f, f.asker, 'two', 'ask', cite('one', s1))
    if (now === null) f.s.db.prepare('DELETE FROM routines').run()
    else f.s.db.prepare('UPDATE routines SET envelope=?').run(JSON.stringify({ spawns_per_fire: 1, chats: now, boxes: null }))
    await coordAsk(f, cite('two', s2))
    return f
  }
  opened(await run(true, true), 'croom')
  opened(await run(false, true), 'croom')
  await waits(await run(true, false), 'croom', 'narrowed since')
  await waits(await run(false, false), 'croom', 'never allowed')
  await waits(await run(true, null), 'croom', 'deleted since')
})

test('a session that left a room with another person still counts as reached by one', async (t) => {
  const f = await fleet(t, opts)
  upsertConversation(f.s.db, { id: 'theirs', ownerUserId: f.alice.id, title: 'theirs', agentDeviceId: f.coordDev.deviceId })
  join(f, 'theirs', f.askerDev, 'ask', 'coord')
  const bob = await createUser(f.s.db, 'bob', 'pw')
  join(f, 'theirs', createAgent(f.s.db, bob.id, 'box-b'), null, 'coord')
  leaveConvo(f.s.db, { convoId: 'theirs', agentDeviceId: f.askerDev.deviceId })
  await parkInviteAsk(f)
  await waits(f, 'room')
  // The same once its box is back in that room for another session.
  upsertConversation(f.s.db, { id: 'ask2', ownerUserId: f.alice.id, title: 'x', agentDeviceId: f.askerDev.deviceId })
  join(f, 'theirs', f.askerDev, 'ask2', 'coord')
  f.s.db.prepare("DELETE FROM convo_agents WHERE convo_id='room'").run()
  await parkInviteAsk(f)
  await waits(f, 'room', 'asked again for another session')
})

test('a post of unclear origin from a session in contact with a person counts as their words, one hop on', async (t) => {
  const f = await fleet(t, opts)
  hub(f)
  upsertConversation(f.s.db, { id: 'theirs', ownerUserId: f.alice.id, title: 'theirs', agentDeviceId: f.coordDev.deviceId })
  await personRoom(f, 'theirs')
  f.s.db.prepare("UPDATE person_rooms SET owner_convo_id='coord'").run()
  await post(f, f.coord, 'hub', 'coord')
  await post(f, f.asker, 'hub', 'ask')
  assert.deepEqual(f.s.db.prepare('SELECT from_convo_id AS c, own, person FROM room_post_lineage ORDER BY seq').all(), [{ c: 'coord', own: 0, person: 1 }, { c: 'ask', own: 0, person: 0 }])
  await parkInviteAsk(f)
  await waits(f, 'room')
})

test('a message whose record failed gets none from a retry, which may name other causes', async (t) => {
  const f = await fleet(t, opts)
  hub(f)
  f.s.db.exec("CREATE TRIGGER no_record BEFORE INSERT ON room_post_lineage BEGIN SELECT RAISE(ABORT, 'test failure'); END")
  const send = async () => {
    f.asker.send({ op: 'publish', convo_id: 'hub', type: 'text', payload: { body: 'x' }, from_convo_id: 'ask', idem_key: 'abcdefgh1234' })
    await settle(100)
  }
  const rows = () => f.s.db.prepare("SELECT own FROM room_post_lineage WHERE room_id='hub'").all()
  await send()
  assert.deepEqual(rows(), [])
  f.s.db.exec('DROP TRIGGER no_record')
  await send()
  assert.deepEqual(rows(), [])
  assert.equal(f.s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE convo_id='hub' AND type='text'").get().n, 1)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: 'room:hub#abcdefgh1234' }] })
  await waits(f, 'room')
})

test('a message cited by its key, as a session on the box that published it does, opens the chat', async (t) => {
  const f = await fleet(t, opts)
  hub(f)
  f.asker.send({ op: 'publish', convo_id: 'hub', type: 'text', payload: { body: 'x' }, from_convo_id: 'ask', idem_key: 'abcdefgh1234' })
  await settle(100)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: 'room:hub#abcdefgh1234' }] })
  opened(f, 'room')
})

test('the user\'s words to another session, or on its item, do not count for this one', async (t) => {
  const f = await fleet(t, opts)
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'coord', sender: 'user:alice', type: 'text', payload: { body: 'talk to opal' } })
  const { item } = createItem(f.s.db, { userId: f.alice.id, createdBy: 'agent', originDeviceId: f.coordDev.deviceId, originConvoId: 'coord', kind: 'task', title: 'x', body: '' })
  const { comment } = addComment(f.s.db, { userId: f.alice.id, itemId: item.id, author: 'user', deviceId: f.coordDev.deviceId, body: 'talk to opal' })
  const said = [{ kind: 'user_message', ref: `coord:${seq}` }]
  const replied = [{ kind: 'item_reply', ref: `item:${item.num}@${new Date(comment.created_at).toISOString()}` }]
  for (const [name, causes] of Object.entries({ said, replied })) {
    f.s.db.prepare("DELETE FROM convo_agents WHERE convo_id='room'").run()
    await parkInviteAsk(f, { causes })
    await waits(f, 'room', name)
  }
  await coordAsk(f, [...said, ...replied])
  opened(f, 'croom')
})

test('a person\'s words passed on count against a vague turn for 48 h, to the millisecond', async (t) => {
  const f = await fleet(t)
  hub(f)
  const posted = 1_800_000_000_000
  f.s.db.prepare("INSERT INTO room_post_lineage(room_id, seq, user_id, from_convo_id, own, person, created_at) VALUES('hub', 1, ?, 'coord', 0, 1, ?)").run(f.alice.id, posted)
  const own = (at) => traceAsk(f.s.db, { userId: f.alice.id, convoId: 'ask', causes: [{ kind: 'other' }], at }).own
  assert.equal(own(posted + 48 * 3_600_000), false)
  assert.equal(own(posted + 48 * 3_600_000 + 1), true)
})
