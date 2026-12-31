// Usage history: how much of each weekly allowance went unused.
//
// device_status keeps only a box's latest usage reading. This module keeps
// the past: every reading of a weekly meter is filed under the ACCOUNT it
// belongs to (boxes on one login spend one allowance) and the weekly WINDOW
// it falls in (the window is named by its reset time).
//
// Tables (src/db.js SCHEMA):
//   usage_windows  one row per account, meter and window: the last reading
//                  before the reset (`percent`), the highest (`peak`), and
//                  when the first and last readings were taken. The unused
//                  allowance of a finished window is 100 − percent.
//   usage_samples  one row per account, meter and hour, for the shape of a
//                  week. Pruned after SAMPLE_RETENTION_MS; windows are kept.
//
// Readings come from a bridge's `box_status`: Claude's meters, filed under
// the login's email, and Codex's, filed under the Codex account id the box
// names (else under the box). Each provider's lines are dated with that
// provider's own `as_of` when the bridge sends one. A session's `status`
// frame (Codex's meters, stamped with the time the journal received it) is
// used only for a box that sends no recent Codex lines in its box_status
// (older bridges, or a failing read), filed under the Codex account the box
// last named, else under the box. Best effort: a reading that cannot be placed in a window is
// dropped, never guessed at beyond the one rule below.
import { isPrivateDevice, getDeviceStatus, deviceStatuses } from './db.js'
import { sanitizePeerText } from './peer-text.js'
import { limitsAsOf } from './spawns.js'

const HOUR_MS = 3600000
const WEEK_MS = 7 * 24 * HOUR_MS
// Boxes on one account print the same reset a minute or so apart, and a
// rolling window can drift a little between readings: a reading joins an
// open window whose reset is within this much of its own.
const RESET_SLACK_MS = 2 * HOUR_MS
const EARLY_RESET_SHIFT_MS = 24 * HOUR_MS
// A reading older than this says nothing about the current week.
const STALE_MS = 8 * 24 * HOUR_MS
const RESET_HORIZON_MS = 8 * 24 * HOUR_MS
export const SAMPLE_RETENTION_MS = 2 * 365 * 24 * HOUR_MS
const PRUNE_EVERY_MS = 24 * HOUR_MS
const DEVICES_MAX = 64
// A box whose box_status carried Codex lines this recently is the source of
// its Codex history; its sessions' status frames are not filed as well.
const BOX_CODEX_FRESH_MS = HOUR_MS
export const WEEKS_DEFAULT = 12
export const WEEKS_MAX = 104

const isCodexLine = (l) => typeof l?.id === 'string' && l.id.startsWith('codex:')
// Weekly meters only: Claude's ids start with "week" (lib/usage-limits.js in
// the bridge), Codex names its 7-day window "… · Weekly".
const isWeeklyLine = (l) => (isCodexLine(l) ? /· Weekly$/.test(l.label || '') : typeof l?.id === 'string' && l.id.startsWith('week'))

const lastPrune = new WeakMap()
function pruneSamples(db, now) {
  if (now - (lastPrune.get(db) || 0) < PRUNE_EVERY_MS) return
  lastPrune.set(db, now)
  db.prepare('DELETE FROM usage_samples WHERE hour < ?').run(now - SAMPLE_RETENTION_MS)
}

function parseDevices(text) {
  try { const a = JSON.parse(text); return Array.isArray(a) ? a.filter(Number.isInteger) : [] } catch { return [] }
}

