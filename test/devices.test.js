import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent, revokeOwnedDevice } from '../src/auth.js'
import { insertIntegration } from '../src/integrations.js'
import { upsertConversation } from '../src/journal.js'

test('GET /devices lists only the caller user devices, marks is_self, gates agents', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const agent = createAgent(s.db, alice.id, 'box-9')
  await createUser(s.db, 'pat', 'password')
  const patLogin = await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'password', device_name: 'pat-phone' } })

  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'alice-mac' } })
  const r = await s.http('/devices', { token: login.json.token })
  assert.equal(r.status, 200)
  // alice has exactly two devices: the agent and this client — never pat's
  assert.equal(r.json.devices.length, 2)
  const kinds = r.json.devices.map((d) => d.kind).sort()
  assert.deepEqual(kinds, ['agent', 'client'])
  const self = r.json.devices.find((d) => d.is_self)
  assert.equal(self.device_id, login.json.device_id)
  assert.equal(self.name, 'alice-mac')
  const agentRow = r.json.devices.find((d) => d.kind === 'agent')
  assert.equal(agentRow.is_self, false)
  assert.equal(agentRow.name, 'box-9')
  // roster shape: exactly these keys, no token_hash/user_id leakage; an
  // agent box adds its defaults for new sessions (src/box-defaults.js); every
  // device says whether it is protected (src/consent-subject.js), whether
  // it has idled out and whether its bridge reports it locked (null: not)
  assert.deepEqual(Object.keys(agentRow).sort(),
    ['avatar', 'connected', 'created_at', 'cursor', 'defaults', 'device_id', 'idle_expired', 'is_self', 'kind', 'lag', 'last_seen_at', 'locked', 'name', 'platform', 'protected', 'tag_char'])
  assert.equal(agentRow.locked, null)

  // agent bearers are gated like /password: 403 forbidden
  const asAgent = await s.http('/devices', { token: agent.token })
  assert.equal(asAgent.status, 403)
  assert.deepEqual(asAgent.json, { error: 'forbidden' })

  // pat sees only pat's device
  const patR = await s.http('/devices', { token: patLogin.json.token })
  assert.equal(patR.json.devices.length, 1)
  assert.equal(patR.json.devices[0].name, 'pat-phone')

  // unauthenticated: 401
  assert.equal((await s.http('/devices', {})).status, 401)
})

test('POST /devices/:id/revoke: owner-scoped, 404 for not-owned/nonexistent, self-revoke works', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const agent = createAgent(s.db, alice.id, 'box-9')
  await createUser(s.db, 'pat', 'password')
  const pat = await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'password', device_name: 'x' } })
  const alice1 = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'mac' } })

  // pat cannot revoke alice's agent — 404, indistinguishable from nonexistent
  const notOwned = await s.http(`/devices/${agent.deviceId}/revoke`, { method: 'POST', token: pat.json.token })
  assert.equal(notOwned.status, 404)
  assert.deepEqual(notOwned.json, { error: 'not_found' })
  const nonexistent = await s.http('/devices/999999/revoke', { method: 'POST', token: alice1.json.token })
  assert.equal(nonexistent.status, 404)
  assert.deepEqual(nonexistent.json, { error: 'not_found' })

  // agents cannot revoke anything: 403 before any lookup
  const asAgent = await s.http(`/devices/${alice1.json.device_id}/revoke`, { method: 'POST', token: agent.token })
  assert.equal(asAgent.status, 403)

  // owner revokes the agent: row gone, token dead on next use
  const ok = await s.http(`/devices/${agent.deviceId}/revoke`, { method: 'POST', token: alice1.json.token })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true })
  assert.equal((await s.http('/snapshot', { token: agent.token })).status, 401)
  // idempotence surface: revoking again is 404 (row no longer exists)
  assert.equal((await s.http(`/devices/${agent.deviceId}/revoke`, { method: 'POST', token: alice1.json.token })).status, 404)

  // self-revocation is allowed (it is a logout) — the very token used dies
  const self = await s.http(`/devices/${alice1.json.device_id}/revoke`, { method: 'POST', token: alice1.json.token })
  assert.equal(self.status, 200)
  assert.equal((await s.http('/devices', { token: alice1.json.token })).status, 401)
})

