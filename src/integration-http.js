import { isDocsSharePath } from './docs-share-http.js'
// The integration gate and the integration routes (spec: integration
// identities §4.1, §6). An integration token (src/integrations.js) reaches
// http.js's device auth like any other token, and authToken answers it with
// kind 'integration'. From there it comes here and nowhere else: no
// existing handler ever sees an integration caller, so none of their
// `who.kind` checks has to know the kind exists.
//
// The gate answers, in this order:
//   401                          unknown token (http.js), or
//   401 integration_revoked      a revoked one (refuseIntegrationToken);
//                                both charged to the per-IP limiter
//   423 account_locked           the user's panic lock is on; nothing stored
//   403 integration_suspended    suspended by a panic lock and not yet
//                                re-confirmed by its owner; recorded
//   429 rate_limited             over the per-minute limit, which counts
//                                every authenticated call, refused or not
//   404 not_found                owner-only Docs routes
//   403 integrations_disabled    the journal's integrations_enabled is off
//   403 integration_route_forbidden  anything not in INTEGRATION_ROUTES,
//                                made-up paths included
// and then the route itself: 403 scope_missing, 400, 409, 413 and the daily
// caps' 429 (src/integration-api.js).
//
// The handlers take an integrationWho, a type of their own, never a `who`.
import { json, readBody } from './http-body.js'
import { isDocsPath } from './docs-http.js'
import { makeRateLimiter, revokedIntegrationFor } from './auth.js'
import { panicLock, lockedBody } from './panic.js'
import { isIntegrationToken } from './integrations.js'
import {
  ROUTE, IDEM_KEY_MAX, heldBack, integrationsEnabled, integrationLimit, recordCollapsed, recordOnItsOwn, requestHash, priorWrite,
  postMessage, fileItem, commentOwn, closeOwn, reopenOwn, noteRateLimit, whoami,
} from './integration-api.js'

// The only routes an integration token may call: method and path pattern
// (`:name` is one path segment). The route fixture's allowlisted entries
// (test/integration-routes.fixture.js) are these.
export const INTEGRATION_ROUTES = Object.freeze([
  { method: 'POST', path: '/integration/v1/messages', scope: 'messages' },
  { method: 'POST', path: '/integration/v1/items', scope: 'notices or questions, by kind' },
  { method: 'POST', path: '/integration/v1/items/:id/comments', scope: 'update_own' },
  { method: 'POST', path: '/integration/v1/items/:id/close', scope: 'update_own' },
  { method: 'POST', path: '/integration/v1/items/:id/reopen', scope: 'update_own' },
  { method: 'GET', path: '/integration/v1/whoami', scope: null },
].map((r) => Object.freeze(r)))

// The INTEGRATION_ROUTES entry `method` and `requested` (a request path)
// match, or null. Segment by segment; a parameter matches one non-empty
// segment.
export function allowlistedRoute(method, requested) {
  const segs = String(requested).split('/')
  return INTEGRATION_ROUTES.find((r) => {
    if (r.method !== method) return false
    const want = r.path.split('/')
    return want.length === segs.length && want.every((w, i) => (w.startsWith(':') ? segs[i] !== '' : w === segs[i]))
  }) ?? null
}

// The caller as the integration handlers see it. Its fields are named
// apart from a `who`'s (no kind, deviceId or userId), so it cannot be
// passed for one by mistake and be read as some other kind of caller.
export function integrationWhoOf(who) {
  const i = who.integration
  return Object.freeze({
    integrationDeviceId: who.deviceId, ownerUserId: who.userId, slug: i.slug ?? null, displayName: i.displayName,
    feedConvoId: i.feedConvoId, pushLevel: i.pushLevel, scopes: Object.freeze([...i.scopes]), caps: i.caps ?? null,
    suspended: !!i.suspended,
  })
}

// Behind the tunnel the caller's address is cf-connecting-ip (as /login).
const ipOf = (req) => req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown'

// A token authToken did not accept: when it is a revoked integration's,
// 401 integration_revoked; when it has the integration prefix, a plain
// 401. Either way it is charged to the per-IP limiter, as a failed sign-in
// is, and written to no audit (it matches no live integration). → true
// when answered; false leaves the ordinary 401 to the caller.
export function refuseIntegrationToken({ db, rateLimiter = null }, req, res, token, { rejectEarly }) {
  const revoked = revokedIntegrationFor(db, token)
  if (!revoked && !isIntegrationToken(token)) return false
  rateLimiter?.allow(ipOf(req))
  rejectEarly(req, res, 401, { error: revoked ? 'integration_revoked' : 'unauthenticated' })
  return true
}

// The largest request body read: a 32 KiB item body, its title, labels and
// links, with room for JSON escaping.
const INTEGRATION_REQUEST_MAX = 512 * 1024

