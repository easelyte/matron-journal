import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { makeWaker, wakeConvoAgent, wakeIfOffline, markWakeRefused, clearWakeRefused, isWakeableDevice, isWakeableAgent, WAKE_REFUSAL_TTL_MS } from '../src/wake.js'
import { deviceState } from '../src/consent.js'
import { makeHub } from '../src/hub.js'
import { openDb } from '../src/db.js'
import { upsertConversation } from '../src/journal.js'
import { recordJoined } from '../src/participants.js'

// Wake-on-message (src/wake.js): traffic addressed to an agent device with no
// live socket fires the operator-configured wake command for that device's
// box, so an idle-stopped VM boots when someone talks to it. The op's own
// answer never changes — these tests pin both halves.

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms))
const until = async (pred, ms = 2000) => {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('until timeout')
    await settle(20)
  }
}

// --- makeWaker unit ---------------------------------------------------------

const quietLog = { log: () => {}, error: () => {} }

test('waker is disabled without a command and refuses bad box names', () => {
  const off = makeWaker({ cmd: '', log: quietLog })
  assert.equal(off.enabled, false)
  assert.equal(off.wake('hazel'), false)

  const on = makeWaker({ cmd: `${process.execPath} -e process.exit(0)`, log: quietLog })
  assert.equal(on.enabled, true)
  assert.equal(on.wake(''), false)
  assert.equal(on.wake('Hazel'), false)
  assert.equal(on.wake('a;rm -rf /'), false)
  assert.equal(on.wake(42), false)
})

test('waker appends the box name to the argv and debounces per box', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wake-'))
  const out = path.join(dir, 'calls')
  const script = path.join(dir, 'capture.js')
  writeFileSync(out, '')
  writeFileSync(script, "require('fs').appendFileSync(process.argv[2], process.argv[3] + '\\n')")

  const w = makeWaker({ cmd: `${process.execPath} ${script} ${out}`, debounceMs: 60000, log: quietLog })
  assert.equal(w.wake('hazel'), true)
  assert.equal(w.wake('hazel'), true) // debounced: no second spawn
  assert.equal(w.wake('maple'), true) // separate box, separate debounce

  await until(() => readFileSync(out, 'utf8').split('\n').filter(Boolean).length === 2)
  assert.deepEqual(readFileSync(out, 'utf8').split('\n').filter(Boolean).sort(), ['hazel', 'maple'])
})

test('a transient wake failure retries after the failure backoff, not on the next message', async () => {
  let errors = 0
  let fired = 0
  const log = { log: () => { fired++ }, error: () => { errors++ } }
  const w = makeWaker({ cmd: `${process.execPath} -e process.exit(1)`, debounceMs: 60000, failBackoffMs: 200, log })
  assert.equal(w.wake('hazel'), true)
  await until(() => errors === 1)
  assert.equal(w.wake('hazel'), true) // still inside the backoff: suppressed
  assert.equal(fired, 1)
  await settle(250)
  assert.equal(w.wake('hazel'), true) // backoff elapsed: fires again
  await until(() => errors === 2)
  assert.equal(fired, 2)
})

test('a refused wake (exit 2) keeps the full debounce window', async () => {
  let errors = 0
  let fired = 0
  const log = { log: () => { fired++ }, error: () => { errors++ } }
  const w = makeWaker({ cmd: `${process.execPath} -e process.exit(2)`, debounceMs: 400, failBackoffMs: 50, log })
  assert.equal(w.wake('dev-j'), true)
  await until(() => errors === 1)
  await settle(100) // past the failure backoff, inside the debounce
  assert.equal(w.wake('dev-j'), true)
  assert.equal(fired, 1, 'a refusal is not retried on the next message')
  await settle(350)
  assert.equal(w.wake('dev-j'), true)
  await until(() => errors === 2)
  assert.equal(fired, 2, 'retried once the window elapsed')
})

// --- ws integration ---------------------------------------------------------

function stubWaker() {
  const calls = []
  return { enabled: true, wake: (box) => { calls.push(box); return true }, calls }
}

async function boot(t) {
  const waker = stubWaker()
  const s = await startTestServer({ waker })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const agent = createAgent(s.db, alice.id, 'hazel')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const client = await makeWsClient(s.base, { token: login.json.token, cursor: 0 })
  const hello = await client.waitFor((f) => f.op === 'hello_ok')
  t.after(() => client.close())
  return { s, alice, agent, client, hello, waker }
}

