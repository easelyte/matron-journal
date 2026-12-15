import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { setDeviceProtected } from '../src/db.js'
import { parseTrustRooms, isTrustedRoomContact, TRUST_ROOMS_HOURLY_CAP } from '../src/federation-trust-rooms.js'
import { makeRoomFederation } from '../src/federation-rooms.js'
import { makeWsClient } from './helpers.js'
import { world, post } from './federation-world.js'

// MATRON_FEDERATION_TRUST_ROOMS: rooms with listed contacts open without the
// owner's Send and the guest's Accept. alice is on a.example, bob on b.example.
const BOTH = { 'a.example': 'alice:bob@b.example', 'b.example': 'bob:alice@a.example' }

async function setup(t, trustRooms, { coordinator = true } = {}) {
  const w = await world(t, { trustRooms })
  const aliceBox = createAgent(w.a.db, w.users.alice.id, 'alice-chat')
  const bobBox = createAgent(w.b.db, w.users.bob.id, 'bob-box')
  upsertConversation(w.a.db, { id: 'room', ownerUserId: w.users.alice.id, title: 'Cover chat', agentDeviceId: aliceBox.deviceId })
  upsertConversation(w.b.db, { id: 'bobwork', ownerUserId: w.users.bob.id, title: 'Bob Q3', agentDeviceId: bobBox.deviceId })
  w.bobBoxId = bobBox.deviceId
  if (coordinator) {
    const coord = createAgent(w.b.db, w.users.bob.id, 'bob-coord')
    upsertConversation(w.b.db, { id: 'bobcoord', ownerUserId: w.users.bob.id, title: 'Coordinator', agentDeviceId: coord.deviceId })
    assert.equal((await w.phones.bob('/coordinator', { method: 'PUT', body: { convo_id: 'bobcoord' } })).status, 200)
    w.coordId = coord.deviceId
    w.coordWs = await makeWsClient(w.b.base, { token: coord.token, cursor: null })
  }
  w.ws = {
    alice: await makeWsClient(w.a.base, { token: aliceBox.token, cursor: null }),
    bob: await makeWsClient(w.b.base, { token: bobBox.token, cursor: null }),
  }
  t.after(() => { for (const s of [...Object.values(w.ws), w.coordWs]) { try { s?.close() } catch { /* closed */ } } })
  for (const s of [...Object.values(w.ws), w.coordWs]) if (s) await s.waitFor((f) => f.op === 'hello_ok')
  return w
}
const tick = () => new Promise((r) => setTimeout(r, 50))
const roomItem = async (phone) => (await phone('/items?label=consent')).json.items.find((i) => i.consent === 'room' && i.state === 'open')
const half = (s) => s.db.prepare('SELECT * FROM fed_rooms ORDER BY created_at DESC LIMIT 1').get()
const comments = (s, itemId) => s.db.prepare('SELECT body, author FROM item_comments WHERE item_id=? ORDER BY rowid').all(itemId)
const ask = async (w, extra = {}) => {
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes', from_convo_id: 'room', ...extra })
  const d = await w.ws.alice.waitFor((f) => (f.kind === 'invite' && f.event === 'delivered') || (f.op === 'error' && f.ref === 'agent_invite'))
  assert.equal(d.event, 'delivered', JSON.stringify(d))
  await tick()
  await w.settle()
}
// `n` earlier automatic rooms with this contact, `ageMs` ago. created_at is
// old so half() (newest first) still finds the real room.
const fillCap = (s, role, contactId, userId, { n = TRUST_ROOMS_HOURLY_CAP, ageMs = 0 } = {}) => {
  for (let i = 0; i < n; i++) {
    s.db.prepare(`INSERT INTO fed_rooms(id, user_id, role, contact_id, peer_host, peer_name, ref, state, created_at, updated_at, auto_at)
      VALUES(?,?,?,?,?,?,?,'left',1,1,?)`).run(`fr_fill${i}`, userId, role, contactId, role === 'owner' ? 'b.example' : 'a.example', role === 'owner' ? 'bob' : 'alice', `fill${i}`, Date.now() - ageMs)
  }
}
const contactIdOf = (s) => s.db.prepare('SELECT id FROM contacts').get().id
const autoRows = (s) => s.db.prepare('SELECT COUNT(*) AS n FROM fed_rooms WHERE auto_at IS NOT NULL AND ref NOT LIKE ?').get('fill%').n
const lock = (s, userId) => s.db.prepare('INSERT INTO panic_locks(user_id, since) VALUES(?,?)').run(userId, Date.now())

