import crypto from 'node:crypto'
import argon2 from 'argon2'
import { parsePlatform } from './db.js'

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
const newToken = () => crypto.randomBytes(32).toString('hex')

// A shared-secret Bearer token (not a device token: the alerts webhook's,
// the security feed's) against the configured one. Both sides hashed first:
// equal-length buffers for timingSafeEqual, and no early return that would
// leak the configured token's length.
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest()
export function sharedTokenMatches(expected, given) {
  return crypto.timingSafeEqual(digest(expected), digest(given ?? ''))
}

export async function createUser(db, name, password) {
  const hash = await argon2.hash(password, { type: argon2.argon2id })
  const r = db.prepare(
    'INSERT INTO users(name, password_hash, created_at) VALUES(?,?,?)'
  ).run(name, hash, Date.now())
  return { id: r.lastInsertRowid, name }
}

export const hashPassword = (password) => argon2.hash(password, { type: argon2.argon2id })

export async function setPassword(db, name, password) {
  const hash = await hashPassword(password)
  const r = db.prepare('UPDATE users SET password_hash=? WHERE name=?').run(hash, name)
  if (r.changes === 0) throw new Error(`no such user: ${name}`)
}

// POST /password's server-side logic: verify old_password against the REAL
// hash unconditionally — unlike login() there's no user-enumeration oracle
// to close here (Bearer auth already proves who's asking, and every caller
// with a valid device token has a real password_hash row to verify
// against), so no dummy-hash path is needed. Returns {ok:false} on a bad
// old password rather than throwing, so http.js can map it to 401 cleanly.
//
// signOutOthers: sign every OTHER client device of the user out (their rows
// deleted, as POST /devices/:id/revoke does). Agent devices are never touched: a bridge
// never held the password, so changing it is no reason to cut off a box.
//
// deviceId: the calling device. The write is a compare-and-swap on the hash
// that was verified, and needs that device to still exist: the hashing
// awaits leave room for another device to change the password (and sign
// this one out) first, and a stale check must not then overwrite it.
// { ok:false, revoked:true } means the caller was signed out meanwhile.
//
// In two halves for a caller that must check more in the write's own
// transaction (POST /password's approval-key guard): the async
// preparePasswordChange (verify and hash; null on a bad old password) and
// the synchronous applyPasswordChange (the transaction, which nests inside
// the caller's).
export async function changePassword(db, userId, { oldPassword, newPassword, deviceId, signOutOthers = false }) {
  const prepared = await preparePasswordChange(db, userId, { oldPassword, newPassword })
  if (!prepared) return { ok: false }
  return applyPasswordChange(db, userId, prepared, { deviceId, signOutOthers })
}

export async function preparePasswordChange(db, userId, { oldPassword, newPassword }) {
  const user = db.prepare('SELECT password_hash FROM users WHERE id=?').get(userId)
  // Defensive only: Bearer auth (authToken) already guarantees a devices row
  // whose user_id references a real users row — this should be unreachable.
  if (!user) return null
  const verified = await argon2.verify(user.password_hash, oldPassword)
  if (!verified) return null
  return { oldHash: user.password_hash, newHash: await argon2.hash(newPassword, { type: argon2.argon2id }) }
}

export function applyPasswordChange(db, userId, { oldHash, newHash }, { deviceId, signOutOthers = false }) {
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=?').get(deviceId, userId)) return { ok: false, revoked: true }
    const swapped = db.prepare('UPDATE users SET password_hash=? WHERE id=? AND password_hash=?').run(newHash, userId, oldHash).changes
    if (!swapped) return { ok: false }
    // The ids too, for the security log's device_revoked per device.
    const signedOutIds = signOutOthers
      ? db.prepare("DELETE FROM devices WHERE user_id=? AND kind='client' AND id<>? RETURNING id").all(userId, deviceId).map((r) => r.id).sort((a, b) => a - b)
      : []
    return { ok: true, signedOut: signedOutIds.length, signedOutIds }
  })()
}

