// Approval-key routes (src/approval-keys.js, src/approvals.js).
//
// Any token (a box may read the public keys, but verifies against the keys
// pinned on it, never these):
//   GET  /approval-keys                        → {enabled, journal, keys, requests}
//
// Bearer, client devices only:
//   POST /approvals/nonce                      → {nonce, expires_at}
//   POST /approval-keys {public_key, name, password, code}
//        The bootstrap, and the fallback when no enrolled device is left:
//        password and a TOTP code (never a recovery code) enrol the
//        calling device's key. 409 key_exists only once both have passed.
//   POST /approval-keys/requests {public_key, name}            → {id}
//   POST /approval-keys/requests/:id/approve {approval}
//        An enrolled device signs {op:'enrol_key', key_id} for a new
//        device's key.
//   POST /approval-keys/:key_id/revoke {approval} | {password, code}
//        Signed {op:'revoke_key', key_id}, or password and TOTP.
//   POST /approval-keys/attach {approval}
//        After a new sign-in: the key signs {op:'attach_key', key_id} for
//        itself and moves to the calling device, with a notice. A passkey
//        does not move on its own signature: it gets {attach_request}, and
//        moves when an enclave key approves that.
//   POST /approval-keys/attach-requests/:id/approve {approval}
//        An enclave key signs {op:'attach_key', key_id, device}.
//   POST /approval-keys/:key_id/confirm {approval}
//        An enclave key signs {op:'confirm_key', key_id} to lift a
//        passkey's suspension.
//
// Three wrong passwords or codes within an hour on any password route (the
// two here and POST /devices/:id/revoke, http.js) lock all three for the
// account: 429 {error:'enrolment_locked', retry_at} (ms),
// before the password is checked, for 1 h, then 6 h, then 24 h.
//
// Everything but the revoke needs the journal's public URL (`enabled`);
// a revoke by password works without it, so an account is never stuck
// with keys it cannot use.
import { noticeTime } from './time-zone.js'
import crypto from 'node:crypto'
import { json, readBody, recheckCaller } from './http-body.js'
import { keyIdOf, parseStatement } from './approvals.js'
import {
  ALG, KEY_REQUEST_TTL_MS, DEVICE_FAILURE_WINDOW_MS, ENROL_LOCK_MS, checkApproval, activeKeyFor, issueNonce,
  onSignedOutForFailures, enrolmentLockedUntil, recordEnrolmentFailure, KIND_ENCLAVE, KIND_PASSKEY, hasActiveKey, onPasskeyEvent,
} from './approval-keys.js'
import { readPasskeyRequest, enrolSubject, attachSubject, revokeOrphanedPasskeys, passkeysRevokedWith } from './approval-passkeys.js'
import { devicePlatform } from './db.js'
import { confirmIdentity } from './two-factor-http.js'
import { makeKeyedQueue } from './auth.js'
import { isTwoFactorEnabled, classifyCode } from './two-factor.js'
import { fileNotice } from './sharing-events.js'
import { sanitizePeerText, plainText } from './peer-text.js'
import { restampConsentItems, restampAllConsentItems } from './consent-subject.js'
import { securityLogOf, keyTarget } from './security-log.js'
import { emitMarker } from './items-http.js'
import { getItem } from './items.js'

// A key's name is a label in the apps, like a device name (http.js).
const KEY_NAME_MAX = 40

const keyView = (r) => ({
  key_id: r.key_id, public_key: r.public_key, alg: r.alg, name: r.name, device_id: r.device_id,
  enrolled_via: r.enrolled_via, created_at: r.created_at, revoked_at: r.revoked_at,
})

// A key as the account's own apps see it: keyView and what kind of key it
// is. For a passkey, also the site it was made for and whether it is (or
// has been) backed up to a cloud account, and whether it is suspended.
// `synced`: the credential can be backed up to a cloud account (so it is
// probably a synced passkey); `backed_up`: the journal has seen it say that
// it is.
// A passkey's credential id is not a secret (every site that holds a passkey
// hands its ids to any browser that asks), and a browser that did not make
// the passkey needs it to ask the authenticator for an assertion.
const clientKeyView = (r) => ({
  ...keyView(r), kind: r.kind,
  ...(r.kind === KIND_PASSKEY && { credential_id: r.credential_id, rp_id: r.rp_id, origin: r.origin, synced: !!r.backup_eligible, backed_up: !!r.backed_up, suspended_at: r.suspended_at ?? null }),
})

// The kinds of key this journal can enrol. An app offers to make a passkey
// only when `passkey` is listed: approval keys are on and at least one web
// origin is configured.
const enrollableKinds = (ctx) => (ctx.journalHost && ctx.webOrigins?.length ? [KIND_ENCLAVE, KIND_PASSKEY] : [KIND_ENCLAVE])

const passkeyLabel = (key) => `**${plainText(key.name)}** (fingerprint \`${key.key_id.slice(0, 8)}\`, made on ${plainText(key.origin ?? 'a website')})`

