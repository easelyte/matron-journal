// Approval keys: which stored approvals an agent device is shown.
//
// A tap accepted with an approval key's signature is stored with it
// (item_comments.approval), and the item marker that announces the tap says
// `signed: true` and names the `key_id`. A box reads both to check the
// signature itself, and a box that fails to verify one counts it as forged:
// three of those shut its gate. A verifier that predates passkeys cannot
// check a passkey's signature (it is over other bytes, and the approval has
// another shape), so it would count every honest passkey tap as forged.
//
// Hence the rule this module is the one place for: an approval signed by
// anything but an enclave key reaches an agent device only while that
// device has a live connection that announced, in its `hello`, that it
// understands that kind of key (`approval_kinds`). To every other agent
// device the tap is presented with no `approval`, no `signed` and no
// `key_id`: an unsigned tap, which a locked box refuses without counting,
// never a forged one.
//
// A box that may act on the journal's word (not protected, not locked) is
// told that much instead: `journal_verified: "passkey"` (journalVouches).
//
// The decision is made when the comment is presented, from what the device
// announces at that moment, not from what was true when the tap was stored:
// a bridge rolled back to an older version reads the same tap as unsigned.
// Nothing is kept in the database, so a restart, a reconnect without the
// field or a dropped socket all end the capability at once.
//
// Every path that hands a comment or an item marker to anything but one of
// the owner's own clients goes through presentStoredApproval:
// integration-text.js shapeComment (item reads, write replies, search) and
// shapeEvent (replay, history, live delivery), which test/approval-
// present.test.js walks.
import { keyKindOf, KIND_ENCLAVE, KIND_PASSKEY } from './approval-keys.js'

// The kinds an agent may announce. `enclave` is what every bridge that
// checks signatures understands, announced or not.
export const APPROVAL_KINDS = Object.freeze(['enclave', 'passkey'])

// An agent hello's `approval_kinds`: the known kinds it lists, as a Set.
// Absent, malformed or empty: the empty set (a bridge that says nothing
// understands enclave keys only).
export function parseApprovalKinds(raw) {
  if (!Array.isArray(raw)) return new Set()
  return new Set(raw.filter((k) => typeof k === 'string' && APPROVAL_KINDS.includes(k)))
}

// Live announcements, per database: deviceId -> Map(connection -> Set of
// kinds). A connection is any object unique to one socket.
const announced = new WeakMap()
const ofDb = (db) => { let m = announced.get(db); if (!m) announced.set(db, (m = new Map())); return m }

// Record what a connection's hello announced (replacing what it said
// before). Call forgetApprovalKinds when the socket closes.
export function announceApprovalKinds(db, deviceId, connection, kinds) {
  const byDevice = ofDb(db)
  let conns = byDevice.get(deviceId)
  if (!conns) byDevice.set(deviceId, (conns = new Map()))
  conns.set(connection, kinds instanceof Set ? kinds : parseApprovalKinds(kinds))
}

export function forgetApprovalKinds(db, deviceId, connection) {
  const byDevice = ofDb(db)
  const conns = byDevice.get(deviceId)
  if (!conns) return
  conns.delete(connection)
  if (!conns.size) byDevice.delete(deviceId)
}

// Whether the agent device understands approvals signed by a key of `kind`,
// right now: it has at least one live connection, and every one of them
// announced the kind. Two sockets that disagree (an old and a new bridge
// sharing a token mid-upgrade) count as not understanding it.
export function deviceUnderstandsKind(db, deviceId, kind) {
  if (!Number.isInteger(deviceId)) return false
  const conns = ofDb(db).get(deviceId)
  if (!conns || !conns.size) return false
  for (const kinds of conns.values()) if (!kinds.has(kind)) return false
  return true
}

