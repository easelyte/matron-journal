import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { deviceStatuses, getBoxLogin } from '../src/db.js'
import { createItem, closeItem } from '../src/items.js'
import { upsertConversation } from '../src/journal.js'
import { sanitizeBoxLogins } from '../src/spawns.js'

// Box status lives in the journal (spec 2026-09-21): a bridge reports its
// own box's usage/allowances/disk/account with `box_status`; the journal
// persists it per device, fans it to the user's client sockets, and serves
// it from GET /devices and GET /roster — so every client sees every box's
// last known state, including one that is asleep or that this client has
// never talked to. spawn_targets lists an offline box with its stored blocks.

const LIMITS = { as_of: 1758460000000, lines: [{ id: '5h', label: 'Current session', percent: 42, resets: 'in 2h' }] }
const ACTIVITY = { live_sessions: 2, last_hour: [{ path: '/home/alice/app', sessions: 1 }] }
const DISK = { free_bytes: 10, total_bytes: 100 }
const LOGINS = { claude: { state: 'ok', checked_at: LIMITS.as_of, expires_at: LIMITS.as_of + 100 }, codex: { state: 'ok', checked_at: LIMITS.as_of } }

async function fleet(t, agentName = 'jade') {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const agDev = createAgent(s.db, alice.id, agentName)
  const otherDev = createAgent(s.db, alice.id, 'opal')
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const clientToken = login.json.token
  const agent = await makeWsClient(s.base, { token: agDev.token, cursor: null })
  const client = await makeWsClient(s.base, { token: clientToken, cursor: null })
  await agent.waitFor((f) => f.op === 'hello_ok')
  await client.waitFor((f) => f.op === 'hello_ok')
  t.after(() => { agent.close(); client.close() })
  agent.frames.length = 0
  client.frames.length = 0
  return { s, alice, agDev, otherDev, clientToken, agent, client }
}

test('box_status persists per device, fans to client sockets, and shows on /devices and /roster', async (t) => {
  const { s, alice, agDev, clientToken, agent, client } = await fleet(t)
  agent.send({ op: 'box_status', activity: ACTIVITY, limits: LIMITS, disk: DISK, account: { email: 'alice@example.com' } })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  assert.equal(live.device_id, agDev.deviceId)
  assert.ok(Number.isInteger(live.reported_at))
  assert.deepEqual(live.limits, LIMITS)
  assert.deepEqual(live.activity, ACTIVITY)
  assert.deepEqual(live.disk, DISK)
  assert.deepEqual(live.account, { email: 'alice@example.com' })
  // The agent's own socket never hears it (not a conversation frame).
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(agent.frames.find((f) => f.kind === 'box_status'), undefined)
  const stored = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.deepEqual(stored.limits, LIMITS)
  const devs = await s.http('/devices', { token: clientToken })
  const row = devs.json.devices.find((d) => d.device_id === agDev.deviceId)
  assert.deepEqual(row.status.limits, LIMITS)
  assert.equal(row.status.reported_at, live.reported_at)
  // A device that never reported has no status key at all.
  const mac = devs.json.devices.find((d) => d.kind === 'client')
  assert.equal('status' in mac, false)
  const roster = await s.http('/roster', { token: clientToken })
  const rAgent = roster.json.agents.find((d) => d.device_id === agDev.deviceId)
  assert.deepEqual(rAgent.status.activity, ACTIVITY)
  assert.equal('status' in roster.json.agents.find((d) => d.name === 'opal'), false)
})

test('box_status: latest wins, a malformed block is dropped but the rest kept, an empty report is refused, clients are forbidden', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t)
  agent.send({ op: 'box_status', limits: LIMITS })
  await client.waitFor((f) => f.kind === 'box_status')
  client.frames.length = 0
  // Second report: limits malformed (percent out of range), disk fine.
  agent.send({ op: 'box_status', limits: { as_of: 1, lines: [{ id: 'x', label: 'y', percent: 5000 }] }, disk: DISK })
  const second = await client.waitFor((f) => f.kind === 'box_status')
  assert.equal('limits' in second, false)
  assert.deepEqual(second.disk, DISK)
  const stored = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.equal('limits' in stored, false, 'latest report replaces the whole row')
  assert.deepEqual(stored.disk, DISK)
  // Nothing valid at all: refused, row untouched.
  agent.send({ op: 'box_status', limits: 'nope' })
  const err = await agent.waitFor((f) => f.kind === 'control' && f.op === 'error')
  assert.equal(err.code, 'bad_request')
  assert.deepEqual(deviceStatuses(s.db, alice.id).get(agDev.deviceId).disk, DISK)
  client.send({ op: 'box_status', disk: DISK })
  const forb = await client.waitFor((f) => f.kind === 'control' && f.op === 'error')
  assert.equal(forb.code, 'forbidden')
})

test('spawn_targets: a live recent_folders reply is stored as the box status; an offline box is listed with its stored blocks and reported_at', async (t) => {
  const { s, alice, agDev, otherDev, agent } = await fleet(t)
  // opal reported earlier, then went to sleep.
  const opal = await makeWsClient(s.base, { token: otherDev.token, cursor: null })
  await opal.waitFor((f) => f.op === 'hello_ok')
  opal.send({ op: 'box_status', limits: LIMITS, disk: DISK })
  await new Promise((r) => setTimeout(r, 80))
  opal.close()
  await new Promise((r) => setTimeout(r, 80))
  // jade answers its own recent_folders with capacity blocks.
  const answer = agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders', 3000)
    .then((req) => agent.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [], activity: ACTIVITY, disk: DISK } }))
  agent.send({ op: 'spawn_targets', request_id: 'q1' })
  await answer
  const reply = await agent.waitFor((f) => f.kind === 'spawn' && f.event === 'targets', 5000)
  const me = reply.boxes.find((b) => b.device_id === agDev.deviceId)
  assert.equal(me.online, true)
  assert.deepEqual(me.activity, ACTIVITY)
  assert.ok(Number.isInteger(me.reported_at))
  assert.deepEqual(deviceStatuses(s.db, alice.id).get(agDev.deviceId).activity, ACTIVITY, 'the live reply was persisted')
  const asleep = reply.boxes.find((b) => b.device_id === otherDev.deviceId)
  assert.equal(asleep.online, false)
  assert.deepEqual(asleep.limits, LIMITS, 'stored blocks ride along for an offline box')
  assert.deepEqual(asleep.disk, DISK)
  assert.ok(Number.isInteger(asleep.reported_at))
  assert.deepEqual(asleep.folders, [])
})

