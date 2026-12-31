import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { openDb, pinDevicePrivate, upsertDeviceStatus } from '../src/db.js'
import { recordBoxUsage, recordSessionUsage, readUsageHistory, SAMPLE_RETENTION_MS } from '../src/usage-history.js'

// Usage history: every reading of a weekly meter is filed under its account
// and weekly window, so a finished week keeps the last reading before its
// reset (unused = 100 − that) after device_status has moved on.

const H = 3600000
const D = 24 * H
const W = 7 * D
// A Monday 12:00 UTC reset.
const R0 = Date.UTC(2026, 0, 5, 12)
const iso = (ms) => new Date(ms).toISOString()
const week = (percent, resetAt, id = 'week_all', label = 'Week (all models)') =>
  ({ id, label, percent, ...(resetAt ? { resets_at: iso(resetAt) } : {}) })
const session = { id: 'session', label: 'Session', percent: 50, resets_at: iso(R0) }

async function setup(dbPath = ':memory:') {
  const db = openDb(dbPath)
  const alice = await createUser(db, 'alice', 'pw')
  const a = createAgent(db, alice.id, 'box-a')
  const b = createAgent(db, alice.id, 'box-b')
  // Paired long before any reading in these tests.
  db.prepare('UPDATE devices SET created_at=1').run()
  const report = (dev, at, lines, email = 'alice@example.com') => recordBoxUsage(db, {
    userId: alice.id, deviceId: dev.deviceId, now: at,
    status: { limits: { as_of: at, lines }, ...(email ? { account: { email } } : {}) },
  })
  return { db, alice, a, b, report }
}

test('a finished week keeps its last reading; the week in progress is separate', async () => {
  const { db, alice, a, report } = await setup()
  report(a, R0 - 6 * D, [session, week(10, R0)])
  report(a, R0 - 2 * D, [week(55, R0)])
  report(a, R0 - 1 * H, [week(72, R0)])
  report(a, R0 + 1 * D, [week(8, R0 + W)])
  const out = readUsageHistory(db, alice.id, { now: R0 + 2 * D })
  assert.equal(out.accounts.length, 1)
  const acct = out.accounts[0]
  assert.equal(acct.key, 'claude:login:alice@example.com')
  assert.equal(acct.agent, 'claude')
  assert.equal(acct.email, 'alice@example.com')
  assert.deepEqual(acct.boxes, ['box-a'])
  // Weekly meters only: the session line is not history.
  assert.deepEqual(acct.meters.map((m) => m.id), ['week_all'])
  const m = acct.meters[0]
  assert.equal(m.primary, true)
  assert.deepEqual(m.windows, [{
    resets_at: iso(R0), reset_at: R0, week_start: R0 - W, percent: 72, unused: 28, peak: 72, first_at: R0 - 6 * D, last_at: R0 - 1 * H, last_reading_gap_s: 3600,
  }])
  assert.deepEqual(m.current, { resets_at: iso(R0 + W), reset_at: R0 + W, week_start: R0, percent: 8, unused: 92, as_of: R0 + 1 * D })
  assert.equal(m.counts_as_waste, true)
  assert.deepEqual(m.unknown_windows, [])
  assert.equal(m.average_unused, 28)
})

test('boxes on one login are one account; a stale box cannot lower the figure', async () => {
  const { db, alice, a, b, report } = await setup()
  // box-b prints the reset a minute early, as /usage text rounds.
  report(a, R0 - 3 * D, [week(40, R0)])
  report(b, R0 - 2 * D, [week(63, R0 - 60000)])
  // box-a reconnects with the reading it cached before box-b's.
  recordBoxUsage(db, {
    userId: alice.id, deviceId: a.deviceId, now: R0 - 1 * D,
    status: { limits: { as_of: R0 - 3 * D, lines: [week(40, R0)] }, account: { email: 'Alice@Example.com' } },
  })
  const out = readUsageHistory(db, alice.id, { now: R0 + H })
  assert.equal(out.accounts.length, 1)
  assert.deepEqual(out.accounts[0].boxes, ['box-a', 'box-b'])
  const [w] = out.accounts[0].meters[0].windows
  assert.equal(out.accounts[0].meters[0].windows.length, 1)
  assert.equal(w.percent, 63)
  assert.equal(w.unused, 37)
  assert.equal(w.last_at, R0 - 2 * D)
})

test('a box with no login is its own account, and model meters sit beside the main one', async () => {
  const { db, alice, a, b, report } = await setup()
  report(a, R0 - D, [week(30, R0), week(90, R0, 'week_fable', 'Week (Fable)')], null)
  report(b, R0 - D, [week(20, R0)], null)
  const out = readUsageHistory(db, alice.id, { now: R0 + H })
  assert.deepEqual(out.accounts.map((x) => x.key), [`claude:device:${a.deviceId}:1`, `claude:device:${b.deviceId}:1`])
  assert.equal('email' in out.accounts[0], false)
  assert.deepEqual(out.accounts[0].meters.map((m) => [m.id, m.primary, m.windows[0].unused]), [['week_all', true, 70], ['week_fable', false, 10]])
})

test('an untouched week (0% with no reset time) counts once the weekly rhythm is known', async () => {
  const { db, alice, a, report } = await setup()
  // No earlier window: there is nothing to place the reading in.
  assert.equal(report(a, R0 - 8 * D, [week(0, null)]), 0)
  report(a, R0 - D, [week(35, R0)])
  report(a, R0 + 2 * D, [week(0, null)])
  // Two weeks on, still untouched.
  report(a, R0 + W + D, [week(0, null)])
  // A zero placed by inference never replaces what the window already holds.
  report(a, R0 + W + D + H, [week(9, R0 + 2 * W)])
  assert.equal(report(a, R0 + W + D + 2 * H, [week(0, null)]), 0)
  // A non-zero reading with no reset time is never guessed at.
  assert.equal(report(a, R0 + W + 2 * D, [week(5, null)]), 0)
  const out = readUsageHistory(db, alice.id, { now: R0 + W + 3 * D })
  const m = out.accounts[0].meters[0]
  assert.deepEqual(m.windows.map((w) => [w.resets_at, w.unused]), [[iso(R0 + W), 100], [iso(R0), 65]])
  assert.equal(m.current.resets_at, iso(R0 + 2 * W))
  assert.equal(m.current.percent, 9)
  assert.equal(m.average_unused, 83)
})

