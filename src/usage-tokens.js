import { getDeviceStatus } from './db.js'

const DAY = 86400000
const dayOf = ts => new Date(ts).toISOString().slice(0, 10)
const fields = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens']
const label = v => typeof v === 'string' && v.length > 0 && v.length <= 200
const count = v => Number.isSafeInteger(v) && v >= 0
const dateLabel = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

export function pruneUsageTokens(db, now = Date.now()) {
  db.prepare('DELETE FROM usage_tokens WHERE ts < ?').run(now - 90 * DAY)
}

export function recordUsageTokens(db, { userId, deviceId, frame, now = Date.now() }) {
  const { turn_id, convo_id, agent, ts, models } = frame
  if (!label(turn_id) || !label(convo_id) || !['claude', 'codex'].includes(agent) ||
      !count(ts) || ts < now - 90 * DAY || ts > now + DAY ||
      !Array.isArray(models) || !models.length || models.length > 32 ||
      models.some(u => !u || !label(u.model) || !fields.every(k => count(u[k])) ||
        (u.costUSD !== undefined && (!Number.isFinite(u.costUSD) || u.costUSD < 0))) ||
      new Set(models.map(u => u.model)).size !== models.length) return false
  const status = getDeviceStatus(db, userId, deviceId)
  const account = label(frame.account) ? frame.account : (agent === 'codex' ? status?.codex_account?.id || status?.codex_account?.email : status?.account?.email)
  const machine = db.prepare('SELECT name FROM devices WHERE id=? AND user_id=?').get(deviceId, userId)?.name
  if (!machine) return false
  const insert = db.prepare(`INSERT OR IGNORE INTO usage_tokens
    (user_id, device_id, machine, account, agent, convo_id, turn_id, model, ts, day, tokens, cost_usd, input_tokens, output_tokens, cache_read, cache_create)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  db.transaction(() => {
    for (const u of models) insert.run(userId, deviceId, machine, account || null, agent, convo_id, turn_id, u.model, ts,
      dayOf(ts), fields.reduce((n, k) => n + u[k], 0), u.costUSD ?? null, ...fields.map(k => u[k]))
  })()
  return true
}

// The deployed legacy snapshot may carry a complete list of recent sessions
// (or a single model/machine and daily totals). Use those only when all
// published seven-day marginals reconcile; a truncated list isn't a basis
// for subtracting native machine-days.
function snapshotDayRows(snapshot, first, last) {
  if (Array.isArray(snapshot?.by_day_machine_model)) return snapshot.by_day_machine_model
  if (!Array.isArray(snapshot?.by_machine_7d) || !Array.isArray(snapshot?.by_model_7d)) return null
  const machines = snapshot.by_machine_7d
  const models = snapshot.by_model_7d
  const valid = r => r && label(r.machine) && label(r.model) && count(r.tokens) &&
    Number.isFinite(r.cost_usd) && r.cost_usd >= 0
  const candidates = []
  if (machines.length === 1 && models.length === 1 && Array.isArray(snapshot.daily)) {
    candidates.push(snapshot.daily.filter(r => dateLabel(r?.day) && r.day >= first && r.day <= last)
      .map(r => ({ ...r, machine: machines[0]?.machine, model: models[0]?.model })))
  }
  if (Array.isArray(snapshot.recent_sessions)) {
    candidates.push(snapshot.recent_sessions.filter(r => count(r?.ended_ms) && r.ended_ms <= 253402300799999)
      .map(r => ({ ...r, day: dayOf(r.ended_ms) })).filter(r => r.day >= first && r.day <= last))
  }
  const matches = (rows, expected, key) => {
    const totals = new Map()
    for (const row of rows) {
      const old = totals.get(row[key]) || { tokens: 0, cost_usd: 0 }
      old.tokens += row.tokens
      old.cost_usd += row.cost_usd
      totals.set(row[key], old)
    }
    return totals.size === expected.length && expected.every(r => {
      const got = totals.get(r?.[key])
      return got && got.tokens === r.tokens && Number.isFinite(r.cost_usd) &&
        Math.abs(got.cost_usd - r.cost_usd) < 0.000001
    })
  }
  return candidates.find(rows => rows.every(valid) &&
    matches(rows, machines, 'machine') && matches(rows, models, 'model')) || null
}

// Snapshot daily breakdowns, if available, are authoritative only on machine-days
// without native telemetry. Legacy aggregate-only snapshots cannot be split by day.
export function readUsageTokens(db, userId, { now = Date.now(), excludePrivate = false, snapshot = null } = {}) {
  const first = dayOf(now - 6 * DAY), last = dayOf(now)
  const rows = db.prepare(`SELECT day, machine, model, SUM(tokens) tokens, SUM(COALESCE(cost_usd,0)) cost_usd
    FROM usage_tokens WHERE user_id=? AND day BETWEEN ? AND ?
    ${excludePrivate ? 'AND device_id NOT IN (SELECT id FROM private_devices)' : ''}
    GROUP BY day, machine, model`).all(userId, first, last)
  const covered = new Set(rows.map(r => JSON.stringify([r.machine, r.day])))
  const snapshotRows = snapshotDayRows(snapshot, first, last)
  if (snapshotRows) {
    for (const r of snapshotRows) {
      if (r && label(r.machine) && label(r.model) && dateLabel(r.day) && r.day >= first && r.day <= last &&
          count(r.tokens) && Number.isFinite(r.cost_usd) && r.cost_usd >= 0 &&
          !covered.has(JSON.stringify([r.machine, r.day]))) rows.push(r)
    }
  }
  const aggregate = key => {
    const map = new Map()
    for (const r of rows) {
      const total = map.get(r[key]) || { [key]: r[key], tokens: 0, cost_usd: 0 }
      total.tokens += r.tokens
      total.cost_usd += r.cost_usd
      map.set(r[key], total)
    }
    return [...map.values()].sort((a, b) => b.tokens - a.tokens || a[key].localeCompare(b[key]))
  }
  const result = { by_model_7d: aggregate('model'), by_machine_7d: aggregate('machine') }
  // Old snapshots have only independent seven-day marginals. They can be
  // included intact only if none of their machines overlap native coverage.
  if (!snapshotRows &&
      Array.isArray(snapshot?.by_machine_7d) && Array.isArray(snapshot?.by_model_7d) &&
      !snapshot.by_machine_7d.some(r => rows.some(n => n.machine === r?.machine))) {
    for (const [key, name] of [['model', 'by_model_7d'], ['machine', 'by_machine_7d']]) {
      for (const r of snapshot[name]) {
        if (!r || !label(r[key]) || !count(r.tokens) || !Number.isFinite(r.cost_usd) || r.cost_usd < 0) continue
        const old = result[name].find(n => n[key] === r[key])
        if (old) { old.tokens += r.tokens; old.cost_usd += r.cost_usd }
        else result[name].push({ [key]: r[key], tokens: r.tokens, cost_usd: r.cost_usd })
      }
      result[name].sort((a, b) => b.tokens - a.tokens)
    }
  }
  return result
}