test('spawn_targets: a live reply refreshes the blocks it carries and keeps the ones it omits (account never rides recent_folders)', async (t) => {
  const { s, alice, agDev, clientToken, agent } = await fleet(t)
  agent.send({ op: 'box_status', limits: LIMITS, disk: { free_bytes: 1, total_bytes: 100 }, account: { email: 'alice@example.com' } })
  await new Promise((r) => setTimeout(r, 80))
  const before = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.deepEqual(before.account, { email: 'alice@example.com' })
  await new Promise((r) => setTimeout(r, 5))
  // The recent_folders reply carries activity and a newer disk, no limits, no account.
  const answer = agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders', 3000)
    .then((req) => agent.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [], activity: ACTIVITY, disk: DISK } }))
  agent.send({ op: 'spawn_targets', request_id: 'q2' })
  await answer
  await agent.waitFor((f) => f.kind === 'spawn' && f.event === 'targets', 5000)
  const after = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.deepEqual(after.activity, ACTIVITY, 'carried block refreshed')
  assert.deepEqual(after.disk, DISK, 'carried block replaced, not merged inside')
  assert.deepEqual(after.limits, LIMITS, 'omitted block kept')
  assert.deepEqual(after.account, { email: 'alice@example.com' }, 'account kept: recent_folders never carries it')
  assert.equal(after.reported_at, before.reported_at, 'a recent_folders reply does not advance reported_at')
  const devs = await s.http('/devices', { token: clientToken })
  const row = devs.json.devices.find((d) => d.device_id === agDev.deviceId)
  assert.deepEqual(row.status.account, { email: 'alice@example.com' })
  assert.deepEqual(row.status.limits, LIMITS)
})

test('spawn_targets: a recent_folders reply with newer vitals leaves reported_at, and the listing carries the stored one', async (t) => {
  const { s, alice, agDev, agent } = await fleet(t)
  agent.send({ op: 'box_status', limits: LIMITS, disk: DISK })
  await new Promise((r) => setTimeout(r, 80))
  const before = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  await new Promise((r) => setTimeout(r, 20))
  const answer = agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders', 3000)
    .then((req) => agent.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [], vitals: VITALS } }))
  agent.send({ op: 'spawn_targets', request_id: 'q-vitals' })
  await answer
  const reply = await agent.waitFor((f) => f.kind === 'spawn' && f.event === 'targets' && f.request_id === 'q-vitals', 5000)
  const me = reply.boxes.find((b) => b.device_id === agDev.deviceId)
  const after = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.deepEqual(after.vitals, VITALS, 'the newer vitals were kept')
  assert.deepEqual(after.limits, LIMITS)
  assert.equal(after.reported_at, before.reported_at, 'older limits and disk are not stamped as freshly reported')
  assert.equal(me.reported_at, before.reported_at)
})

test('spawn_targets: a box_status that lands while recent_folders is in flight wins over the delayed reply', async (t) => {
  const { s, alice, agDev, agent } = await fleet(t)
  const NEWER = { ...LIMITS, lines: [{ id: '5h', label: 'Current session', percent: 77, resets: 'in 1h' }] }
  let reportedAt = null
  const answer = agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders', 3000)
    .then(async (req) => {
      // RPC issued; the bridge's own report arrives before it answers.
      agent.send({ op: 'box_status', limits: NEWER, account: { email: 'alice@example.com' } })
      await new Promise((r) => setTimeout(r, 80))
      reportedAt = deviceStatuses(s.db, alice.id).get(agDev.deviceId).reported_at
      agent.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [], limits: LIMITS, disk: DISK } })
    })
  agent.send({ op: 'spawn_targets', request_id: 'q3' })
  await answer
  const reply = await agent.waitFor((f) => f.kind === 'spawn' && f.event === 'targets', 5000)
  const me = reply.boxes.find((b) => b.device_id === agDev.deviceId)
  assert.deepEqual(me.limits, NEWER, 'the listing carries the newer report, not the stale reply')
  assert.equal(me.reported_at, reportedAt)
  assert.equal('disk' in me, false, 'the stale reply contributes nothing')
  const stored = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.deepEqual(stored.limits, NEWER, 'the stale reply did not overwrite the row')
  assert.deepEqual(stored.account, { email: 'alice@example.com' })
  assert.equal(stored.reported_at, reportedAt)
})

const VITALS = { cpu_pct: 37, ram_pct: 61.5, sampled_at_ms: 1758460000000 }

test('box_status vitals: kept on a full report, and a vitals-only report refreshes them without erasing the other blocks', async (t) => {
  const { s, alice, agDev, clientToken, agent, client } = await fleet(t)
  agent.send({ op: 'box_status', limits: LIMITS, disk: DISK, vitals: VITALS, logins: LOGINS })
  const first = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(first.vitals, VITALS)
  assert.deepEqual(first.limits, LIMITS)
  client.frames.length = 0

  const later = { cpu_pct: 90, ram_pct: 62, sampled_at_ms: 1758460045000 }
  agent.send({ op: 'box_status', vitals: later })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  // Fanned as the merged row: new vitals plus the stored blocks.
  assert.deepEqual(live.vitals, later)
  assert.deepEqual(live.logins, LOGINS)
  assert.deepEqual(live.limits, LIMITS)
  assert.deepEqual(live.disk, DISK)
  // Stored row keeps limits and disk, takes the new vitals.
  const stored = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.deepEqual(stored.vitals, later)
  assert.deepEqual(stored.logins, LOGINS)
  assert.deepEqual(stored.limits, LIMITS)
  assert.deepEqual(stored.disk, DISK)
  assert.equal(stored.reported_at, first.reported_at)
  assert.equal(live.reported_at, first.reported_at)
  // A client that connects later reads them from /devices and /roster.
  const devs = await s.http('/devices', { token: clientToken })
  const row = devs.json.devices.find((d) => d.device_id === agDev.deviceId)
  assert.deepEqual(row.status.vitals, later)
  assert.deepEqual(row.status.logins, LOGINS)
  assert.deepEqual(row.status.limits, LIMITS)
  const roster = await s.http('/roster', { token: clientToken })
  assert.deepEqual(roster.json.agents.find((d) => d.device_id === agDev.deviceId).status.vitals, later)
  assert.deepEqual(roster.json.agents.find((d) => d.device_id === agDev.deviceId).status.logins, LOGINS)
})

