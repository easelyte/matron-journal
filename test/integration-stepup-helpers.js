// Test-only helpers for the integration step-up (src/integration-manage.js):
// an approval key attached to a client device, and a request wrapper that
// signs the calls that need it the way an app does (a nonce from
// /approvals/nonce, then an account statement over the call's subject).
import { generateApprovalKey, signAccount, TEST_PUBLIC_URL } from './approval-helpers.js'
import { INTEGRATION_SCOPES } from '../src/integrations.js'

export { TEST_PUBLIC_URL }
const DEFAULT_SCOPES = ['messages', 'notices', 'update_own']

// Attach a fresh approval key to `deviceId` (written straight to the table,
// as enrolment would leave it). → the key.
export function attachKey(db, userId, deviceId, { name = 'phone', createdAt = Date.now() } = {}) {
  const key = generateApprovalKey()
  db.prepare(`INSERT INTO approval_keys(user_id, key_id, public_key, alg, name, device_id, enrolled_via, enrolled_by, created_at)
    VALUES(?,?,?,'ES256',?,?,'password',NULL,?)`).run(userId, key.keyId, key.publicKey, name, deviceId, createdAt)
  return key
}

const normalised = (scopes) => INTEGRATION_SCOPES.filter((x) => scopes.includes(x))

// The subject an app signs for `method` `path` with `body`, written out
// here rather than taken from the journal's builders, so the tests pin the
// wire shape. null when the call needs no signature (or the body is one
// the journal refuses before looking at a signature).
export function stepUpSubject(method, path, body) {
  const one = path.match(/^\/integrations\/(\d+)$/)
  const sub = path.match(/^\/integrations\/(\d+)\/(rotate|confirm)$/)
  if (method === 'POST' && path === '/integrations') {
    const scopes = body?.scopes === undefined ? DEFAULT_SCOPES : body.scopes
    if (!Array.isArray(scopes) || typeof body?.slug !== 'string') return null
    return { op: 'integration_create', slug: body.slug, scopes: normalised(scopes).join(',') }
  }
  if (method === 'PATCH' && one && Array.isArray(body?.scopes)) return { op: 'integration_scopes', integration: one[1], scopes: normalised(body.scopes).join(',') }
  if (method === 'POST' && sub) return { op: `integration_${sub[2]}`, integration: sub[1] }
  return null
}

// A request function (method, path, body) for `token` that adds a signed
// `approval` by `key` to every call stepUpSubject names, unless the body
// already carries one. `send(method, path, body)` makes the request.
export function signingClient(s, token, key, send) {
  return async (method, p, body = null) => {
    const subject = key && stepUpSubject(method, p, body)
    if (!subject || (body && 'approval' in body)) return send(method, p, body)
    const approval = await signAccount(s, { token, key, subject })
    return send(method, p, { ...(body ?? {}), approval })
  }
}