test('a late old-week reading leaves the new week\'s hourly sample alone', async () => {
  const { db, alice, a, b, report } = await setup()
  // Two readings in one hour, either side of a reset twenty minutes in:
  // the new week's first, then the old week's arriving late.
  const m = 60000
  const R2 = R0
  report(a, R2 + 30 * m, [week(3, R2 + W + 20 * m)])
  report(b, R2 + 5 * m, [week(90, R2 + 20 * m)])
  assert.deepEqual(db.prepare('SELECT percent, reset_at FROM usage_samples WHERE user_id=? AND hour=?').all(alice.id, R2),
    [{ percent: 3, reset_at: R2 + W }])
})

test('readings that say nothing about a week are dropped', async () => {
  const { db, alice, a, report } = await setup()
  // Taken after its own reset: last week's text.
  assert.equal(report(a, R0 + H, [week(80, R0)]), 0)
  // A reset further out than any weekly window.
  assert.equal(report(a, R0, [week(80, R0 + 20 * D)]), 0)
  // A reading cached long ago.
  assert.equal(recordBoxUsage(db, {
    userId: alice.id, deviceId: a.deviceId, now: R0 + 30 * D,
    status: { limits: { as_of: R0 - D, lines: [week(80, R0)] } },
  }), 0)
  assert.deepEqual(readUsageHistory(db, alice.id, { now: R0 + 2 * H }).accounts, [])
})

test('weeks bounds how far back the read goes', async () => {
  const { db, alice, a, report } = await setup()
  for (let i = 0; i < 6; i++) report(a, R0 + i * W - H, [week(10 * i, R0 + i * W)])
  const now = R0 + 5 * W + H
  assert.equal(readUsageHistory(db, alice.id, { now }).accounts[0].meters[0].windows.length, 6)
  const two = readUsageHistory(db, alice.id, { now, weeks: 2 })
  assert.deepEqual(two.accounts[0].meters[0].windows.map((w) => w.percent), [50, 40])
})

test('hourly samples keep the highest reading and are pruned by age', async () => {
  const { db, alice, a, report } = await setup()
  const t = R0 - 3 * D
  report(a, t + 60000, [week(20, R0)])
  report(a, t + 30 * 60000, [week(26, R0)])
  report(a, t + H + 1, [week(27, R0)])
  const rows = db.prepare('SELECT hour, percent FROM usage_samples WHERE user_id=? ORDER BY hour').all(alice.id)
  assert.deepEqual(rows, [{ hour: t, percent: 26 }, { hour: t + H, percent: 27 }])
  const later = R0 + SAMPLE_RETENTION_MS
  report(a, later, [week(1, later + D)])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_samples WHERE user_id=?').get(alice.id).n, 1)
  // Windows are kept.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_windows WHERE user_id=?').get(alice.id).n, 2)
})

test("Codex's weekly meter comes from a session's status and is filed under the box", async () => {
  const { db, alice, a } = await setup()
  const lines = [
    { id: 'codex:codex:primary', label: 'Codex · 5-hour', percent: 70, resets_at: iso(R0 - 2 * D) },
    { id: 'codex:codex:secondary', label: 'Codex · Weekly', percent: 12, resets_at: iso(R0) },
  ]
  recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - 3 * D, status: { limits: { as_of: R0 - 3 * D, lines } } })
  // A Claude session's status is not a second source for Claude's meters.
  assert.equal(recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - 3 * D, status: { limits: { as_of: R0 - 3 * D, lines: [week(50, R0)] } } }), 0)
  const out = readUsageHistory(db, alice.id, { now: R0 + H })
  assert.equal(out.accounts.length, 1)
  assert.equal(out.accounts[0].key, `codex:device:${a.deviceId}:1`)
  assert.equal(out.accounts[0].agent, 'codex')
  assert.deepEqual(out.accounts[0].meters.map((m) => [m.id, m.windows[0].unused]), [['codex:codex:secondary', 88]])
})

test('a removed box\'s history is kept under no box\'s name, apart from a new box\'s', async () => {
  const { db, alice, b, report } = await setup()
  report(b, R0 - D, [week(30, R0)], null)
  recordSessionUsage(db, { userId: alice.id, deviceId: b.deviceId, now: R0 - D, status: { limits: { as_of: R0 - D, lines: [{ id: 'codex:codex:secondary', label: 'Codex · Weekly', percent: 5, resets_at: iso(R0) }] } } })
  // A removed box's id is never handed out again, so the next box starts
  // its own history.
  db.prepare('DELETE FROM devices WHERE id=?').run(b.deviceId)
  const c = createAgent(db, alice.id, 'box-c')
  assert.notEqual(c.deviceId, b.deviceId)
  db.prepare('UPDATE devices SET created_at=? WHERE id=?').run(R0 - 12 * H, c.deviceId)
  report(c, R0 - H, [week(80, R0)], null)
  const out = readUsageHistory(db, alice.id, { now: R0 + H })
  const claude = out.accounts.filter((x) => x.agent === 'claude')
  assert.deepEqual(claude.map((x) => [x.boxes, x.meters[0].windows[0].percent]), [[[], 30], [['box-c'], 80]])
  // The removed box's Codex history is kept, under no box's name.
  assert.deepEqual(out.accounts.filter((x) => x.agent === 'codex').map((x) => x.boxes), [[]])
})