// File one provider's lines from a limits block, read at `readAt`. `email`
// (Claude) or `accountId` (Codex) groups boxes on one login; without either
// the box is its own account.
function recordBlock(db, { userId, deviceId, agent, email, accountId, limits, readAt, now }) {
  if (!limits || !Array.isArray(limits.lines) || !Number.isFinite(readAt)) return 0
  const asOf = Math.min(readAt, now)
  if (asOf < now - STALE_MS) return 0
  const login = typeof email === 'string' && email ? email.toLowerCase() : null
  const account = typeof accountId === 'string' && accountId ? accountId.toLowerCase() : null
  // A box with no login is its own account. Its key carries when the box
  // was paired as well as its id: a device id can be handed out again after
  // a box is removed, and the newcomer must not inherit the old history.
  let accountKey = account ? `${agent}:account:${account}` : login ? `${agent}:login:${login}` : null
  if (!accountKey) {
    const device = db.prepare('SELECT created_at FROM devices WHERE id=? AND user_id=?').get(deviceId, userId)
    if (!device) return 0
    accountKey = `${agent}:device:${deviceId}:${device.created_at}`
  }
  let written = 0
  for (const l of limits.lines) {
    if (!isWeeklyLine(l) || isCodexLine(l) !== (agent === 'codex')) continue
    if (!Number.isInteger(l.percent) || l.percent < 0) continue
    const percent = Math.min(l.percent, 100)
    let resetAt = typeof l.resets_at === 'string' ? Date.parse(l.resets_at) : NaN
    let inferred = false
    if (Number.isFinite(resetAt)) {
      // A reading taken at or after its own reset is the old week's text.
      if (resetAt <= asOf || resetAt > asOf + RESET_HORIZON_MS) continue
      resetAt = Math.round(resetAt / HOUR_MS) * HOUR_MS
      const open = db.prepare(
        `SELECT reset_at FROM usage_windows WHERE user_id=? AND account_key=? AND line_id=? AND reset_at BETWEEN ? AND ?
         ORDER BY ABS(reset_at - ?) LIMIT 1`
      ).get(userId, accountKey, l.id, resetAt - RESET_SLACK_MS, resetAt + RESET_SLACK_MS, resetAt)
      if (open) resetAt = open.reset_at
    } else {
      // An untouched week prints "0% used" with no reset time. It still
      // counts (as wholly unused) when the account's weekly rhythm is known:
      // the window is the next whole week on from its last one.
      if (percent !== 0) continue
      const prev = db.prepare(
        'SELECT reset_at FROM usage_windows WHERE user_id=? AND account_key=? AND line_id=? ORDER BY reset_at DESC LIMIT 1'
      ).get(userId, accountKey, l.id)
      if (!prev) continue
      resetAt = prev.reset_at
      // Its last window is still open: that window has real readings, and
      // a placed-by-inference zero must never replace one.
      if (resetAt > asOf) continue
      resetAt += Math.ceil((asOf - resetAt + 1) / WEEK_MS) * WEEK_MS
      inferred = true
    }
    const label = sanitizePeerText(l.label, 64) || l.id
    const row = db.prepare(
      'SELECT percent, peak, first_at, last_at, devices, ended_at FROM usage_windows WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?'
    ).get(userId, accountKey, l.id, resetAt)
    // An inferred window that already has a row holds this same zero (or a
    // real reading that arrived since): nothing to add.
    // Once a provider reset a week early, even a fresh-looking report from
    // a box still naming its old reset must not change that week's history.
    if (row && (inferred || row.ended_at !== null)) continue
    if (!row) {
      // A drop in a new, overlapping weekly window is evidence that the
      // provider reset the allowance early, rather than just drifting its
      // reset time. Keep the old reset as its identity for stale reports.
      // Round-off in the implied start must not put the end after the new
      // first reading or before the old last reading, where possible.
      if (!inferred) {
        db.prepare(`UPDATE usage_windows SET ended_at=MIN(?, MAX(last_at, ?))
          WHERE user_id=? AND account_key=? AND line_id=? AND ended_at IS NULL
            AND reset_at > ? AND reset_at > ? AND reset_at < ? AND percent > ?`)
          .run(asOf, resetAt - WEEK_MS, userId, accountKey, l.id,
            asOf, resetAt - WEEK_MS, resetAt - EARLY_RESET_SHIFT_MS, percent)
      }
      db.prepare(
        `INSERT INTO usage_windows(user_id, account_key, line_id, reset_at, agent, label, percent, peak, first_at, last_at, devices)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).run(userId, accountKey, l.id, resetAt, agent, label, percent, percent, asOf, asOf, JSON.stringify([deviceId]))
    } else {
      // The newest reading is the window's figure; an older one (a box that
      // idled while others spent the meter) can only raise the peak.
      const newest = asOf >= row.last_at
      const devices = parseDevices(row.devices)
      if (!devices.includes(deviceId) && devices.length < DEVICES_MAX) devices.push(deviceId)
      db.prepare(
        `UPDATE usage_windows SET percent=?, peak=?, first_at=?, last_at=?, label=?, devices=?
         WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?`
      ).run(newest ? percent : row.percent, Math.max(row.peak, percent), Math.min(row.first_at, asOf), Math.max(row.last_at, asOf),
        label, JSON.stringify(devices), userId, accountKey, l.id, resetAt)
    }
    const hour = Math.floor(asOf / HOUR_MS) * HOUR_MS
    db.prepare(
      `INSERT INTO usage_samples(user_id, account_key, line_id, hour, percent, reset_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(user_id, account_key, line_id, hour) DO UPDATE SET
         percent = CASE WHEN excluded.reset_at > reset_at THEN excluded.percent
                        WHEN excluded.reset_at < reset_at THEN percent
                        ELSE MAX(percent, excluded.percent) END,
         reset_at = MAX(reset_at, excluded.reset_at)`
    ).run(userId, accountKey, l.id, hour, percent, resetAt)
    written++
  }
  return written
}

// A bridge's box_status report (already sanitised): Claude's meters, filed
// under the login it names, and Codex's, filed under the Codex account it
// names (`codex_account.id`) or else the box. Each is dated with its
// provider's as_of (limits.claude.as_of / limits.codex.as_of), falling back
// to the block's combined as_of from bridges that send only that.
export function recordBoxUsage(db, { userId, deviceId, status, now = Date.now() }) {
  if (!status?.limits) return 0
  const limits = status.limits
  const n = db.transaction(() => {
    let written = recordBlock(db, {
      userId, deviceId, agent: 'claude', email: status.account?.email, limits, readAt: limitsAsOf(limits, 'claude'), now,
    })
    const accountId = typeof status.codex_account?.id === 'string' && status.codex_account.id ? status.codex_account.id.toLowerCase() : null
    if (Array.isArray(limits.lines) && limits.lines.some(isCodexLine)) {
      if (accountId) {
        adoptDeviceCodexWeeks(db, {
          userId, deviceId, accountKey: `codex:account:${accountId}`, lines: limits.lines, asOf: Math.min(limitsAsOf(limits, 'codex'), now),
        })
      }
      written += recordBlock(db, {
        userId, deviceId, agent: 'codex', accountId: status.codex_account?.id, limits, readAt: limitsAsOf(limits, 'codex'), now,
      })
    }
    if (accountId) foldFinishedCodexWeeks(db, { userId, deviceId, accountKey: `codex:account:${accountId}`, now })
    return written
  })()
  pruneSamples(db, now)
  return n
}

// The move from box-keyed to account-keyed Codex history. Before a bridge
// named its Codex account, a box's Codex readings were filed under the box
// (codex:device:<id>:<paired-at>). The first account-keyed reading of a week
// would otherwise leave that box's row for the same week behind, never read
// again, and it would later show as a finished week with a stale, partly
// unused figure. So the box's row for each week still OPEN at this reading
// is folded into the account's row (moved when the account has none, merged
// when it has: newest reading wins, highest peak, earliest first reading,
// both box lists). Only open weeks move: a finished week's last reading
// before its reset is real history under the key it was read with, unless
// the account read that same week too (foldFinishedCodexWeeks). The
// box's hourly samples for that week move with it. Idempotent: once moved,
// nothing is left to find.
function adoptDeviceCodexWeeks(db, { userId, deviceId, accountKey, lines, asOf }) {
  if (!Number.isFinite(asOf)) return
  const device = db.prepare('SELECT created_at FROM devices WHERE id=? AND user_id=?').get(deviceId, userId)
  if (!device) return
  const deviceKey = `codex:device:${deviceId}:${device.created_at}`
  for (const l of lines) {
    if (!isCodexLine(l) || !isWeeklyLine(l) || typeof l.resets_at !== 'string') continue
    const parsed = Date.parse(l.resets_at)
    if (!Number.isFinite(parsed) || parsed <= asOf) continue
    const resetAt = Math.round(parsed / HOUR_MS) * HOUR_MS
    const old = db.prepare(
      `SELECT reset_at, label, percent, peak, first_at, last_at, devices FROM usage_windows
       WHERE user_id=? AND account_key=? AND line_id=? AND reset_at BETWEEN ? AND ? AND reset_at > ? AND ended_at IS NULL`
    ).all(userId, deviceKey, l.id, resetAt - RESET_SLACK_MS, resetAt + RESET_SLACK_MS, asOf)
    for (const o of old) {
      const target = db.prepare(
        `SELECT reset_at, percent, peak, first_at, last_at, devices, ended_at FROM usage_windows
         WHERE user_id=? AND account_key=? AND line_id=? AND reset_at BETWEEN ? AND ? ORDER BY ABS(reset_at - ?) LIMIT 1`
      ).get(userId, accountKey, l.id, o.reset_at - RESET_SLACK_MS, o.reset_at + RESET_SLACK_MS, o.reset_at)
      // The account's week may already have ended early. Do not fold stale
      // box readings into that frozen history.
      if (target && target.ended_at !== null) continue
      if (!target) {
        db.prepare('UPDATE usage_windows SET account_key=? WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?')
          .run(accountKey, userId, deviceKey, l.id, o.reset_at)
      } else {
        const devices = parseDevices(target.devices)
        for (const id of parseDevices(o.devices)) if (!devices.includes(id) && devices.length < DEVICES_MAX) devices.push(id)
        const newest = o.last_at > target.last_at
        db.prepare(
          `UPDATE usage_windows SET percent=?, peak=?, first_at=?, last_at=?, devices=?
           WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?`
        ).run(newest ? o.percent : target.percent, Math.max(o.peak, target.peak), Math.min(o.first_at, target.first_at),
          Math.max(o.last_at, target.last_at), JSON.stringify(devices), userId, accountKey, l.id, target.reset_at)
        db.prepare('DELETE FROM usage_windows WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?')
          .run(userId, deviceKey, l.id, o.reset_at)
      }
      // Hourly samples of that week: an hour the account already has keeps
      // the higher reading.
      const samples = db.prepare('SELECT hour, percent, reset_at FROM usage_samples WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?')
        .all(userId, deviceKey, l.id, o.reset_at)
      for (const smp of samples) {
        db.prepare(
          `INSERT INTO usage_samples(user_id, account_key, line_id, hour, percent, reset_at) VALUES (?,?,?,?,?,?)
           ON CONFLICT(user_id, account_key, line_id, hour) DO UPDATE SET
             percent = CASE WHEN excluded.reset_at > reset_at THEN excluded.percent
                            WHEN excluded.reset_at < reset_at THEN percent
                            ELSE MAX(percent, excluded.percent) END,
             reset_at = MAX(reset_at, excluded.reset_at)`
        ).run(userId, accountKey, l.id, smp.hour, smp.percent, smp.reset_at)
      }
      db.prepare('DELETE FROM usage_samples WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?').run(userId, deviceKey, l.id, o.reset_at)
    }
  }
}

// A finished week read under the box AND under the account the box now names
// is one week listed twice, the second time as a login of its own. The
// account's row stays exactly as it is, an early end included, and gains the
// box; the box's row and samples go. They are the same week when their
// resets are within RESET_SLACK_MS and nothing contradicts it: the box read
// it before the account's week was over, and no higher than the account had
// reached by then (a week's use only grows). A week the account has no
// reading of stays under the box. Two different logins can only be confused
// if their weeks reset within the slack and their figures fit too.
// Cheap on every report: without box-keyed rows it is one indexed lookup.
function foldFinishedCodexWeeks(db, { userId, deviceId, accountKey, now }) {
  const device = db.prepare('SELECT created_at FROM devices WHERE id=? AND user_id=?').get(deviceId, userId)
  if (!device) return
  const deviceKey = `codex:device:${deviceId}:${device.created_at}`
  const finished = db.prepare(
    `SELECT line_id, reset_at, percent, first_at, last_at, devices FROM usage_windows
     WHERE user_id=? AND account_key=? AND COALESCE(ended_at, reset_at) <= ?`
  ).all(userId, deviceKey, now)
  for (const o of finished) {
    const target = db.prepare(
      `SELECT reset_at, ended_at, peak, last_at, devices FROM usage_windows
       WHERE user_id=? AND account_key=? AND line_id=? AND reset_at BETWEEN ? AND ? ORDER BY ABS(reset_at - ?) LIMIT 1`
    ).get(userId, accountKey, o.line_id, o.reset_at - RESET_SLACK_MS, o.reset_at + RESET_SLACK_MS, o.reset_at)
    if (!target || o.first_at >= (target.ended_at ?? target.reset_at)) continue
    if (o.last_at <= target.last_at && o.percent > target.peak) continue
    const devices = parseDevices(target.devices)
    for (const id of parseDevices(o.devices)) if (!devices.includes(id) && devices.length < DEVICES_MAX) devices.push(id)
    db.prepare('UPDATE usage_windows SET devices=? WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?')
      .run(JSON.stringify(devices), userId, accountKey, o.line_id, target.reset_at)
    db.prepare('DELETE FROM usage_windows WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?').run(userId, deviceKey, o.line_id, o.reset_at)
    db.prepare('DELETE FROM usage_samples WHERE user_id=? AND account_key=? AND line_id=? AND reset_at=?').run(userId, deviceKey, o.line_id, o.reset_at)
  }
}

// What the box's own stored report says about Codex: whether it carries
// Codex lines read recently (then they are its Codex history, and its
// sessions' frames are not a second source), and the Codex account it last
// named, if any.
function boxCodexReport(db, userId, deviceId, now) {
  const st = getDeviceStatus(db, userId, deviceId)
  const id = st?.codex_account?.id
  const accountId = typeof id === 'string' && id ? id : null
  if (!Array.isArray(st?.limits?.lines) || !st.limits.lines.some(isCodexLine)) return { fresh: false, accountId }
  const at = limitsAsOf(st.limits, 'codex')
  return { fresh: Number.isFinite(at) && at >= now - BOX_CODEX_FRESH_MS, accountId }
}

// A session's persisted status (sanitizeConvoStatus): only Codex's meters,
// and only for a box whose box_status carries none read in the last hour (an
// older bridge, or a box whose account read is failing). They are filed
// under the Codex account the box's report last named, whatever that
// reading's age, so a failing read never splits one week between the account
// and the box; under the box only when it has never named one. These frames
// are dated with the time the journal received them, not when the meters
// were read.
export function recordSessionUsage(db, { userId, deviceId, status, now = Date.now() }) {
  if (!status?.limits || !status.limits.lines?.some(isCodexLine)) return 0
  const box = boxCodexReport(db, userId, deviceId, now)
  if (box.fresh) return 0
  const n = db.transaction(() => recordBlock(db, {
    userId, deviceId, agent: 'codex', email: null, accountId: box.accountId, limits: status.limits, readAt: limitsAsOf(status.limits, 'codex'), now,
  }))()
  pruneSamples(db, now)
  return n
}

const iso = (ms) => new Date(ms).toISOString()

// The meters whose unused share counts as waste: the all-models weekly
// window (Claude's week_all, Codex's main "codex" bucket). A per-model week
// (Claude's week_fable, a model-specific Codex bucket) is spent from the
// same allowance, so what it leaves unused is not lost.
const countsAsWaste = (agent, id) => (agent === 'codex' ? id.startsWith('codex:codex:') : id === 'week_all')

// The finished weeks with no reading at all, once the meter's weekly rhythm
// is known: every whole week on from a known reset that ended (by `now`)
// before the next known reset. `resets` is ascending and may start with an
// anchor older than `since` (the rhythm is known from it, but its own week
// is not listed). Newest first.
function unknownWeeks(resets, { since, now }) {
  const out = []
  for (let i = 0; i < resets.length; i++) {
    const next = i + 1 < resets.length ? resets[i + 1] : Infinity
    for (let t = resets[i] + WEEK_MS; t <= now && t < next - RESET_SLACK_MS; t += WEEK_MS) {
      if (t > since) out.push(t)
    }
  }
  return out.sort((a, b) => b - a)
}

const weekDates = (resetAt) => ({ resets_at: iso(resetAt), reset_at: resetAt, week_start: resetAt - WEEK_MS })

// The read side: every account's weekly meters over the last `weeks` weeks.
// `excludePrivate` (an ordinary agent caller) leaves out anything only a
// private box reported, and private boxes' names everywhere.
//
//   { now, weeks, accounts: [{ key, agent, email?, plan?, boxes: [name],
//       meters: [{ id, label, primary, counts_as_waste,
//         current?: { resets_at, reset_at, week_start, percent, unused, as_of },
//         windows: [{ resets_at, reset_at, week_start, ended_at?, ended_early?, percent, unused, peak, first_at, last_at, last_reading_gap_s }],  // newest first, finished only
//         unknown_windows: [{ resets_at, reset_at, week_start }],  // finished weeks with no reading, newest first
//         average_unused? }] }] }
export function readUsageHistory(db, userId, { weeks = WEEKS_DEFAULT, now = Date.now(), excludePrivate = false, includeDaily = false } = {}) {
  const since = now - weeks * WEEK_MS
  const rows = db.prepare(
    `SELECT account_key, line_id, reset_at, ended_at, agent, label, percent, peak, first_at, last_at, devices
     FROM usage_windows WHERE user_id=? AND COALESCE(ended_at, reset_at) > ? ORDER BY account_key, line_id, reset_at DESC`
  ).all(userId, since)
  // The chart needs observations, not just the newest snapshot of each week.
  // Keep the latest stored hour of each UTC day per original reset identity.
  // Samples lack device attribution, so never expose them to filtered agents.
  const daily = new Map()
  if (includeDaily && !excludePrivate) {
    const samples = db.prepare(
      `SELECT account_key, line_id, reset_at, MAX(hour) AS hour, percent
       FROM usage_samples WHERE user_id=? AND hour>=? AND hour<=?
       GROUP BY account_key, line_id, reset_at, hour / 86400000
       ORDER BY hour`
    ).all(userId, since - WEEK_MS, now)
    for (const s of samples) {
      const key = JSON.stringify([s.account_key, s.line_id, s.reset_at])
      if (!daily.has(key)) daily.set(key, [])
      daily.get(key).push({ hour: s.hour, percent: s.percent })
    }
  }
  // The newest window before the range, per meter: it fixes the weekly
  // rhythm for a gap at the start of the range.
  const anchors = new Map(db.prepare(
    `SELECT account_key, line_id, MAX(COALESCE(ended_at, reset_at)) AS reset_at FROM usage_windows
     WHERE user_id=? AND COALESCE(ended_at, reset_at) <= ? GROUP BY account_key, line_id`
  ).all(userId, since).map((r) => [`${r.account_key}\n${r.line_id}`, r.reset_at]))
  // id -> {name, created_at}. A box is named under a window only if it was
  // already paired when the window was last read: an id handed out again
  // must not put the newcomer's name on its predecessor's history.
  const boxes = new Map(db.prepare("SELECT id, name, created_at FROM devices WHERE user_id=? AND kind='agent'").all(userId).map((d) => [d.id, d]))
  const privacy = new Map()
  const isPrivate = (id) => { if (!privacy.has(id)) privacy.set(id, isPrivateDevice(db, id)); return privacy.get(id) }
  // Codex account id -> the login a box currently reports for it (display only).
  const codexLogins = new Map()
  for (const [id, st] of deviceStatuses(db, userId)) {
    const ca = st?.codex_account
    if (typeof ca?.id !== 'string' || (excludePrivate && isPrivate(id))) continue
    const key = ca.id.toLowerCase()
    // Boxes on one account may each know a different part of it: fill what
    // is missing, never overwrite what an earlier box gave.
    const seen = codexLogins.get(key) || {}
    const email = seen.email || (ca.email ? ca.email.toLowerCase() : null)
    const plan = seen.plan || ca.plan || null
    codexLogins.set(key, { ...(email ? { email } : {}), ...(plan ? { plan } : {}) })
  }
  const accounts = new Map()
  for (const r of rows) {
    let devices = parseDevices(r.devices)
    if (excludePrivate) {
      devices = devices.filter((id) => !isPrivate(id))
      if (!devices.length) continue
    }
    let a = accounts.get(r.account_key)
    if (!a) {
      const login = r.account_key.startsWith(`${r.agent}:login:`) ? r.account_key.slice(r.agent.length + 7) : null
      const codexId = r.account_key.startsWith('codex:account:') ? r.account_key.slice('codex:account:'.length) : null
      const shown = login ? { email: login } : codexId ? (codexLogins.get(codexId) || {}) : {}
      a = { key: r.account_key, agent: r.agent, ...shown, boxIds: new Set(), meters: new Map() }
      accounts.set(r.account_key, a)
    }
    for (const id of devices) if (boxes.has(id) && boxes.get(id).created_at <= r.last_at) a.boxIds.add(id)
    let m = a.meters.get(r.line_id)
    if (!m) { m = { id: r.line_id, label: r.label, windows: [], resets: [] }; a.meters.set(r.line_id, m) }
    const endAt = r.ended_at ?? r.reset_at
    const samples = daily.get(JSON.stringify([r.account_key, r.line_id, r.reset_at]))
    const dailyFields = samples ? { daily_samples: samples.filter(s => s.hour <= endAt) } : {}
    m.resets.push(endAt)
    if (endAt > now) {
      // Newest first, so the first unfinished window is the one in progress.
      if (!m.current) {
        m.current = { ...weekDates(r.reset_at), percent: r.percent, unused: 100 - r.percent, as_of: r.last_at, ...dailyFields }
      }
    } else {
      m.windows.push({
        ...weekDates(r.reset_at),
        ...(r.ended_at !== null ? { reset_at: endAt, ended_at: endAt, ended_early: true } : {}),
        percent: r.percent, unused: 100 - r.percent, peak: r.peak, first_at: r.first_at, last_at: r.last_at,
        // How long before the reset the window's last reading was taken: a
        // figure read days before the reset may understate what was spent.
        last_reading_gap_s: Math.max(0, Math.round((endAt - r.last_at) / 1000)),
        ...dailyFields,
      })
    }
  }
  const primaryRank = (m) => (m.id === 'week_all' ? 0 : m.id === 'codex:codex:secondary' ? 1 : m.id.startsWith('codex:codex:') ? 2 : 3)
  const out = []
  for (const a of accounts.values()) {
    const meters = [...a.meters.values()].sort((x, y) => primaryRank(x) - primaryRank(y) || (x.id < y.id ? -1 : 1))
    meters.forEach((m, i) => {
      m.primary = i === 0
      m.counts_as_waste = countsAsWaste(a.agent, m.id)
      const anchor = anchors.get(`${a.key}\n${m.id}`)
      const resets = [...(anchor !== undefined ? [anchor] : []), ...m.resets].sort((x, y) => x - y)
      m.unknown_windows = unknownWeeks(resets, { since, now }).map(weekDates)
      delete m.resets
      m.windows.sort((x, y) => y.reset_at - x.reset_at)
      // Neither unknown weeks nor truncated weeks are full-week waste.
      const fullWeeks = m.windows.filter((w) => !w.ended_early)
      if (fullWeeks.length) m.average_unused = Math.round(fullWeeks.reduce((s, w) => s + w.unused, 0) / fullWeeks.length)
    })
    const boxNames = [...a.boxIds].map((id) => boxes.get(id).name).sort()
    out.push({
      key: a.key, agent: a.agent, ...(a.email ? { email: a.email } : {}), ...(a.plan ? { plan: a.plan } : {}), boxes: boxNames, meters,
    })
  }
  out.sort((x, y) => (x.agent === y.agent ? (x.key < y.key ? -1 : 1) : x.agent === 'claude' ? -1 : 1))
  return { now, weeks, accounts: out }
}
