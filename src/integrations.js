// Integrations: a script or service that writes into a user's journal under
// its own name (a CI run, a backup job). Each one is a device of kind
// 'integration', with a row in `integrations` (db.js addIntegrations) and
// one feed conversation of its own, marked system 'integration:<device_id>'.
// An integration is never a box: every box query selects kind = 'agent'.
import { createHash, randomBytes } from 'node:crypto'

export const INTEGRATION_SYSTEM_PREFIX = 'integration:'
export const DISPLAY_NAME_MAX = 80

export const integrationSystem = (deviceId) => `${INTEGRATION_SYSTEM_PREFIX}${deviceId}`
export const isIntegrationSystem = (system) => typeof system === 'string' && system.startsWith(INTEGRATION_SYSTEM_PREFIX)

export function isIntegrationDevice(db, deviceId) {
  if (!Number.isInteger(deviceId) || deviceId <= 0) return false
  return db.prepare('SELECT kind FROM devices WHERE id=?').get(deviceId)?.kind === 'integration'
}

// The authorship tag for text an integration wrote, or null when
// `deviceId` is not an integration. Once the integration is removed (its
// integrations row is kept with removed_at set, or gone on an older
// database) its device row stays as a tombstone carrying the name: the tag then has no slug, and names the device, so a later
// integration reusing the slug is never taken for the same author.
export function integrationSource(db, deviceId) {
  if (!Number.isInteger(deviceId) || deviceId <= 0) return null
  const row = db.prepare(`SELECT d.kind, d.name, i.slug, i.display_name FROM devices d
    LEFT JOIN integrations i ON i.device_id = d.id AND i.removed_at IS NULL WHERE d.id=?`).get(deviceId)
  if (!row || row.kind !== 'integration') return null
  if (row.display_name == null) return { type: 'integration', slug: null, display_name: row.name, device_id: deviceId }
  return { type: 'integration', slug: row.slug ?? null, display_name: row.display_name }
}

// The bridge cleans a source name to this alphabet, collapses whitespace,
// trims and cuts it at 80 before framing. The journal applies the same rules
// at create and rename, refusing instead of cutting, so the name the user
// sees and the name in the frame are the same string. Format characters
// (zero-width, bidi controls) are stripped first. → the cleaned name, or
// null when it is empty, outside the alphabet or longer than 80.
const DISPLAY_NAME_ALPHABET = /^[\p{L}\p{M}\p{N} ._\-+&:'@#/]+$/u
export function cleanDisplayName(name) {
  if (typeof name !== 'string') return null
  const clean = name.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim()
  if (!clean || clean.length > DISPLAY_NAME_MAX || !DISPLAY_NAME_ALPHABET.test(clean)) return null
  return clean
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex')

// An integration token: `mti_` and 32 random bytes in hex, shown once; only
// its sha256 is kept (devices.token_hash), over the whole token, prefix
// included. The prefix lets a secret scanner, or a person, tell it from a
// device token.
export const INTEGRATION_TOKEN_PREFIX = 'mti_'
export const newIntegrationToken = () => `${INTEGRATION_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`
export const hashIntegrationToken = (token) => sha256(token)
export const isIntegrationToken = (token) => typeof token === 'string' && token.startsWith(INTEGRATION_TOKEN_PREFIX)

// What a token may do within the integration routes (src/integration-http.js).
export const INTEGRATION_SCOPES = ['messages', 'notices', 'questions', 'update_own']

// Creates an integration in one transaction: its device row, its feed
// conversation (titled with the name, no agent) and its integrations row.
// `tokenHash` is the hash of the token the caller hands out; without one
// the device gets the hash of random bytes, which no token matches.
// `displayName` is stored cleaned (cleanDisplayName); an invalid one throws
// display_name_invalid. → {deviceId, feedConvoId}
export function insertIntegration(db, { userId, slug = null, displayName, scopes = [], createdByDeviceId = null, tokenHash = null, now = Date.now() }) {
  const name = cleanDisplayName(displayName)
  if (!name) throw new Error('display_name_invalid')
  return db.transaction(() => {
    // Allocated as auth.js issueDevice does: above the AUTOINCREMENT
    // high-water and every revoked private device's tombstone.
    const r = db.prepare(`INSERT INTO devices(id, user_id, kind, name, token_hash, created_at)
      VALUES(1 + MAX((SELECT COALESCE(MAX(id), 0) FROM devices), (SELECT COALESCE(MAX(id), 0) FROM revoked_private_devices),
          (SELECT COALESCE(MAX(seq), 0) FROM sqlite_sequence WHERE name = 'devices')),
        ?, 'integration', ?, ?, ?)`).run(userId, name, tokenHash ?? sha256(randomBytes(32)), now)
    const deviceId = Number(r.lastInsertRowid)
    const feedConvoId = `integration_${randomBytes(12).toString('hex')}`
    db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system)
      VALUES(?,?,?,'done',?,?)`).run(feedConvoId, userId, name, now, integrationSystem(deviceId))
    db.prepare(`INSERT INTO integrations(device_id, user_id, slug, display_name, feed_convo_id, scopes, created_at, created_by_device_id)
      VALUES(?,?,?,?,?,?,?,?)`).run(deviceId, userId, slug, name, feedConvoId, JSON.stringify(scopes), now, createdByDeviceId)
    return { deviceId, feedConvoId }
  })()
}