test('Codex readings prune old samples too', async () => {
  const { db, alice, a, report } = await setup()
  report(a, R0 - D, [week(30, R0)])
  const later = R0 + SAMPLE_RETENTION_MS + 2 * D
  recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: later, status: { limits: { as_of: later, lines: [{ id: 'codex:codex:secondary', label: 'Codex · Weekly', percent: 5, resets_at: iso(later + D) }] } } })
  assert.deepEqual(db.prepare('SELECT line_id FROM usage_samples WHERE user_id=?').all(alice.id), [{ line_id: 'codex:codex:secondary' }])
})

test('GET /usage/history serves clients and agents, hiding what only a private box reported', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const open = createAgent(s.db, alice.id, 'box-a')
  const hidden = createAgent(s.db, alice.id, 'box-b')
  const bobBox = createAgent(s.db, bob.id, 'box-c')
  pinDevicePrivate(s.db, hidden.deviceId, true)
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  const now = Date.now()
  const reset = Math.round(now / H) * H + 2 * D
  const send = async (dev, email, percent) => {
    const ws = await makeWsClient(s.base, { token: dev.token, cursor: null })
    await ws.waitFor((f) => f.op === 'hello_ok')
    ws.send({ op: 'box_status', limits: { as_of: now, lines: [week(percent, reset)] }, account: { email } })
    ws.send({ op: 'activity', convo_id: 'none', state: 'nope' })
    await ws.waitFor((f) => f.op === 'error')
    ws.close()
  }
  await send(open, 'alice@example.com', 40)
  await send(hidden, 'private@example.com', 60)
  await send(bobBox, 'bob@example.com', 99)
  const mine = await s.http('/usage/history', { token: login.json.token })
  assert.equal(mine.status, 200)
  assert.equal(mine.json.weeks, 12)
  assert.deepEqual(mine.json.accounts.map((a) => [a.email, a.meters[0].current.percent]), [['alice@example.com', 40], ['private@example.com', 60]])
  const daily = await s.http('/usage/history?daily=1', { token: login.json.token })
  assert.deepEqual(daily.json.accounts.map(a => a.meters[0].current.daily_samples[0].percent), [40, 60])
  const asAgent = await s.http('/usage/history?weeks=4&daily=1', { token: open.token })
  assert.equal(asAgent.json.weeks, 4)
  assert.deepEqual(asAgent.json.accounts.map((a) => a.email), ['alice@example.com'])
  assert.equal(asAgent.json.accounts[0].meters[0].current.daily_samples, undefined)
  const asPrivate = await s.http('/usage/history', { token: hidden.token })
  assert.equal(asPrivate.json.accounts.length, 2)
  for (const bad of ['0', '105', 'x', '1.5']) assert.equal((await s.http(`/usage/history?weeks=${bad}`, { token: login.json.token })).status, 400)
  assert.equal((await s.http('/usage/history')).status, 401)
})

// Per-provider readings from box_status: each provider's lines are dated
// with its own as_of, Codex's are filed under the Codex account.
const codexWeek = (percent, resetAt, id = 'codex:codex:secondary') => ({ id, label: 'Codex · Weekly', percent, resets_at: iso(resetAt) })

// An allowance reset 35 hours early, four minutes before the rounded start
// of the new window. The two boxes share one Codex account.
const EARLY = R0 - 35 * H - 4 * 60000
const NEXT_RESET = R0 - 35 * H + W
const codexReport = (db, alice, dev, at, percent, resetAt) => recordBoxUsage(db, {
  userId: alice.id, deviceId: dev.deviceId, now: at,
  status: { limits: { as_of: at, lines: [codexWeek(percent, resetAt)] }, codex_account: { id: 'acct-1' } },
})

test('an early weekly reset finishes the old window immediately, without counting it as full-week waste', async () => {
  const { db, alice, a, b } = await setup()
  codexReport(db, alice, a, R0 - W - H, 60, R0 - W)
  codexReport(db, alice, a, EARLY - H, 98, R0)
  codexReport(db, alice, b, EARLY, 0, EARLY + W)
  const meter = (now, weeks = 12) => readUsageHistory(db, alice.id, { now, weeks }).accounts[0].meters[0]
  const m = meter(EARLY)
  assert.deepEqual(m.windows[0], {
    resets_at: iso(R0), reset_at: EARLY, week_start: R0 - W, ended_at: EARLY, ended_early: true,
    percent: 98, unused: 2, peak: 98, first_at: EARLY - H, last_at: EARLY - H, last_reading_gap_s: 3600,
  })
  assert.equal(m.windows.length, 2)
  assert.deepEqual(m.current, { resets_at: iso(NEXT_RESET), reset_at: NEXT_RESET, week_start: NEXT_RESET - W, percent: 0, unused: 100, as_of: EARLY })
  assert.equal(m.average_unused, 40)
  assert.deepEqual(m.unknown_windows, [])
  // Stale reports from the old week, even with a fresh timestamp or a
  // slightly different reset time, cannot alter the frozen row or samples.
  const samples = db.prepare('SELECT * FROM usage_samples ORDER BY hour').all()
  assert.equal(codexReport(db, alice, a, EARLY + H, 100, R0 + H), 0)
  assert.equal(codexReport(db, alice, a, EARLY - 2 * H, 99, R0), 0)
  assert.deepEqual(db.prepare('SELECT * FROM usage_samples ORDER BY hour').all(), samples)
  assert.deepEqual(meter(R0 + H).windows, m.windows)
  assert.deepEqual(meter(R0 + H).current, m.current)
  // The early end, not the original reset, determines the history range.
  assert.deepEqual(meter(R0 + W - H, 1).windows.map((w) => w.reset_at), [NEXT_RESET])
})

