import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { ensurePeopleConvo } from '../src/people-convo.js'
import { TRUSTED_SHARES_HOURLY_CAP } from '../src/federation-trust-rooms.js'
import { setDeviceProtected } from '../src/db.js'
import { parseTrustRooms } from '../src/federation-trust-rooms.js'
import { makeWsClient } from './helpers.js'
import { TRUSTED_SHARES_SQL } from '../src/sharing-http.js'
import { world, post, grantOf, incoming } from './federation-world.js'

// MATRON_TRUSTED_PEOPLE: for a listed pair, rooms open with nothing left for
// the user to read, and her agents' mission and session shares go out
// without her tap. alice is on a.example, bob on b.example.
const BOTH = { 'a.example': 'alice:bob@b.example', 'b.example': 'bob:alice@a.example' }

async function setup(t, trustedPeople, { trustRooms = {}, coordinator = true } = {}) {
  const w = await world(t, { trustedPeople, trustRooms })
  const aliceChat = createAgent(w.a.db, w.users.alice.id, 'alice-chat')
  const bobBox = createAgent(w.b.db, w.users.bob.id, 'bob-box')
  upsertConversation(w.a.db, { id: 'room', ownerUserId: w.users.alice.id, title: 'Cover chat', agentDeviceId: aliceChat.deviceId })
  upsertConversation(w.b.db, { id: 'bobwork', ownerUserId: w.users.bob.id, title: 'Bob Q3', agentDeviceId: bobBox.deviceId })
  w.aliceBoxId = w.a.db.prepare("SELECT id FROM devices WHERE name='alice-box'").get().id
  if (coordinator) {
    const coord = createAgent(w.b.db, w.users.bob.id, 'bob-coord')
    upsertConversation(w.b.db, { id: 'bobcoord', ownerUserId: w.users.bob.id, title: 'Coordinator', agentDeviceId: coord.deviceId })
    assert.equal((await w.phones.bob('/coordinator', { method: 'PUT', body: { convo_id: 'bobcoord' } })).status, 200)
    w.coordId = coord.deviceId
    w.coordWs = await makeWsClient(w.b.base, { token: coord.token, cursor: null })
  }
  w.ws = { alice: await makeWsClient(w.a.base, { token: aliceChat.token, cursor: null }) }
  t.after(() => { for (const s of [w.ws.alice, w.coordWs]) { try { s?.close() } catch { /* closed */ } } })
  for (const s of [w.ws.alice, w.coordWs]) if (s) await s.waitFor((f) => f.op === 'hello_ok')
  return w
}
const tick = () => new Promise((r) => setTimeout(r, 50))
const half = (s) => s.db.prepare('SELECT * FROM fed_rooms ORDER BY created_at DESC LIMIT 1').get()
const consentItems = (s, userId) => s.db.prepare('SELECT consent, state FROM items WHERE user_id=? AND consent IS NOT NULL').all(userId)
const cards = (s, userId) => s.db.prepare("SELECT json_extract(payload, '$.kind') AS kind FROM events WHERE user_id=? AND type='permission_request'").all(userId).map((r) => r.kind)
const people = (s, userId) => s.db.prepare("SELECT json_extract(payload, '$.event') AS e, json_type(payload, '$.silent') AS silent FROM events WHERE user_id=? AND type='people' ORDER BY seq").all(userId)
const ask = async (w) => {
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes', from_convo_id: 'room' })
  const d = await w.ws.alice.waitFor((f) => (f.kind === 'invite' && f.event === 'delivered') || (f.op === 'error' && f.ref === 'agent_invite'))
  assert.equal(d.event, 'delivered', JSON.stringify(d))
  await tick()
  await w.settle()
}
const shareAsk = (w, level = 'read') => w.aliceBox(`/missions/${w.mission.id}/shares`, post({ contact: 'bob@b.example', level, convo_id: 'work' }))

test('parseTrustRooms names the variable it was given in its log line', () => {
  const lines = []
  assert.deepEqual(parseTrustRooms('nocolon@b.example', { error: (m) => lines.push(m) }, 'MATRON_TRUSTED_PEOPLE'), [])
  assert.match(lines[0], /MATRON_TRUSTED_PEOPLE/)
})