test('POST /devices/:id/revoke refuses an integration device and leaves its row; an ordinary device still revokes', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const agent = createAgent(s.db, alice.id, 'box-9')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'mac' } })
  const integ = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI' })

  const refused = await s.http(`/devices/${integ.deviceId}/revoke`, { method: 'POST', token: login.json.token })
  assert.equal(refused.status, 409)
  assert.deepEqual(refused.json, { error: 'integration_device' })
  assert.ok(s.db.prepare('SELECT 1 FROM devices WHERE id=?').get(integ.deviceId))
  assert.ok(s.db.prepare('SELECT 1 FROM integrations WHERE device_id=?').get(integ.deviceId))
  // The transaction's own kind clause, past the handler's pre-check.
  assert.equal(revokeOwnedDevice(s.db, alice.id, integ.deviceId), false)
  assert.ok(s.db.prepare('SELECT 1 FROM devices WHERE id=?').get(integ.deviceId))

  const ok = await s.http(`/devices/${agent.deviceId}/revoke`, { method: 'POST', token: login.json.token })
  assert.equal(ok.status, 200)
  assert.equal(s.db.prepare('SELECT 1 FROM devices WHERE id=?').get(agent.deviceId), undefined)
})

test('GET /devices connected reflects live WS sockets', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const ag = createAgent(s.db, alice.id, 'box-2')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })

  let r = await s.http('/devices', { token: login.json.token })
  assert.equal(r.json.devices.find((d) => d.kind === 'agent').connected, false)
  // The HTTP-only caller itself holds no socket either:
  assert.equal(r.json.devices.find((d) => d.is_self).connected, false)

  const agentWs = await makeWsClient(s.base, { token: ag.token, cursor: null })
  await agentWs.waitFor((f) => f.op === 'hello_ok')
  r = await s.http('/devices', { token: login.json.token })
  assert.equal(r.json.devices.find((d) => d.kind === 'agent').connected, true)

  agentWs.close()
  // close propagates asynchronously — poll until the hub unregisters it
  for (let i = 0; i < 100; i++) {
    r = await s.http('/devices', { token: login.json.token })
    if (r.json.devices.find((d) => d.kind === 'agent').connected === false) break
    await new Promise((res) => setTimeout(res, 20))
  }
  assert.equal(r.json.devices.find((d) => d.kind === 'agent').connected, false)
})