test('small reset drift joins the existing window, and a shifted reset without a drop does not close it', async () => {
  const { db, alice, a, b } = await setup()
  codexReport(db, alice, a, EARLY - 2 * H, 98, R0)
  codexReport(db, alice, b, EARLY - H, 99, R0 + 2 * H)
  let m = readUsageHistory(db, alice.id, { now: EARLY - H }).accounts[0].meters[0]
  assert.equal(m.current.reset_at, R0)
  assert.equal(m.current.percent, 99)
  assert.deepEqual(m.windows, [])
  codexReport(db, alice, b, EARLY, 100, EARLY + W)
  m = readUsageHistory(db, alice.id, { now: EARLY }).accounts[0].meters[0]
  assert.deepEqual(m.windows, [])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_windows WHERE ended_at IS NOT NULL').get().n, 0)
})

test('migration repairs already recorded overlapping weeks and is idempotent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-migration-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'journal.db')
  const { db, alice, a, b } = await setup(dbPath)
  db.exec('ALTER TABLE usage_windows DROP COLUMN ended_at')
  const insert = db.prepare(`INSERT INTO usage_windows
    (user_id, account_key, line_id, reset_at, agent, label, percent, peak, first_at, last_at, devices)
    VALUES (?, 'codex:account:acct-1', 'codex:codex:secondary', ?, 'codex', 'Codex · Weekly', ?, ?, ?, ?, ?)`)
  insert.run(alice.id, R0, 98, 98, EARLY - D, EARLY - H, JSON.stringify([a.deviceId]))
  insert.run(alice.id, NEXT_RESET, 0, 0, EARLY, EARLY, JSON.stringify([b.deviceId]))
  db.close()
  for (let i = 0; i < 2; i++) {
    const migrated = openDb(dbPath)
    const m = readUsageHistory(migrated, alice.id, { now: EARLY }).accounts[0].meters[0]
    assert.equal(m.windows.length, 1)
    assert.equal(m.windows[0].ended_at, EARLY)
    assert.equal(m.windows[0].ended_early, true)
    assert.equal(m.windows[0].resets_at, iso(R0))
    assert.equal(m.windows[0].percent, 98)
    assert.equal(m.current.reset_at, NEXT_RESET)
    assert.equal(m.current.percent, 0)
    assert.equal(m.average_unused, undefined)
    assert.equal(codexReport(migrated, alice, a, EARLY + H, 100, R0), 0)
    migrated.close()
  }
})

test("box_status files Codex's weekly meter under the Codex account, dated with the Codex as_of", async () => {
  const { db, alice, a, b } = await setup()
  const send = (dev, at, { claudeAt, codexAt, lines, codexAccount }) => recordBoxUsage(db, {
    userId: alice.id, deviceId: dev.deviceId, now: at,
    status: {
      limits: { as_of: Math.min(claudeAt, codexAt), claude: { as_of: claudeAt }, codex: { as_of: codexAt }, lines },
      account: { email: 'alice@example.com' },
      ...(codexAccount ? { codex_account: codexAccount } : {}),
    },
  })
  send(a, R0 - 2 * H, { claudeAt: R0 - 2 * H, codexAt: R0 - 3 * D, lines: [week(60, R0), codexWeek(20, R0)], codexAccount: { id: 'acct-1', email: 'carol@example.com', plan: 'pro' } })
  // Another box on the same Codex account joins the same history.
  send(b, R0 - 1 * H, { claudeAt: R0 - 5 * H, codexAt: R0 - 1 * H, lines: [codexWeek(35, R0)], codexAccount: { id: 'ACCT-1' } })
  const out = readUsageHistory(db, alice.id, { now: R0 + H })
  const claude = out.accounts.find((x) => x.agent === 'claude')
  // Claude's window is dated with Claude's own time, not the older combined one.
  assert.equal(claude.meters[0].windows[0].last_at, R0 - 2 * H)
  assert.equal(claude.meters[0].windows[0].last_reading_gap_s, 2 * 3600)
  const codex = out.accounts.find((x) => x.agent === 'codex')
  assert.equal(codex.key, 'codex:account:acct-1')
  assert.deepEqual(codex.boxes, ['box-a', 'box-b'])
  const m = codex.meters[0]
  assert.equal(m.id, 'codex:codex:secondary')
  assert.equal(m.counts_as_waste, true)
  assert.equal(m.windows[0].percent, 35)
  assert.equal(m.windows[0].first_at, R0 - 3 * D)
  assert.equal(m.windows[0].last_at, R0 - H)
})

test('box_status Codex lines with no Codex account are filed under the box; an older bridge\'s combined as_of still works', async () => {
  const { db, alice, a } = await setup()
  recordBoxUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - D, status: { limits: { as_of: R0 - D, lines: [codexWeek(40, R0)] } } })
  const out = readUsageHistory(db, alice.id, { now: R0 + H })
  assert.deepEqual(out.accounts.map((x) => x.key), [`codex:device:${a.deviceId}:1`])
  assert.equal(out.accounts[0].meters[0].windows[0].last_at, R0 - D)
})

test("a box that reports Codex in box_status is not also filed from its sessions' receive-time frames", async () => {
  const { db, alice, a, b } = await setup()
  upsertDeviceStatus(db, { userId: alice.id, deviceId: a.deviceId, reportedAt: R0 - 2 * D,
    status: { limits: { as_of: R0 - 2 * D, codex: { as_of: R0 - 2 * D }, lines: [codexWeek(10, R0)] }, codex_account: { id: 'acct-1' } } })
  const frame = { limits: { as_of: R0 - 2 * D + 60000, lines: [codexWeek(90, R0)] } }
  assert.equal(recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - 2 * D + 60000, status: frame }), 0)
  // Once the box report's Codex reading is over an hour old, the frames count again.
  assert.equal(recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - 2 * D + 2 * H, status: frame }), 1)
  // A box with no Codex in its report still files its frames.
  assert.equal(recordSessionUsage(db, { userId: alice.id, deviceId: b.deviceId, now: R0 - D, status: frame }), 1)
})