test('send to a convo owned by an offline agent wakes its box', async (t) => {
  const { s, agent, client, waker } = await boot(t)

  const a = await makeWsClient(s.base, { token: agent.token, cursor: null })
  await a.waitFor((f) => f.op === 'hello_ok')
  a.send({ op: 'convo_upsert', convo_id: 'sess-1', title: 'work', session_state: 'running' })
  await client.waitFor((f) => f.kind === 'journal' && f.type === 'session_status')

  // Online: no wake.
  client.send({ op: 'send', convo_id: 'sess-1', payload: { body: 'hi' } })
  await client.waitFor((f) => f.kind === 'journal' && f.type === 'text')
  assert.deepEqual(waker.calls, [])

  a.close()
  await settle()

  client.send({ op: 'send', convo_id: 'sess-1', payload: { body: 'you up?' } })
  await client.waitFor((f) => f.kind === 'journal' && f.payload?.body === 'you up?')
  assert.deepEqual(waker.calls, ['hazel'])

  // The append still happened — wake is additive, not a gate.
  client.send({ op: 'prompt_reply', convo_id: 'sess-1', target_seq: 1, text: 'yes' })
  await until(() => waker.calls.length === 2)
  assert.deepEqual(waker.calls, ['hazel', 'hazel'])
})

test('agent_request to an offline agent still fails agent_unreachable but wakes the box', async (t) => {
  const { agent, client, waker } = await boot(t)

  client.send({ op: 'agent_request', request_id: 'r1', agent_device_id: agent.deviceId, method: 'start', params: {} })
  const err = await client.waitFor((f) => f.op === 'error' && f.request_id === 'r1')
  assert.equal(err.code, 'agent_unreachable')
  await until(() => waker.calls.length === 1)
  assert.deepEqual(waker.calls, ['hazel'])
})

test('box memory reads fail agent_unreachable without waking an offline box', async (t) => {
  const { agent, client, hello, waker } = await boot(t)
  assert.equal(hello.box_memory_no_wake, true)

  for (const method of ['local_memories', 'local_memory_get']) {
    client.send({ op: 'agent_request', request_id: method, agent_device_id: agent.deviceId, method, params: {} })
    const err = await client.waitFor((f) => f.op === 'error' && f.request_id === method)
    assert.equal(err.code, 'agent_unreachable')
    assert.deepEqual(waker.calls, [])
  }
})

test('spawn_request to an offline target wakes the box and parks the ask (wake-before-spawn)', async (t) => {
  const { s, alice, agent, client, waker } = await boot(t)

  const parent = createAgent(s.db, alice.id, 'opal')
  const p = await makeWsClient(s.base, { token: parent.token, cursor: null })
  await p.waitFor((f) => f.op === 'hello_ok')
  t.after(() => p.close())
  p.send({ op: 'convo_upsert', convo_id: 'parent-1', title: 'parent', session_state: 'running' })
  await client.waitFor((f) => f.kind === 'journal' && f.type === 'session_status')

  p.send({
    op: 'spawn_request', request_id: 's1', target_device_id: agent.deviceId,
    from_convo_id: 'parent-1', workdir: '/home/user', task: 'do the thing',
  })
  const ack = await p.waitFor((f) => f.kind === 'spawn' && f.event === 'pending')
  assert.equal(ack.target_waking, true)
  await until(() => waker.calls.length === 1)
  assert.deepEqual(waker.calls, ['hazel'])
})

// --- wakeConvoAgent (shared helper, used by ws.js and, from Task 7, the
// HTTP items routes) ---------------------------------------------------------

test('wakeConvoAgent resolves the managing agent and wakes it only when offline', async () => {
  const db = openDb(':memory:')
  const hub = makeHub()
  const alice = await createUser(db, 'alice', 'pw')
  const agent = createAgent(db, alice.id, 'box-2')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'T', agentDeviceId: agent.deviceId })
  const calls = []
  const waker = { enabled: true, wake: (name) => calls.push(name) }
  wakeConvoAgent({ db, hub, waker }, alice.id, 'c1')
  assert.deepEqual(calls, ['box-2'])
  wakeConvoAgent({ db, hub, waker }, alice.id + 1, 'c1') // foreign user: nothing
  wakeConvoAgent({ db, hub, waker: { enabled: false, wake: () => calls.push('x') } }, alice.id, 'c1')
  wakeConvoAgent({ db, hub, waker: null }, alice.id, 'c1')
  assert.deepEqual(calls, ['box-2'])
})

// --- rooms: every joined participant is a wake target ------------------------
//
// A room is a conversation with joined agent devices besides its owner. Until
// 2026-09-21 only the OWNER's box was ever woken, so a message into a room
// whose guest had idle-stopped sat unread until something else started that
// box (bridge rooms now survive the guest's sleep, which made this visible).