test('box_status vitals: a vitals-only report is a valid report on its own, and a malformed block is dropped', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t)
  agent.send({ op: 'box_status', vitals: VITALS })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(live.vitals, VITALS)
  assert.deepEqual(deviceStatuses(s.db, alice.id).get(agDev.deviceId).vitals, VITALS)
  agent.frames.length = 0
  // Out of range, wrong type, missing time, bad time: each leaves nothing valid.
  for (const bad of [
    { cpu_pct: 101, ram_pct: 5, sampled_at_ms: 1758460000000 },
    { cpu_pct: -1, ram_pct: 5, sampled_at_ms: 1758460000000 },
    { cpu_pct: '5', ram_pct: 5, sampled_at_ms: 1758460000000 },
    { cpu_pct: 5, ram_pct: 5 },
    { cpu_pct: 5, ram_pct: 5, sampled_at_ms: 1.5 },
    { cpu_pct: 5, ram_pct: 5, sampled_at_ms: 1e17 },
    [1, 2, 3],
  ]) {
    agent.send({ op: 'box_status', vitals: bad })
    const err = await agent.waitFor((f) => f.kind === 'control' && f.op === 'error')
    assert.equal(err.code, 'bad_request')
    agent.frames.length = 0
  }
  // A bad vitals block does not cost the rest of the report; extra keys are not copied.
  client.frames.length = 0
  agent.send({ op: 'box_status', disk: DISK, vitals: { ...VITALS, cpu_pct: 200, extra: 'x' } })
  const partial = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(partial.disk, DISK)
  assert.equal('vitals' in partial, false)
  agent.send({ op: 'box_status', disk: DISK, vitals: { ...VITALS, extra: 'x' } })
  const copied = await client.waitFor((f) => f.kind === 'box_status' && f.vitals)
  assert.deepEqual(copied.vitals, VITALS)
})

test('box_status vitals: a vitals-only report broadcasts the full merged row and leaves reported_at alone; a full report moves it', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t)
  agent.send({ op: 'box_status', activity: ACTIVITY, limits: LIMITS, disk: DISK, vitals: VITALS })
  const full = await client.waitFor((f) => f.kind === 'box_status')
  client.frames.length = 0
  await new Promise((r) => setTimeout(r, 15))

  const later = { cpu_pct: 12, ram_pct: 40, sampled_at_ms: 1758460045000 }
  agent.send({ op: 'box_status', vitals: later })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(live.activity, ACTIVITY)
  assert.deepEqual(live.limits, LIMITS)
  assert.deepEqual(live.disk, DISK)
  assert.deepEqual(live.vitals, later)
  assert.equal(live.reported_at, full.reported_at)
  const stored = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.equal(stored.reported_at, full.reported_at)
  assert.equal(stored.vitals.sampled_at_ms, later.sampled_at_ms)
  client.frames.length = 0

  await new Promise((r) => setTimeout(r, 15))
  agent.send({ op: 'box_status', limits: LIMITS })
  const next = await client.waitFor((f) => f.kind === 'box_status')
  assert.ok(next.reported_at > full.reported_at)
  assert.equal(deviceStatuses(s.db, alice.id).get(agDev.deviceId).reported_at, next.reported_at)
})

test('box_status: plugins as { name, methods } are stored and fanned out; bare names normalise; junk drops only that block', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t)
  agent.send({
    op: 'box_status',
    disk: DISK,
    plugins: [
      { name: 'alpha', methods: ['x_alpha_one', 'x_alpha_two'] },
      'beta',
      { name: 'alpha', methods: ['x_alpha_three'] },
      { name: 'gamma' },
    ],
  })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  const want = [
    { name: 'alpha', methods: ['x_alpha_one', 'x_alpha_two'] },
    { name: 'beta', methods: [] },
    { name: 'gamma', methods: [] },
  ]
  assert.deepEqual(live.plugins, want)
  assert.deepEqual(deviceStatuses(s.db, alice.id).get(agDev.deviceId).plugins, want)
  client.frames.length = 0
  const tooMany = Array.from({ length: 33 }, (_, i) => `p${i}`)
  const junks = [
    'alpha', [1], ['x'.repeat(33)], [''], tooMany, ['Alpha'], ['a-b'], [{ methods: [] }],
    [{ name: 'alpha', methods: 'x_alpha_one' }],
    [{ name: 'alpha', methods: [1] }],
    [{ name: 'alpha', methods: ['x_beta_one'] }],
    [{ name: 'alpha', methods: ['x_alpha_'] }],
    [{ name: 'alpha', methods: ['x_alpha_' + 'm'.repeat(57)] }],
    [{ name: 'alpha', methods: Array.from({ length: 65 }, (_, i) => `x_alpha_m${i}`) }],
    [['alpha']],
  ]
  for (const junk of junks) {
    agent.send({ op: 'box_status', disk: DISK, plugins: junk })
    const f = await client.waitFor((x) => x.kind === 'box_status')
    assert.equal('plugins' in f, false, JSON.stringify(junk).slice(0, 40))
    assert.deepEqual(f.disk, DISK)
    client.frames.length = 0
  }
})

test('box_status keeps per-provider as_of, the Claude org id and the Codex account; malformed ones drop alone', async (t) => {
  const { s, alice, agDev, clientToken, agent, client } = await fleet(t)
  const limits = { ...LIMITS, claude: { as_of: LIMITS.as_of + 5 }, codex: { as_of: LIMITS.as_of } }
  agent.send({ op: 'box_status', limits, account: { email: 'alice@example.com', org_id: 'org-1' }, codex_account: { id: 'acct-1', email: 'carol@example.com', plan: 'pro', extra: 'x' } })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(live.limits, limits)
  assert.deepEqual(live.account, { email: 'alice@example.com', org_id: 'org-1' })
  assert.deepEqual(live.codex_account, { id: 'acct-1', email: 'carol@example.com', plan: 'pro' })
  const devs = await s.http('/devices', { token: clientToken })
  const row = devs.json.devices.find((d) => d.device_id === agDev.deviceId)
  assert.deepEqual(row.status.limits, limits)
  assert.deepEqual(row.status.codex_account, { id: 'acct-1', email: 'carol@example.com', plan: 'pro' })
  client.frames.length = 0
  agent.send({ op: 'box_status', limits: { ...LIMITS, claude: { as_of: 'soon' }, codex: { as_of: -1 } }, account: { email: 'alice@example.com', org_id: 7 }, codex_account: { plan: 'pro' } })
  const next = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(next.limits, LIMITS)
  assert.deepEqual(next.account, { email: 'alice@example.com' })
  assert.equal('codex_account' in next, false)
  assert.equal(deviceStatuses(s.db, alice.id).get(agDev.deviceId).codex_account, undefined)
})