test('weeks with no reading are listed as unknown once the rhythm is known, and left out of the average', async () => {
  const { db, alice, a, report } = await setup()
  // An anchor before the range, a gap at the range start, a reading, a two-week gap, a reading, then silence.
  report(a, R0 - 3 * W - H, [week(10, R0 - 3 * W)])
  report(a, R0 - W - H, [week(40, R0 - W)])
  report(a, R0 + 2 * W - 2 * D, [week(80, R0 + 2 * W)])
  const now = R0 + 3 * W + D
  const out = readUsageHistory(db, alice.id, { now, weeks: 5 })
  const m = out.accounts[0].meters[0]
  // Range: resets after now - 5 weeks = R0 - 2W + D, so the anchor (R0 - 3W) is out of range.
  assert.deepEqual(m.windows.map((w) => w.reset_at), [R0 + 2 * W, R0 - W])
  assert.deepEqual(m.unknown_windows, [R0 + 3 * W, R0 + W, R0].map((t) => ({ resets_at: iso(t), reset_at: t, week_start: t - W })))
  assert.equal(m.average_unused, Math.round((20 + 60) / 2))
  assert.deepEqual(m.windows.map((w) => w.last_reading_gap_s), [2 * 86400, 3600])
})

test('an inferred untouched week is a reading, not a gap; a week still in progress is not unknown', async () => {
  const { db, alice, a, report } = await setup()
  report(a, R0 - H, [week(30, R0)])
  report(a, R0 + 2 * D, [week(0)])
  const out = readUsageHistory(db, alice.id, { now: R0 + W + H })
  const m = out.accounts[0].meters[0]
  assert.deepEqual(m.windows.map((w) => w.reset_at), [R0 + W, R0])
  assert.deepEqual(m.unknown_windows, [])
  const early = readUsageHistory(db, alice.id, { now: R0 + 3 * D }).accounts[0].meters[0]
  assert.deepEqual(early.unknown_windows, [])
})

test('only the all-models week counts as waste', async () => {
  const { db, alice, a, report } = await setup()
  report(a, R0 - H, [week(30, R0), week(5, R0, 'week_fable', 'Week (Fable)')])
  recordBoxUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - H, status: { limits: { as_of: R0 - H, lines: [codexWeek(1, R0, 'codex:codex_other:secondary')] } } })
  const out = readUsageHistory(db, alice.id, { now: R0 + H })
  const flags = out.accounts.flatMap((x) => x.meters.map((m) => [m.id, m.counts_as_waste]))
  assert.deepEqual(flags, [['week_all', true], ['week_fable', false], ['codex:codex_other:secondary', false]])
})

test("a Codex account row shows the login a box reports for it", async () => {
  const { db, alice, a } = await setup()
  const status = { limits: { as_of: R0 - H, codex: { as_of: R0 - H }, lines: [codexWeek(10, R0)] }, codex_account: { id: 'acct-1', email: 'Carol@Example.com', plan: 'pro' } }
  upsertDeviceStatus(db, { userId: alice.id, deviceId: a.deviceId, status, reportedAt: R0 - H })
  recordBoxUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - H, status })
  const acct = readUsageHistory(db, alice.id, { now: R0 + H }).accounts[0]
  assert.equal(acct.key, 'codex:account:acct-1')
  assert.equal(acct.email, 'carol@example.com')
  assert.equal(acct.plan, 'pro')
})

test("a box's first Codex account reading takes over its box-keyed row for the open week, not finished ones", async () => {
  const { db, alice, a } = await setup()
  const deviceKey = `codex:device:${a.deviceId}:1`
  // Before the bridge named its Codex account: last week and this week, box-keyed.
  const frame = (percent, resetAt, at) => ({ limits: { as_of: at, lines: [codexWeek(percent, resetAt)] } })
  recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - 2 * H, status: frame(70, R0, R0 - 2 * H) })
  recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 + D, status: frame(20, R0 + W, R0 + D) })
  // Then the box reports its Codex account.
  const report = (at, percent) => recordBoxUsage(db, { userId: alice.id, deviceId: a.deviceId, now: at, status: {
    limits: { as_of: at, codex: { as_of: at }, lines: [codexWeek(percent, R0 + W)] }, codex_account: { id: 'acct-1' } } })
  report(R0 + 2 * D, 30)
  report(R0 + 3 * D, 40)
  const rows = db.prepare('SELECT account_key, reset_at, percent, peak, first_at, last_at FROM usage_windows WHERE user_id=? ORDER BY reset_at').all(alice.id)
  assert.deepEqual(rows, [
    // The finished week stays where it was read: the account has no reading of it.
    { account_key: deviceKey, reset_at: R0, percent: 70, peak: 70, first_at: R0 - 2 * H, last_at: R0 - 2 * H },
    // The open week moved, keeping its first reading.
    { account_key: 'codex:account:acct-1', reset_at: R0 + W, percent: 40, peak: 40, first_at: R0 + D, last_at: R0 + 3 * D },
  ])
  const samples = db.prepare('SELECT DISTINCT account_key FROM usage_samples WHERE user_id=? AND reset_at=?').all(alice.id, R0 + W)
  assert.deepEqual(samples, [{ account_key: 'codex:account:acct-1' }])
  // After the reset, no stale box-keyed week appears beside the account's.
  const out = readUsageHistory(db, alice.id, { now: R0 + W + H })
  const byKey = Object.fromEntries(out.accounts.map((x) => [x.key, x.meters[0].windows.map((w) => w.reset_at)]))
  assert.deepEqual(byKey, { [deviceKey]: [R0], 'codex:account:acct-1': [R0 + W] })
})