// The key that signed what `comment` carries: a stored comment's approval
// names it in its statement, a marker's comment in `key_id`. → the key id,
// null when the comment carries no signed tap, or undefined when it claims
// one that cannot be read.
function signerOf(comment) {
  const statement = comment.approval?.statement
  if (typeof statement === 'string') {
    try {
      const keyId = JSON.parse(statement).key_id
      return typeof keyId === 'string' ? keyId : undefined
    } catch { return undefined }
  }
  if (comment.approval != null) return undefined
  if (comment.signed === true) return typeof comment.key_id === 'string' ? comment.key_id : undefined
  return null
}

// `comment` as `reader` may see it. `comment` is a stored comment (with
// `approval`) or an item marker's comment (with `signed` and `key_id`);
// `reader` is {kind, deviceId}: the device it is about to be sent to
// (`kind` 'client' for one of the owner's apps; anything else is treated as
// an agent, so a new kind of reader is safe by default).
//
// A client always gets the comment unchanged. So does anyone when the
// comment carries no signed tap, or one signed by an enclave key. Otherwise
// (a passkey, a kind this journal does not know, or a key it cannot name)
// the comment is returned without `approval`, `signed` and `key_id`, unless
// the reader is an agent device that understands that kind right now.
export function presentStoredApproval(db, comment, reader) {
  if (comment == null || typeof comment !== 'object') return comment
  if (reader?.kind === 'client') return comment
  // `journal_verified` is this function's word alone: whatever a comment
  // arrives carrying under that name is dropped before anything is decided.
  if ('journal_verified' in comment) {
    const { journal_verified: _dropped, ...kept } = comment
    comment = kept
  }
  const signer = signerOf(comment)
  if (signer === null) return comment
  const kind = signer === undefined ? null : keyKindOf(db, signer)
  if (kind === KIND_ENCLAVE) return comment
  if (kind != null && reader?.kind === 'agent' && deviceUnderstandsKind(db, reader.deviceId, kind)) return comment
  const { signed: _signed, key_id: _keyId, ...rest } = comment
  const out = 'approval' in comment ? { ...rest, approval: null } : rest
  return journalVouches(db, signer, kind, reader) ? { ...out, journal_verified: KIND_PASSKEY } : out
}

// Whether the stripped tap is marked `journal_verified: "passkey"` for this
// reader: the journal checked the passkey's signature when it stored the
// tap, and says so to a box that cannot check it and does not have to.
//
// Only for a passkey that is live and not suspended right now (a passkey
// revoked or suspended after the tap vouches for nothing), and only for an
// agent device of the key's own account that is neither protected nor in
// locked mode: those boxes act on signatures they check themselves, never
// on the journal's word. The mark is not `signed`: software that predates
// it reads an unsigned tap, as before.
function journalVouches(db, signer, kind, reader) {
  if (kind !== KIND_PASSKEY || reader?.kind !== 'agent' || !Number.isInteger(reader.deviceId)) return false
  const key = db.prepare('SELECT user_id FROM approval_keys WHERE key_id=? AND kind=? AND revoked_at IS NULL AND suspended_at IS NULL').get(signer, KIND_PASSKEY)
  if (!key) return false
  const box = db.prepare("SELECT protected, locked FROM devices WHERE id=? AND user_id=? AND kind='agent'").get(reader.deviceId, key.user_id)
  return !!box && box.protected !== 1 && box.locked == null
}

// Whether a journal frame is an item marker whose comment presentStored-
// Approval would change for some agent: the cue for live delivery to shape
// the frame per device instead of sending every agent the same bytes.
export function frameNeedsApprovalShaping(db, frame) {
  const comment = frame?.type === 'item' ? frame.payload?.comment : null
  if (!comment || typeof comment !== 'object') return false
  // A marker carrying the journal's own word is always shaped, so the
  // presenter drops it: no marker is built with one, and none may pass.
  if ('journal_verified' in comment) return true
  const signer = signerOf(comment)
  return signer !== null && (signer === undefined || keyKindOf(db, signer) !== KIND_ENCLAVE)
}