const FULL_VITALS = { ...VITALS, load_1: 3.1, load_5: 2.75, cores: 8, mem_free_bytes: 4500000000, mem_total_bytes: 17179869184 }

test('box_status vitals: load averages, core count and memory ride along; a bad group is dropped on its own', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t)
  agent.send({ op: 'box_status', vitals: { ...FULL_VITALS, extra: 'x' } })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(live.vitals, FULL_VITALS, 'every known key kept, extra keys not copied')
  assert.deepEqual(deviceStatuses(s.db, alice.id).get(agDev.deviceId).vitals, FULL_VITALS)
  const memOnly = { ...VITALS, mem_free_bytes: FULL_VITALS.mem_free_bytes, mem_total_bytes: FULL_VITALS.mem_total_bytes }
  const loadOnly = { ...VITALS, load_1: 3.1, load_5: 2.75, cores: 8 }
  for (const [sent, kept] of [
    // Load group: negative, not finite, a missing member, cores not a positive integer.
    [{ ...FULL_VITALS, load_1: -1 }, memOnly],
    [{ ...FULL_VITALS, load_5: 'high' }, memOnly],
    [{ ...FULL_VITALS, load_5: undefined }, memOnly],
    [{ ...FULL_VITALS, cores: 0 }, memOnly],
    [{ ...FULL_VITALS, cores: 2.5 }, memOnly],
    // Memory group: free above total, zero total, unsafe integer, a missing member.
    [{ ...FULL_VITALS, mem_free_bytes: FULL_VITALS.mem_total_bytes + 1 }, loadOnly],
    [{ ...FULL_VITALS, mem_free_bytes: 0, mem_total_bytes: 0 }, loadOnly],
    [{ ...FULL_VITALS, mem_total_bytes: 2 ** 60 }, loadOnly],
    [{ ...FULL_VITALS, mem_free_bytes: undefined }, loadOnly],
    // An older bridge: just the percentages.
    [VITALS, VITALS],
  ]) {
    client.frames.length = 0
    agent.send({ op: 'box_status', vitals: sent })
    const f = await client.waitFor((fr) => fr.kind === 'box_status')
    assert.deepEqual(f.vitals, kept)
  }
  // The core keys stay all-or-nothing: good load and memory cannot carry a bad percentage.
  agent.frames.length = 0
  agent.send({ op: 'box_status', vitals: { ...FULL_VITALS, cpu_pct: 101 } })
  const err = await agent.waitFor((f) => f.kind === 'control' && f.op === 'error')
  assert.equal(err.code, 'bad_request')
})

test('spawn_targets: every box is listed with its stored vitals (load, cores, memory and sample time)', async (t) => {
  const { s, agDev, otherDev, agent } = await fleet(t)
  const opal = await makeWsClient(s.base, { token: otherDev.token, cursor: null })
  await opal.waitFor((f) => f.op === 'hello_ok')
  const OPAL_VITALS = { ...FULL_VITALS, load_1: 9.5, sampled_at_ms: 1758460001000 }
  opal.send({ op: 'box_status', disk: DISK, vitals: OPAL_VITALS })
  await new Promise((r) => setTimeout(r, 80))
  opal.close()
  await new Promise((r) => setTimeout(r, 80))
  // jade reports vitals on its own (box_status), then answers recent_folders without them.
  agent.send({ op: 'box_status', vitals: FULL_VITALS })
  await new Promise((r) => setTimeout(r, 80))
  const answer = agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders', 3000)
    .then((req) => agent.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [], activity: ACTIVITY } }))
  agent.send({ op: 'spawn_targets', request_id: 'q4' })
  await answer
  const reply = await agent.waitFor((f) => f.kind === 'spawn' && f.event === 'targets', 5000)
  const me = reply.boxes.find((b) => b.device_id === agDev.deviceId)
  assert.equal(me.online, true)
  assert.deepEqual(me.vitals, FULL_VITALS, 'online box: the stored vitals from its own box_status')
  const asleep = reply.boxes.find((b) => b.device_id === otherDev.deviceId)
  assert.equal(asleep.online, false)
  assert.deepEqual(asleep.vitals, OPAL_VITALS, 'offline box: its last vitals, with their own sample time')
})

test('spawn_targets: a vitals sample that lands while recent_folders is in flight is listed; an older one in the reply is not merged over it', async (t) => {
  const { s, alice, agDev, agent } = await fleet(t)
  agent.send({ op: 'box_status', limits: LIMITS, vitals: FULL_VITALS })
  await new Promise((r) => setTimeout(r, 80))
  const NEWER = { ...FULL_VITALS, load_1: 11.5, sampled_at_ms: FULL_VITALS.sampled_at_ms + 45000 }
  const answer = agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders', 3000)
    .then(async (req) => {
      // A vitals-only sample (reported_at unchanged), then a reply carrying an older sample.
      agent.send({ op: 'box_status', vitals: NEWER })
      await new Promise((r) => setTimeout(r, 80))
      agent.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [], activity: ACTIVITY, vitals: FULL_VITALS } })
    })
  agent.send({ op: 'spawn_targets', request_id: 'q5' })
  await answer
  const reply = await agent.waitFor((f) => f.kind === 'spawn' && f.event === 'targets', 5000)
  const me = reply.boxes.find((b) => b.device_id === agDev.deviceId)
  assert.deepEqual(me.vitals, NEWER, 'the newer sample is listed')
  const stored = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.deepEqual(stored.vitals, NEWER, 'the older reply sample was not merged over it')
  assert.deepEqual(stored.activity, ACTIVITY, 'the rest of the reply was still merged')
})

test('spawn_targets: a full box_status mid-RPC is listed even when the reply carries only older vitals', async (t) => {
  const { agDev, agent } = await fleet(t)
  const NEWER = { ...FULL_VITALS, sampled_at_ms: FULL_VITALS.sampled_at_ms + 45000 }
  const answer = agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders', 3000)
    .then(async (req) => {
      agent.send({ op: 'box_status', limits: LIMITS, disk: DISK, vitals: NEWER })
      await new Promise((r) => setTimeout(r, 80))
      agent.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { folders: [], vitals: FULL_VITALS } })
    })
  agent.send({ op: 'spawn_targets', request_id: 'q6' })
  await answer
  const reply = await agent.waitFor((f) => f.kind === 'spawn' && f.event === 'targets', 5000)
  const me = reply.boxes.find((b) => b.device_id === agDev.deviceId)
  assert.deepEqual(me.vitals, NEWER)
  assert.deepEqual(me.limits, LIMITS, 'the mid-RPC report is listed')
  assert.deepEqual(me.disk, DISK)
  assert.ok(Number.isInteger(me.reported_at))
})