test('wakeConvoAgent wakes the joined participants of a room too, never the sender', async () => {
  const db = openDb(':memory:')
  const hub = makeHub()
  const alice = await createUser(db, 'alice', 'pw')
  const owner = createAgent(db, alice.id, 'dev-a')
  const guest = createAgent(db, alice.id, 'dev-b')
  const gone = createAgent(db, alice.id, 'dev-c')
  upsertConversation(db, { id: 'room', ownerUserId: alice.id, title: 'T', agentDeviceId: owner.deviceId })
  recordJoined(db, { convoId: 'room', agentDeviceId: guest.deviceId, initiatorDeviceId: owner.deviceId })
  // A participant that LEFT is not a target: only state 'joined' has delivery rights.
  recordJoined(db, { convoId: 'room', agentDeviceId: gone.deviceId, initiatorDeviceId: owner.deviceId })
  db.prepare("UPDATE convo_agents SET state='left' WHERE agent_device_id=?").run(gone.deviceId)
  const calls = []
  const waker = { enabled: true, wake: (name) => calls.push(name) }
  wakeConvoAgent({ db, hub, waker }, alice.id, 'room')
  assert.deepEqual(calls.sort(), ['dev-a', 'dev-b'])
  calls.length = 0
  // The writer is awake by definition — an agent posting into the room
  // must not fire a wake for its own box.
  wakeConvoAgent({ db, hub, waker }, alice.id, 'room', { exceptDeviceId: owner.deviceId })
  assert.deepEqual(calls, ['dev-b'])
  calls.length = 0
  wakeConvoAgent({ db, hub, waker }, alice.id + 1, 'room') // foreign user: nothing
  assert.deepEqual(calls, [])
})

test('an agent publishing text into a room wakes an offline joined peer, and only for message-like types', async (t) => {
  const { s, alice, agent: owner, client, waker } = await boot(t)
  const guest = createAgent(s.db, alice.id, 'dev-b')
  const a = await makeWsClient(s.base, { token: owner.token, cursor: null })
  await a.waitFor((f) => f.op === 'hello_ok')
  t.after(() => a.close())
  a.send({ op: 'convo_upsert', convo_id: 'room', title: 'room', session_state: 'running' })
  await client.waitFor((f) => f.kind === 'journal' && f.type === 'session_status')
  recordJoined(s.db, { convoId: 'room', agentDeviceId: guest.deviceId, initiatorDeviceId: owner.deviceId })

  // A status-style publish is not a message: no wake.
  a.send({ op: 'publish', convo_id: 'room', type: 'summary', payload: { toc: 'x', detail: 'y' } })
  await client.waitFor((f) => f.kind === 'journal' && f.type === 'summary')
  assert.deepEqual(waker.calls, [])

  a.send({ op: 'publish', convo_id: 'room', type: 'text', payload: { body: 'peer, are you there?' } })
  await client.waitFor((f) => f.kind === 'journal' && f.payload?.body === 'peer, are you there?')
  await until(() => waker.calls.length === 1)
  assert.deepEqual(waker.calls, ['dev-b'])

  // The user typing into the room wakes the offline guest as well (the
  // owner is online and is not woken).
  client.send({ op: 'send', convo_id: 'room', payload: { body: 'both of you: status?' } })
  await client.waitFor((f) => f.kind === 'journal' && f.payload?.body === 'both of you: status?')
  await until(() => waker.calls.length === 2)
  assert.deepEqual(waker.calls, ['dev-b', 'dev-b'])
})

// --- refused boxes stay offline ---------------------------------------------
//
// A name check cannot tell a Mac called `alice-mac` from a dev VM, so a
// disconnected Mac used to be listed asleep and spawns to it parked for a
// wake the command refuses (exit 2). The refusal is now remembered on the
// device row: listed offline, never woken, until a wake succeeds again.

test('the waker reports exit 2 as refused and exit 0 as woken, nothing for other failures', async () => {
  const seen = []
  const mk = (code) => makeWaker({
    cmd: `${process.execPath} -e process.exit(${code})`, log: quietLog,
    onRefused: (box) => seen.push(['refused', box]),
    onWoken: (box) => seen.push(['woken', box]),
  })
  mk(2).wake('alice-mac')
  mk(1).wake('dev-x')
  mk(0).wake('dev-j')
  await until(() => seen.length === 2)
  await settle()
  assert.deepEqual(seen.sort(), [['refused', 'alice-mac'], ['woken', 'dev-j']])
})