test('parseTrustRooms keeps well-formed entries, lowercases hosts, and logs the malformed ones', () => {
  const lines = []
  const log = { error: (m) => lines.push(m) }
  const got = parseTrustRooms(' alice:bob@B.Example , alice:bob@b.example, carol:dave@c.example:8443, nocolon@b.example, :bob@b.example, alice:@b.example, alice:bob@, alice:bob@bad host, a:b:c@d.example,, ', log)
  assert.deepEqual(got, [
    { user: 'alice', peerUser: 'bob', peerHost: 'b.example' },
    { user: 'carol', peerUser: 'dave', peerHost: 'c.example:8443' },
  ])
  assert.equal(lines.length, 6)
  assert.deepEqual(parseTrustRooms(undefined, log), [])
  assert.deepEqual(parseTrustRooms('   ', log), [])
  assert.equal(isTrustedRoomContact(got, 'alice', 'bob', 'B.EXAMPLE'), true)
  assert.equal(isTrustedRoomContact(got, 'alice', 'dave', 'b.example'), false)
})

test('owner and guest both trust: no taps, the room opens in the Coordinator and the cards close with a plain note', async (t) => {
  const w = await setup(t, BOTH)
  await ask(w)
  const req = await w.coordWs.waitFor((f) => f.kind === 'invite' && f.event === 'request')
  assert.equal(req.target_convo_id, 'bobcoord')
  w.coordWs.send({ op: 'agent_invite_answer', room_id: req.room_id, accept: true })
  await tick()
  await w.settle()
  assert.deepEqual([half(w.a).state, half(w.b).state], ['joined', 'joined'])
  assert.equal(await roomItem(w.phones.alice), undefined)
  assert.equal(await roomItem(w.phones.bob), undefined)
  const a = half(w.a)
  const b = half(w.b)
  assert.ok(a.auto_at > 0 && b.auto_at > 0)
  assert.equal(comments(w.a, a.item_id).at(-1).body, 'Opened automatically, because you trust bob@b.example for chats.')
  assert.equal(comments(w.b, b.item_id).at(-1).body, 'Opened automatically, because you trust alice@a.example for chats.')
  const ev = (s, userId) => s.db.prepare("SELECT json_extract(payload, '$.event') AS e FROM events WHERE user_id=? AND type='people'").all(userId).map((r) => r.e)
  assert.ok(ev(w.a, w.users.alice.id).includes('room.auto_opened'))
  assert.ok(ev(w.b, w.users.bob.id).includes('room.auto_accepted'))
  // Removing the contact still ends it.
  const link = (await w.phones.bob('/person-rooms')).json.person_rooms[0]
  assert.equal((await w.phones.bob(`/person-rooms/${link.id}`, { method: 'DELETE' })).status, 200)
  await w.settle()
  assert.deepEqual([half(w.a).state, half(w.b).state], ['left', 'left'])
})

test('only the owner trusts: the owner needs no Send, the guest still gets the normal card', async (t) => {
  const w = await setup(t, { 'a.example': 'alice:bob@b.example' })
  await ask(w)
  assert.equal(await roomItem(w.phones.alice), undefined)
  assert.equal(half(w.a).state, 'awaiting_guest')
  assert.equal(half(w.b).auto_at, null)
  const card = await roomItem(w.phones.bob)
  assert.deepEqual(card.actions, ['New session', 'My Coordinator', 'Pick a session', 'Decline'])
})

test('only the guest trusts, onto a shared session: the owner taps Send, then it opens without Accept', async (t) => {
  const w = await setup(t, { 'b.example': 'bob:alice@a.example' })
  const s = await w.phones.bob('/session-shares', post({ convo_id: 'bobwork', contact: 'alice@a.example' }))
  assert.equal(s.status, 201, JSON.stringify(s.json))
  await w.settle()
  const id = w.a.db.prepare("SELECT id FROM fed_sessions_in WHERE state='active'").get().id
  await ask(w, { target_convo_id: id })
  const own = await roomItem(w.phones.alice)
  assert.deepEqual(own.actions, ['Send', 'Cancel'])
  assert.equal((await w.phones.alice(`/items/${own.id}/comments`, post({ action: 'Send' }))).status, 200)
  await w.settle()
  const req = await w.ws.bob.waitFor((f) => f.kind === 'invite' && f.event === 'request')
  assert.equal(req.target_convo_id, 'bobwork')
  assert.equal(await roomItem(w.phones.bob), undefined)
  assert.equal(comments(w.b, half(w.b).item_id).at(-1).body, 'Opened automatically, because you trust alice@a.example for chats.')
})