test('box_status keeps per-provider as_of, the Claude org id and the Codex account; malformed ones drop alone', async (t) => {
  const { s, alice, agDev, clientToken, agent, client } = await fleet(t)
  const limits = { ...LIMITS, claude: { as_of: LIMITS.as_of + 5 }, codex: { as_of: LIMITS.as_of } }
  agent.send({ op: 'box_status', limits, account: { email: 'alice@example.com', org_id: 'org-1' }, codex_account: { id: 'acct-1', email: 'carol@example.com', plan: 'pro', extra: 'x' } })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(live.limits, limits)
  assert.deepEqual(live.account, { email: 'alice@example.com', org_id: 'org-1' })
  assert.deepEqual(live.codex_account, { id: 'acct-1', email: 'carol@example.com', plan: 'pro' })
  const devs = await s.http('/devices', { token: clientToken })
  const row = devs.json.devices.find((d) => d.device_id === agDev.deviceId)
  assert.deepEqual(row.status.limits, limits)
  assert.deepEqual(row.status.codex_account, { id: 'acct-1', email: 'carol@example.com', plan: 'pro' })
  client.frames.length = 0
  agent.send({ op: 'box_status', limits: { ...LIMITS, claude: { as_of: 'soon' }, codex: { as_of: -1 } }, account: { email: 'alice@example.com', org_id: 7 }, codex_account: { plan: 'pro' } })
  const next = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(next.limits, LIMITS)
  assert.deepEqual(next.account, { email: 'alice@example.com' })
  assert.equal('codex_account' in next, false)
  assert.equal(deviceStatuses(s.db, alice.id).get(agDev.deviceId).codex_account, undefined)
})

test('spawn_targets: two overlapping recent_folders RPCs to one box; the older reply landing second is not merged over the newer', async (t) => {
  const { s, alice, agDev, otherDev, agent } = await fleet(t)
  const opal = await makeWsClient(s.base, { token: otherDev.token, cursor: null })
  await opal.waitFor((f) => f.op === 'hello_ok')
  t.after(() => opal.close())
  const OLD = { ...LIMITS, lines: [{ id: '5h', label: 'Current session', percent: 11, resets: 'in 3h' }] }
  const NEWER = { ...LIMITS, lines: [{ id: '5h', label: 'Current session', percent: 88, resets: 'in 1h' }] }
  // jade already has a stored report (a box with none gets a stamp from the
  // first merge, which would hide the ordering problem), older than both RPCs.
  agent.send({ op: 'box_status', limits: LIMITS, account: { email: 'alice@example.com' } })
  await new Promise((r) => setTimeout(r, 80))
  // opal answers every recent_folders it is asked, with folders only.
  const answered = new Set()
  const iv = setInterval(() => {
    for (const f of opal.frames) {
      if (f.kind === 'rpc' && f.request?.method === 'recent_folders' && !answered.has(f.request.request_id)) {
        answered.add(f.request.request_id)
        opal.send({ op: 'agent_response', request_id: f.request.request_id, to_device_id: 0, ok: true, result: { folders: [] } })
      }
    }
  }, 10)
  t.after(() => clearInterval(iv))
  // Caller A (jade) asks first; jade gets the older RPC for itself.
  agent.send({ op: 'spawn_targets', request_id: 'qa' })
  const first = await agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders', 3000)
  await new Promise((r) => setTimeout(r, 20))
  // Caller B (opal) asks later; jade gets the newer RPC.
  opal.send({ op: 'spawn_targets', request_id: 'qb' })
  const second = await agent.waitFor((f) => f.kind === 'rpc' && f.request?.method === 'recent_folders' && f.request.request_id !== first.request.request_id, 3000)
  // The newer RPC's reply lands first, then the older one's.
  agent.send({ op: 'agent_response', request_id: second.request.request_id, to_device_id: 0, ok: true, result: { folders: [], limits: NEWER } })
  await opal.waitFor((f) => f.kind === 'spawn' && f.event === 'targets' && f.request_id === 'qb', 5000)
  agent.send({ op: 'agent_response', request_id: first.request.request_id, to_device_id: 0, ok: true, result: { folders: [], limits: OLD, disk: DISK } })
  const reply = await agent.waitFor((f) => f.kind === 'spawn' && f.event === 'targets' && f.request_id === 'qa', 5000)
  const me = reply.boxes.find((b) => b.device_id === agDev.deviceId)
  assert.deepEqual(me.limits, NEWER, 'the older reply does not replace the newer limits')
  assert.equal('disk' in me, false, 'the older reply contributes nothing')
  const stored = deviceStatuses(s.db, alice.id).get(agDev.deviceId)
  assert.deepEqual(stored.limits, NEWER)
  assert.equal(stored.disk ?? null, null)
})

test('login health validates each provider independently and copies only known fields', () => {
  const checked_at = LIMITS.as_of
  const broken = { state: 'expired', checked_at, since: checked_at - 100 }
  assert.deepEqual(sanitizeBoxLogins({
    claude: { ...LOGINS.claude, since: checked_at, extra: true },
    codex: { ...broken, expires_at: checked_at, extra: true },
    other: broken,
  }), { claude: LOGINS.claude, codex: broken })
  for (const bad of [null, [], 'ok', {}, { state: 'unknown', checked_at }, { state: 'ok' }]) {
    assert.equal(sanitizeBoxLogins({ claude: bad }), null)
    assert.deepEqual(sanitizeBoxLogins({ claude: bad, codex: broken }), { codex: broken })
  }
  for (const bad of [0, -1, 1.5, '1', null, 8640000000000001]) {
    for (const field of ['checked_at', 'since', 'expires_at']) {
      assert.deepEqual(sanitizeBoxLogins({ claude: { ...broken, [field]: bad }, codex: broken }), { codex: broken })
    }
  }
  for (const bad of [null, [], 'ok', {}, { other: broken }]) assert.equal(sanitizeBoxLogins(bad), null)
  assert.deepEqual(sanitizeBoxLogins({ claude: { state: 'ok', checked_at: 8640000000000000 } }), {
    claude: { state: 'ok', checked_at: 8640000000000000 },
  })
})