test('POST /devices/:id/rename: renames, sanitises, caps, owner-scoped, client-gated', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const agent = createAgent(s.db, alice.id, 'box-9')
  await createUser(s.db, 'pat', 'password')
  const pat = await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'password', device_name: 'x' } })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'alice-mac' } })
  const token = login.json.token

  // happy path
  const ok = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token, body: { name: 'dev-y' } })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, device: { device_id: agent.deviceId, name: 'dev-y', tag_char: null, avatar: null, locked: null } })
  const roster = await s.http('/devices', { token })
  assert.equal(roster.json.devices.find((d) => d.device_id === agent.deviceId).name, 'dev-y')
  // The body carries the box's standing locked report, as device_meta does.
  const locked = { on: false, until: 4102444800000, lockdown_until: null }
  s.db.prepare('UPDATE devices SET locked=? WHERE id=?').run(JSON.stringify(locked), agent.deviceId)
  const again = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token, body: { name: 'dev-y' } })
  assert.deepEqual(again.json.device.locked, locked)
  s.db.prepare('UPDATE devices SET locked=NULL WHERE id=?').run(agent.deviceId)

  // a client device (including self) may be renamed too
  const self = await s.http(`/devices/${login.json.device_id}/rename`, { method: 'POST', token, body: { name: 'Alice Mac' } })
  assert.equal(self.status, 200)
  assert.equal(self.json.device.name, 'Alice Mac')

  // control characters and newlines are flattened, surrounding space trimmed
  const dirty = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token, body: { name: '  dev\n\ty  ' } })
  assert.equal(dirty.status, 200)
  assert.equal(dirty.json.device.name, 'dev y')

  // duplicate names are allowed (pairing only warns) — 'Alice Mac' is exactly
  // the client device's current name, set above, so this is a real collision
  const dup = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token, body: { name: 'Alice Mac' } })
  assert.equal(dup.status, 200)
  const collided = await s.http('/devices', { token })
  assert.equal(collided.json.devices.filter((d) => d.name === 'Alice Mac').length, 2)

  // empty / whitespace-only / non-string / >40 chars -> 400
  for (const name of ['', '   ', 42, null, undefined, 'x'.repeat(41)]) {
    const r = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token, body: { name } })
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(name)}`)
    assert.deepEqual(r.json, { error: 'bad_request' })
  }
  // exactly 40 is accepted
  const at40 = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token, body: { name: 'y'.repeat(40) } })
  assert.equal(at40.status, 200)

  // not owned / nonexistent -> 404, indistinguishable
  const notOwned = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token: pat.json.token, body: { name: 'mine now' } })
  assert.equal(notOwned.status, 404)
  assert.deepEqual(notOwned.json, { error: 'not_found' })
  const missing = await s.http('/devices/999999/rename', { method: 'POST', token, body: { name: 'ghost' } })
  assert.equal(missing.status, 404)

  // agent bearers are gated like /password
  const asAgent = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token: agent.token, body: { name: 'self-serve' } })
  assert.equal(asAgent.status, 403)
  assert.deepEqual(asAgent.json, { error: 'forbidden' })

  // unauthenticated -> 401
  assert.equal((await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', body: { name: 'x' } })).status, 401)
})

test('rename fans out device_meta to client sockets only', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const agent = createAgent(s.db, alice.id, 'box-9')
  await createUser(s.db, 'pat', 'password')
  const patLogin = await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'password', device_name: 'pat-phone' } })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'mac' } })

  const client = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  t.after(() => client.close())
  const box = await makeWsClient(s.base, { token: agent.token, cursor: 0 })
  t.after(() => box.close())
  const stranger = await makeWsClient(s.base, { token: patLogin.json.token, cursor: 0 })
  t.after(() => stranger.close())

  const r = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token: login.json.token, body: { name: 'dev-y' } })
  assert.equal(r.status, 200)

  const frame = await client.waitFor((f) => f.kind === 'device_meta')
  assert.deepEqual(frame, { kind: 'device_meta', device_id: agent.deviceId, name: 'dev-y', tag_char: null, avatar: null, locked: null })
  // agents never receive it (a box has no roster to update), and another
  // user's socket never sees it at all
  await new Promise((res) => setTimeout(res, 150))
  assert.equal(box.frames.filter((f) => f.kind === 'device_meta').length, 0)
  assert.equal(stranger.frames.filter((f) => f.kind === 'device_meta').length, 0)
})

test('POST /devices/:id/tag: sets, clears, keeps one grapheme, owner-scoped, client-gated', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const agent = createAgent(s.db, alice.id, 'dev-a')
  await createUser(s.db, 'pat', 'password')
  const pat = await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'password', device_name: 'x' } })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'alice-mac' } })
  const token = login.json.token

  // happy path — the response echoes the device's current name alongside
  const ok = await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token, body: { tag_char: 'a' } })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, device: { device_id: agent.deviceId, name: 'dev-a', tag_char: 'a', avatar: null, locked: null } })
  const roster = await s.http('/devices', { token })
  assert.equal(roster.json.devices.find((d) => d.device_id === agent.deviceId).tag_char, 'a')

  // client devices may carry a tag too (the roster is one namespace)
  const self = await s.http(`/devices/${login.json.device_id}/tag`, { method: 'POST', token, body: { tag_char: 'm' } })
  assert.equal(self.status, 200)
  assert.equal(self.json.device.tag_char, 'm')

  // surrounding space trimmed, only the FIRST grapheme kept — a compound
  // emoji is one grapheme and survives whole
  const emoji = await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token, body: { tag_char: ' 👩‍💻xy ' } })
  assert.equal(emoji.status, 200)
  assert.equal(emoji.json.device.tag_char, '👩‍💻')

  // a grapheme cluster is not one code point: a Zalgo combining stack or a
  // ZWJ chain is "one grapheme" up to the sanitiser's cap — over 16 code
  // points sieves to null (clear), it never rides in as a tag
  const zalgo = 'a' + '\u0301'.repeat(60)
  const zwjChain = Array(27).fill('👩').join('\u200D')
  // an invisible cluster (RLO, ZWSP, LRI, soft hyphen lead) is a non-null
  // tag that renders as nothing and defeats the null-means-automatic
  // fallback — it sieves to null too
  const invisible = ['\u202Eevil', '\u200Bx', '\u2066abc', '\u00ADabc']
  for (const junk of [zalgo, zwjChain, ...invisible]) {
    await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token, body: { tag_char: 'z' } })
    const r = await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token, body: { tag_char: junk } })
    assert.equal(r.status, 200, `expected 200 for ${JSON.stringify(junk)}`)
    assert.equal(r.json.device.tag_char, null, `expected null for ${JSON.stringify(junk)}`)
  }

  // null / empty / whitespace-only clear back to automatic
  for (const cleared of [null, '', '   ']) {
    await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token, body: { tag_char: 'z' } })
    const r = await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token, body: { tag_char: cleared } })
    assert.equal(r.status, 200, `expected 200 for ${JSON.stringify(cleared)}`)
    assert.equal(r.json.device.tag_char, null)
  }
  assert.equal((await s.http('/devices', { token })).json.devices
    .find((d) => d.device_id === agent.deviceId).tag_char, null)

  // absent key / non-string non-null -> 400
  for (const body of [{}, { tag_char: 42 }, { tag_char: {} }, { tag_char: ['a'] }]) {
    const r = await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token, body })
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(body)}`)
    assert.deepEqual(r.json, { error: 'bad_request' })
  }

  // not owned / nonexistent -> 404, indistinguishable
  const notOwned = await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token: pat.json.token, body: { tag_char: 'p' } })
  assert.equal(notOwned.status, 404)
  assert.deepEqual(notOwned.json, { error: 'not_found' })
  assert.equal((await s.http('/devices/999999/tag', { method: 'POST', token, body: { tag_char: 'x' } })).status, 404)

  // agent bearers are gated like /password; unauthenticated -> 401
  const asAgent = await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token: agent.token, body: { tag_char: 's' } })
  assert.equal(asAgent.status, 403)
  assert.deepEqual(asAgent.json, { error: 'forbidden' })
  assert.equal((await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', body: { tag_char: 'x' } })).status, 401)
})