// `platform`: where a client says it signed in from (db.js parsePlatform),
// stored with the row and never changed afterwards.
function issueDevice(db, userId, kind, name, tagChar = null, platform = null) {
  const token = newToken()
  const r = db.prepare(
    // The id is allocated above every revoked private device's tombstone as
    // well as the AUTOINCREMENT high-water mark. Explicit ids must respect
    // the sequence too, including ordinary devices deleted since migration.
    `INSERT INTO devices(id, user_id, kind, name, tag_char, token_hash, created_at, platform)
     VALUES(1 + MAX((SELECT COALESCE(MAX(id), 0) FROM devices), (SELECT COALESCE(MAX(id), 0) FROM revoked_private_devices),
         (SELECT COALESCE(MAX(seq), 0) FROM sqlite_sequence WHERE name = 'devices')),
       ?,?,?,?,?,?,?)`
  ).run(userId, kind, name, tagChar, sha256(token), Date.now(), kind === 'client' ? parsePlatform(platform) : null)
  return { token, deviceId: r.lastInsertRowid }
}

// Precomputed at module load and reused for every unknown-username login
// attempt (see login() below). Deliberately NOT lazy: minting it on first
// use would make the FIRST unknown-username attempt after boot pay
// hash+verify (~2x the timing of every later one) — a one-shot
// user-enumeration oracle. Hashing is async, so this doesn't block startup.
const dummyHashPromise = argon2.hash(crypto.randomBytes(32).toString('hex'), { type: argon2.argon2id })
// argon2.hash with these fixed, valid inputs never rejects in practice; the
// no-op catch just guarantees a hypothetical rejection can't crash the
// process as an unhandled rejection before the first login awaits it (that
// login would then surface the same error itself, failing closed).
dummyHashPromise.catch(() => {})

// The password half of a sign-in: the user's id, or null. POST /login
// calls this first so a two-factor user gets a sign-in ticket instead of a
// device (src/two-factor-http.js).
export async function checkPassword(db, { username, password }) {
  const user = db.prepare('SELECT id, password_hash FROM users WHERE name=?').get(username)
  if (!user) {
    // No user-enumeration timing oracle: verify against a fixed dummy hash
    // so "no such user" takes the same wall-clock time (one argon2.verify)
    // as "wrong password for a real user", instead of returning near-
    // instantly for unknown usernames.
    await argon2.verify(await dummyHashPromise, password)
    return null
  }
  if (!(await argon2.verify(user.password_hash, password))) return null
  return { userId: user.id }
}

// Re-check the signed-in user's own password before a security change
// (turning two-factor on or off, new recovery codes).
export async function verifyUserPassword(db, userId, password) {
  const user = db.prepare('SELECT password_hash FROM users WHERE id=?').get(userId)
  if (!user || typeof password !== 'string' || !password) return false
  return argon2.verify(user.password_hash, password)
}

export async function login(db, { username, password, deviceName, platform = null }) {
  const u = await checkPassword(db, { username, password })
  if (!u) return null
  const d = issueDevice(db, u.userId, 'client', deviceName || 'unnamed', null, platform)
  return { ...d, userId: u.userId }
}

export function createAgent(db, userId, name, tagChar = null) {
  return issueDevice(db, userId, 'agent', name, tagChar)
}

// The /link/* claimant mint: same issuance path /login uses (kind='client'),
// called at the first poll after approval — mirror of createAgent's role in
// the pairing flow.
export function createClientDevice(db, userId, name, platform = null) {
  return issueDevice(db, userId, 'client', name, null, platform)
}