// The notice's human time, as src/sharing-events.js writes it.
const loginTime = (ms) => `${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' }).format(ms)} UTC`

test('box_status login notices deduplicate broken streaks, close on recovery and alert again for a new streak', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t, 'box-a')
  const pushes = []
  t.mock.method(s.pushPipeline, 'onAppend', (...args) => pushes.push(args))
  const since = LIMITS.as_of
  const checked_at = since + 100
  const claude = { state: 'expired', checked_at, since }
  const codex = { state: 'logged_out', checked_at, since }
  const notices = () => s.db.prepare("SELECT * FROM items WHERE user_id=? AND (idem_key LIKE 'login-broken:%' OR idem_key LIKE '%:claude-login-expired-%') ORDER BY num").all(alice.id)
  async function report(blocks) {
    client.frames.length = 0
    agent.send({ op: 'box_status', ...blocks })
    return client.waitFor((f) => f.kind === 'box_status')
  }
  // Both logins worked before they broke.
  await report({ logins: { claude: { state: 'ok', checked_at: since - 100 }, codex: { state: 'ok', checked_at: since - 100 } } })
  const first = await report({ logins: { claude, codex } })
  assert.deepEqual(first.logins, { claude, codex })
  const [a, b] = notices()
  assert.equal(notices().length, 2)
  assert.deepEqual(pushes.map(([userId, event, origin]) => [userId, event.payload.item_id, origin]), [[alice.id, a.id, null], [alice.id, b.id, null]])
  assert.equal(a.title, 'Claude on box-a needs you to sign in again')
  assert.equal(b.title, 'Codex on box-a needs you to sign in again')
  for (const [notice, provider, command] of [[a, 'claude', 'claude auth login'], [b, 'codex', 'codex login --device-auth']]) {
    assert.equal(notice.idem_key, provider === 'claude'
      ? `${agDev.deviceId}:claude-login-expired-${new Date(since).toISOString().split('T')[0]}`
      : `login-broken:${agDev.deviceId}:${provider}:${since}`)
    assert.equal(notice.kind, 'notice')
    assert.equal(notice.created_by, 'agent')
    assert.equal(notice.awaiting, 'user')
    assert.equal(notice.state, 'open')
    assert.ok(!notice.body.includes(command) && !notice.body.includes('/login'))
    assert.ok(notice.body.includes(`signed out at ${loginTime(since)}.`))
    assert.ok(client.frames.some((f) => f.type === 'item' && f.payload.action === 'created' && f.payload.item_id === notice.id))
  }
  assert.ok(a.body.includes('tap Log in'))
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agDev.deviceId })
  const duplicate = await s.http('/items', {
    method: 'POST', token: agDev.token,
    headers: { 'idempotency-key': a.idem_key.split(':')[1] },
    body: { kind: 'notice', title: 'Claude login expired', convo_id: 'c1' },
  })
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.json.item.id, a.id)
  await report({ logins: { claude: { ...claude, checked_at: checked_at + 1 }, codex } })
  assert.equal(notices().length, 2)
  assert.equal(client.frames.some((f) => f.type === 'item' && f.payload.action === 'created'), false)
  await report({ vitals: VITALS })
  assert.equal(notices().length, 2)
  const recovered = { state: 'ok', checked_at: checked_at + 200 }
  await report({ logins: { claude: recovered } })
  assert.equal(notices()[0].state, 'closed')
  assert.equal(notices()[0].resolution, 'done')
  assert.equal(notices()[1].state, 'open', 'absent provider is not recovered')
  const marker = await client.waitFor((f) => f.type === 'item' && f.payload.action === 'closed' && f.payload.item_id === a.id)
  assert.equal(marker.payload.comment.body, `Claude is signed in again (since ${loginTime(recovered.checked_at)}).`)
  await report({ logins: { claude } })
  assert.equal(notices().length, 2, 'same streak never creates another notice even after closure')
  await report({ logins: { claude: { ...claude, since: checked_at + 300, checked_at: checked_at + 400 } } })
  assert.equal(notices().length, 2, 'a new Claude break on the same UTC day is deduplicated')
  await report({ logins: { claude: { state: 'ok', checked_at: checked_at + 86400000 - 100 } } })
  await report({ logins: { claude: { ...claude, since: since + 86400000, checked_at: checked_at + 86400000 } } })
  assert.equal(notices().length, 3)
  assert.equal(notices()[2].state, 'open')
  assert.equal(pushes.length, 3, 'only new breaks push')
  await report({ logins: { codex: recovered } })
  assert.equal(notices()[1].resolution, 'done')
  assert.equal(notices()[2].state, 'open')
})

test('box_status login notices survive a bridge restart mid-break and a break across UTC midnight', async (t) => {
  const { s, alice, agent, client } = await fleet(t, 'box-a')
  const pushes = []
  t.mock.method(s.pushPipeline, 'onAppend', (...args) => pushes.push(args))
  const since = Date.parse('2025-09-21T23:50:00Z')
  const notices = () => s.db.prepare("SELECT * FROM items WHERE user_id=? AND (idem_key LIKE 'login-broken:%' OR idem_key LIKE '%:claude-login-expired-%') ORDER BY num").all(alice.id)
  async function report(logins) {
    client.frames.length = 0
    agent.send({ op: 'box_status', logins })
    await client.waitFor((f) => f.kind === 'box_status')
  }
  await report({ claude: { state: 'ok', checked_at: since - 1000 }, codex: { state: 'ok', checked_at: since - 1000 } })
  await report({
    claude: { state: 'expired', since, checked_at: since + 1000 },
    codex: { state: 'expired', since, checked_at: since + 1000 },
  })
  assert.equal(notices().length, 2)
  assert.equal(pushes.length, 2)
  // The bridge restarts after midnight UTC: both trackers start a new streak
  // for the same unbroken outage.
  const restarted = Date.parse('2025-09-22T00:20:00Z')
  await report({
    claude: { state: 'expired', since: restarted, checked_at: restarted + 1000 },
    codex: { state: 'expired', since: restarted, checked_at: restarted + 1000 },
  })
  // And another restart later the same day.
  await report({
    claude: { state: 'logged_out', since: restarted + 3600000, checked_at: restarted + 3601000 },
    codex: { state: 'logged_out', since: restarted + 3600000, checked_at: restarted + 3601000 },
  })
  assert.equal(notices().length, 2, 'one open notice per box and provider')
  assert.equal(pushes.length, 2, 'no extra pushes')
  assert.equal(client.frames.some((f) => f.type === 'item' && f.payload.action === 'created'), false)
  // After recovery, a later break files a new notice.
  await report({ codex: { state: 'ok', checked_at: restarted + 7200000 } })
  s.db.prepare("UPDATE users SET time_zone='America/New_York' WHERE id=?").run(alice.id)
  const later = restarted + 2 * 86400000
  await report({ codex: { state: 'expired', since: later, checked_at: later + 1000 } })
  assert.equal(notices().length, 3)
  assert.match(notices().at(-1).body, /Sep 23, 2025, 8:20 PM EDT/)
  assert.equal(pushes.length, 3)
})