test('no matching entry: both cards, as before', async (t) => {
  const w = await setup(t, { 'a.example': 'alice:carol@b.example,carol:bob@b.example', 'b.example': 'bob:alice@c.example' })
  await ask(w)
  assert.deepEqual((await roomItem(w.phones.alice)).actions, ['Send', 'Cancel'])
  assert.equal(half(w.a).state, 'awaiting_owner')
  assert.equal(half(w.a).auto_at, null)
})

test('a protected box on the guest side: the accept is refused and the normal card stays', async (t) => {
  const w = await setup(t, BOTH)
  setDeviceProtected(w.b.db, w.coordId, true)
  await ask(w)
  assert.equal(half(w.a).state, 'awaiting_guest')
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.equal(half(w.b).auto_at, null)
  assert.ok(await roomItem(w.phones.bob))
  await tick()
  assert.equal(w.coordWs.frames.some((f) => f.kind === 'invite'), false)
})

test('over the hourly cap per contact: the normal cards, on both sides', async (t) => {
  const w = await setup(t, BOTH)
  fillCap(w.a, 'owner', contactIdOf(w.a), w.users.alice.id)
  fillCap(w.b, 'guest', contactIdOf(w.b), w.users.bob.id)
  await ask(w)
  assert.deepEqual((await roomItem(w.phones.alice)).actions, ['Send', 'Cancel'])
  assert.equal(half(w.a).state, 'awaiting_owner')
  assert.equal(autoRows(w.a), 0)
})

test('over the cap on the guest side only: the owner taps nothing, the guest still gets the card', async (t) => {
  const w = await setup(t, BOTH)
  fillCap(w.b, 'guest', contactIdOf(w.b), w.users.bob.id)
  await ask(w)
  assert.equal(await roomItem(w.phones.alice), undefined)
  assert.equal(half(w.a).state, 'awaiting_guest')
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.equal(autoRows(w.b), 0)
  assert.ok(await roomItem(w.phones.bob))
  assert.equal(w.coordWs.frames.some((f) => f.kind === 'invite'), false)
})

test('the cap counts the last hour only: rooms opened longer ago do not count', async (t) => {
  const w = await setup(t, BOTH)
  fillCap(w.b, 'guest', contactIdOf(w.b), w.users.bob.id, { ageMs: 61 * 60 * 1000 })
  await ask(w)
  assert.equal(half(w.b).state, 'invited')
  assert.ok(half(w.b).auto_at > 0)
})

test('a panic-locked guest account: no automatic accept, the card stays', async (t) => {
  const w = await setup(t, BOTH)
  lock(w.b, w.users.bob.id)
  await ask(w)
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.equal(autoRows(w.b), 0)
  assert.equal(w.coordWs.frames.some((f) => f.kind === 'invite'), false)
})

