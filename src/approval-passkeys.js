// Approval keys: what is particular to browser passkeys outside the check
// itself (src/approval-keys.js, src/approval-webauthn.js): the web origins a
// passkey may be made for, what a request for one must say, the subject an
// enclave key signs to approve it, and what happens to passkeys when the
// account's last enclave key goes.
import { sha256Hex, boundedSubject, KIND_ENCLAVE, KIND_PASSKEY } from './approval-keys.js'

// The web origins a passkey may be enrolled for (MATRON_WEB_ORIGINS, comma
// or space separated): each an exact origin, `https://host[:port]`, or
// `http://` for localhost. An entry that is not one is dropped with a
// warning. None configured: passkeys are off.
export function parseWebOrigins(raw, warn = console.warn) {
  if (Array.isArray(raw)) raw = raw.join(',')
  if (typeof raw !== 'string') return []
  const out = []
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    const origin = exactOrigin(part)
    if (!origin) { warn(`approval keys: ignoring web origin ${JSON.stringify(part)} (not an exact https origin)`); continue }
    if (!out.includes(origin)) out.push(origin)
  }
  return out
}

// `text` when it is exactly an origin a passkey could be made on (scheme,
// host, optional port, nothing else, as a browser reports it), else null.
export function exactOrigin(text) {
  if (typeof text !== 'string' || text.length > 200) return null
  let u
  try { u = new URL(text) } catch { return null }
  if (u.origin !== text) return null
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return null
  return u.origin
}

const B64U = /^[A-Za-z0-9_-]+$/
// WebAuthn credential ids are at most 1023 bytes.
const CREDENTIAL_ID_MAX_BYTES = 1023
export function validCredentialId(text) {
  if (typeof text !== 'string' || !B64U.test(text)) return false
  const buf = Buffer.from(text, 'base64url')
  return buf.length >= 1 && buf.length <= CREDENTIAL_ID_MAX_BYTES && buf.toString('base64url') === text
}

// What a passkey request must say beyond its key and name:
// {credential_id, rp_id, origin, synced}. → {ok: true, fields} with the
// values to store, or {ok: false, status, body}.
//   - `origin` is one of the configured web origins (none: passkeys are off);
//   - `rp_id` is that origin's exact host, never a parent domain, so a
//     sibling subdomain cannot ask for the credential;
//   - `synced` says whether the credential can be backed up (its BE flag
//     when it was made): fixed from here on, and checked on every assertion.
export function readPasskeyRequest(body, webOrigins) {
  if (!webOrigins.length) return { ok: false, status: 409, body: { error: 'passkeys_disabled' } }
  const { credential_id, rp_id, origin, synced } = body
  if (!validCredentialId(credential_id) || typeof rp_id !== 'string' || typeof synced !== 'boolean') return { ok: false, status: 400, body: { error: 'bad_request' } }
  const exact = exactOrigin(origin)
  if (!exact) return { ok: false, status: 400, body: { error: 'bad_request' } }
  if (!webOrigins.includes(exact)) return { ok: false, status: 403, body: { error: 'origin_not_allowed' } }
  if (rp_id !== new URL(exact).hostname) return { ok: false, status: 400, body: { error: 'bad_request', detail: 'rp_id' } }
  return { ok: true, fields: { credential_id, rp_id, origin: exact, backup_eligible: synced ? 1 : 0 } }
}

// The subject an enclave key signs to approve a key request. For an
// enclave key it is today's {op, key_id}. For a passkey it names everything
// the approver is shown (whether it can be backed up included, so an
// approval of a device-only passkey cannot enrol a synced one), so an app that predates passkeys (and would sign
// only the short form) cannot approve one: its statement is a mismatch.
export function enrolSubject(rq, keyId) {
  if (rq.kind !== KIND_PASSKEY) return { op: 'enrol_key', key_id: keyId }
  return boundedSubject({
    op: 'enrol_key', key_id: keyId, kind: KIND_PASSKEY, rp_id: rq.rp_id, origin: rq.origin,
    credential_id_sha256: sha256Hex(rq.credential_id), name: rq.name, synced: rq.backup_eligible ? 'true' : 'false',
  })
}

// The subject an enclave key signs to let a passkey move to `deviceId`.
export const attachSubject = (keyId, deviceId) => ({ op: 'attach_key', key_id: keyId, device: String(deviceId) })

// Passkeys exist because an enclave key vouched for them. When the
// account's last live enclave key has just been revoked, every live passkey
// is revoked with it. Call inside the revoke's transaction, after it.
// → the passkey rows revoked (empty when an enclave key is still live).
export function revokeOrphanedPasskeys(db, userId, now = Date.now()) {
  if (db.prepare("SELECT 1 FROM approval_keys WHERE user_id=? AND revoked_at IS NULL AND kind=?").get(userId, KIND_ENCLAVE)) return []
  const rows = db.prepare("SELECT * FROM approval_keys WHERE user_id=? AND revoked_at IS NULL AND kind=? ORDER BY id").all(userId, KIND_PASSKEY)
  if (rows.length) db.prepare("UPDATE approval_keys SET revoked_at=?, device_id=NULL WHERE user_id=? AND revoked_at IS NULL AND kind=?").run(now, userId, KIND_PASSKEY)
  return rows.map((r) => ({ ...r, revoked_at: now }))
}

// The live passkeys a revoke of `keyId` would take with it: all of them
// when it is the account's last live enclave key, else none. For the app's
// confirmation, before the revoke.
export function passkeysRevokedWith(db, userId, keyId) {
  const others = db.prepare("SELECT 1 FROM approval_keys WHERE user_id=? AND revoked_at IS NULL AND kind=? AND key_id<>?").get(userId, KIND_ENCLAVE, keyId)
  const target = db.prepare('SELECT kind FROM approval_keys WHERE user_id=? AND key_id=? AND revoked_at IS NULL').get(userId, keyId)
  if (others || target?.kind !== KIND_ENCLAVE) return []
  return db.prepare("SELECT key_id FROM approval_keys WHERE user_id=? AND revoked_at IS NULL AND kind=? ORDER BY id").all(userId, KIND_PASSKEY).map((r) => r.key_id)
}