test('bridge-filed Claude notice deduplicates journal notice and recovery closes both key formats on only that box', async (t) => {
  const { s, alice, agDev, otherDev, agent, client } = await fleet(t, 'box-a')
  const pushes = []
  t.mock.method(s.pushPipeline, 'onAppend', (...args) => pushes.push(args))
  const since = Date.parse('2025-09-21T23:59:59Z')
  const checked_at = since + 2000
  const key = 'claude-login-expired-2025-09-21'
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agDev.deviceId })
  const bridge = await s.http('/items', {
    method: 'POST', token: agDev.token,
    headers: { 'idempotency-key': key },
    body: { kind: 'notice', title: 'Claude login expired', convo_id: 'c1' },
  })
  assert.equal(bridge.status, 201)
  const seed = (idemKey) => createItem(s.db, {
    userId: alice.id, kind: 'notice', title: 'Login broken', body: '',
    originConvoId: 'c1', originDeviceId: agDev.deviceId, createdBy: 'agent', idemKey,
  }).item
  const legacy = seed(`login-broken:${agDev.deviceId}:claude:${since}`)
  const codex = seed(`login-broken:${agDev.deviceId}:codex:${since}`)
  const other = seed(`${otherDev.deviceId}:${key}`)
  const row = (id) => s.db.prepare('SELECT * FROM items WHERE id=?').get(id)
  assert.equal(row(bridge.json.item.id).idem_key, `${agDev.deviceId}:${key}`)
  const pushCount = pushes.length
  async function report(claude) {
    client.frames.length = 0
    agent.send({ op: 'box_status', logins: { claude } })
    await client.waitFor((f) => f.kind === 'box_status')
  }
  await report({ state: 'expired', since, checked_at })
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM items').get().n, 4)
  assert.equal(pushes.length, pushCount)
  assert.equal(client.frames.some((f) => f.type === 'item' && f.payload.action === 'created'), false)
  await report({ state: 'ok', checked_at: checked_at + 100 })
  for (const id of [bridge.json.item.id, legacy.id]) {
    assert.equal(row(id).state, 'closed')
    assert.equal(row(id).resolution, 'done')
    const marker = await client.waitFor((f) => f.type === 'item' && f.payload.action === 'closed' && f.payload.item_id === id)
    assert.equal(marker.payload.comment.body, `Claude is signed in again (since ${loginTime(checked_at + 100)}).`)
  }
  for (const id of [codex.id, other.id]) assert.equal(row(id).state, 'open')
})

test('box_status files no login notice for a provider the box has never had working, across bridge restarts', async (t) => {
  // A box with Codex installed but never logged in reports "logged out"
  // with a new `since` after every bridge restart. That box does not use
  // Codex: nothing broke, so nothing is filed.
  const { s, alice, agent, client } = await fleet(t, 'box-a')
  const pushes = []
  t.mock.method(s.pushPipeline, 'onAppend', (...args) => pushes.push(args))
  const notices = () => s.db.prepare("SELECT * FROM items WHERE user_id=? AND kind='notice'").all(alice.id)
  async function report(logins) {
    client.frames.length = 0
    agent.send({ op: 'box_status', logins })
    await client.waitFor((f) => f.kind === 'box_status')
  }
  const start = Date.parse('2025-09-21T05:00:00Z')
  for (const hours of [0, 12, 16, 17]) {
    const at = start + hours * 3600000
    await report({ claude: { state: 'ok', checked_at: at + 1000 }, codex: { state: 'logged_out', since: at, checked_at: at + 1000 } })
  }
  assert.equal(notices().length, 0)
  assert.equal(pushes.length, 0)
  // Once Codex has worked on that box, a break is news.
  await report({ codex: { state: 'ok', checked_at: start + 18 * 3600000 } })
  await report({ codex: { state: 'expired', since: start + 19 * 3600000, checked_at: start + 19 * 3600000 } })
  assert.equal(notices().length, 1)
  assert.equal(notices()[0].title, 'Codex on box-a needs you to sign in again')
  assert.equal(pushes.length, 1)
})

test('box_status files one login notice per break even after the user closes it and the bridge restarts', async (t) => {
  const { s, alice, agent, client } = await fleet(t, 'box-a')
  const pushes = []
  t.mock.method(s.pushPipeline, 'onAppend', (...args) => pushes.push(args))
  const notices = () => s.db.prepare("SELECT * FROM items WHERE user_id=? AND kind='notice' ORDER BY num").all(alice.id)
  async function report(logins) {
    client.frames.length = 0
    agent.send({ op: 'box_status', logins })
    await client.waitFor((f) => f.kind === 'box_status')
  }
  const start = Date.parse('2025-09-21T05:00:00Z')
  await report({ codex: { state: 'ok', checked_at: start } })
  await report({ codex: { state: 'logged_out', since: start + 1000, checked_at: start + 2000 } })
  assert.equal(notices().length, 1)
  // The user taps Seen.
  assert.ok(closeItem(s.db, { userId: alice.id, itemId: notices()[0].id, resolution: 'done', author: 'user', deviceId: 0 }))
  // The bridge restarts several times, each time reporting the same break
  // as a new streak, on this day and the next.
  for (const hours of [5, 12, 30]) {
    const at = start + hours * 3600000
    await report({ codex: { state: 'logged_out', since: at, checked_at: at + 1000 } })
  }
  assert.equal(notices().length, 1, 'no new notice for the same break')
  assert.equal(notices()[0].state, 'closed', 'the closed notice stays closed')
  assert.equal(pushes.length, 1)
  // Fixed, then broken again: one new notice.
  await report({ codex: { state: 'ok', checked_at: start + 40 * 3600000 } })
  await report({ codex: { state: 'logged_out', since: start + 41 * 3600000, checked_at: start + 41 * 3600000 } })
  await report({ codex: { state: 'logged_out', since: start + 42 * 3600000, checked_at: start + 42 * 3600000 } })
  assert.equal(notices().length, 2)
  assert.equal(notices()[1].state, 'open')
  assert.equal(pushes.length, 2)
})

