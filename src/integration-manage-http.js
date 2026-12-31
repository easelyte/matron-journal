// HTTP surface for managing integrations (spec: integration identities §6.1,
// §8.1, §8.2). Client tokens only: an agent gets 403, and an integration
// token never gets here (the gate in src/integration-http.js stops it).
// The work and its audit are src/integration-manage.js.
//
// `approval` is a signed account statement (src/approval-keys.js): always
// needed to create, rotate and confirm, and to PATCH when the change adds a
// scope (src/integration-manage.js step-up). It is passed through to the
// change, which checks it inside its own transaction.
//
//   GET    /integrations                  → {integrations: [view], boxes: [...]}
//   POST   /integrations                  {slug, display_name, scopes?, push_level?, caps?, approval} → 201 {integration, token}
//   GET    /integrations/:id              → {integration}
//   PATCH  /integrations/:id              {display_name?, scopes?, push_level?, caps?, approval?} → {integration}
//   POST   /integrations/:id/rotate       {approval} → {integration, token}
//   POST   /integrations/:id/confirm      {approval} → {integration}
//   DELETE /integrations/:id              revoke → {integration}
//   POST   /integrations/:id/remove       → {removed: true, closed}
//   GET    /integrations/:id/writes?limit=&before=     → {writes, next_before}
//   GET    /integrations/:id/admin-log?limit=&before=  → {entries, next_before}
import { json, readBody, recheckCaller } from './http-body.js'
import { securityLogOf } from './security-log.js'
import { listBoxIntegrations } from './box-integrations.js'
import {
  ManageError, listIntegrations, requireIntegrationRecord, integrationView, createIntegration, updateIntegration,
  rotateIntegration, revokeIntegration, removeIntegration, confirmIntegration, writesOf, adminLogOf, PAGE_DEFAULT, PAGE_MAX,
} from './integration-manage.js'

const ipOf = (req) => req.headers['cf-connecting-ip'] || req.socket.remoteAddress || null

// ?limit=&before= → {limit, before}, or null when malformed.
function page(url) {
  const int = (name) => {
    if (!url.searchParams.has(name)) return undefined
    const raw = url.searchParams.get(name)
    return /^\d{1,15}$/.test(raw) ? Number(raw) : null
  }
  const limit = int('limit')
  const before = int('before')
  if (limit === null || before === null || limit === 0) return null
  return { limit: Math.min(limit ?? PAGE_DEFAULT, PAGE_MAX), before: before ?? null }
}

export async function handleIntegrationsManageRoute(ctx, req, res, url, who) {
  if (url.pathname !== '/integrations' && !url.pathname.startsWith('/integrations/')) return false
  const { db } = ctx
  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }
  const actor = { actor: 'client', deviceId: who.deviceId, deviceName: who.name, ip: ipOf(req) }
  const mctx = { ...ctx, securityLog: securityLogOf(ctx) }
  const one = url.pathname.match(/^\/integrations\/(\d+)$/)
  const sub = url.pathname.match(/^\/integrations\/(\d+)\/(rotate|confirm|remove|writes|admin-log)$/)
  const id = Number((one ?? sub)?.[1])
  try {
    if (req.method === 'GET' && url.pathname === '/integrations') {
      json(res, 200, { integrations: listIntegrations(db, who.userId), boxes: listBoxIntegrations(db, who.userId) })
    } else if (req.method === 'POST' && url.pathname === '/integrations') {
      const body = await readBody(req)
      // The device may have been signed out while the body was on its way.
      recheckCaller(req)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ManageError(400, 'bad_request')
      json(res, 201, createIntegration(mctx, who.userId, body, actor, Date.now(), { approval: body.approval ?? null }))
    } else if (req.method === 'GET' && one) {
      json(res, 200, { integration: integrationView(db, requireIntegrationRecord(db, who.userId, id)) })
    } else if (req.method === 'PATCH' && one) {
      const body = await readBody(req)
      recheckCaller(req)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ManageError(400, 'bad_request')
      const { approval = null, ...change } = body
      json(res, 200, { integration: updateIntegration(mctx, who.userId, id, change, actor, Date.now(), { approval }) })
    } else if (req.method === 'DELETE' && one) {
      json(res, 200, { integration: revokeIntegration(mctx, who.userId, id, actor) })
    } else if (req.method === 'POST' && sub && (sub[2] === 'rotate' || sub[2] === 'confirm')) {
      const body = await readBody(req)
      recheckCaller(req)
      const approval = body && typeof body === 'object' && !Array.isArray(body) ? body.approval ?? null : null
      json(res, 200, sub[2] === 'rotate'
        ? rotateIntegration(mctx, who.userId, id, actor, Date.now(), { approval })
        : { integration: confirmIntegration(mctx, who.userId, id, actor, Date.now(), { approval }) })
    } else if (req.method === 'POST' && sub && sub[2] === 'remove') {
      json(res, 200, { removed: true, ...removeIntegration(mctx, who.userId, id, actor) })
    } else if (req.method === 'GET' && sub && (sub[2] === 'writes' || sub[2] === 'admin-log')) {
      const p = page(url)
      if (!p) throw new ManageError(400, 'bad_request')
      requireIntegrationRecord(db, who.userId, id)
      json(res, 200, sub[2] === 'writes' ? writesOf(db, id, p) : adminLogOf(db, id, p))
    } else {
      return false
    }
  } catch (err) {
    if (!(err instanceof ManageError)) throw err
    json(res, err.status, { error: err.code, ...err.extra })
  }
  return true
}