test('tag change fans out device_meta (name + tag_char) to client sockets only', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const agent = createAgent(s.db, alice.id, 'box-9')
  await createUser(s.db, 'pat', 'password')
  const patLogin = await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'password', device_name: 'pat-phone' } })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'mac' } })

  const client = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  t.after(() => client.close())
  const box = await makeWsClient(s.base, { token: agent.token, cursor: 0 })
  t.after(() => box.close())
  const stranger = await makeWsClient(s.base, { token: patLogin.json.token, cursor: 0 })
  t.after(() => stranger.close())

  const r = await s.http(`/devices/${agent.deviceId}/tag`, { method: 'POST', token: login.json.token, body: { tag_char: '9' } })
  assert.equal(r.status, 200)

  const frame = await client.waitFor((f) => f.kind === 'device_meta')
  assert.deepEqual(frame, { kind: 'device_meta', device_id: agent.deviceId, name: 'box-9', tag_char: '9', avatar: null, locked: null })
  await new Promise((res) => setTimeout(res, 150))
  assert.equal(box.frames.filter((f) => f.kind === 'device_meta').length, 0)
  assert.equal(stranger.frames.filter((f) => f.kind === 'device_meta').length, 0)

  // a later rename carries the standing tag along, so a roster built from
  // frames alone never loses the letter
  const rn = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token: login.json.token, body: { name: 'dev-y' } })
  assert.equal(rn.status, 200)
  const renamed = await client.waitFor((f) => f.kind === 'device_meta' && f.name === 'dev-y')
  assert.deepEqual(renamed, { kind: 'device_meta', device_id: agent.deviceId, name: 'dev-y', tag_char: '9', avatar: null, locked: null })
})

test('rename patches the live socket, so a connected box mints the new name at once', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const agent = createAgent(s.db, alice.id, 'box-9')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'mac' } })

  // the box connects BEFORE the rename and never reconnects — the whole
  // point: a real bridge holds one socket open for days
  const box = await makeWsClient(s.base, { token: agent.token, cursor: 0 })
  t.after(() => box.close())
  await box.waitFor((f) => f.op === 'hello_ok')
  box.send({ op: 'convo_upsert', convo_id: 's1', title: 'before' })
  const first = await box.waitFor((f) => f.kind === 'journal' && f.type === 'convo_meta')
  assert.equal(first.sender, 'agent:box-9')

  const r = await s.http(`/devices/${agent.deviceId}/rename`, { method: 'POST', token: login.json.token, body: { name: 'dev-y' } })
  assert.equal(r.status, 200)

  // same socket, next event: the sender follows the rename immediately
  box.send({ op: 'convo_upsert', convo_id: 's1', title: 'after' })
  const second = await box.waitFor((f) => f.kind === 'journal' && f.type === 'convo_meta' && f.payload.title === 'after')
  assert.equal(second.sender, 'agent:dev-y')
  assert.equal(s.db.prepare("SELECT sender FROM events WHERE type='convo_meta' ORDER BY seq DESC LIMIT 1").get().sender,
    'agent:dev-y')

  // and the consent card a live box mints carries the new name too
  const peer = createAgent(s.db, alice.id, 'box-8')
  const peerWs = await makeWsClient(s.base, { token: peer.token, cursor: 0 })
  t.after(() => peerWs.close())
  await peerWs.waitFor((f) => f.op === 'hello_ok')
  const client = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  t.after(() => client.close())
  await client.waitFor((f) => f.op === 'hello_ok')
  box.send({
    op: 'agent_invite', room_id: 's1', target_device_id: peer.deviceId,
    justification: 'need a hand', topic: 'x',
  })
  const card = await client.waitFor((f) => f.kind === 'journal' && f.type === 'permission_request')
  assert.equal(card.payload.from_name, 'dev-y')
  assert.equal(card.sender, 'agent:dev-y')
})