test('a panic-locked owner account: the Send card stays and nothing is approved', async (t) => {
  const w = await setup(t, BOTH)
  lock(w.a, w.users.alice.id)
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes', from_convo_id: 'room' })
  await tick()
  await w.settle()
  // Either the locked account's ask is refused outright, or its card waits for a tap.
  assert.equal(autoRows(w.a), 0)
  assert.equal(w.a.db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE state IN ('awaiting_guest','invited','joined')").get().n, 0)
  assert.equal(w.b.db.prepare('SELECT COUNT(*) AS n FROM fed_rooms').get().n, 0)
})

for (const [name, breakContact] of [
  ['removed', (s) => s.db.prepare("UPDATE contacts SET state='removed'").run()],
  ['blocked', (s) => s.db.prepare("UPDATE contacts SET state='blocked'").run()],
  ['key changed', (s) => s.db.prepare("UPDATE fed_peers SET state='key_changed'").run()],
]) {
  test(`a ${name} contact on the owner's journal is not live: nothing opens automatically`, async (t) => {
    const w = await setup(t, BOTH)
    breakContact(w.a)
    w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes', from_convo_id: 'room' })
    const f = await w.ws.alice.waitFor((m) => (m.kind === 'invite' && m.event === 'delivered') || (m.op === 'error' && m.ref === 'agent_invite'))
    assert.equal(f.op, 'error')
    await w.settle()
    assert.equal(autoRows(w.a), 0)
    assert.equal(w.b.db.prepare('SELECT COUNT(*) AS n FROM fed_rooms').get().n, 0)
  })

  test(`a ${name} contact on the guest's journal is not live: no automatic accept`, async (t) => {
    const w = await setup(t, BOTH)
    breakContact(w.b)
    w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes', from_convo_id: 'room' })
    await tick()
    await w.settle()
    assert.equal(autoRows(w.b), 0)
    assert.equal(w.b.db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE state IN ('invited','joined')").get().n, 0)
    assert.equal(w.coordWs.frames.some((m) => m.kind === 'invite'), false)
  })
}

test('no Coordinator on the guest side: the card stays and nothing is spawned', async (t) => {
  const w = await setup(t, BOTH, { coordinator: false })
  await ask(w)
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.equal(autoRows(w.b), 0)
  assert.ok(await roomItem(w.phones.bob))
  assert.equal(w.b.db.prepare("SELECT COUNT(*) AS n FROM fed_rooms WHERE state='starting' OR spawn_id IS NOT NULL").get().n, 0)
  assert.equal(w.ws.bob.frames.some((f) => f.kind === 'rpc' || f.kind === 'invite'), false)
})

test('a name that differs only in case is not trusted', async (t) => {
  const w = await setup(t, { 'a.example': 'Alice:bob@b.example', 'b.example': 'bob:Alice@a.example' })
  await ask(w)
  assert.deepEqual((await roomItem(w.phones.alice)).actions, ['Send', 'Cancel'])
  assert.equal(half(w.a).state, 'awaiting_owner')
  assert.equal(autoRows(w.a) + autoRows(w.b), 0)
})

// The sweep at boot: rooms that were waiting for a tap before the contact was
// listed. A second instance on the same database stands for the journal after
// it comes up with the list set.
const withTrust = (s, entry) => makeRoomFederation({
  db: s.db, hub: s.hub, pushPipeline: s.pushPipeline, federation: s.federation, trustRooms: parseTrustRooms(entry, { error() {} }), log: { log() {}, error() {}, warn() {} },
})
async function waitingGuest(w) {
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes', from_convo_id: 'room' })
  await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'delivered')
  await tick()
  const own = await roomItem(w.phones.alice)
  assert.equal((await w.phones.alice(`/items/${own.id}/comments`, post({ action: 'Send' }))).status, 200)
  await w.settle()
  assert.equal(half(w.b).state, 'awaiting_guest')
}

test('sweep: a waiting invite from a contact trusted since is accepted at boot', async (t) => {
  const w = await setup(t, {})
  await waitingGuest(w)
  assert.equal(withTrust(w.b, 'bob:alice@a.example').sweepTrusted(), 1)
  assert.equal(half(w.b).state, 'invited')
  const req = await w.coordWs.waitFor((f) => f.kind === 'invite' && f.event === 'request')
  assert.equal(req.target_convo_id, 'bobcoord')
  assert.equal(await roomItem(w.phones.bob), undefined)
  assert.equal(comments(w.b, half(w.b).item_id).at(-1).body, 'Opened automatically, because you trust alice@a.example for chats.')
})

test('sweep: a waiting ask from a contact trusted since is approved at boot', async (t) => {
  const w = await setup(t, {})
  w.ws.alice.send({ op: 'agent_invite', room_id: 'room', target_person: 'bob@b.example', topic: 'Cover editor', justification: 'Compare notes', from_convo_id: 'room' })
  await w.ws.alice.waitFor((f) => f.kind === 'invite' && f.event === 'delivered')
  assert.equal(half(w.a).state, 'awaiting_owner')
  assert.equal(withTrust(w.a, 'alice:bob@b.example').sweepTrusted(), 1)
  assert.equal(half(w.a).state, 'awaiting_guest')
  assert.equal(await roomItem(w.phones.alice), undefined)
})

test('sweep: an invite from a contact not on the list stays, and an empty list sweeps nothing', async (t) => {
  const w = await setup(t, {})
  await waitingGuest(w)
  assert.equal(withTrust(w.b, 'bob:carol@a.example').sweepTrusted(), 0)
  assert.equal(withTrust(w.b, '').sweepTrusted(), 0)
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.ok(await roomItem(w.phones.bob))
})

test('sweep: a panic-locked user is skipped, and an expired invite is not answered', async (t) => {
  const w = await setup(t, {})
  await waitingGuest(w)
  lock(w.b, w.users.bob.id)
  assert.equal(withTrust(w.b, 'bob:alice@a.example').sweepTrusted(), 0)
  assert.equal(half(w.b).state, 'awaiting_guest')
  assert.equal(autoRows(w.b), 0)
  w.b.db.prepare('DELETE FROM panic_locks').run()
  w.b.db.prepare('UPDATE fed_rooms SET updated_at=1 WHERE id=?').run(half(w.b).id)
  assert.equal(withTrust(w.b, 'bob:alice@a.example').sweepTrusted(), 0)
  assert.equal(half(w.b).state, 'awaiting_guest')
})
