// The user's own view of their federation outbox (docs/protocol.md
// "Federation": the outbox). Client devices only: what was not delivered
// to another person's journal, and the Resend / Discard the undelivered
// notice points at. An agent can neither see nor change it.

import { json, readBody } from './http-body.js'
import { discardDead, listOutbox, resendDead } from './federation-outbox.js'
import { makeRateLimiter } from './auth.js'

const HOST = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/

// Resend starts a delivery pass at once: a per-user budget, one per journal
// (keyed on its database).
export const RESEND_PER_MINUTE = 10
const resendLimiters = new WeakMap()
function resendAllowed(db, userId) {
  let l = resendLimiters.get(db)
  if (!l) { l = makeRateLimiter({ max: RESEND_PER_MINUTE, windowMs: 60_000 }); resendLimiters.set(db, l) }
  return l.allow(String(userId))
}

export async function handleFederationRoute({ db, outbox = null }, req, res, url, who) {
  if (url.pathname !== '/federation/outbox' && !url.pathname.startsWith('/federation/outbox/')) return false
  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }
  if (url.pathname === '/federation/outbox' && req.method === 'GET') {
    const state = url.searchParams.get('state') || 'dead'
    if (!['queued', 'dead', 'sent', 'cancelled'].includes(state)) { json(res, 400, { error: 'bad_request' }); return true }
    json(res, 200, { entries: listOutbox(db, who.userId, { state }) })
    return true
  }
  const m = url.pathname.match(/^\/federation\/outbox\/(resend|discard)$/)
  if (m && req.method === 'POST') {
    const { peer } = await readBody(req)
    if (typeof peer !== 'string' || !HOST.test(peer)) { json(res, 400, { error: 'bad_request' }); return true }
    if (m[1] === 'resend') {
      if (!resendAllowed(db, who.userId)) { json(res, 429, { error: 'rate_limited' }); return true }
      const out = resendDead(db, who.userId, peer)
      if (out.resent && outbox) outbox.tick().catch(() => {})
      json(res, 200, out)
    } else {
      json(res, 200, { discarded: discardDead(db, who.userId, peer) })
    }
    return true
  }
  return false
}
