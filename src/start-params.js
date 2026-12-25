// The start params a signed start approval covers beyond the task, the box
// and the working directory: the ones that change what a start does. A
// protected box treats them as unsigned unless the statement's subject
// carries `params_sha256`, the lowercase hex SHA-256 of the canonical form
// below. The box computes the same hash over the params it receives, so
// the signer and the box must agree on this form byte for byte
// (test/fixtures/start-params-vectors.json holds the shared vectors).
import { sha256Hex } from './approval-keys.js'

export const START_EXTRAS = Object.freeze(['agent', 'browser', 'effort', 'mission_num', 'model', 'room_id'])

// The canonical form: a JSON object of exactly the START_EXTRAS the start
// carries, keys in the order above (which is sorted), values as sent, no
// whitespace, strings escaped as JSON.stringify escapes them. An absent,
// null or empty-string value is left out, as the box's start handler reads
// them.
export function startParamsCanonical(params) {
  const out = {}
  const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {}
  for (const k of START_EXTRAS) {
    const v = p[k]
    if (v === undefined || v === null || v === '') continue
    out[k] = v
  }
  return JSON.stringify(out)
}

export const startParamsSha256 = (params) => sha256Hex(startParamsCanonical(params))

// `params_sha256` for a subject, or null when the start carries no extra:
// a start with none is signed exactly as it always was, so a box that
// predates the field still accepts it.
export function startParamsSubjectHash(params) {
  const canonical = startParamsCanonical(params)
  return canonical === '{}' ? null : sha256Hex(canonical)
}

// Whether an approval's statement claims to sign the start params. Only a
// peek to build the expected subject: the check that follows verifies the
// whole statement, so a false claim fails as a mismatch, never as a pass.
export function statementSignsParams(approval) {
  if (!approval || typeof approval !== 'object' || typeof approval.statement !== 'string') return false
  try {
    const st = JSON.parse(approval.statement)
    return !!st && typeof st === 'object' && !!st.subject && typeof st.subject === 'object' && typeof st.subject.params_sha256 === 'string'
  } catch {
    return false
  }
}

// The extras an approved spawn forwards in its `start`, from its row: what
// approveSpawn sends and what the spawn's consent subject signs. A linked
// spawn reports to the room minted when the ask was filed
// (`planned_room_id`); `roomId` overrides it for the caller that has
// already settled which room the start names.
export function spawnStartExtras(row, roomId = row.link ? row.planned_room_id : null) {
  return {
    ...(roomId ? { room_id: roomId } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.mission_num ? { mission_num: row.mission_num } : {}),
    ...(row.effort ? { effort: row.effort } : {}),
    ...(row.agent ? { agent: row.agent } : {}),
  }
}
