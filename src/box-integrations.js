import { AGENTS } from './box-defaults.js'
import { json } from './http-body.js'

const MAX_ROWS = 64
const REFRESH_MS = 60_000
const WHEN = ['off', 'per_chat', 'every_chat']
const ACCESS = ['read', 'write', 'unknown', null]
const BLOCKED = ['agent_too_old', 'hooks_off', null]

function cleanText(value, limit) {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, '').trim()
  if (clean.length <= limit) return clean
  let end = 0
  for (const char of clean) {
    end += char.length
    if (--limit === 0) break
  }
  return clean.slice(0, end)
}

export function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 64 && !/[^a-z0-9_.-]/.test(id)
}

function cleanRows(rows, cleanRow, keyOf) {
  const seen = new Set()
  const out = []
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || !validId(raw.id)) continue
    const name = cleanText(raw.name, 80)
    if (!name) continue
    const row = cleanRow(raw, name)
    if (!row) continue
    const key = keyOf(row)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

function cleanService(raw, name) {
  const { id, agent, connected, checked_at, when, access, blocked, settable } = raw
  if (!AGENTS.includes(agent) || (typeof connected !== 'boolean' && connected !== null)) return null
  if (checked_at !== null && (!Number.isSafeInteger(checked_at) || checked_at < 0)) return null
  return {
    id, agent, name, connected, checked_at,
    when: WHEN.includes(when) ? when : 'unknown',
    access: ACCESS.includes(access) ? access : 'unknown',
    blocked: BLOCKED.includes(blocked) ? blocked : 'unknown',
    // Left out unless true, so an older bridge's report is stored as before.
    ...(settable === true ? { settable } : {}),
  }
}

function cleanTool(raw, name) {
  const { id, description, when, needs_key } = raw
  if ((typeof description !== 'string' && description !== null) || typeof needs_key !== 'boolean') return null
  return { id, name, description: cleanText(description, 200), when: WHEN.includes(when) ? when : 'unknown', needs_key }
}

export function sanitizeIntegrationsReport({ v, services, tools, settings_rev }) {
  if (v !== 1 || !Array.isArray(services) || !Array.isArray(tools) ||
      services.length > MAX_ROWS || tools.length > MAX_ROWS) return null
  return {
    services: cleanRows(services, cleanService, (row) => `${row.id}:${row.agent}`),
    tools: cleanRows(tools, cleanTool, (row) => row.id),
    // The rev of the saved settings the box last applied, null for none yet.
    ...(settings_rev === null || (Number.isSafeInteger(settings_rev) && settings_rev >= 0) ? { settings_rev } : {}),
  }
}

// True only for a changed report, which the caller then sends live.
export function storeBoxIntegrations(db, userId, deviceId, report, now) {
  const reportJson = JSON.stringify(report)
  return db.transaction(() => {
    const current = db.prepare('SELECT report, reported_at FROM box_integrations WHERE device_id=? AND user_id=?').get(deviceId, userId)
    if (current?.report === reportJson) {
      if (now - current.reported_at >= REFRESH_MS) {
        db.prepare('UPDATE box_integrations SET reported_at=? WHERE device_id=?').run(now, deviceId)
      }
      return false
    }
    return db.prepare(`
      INSERT INTO box_integrations(device_id, user_id, report, reported_at)
      SELECT id, user_id, ?, ? FROM devices WHERE id=? AND user_id=? AND kind='agent'
      ON CONFLICT(device_id) DO UPDATE SET report=excluded.report, reported_at=excluded.reported_at
    `).run(reportJson, now, deviceId, userId).changes > 0
  }).immediate()
}

export function listBoxIntegrations(db, userId) {
  // Like GET /devices, the owner's clients see all their boxes, including
  // private or protected ones.
  return db.prepare(`
    SELECT d.id AS device_id, d.name, b.reported_at, b.report, s.rev, s.services AS saved
    FROM devices d LEFT JOIN box_integrations b ON b.device_id=d.id AND b.user_id=d.user_id
    LEFT JOIN box_integration_settings s ON s.device_id=d.id AND s.user_id=d.user_id
    WHERE d.user_id=? AND d.kind='agent' ORDER BY d.id
  `).all(userId).map(({ report, rev, saved, ...box }) => ({
    ...box, ...(report === null ? { services: [], tools: [] } : JSON.parse(report)),
    // Only for a box something was saved for.
    ...(rev === null ? {} : { settings: { rev, services: JSON.parse(saved) } }),
  }))
}

// GET /box-integrations, for the owner's apps only. Apart from /integrations,
// which manages the services that post INTO Matron.
export function handleBoxIntegrationsRoute({ db }, req, res, url, who) {
  if (url.pathname !== '/box-integrations' || req.method !== 'GET') return false
  if (who.kind !== 'client') json(res, 403, { error: 'forbidden' })
  else json(res, 200, { boxes: listBoxIntegrations(db, who.userId) })
  return true
}