// Client (app) tokens idle out: unused for this long, the token stops
// working and the device signs in again. Agent (bridge) tokens never do.
// The row stays, so the device list can show it as signed out, idle, and the
// account's approval key stays enrolled for the app to re-attach.
export const DEFAULT_CLIENT_IDLE_DAYS = 30
export const DEFAULT_CLIENT_IDLE_MS = DEFAULT_CLIENT_IDLE_DAYS * 24 * 60 * 60 * 1000
// Using a token keeps the device alive, but the clock is only written when it
// is this stale, so a busy client costs one write an hour, not one a request.
const SEEN_REFRESH_MS = 60 * 60 * 1000 // clamped to half a short idle limit in touchDevice

export function clientIdleExpired(row, now = Date.now(), clientIdleMs = DEFAULT_CLIENT_IDLE_MS) {
  return row.kind === 'client' && clientIdleMs > 0 && now - (row.last_seen_at ?? row.created_at) > clientIdleMs
}

// Any authenticated use of a device (HTTP request, WebSocket hello, frame or
// sweep tick): false when it has idled out (never refreshed after that, so an
// expired token cannot come back), otherwise refresh last_seen_at if stale.
export function touchDevice(db, row, { now = Date.now(), clientIdleMs = DEFAULT_CLIENT_IDLE_MS } = {}) {
  if (clientIdleExpired(row, now, clientIdleMs)) return false
  const refreshMs = clientIdleMs > 0 ? Math.min(SEEN_REFRESH_MS, clientIdleMs / 2) : SEEN_REFRESH_MS
  if (row.last_seen_at == null || now - row.last_seen_at >= refreshMs) {
    db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(now, row.id)
  }
  return true
}

export function authToken(db, token, opts) {
  const row = db.prepare(
    'SELECT id, user_id, kind, name, created_at, last_seen_at FROM devices WHERE token_hash=?'
  ).get(sha256(token))
  if (!row) return null
  // An integration (src/integrations.js) authenticates only while its
  // integrations row is there and not revoked. It answers with what the
  // integration gate needs (src/integration-http.js), which hands it to the
  // integration routes alone: no other handler ever sees this caller.
  let integration = null
  if (row.kind === 'integration') {
    const i = db.prepare('SELECT slug, display_name, feed_convo_id, scopes, push_level, caps, revoked_at, suspended_at FROM integrations WHERE device_id=? AND user_id=?').get(row.id, row.user_id)
    if (!i || i.revoked_at != null) return null
    let scopes = []
    try { scopes = JSON.parse(i.scopes) } catch { /* no scopes */ }
    let caps = null
    try { caps = i.caps == null ? null : JSON.parse(i.caps) } catch { /* journal defaults */ }
    integration = {
      slug: i.slug, displayName: i.display_name, feedConvoId: i.feed_convo_id, pushLevel: i.push_level,
      scopes: Array.isArray(scopes) ? scopes.filter((x) => typeof x === 'string') : [], caps: caps && typeof caps === 'object' ? caps : null,
      // Suspended (the panic lock, src/integration-manage.js): it still
      // authenticates, so the gate can say why it is refused.
      suspended: i.suspended_at != null,
    }
  }
  if (!touchDevice(db, row, opts)) return null
  return { deviceId: row.id, userId: row.user_id, kind: row.kind, name: row.name, ...(integration ? { integration } : {}) }
}

// The integration a token was revoked from (integrations.revoked_token_hash),
// {deviceId, userId}, or null. A hash there authenticates nothing: it only
// lets the refusal say integration_revoked instead of a bare 401.
export function revokedIntegrationFor(db, token) {
  if (typeof token !== 'string' || !token) return null
  const row = db.prepare('SELECT device_id, user_id FROM integrations WHERE revoked_token_hash=?').get(sha256(token))
  return row ? { deviceId: row.device_id, userId: row.user_id } : null
}

