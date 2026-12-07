import { getDeviceStatus } from './db.js'

const DAY = 86400000
const RETENTION_DAYS = 90
const dayOf = ts => new Date(ts).toISOString().slice(0, 10)
const fields = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens']
const label = v => typeof v === 'string' && v.length > 0 && v.length <= 200
const count = v => Number.isSafeInteger(v) && v >= 0

export function pruneUsageTokens(db, now = Date.now()) {
  db.prepare('DELETE FROM usage_tokens WHERE ts < ?').run(now - RETENTION_DAYS * DAY)
}

export function recordUsageTokens(db, { userId, deviceId, frame, now = Date.now() }) {
  const { turn_id, convo_id, agent, ts, models } = frame
  if (!label(turn_id) || !label(convo_id) || !['claude', 'codex'].includes(agent) ||
      !count(ts) || ts < now - RETENTION_DAYS * DAY || ts > now + DAY ||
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

// Explicit ranges use whole UTC calendar days, including the partial oldest
// retained day. Invalid calendar dates must not be silently normalized.
export function validUsageTokenRange(from, to, now = Date.now()) {
  const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    day.length === 10 && Number.isFinite(Date.parse(day)) && dayOf(Date.parse(day)) === day
  return validDay(from) && validDay(to) && from <= to &&
    Date.parse(to) - Date.parse(from) < 92 * DAY &&
    from >= dayOf(now - RETENTION_DAYS * DAY)
}

export function readUsageTokens(db, userId, { now = Date.now(), excludePrivate = false,
  from = dayOf(now - 6 * DAY), to = dayOf(now) } = {}) {
  const rows = db.prepare(`SELECT day, machine, account, agent, model,
    SUM(input_tokens) input_tokens, SUM(output_tokens) output_tokens,
    SUM(cache_read) cache_read, SUM(cache_create) cache_create,
    SUM(tokens) tokens, SUM(COALESCE(cost_usd,0)) cost_usd,
    COUNT(*) - COUNT(cost_usd) unknown_cost
    FROM usage_tokens WHERE user_id=? AND day BETWEEN ? AND ?
    ${excludePrivate ? 'AND device_id NOT IN (SELECT id FROM private_devices)' : ''}
    GROUP BY day, machine, account, agent, model
    ORDER BY day, tokens DESC, machine, account, agent, model`).all(userId, from, to)

  // Collapse the detailed groups into the legacy day/machine/model shape.
  const daily = new Map()
  for (const r of rows) {
    const key = JSON.stringify([r.day, r.machine, r.model])
    const total = daily.get(key) || { day: r.day, machine: r.machine, model: r.model, tokens: 0, cost_usd: 0 }
    total.tokens += r.tokens
    total.cost_usd += r.cost_usd
    daily.set(key, total)
  }
  // Match SQLite's default BINARY ordering used by the old GROUP BY.
  const binaryCompare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))
  const byDay = [...daily.values()].sort((a, b) => binaryCompare(a.day, b.day) ||
    binaryCompare(a.machine, b.machine) || binaryCompare(a.model, b.model))
  const aggregate = key => {
    const map = new Map()
    for (const r of byDay) {
      const total = map.get(r[key]) || { [key]: r[key], tokens: 0, cost_usd: 0 }
      total.tokens += r.tokens
      total.cost_usd += r.cost_usd
      map.set(r[key], total)
    }
    return [...map.values()].sort((a, b) => b.tokens - a.tokens || a[key].localeCompare(b[key]))
  }
  return { by_model_7d: aggregate('model'), by_machine_7d: aggregate('machine'), by_day_machine_model: byDay,
    range: { from, to }, rows }
}
