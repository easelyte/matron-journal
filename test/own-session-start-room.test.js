import test from 'node:test'
import assert from 'node:assert/strict'
import { getParticipant, inviteParticipant, answerInvite, leaveConvo, recordJoined } from '../src/participants.js'
import { upsertConversation } from '../src/journal.js'
import { createUser, createAgent } from '../src/auth.js'
import { setConsentEnabled } from '../src/consent.js'
import { fleet, parkInviteAsk, answer, settle } from './consent-fleet.js'

// MATRON_COORDINATOR_OWN_SESSION_CHATS=1 opens a chat between the user's own
// sessions, the Coordinator's own ask included, unless another person is or
// was in the room whose message started it (src/consent-own-ask.js
// startedByOwn). Asks go through the socket, answers through HTTP.

const opts = { ownSessionChats: true }
const setting = { cause_kind: 'setting', cause_ref: 'own_session_chats' }
const none = { cause_kind: null, cause_ref: null }
const decisions = (f) => f.s.db.prepare("SELECT cause_kind, cause_ref FROM consent_decisions WHERE kind='chat' ORDER BY id").all()

// The two askers: the Coordinator, and another session of the user's.
const ASKERS = {
  coordinator: { room: 'croom', from: 'coord', ws: (f) => f.coord, box: (f) => f.coordDev },
  session: { room: 'room', from: 'ask', ws: (f) => f.asker, box: (f) => f.askerDev },
}
const ask = (f, a, causes) => parkInviteAsk(f, { ws: a.ws(f), room: a.room, from: a.from, causes })
const state = (f, a) => getParticipant(f.s.db, a.room, f.targetDev.deviceId)?.state
const approve = (f, a) => answer(f, f.coordDev.token, { kind: 'chat', id: `${a.room}/${f.targetDev.deviceId}`, decision: 'approve', reason: 'own sessions' })
const opens = (f, a, msg) => {
  assert.equal(state(f, a), 'invited', msg)
  assert.deepEqual(decisions(f), [setting], msg)
}
// The ask waits for the user; the Coordinator's answer then follows the
// ordinary rules: not its own ask, but another session's, on no setting.
const waits = async (f, a, msg) => {
  await settle(50)
  assert.equal(state(f, a), 'awaiting_user', msg)
  assert.deepEqual(decisions(f), [], msg)
  const r = await approve(f, a)
  if (a === ASKERS.coordinator) {
    assert.equal(r.status, 403, msg)
    assert.equal(r.json.detail, 'own_ask_unverified', msg)
    assert.equal(state(f, a), 'awaiting_user', msg)
  } else {
    assert.equal(r.status, 200, msg)
    assert.deepEqual(decisions(f), [none], msg)
  }
}

const member = (f, room, dev, convo, by) => {
  inviteParticipant(f.s.db, { convoId: room, agentDeviceId: dev.deviceId, initiatorDeviceId: f.askerDev.deviceId, targetConvoId: convo, initiatorConvoId: by })
  answerInvite(f.s.db, { convoId: room, agentDeviceId: dev.deviceId, accept: true })
}
// `hub`: a room of both askers, where the message that starts the ask is.
const start = async (t, over = opts) => {
  const f = await fleet(t, over)
  upsertConversation(f.s.db, { id: 'croom', ownerUserId: f.alice.id, title: 'croom', agentDeviceId: f.coordDev.deviceId })
  upsertConversation(f.s.db, { id: 'hub', ownerUserId: f.alice.id, title: 'hub', agentDeviceId: f.askerDev.deviceId })
  member(f, 'hub', f.coordDev, 'coord', 'ask')
  return f
}
const cite = (ref) => [{ kind: 'room_message', ref }]
// A fresh fleet per asker and case; a case that sets nothing up is just causes.
const each = async (t, cases, check) => {
  for (const [who, a] of Object.entries(ASKERS)) {
    for (const [name, make] of Object.entries(cases)) {
      const f = await start(t)
      const causes = typeof make === 'function' ? (await make(f)) ?? cite('room:hub@5') : make
      await ask(f, a, causes)
      await check(f, a, `${who}: ${name}`)
    }
  }
}

test('a chat started by a message in a room of the user\'s own opens at once', async (t) => {
  await each(t, {
    'by seq': cite('room:hub@5'),
    'by span': cite('room:hub@5-9'),
    'by key': cite('room:hub#abcdefgh1234'),
    'the room alone': cite('room:hub'),
    'a room the Coordinator left since': (f) => { leaveConvo(f.s.db, { convoId: 'hub', agentDeviceId: f.coordDev.deviceId }) },
  }, opens)
})