// Revoking a device revokes its approval keys (src/approval-keys.js) in the
// same transaction. Only these two explicit revokes do: a password change or
// reset, a device signing itself out and the lockdown after invalid
// approvals delete device rows too, but there the key stays enrolled,
// detached (db.js devices_approval_detach), for the app to re-attach after
// signing in (signOutOwnedDevice).
//
// Passkeys exist because an enclave key vouched for them: when the keys
// revoked here leave the account with no live enclave key, its live
// passkeys are revoked too, on whatever device they are (the same rule as
// src/approval-passkeys.js revokeOrphanedPasskeys, kept here because this
// module cannot import that one).
const revokeDeviceKeys = (db, deviceId) => {
  const now = Date.now()
  const owner = db.prepare('SELECT user_id FROM devices WHERE id=?').get(deviceId)?.user_id
  const had = db.prepare("SELECT 1 FROM approval_keys WHERE device_id=? AND revoked_at IS NULL AND kind='enclave'").get(deviceId)
  db.prepare('UPDATE approval_keys SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL').run(now, deviceId)
  if (had && owner != null && !db.prepare("SELECT 1 FROM approval_keys WHERE user_id=? AND revoked_at IS NULL AND kind='enclave'").get(owner)) {
    db.prepare("UPDATE approval_keys SET revoked_at=?, device_id=NULL WHERE user_id=? AND revoked_at IS NULL AND kind='passkey'").run(now, owner)
  }
}

// The live keys a revoke of the device would revoke, for the notices: the
// ones attached to it and, when those include the account's last live
// enclave key, every live passkey of the account. Read before the revoke.
export function keysRevokedWithDevice(db, userId, deviceId) {
  const own = db.prepare('SELECT * FROM approval_keys WHERE user_id=? AND device_id=? AND revoked_at IS NULL ORDER BY id').all(userId, deviceId)
  if (!own.some((k) => k.kind === 'enclave')) return own
  if (db.prepare("SELECT 1 FROM approval_keys WHERE user_id=? AND revoked_at IS NULL AND kind='enclave' AND (device_id IS NULL OR device_id<>?)").get(userId, deviceId)) return own
  return [...own, ...db.prepare("SELECT * FROM approval_keys WHERE user_id=? AND revoked_at IS NULL AND kind='passkey' AND (device_id IS NULL OR device_id<>?) ORDER BY id").all(userId, deviceId)]
}

// Every path that deletes a device row by id (revoke, sign-out) first hands
// the device's open items to the box that runs their conversation now
// (conversations.agent_device_id, the owner a handover moves items to), in
// the same transaction: otherwise their owner is a device that no longer
// exists. Only to another live box of the same user, in one of the user's
// own non-system conversations. With none the item stays as it is, and
// readers of the owner box treat the missing device as offline. Closed
// items keep their history. Consent mirrors are left alone: their
// origin_device_id names the agent that asked, and they never move.
// Only the device changes, as when integration-owner.js finds a box has
// taken the conversation over: the conversation, its thread and
// updated_at stay as they are.
const rehomeOpenItems = (db, deviceId) => db.prepare(`UPDATE items
    SET origin_device_id = (SELECT c.agent_device_id FROM conversations c WHERE c.id = items.origin_convo_id AND c.owner_user_id = items.user_id)
  WHERE user_id = (SELECT user_id FROM devices WHERE id = ?) AND state = 'open' AND origin_device_id = ? AND consent IS NULL
    AND EXISTS (SELECT 1 FROM conversations c JOIN devices d ON d.id = c.agent_device_id AND d.user_id = c.owner_user_id
      WHERE c.id = items.origin_convo_id AND c.owner_user_id = items.user_id AND c.system IS NULL
        AND d.kind = 'agent' AND d.id <> ?)`).run(deviceId, deviceId, deviceId)

export function revokeDevice(db, deviceId) {
  db.transaction(() => {
    revokeDeviceKeys(db, deviceId)
    rehomeOpenItems(db, deviceId)
    db.prepare('DELETE FROM devices WHERE id=?').run(deviceId)
  })()
}