test('rooms: both sides list each other, the room opens and neither user gets a card, an item or a loud line', async (t) => {
  const w = await setup(t, BOTH)
  await ask(w)
  const req = await w.coordWs.waitFor((f) => f.kind === 'invite' && f.event === 'request')
  assert.equal(req.target_convo_id, 'bobcoord')
  w.coordWs.send({ op: 'agent_invite_answer', room_id: req.room_id, accept: true })
  await tick()
  await w.settle()
  assert.deepEqual([half(w.a).state, half(w.b).state], ['joined', 'joined'])
  assert.ok(half(w.a).auto_at > 0 && half(w.b).auto_at > 0)
  assert.equal(half(w.a).item_id, null)
  assert.equal(half(w.b).item_id, null)
  assert.deepEqual(consentItems(w.a, w.users.alice.id), [])
  assert.deepEqual(consentItems(w.b, w.users.bob.id), [])
  assert.deepEqual(cards(w.a, w.users.alice.id), [])
  assert.deepEqual(cards(w.b, w.users.bob.id), [])
  // The audit record is kept, every line silent.
  const a = people(w.a, w.users.alice.id).filter((r) => r.e.startsWith('room.'))
  const b = people(w.b, w.users.bob.id).filter((r) => r.e.startsWith('room.'))
  assert.ok(a.some((r) => r.e === 'room.auto_opened'))
  assert.ok(b.some((r) => r.e === 'room.auto_accepted') && b.some((r) => r.e === 'room.received'))
  assert.ok([...a, ...b].every((r) => r.silent === 'true'), JSON.stringify([...a, ...b]))
  // Ending it is as before.
  const link = (await w.phones.bob('/person-rooms')).json.person_rooms[0]
  assert.equal((await w.phones.bob(`/person-rooms/${link.id}`, { method: 'DELETE' })).status, 200)
  await w.settle()
  assert.deepEqual([half(w.a).state, half(w.b).state], ['left', 'left'])
})

test('rooms: MATRON_FEDERATION_TRUST_ROOMS alone is unchanged, its cards are filed and closed', async (t) => {
  const w = await setup(t, {}, { trustRooms: BOTH })
  await ask(w)
  assert.ok(half(w.a).item_id)
  assert.ok(half(w.b).item_id)
  assert.ok(cards(w.a, w.users.alice.id).includes('person_room'))
  assert.equal(people(w.a, w.users.alice.id).some((r) => r.silent === 'true'), false)
})

test('rooms: only the owner lists the guest, the guest still gets the normal card', async (t) => {
  const w = await setup(t, { 'a.example': 'alice:bob@b.example' })
  await ask(w)
  assert.equal(half(w.a).state, 'awaiting_guest')
  assert.deepEqual(consentItems(w.a, w.users.alice.id), [])
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.deepEqual(consentItems(w.b, w.users.bob.id).map((i) => i.state), ['open'])
})

test('rooms: a protected Coordinator box on the guest side refuses the accept, and the card follows', async (t) => {
  const w = await setup(t, BOTH)
  setDeviceProtected(w.b.db, w.coordId, true)
  await ask(w)
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.equal(half(w.b).auto_at, null)
  assert.deepEqual(consentItems(w.b, w.users.bob.id).map((i) => i.state), ['open'])
  assert.deepEqual(cards(w.b, w.users.bob.id), ['person_room'])
})