test('a session a spawn brought into the starting room still counts once it has left', async (t) => {
  const f = await start(t)
  upsertConversation(f.s.db, { id: 'hub2', ownerUserId: f.alice.id, title: 'hub2', agentDeviceId: f.coordDev.deviceId })
  f.s.db.prepare("INSERT INTO agent_spawn_requests(id, user_id, from_device_id, from_convo_id, target_device_id, workdir, task, state, room_id, child_convo_id, created_at) VALUES('sp1', ?, ?, 'coord', ?, '/w', 't', 'started', 'hub2', 'ask', 1)").run(f.alice.id, f.coordDev.deviceId, f.askerDev.deviceId)
  recordJoined(f.s.db, { convoId: 'hub2', agentDeviceId: f.askerDev.deviceId, initiatorDeviceId: f.coordDev.deviceId, spawnId: 'sp1' })
  leaveConvo(f.s.db, { convoId: 'hub2', agentDeviceId: f.askerDev.deviceId })
  await ask(f, ASKERS.session, cite('room:hub2@5'))
  opens(f, ASKERS.session)
})

test('a message in the very room the chat is asked into counts as one there', async (t) => {
  for (const a of Object.values(ASKERS)) {
    const f = await start(t)
    await ask(f, a, cite(`room:${a.room}@5`))
    opens(f, a)
  }
})

test('the Coordinator may approve its own waiting ask over HTTP; with the setting off it may not', async (t) => {
  for (const on of [true, false]) {
    const f = await start(t, { ownSessionChats: on })
    const a = ASKERS.coordinator
    setConsentEnabled(f.s.db, f.alice.id, false)
    await ask(f, a, cite('room:hub@5'))
    setConsentEnabled(f.s.db, f.alice.id, true)
    if (!on) { await waits(f, a); continue }
    assert.equal(state(f, a), 'awaiting_user')
    assert.equal((await approve(f, a)).status, 200)
    opens(f, a)
  }
})

test('another person is or was in the starting room: the ask waits', async (t) => {
  const bob = (f) => createUser(f.s.db, 'bob', 'pw')
  const person = (st) => async (f) => { f.s.db.prepare("INSERT INTO person_rooms(id, owner_user_id, owner_room_id, owner_device_id, guest_user_id, state, created_at, updated_at) VALUES('pr_1', ?, 'hub', ?, ?, ?, 1, 1)").run(f.alice.id, f.askerDev.deviceId, (await bob(f)).id, st) }
  const fed = (st) => (f) => { f.s.db.prepare("INSERT INTO fed_rooms(id, user_id, role, contact_id, peer_host, peer_name, ref, room_id, state, created_at, updated_at) VALUES('fr_1', ?, 'owner', 'c1', 'peer.example', 'p', 'r1', 'hub', ?, 1, 1)").run(f.alice.id, st) }
  const box = (left) => async (f) => {
    const dev = createAgent(f.s.db, (await bob(f)).id, 'box-b')
    member(f, 'hub', dev, null, 'ask')
    if (left) leaveConvo(f.s.db, { convoId: 'hub', agentDeviceId: dev.deviceId })
  }
  await each(t, {
    'a person room': person('joined'),
    'a person room they left': person('left'),
    'a room across journals': fed('joined'),
    'a room across journals they left': fed('left'),
    'their box': box(false),
    'their box, gone since': box(true),
    'beside a room of the user\'s own': async (f) => {
      await person('joined')(f)
      upsertConversation(f.s.db, { id: 'clean', ownerUserId: f.alice.id, title: 'clean', agentDeviceId: f.askerDev.deviceId })
      member(f, 'clean', f.coordDev, 'coord', 'ask')
      return [...cite('room:clean@5'), ...cite('room:hub@5')]
    },
  }, waits)
})

test('a starting room that is not the user\'s, or that the session was never in: the ask waits', async (t) => {
  await each(t, {
    'another user\'s': async (f) => {
      const bob = await createUser(f.s.db, 'bob', 'pw')
      f.s.db.prepare("UPDATE conversations SET owner_user_id=? WHERE id='hub'").run(bob.id)
    },
    'no such room': cite('room:nowhere@5'),
    'never in it': (f) => {
      f.s.db.prepare("UPDATE convo_agents SET target_convo_id='x', initiator_convo_id='y' WHERE convo_id='hub'").run()
      f.s.db.prepare("DELETE FROM room_owner_convos WHERE room_id='hub'").run()
    },
  }, waits)
})

