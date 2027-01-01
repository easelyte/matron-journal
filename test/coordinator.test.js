import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { getCoordinatorConvoId, setCoordinatorConvoId, coordinatorFor } from '../src/coordinator.js'
import { startTestServer, makeWsClient } from './helpers.js'

async function seedDb() {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const pat = await createUser(db, 'pat', 'pw')
  const agent = createAgent(db, alice.id, 'box-2')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agent.deviceId })
  upsertConversation(db, { id: 'c2', ownerUserId: alice.id, title: 'C2', agentDeviceId: agent.deviceId })
  upsertConversation(db, { id: 'p1', ownerUserId: pat.id, title: 'P1' })
  return { db, alice, pat, agent }
}

test('user_settings exists with the contract columns', () => {
  const db = openDb(':memory:')
  const cols = db.prepare('PRAGMA table_info(user_settings)').all().map((c) => c.name)
  assert.deepEqual(cols, ['user_id', 'coordinator_convo_id', 'coordinator_consent', 'auto_approve_coordinator_spawns', 'updated_at', 'routines_seeded_at', 'notify_prefs', 'default_model', 'default_effort', 'notices', 'auto_archive_days', 'coordinator_avatar', 'coordinator_transfer_consent', 'coordinator_own_box_transfers', 'display_mode', 'people_chat'])
})

test('Coordinator avatar validates owned images and syncs across the user\'s devices', async (t) => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-avatar-'))
  const s = await startTestServer({ mediaDir })
  t.after(async () => {
    await s.close()
    fs.rmSync(mediaDir, { recursive: true, force: true })
  })
  const alice = await createUser(s.db, 'alice', 'pw')
  await createUser(s.db, 'bob', 'pw')
  const agent = createAgent(s.db, alice.id, 'box-a')
  const login = async (username) => {
    const r = await s.http('/login', { method: 'POST', body: { username, password: 'pw', device_name: 'phone' } })
    assert.equal(r.status, 200)
    return r.json.token
  }
  const client = await login('alice')
  const other = await login('bob')
  const patch = (body, token = client) => s.http('/settings', { method: 'PATCH', token, body })
  const upload = async (token, contentType, body) => {
    const r = await fetch(s.base + '/media', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': contentType }, body,
    })
    assert.equal(r.status, 200)
    return (await r.json()).media_id
  }
  const png = await sharp({ create: { width: 1100, height: 16, channels: 3, background: '#334455' } }).png().toBuffer()
  const avatar = await upload(client, 'image/png', png)
  const foreign = await upload(other, 'image/png', png)
  const wrongType = await upload(client, 'image/gif', Buffer.from('gif'))
  const maxBytes = 512 * 1024
  const oversized = await upload(client, 'image/png', Buffer.alloc(maxBytes + 1))

  const initial = (await s.http('/settings', { token: client })).json
  assert.equal(initial.coordinator_avatar, null)
  assert.deepEqual(await patch({ coordinator_avatar: avatar }, agent.token), { status: 403, json: { error: 'forbidden' } })
  for (const [value, error] of [
    ['', 'invalid_coordinator_avatar'],
    [42, 'invalid_coordinator_avatar'],
    ['missing', 'coordinator_avatar_not_found'],
    [foreign, 'coordinator_avatar_not_found'],
    [wrongType, 'coordinator_avatar_invalid_type'],
    [oversized, 'coordinator_avatar_too_large'],
  ]) {
    assert.deepEqual(await patch({ notices: false, coordinator_avatar: value }), { status: 400, json: { error } })
  }
  assert.deepEqual((await s.http('/settings', { token: client })).json, initial)

  const live = await makeWsClient(s.base, { token: agent.token, cursor: null })
  t.after(() => live.close())
  assert.deepEqual((await live.waitFor((f) => f.op === 'hello_ok')).settings, initial)
  const selected = { ...initial, coordinator_avatar: avatar }
  assert.deepEqual(await patch({ coordinator_avatar: avatar }), { status: 200, json: selected })
  assert.deepEqual((await live.waitFor((f) => f.kind === 'control' && f.op === 'settings')).settings, selected)
  assert.deepEqual((await s.http('/settings', { token: agent.token })).json, selected)
  assert.equal((await s.http('/settings', { token: other })).json.coordinator_avatar, null)
  const next = await makeWsClient(s.base, { token: client, cursor: null })
  t.after(() => next.close())
  assert.deepEqual((await next.waitFor((f) => f.op === 'hello_ok')).settings, selected)

  for (const token of [client, agent.token, other]) {
    for (const suffix of ['', '/preview']) {
      const r = await fetch(`${s.base}/media/${avatar}${suffix}`, { headers: { authorization: `Bearer ${token}` } })
      assert.equal(r.status, token === other ? 404 : 200)
      const bytes = Buffer.from(await r.arrayBuffer())
      if (token === other) continue
      if (suffix) {
        assert.equal(r.headers.get('x-matron-preview'), 'downscaled')
        assert.equal((await sharp(bytes).metadata()).format, 'webp')
      } else {
        assert.deepEqual(bytes, png)
      }
    }
  }

  const jpeg = await sharp(png).jpeg().toBuffer()
  const limit = Buffer.alloc(maxBytes)
  jpeg.copy(limit)
  const replacement = await upload(client, 'image/jpeg', limit)
  assert.deepEqual(await patch({ coordinator_avatar: replacement }), {
    status: 200, json: { ...initial, coordinator_avatar: replacement },
  })
  const webp = await upload(client, 'image/webp', await sharp(png).webp().toBuffer())
  assert.equal((await patch({ coordinator_avatar: webp })).json.coordinator_avatar, webp)
  assert.deepEqual(await patch({ coordinator_avatar: null, display_mode: 'quiet' }), { status: 200, json: initial })
  assert.deepEqual((await next.waitFor((f) => f.op === 'settings' && f.settings.coordinator_avatar === null)).settings, initial)
})

