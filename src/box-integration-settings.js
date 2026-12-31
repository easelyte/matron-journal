// The owner's switch per service of a box: when the box should use it. Kept
// apart from the box's own report (src/box-integrations.js), which only says
// which services can be switched. The box reads its record from hello_ok and
// hears {kind:'integrations_settings'} on a change; nothing is journaled.
// Only the owner's apps may change it: no agent can.
import { AGENTS } from './box-defaults.js'
import { validId } from './box-integrations.js'
import { deviceFeatures } from './db.js'
import { json, readBody } from './http-body.js'
import { badRequest } from './http-who.js'

export const SETTINGS_FEATURE = 'integrations_settings_v1'
const WHEN = ['off', 'per_chat', 'every_chat', null]

export function getIntegrationSettings(db, userId, deviceId) {
  const row = db.prepare('SELECT rev, services FROM box_integration_settings WHERE device_id=? AND user_id=?').get(deviceId, userId)
  return row ? { rev: row.rev, services: JSON.parse(row.services) } : { rev: 0, services: [] }
}

export const settingsFrame = (deviceId, record) => ({ kind: 'integrations_settings', device_id: deviceId, ...record })

// `when` null removes the service. Answers {error} or {record, changed}.
export function setIntegrationSetting(db, userId, deviceId, { id, agent, when }) {
  return db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='agent'").get(deviceId, userId)) {
      return { error: 'not_found' }
    }
    const record = getIntegrationSettings(db, userId, deviceId)
    const same = (row) => row.id === id && row.agent === agent
    const saved = record.services.find(same)
    const report = db.prepare('SELECT report FROM box_integrations WHERE device_id=? AND user_id=?').get(deviceId, userId)
    const settable = !!report && JSON.parse(report.report).services.some((row) => same(row) && row.settable === true)
    // A saved setting can always be removed or turned off.
    if (!settable && !(saved && (when === null || when === 'off'))) return { error: 'not_settable' }
    if ((saved?.when ?? null) === when) return { record, changed: false }
    const services = when === null ? record.services.filter((row) => !same(row))
      : saved ? record.services.map((row) => (same(row) ? { id, agent, when } : row))
        : [...record.services, { id, agent, when }]
    const next = { rev: record.rev + 1, services }
    db.prepare(`
      INSERT INTO box_integration_settings(device_id, user_id, rev, services) VALUES (?,?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET rev=excluded.rev, services=excluded.services
    `).run(deviceId, userId, next.rev, JSON.stringify(services))
    return { record: next, changed: true }
  }).immediate()
}

// PUT /box-integrations/:device_id/services/:id
export async function handleBoxIntegrationSettingsRoute({ db, hub }, req, res, url, who) {
  const m = url.pathname.match(/^\/box-integrations\/(\d+)\/services\/([^/]+)$/)
  if (!m || req.method !== 'PUT') return false
  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }
  const deviceId = Number(m[1])
  const id = m[2]
  const body = await readBody(req)
  const { agent, when } = body
  if (!validId(id) || !AGENTS.includes(agent) || !WHEN.includes(when) ||
      Object.keys(body).some((key) => key !== 'agent' && key !== 'when')) return badRequest(res)
  const r = setIntegrationSetting(db, who.userId, deviceId, { id, agent, when })
  if (r.error) { json(res, r.error === 'not_found' ? 404 : 409, { error: r.error }); return true }
  if (r.changed) {
    const frame = settingsFrame(deviceId, r.record)
    // Each on its own: the same value saved again sends nothing, so a box that
    // missed its frame because an app's send failed would wait for a reconnect.
    const live = (to, send) => {
      try { send() } catch (err) { console.error(`integration settings: live frame to the ${to} failed (saved)`, err) }
    }
    live('box', () => {
      if (deviceFeatures(db, deviceId)?.includes(SETTINGS_FEATURE)) hub.sendToDevice(who.userId, deviceId, frame)
    })
    live('apps', () => hub.sendToClients(who.userId, frame))
  }
  json(res, 200, { device_id: deviceId, ...r.record })
  return true
}