test('causes that cannot be read: the ask waits', async (t) => {
  await each(t, {
    'no ref': [{ kind: 'room_message' }],
    'not a room ref': cite('hub:5'),
    'a broken ref': cite('room:hub@x'),
    'a list cut short': [{ kind: 'other', ref: 'truncated' }],
  }, waits)
  for (const a of Object.values(ASKERS)) {
    const f = await start(t)
    setConsentEnabled(f.s.db, f.alice.id, false)
    await ask(f, a, cite('room:hub@5'))
    f.s.db.prepare("UPDATE convo_agents SET causes='[{]' WHERE convo_id=?").run(a.room)
    setConsentEnabled(f.s.db, f.alice.id, true)
    await waits(f, a, 'an unreadable list')
  }
})

test('any other cause, or none, opens the chat', async (t) => {
  await each(t, { other: [{ kind: 'other' }], reminder: [{ kind: 'reminder' }], 'a message of the user\'s elsewhere': [{ kind: 'user_message', ref: 'hub:5' }] }, opens)
  for (const a of Object.values(ASKERS)) {
    const f = await start(t)
    await ask(f, a, undefined)
    opens(f, a)
  }
})

test('a protected or private box that is only a member of the room: the ask waits', async (t) => {
  for (const [who, a] of Object.entries(ASKERS)) {
    for (const col of ['protected', 'private']) {
      const f = await start(t)
      const dev = createAgent(f.s.db, f.alice.id, 'box-3')
      upsertConversation(f.s.db, { id: 'third', ownerUserId: f.alice.id, title: 'third', agentDeviceId: dev.deviceId })
      member(f, a.room, dev, 'third', a.from)
      f.s.db.prepare(`UPDATE devices SET ${col}=1 WHERE id=?`).run(dev.deviceId)
      await ask(f, a, cite('room:hub@5')).catch(() => {})
      await settle(50)
      assert.equal(state(f, a), 'awaiting_user', `${who} ${col}`)
      assert.deepEqual(decisions(f), [], `${who} ${col}`)
    }
  }
})

test('another user\'s box as the invitee is never covered by the setting', async (t) => {
  for (const [who, a] of Object.entries(ASKERS)) {
    const f = await start(t)
    setConsentEnabled(f.s.db, f.alice.id, false)
    await ask(f, a, cite('room:hub@5'))
    setConsentEnabled(f.s.db, f.alice.id, true)
    const bob = await createUser(f.s.db, 'bob', 'pw')
    f.s.db.prepare('UPDATE devices SET user_id=? WHERE id=?').run(bob.id, f.targetDev.deviceId)
    await approve(f, a)
    assert.ok(!decisions(f).some((d) => d.cause_kind === 'setting'), who)
    if (a === ASKERS.coordinator) assert.equal(state(f, a), 'awaiting_user')
  }
})

test('a routine named as a cause keeps its envelope for the Coordinator\'s own ask, and only for that', async (t) => {
  const causes = [{ kind: 'routine', ref: 'routine:digest@2026-11-02T10:00:00.000Z' }]
  const add = (f, env) => f.s.db.prepare("INSERT INTO routines(id, user_id, name, title, schedule, tz, prompt, enabled, origin, envelope, created_at, updated_at) VALUES('rt_1', ?, 'digest', 'd', '0 9 * * *', 'UTC', 'p', 1, 'user', ?, 1, 1)").run(f.alice.id, env && JSON.stringify({ spawns_per_fire: 1, ...env }))
  const cases = [[null, true], [{ chats: true, boxes: null }, true], [{ chats: true, boxes: ['opal'] }, true], [{ chats: false, boxes: null }, false], [{ chats: true, boxes: ['elsewhere'] }, false]]
  for (const [env, ok] of cases) {
    const f = await start(t)
    add(f, env)
    await ask(f, ASKERS.coordinator, causes)
    await settle(50)
    assert.equal(state(f, ASKERS.coordinator), ok ? 'invited' : 'awaiting_user', JSON.stringify(env))
  }
  const gone = await start(t)
  await ask(gone, ASKERS.coordinator, causes)
  await settle(50)
  assert.equal(state(gone, ASKERS.coordinator), 'awaiting_user', 'no such routine')
  const other = await start(t)
  add(other, { chats: false, boxes: null })
  await ask(other, ASKERS.session, causes)
  opens(other, ASKERS.session)
})