test('conversation box name follows assignment and rename, surviving deletion', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const first = createAgent(s.db, alice.id, 'box-a')
  const second = createAgent(s.db, alice.id, 'box-b')
  const { json: { token } } = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'phone' } })
  const client = await makeWsClient(s.base, { token, cursor: null })
  const a = await makeWsClient(s.base, { token: first.token, cursor: null })
  const b = await makeWsClient(s.base, { token: second.token, cursor: null })
  t.after(() => { client.close(); a.close(); b.close() })
  const waitName = (name) => client.waitFor(f => f.type === 'convo_meta' && f.convo_id === 'work' && f.payload.agent_device_name === name)
  const snapshotName = async (id = 'work') => (await s.http('/snapshot', { token })).json.conversations.find(c => c.id === id).agent_device_name
  const metas = (id) => s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='convo_meta' ORDER BY seq").all(id).map(r => JSON.parse(r.payload))
  // A summary frame is an ordered barrier for the preceding upsert, without
  // itself appending a journal event.
  a.send({ op: 'convo_upsert', convo_id: 'work', summary: 'Starting work' })
  await client.waitFor(f => f.kind === 'summary' && f.convo_id === 'work')
  assert.deepEqual(metas('work'), [])
  assert.equal(await snapshotName(), 'box-a')

  upsertConversation(s.db, { id: 'legacy', ownerUserId: alice.id })
  b.send({ op: 'convo_upsert', convo_id: 'legacy', summary: 'Adopted' })
  await client.waitFor(f => f.kind === 'summary' && f.convo_id === 'legacy')
  assert.deepEqual(metas('legacy'), [])
  assert.equal(await snapshotName('legacy'), 'box-b')

  b.send({ op: 'convo_upsert', convo_id: 'work' })
  assert.equal((await waitName('box-b')).payload.agent_device_id, second.deviceId)
  assert.equal(await snapshotName(), 'box-b')
  assert.equal(metas('work').length, 1)
  b.send({ op: 'convo_upsert', convo_id: 'work', title: 'New title' })
  const title = await client.waitFor(f => f.type === 'convo_meta' && f.payload.title === 'New title')
  assert.equal('agent_device_name' in title.payload, false)
  assert.equal((await s.http(`/devices/${second.deviceId}/rename`, { method: 'POST', token, body: { name: 'box-c' } })).status, 200)
  assert.equal((await waitName('box-c')).sender, 'journal')
  await client.waitFor(f => f.type === 'convo_meta' && f.convo_id === 'legacy' && f.payload.agent_device_name === 'box-c')
  assert.equal(metas('work').length, 3)
  assert.equal(metas('legacy').length, 1)
  assert.equal(await snapshotName(), 'box-c')
  assert.equal(await snapshotName('legacy'), 'box-c')
  assert.equal((await s.http(`/devices/${second.deviceId}/revoke`, { method: 'POST', token })).status, 200)
  assert.equal(await snapshotName(), 'box-c')
  assert.equal(s.db.prepare("SELECT agent_device_name FROM conversations WHERE id='work'").get().agent_device_name, 'box-c')
})

test('POST /devices/:id/rename refuses an integration device, live or removed, and leaves its name', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: 'mac' } })
  const integ = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  const rename = () => s.http(`/devices/${integ.deviceId}/rename`, { method: 'POST', token: login.json.token, body: { name: 'Bank' } })
  const live = await rename()
  assert.equal(live.status, 409)
  assert.deepEqual(live.json, { error: 'integration_device' })
  s.db.prepare('UPDATE integrations SET removed_at=?, slug=NULL WHERE device_id=?').run(Date.now(), integ.deviceId)
  assert.equal((await rename()).status, 409)
  assert.equal(s.db.prepare('SELECT name FROM devices WHERE id=?').get(integ.deviceId).name, 'CI')
})