test('coordinator setting: unset reads null; set, unchanged, switch and clear report previous/current/changed', async () => {
  const { db, alice } = await seedDb()
  assert.equal(getCoordinatorConvoId(db, alice.id), null)
  assert.deepEqual(setCoordinatorConvoId(db, alice.id, 'c1', 1000), { previous: null, current: 'c1', changed: true })
  assert.equal(getCoordinatorConvoId(db, alice.id), 'c1')
  assert.deepEqual(setCoordinatorConvoId(db, alice.id, 'c1', 2000), { previous: 'c1', current: 'c1', changed: false })
  assert.equal(db.prepare('SELECT updated_at FROM user_settings WHERE user_id=?').get(alice.id).updated_at, 1000, 'an unchanged write touches nothing')
  assert.deepEqual(setCoordinatorConvoId(db, alice.id, 'c2', 3000), { previous: 'c1', current: 'c2', changed: true })
  assert.deepEqual(setCoordinatorConvoId(db, alice.id, null, 4000), { previous: 'c2', current: null, changed: true })
  assert.equal(getCoordinatorConvoId(db, alice.id), null)
  assert.deepEqual(setCoordinatorConvoId(db, alice.id, null, 5000), { previous: null, current: null, changed: false })
})

test('coordinator setting: a conversation the user does not own is no_convo and writes nothing', async () => {
  const { db, alice } = await seedDb()
  assert.throws(() => setCoordinatorConvoId(db, alice.id, 'p1'), /no_convo/)
  assert.throws(() => setCoordinatorConvoId(db, alice.id, 'nope'), /no_convo/)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_settings').get().n, 0)
})

test('coordinatorFor hides a private-owned coordinator from a filtered caller only', async () => {
  const { db, alice } = await seedDb()
  const priv = createAgent(db, alice.id, 'secret-box')
  pinDevicePrivate(db, priv.deviceId, true)
  upsertConversation(db, { id: 's1', ownerUserId: alice.id, title: 'S1', agentDeviceId: priv.deviceId })
  setCoordinatorConvoId(db, alice.id, 's1')
  assert.equal(coordinatorFor(db, alice.id), 's1')
  assert.equal(coordinatorFor(db, alice.id, { excludePrivateOwned: true }), null)
  setCoordinatorConvoId(db, alice.id, 'c1')
  assert.equal(coordinatorFor(db, alice.id, { excludePrivateOwned: true }), 'c1')
})

async function fleet(t) {
  const s = await startTestServer({})
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const pat = await createUser(s.db, 'pat', 'pw')
  const agent = createAgent(s.db, alice.id, 'box-2')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agent.deviceId })
  upsertConversation(s.db, { id: 'c2', ownerUserId: alice.id, title: 'C2', agentDeviceId: agent.deviceId })
  upsertConversation(s.db, { id: 'p1', ownerUserId: pat.id, title: 'P1' })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  return { s, alice, agent, client: login.json.token }
}
const put = (s, token, convoId) => s.http('/coordinator', { method: 'PUT', token, body: { convo_id: convoId } })
const roleEvents = (s) => s.db.prepare("SELECT convo_id, sender, payload FROM events WHERE type='coordinator' ORDER BY seq").all()
  .map((e) => ({ convo_id: e.convo_id, sender: e.sender, role: JSON.parse(e.payload).role }))