test('a refused box is not wakeable until a wake succeeds, and the mark survives a reopened DB', async () => {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), 'wake-')), 'j.db')
  let db = openDb(dbPath)
  const hub = makeHub()
  const alice = await createUser(db, 'alice', 'pw')
  const mac = createAgent(db, alice.id, 'alice-mac')
  const vm = createAgent(db, alice.id, 'box-2')
  const calls = []
  const waker = { enabled: true, wake: (name) => { calls.push(name); return true } }

  markWakeRefused(db, 'alice-mac')
  assert.equal(wakeIfOffline({ db, hub, waker }, alice.id, mac.deviceId), false)
  assert.equal(deviceState({ db, hub, waker }, alice.id, mac.deviceId), 'offline')
  assert.equal(wakeIfOffline({ db, hub, waker }, alice.id, vm.deviceId), true, 'other boxes untouched')
  assert.deepEqual(calls, ['box-2'])

  db.close()
  db = openDb(dbPath)
  assert.equal(wakeIfOffline({ db, hub, waker }, alice.id, mac.deviceId), false, 'remembered across a restart')

  clearWakeRefused(db, 'alice-mac')
  assert.equal(deviceState({ db, hub, waker }, alice.id, mac.deviceId), 'asleep')
  assert.equal(wakeIfOffline({ db, hub, waker }, alice.id, mac.deviceId), true)
  db.close()
})

test('the server remembers a refusal: roster and spawn_targets drop wakeable, a spawn fails agent_unreachable', async (t) => {
  // The real wiring in server.js (makeWaker from MATRON_WAKE_CMD), with a
  // wake command that refuses every box.
  const prev = process.env.MATRON_WAKE_CMD
  process.env.MATRON_WAKE_CMD = `${process.execPath} -e process.exit(2)`
  let s
  try { s = await startTestServer() } finally {
    if (prev === undefined) delete process.env.MATRON_WAKE_CMD
    else process.env.MATRON_WAKE_CMD = prev
  }
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const mac = createAgent(s.db, alice.id, 'alice-mac')
  const parent = createAgent(s.db, alice.id, 'opal')
  const p = await makeWsClient(s.base, { token: parent.token, cursor: null })
  await p.waitFor((f) => f.op === 'hello_ok')
  t.after(() => p.close())
  p.send({ op: 'convo_upsert', convo_id: 'parent-1', title: 'parent', session_state: 'running' })

  const macOnRoster = async () => (await s.http('/roster', { token: parent.token })).json.agents.find((a) => a.device_id === mac.deviceId)
  assert.equal((await macOnRoster()).wakeable, true, 'never refused yet: asleep')

  // The first spawn still parks: nothing is known about the box until the
  // command answers.
  const spawn = (id) => p.send({
    op: 'spawn_request', request_id: id, target_device_id: mac.deviceId,
    from_convo_id: 'parent-1', workdir: '/Users/alice', task: 'do the thing',
  })
  spawn('s1')
  const ack = await p.waitFor((f) => f.kind === 'spawn' && f.event === 'pending' && f.request_id === 's1')
  assert.equal(ack.target_waking, true)
  await until(() => s.db.prepare('SELECT wake_refused_at FROM devices WHERE id=?').get(mac.deviceId).wake_refused_at != null)

  assert.equal((await macOnRoster()).wakeable, undefined, 'refused: offline')
  // The caller is listed too and asked for its own folders: answer like a bridge.
  p.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders').then((req) => {
    p.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [] } })
  })
  p.send({ op: 'spawn_targets', request_id: 'q1' })
  const targets = await p.waitFor((f) => f.kind === 'spawn' && f.event === 'targets' && f.request_id === 'q1')
  const box = targets.boxes.find((b) => b.device_id === mac.deviceId)
  assert.equal(box.online, false)
  assert.equal(box.wakeable, undefined)

  spawn('s2')
  const err = await p.waitFor((f) => f.op === 'error' && f.ref === 'spawn_request')
  assert.equal(err.code, 'agent_unreachable')
  // The refusal names the ask it refuses, not just the op.
  assert.equal(err.request_id, 's2')
})

test('isWakeableDevice: a refusal stands for WAKE_REFUSAL_TTL_MS, then the box is tried again', () => {
  const now = 1_000_000_000_000
  assert.equal(isWakeableDevice({ name: 'alice-mac', wake_refused_at: null }, now), true)
  assert.equal(isWakeableDevice({ name: 'alice-mac', wake_refused_at: now - 1000 }, now), false)
  assert.equal(isWakeableDevice({ name: 'alice-mac', wake_refused_at: now - WAKE_REFUSAL_TTL_MS }, now), true)
  assert.equal(isWakeableDevice({ name: 'Alice MacBook', wake_refused_at: null }, now), false)
})