test('rooms: a panic-locked owner gets no automatic send', async (t) => {
  const w = await setup(t, BOTH)
  w.a.db.prepare('INSERT INTO panic_locks(user_id, since) VALUES(?,?)').run(w.users.alice.id, Date.now())
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes', from_convo_id: 'room' })
  await tick()
  await w.settle()
  assert.equal(w.a.db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE auto_at IS NOT NULL OR state IN ('awaiting_guest','invited','joined')").get().n, 0)
  assert.equal(w.b.db.prepare('SELECT COUNT(*) AS n FROM fed_rooms').get().n, 0)
})

for (const level of ['read', 'contribute']) {
  test(`mission share (${level}): her agent's share with a trusted person goes out with no card or item`, async (t) => {
    const w = await setup(t, BOTH)
    const r = await shareAsk(w, level)
    assert.equal(r.status, 201, JSON.stringify(r.json))
    assert.equal(r.json.pending, 'peer')
    await w.settle()
    const g = grantOf(w.a, r.json.grant.id)
    assert.equal(g.state, 'pending')
    assert.equal(g.level, level)
    assert.equal(g.owner_item_id, null)
    assert.deepEqual(consentItems(w.a, w.users.alice.id), [])
    assert.deepEqual(cards(w.a, w.users.alice.id), [])
    const offered = people(w.a, w.users.alice.id).filter((x) => x.e === 'grant.offered')
    assert.deepEqual(offered, [{ e: 'grant.offered', silent: 'true' }])
    // Bob's journal has the offer; his own accept is his journal's business.
    assert.equal(incoming(w.b).length, 1)
  })
}

test('mission share: a contact not on the list still parks for her Approve', async (t) => {
  const w = await setup(t, { 'a.example': 'alice:carol@b.example' })
  const r = await shareAsk(w)
  assert.equal(r.status, 202)
  assert.equal(grantOf(w.a, r.json.grant.id).state, 'awaiting_owner')
  assert.deepEqual(consentItems(w.a, w.users.alice.id).map((i) => i.consent), ['share'])
  assert.ok(cards(w.a, w.users.alice.id).includes('mission_share'))
})

test('mission share: MATRON_FEDERATION_TRUST_ROOMS alone does not skip the share card', async (t) => {
  const w = await setup(t, {}, { trustRooms: BOTH })
  const r = await shareAsk(w)
  assert.equal(r.status, 202)
  assert.equal(grantOf(w.a, r.json.grant.id).state, 'awaiting_owner')
})

for (const [name, mark] of [
  ['protected', (w) => setDeviceProtected(w.a.db, w.aliceBoxId, true)],
  ['user-only', (w) => w.a.db.prepare('UPDATE devices SET consent_user_only=1 WHERE id=?').run(w.aliceBoxId)],
  ['panic-locked account', (w) => w.a.db.prepare('INSERT INTO panic_locks(user_id, since) VALUES(?,?)').run(w.users.alice.id, Date.now())],
]) {
  test(`mission share: from a ${name} box or account, the card stays`, async (t) => {
    const w = await setup(t, BOTH)
    mark(w)
    const r = await shareAsk(w)
    if (r.status === 202) {
      assert.equal(grantOf(w.a, r.json.grant.id).state, 'awaiting_owner')
    } else {
      // A locked account may refuse the ask outright; nothing is sent either way.
      assert.notEqual(r.status, 201)
    }
    await w.settle()
    assert.equal(incoming(w.b).length, 0)
  })
}

test('mission share: a contact whose key changed is not trusted', async (t) => {
  const w = await setup(t, BOTH)
  w.a.db.prepare("UPDATE fed_peers SET state='key_changed'").run()
  const r = await shareAsk(w)
  assert.notEqual(r.status, 201)
  await w.settle()
  assert.equal(incoming(w.b).length, 0)
})

test('session share: her agent shares a session with a trusted person with no card', async (t) => {
  const w = await setup(t, BOTH)
  const r = await w.aliceBox('/session-shares', post({ convo_id: 'work', contact: 'bob@b.example' }))
  assert.equal(r.status, 201, JSON.stringify(r.json))
  await w.settle()
  assert.equal(w.a.db.prepare('SELECT state FROM session_shares').get().state, 'active')
  assert.deepEqual(consentItems(w.a, w.users.alice.id), [])
  assert.deepEqual(cards(w.a, w.users.alice.id), [])
  assert.deepEqual(people(w.a, w.users.alice.id).filter((x) => x.e === 'session.shared'), [{ e: 'session.shared', silent: 'true' }])
  assert.equal(w.b.db.prepare("SELECT COUNT(*) AS n FROM fed_sessions_in WHERE state='active'").get().n, 1)
})

test('session share: a contact not on the list still parks for her Approve', async (t) => {
  const w = await setup(t, {})
  const r = await w.aliceBox('/session-shares', post({ convo_id: 'work', contact: 'bob@b.example' }))
  assert.equal(r.status, 202)
  assert.deepEqual(consentItems(w.a, w.users.alice.id).map((i) => i.consent), ['session'])
})

// `n` earlier shares sent to bob without alice's tap, `ageMs` ago, as the
// silent audit lines that count them.
const fillShares = (w, { n = TRUSTED_SHARES_HOURLY_CAP, ageMs = 0 } = {}) => {
  const userId = w.users.alice.id
  const contactId = w.a.db.prepare('SELECT id FROM contacts WHERE user_id=?').get(userId).id
  const { id: convoId } = ensurePeopleConvo(w.a.db, userId)
  for (let i = 0; i < n; i++) {
    const r = append(w.a.db, { userId, convoId, sender: 'journal', type: 'people', payload: { event: 'grant.offered', summary: 'earlier', contact_id: contactId, silent: true, auto: 'trusted_person' } })
    w.a.db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - ageMs, userId, r.seq)
  }
}

test('cap: over the hourly cap of automatic shares, mission and session shares park for her Approve again', async (t) => {
  const w = await setup(t, BOTH)
  fillShares(w)
  const r = await shareAsk(w)
  assert.equal(r.status, 202, JSON.stringify(r.json))
  assert.equal(grantOf(w.a, r.json.grant.id).state, 'awaiting_owner')
  const s = await w.aliceBox('/session-shares', post({ convo_id: 'work', contact: 'bob@b.example' }))
  assert.equal(s.status, 202)
  assert.deepEqual(consentItems(w.a, w.users.alice.id).map((i) => i.consent).sort(), ['session', 'share'])
  await w.settle()
  assert.equal(incoming(w.b).length, 0)
})

test('cap: the count reads only the People conversation, not every event the user has', async (t) => {
  const w = await setup(t, BOTH, { coordinator: false })
  const plan = w.a.db.prepare(`EXPLAIN QUERY PLAN ${TRUSTED_SHARES_SQL}`).all(1, 'people', 0, 'x').map((r) => r.detail)
  assert.equal(plan.length, 2, plan.join('; '))
  assert.match(plan[0], /^SEARCH c USING .*owner_user_id=\? AND system=\?/)
  assert.match(plan[1], /^SEARCH e USING INDEX idx_events_convo \(convo_id=\?\)/)
})

test('cap: one under the cap still goes out, and shares older than an hour do not count', async (t) => {
  const w = await setup(t, BOTH)
  fillShares(w, { n: TRUSTED_SHARES_HOURLY_CAP - 1 })
  fillShares(w, { n: TRUSTED_SHARES_HOURLY_CAP, ageMs: 61 * 60 * 1000 })
  const r = await shareAsk(w)
  assert.equal(r.status, 201, JSON.stringify(r.json))
  // That one counts: the next ask is over the cap.
  const s = await w.aliceBox('/session-shares', post({ convo_id: 'work', contact: 'bob@b.example' }))
  assert.equal(s.status, 202)
})