test("taking over a box-keyed week merges into an account row another box already started", async () => {
  const { db, alice, a, b } = await setup()
  const at = R0 - 3 * D
  recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: at, status: { limits: { as_of: at, lines: [codexWeek(60, R0)] } } })
  const report = (dev, t, percent) => recordBoxUsage(db, { userId: alice.id, deviceId: dev.deviceId, now: t, status: {
    limits: { as_of: t, codex: { as_of: t }, lines: [codexWeek(percent, R0)] }, codex_account: { id: 'acct-1' } } })
  report(b, R0 - 2 * D, 50)
  report(a, R0 - 2 * D + H, 55)
  const rows = db.prepare('SELECT account_key, percent, peak, first_at, last_at, devices FROM usage_windows WHERE user_id=?').all(alice.id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].account_key, 'codex:account:acct-1')
  assert.equal(rows[0].percent, 55)
  assert.equal(rows[0].peak, 60)
  assert.equal(rows[0].first_at, at)
  assert.deepEqual(JSON.parse(rows[0].devices).sort(), [a.deviceId, b.deviceId].sort())
})

// Two boxes on one Codex login: `a` read its meters before it could name the
// account (box-keyed), `b` named it. Times and percents are the test's own.
async function boxAndAccount() {
  const { db, alice, a, b } = await setup()
  const frame = (dev, at, percent, resetAt) => recordSessionUsage(db, { userId: alice.id, deviceId: dev.deviceId, now: at,
    status: { limits: { as_of: at, lines: [codexWeek(percent, resetAt)] } } })
  const named = (dev, at, percent, resetAt, id = 'acct-1') => recordBoxUsage(db, { userId: alice.id, deviceId: dev.deviceId, now: at, status: {
    limits: { as_of: at, codex: { as_of: at }, lines: [codexWeek(percent, resetAt)] }, codex_account: { id } } })
  const windows = () => db.prepare('SELECT * FROM usage_windows WHERE user_id=? ORDER BY account_key, reset_at').all(alice.id)
    .map((r) => ({ ...r, devices: JSON.parse(r.devices).sort() }))
  const samples = () => db.prepare('SELECT * FROM usage_samples WHERE user_id=? ORDER BY account_key, hour').all(alice.id)
  const keys = () => [...new Set(windows().map((r) => r.account_key))]
  return { db, alice, a, b, frame, named, windows, samples, keys, deviceKey: (dev) => `codex:device:${dev.deviceId}:1` }
}
const ACCT = 'codex:account:acct-1'

test("a box's finished week joins the account's own week with the same reset once the box names the account", async () => {
  const { db, alice, a, b, frame, named, windows, samples, deviceKey } = await boxAndAccount()
  frame(a, R0 - 5 * H, 90, R0 + H)
  named(b, R0 - 2 * H, 98, R0)
  const before = windows().find((r) => r.account_key === ACCT)
  const accountSamples = samples().filter((r) => r.account_key === ACCT)
  // Weeks later the box reports again, now naming the account.
  named(a, R0 + 3 * W + D, 10, R0 + 4 * W)
  const rows = windows()
  assert.deepEqual(rows.map((r) => [r.account_key, r.reset_at]), [[ACCT, R0], [ACCT, R0 + 4 * W]])
  // The account's readings are its own; only the box list grew.
  assert.deepEqual(rows[0], { ...before, devices: [a.deviceId, b.deviceId].sort() })
  assert.deepEqual(samples().filter((r) => r.reset_at <= R0 + H), accountSamples)
  assert.equal(samples().some((r) => r.account_key === deviceKey(a)), false)
  const out = readUsageHistory(db, alice.id, { now: R0 + 3 * W + 2 * D })
  assert.deepEqual(out.accounts.map((x) => [x.key, x.boxes]), [[ACCT, ['box-a', 'box-b']]])
  // Nothing is left to fold: the same report again changes nothing.
  const after = [windows(), samples()]
  named(a, R0 + 3 * W + D, 10, R0 + 4 * W)
  assert.deepEqual([windows(), samples()], after)
})

test("a finished box week that ended early joins the account's early-ended week without reopening it", async () => {
  const { a, b, frame, named, windows, deviceKey } = await boxAndAccount()
  frame(a, EARLY - 5 * H, 90, R0)
  named(b, EARLY - 2 * H, 96, R0)
  // The provider resets the week early; each side sees it in its own time.
  named(b, EARLY, 0, EARLY + W)
  frame(a, EARLY + 6 * H, 1, EARLY + W)
  const before = windows().find((r) => r.account_key === ACCT && r.reset_at === R0)
  assert.equal(before.ended_at, EARLY)
  assert.equal(windows().find((r) => r.account_key === deviceKey(a) && r.reset_at === R0).ended_at, NEXT_RESET - W)
  named(a, EARLY + D, 5, EARLY + W)
  assert.deepEqual(windows().map((r) => [r.account_key, r.reset_at]), [[ACCT, R0], [ACCT, NEXT_RESET]])
  assert.deepEqual(windows()[0], { ...before, devices: [a.deviceId, b.deviceId].sort() })
})

test("a box week first read only after the account's week ended early stays under the box", async () => {
  const { a, b, frame, named, windows, deviceKey } = await boxAndAccount()
  named(b, EARLY - 2 * H, 96, R0)
  named(b, EARLY, 0, EARLY + W)
  frame(a, EARLY + D, 40, R0)
  const before = windows()
  named(a, R0 + 2 * W + D, 10, R0 + 3 * W)
  assert.deepEqual(windows().filter((r) => r.reset_at < R0 + 3 * W), before)
  assert.ok(windows().some((r) => r.account_key === deviceKey(a)))
})

test('a finished box week with another reset, or a higher figure than the account had by then, stays under the box', async () => {
  for (const [percent, resetAt] of [[90, R0 + 3 * H], [99, R0]]) {
    const { a, b, frame, named, windows, samples } = await boxAndAccount()
    frame(a, R0 - 5 * H, percent, resetAt)
    named(b, R0 - 2 * H, 98, R0)
    const before = [windows(), samples()]
    named(a, R0 + 3 * W + D, 10, R0 + 4 * W)
    assert.deepEqual([windows().filter((r) => r.reset_at < R0 + W), samples().filter((r) => r.reset_at < R0 + W)], before)
  }
})