export function makeIntegrationHandler({ db, hub = null, pushPipeline = null, minuteLimiter = makeRateLimiter({ max: 60, windowMs: 60000 }), clock = Date.now }) {
  // `clock`: the writes read their acceptance time from it inside their
  // transaction (integration-api.js acceptedAt); `now` below is the
  // request's arrival, for the gate's own refusals.
  const ctx = { db, hub, pushPipeline, clock }
  return async (req, res, url, who, { rejectEarly }) => {
    const iw = integrationWhoOf(who)
    const ip = ipOf(req)
    const now = clock()
    const entry = allowlistedRoute(req.method, url.pathname)
    const docs = isDocsPath(url.pathname) || isDocsSharePath(url.pathname)
    const route = docs ? 'docs' : entry ? `${entry.method} ${entry.path}` : `${req.method} ${url.pathname}`.slice(0, 200)
    const collapse = (status, result, at = now) => recordCollapsed(db, { deviceId: iw.integrationDeviceId, route, status, result, ip, now: at })
    // Every call counts, whatever it is answered.
    const perMinute = integrationLimit(db, 'perMinute')
    const withinMinute = minuteLimiter.allow(iw.integrationDeviceId, perMinute)
    const lock = panicLock(db, iw.ownerUserId)
    if (lock) return rejectEarly(req, res, 423, lockedBody(lock))
    if (iw.suspended) {
      collapse(403, 'forbidden')
      return rejectEarly(req, res, 403, { error: 'integration_suspended' })
    }
    if (!withinMinute) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(minuteLimiter.retryAfterMs(iw.integrationDeviceId, perMinute) / 1000))))
      collapse(429, 'limited')
      noteRateLimit(ctx, iw, 'perMinute', perMinute, now)
      return rejectEarly(req, res, 429, { error: 'rate_limited' })
    }
    if (docs) {
      collapse(404, 'forbidden')
      return rejectEarly(req, res, 404, { error: 'not_found' })
    }
    if (!integrationsEnabled(db)) {
      collapse(403, 'forbidden')
      return rejectEarly(req, res, 403, { error: 'integrations_disabled' })
    }
    if (!entry) {
      collapse(403, 'forbidden')
      return rejectEarly(req, res, 403, { error: 'integration_route_forbidden' })
    }
    // A read: not recorded.
    if (req.method === 'GET' && url.pathname === '/integration/v1/whoami') return json(res, 200, whoami(iw))

    const bytes = Number(req.headers['content-length']) || null
    const reject = (status, body, extra = {}) => {
      recordOnItsOwn(db, { deviceId: iw.integrationDeviceId, route, status, result: 'rejected', ip, bytes, now, ...extra })
      return json(res, status, body)
    }
    // The account may have been locked, or the integration revoked or
    // suspended, while the body was arriving: the checks above are then
    // stale, and the call gets that answer (heldBack) with nothing replayed
    // or recorded, whatever the body turned out to be.
    const lockedSince = () => {
      const held = heldBack(db, iw)
      if (held) json(res, held.status, held.body)
      return !!held
    }
    let input
    try {
      input = await readBody(req, { maxBytes: INTEGRATION_REQUEST_MAX })
    } catch (e) {
      if (e.statusCode === 413) {
        res.setHeader('Connection', 'close')
        if (lockedSince()) return
        return reject(413, { error: 'too_large' })
      }
      if (e.statusCode === 400) return lockedSince() ? undefined : reject(400, { error: 'bad_request' })
      throw e
    }
    if (lockedSince()) return
    const idemKey = input.idem_key
    if (idemKey !== undefined && (typeof idemKey !== 'string' || !idemKey || idemKey.length > IDEM_KEY_MAX)) {
      return reject(400, { error: 'bad_request', detail: `idem_key must be a string of 1 to ${IDEM_KEY_MAX} characters` })
    }
    const bodyHash = requestHash(req.method, url.pathname, input)
    // Replay first: a retry of a write that succeeded gets its answer,
    // before any scope or daily-cap check could refuse it.
    if (idemKey !== undefined) {
      const prior = priorWrite(db, iw.integrationDeviceId, idemKey, bodyHash)
      if (prior?.status === 'conflict') return reject(409, { error: 'idem_key_conflict' }, { idemKey })
      if (prior?.status === 'replay') {
        recordOnItsOwn(db, { deviceId: iw.integrationDeviceId, route, status: prior.http, result: 'replay', ip, bytes, idemKey, now })
        return json(res, prior.http, prior.answer ?? {})
      }
    }
    const call = { route, ip, bytes, idemKey: idemKey ?? null, bodyHash }
    let out
    const sub = url.pathname.match(/^\/integration\/v1\/items\/([^/]+)\/(comments|close|reopen)$/)
    if (req.method === 'POST' && url.pathname === '/integration/v1/messages') out = postMessage(ctx, iw, input, { ...call, route: ROUTE.messages })
    else if (req.method === 'POST' && url.pathname === '/integration/v1/items') out = fileItem(ctx, iw, input, { ...call, route: ROUTE.items })
    else if (req.method === 'POST' && sub) {
      const write = { comments: commentOwn, close: closeOwn, reopen: reopenOwn }[sub[2]]
      out = write(ctx, iw, sub[1], input, { ...call, route: ROUTE[sub[2]] })
    } else {
      // The gate admitted it, so it is a route this switch must answer.
      collapse(403, 'forbidden')
      return json(res, 403, { error: 'integration_route_forbidden' })
    }
    if (out.retryAfter) res.setHeader('Retry-After', String(out.retryAfter))
    if (out.limited) {
      collapse(429, 'limited', out.at)
      noteRateLimit(ctx, iw, out.limited, out.limitMax, out.at)
      return json(res, out.status, out.body)
    }
    if (out.status >= 400 && !out.noAudit) return reject(out.status, out.body, { idemKey: idemKey ?? null })
    return json(res, out.status, out.body)
  }
}