// Passkeys revoked because the account's last enclave key was: one notice
// naming them all.
function announceOrphaned(ctx, userId, passkeys, lastKey) {
  if (!passkeys.length) return
  fileNotice(ctx, {
    userId,
    title: passkeys.length === 1 ? `Passkey removed: ${passkeys[0].name} ${passkeys[0].key_id.slice(0, 8)}` : `${passkeys.length} passkeys removed`,
    body: `Your last phone or Mac approval key (\`${lastKey.key_id.slice(0, 8)}\`) was removed, so ${passkeys.length === 1 ? 'the passkey it vouched for was' : 'the passkeys it vouched for were'} removed with it: `
      + `${passkeys.map(passkeyLabel).join(', ')}. To use a passkey again, add an approval key on a phone or Mac and enrol the passkey afresh.`,
    idemKey: `approval-key:orphaned:${lastKey.key_id}`,
    push: true,
  })
}

// Installed once per journal (server.js), with installApprovalLockdown.
export function installPasskeyNotices(ctx) {
  onPasskeyEvent(ctx.db, {
    suspended(userId, key) {
      fileNotice(ctx, {
        userId,
        title: `Passkey suspended: ${key.name} ${key.key_id.slice(0, 8)}`,
        body: `The passkey ${passkeyLabel(key)} reported a signature counter that did not go up, which can mean it was copied to another authenticator. `
          + 'It was not used, and it approves nothing until you decide: on a phone or Mac with an approval key, confirm it if this was you (some authenticators reset their counter), or remove it. '
          + 'If you did not just try to approve something in a browser, remove it and change your password.',
        idemKey: `approval-key:suspended:${key.key_id}:${key.suspended_at}`,
        push: true,
      })
    },
    backedUp(userId, key) {
      fileNotice(ctx, {
        userId,
        title: `Passkey now backed up: ${key.name} ${key.key_id.slice(0, 8)}`,
        body: `The passkey ${passkeyLabel(key)} now says it is backed up to a cloud account, so it may be on your other devices too. It still approves as before. Remove it if you did not turn that on.`,
        idemKey: `approval-key:backed-up:${key.key_id}`,
        push: true,
      })
    },
  })
}

const keyRow = (db, keyId) => db.prepare('SELECT * FROM approval_keys WHERE key_id=?').get(keyId)

// Consent items restamped (src/consent-subject.js restampConsentItems: a
// box protected or renamed, the account's first key added or its last
// removed) reach the user's apps as an `updated` marker. `who` is the
// request's caller, or the user's own name when the journal or the host
// restamps (a client `who` with no device). From the host (matron-admin,
// whose hub is a stub) the marker is written but not sent live.
export function announceRestamped(ctx, who, ids) {
  for (const id of ids) {
    const item = getItem(ctx.db, who.userId, id)
    if (item) emitMarker(ctx, who, { item, action: 'updated', fallback: false })
  }
}
export const asUser = (userId) => ({ userId, kind: 'client', deviceId: null })

// At startup: an ask filed by an earlier release may carry a subject this
// one no longer expects. Each such item is given the current one, with an
// `updated` marker, so a client that kept the old subject replays the
// change instead of signing something the journal would refuse.
export function restampConsentItemsAtStartup(ctx) {
  let changed = []
  try {
    changed = restampAllConsentItems(ctx.db)
  } catch (err) {
    console.error('startup: restamping consent items failed', err)
  }
  // One item at a time: a marker that cannot be written must not cost the
  // other items theirs.
  for (const { userId, ids } of changed) {
    for (const id of ids) {
      try {
        announceRestamped(ctx, asUser(userId), [id])
      } catch (err) {
        console.error('startup: announcing a restamped consent item failed', err)
      }
    }
  }
}

// A key added to or removed from the account: a notice in the user's For
// you list, pushed to every device. Once per key and direction.
export function announceKey(ctx, userId, key, { added, how }) {
  const verb = added ? 'added' : 'removed'
  const short = key.key_id.slice(0, 8)
  fileNotice(ctx, {
    userId,
    title: `Approval key ${verb}: ${key.name} ${short}`,
    body: `The approval key **${plainText(key.name)}** (fingerprint \`${short}\`) was ${verb} ${how}.`
      + (!added ? '' : key.kind === KIND_PASSKEY
        ? ` It is a passkey made on ${plainText(key.origin ?? 'a website')}: it can sign step-up questions from that browser, and nothing else. If this was not you, remove it and change your password.`
        : ' It can now approve dangerous actions for your account. If this was not you, remove it and change your password.'),
    idemKey: `approval-key:${verb}:${key.key_id}`,
    push: true,
  })
  // Whether the account has a key decides whether a consent item aimed at a
  // protected box says it needs a signature (src/consent-subject.js): its
  // first key added or its last removed changes that. Best-effort; the
  // answer path decides afresh either way.
  try {
    announceRestamped(ctx, asUser(userId), restampConsentItems(ctx.db, userId))
  } catch (err) {
    console.error('approval keys: restamping consent items failed', err)
  }
}