// Owner-scoped revocation for POST /devices/:id/revoke. One transaction (no
// TOCTOU window): the ownership check, the keys, the row. The boolean lets
// the handler 404 nonexistent and not-owned identically.
export function revokeOwnedDevice(db, userId, deviceId) {
  return db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind<>'integration'").get(deviceId, userId)) return false
    revokeDeviceKeys(db, deviceId)
    rehomeOpenItems(db, deviceId)
    db.prepare('DELETE FROM devices WHERE id=?').run(deviceId)
    return true
  })()
}

// Owner-scoped sign-out that keeps the device's approval keys enrolled:
// the row goes, its keys are left attached to no device (db.js
// devices_approval_detach) for the app to re-attach after signing in again.
// For a device signing itself out, and for the lockdown after invalid
// approvals (src/approval-keys.js): neither may take the account's keys
// away, or either would be a way back to an account with none. Same
// boolean as revokeOwnedDevice.
export function signOutOwnedDevice(db, userId, deviceId) {
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=?').get(deviceId, userId)) return false
    rehomeOpenItems(db, deviceId)
    return db.prepare('DELETE FROM devices WHERE id=?').run(deviceId).changes > 0
  })()
}

// A new token for a client device, the old one dead at once: the row, and
// with it the device's approval keys and push registration, stays. → the
// new token, or null when the device is not this user's client device.
export function rotateClientToken(db, userId, deviceId) {
  const token = newToken()
  const changed = db.prepare("UPDATE devices SET token_hash=? WHERE id=? AND user_id=? AND kind='client'").run(sha256(token), deviceId, userId).changes
  return changed ? token : null
}

// Whether the device is still there but under another token than `token`
// (rotateClientToken since): whatever authenticated with `token` is dead.
// A device that is gone is false: its own checks answer for it.
export function tokenReplaced(db, deviceId, token) {
  const row = db.prepare('SELECT token_hash FROM devices WHERE id=?').get(deviceId)
  return !!row && row.token_hash !== sha256(String(token ?? ''))
}

// Cosmetic rename, owner-scoped like revokeOwnedDevice. Returns false when
// the device is not this user's (or does not exist) — the caller cannot
// distinguish the two, same anti-enumeration stance as revoke. A remembered
// wake refusal was for the old name, so it goes with it.
export function renameOwnedDevice(db, userId, deviceId, name) {
  return db.prepare('UPDATE devices SET name=?, wake_refused_at=NULL WHERE id=? AND user_id=?').run(name, deviceId, userId).changes > 0
}

// Tag-character twin of renameOwnedDevice: same owner scoping, same merged
// not-owned/nonexistent false. NULL clears back to automatic.
export function setOwnedDeviceTag(db, userId, deviceId, tagChar) {
  return db.prepare('UPDATE devices SET tag_char=? WHERE id=? AND user_id=?').run(tagChar, deviceId, userId).changes > 0
}

// v1 owner check. Sharing later = extend this + a grants table (spec §7).
export function authorize(db, userId, convoId) {
  const row = db.prepare('SELECT owner_user_id FROM conversations WHERE id=?').get(convoId)
  return !!row && row.owner_user_id === userId
}

// Agent write gate (spec: agent chat phase 2, the wrong-conversation
// tightening). An agent device may write into a conversation iff it is the
// recorded managing device (conversations.agent_device_id), a joined
// participant (convo_agents), or the conversation predates ownership
// recording (agent_device_id IS NULL — legacy broadcast rows). User scoping
// comes first, same as authorize(). Inline SQL rather than importing
// participants.js — auth.js stays dependency-free below argon2/crypto.
export function authorizeAgentWrite(db, userId, deviceId, convoId) {
  const row = db.prepare('SELECT owner_user_id, agent_device_id, system FROM conversations WHERE id=?').get(convoId)
  if (!row || row.owner_user_id !== userId) return false
  // The journal's own conversations (people-convo.js): no agent writes there,
  // though the row has no recorded owner.
  if (row.system != null) return false
  if (row.agent_device_id == null || row.agent_device_id === deviceId) return true
  return !!db.prepare(
    "SELECT 1 FROM convo_agents WHERE convo_id=? AND agent_device_id=? AND state='joined'"
  ).get(convoId, deviceId)
}

