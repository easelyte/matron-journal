// Approval keys: checking a WebAuthn assertion made by a browser passkey.
//
// A passkey signs the same statement an app's key signs, but not its bytes:
// the browser is given SHA-256(statement) as the WebAuthn challenge, and the
// authenticator signs `authenticator_data || SHA-256(client_data_json)`
// (ES256, the same DER signature). This module is the pure check of that
// assertion against what the journal stored for the key when it was
// enrolled: its public key, the relying-party id and web origin it was made
// for, and whether it could be backed up. It reads no database and decides
// no policy (which statements a passkey may sign, what a counter going
// backwards does): the caller does.
//
// Every refusal here is structural: an honest browser cannot produce it, so
// a caller counts it like a bad signature.
import crypto from 'node:crypto'

const sha256 = (data) => crypto.createHash('sha256').update(data).digest()

// Authenticator data: rpIdHash (32) || flags (1) || signCount (4, big endian),
// then optional attested-credential and extension data an assertion's
// signature covers but this check does not read.
const AUTH_DATA_MIN = 37
const FLAG_UP = 0x01 // user present
const FLAG_UV = 0x04 // user verified
const FLAG_BE = 0x08 // backup eligible: the credential may be synced
const FLAG_BS = 0x10 // backup state: it is backed up now

const B64U = /^[A-Za-z0-9_-]+$/
// Strict unpadded base64url: the decoded bytes must encode back to the very
// same string, so one assertion has one spelling.
function b64u(text) {
  if (typeof text !== 'string' || !B64U.test(text)) return null
  const buf = Buffer.from(text, 'base64url')
  return buf.toString('base64url') === text ? buf : null
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// True when `webauthn` is exactly {authenticator_data, client_data_json},
// both non-empty strict base64url strings: the shape a passkey approval must
// carry. Anything else is a malformed approval, not a failed assertion.
export function validWebauthnShape(webauthn) {
  return isObj(webauthn) && Object.keys(webauthn).sort().join() === 'authenticator_data,client_data_json'
    && b64u(webauthn.authenticator_data) != null && b64u(webauthn.client_data_json) != null
}

// The WebAuthn challenge for a statement: base64url of SHA-256 of the
// canonical statement string's UTF-8 bytes.
export const challengeOf = (statementString) => sha256(Buffer.from(statementString, 'utf8')).toString('base64url')

const refuse = (detail) => ({ ok: false, detail })

// Checks one assertion. `key` is what the journal stored at enrolment:
// {publicKey (a KeyObject), rpId, origin, backupEligible}. `statement` is
// the canonical statement string, `signature` the base64url DER signature,
// `webauthn` {authenticator_data, client_data_json} (see validWebauthnShape).
//
// → {ok: true, signCount, backedUp} or {ok: false, detail}, `detail` one of
// `shape`, `rp_id`, `flags`, `backup_eligible`, `client_data`, `type`,
// `origin`, `cross_origin`, `challenge`, `signature`, the first that fails
// in that order. The signature is checked last, so a refusal never depends
// on work an attacker cannot be made to do.
export function verifyAssertion(key, statement, signature, webauthn) {
  if (typeof statement !== 'string' || !validWebauthnShape(webauthn)) return refuse('shape')
  const sig = b64u(signature)
  if (!sig) return refuse('shape')
  const authData = b64u(webauthn.authenticator_data)
  const clientDataBytes = b64u(webauthn.client_data_json)
  if (authData.length < AUTH_DATA_MIN) return refuse('shape')

  if (!authData.subarray(0, 32).equals(sha256(Buffer.from(String(key.rpId), 'utf8')))) return refuse('rp_id')
  const flags = authData[32]
  // Present and verified on every assertion: a passkey tap is never silent.
  if (!(flags & FLAG_UP) || !(flags & FLAG_UV)) return refuse('flags')
  // Backup eligibility is fixed for the life of a credential; the backup
  // state may change, and is reported to the caller.
  if (!!(flags & FLAG_BE) !== !!key.backupEligible) return refuse('backup_eligible')
  // A credential that cannot be backed up cannot be backed up now.
  if ((flags & FLAG_BS) && !(flags & FLAG_BE)) return refuse('backup_eligible')

  let clientData
  try {
    clientData = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clientDataBytes))
  } catch {
    return refuse('client_data')
  }
  if (!isObj(clientData)) return refuse('client_data')
  if (clientData.type !== 'webauthn.get') return refuse('type')
  if (clientData.origin !== key.origin) return refuse('origin')
  // Browsers write `"crossOrigin": false` into every assertion made by the
  // page itself, so absent and `false` pass and anything else is refused;
  // a `topOrigin` is only ever present for an assertion made inside
  // another site's frame.
  if ((Object.hasOwn(clientData, 'crossOrigin') && clientData.crossOrigin !== false) || Object.hasOwn(clientData, 'topOrigin')) return refuse('cross_origin')
  if (clientData.challenge !== challengeOf(statement)) return refuse('challenge')

  let verified = false
  try {
    verified = crypto.verify('sha256', Buffer.concat([authData, sha256(clientDataBytes)]), key.publicKey, sig)
  } catch { /* a malformed signature is a failed one */ }
  if (!verified) return refuse('signature')
  return { ok: true, signCount: authData.readUInt32BE(33), backedUp: !!(flags & FLAG_BS) }
}

// What an asserted signature counter means against the stored one:
// `none` (both 0: this authenticator keeps no counter, as synced passkeys
// do), `advanced` (store the new value), or `regressed` (a stored non-zero
// counter that did not go up: the credential may have been copied). The
// counter is a hint of cloning, never the replay defence: the nonce is.
export function signCountVerdict(stored, asserted) {
  if (stored === 0 && asserted === 0) return 'none'
  return asserted > stored ? 'advanced' : 'regressed'
}