// A key moved to the calling device (POST /approval-keys/attach): a notice
// like the enrolment's, pushed, once per key and device. The apps attach
// lazily, at the first approval after a new sign-in (or from Settings), so
// the attach can come days after the sign-in that detached the key: the
// notice says when that device signed in, and why the key moves only now.
function announceAttach(ctx, who, key) {
  const short = key.key_id.slice(0, 8)
  const row = ctx.db.prepare('SELECT name, created_at FROM devices WHERE id=?').get(who.deviceId)
  const device = plainText(row?.name ?? 'a device')
  const signedIn = row?.created_at ? ` at ${shortTime(ctx, who, row.created_at)}` : ''
  fileNotice(ctx, {
    userId: who.userId,
    title: `Approval key attached: ${key.name} ${short}`,
    body: `The approval key **${plainText(key.name)}** (fingerprint \`${short}\`) was attached to **${device}**, signed by the key itself.`
      + ` That device signed in${signedIn}; the app attaches its key to a new sign-in when you first approve something there or re-attach the key in Settings, so this can come days after the sign-in.`
      + ' It now approves dangerous actions from that device. If you did not sign in, approve or re-attach anything on that device, remove the key and change your password.',
    idemKey: `approval-key:attached:${key.key_id}:${who.deviceId}`,
    push: true,
  })
}

// A passkey proved itself on a new sign-in and waits for an enclave key to
// let it move there: pushed, so the phone or Mac can show the approval.
function announceAttachAsk(ctx, who, key, requestId) {
  const row = ctx.db.prepare('SELECT name, created_at FROM devices WHERE id=?').get(who.deviceId)
  fileNotice(ctx, {
    userId: who.userId,
    title: `Approve passkey on ${row?.name ?? 'a new sign-in'}: ${key.name} ${key.key_id.slice(0, 8)}`,
    body: `The passkey ${passkeyLabel(key)} asks to be used from **${plainText(row?.name ?? 'a device')}**, which signed in${row?.created_at ? ` at ${shortTime(ctx, who, row.created_at)}` : ''}. `
      + 'Approve it on a phone or Mac that has an approval key, within ten minutes. If you did not just sign in on that browser, do not approve it: sign that device out and change your password.',
    // One per request: a later ask from the same browser is told again.
    idemKey: `approval-key:attach-ask:${requestId}`,
    push: true,
  })
}

const BY_PASSWORD = 'with your password and a two-factor code'

const shortTime = (ctx, who, ms) => noticeTime(ctx.db, who.userId, ms) ?? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
const minutes = (ms) => Math.round(ms / 60000)

// What each counted reason means, for the notice.
const REASON_WORDS = {
  webauthn: 'a passkey approval no genuine browser makes',
  signature: 'a signature that does not verify',
  bad_statement: 'a malformed statement',
  unknown_key: 'a key this account does not have',
  wrong_device: 'a key that belongs to another of your devices',
}