test("each box's finished week joins on its own report; other weeks, accounts and users are left alone", async () => {
  const { db, a, b, frame, named, windows, keys, deviceKey } = await boxAndAccount()
  // A week only the box read, then one the account read too.
  frame(a, R0 - W - H, 50, R0 - W)
  frame(a, R0 - 5 * H, 80, R0)
  frame(b, R0 - 4 * H, 85, R0)
  const alice = db.prepare("SELECT id FROM users WHERE name='alice'").get()
  const c = createAgent(db, alice.id, 'box-c')
  const bob = await createUser(db, 'bob', 'pw')
  const other = createAgent(db, bob.id, 'box-d')
  db.prepare('UPDATE devices SET created_at=1').run()
  recordSessionUsage(db, { userId: bob.id, deviceId: other.deviceId, now: R0 - 5 * H, status: { limits: { as_of: R0 - 5 * H, lines: [codexWeek(80, R0)] } } })
  const bobRows = () => db.prepare('SELECT * FROM usage_windows WHERE user_id=?').all(bob.id)
  const bobBefore = bobRows()
  named(c, R0 - 2 * H, 98, R0)
  named(a, R0 + D, 5, R0 + W)
  assert.deepEqual(keys(), [ACCT, deviceKey(a), deviceKey(b)])
  assert.deepEqual(windows().filter((r) => r.account_key === deviceKey(a)).map((r) => r.reset_at), [R0 - W])
  named(b, R0 + D, 5, R0 + W)
  assert.deepEqual(keys(), [ACCT, deviceKey(a)])
  assert.deepEqual(windows().find((r) => r.reset_at === R0).devices, [a.deviceId, b.deviceId, c.deviceId].sort())
  assert.deepEqual(bobRows(), bobBefore)
})

test('a box that names its account but whose Codex read is failing still has its finished week joined', async () => {
  const { db, alice, a, b, frame, named, keys } = await boxAndAccount()
  frame(a, R0 - 5 * H, 90, R0)
  named(b, R0 - 2 * H, 98, R0)
  recordBoxUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 + D, status: { limits: { as_of: R0 + D, lines: [] }, codex_account: { id: 'ACCT-1' } } })
  assert.deepEqual(keys(), [ACCT])
})

test("folding a box's open week into its account counts that week once: no summed percent, no summed hour, no second row", async () => {
  const { db, alice, a, b } = await setup()
  const deviceKey = `codex:device:${a.deviceId}:1`
  // box-a, on an older bridge, files its Codex week from session frames, under the box.
  const frame = (at, percent) => recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: at,
    status: { limits: { as_of: at, lines: [codexWeek(percent, R0 + W)] } } })
  frame(R0 + D, 20)
  frame(R0 + D + 3 * H, 25)
  // box-b, on a new bridge and the same Codex login, has already started the account's row.
  const report = (dev, at, percent) => {
    const status = { limits: { as_of: at, codex: { as_of: at }, lines: [codexWeek(percent, R0 + W)] }, codex_account: { id: 'acct-1' } }
    upsertDeviceStatus(db, { userId: alice.id, deviceId: dev.deviceId, status, reportedAt: at })
    return recordBoxUsage(db, { userId: alice.id, deviceId: dev.deviceId, now: at, status })
  }
  report(b, R0 + D + 2 * H, 24)
  // box-a is updated and names the account in the same hour as its last box-keyed sample.
  report(a, R0 + D + 3 * H + 60000, 25)
  const snapshot = () => ({
    windows: db.prepare('SELECT account_key, reset_at, percent, peak, first_at, last_at, devices FROM usage_windows WHERE user_id=? ORDER BY account_key').all(alice.id),
    samples: db.prepare('SELECT account_key, hour, percent FROM usage_samples WHERE user_id=? ORDER BY account_key, hour').all(alice.id),
  })
  const after = snapshot()
  // One row for the week, under the account: the newest reading and the highest peak, never a sum.
  assert.equal(after.windows.length, 1)
  assert.equal(after.windows[0].account_key, 'codex:account:acct-1')
  assert.equal(after.windows[0].percent, 25)
  assert.equal(after.windows[0].peak, 25)
  assert.equal(after.windows[0].first_at, R0 + D)
  assert.deepEqual(JSON.parse(after.windows[0].devices).sort(), [a.deviceId, b.deviceId].sort())
  // One sample per hour: the shared hour keeps the higher reading (25), not 25 + 25.
  assert.deepEqual(after.samples.map((r) => [r.account_key, r.percent]), [
    ['codex:account:acct-1', 20], ['codex:account:acct-1', 24], ['codex:account:acct-1', 25],
  ])
  assert.equal(new Set(after.samples.map((r) => r.hour)).size, 3)
  // The week is listed once across all accounts.
  const out = readUsageHistory(db, alice.id, { now: R0 + 2 * D })
  const current = out.accounts.flatMap((x) => x.meters.filter((m) => m.current).map((m) => [x.key, m.current.percent]))
  assert.deepEqual(current, [['codex:account:acct-1', 25]])
  // The fold runs once: the same report delivered again, and box-a's next
  // session frame (its box report now carries Codex, so frames are not a
  // second source), change nothing.
  report(a, R0 + D + 3 * H + 60000, 25)
  assert.equal(frame(R0 + D + 3 * H + 120000, 25), 0)
  assert.deepEqual(snapshot(), after)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_windows WHERE account_key=?').get(deviceKey).n, 0)
})