test('box_status: a Claude login that breaks again the same UTC day is still noticed on a later day', async (t) => {
  // The Claude notice key is per UTC day, so a second break that day brings
  // back the first break's (recovered) notice. That must not count as the
  // second break's notice.
  const { s, alice, agent, client } = await fleet(t, 'box-a')
  const notices = () => s.db.prepare("SELECT * FROM items WHERE user_id=? AND kind='notice' ORDER BY num").all(alice.id)
  async function report(logins) {
    client.frames.length = 0
    agent.send({ op: 'box_status', logins })
    await client.waitFor((f) => f.kind === 'box_status')
  }
  const day = Date.parse('2025-09-21T08:00:00Z')
  await report({ claude: { state: 'ok', checked_at: day } })
  await report({ claude: { state: 'expired', since: day + 1000, checked_at: day + 2000 } })
  await report({ claude: { state: 'ok', checked_at: day + 3000 } })
  assert.equal(notices()[0].state, 'closed')
  await report({ claude: { state: 'expired', since: day + 4000, checked_at: day + 5000 } })
  assert.equal(notices().length, 1, 'the daily key holds the second break back on the first day')
  const next = day + 86400000
  await report({ claude: { state: 'expired', since: next, checked_at: next + 1000 } })
  assert.equal(notices().length, 2)
  assert.equal(notices()[1].state, 'open')
  await report({ claude: { state: 'expired', since: next + 3600000, checked_at: next + 3601000 } })
  assert.equal(notices().length, 2, 'and then once only')
})

test('box_status counts a notice filed before the journal remembered logins as this break\'s notice', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t, 'box-a')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agDev.deviceId })
  const since = Date.parse('2025-09-21T10:00:00Z')
  createItem(s.db, {
    userId: alice.id, kind: 'notice', title: 'box-a: not logged in to Codex', body: '',
    originConvoId: 'c1', originDeviceId: 0, createdBy: 'agent', idemKey: `login-broken:${agDev.deviceId}:codex:${since}`,
  })
  s.db.prepare("INSERT INTO box_logins(device_id, provider, user_id, worked_at) VALUES (?, 'codex', ?, ?)").run(agDev.deviceId, alice.id, since - 1000)
  agent.send({ op: 'box_status', logins: { codex: { state: 'logged_out', since: since + 5000, checked_at: since + 6000 } } })
  await client.waitFor((f) => f.kind === 'box_status')
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM items WHERE user_id=? AND kind='notice'").get(alice.id).n, 1)
  assert.equal(getBoxLogin(s.db, agDev.deviceId, 'codex').notified_at, since + 6000)
})

test('box_status drops malformed logins without losing other blocks', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t)
  agent.send({ op: 'box_status', disk: DISK, logins: { claude: { state: 'expired', checked_at: 0 } } })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(live.disk, DISK)
  assert.equal('logins' in live, false)
  assert.equal('logins' in deviceStatuses(s.db, alice.id).get(agDev.deviceId), false)
  agent.send({ op: 'box_status', logins: { codex: { state: 'logged_out', checked_at: LIMITS.as_of } } })
  const partial = await client.waitFor((f) => f.kind === 'box_status' && f.logins)
  assert.equal(partial.logins.codex.state, 'logged_out')
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM items WHERE idem_key LIKE 'login-broken:%' OR idem_key LIKE '%:claude-login-expired-%'").get().n, 0)
})

test('box_status still stores and fans login health if a notice write fails', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t, 'box-a')
  agent.send({ op: 'box_status', logins: { claude: { state: 'ok', checked_at: LIMITS.as_of - 1 } } })
  await client.waitFor((f) => f.kind === 'box_status')
  client.frames.length = 0
  s.db.exec("CREATE TRIGGER fail_login_notice BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT, 'fixture'); END")
  const logins = { claude: { state: 'expired', since: LIMITS.as_of, checked_at: LIMITS.as_of } }
  agent.send({ op: 'box_status', logins })
  const live = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(live.logins, logins)
  assert.deepEqual(deviceStatuses(s.db, alice.id).get(agDev.deviceId).logins, logins)
  assert.equal(agent.frames.some((f) => f.op === 'error'), false)
  assert.equal(getBoxLogin(s.db, agDev.deviceId, 'claude').notified_at, null, 'a notice that failed to land is tried again')
})

test('box_status from a private box stores its logins but files no journal notice', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t, 'box-a')
  s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(agDev.deviceId)
  const since = LIMITS.as_of
  agent.send({ op: 'box_status', logins: { claude: { state: 'ok', checked_at: since - 100 } } })
  await client.waitFor((f) => f.kind === 'box_status')
  client.frames.length = 0
  const claude = { state: 'expired', checked_at: since + 100, since }
  agent.send({ op: 'box_status', logins: { claude } })
  const frame = await client.waitFor((f) => f.kind === 'box_status')
  assert.deepEqual(frame.logins, { claude })
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM items WHERE user_id=? AND kind='notice'").get(alice.id).n, 0)
})

test('box_status recovery from a private box closes its own bridge-filed Claude notice', async (t) => {
  const { s, alice, agDev, agent, client } = await fleet(t, 'box-a')
  s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(agDev.deviceId)
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agDev.deviceId })
  const since = Date.parse('2025-09-21T10:00:00Z')
  const own = createItem(s.db, {
    userId: alice.id, kind: 'notice', title: 'Claude login expired', body: '',
    originConvoId: 'c1', originDeviceId: agDev.deviceId, createdBy: 'agent',
    idemKey: `${agDev.deviceId}:claude-login-expired-2025-09-21`,
  }).item
  const row = () => s.db.prepare('SELECT * FROM items WHERE id=?').get(own.id)
  async function report(claude) {
    client.frames.length = 0
    agent.send({ op: 'box_status', logins: { claude } })
    await client.waitFor((f) => f.kind === 'box_status')
  }
  await report({ state: 'expired', since, checked_at: since + 100 })
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM items WHERE user_id=? AND kind='notice'").get(alice.id).n, 1)
  assert.equal(row().state, 'open')
  await report({ state: 'ok', checked_at: since + 200 })
  assert.equal(row().state, 'closed')
  assert.equal(row().resolution, 'done')
})