// A box name is one name on the hosts, but device names are per-account
// labels. The wake command only gets the name, so a name two accounts'
// agent devices share wakes nothing, a rename may not create such a share,
// and the command's verdict lands only on the account the wake was for.

test('a box name shared by agent devices in two accounts wakes neither, and is not listed asleep', async () => {
  const db = openDb(':memory:')
  const hub = makeHub()
  const alice = await createUser(db, 'alice', 'pw')
  const bob = await createUser(db, 'bob', 'pw')
  const aliceBox = createAgent(db, alice.id, 'box-2')
  const bobBox = createAgent(db, bob.id, 'box-2')
  const calls = []
  const waker = { enabled: true, wake: (name, userId) => { calls.push([name, userId]); return true } }

  assert.equal(wakeIfOffline({ db, hub, waker }, bob.id, bobBox.deviceId), false)
  assert.equal(wakeIfOffline({ db, hub, waker }, alice.id, aliceBox.deviceId), false)
  assert.equal(deviceState({ db, hub, waker }, alice.id, aliceBox.deviceId), 'offline')
  assert.equal(isWakeableAgent(db, alice.id, { name: 'box-2', wake_refused_at: null }), false)
  assert.deepEqual(calls, [])

  // Once the name is one account's alone, that account's box wakes again,
  // and the waker is told whose wake it is.
  db.prepare('UPDATE devices SET name=? WHERE id=?').run('bob-box', bobBox.deviceId)
  assert.equal(wakeIfOffline({ db, hub, waker }, alice.id, aliceBox.deviceId), true)
  assert.equal(deviceState({ db, hub, waker }, alice.id, aliceBox.deviceId), 'asleep')
  assert.deepEqual(calls, [['box-2', alice.id]])
  db.close()
})

test('a wake verdict for one account leaves other accounts\' rows of that name alone', async () => {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const bob = await createUser(db, 'bob', 'pw')
  const a = createAgent(db, alice.id, 'alice-mac')
  const b = createAgent(db, bob.id, 'alice-mac')
  const refusedAt = (id) => db.prepare('SELECT wake_refused_at FROM devices WHERE id=?').get(id).wake_refused_at

  markWakeRefused(db, 'alice-mac', bob.id)
  assert.notEqual(refusedAt(b.deviceId), null)
  assert.equal(refusedAt(a.deviceId), null)

  markWakeRefused(db, 'alice-mac', alice.id)
  clearWakeRefused(db, 'alice-mac', bob.id)
  assert.equal(refusedAt(b.deviceId), null)
  assert.notEqual(refusedAt(a.deviceId), null)
  db.close()
})

test('the waker passes the account a wake was fired for to its verdict callbacks', async () => {
  const seen = []
  const w = makeWaker({
    cmd: `${process.execPath} -e process.exit(2)`, log: quietLog,
    onRefused: (box, userId) => seen.push([box, userId]),
  })
  w.wake('dev-x', 7)
  await until(() => seen.length === 1)
  assert.deepEqual(seen, [['dev-x', 7]])
})

test('POST /devices/:id/rename refuses to give an agent device another account\'s box name', async (t) => {
  const { s } = await boot(t)
  const bob = await createUser(s.db, 'bob', 'pw')
  const bobBox = createAgent(s.db, bob.id, 'bob-box')
  const login = await s.http('/login', { method: 'POST', body: { username: 'bob', password: 'pw', device_name: 'phone' } })
  const token = login.json.token

  // bob's agent may not become "hazel", alice's box.
  const clash = await s.http(`/devices/${bobBox.deviceId}/rename`, { method: 'POST', token, body: { name: 'hazel' } })
  assert.equal(clash.status, 409)
  assert.equal(clash.json.error, 'name_taken')
  assert.equal(s.db.prepare('SELECT name FROM devices WHERE id=?').get(bobBox.deviceId).name, 'bob-box')

  // Names the wake command could never take are only labels: allowed.
  const label = await s.http(`/devices/${bobBox.deviceId}/rename`, { method: 'POST', token, body: { name: 'Hazel Laptop' } })
  assert.equal(label.status, 200)
  // A client device is never woken, so its name may match anything.
  const own = await s.http(`/devices/${login.json.device_id}/rename`, { method: 'POST', token, body: { name: 'hazel' } })
  assert.equal(own.status, 200)
  // A box name no other account has is fine.
  assert.equal((await s.http(`/devices/${bobBox.deviceId}/rename`, { method: 'POST', token, body: { name: 'bob-box-2' } })).status, 200)
})