// Lockdown after failures (src/approval-keys.js recordApprovalFailure): once
// a device is signed out for invalid approvals, a notice naming it and what
// it sent, pushed to every device the user has left. Its keys were not
// removed: they stay enrolled, attached to no device, until the app signs in
// again and re-attaches them. Installed once per journal (server.js).
export function installApprovalLockdown(ctx) {
  onSignedOutForFailures(ctx.db, (userId, { device, keys, reasons }) => {
    const name = plainText(device.name)
    const what = [...new Set(reasons)].map((r) => REASON_WORDS[r] ?? r).join(' and ')
    const keyLine = keys.length
      ? ` Its approval key${keys.length > 1 ? 's' : ''} (${keys.map((k) => `\`${k.key_id.slice(0, 8)}\``).join(', ')}) ${keys.length > 1 ? 'stay' : 'stays'} enrolled but attached to no device: to use ${keys.length > 1 ? 'them' : 'it'} again, sign in on that device and re-attach ${keys.length > 1 ? 'them' : 'it'}. If you no longer trust the device, remove ${keys.length > 1 ? 'them' : 'it'} instead.`
      : ''
    fileNotice(ctx, {
      userId,
      title: `Signed out ${device.name}: invalid approval signatures`,
      body: `**${name}** sent ${reasons.length} invalid approvals within ${minutes(DEVICE_FAILURE_WINDOW_MS)} minutes (${what}), so it was signed out.${keyLine}`
        + ' A genuine app never sends these: if this was not you, change your password. Your other devices are not affected.',
      idemKey: `approval-lockdown:device:${device.id}:${Date.now()}`,
      push: true,
    })
  })
}

// The password-and-code path is locked for the account (three wrong
// passwords or codes within an hour): 429 with when it opens again, sent
// before anything is checked.
function enrolmentLocked(ctx, res, who, now) {
  const until = enrolmentLockedUntil(ctx.db, who.userId, now)
  if (until == null) return false
  res.setHeader('Retry-After', Math.max(1, Math.ceil((until - now) / 1000)))
  json(res, 429, { error: 'enrolment_locked', retry_at: until })
  return true
}

// A wrong password (401) or code (403) from confirmIdentity counts towards
// that lock; the third within the hour sets it, with a notice and a push.
function countEnrolmentFailure(ctx, res, who, now) {
  const outcome = res.statusCode === 401 ? 'bad_password' : res.statusCode === 403 ? 'bad_code' : null
  if (!outcome) return
  const lock = recordEnrolmentFailure(ctx.db, who, outcome, now)
  if (!lock) return
  const hours = ENROL_LOCK_MS[Math.min(lock.level, ENROL_LOCK_MS.length) - 1] / 3600000
  securityLogOf(ctx).record(who.userId, 'enrolment_locked', { deviceId: who.deviceId, deviceName: who.name, target: `${hours}h`, decidedBy: 'journal' }, { evenIfRolledBack: true })
  const until = shortTime(ctx, who, lock.until)
  fileNotice(ctx, {
    userId: who.userId,
    title: `Approval key enrolment locked until ${until}`,
    body: `Three wrong passwords or two-factor codes were sent within an hour to add or remove an approval key ${BY_PASSWORD}, so that way is locked for ${hours} hour${hours === 1 ? '' : 's'}: until ${until}.`
      + ' Removing a key with your password and a code is locked too. Adding a key approved on a device that already has one still works.'
      + ' If this was not you, change your password.',
    idemKey: `approval-lockdown:enrol:${who.userId}:${lock.until}`,
    push: true,
  })
}

// {publicKey, keyId} for a well-formed key (stored in canonical base64url),
// or null with a 400 sent.
function readPublicKey(res, raw) {
  let keyId
  try { keyId = keyIdOf(raw) } catch { json(res, 400, { error: 'bad_public_key' }); return null }
  return { publicKey: Buffer.from(raw, 'base64url').toString('base64url'), keyId }
}

function readName(res, raw) {
  const name = typeof raw === 'string' ? sanitizePeerText(raw, KEY_NAME_MAX + 1) : ''
  if (!name || name.length > KEY_NAME_MAX) { json(res, 400, { error: 'bad_request' }); return null }
  return name
}

// The password-and-TOTP path (bootstrap enrolment, revoke, and revoking
// another device, http.js POST /devices/:id/revoke). Two-factor must
// be on and the code a TOTP code: a recovery code does not count, and is
// refused before it could be spent. Wrong passwords and codes count against
// the username's lockout (two-factor-http.js confirmIdentity).
//
// Three wrong passwords or codes within an hour lock this path for the
// account (enrolment and revoke alike: both lead back to an account the
// password alone controls), refused with 429 before anything is checked.
// A recovery code is refused before the password is checked, so it guesses
// nothing and does not count; nor does a malformed request.
//
// One attempt at a time per account (ctx.passwordChecks, the queue POST
// /password uses): the lock check, the password and code, and the failure
// count run start to finish before the next attempt's lock check, so
// requests sent together cannot each get a guess while the first ones are
// still being hashed.
const ownQueue = makeKeyedQueue()
export function confirmPasswordAndTotp(ctx, res, who, { password, code }) {
  return (ctx.passwordChecks ?? ownQueue).run(who.userId, async () => {
    if (enrolmentLocked(ctx, res, who, Date.now())) return false
    if (!isTwoFactorEnabled(ctx.db, who.userId)) { json(res, 409, { error: 'two_factor_required' }); return false }
    if (classifyCode(code)?.kind === 'recovery') { json(res, 400, { error: 'totp_required' }); return false }
    if (await confirmIdentity(ctx, res, who, { password, code, needCode: true })) return true
    countEnrolmentFailure(ctx, res, who, Date.now())
    return false
  })
}

// The calling device still signed in (its row not deleted), checked after an
// await on the password path.
export const callerSignedIn = (db, who) => !!db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=?').get(who.deviceId, who.userId)

// A key made in a browser is not in secure hardware. Both routes that
// enrol an enclave key refuse a device whose platform is `web`.
const browserSession = (db, who) => devicePlatform(db, who.deviceId) === 'web'
const fullTierFromBrowser = (res) => { json(res, 403, { error: 'full_tier_from_browser' }); return true }

const keyExists = (res) => { json(res, 409, { error: 'key_exists' }); return true }
const disabled = (res) => { json(res, 409, { error: 'approval_keys_disabled' }); return true }
const notFound = (res) => { json(res, 404, { error: 'not_found' }); return true }
const send = (res, r) => { json(res, r.status, r.body); return true }

const liveRequest = (db, userId, id, now) => db.prepare('SELECT * FROM approval_key_requests WHERE id=? AND user_id=? AND created_at > ?')
  .get(id, userId, now - KEY_REQUEST_TTL_MS)
const liveAttachRequest = (db, userId, id, now) => db.prepare('SELECT * FROM approval_attach_requests WHERE id=? AND user_id=? AND created_at > ?')
  .get(id, userId, now - KEY_REQUEST_TTL_MS)

// The asking device as the journal knows it, for the person approving.
const deviceLine = (r) => ({ id: r.device_id ?? null, name: r.device_name ?? null, platform: r.platform ?? null, signed_in_at: r.signed_in_at ?? null })

export async function handleApprovalKeysRoute(ctx, req, res, url, who) {
  const { db, journalHost } = ctx
  // A key change that has committed (the security log), by the caller.
  const record = (event, keyId) => securityLogOf(ctx).record(who.userId, event, { deviceId: who.deviceId, deviceName: who.name, target: keyTarget(keyId), decidedBy: 'user' })
  const path = url.pathname
  if (path !== '/approval-keys' && !path.startsWith('/approval-keys/') && path !== '/approvals/nonce') return false
  const enabled = !!journalHost

  if (path === '/approval-keys' && req.method === 'GET') {
    const rows = db.prepare('SELECT * FROM approval_keys WHERE user_id=? ORDER BY id').all(who.userId)
    // The answer depends on who asks. One of the account's own apps gets
    // every key. Anything else (a box, or a kind of device
    // added later) gets enclave keys only, with exactly the fields it has
    // always had: a box that builds a verifier from this list must never be
    // handed a key whose signatures it cannot check.
    const client = who.kind === 'client'
    // `revokes_passkeys`, on the account's last live enclave key: the
    // passkeys that would be removed with it, for the app's confirmation.
    const keys = client
      ? rows.map((r) => { const gone = r.revoked_at == null ? passkeysRevokedWith(db, who.userId, r.key_id) : []; return { ...clientKeyView(r), ...(gone.length && { revokes_passkeys: gone }) } })
      : rows.filter((r) => r.kind === KIND_ENCLAVE).map(keyView)
    // A request names the device that made it as the journal knows it (its
    // name, where it signed in from and when), so the person approving can
    // tell their own new sign-in from one they do not recognise.
    // A client is also given each request's kind and the exact `subject` to
    // sign to approve it; a box is told of enclave requests only, as before.
    const since = Date.now() - KEY_REQUEST_TTL_MS
    const requests = db.prepare(`SELECT r.*, d.name AS device_name, d.platform, d.created_at AS signed_in_at
      FROM approval_key_requests r LEFT JOIN devices d ON d.id = r.device_id AND d.user_id = r.user_id
      WHERE r.user_id=? AND r.created_at > ? ORDER BY r.created_at, r.id`)
      .all(who.userId, since)
      .filter((r) => client || r.kind === KIND_ENCLAVE)
      .map((r) => {
        const keyId = keyIdOf(r.public_key)
        return {
          id: r.id, key_id: keyId, name: r.name, created_at: r.created_at,
          ...(client && { kind: r.kind, device: deviceLine(r), subject: enrolSubject(r, keyId) }),
          ...(client && r.kind === KIND_PASSKEY && { rp_id: r.rp_id, origin: r.origin, synced: !!r.backup_eligible }),
        }
      })
    // Passkeys waiting to move to a new sign-in, for an enclave key to approve.
    const attachRequests = !client ? null : db.prepare(`SELECT r.id, r.key_id, r.device_id, r.created_at, k.name, k.origin, d.name AS device_name, d.platform, d.created_at AS signed_in_at
      FROM approval_attach_requests r JOIN approval_keys k ON k.key_id = r.key_id AND k.user_id = r.user_id AND k.revoked_at IS NULL
      LEFT JOIN devices d ON d.id = r.device_id AND d.user_id = r.user_id
      WHERE r.user_id=? AND r.created_at > ? ORDER BY r.created_at, r.id`)
      .all(who.userId, since)
      .map((r) => ({ id: r.id, key_id: r.key_id, name: r.name, origin: r.origin, created_at: r.created_at, device: deviceLine(r), subject: attachSubject(r.key_id, r.device_id) }))
    // `journal`: the host every statement must name (null while approval
    // keys are off), so an app need not derive it from the URL it uses.
    json(res, 200, { enabled, journal: journalHost || null, keys, requests, ...(client && { attach_requests: attachRequests, kinds: enrollableKinds(ctx) }) })
    return true
  }

  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }
  if (req.method !== 'POST') return notFound(res)

  if (path === '/approvals/nonce') {
    if (!enabled) return disabled(res)
    json(res, 200, issueNonce(db, who))
    return true
  }

  if (path === '/approval-keys') {
    const { public_key, name, password, code } = await readBody(req)
    if (!enabled) return disabled(res)
    const pk = readPublicKey(res, public_key)
    if (!pk) return true
    const keyName = readName(res, name)
    if (!keyName) return true
    // A device that says it is a browser never holds an enclave key: this
    // route enrols only that kind, so it refuses one, before the password
    // is looked at (nothing is guessed, nothing counted).
    if (browserSession(db, who)) return fullTierFromBrowser(res)
    if (!(await confirmPasswordAndTotp(ctx, res, who, { password, code }))) return true
    // Signed out, or the account locked, while the password was checked.
    recheckCaller(req)
    // Whether the key is enrolled (to this account or any other: key ids
    // are unique across the journal) is told only to a caller who has just
    // passed the password and code.
    if (keyRow(db, pk.keyId)) return keyExists(res)
    // The password check awaited: the calling device may have been signed
    // out meanwhile (its row deleted, its id free to be handed out again),
    // and a key must not be attached to an id that is gone.
    let row
    try {
      const added = db.prepare(`INSERT INTO approval_keys(user_id, key_id, public_key, alg, name, device_id, enrolled_via, enrolled_by, created_at)
        SELECT ?,?,?,?,?,?,'password',NULL,? WHERE EXISTS (SELECT 1 FROM devices WHERE id=? AND user_id=?)`)
        .run(who.userId, pk.keyId, pk.publicKey, ALG, keyName, who.deviceId, Date.now(), who.deviceId, who.userId).changes
      if (!added) { json(res, 401, { error: 'unauthenticated' }); return true }
      row = keyRow(db, pk.keyId)
    } catch (err) {
      // Enrolled meanwhile, while the password was being checked.
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') return keyExists(res)
      throw err
    }
    record('approval_key_enrolled', row.key_id)
    announceKey(ctx, who.userId, row, { added: true, how: BY_PASSWORD })
    json(res, 200, { key: keyView(row) })
    return true
  }

  if (path === '/approval-keys/requests') {
    const body = await readBody(req)
    const { public_key, name } = body
    if (!enabled) return disabled(res)
    const pk = readPublicKey(res, public_key)
    if (!pk) return true
    const keyName = readName(res, name)
    if (!keyName) return true
    const kind = body.kind === undefined ? KIND_ENCLAVE : body.kind
    if (kind !== KIND_ENCLAVE && kind !== KIND_PASSKEY) { json(res, 400, { error: 'bad_request' }); return true }
    // A key made in a browser is not in secure hardware, so a browser
    // session cannot ask for an enclave key, whatever it says about the key.
    if (kind === KIND_ENCLAVE && browserSession(db, who)) return fullTierFromBrowser(res)
    let passkey = null
    if (kind === KIND_PASSKEY) {
      // The other half of the split: only a device that said it is a
      // browser holds a passkey. One that said nothing does not.
      if (!browserSession(db, who)) { json(res, 403, { error: 'passkey_needs_browser' }); return true }
      const r = readPasskeyRequest(body, ctx.webOrigins ?? [])
      if (!r.ok) return send(res, r)
      // A passkey exists only with an enclave key behind it: there must be
      // one to approve this request.
      if (!hasActiveKey(db, who.userId)) { json(res, 409, { error: 'native_key_required' }); return true }
      passkey = r.fields
    }
    // The same answer whichever account has the key, or the credential.
    if (keyRow(db, pk.keyId)) return keyExists(res)
    if (passkey && db.prepare('SELECT 1 FROM approval_keys WHERE credential_id=?').get(passkey.credential_id)) return keyExists(res)
    const now = Date.now()
    const id = `kr_${crypto.randomBytes(12).toString('hex')}`
    db.transaction(() => {
      db.prepare('DELETE FROM approval_key_requests WHERE created_at <= ?').run(now - KEY_REQUEST_TTL_MS)
      db.prepare(`INSERT INTO approval_key_requests(id, user_id, device_id, public_key, name, created_at, kind, credential_id, rp_id, origin, backup_eligible)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, who.userId, who.deviceId, pk.publicKey, keyName, now, kind, passkey?.credential_id ?? null, passkey?.rp_id ?? null, passkey?.origin ?? null, passkey?.backup_eligible ?? null)
    })()
    json(res, 200, { id })
    return true
  }

  const approve = path.match(/^\/approval-keys\/requests\/([^/]+)\/approve$/)
  if (approve) {
    const { approval } = await readBody(req)
    if (!enabled) return disabled(res)
    // One transaction: the request, the signature check (which spends the
    // nonce) and the new key stand or fall together.
    let out
    try {
      out = db.transaction(() => {
        const now = Date.now()
        const rq = liveRequest(db, who.userId, approve[1], now)
        if (!rq) return { ok: false, status: 404, body: { error: 'not_found' } }
        const keyId = keyIdOf(rq.public_key)
        if (keyRow(db, keyId)) return { ok: false, status: 409, body: { error: 'key_exists' } }
        const passkey = rq.kind === KIND_PASSKEY
        // An origin taken off the list since the request was made.
        if (passkey && !(ctx.webOrigins ?? []).includes(rq.origin)) return { ok: false, status: 403, body: { error: 'origin_not_allowed' } }
        // Only an enclave key approves a key (a passkey's statement is
        // refused, key_kind_not_allowed). For a passkey the subject names
        // its kind, site, credential and name, so an app that predates
        // passkeys and signs the short subject is answered `mismatch`.
        const r = checkApproval({ db, journalHost, now }, who, approval, { type: 'account', subject: enrolSubject(rq, keyId) })
        if (!r.ok) return r
        // A passkey starts attached to the device that asked for it (this
        // approval named that device to the approver), with no counter seen
        // yet and not known to be backed up.
        db.prepare(`INSERT INTO approval_keys(user_id, key_id, public_key, alg, name, device_id, enrolled_via, enrolled_by, created_at,
            kind, credential_id, rp_id, origin, backup_eligible, backed_up, sign_count)
          VALUES(?,?,?,?,?,?,'device',?,?,?,?,?,?,?,?,?)`).run(who.userId, keyId, rq.public_key, ALG, rq.name, rq.device_id, r.keyId, now,
          rq.kind, passkey ? rq.credential_id : null, passkey ? rq.rp_id : null, passkey ? rq.origin : null,
          passkey ? rq.backup_eligible : null, passkey ? 0 : null, passkey ? 0 : null)
        db.prepare('DELETE FROM approval_key_requests WHERE id=?').run(rq.id)
        return { ok: true, row: keyRow(db, keyId), signer: r.keyId }
      })()
    } catch (err) {
      // The unique key_id refused the insert (enrolled meanwhile), as on
      // the password path: rolled back, the nonce with it.
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') return keyExists(res)
      throw err
    }
    if (!out.ok) return send(res, out)
    record('approval_key_enrolled', out.row.key_id)
    announceKey(ctx, who.userId, out.row, { added: true, how: `approved with the key \`${out.signer.slice(0, 8)}\`` })
    json(res, 200, { key: clientKeyView(out.row) })
    return true
  }

  if (path === '/approval-keys/attach') {
    const { approval } = await readBody(req)
    if (!enabled) return disabled(res)
    // The key being attached is the one that signed: the subject must name
    // the signer. Whose device it was on does not matter here (anyDevice),
    // only that the caller holds the key.
    const signer = parseStatement(approval?.statement)?.key_id
    const out = db.transaction(() => {
      const now = Date.now()
      const r = checkApproval({ db, journalHost, now }, who, approval, { type: 'account', subject: { op: 'attach_key', key_id: signer } }, { anyDevice: true, passkey: true })
      if (!r.ok) return r
      const key = keyRow(db, r.keyId)
      // A passkey's own signature proves the authenticator is here, and no
      // more: a page that can get one tap out of the user could otherwise
      // move the passkey to an attacker's sign-in. It moves only when an
      // enclave key approves, naming the passkey and this device. Already
      // on this device: nothing to move.
      if (r.kind === KIND_PASSKEY && !browserSession(db, who)) return { ok: false, status: 403, body: { error: 'passkey_needs_browser' } }
      if (r.kind === KIND_PASSKEY && key.device_id !== who.deviceId) {
        db.prepare('DELETE FROM approval_attach_requests WHERE created_at <= ? OR (key_id=? AND device_id=?)').run(now - KEY_REQUEST_TTL_MS, r.keyId, who.deviceId)
        const id = `ar_${crypto.randomBytes(12).toString('hex')}`
        db.prepare('INSERT INTO approval_attach_requests(id, user_id, key_id, device_id, created_at) VALUES(?,?,?,?,?)').run(id, who.userId, r.keyId, who.deviceId, now)
        return { ok: true, pending: id, row: key }
      }
      // A passkey already on this device: nothing moved, nothing to announce.
      if (r.kind === KIND_PASSKEY) return { ok: true, unchanged: true, row: key }
      db.prepare('UPDATE approval_keys SET device_id=? WHERE key_id=? AND revoked_at IS NULL').run(who.deviceId, r.keyId)
      return { ok: true, row: keyRow(db, r.keyId) }
    })()
    if (!out.ok) return send(res, out)
    if (out.unchanged) { json(res, 200, { key: clientKeyView(out.row) }); return true }
    if (out.pending) {
      announceAttachAsk(ctx, who, out.row, out.pending)
      json(res, 202, { key: clientKeyView(out.row), attach_request: { id: out.pending } })
      return true
    }
    record('approval_key_attached', out.row.key_id)
    announceAttach(ctx, who, out.row)
    json(res, 200, { key: clientKeyView(out.row) })
    return true
  }

  const attachApprove = path.match(/^\/approval-keys\/attach-requests\/([^/]+)\/approve$/)
  if (attachApprove) {
    const { approval } = await readBody(req)
    if (!enabled) return disabled(res)
    const out = db.transaction(() => {
      const now = Date.now()
      const rq = liveAttachRequest(db, who.userId, attachApprove[1], now)
      const key = rq && activeKeyFor(db, who.userId, rq.key_id)
      // The request, its passkey and the device that asked must all still be there.
      const device = key && db.prepare("SELECT id, name FROM devices WHERE id=? AND user_id=? AND kind='client'").get(rq.device_id, who.userId)
      if (!device || devicePlatform(db, rq.device_id) !== 'web') return { ok: false, status: 404, body: { error: 'not_found' } }
      const r = checkApproval({ db, journalHost, now }, who, approval, { type: 'account', subject: attachSubject(rq.key_id, rq.device_id) })
      if (!r.ok) return r
      db.prepare('UPDATE approval_keys SET device_id=? WHERE key_id=? AND revoked_at IS NULL').run(rq.device_id, rq.key_id)
      db.prepare('DELETE FROM approval_attach_requests WHERE key_id=?').run(rq.key_id)
      return { ok: true, row: keyRow(db, rq.key_id), device, signer: r.keyId }
    })()
    if (!out.ok) return send(res, out)
    record('approval_key_attached', out.row.key_id)
    fileNotice(ctx, {
      userId: who.userId,
      title: `Passkey attached: ${out.row.name} ${out.row.key_id.slice(0, 8)}`,
      body: `The passkey ${passkeyLabel(out.row)} was attached to **${plainText(out.device.name)}**, approved with the key \`${out.signer.slice(0, 8)}\`. It now signs step-up taps from that browser. If you did not approve this, remove the passkey and change your password.`,
      idemKey: `approval-key:attached:${out.row.key_id}:${out.device.id}`,
      push: true,
    })
    json(res, 200, { key: clientKeyView(out.row) })
    return true
  }

  const confirm = path.match(/^\/approval-keys\/([0-9a-f]{64})\/confirm$/)
  if (confirm) {
    const keyId = confirm[1]
    const { approval } = await readBody(req)
    if (!enabled) return disabled(res)
    const target = activeKeyFor(db, who.userId, keyId)
    if (!target || target.kind !== KIND_PASSKEY) return notFound(res)
    // Only an enclave key lifts a suspension; the password and a code do not.
    const out = db.transaction(() => {
      const r = checkApproval({ db, journalHost }, who, approval, { type: 'account', subject: { op: 'confirm_key', key_id: keyId } })
      if (!r.ok) return r
      const done = db.prepare(`UPDATE approval_keys SET sign_count=COALESCE(pending_sign_count, sign_count), pending_sign_count=NULL, suspended_at=NULL
        WHERE user_id=? AND key_id=? AND revoked_at IS NULL AND suspended_at IS NOT NULL`).run(who.userId, keyId).changes > 0
      return done ? { ok: true, signer: r.keyId } : { ok: false, status: 409, body: { error: 'conflict' } }
    })()
    if (!out.ok) return send(res, out)
    const row = keyRow(db, keyId)
    record('approval_key_confirmed', keyId)
    fileNotice(ctx, {
      userId: who.userId,
      title: `Passkey confirmed: ${row.name} ${keyId.slice(0, 8)}`,
      body: `The passkey ${passkeyLabel(row)} was confirmed with the key \`${out.signer.slice(0, 8)}\` and approves again.`,
      idemKey: `approval-key:confirmed:${keyId}:${Date.now()}`,
      push: true,
    })
    json(res, 200, { key: clientKeyView(row) })
    return true
  }

  const revoke = path.match(/^\/approval-keys\/([0-9a-f]{64})\/revoke$/)
  if (revoke) {
    const keyId = revoke[1]
    const { approval, password, code } = await readBody(req)
    const target = activeKeyFor(db, who.userId, keyId)
    if (!target) return notFound(res)
    // The revoke and, when this was the account's last enclave key, the
    // passkeys it vouched for: one write. Call inside a transaction.
    let orphaned = []
    const revokeNow = () => {
      const now = Date.now()
      if (!(db.prepare('UPDATE approval_keys SET revoked_at=? WHERE user_id=? AND key_id=? AND revoked_at IS NULL').run(now, who.userId, keyId).changes > 0)) return false
      orphaned = revokeOrphanedPasskeys(db, who.userId, now)
      return true
    }
    let how
    if (approval !== undefined) {
      // The check and the revoke in one transaction: an account whose last
      // key this is goes back to "no key" only once the revoke commits.
      const out = db.transaction(() => {
        // An enclave key revokes any key; a passkey revokes itself and
        // other passkeys, never an enclave key.
        const r = checkApproval({ db, journalHost }, who, approval, { type: 'account', subject: { op: 'revoke_key', key_id: keyId } }, { passkey: target.kind === KIND_PASSKEY })
        if (!r.ok) return r
        return revokeNow() ? { ok: true, signer: r.keyId } : { ok: false, status: 404, body: { error: 'not_found' } }
      })()
      if (!out.ok) return send(res, out)
      how = `with a signature from the key \`${out.signer.slice(0, 8)}\``
    } else if (password !== undefined || code !== undefined) {
      if (!(await confirmPasswordAndTotp(ctx, res, who, { password, code }))) return true
      // As on enrolment: a caller signed out while the password was being
      // checked changes nothing (no await between this and the revoke);
      // nor does one whose account was locked meanwhile.
      recheckCaller(req)
      if (!callerSignedIn(db, who)) { json(res, 401, { error: 'unauthenticated' }); return true }
      if (!db.transaction(revokeNow)()) return notFound(res)
      how = BY_PASSWORD
    } else {
      json(res, 403, { error: 'approval_required' })
      return true
    }
    const row = keyRow(db, keyId)
    record('approval_key_revoked', keyId)
    announceKey(ctx, who.userId, row, { added: false, how })
    for (const k of orphaned) record('approval_key_revoked', k.key_id)
    announceOrphaned(ctx, who.userId, orphaned, row)
    // `revoked_passkeys`: the passkeys that went with the account's last
    // enclave key. Absent when none did.
    json(res, 200, { key: clientKeyView(row), ...(orphaned.length && { revoked_passkeys: orphaned.map((k) => k.key_id) }) })
    return true
  }

  return notFound(res)
}