test('GET/PUT /coordinator gates: both kinds read; agent PUT 403; foreign/unknown 404; junk 400; nothing written', async (t) => {
  const { s, agent, client } = await fleet(t)
  assert.deepEqual((await s.http('/coordinator', { token: client })).json, { convo_id: null, consent: true, transfer_consent: false, own_box_transfers: false })
  const asAgentGet = await s.http('/coordinator', { token: agent.token })
  assert.equal(asAgentGet.status, 200); assert.deepEqual(asAgentGet.json, { convo_id: null, consent: true, transfer_consent: false, own_box_transfers: false })
  assert.equal((await s.http('/coordinator')).status, 401)
  const asAgent = await put(s, agent.token, 'c1')
  assert.equal(asAgent.status, 403); assert.deepEqual(asAgent.json, { error: 'forbidden' })
  assert.equal((await put(s, client, 'p1')).status, 404, "another user's conversation is not_found")
  assert.equal((await put(s, client, 'nope')).status, 404)
  assert.equal((await s.http('/coordinator', { method: 'PUT', token: client, body: {} })).status, 400)
  assert.equal((await put(s, client, 42)).status, 400)
  assert.equal((await put(s, client, '')).status, 400)
  assert.equal((await put(s, client, 'x'.repeat(10_000))).status, 400)
  assert.deepEqual(roleEvents(s), [])
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM user_settings').get().n, 0)
})

test('PUT /coordinator: assign emits assigned live to the owning bridge; unchanged emits nothing; switch releases then assigns; clear emits released only', async (t) => {
  const { s, agent, client } = await fleet(t)
  const bridge = await makeWsClient(s.base, { token: agent.token, cursor: null })
  await bridge.waitFor((f) => f.op === 'hello_ok')
  let r = await put(s, client, 'c1')
  assert.equal(r.status, 200); assert.deepEqual(r.json, { convo_id: 'c1', consent: true, transfer_consent: false, own_box_transfers: false })
  const live = await bridge.waitFor((f) => f.kind === 'journal' && f.type === 'coordinator')
  assert.equal(live.convo_id, 'c1'); assert.deepEqual(live.payload, { role: 'assigned' }); assert.equal(live.sender, 'user:alice')
  bridge.close()
  assert.deepEqual(roleEvents(s), [{ convo_id: 'c1', sender: 'user:alice', role: 'assigned' }])

  r = await put(s, client, 'c1')
  assert.equal(r.status, 200); assert.deepEqual(r.json, { convo_id: 'c1', consent: true, transfer_consent: false, own_box_transfers: false })
  assert.equal(roleEvents(s).length, 1, 'an unchanged PUT emits no events')

  r = await put(s, client, 'c2')
  assert.deepEqual(r.json, { convo_id: 'c2', consent: true, transfer_consent: false, own_box_transfers: false })
  assert.deepEqual(roleEvents(s).slice(1), [
    { convo_id: 'c1', sender: 'user:alice', role: 'released' },
    { convo_id: 'c2', sender: 'user:alice', role: 'assigned' },
  ])

  r = await put(s, client, null)
  assert.equal(r.status, 200); assert.deepEqual(r.json, { convo_id: null, consent: true, transfer_consent: false, own_box_transfers: false })
  assert.deepEqual(roleEvents(s).slice(3), [{ convo_id: 'c2', sender: 'user:alice', role: 'released' }], 'clearing emits released only')
  await put(s, client, null)
  assert.equal(roleEvents(s).length, 4, 'clearing twice emits nothing the second time')
  assert.deepEqual((await s.http('/coordinator', { token: agent.token })).json, { convo_id: null, consent: true, transfer_consent: false, own_box_transfers: false })
})

test('a coordinator event cannot be forged through an agent publish', async (t) => {
  const { s, agent } = await fleet(t)
  const bridge = await makeWsClient(s.base, { token: agent.token, cursor: null })
  await bridge.waitFor((f) => f.op === 'hello_ok')
  t.after(() => bridge.close())
  bridge.send({ op: 'publish', convo_id: 'c1', type: 'coordinator', payload: { role: 'assigned' } })
  const err = await bridge.waitFor((f) => f.kind === 'control' && f.op === 'error')
  assert.equal(err.code, 'bad_request')
  assert.deepEqual(roleEvents(s), [])
})

