import { getDeviceStatus } from './db.js'

const DAY = 86400000
const dayOf = ts => new Date(ts).toISOString().slice(0, 10)
const fields = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens']
const label = v => typeof v === 'string' && v.length > 0 && v.length <= 200
const count = v => Number.isSafeInteger(v) && v >= 0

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

export const TOKEN_DAYS_DEFAULT = 7
export const TOKEN_DAYS_MAX = 90

// The 7-day rollups keep their names and window. `days` widens only the
// detailed rows: per day, account, agent, machine and model, with each token
// type, so a client can price usage per model and attribute it per account.
export function readUsageTokens(db, userId, { now = Date.now(), excludePrivate = false, days = TOKEN_DAYS_DEFAULT } = {}) {
  const first = dayOf(now - 6 * DAY), last = dayOf(now)
  const priv = excludePrivate ? 'AND device_id NOT IN (SELECT id FROM private_devices)' : ''
  const rows = db.prepare(`SELECT day, machine, model, SUM(tokens) tokens, SUM(COALESCE(cost_usd,0)) cost_usd
    FROM usage_tokens WHERE user_id=? AND day BETWEEN ? AND ? ${priv}
    GROUP BY day, machine, model`).all(userId, first, last)
  const detailed = db.prepare(`SELECT day, account, agent, machine, model, SUM(tokens) tokens,
      SUM(input_tokens) input_tokens, SUM(output_tokens) output_tokens, SUM(cache_read) cache_read, SUM(cache_create) cache_create
    FROM usage_tokens WHERE user_id=? AND day BETWEEN ? AND ? ${priv}
    GROUP BY day, account, agent, machine, model
    ORDER BY day, machine, model`).all(userId, dayOf(now - (days - 1) * DAY), last)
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
  return { by_model_7d: aggregate('model'), by_machine_7d: aggregate('machine'), by_day_machine_model: rows,
    days, by_day_account_machine_model: detailed }
}