// Per-username failed-login lockout with exponential backoff (spec §8). Complements
// the per-IP limiter: an attacker rotating IPs is still locked out of the username.
// Flip side: anyone who knows a username can keep its real owner locked out for the
// lockout window — acceptable for an internal team tool behind the tunnel.
// In-memory like makeRateLimiter: a restart forgets failure counts, which is fine.
export function makeLoginGuard({ threshold = 5, baseMs = 30000, capMs = 3600000 } = {}) {
  const state = new Map() // username -> { fails, lockedUntil }
  return {
    // Called before the argon2 verify, so a locked username costs no hashing work
    // and responds identically whether the guessed password was right or wrong.
    check(username) {
      const now = Date.now()
      // Same unbounded-key guard as makeRateLimiter: sweep expired locks when large.
      // Sub-threshold failure counts are swept too — bounded memory over perfect memory.
      if (state.size > 10000) {
        for (const [k, v] of state) if (now >= v.lockedUntil) state.delete(k)
      }
      const s = state.get(username)
      if (s && now < s.lockedUntil) return { allowed: false, retryAfterMs: s.lockedUntil - now }
      return { allowed: true }
    },
    fail(username) {
      const s = state.get(username) || { fails: 0, lockedUntil: 0 }
      s.fails += 1
      if (s.fails >= threshold) {
        s.lockedUntil = Date.now() + Math.min(baseMs * 2 ** (s.fails - threshold), capMs)
      }
      state.set(username, s)
    },
    ok(username) { state.delete(username) },
  }
}

export function makeRateLimiter({ max = 5, windowMs = 60000 } = {}) {
  const hits = new Map()
  return {
    // `limit` overrides `max` for this call: a budget read from a setting
    // (the integration per-minute limit, src/integration-http.js).
    allow(key, limit = max) {
      const now = Date.now()
      // Unbounded key growth guard (e.g. many distinct IPs hitting /login once each):
      // once the map gets large, sweep out keys whose most recent hit has already
      // aged out of the window. Simple full-scan sweep is fine at this scale.
      if (hits.size > 10000) {
        for (const [k, list] of hits) {
          if (list.length === 0 || now - list[list.length - 1] >= windowMs) hits.delete(k)
        }
      }
      const list = (hits.get(key) || []).filter((t) => now - t < windowMs)
      if (list.length >= limit) { hits.set(key, list); return false }
      list.push(now)
      hits.set(key, list)
      return true
    },
    // Peek without recording a hit: for a route that charges only its
    // FAILED attempts (the Alertmanager webhook's bad tokens) but must
    // refuse everything — the right token included — once the budget is
    // spent, or a correct guess would still stand out from the 429s.
    blocked(key) {
      const now = Date.now()
      return (hits.get(key) || []).filter((t) => now - t < windowMs).length >= max
    },
    // Ms until enough hits age out for one more call under `limit` (0: it
    // would pass now), for a Retry-After. With `limit` at or above the hits
    // held, that is the oldest hit; a limit lowered since the hits were
    // recorded waits for more of them.
    retryAfterMs(key, limit = max) {
      const now = Date.now()
      const list = (hits.get(key) || []).filter((t) => now - t < windowMs)
      if (list.length < limit) return 0
      const i = list.length - Math.max(1, limit)
      return Math.max(0, list[i] + windowMs - now)
    },
  }
}

// Runs async jobs one at a time per key, in arrival order (POST /password's
// per-user check, so the lockout counts every guess before the next one).
// The map only holds keys with a job pending.
export function makeKeyedQueue() {
  const tails = new Map()
  return {
    run(key, job) {
      const prev = tails.get(key) || Promise.resolve()
      const result = prev.then(job, job)
      const tail = result.catch(() => {})
      tails.set(key, tail)
      tail.then(() => { if (tails.get(key) === tail) tails.delete(key) })
      return result
    },
  }
}