test('GET /coordinator hides a private-owned coordinator from an ordinary agent, not from a private one', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'secret-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 's1', ownerUserId: alice.id, title: 'S1', agentDeviceId: priv.deviceId })
  assert.equal((await put(s, client, 's1')).status, 200)
  assert.deepEqual((await s.http('/coordinator', { token: client })).json, { convo_id: 's1', consent: true, transfer_consent: false, own_box_transfers: false })
  assert.deepEqual((await s.http('/coordinator', { token: priv.token })).json, { convo_id: 's1', consent: true, transfer_consent: false, own_box_transfers: false })
  assert.deepEqual((await s.http('/coordinator', { token: agent.token })).json, { convo_id: null, consent: true, transfer_consent: false, own_box_transfers: false })
})

const helloOf = async (s, token) => {
  const c = await makeWsClient(s.base, { token, cursor: null })
  const hello = await c.waitFor((f) => f.op === 'hello_ok')
  c.close()
  return hello
}

test('hello_ok and /snapshot carry coordinator_convo_id: null until set, then the id; sieved for an ordinary agent', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  assert.equal((await helloOf(s, client)).coordinator_convo_id, null)
  const snap0 = (await s.http('/snapshot', { token: client })).json
  assert.ok('coordinator_convo_id' in snap0); assert.equal(snap0.coordinator_convo_id, null)
  await put(s, client, 'c1')
  assert.equal((await helloOf(s, client)).coordinator_convo_id, 'c1')
  assert.equal((await helloOf(s, agent.token)).coordinator_convo_id, 'c1')
  assert.equal((await s.http('/snapshot', { token: client })).json.coordinator_convo_id, 'c1')

  const priv = createAgent(s.db, alice.id, 'secret-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 's1', ownerUserId: alice.id, title: 'S1', agentDeviceId: priv.deviceId })
  await put(s, client, 's1')
  assert.equal((await helloOf(s, agent.token)).coordinator_convo_id, null)
  assert.equal((await s.http('/snapshot', { token: agent.token })).json.coordinator_convo_id, null)
  assert.equal((await helloOf(s, priv.token)).coordinator_convo_id, 's1')
  assert.equal((await helloOf(s, client)).coordinator_convo_id, 's1')
})

// CodeRabbit (PR #230-era finding on coordinator-http.js): the setting write
// and the released/assigned events must commit as one transaction. Before
// the fix, emitRole ran the event append AFTER the setting had already
// committed, so a failing assigned append left the setting switched with no
// assigned row — a repeat PUT of the same value is then setCoordinatorConvoId's
// own no-op, so the new owning bridge could miss `assigned` permanently.
// Force the SECOND events INSERT (the assigned row, since released is
// appended first) to fail and assert nothing survives: not the setting, not
// the released row, not the assigned row — and the response is an error.
test('PUT /coordinator: a failing assigned append during a switch rolls back the setting and the released row too', async (t) => {
  const { s, alice, client } = await fleet(t)
  const first = await put(s, client, 'c1')
  assert.equal(first.status, 200)
  assert.equal(roleEvents(s).length, 1, 'sanity: c1 assigned recorded')

  const realPrepare = s.db.prepare.bind(s.db)
  const EVENT_INSERT = 'INSERT INTO events(user_id, seq, convo_id, ts, sender, type, payload, blob_ref, idem_key, sent_tz) VALUES(?,?,?,?,?,?,?,?,?,?)'
  let inserts = 0
  s.db.prepare = (sql) => (sql === EVENT_INSERT
    ? { run: (...args) => { inserts += 1; if (inserts === 1) return realPrepare(sql).run(...args); throw new Error('disk on fire') } }
    : realPrepare(sql))
  const mute = t.mock.method(console, 'error', () => {}) // the catch is expected to log; keep test output clean
  let r
  try { r = await put(s, client, 'c2') } finally { s.db.prepare = realPrepare }
  assert.ok(r.status >= 500, `expected an error status, got ${r.status}`)
  assert.equal(getCoordinatorConvoId(s.db, alice.id), 'c1', 'the switch never committed — setting stays at c1')
  assert.deepEqual(roleEvents(s), [{ convo_id: 'c1', sender: 'user:alice', role: 'assigned' }], 'no released row for c1, no assigned row for c2')
  void mute

  // Next attempt, with the disk back, still works (nothing was wedged).
  const recovered = await put(s, client, 'c2')
  assert.equal(recovered.status, 200)
  assert.deepEqual(recovered.json, { convo_id: 'c2', consent: true, transfer_consent: false, own_box_transfers: false })
})