test("a box whose Codex account read has gone stale files its sessions' frames under that account, so a week reset leaves one row", async () => {
  const { db, alice, a } = await setup()
  // The box named its Codex account two days before the reset, then its Codex read kept failing.
  const status = { limits: { as_of: R0 - 2 * D, codex: { as_of: R0 - 2 * D }, lines: [codexWeek(30, R0)] }, codex_account: { id: 'acct-1' } }
  upsertDeviceStatus(db, { userId: alice.id, deviceId: a.deviceId, status, reportedAt: R0 - 2 * D })
  recordBoxUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - 2 * D, status })
  // Its Codex sessions keep sending status frames while the box reading is stale.
  const frame = (at, percent) => recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: at,
    status: { limits: { as_of: at, lines: [codexWeek(percent, R0)] } } })
  assert.equal(frame(R0 - D, 50), 1)
  assert.equal(frame(R0 - 2 * H, 70), 1)
  // The week resets before the box's read recovers: it is listed once, with the last reading.
  const out = readUsageHistory(db, alice.id, { now: R0 + H })
  const finished = out.accounts.flatMap((x) => x.meters.flatMap((m) => m.windows.map((w) => [x.key, w.percent, w.peak, w.first_at])))
  assert.deepEqual(finished, [['codex:account:acct-1', 70, 70, R0 - 2 * D]])
})

test("adopting a box's samples keeps the newer reset window's reading when an hour straddles a reset", async () => {
  const { db, alice, a } = await setup()
  const h = R0 - H
  // The account already has this hour from the old window (90%); the box's
  // sample for the same hour is from the new window (5%).
  db.prepare('INSERT INTO usage_samples(user_id, account_key, line_id, hour, percent, reset_at) VALUES (?,?,?,?,?,?)')
    .run(alice.id, 'codex:account:acct-1', 'codex:codex:secondary', h, 90, R0)
  const at = h + 40 * 60000
  recordSessionUsage(db, { userId: alice.id, deviceId: a.deviceId, now: at, status: { limits: { as_of: at, lines: [codexWeek(5, R0 + W)] } } })
  recordBoxUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 + D, status: {
    limits: { as_of: R0 + D, codex: { as_of: R0 + D }, lines: [codexWeek(8, R0 + W)] }, codex_account: { id: 'acct-1' } } })
  const row = db.prepare('SELECT percent, reset_at FROM usage_samples WHERE user_id=? AND account_key=? AND hour=?').get(alice.id, 'codex:account:acct-1', h)
  assert.deepEqual(row, { percent: 5, reset_at: R0 + W })
})

test("a Codex account's login fills in from whichever box knows its email and plan", async () => {
  const { db, alice, a, b } = await setup()
  const mk = (ca) => ({ limits: { as_of: R0 - H, codex: { as_of: R0 - H }, lines: [codexWeek(10, R0)] }, codex_account: ca })
  const sa = mk({ id: 'acct-1' })
  const sb = mk({ id: 'acct-1', email: 'Carol@Example.com', plan: 'pro' })
  upsertDeviceStatus(db, { userId: alice.id, deviceId: a.deviceId, status: sa, reportedAt: R0 - H })
  upsertDeviceStatus(db, { userId: alice.id, deviceId: b.deviceId, status: sb, reportedAt: R0 - H })
  recordBoxUsage(db, { userId: alice.id, deviceId: a.deviceId, now: R0 - H, status: sa })
  const acct = readUsageHistory(db, alice.id, { now: R0 + H }).accounts[0]
  assert.equal(acct.email, 'carol@example.com')
  assert.equal(acct.plan, 'pro')
})

test('daily history preserves observed UTC days, including both sides of an early reset, without inventing a gap day', async () => {
  const { db, alice, a, b } = await setup()
  const first = EARLY - 4 * D
  codexReport(db, alice, a, first, 20, R0)
  codexReport(db, alice, a, first + H, 22, R0)
  // No reports on the following UTC day.
  codexReport(db, alice, a, EARLY - D - 2 * H, 78, R0)
  codexReport(db, alice, a, EARLY - H, 98, R0)
  codexReport(db, alice, b, EARLY, 0, EARLY + W)
  codexReport(db, alice, a, EARLY + H, 100, R0) // stale
  codexReport(db, alice, b, EARLY + D, 12, EARLY + W)
  const options = { now: EARLY + 2 * D, includeDaily: true }
  const m = readUsageHistory(db, alice.id, options).accounts[0].meters[0]
  const hour = at => Math.floor(at / H) * H
  assert.equal(m.windows[0].ended_at, EARLY)
  assert.deepEqual(m.windows[0].daily_samples, [
    { hour: hour(first + H), percent: 22 },
    { hour: hour(EARLY - D - 2 * H), percent: 78 },
    { hour: hour(EARLY - H), percent: 98 },
  ])
  assert.deepEqual(m.current.daily_samples, [
    { hour: hour(EARLY), percent: 0 },
    { hour: hour(EARLY + D), percent: 12 },
  ])
  assert.equal(m.average_unused, undefined)
  const filtered = readUsageHistory(db, alice.id, { ...options, excludePrivate: true }).accounts[0].meters[0]
  assert.equal(filtered.current.daily_samples, undefined)
  assert.equal(filtered.windows[0].daily_samples, undefined)
})

test('the main Codex weekly bucket is headline even when its slot is primary', async () => {
  const { db, alice, a } = await setup()
  recordBoxUsage(db, {
    userId: alice.id, deviceId: a.deviceId, now: R0 - D,
    status: { codex_account: { id: 'acct-1' }, limits: { as_of: R0 - D, lines: [
      week(80, R0, 'codex:a-model:secondary', 'Codex · Other · Weekly'),
      week(40, R0, 'codex:codex:primary', 'Codex · Weekly'),
    ] } },
  })
  const meters = readUsageHistory(db, alice.id, { now: R0 - D }).accounts[0].meters
  assert.deepEqual(meters.map(m => [m.id, m.primary]), [['codex:codex:primary', true], ['codex:a-model:secondary', false]])
})
