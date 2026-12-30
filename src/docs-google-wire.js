import { createHash } from 'node:crypto'

export const TTL = 600_000
export const DAY = 86_400_000
export const PAYLOAD_MAX = 2 * 1024 * 1024
export const PDF_MAX = 10 * 1024 * 1024
export const MESSAGE_MAX = 2048
export const hash = value => createHash('sha256').update(value).digest('hex')
export const parse = value => value == null ? null : JSON.parse(value)
export const encode = value => value == null ? null : JSON.stringify(value)
export const object = value => value != null && typeof value === 'object' && !Array.isArray(value)
export const fields = (value, required, optional = []) => object(value) &&
  required.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).every(key => required.includes(key) || optional.includes(key))
export const list = (value, valid, max = 500) => Array.isArray(value) && value.length <= max && value.every(entry => valid(entry))
export const text = (value, max = 128) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value)
export const number = value => Number.isSafeInteger(value) && value >= 0
export const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const email = value => text(value, 254) && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value)
export const role = value => ['reader', 'commenter', 'writer'].includes(value)
export const bool = value => typeof value === 'boolean'
export const optional = (value, test) => value === null || test(value)
export const canonical = value => JSON.stringify(value, (_, member) => object(member) ?
  Object.fromEntries(Object.keys(member).sort().map(key => [key, member[key]])) : member)
export const digest = value => hash(canonical(value))
export const error = code => ({ code, retry_after_ms: null, email: null })
export function refuse(status, code = 'bad_request', extra) {
  throw Object.assign(new Error(code), { statusCode: status, body: { error: code, ...extra } })
}
export function requireInput(valid) { if (!valid) refuse(400) }
export const missing = () => refuse(404, 'not_found')
export const creates = kind => kind === 'create_and_share' || kind === 'new_copy'
export const pending = state => state === 'queued' || state === 'claimed'
export const stamp = s => fields(s, ['modified_at', 'drive_version', 'revision_id', 'access_tag', 'feedback_tag']) &&
  number(s.modified_at) && text(s.drive_version) && optional(s.revision_id, id => text(id, 512)) &&
  text(s.access_tag, 512) && text(s.feedback_tag, 512)
export const sameTags = (a, b) => !!a && !!b && a.access_tag === b.access_tag && a.feedback_tag === b.feedback_tag
export const grant = g => fields(g, ['id', 'type', 'email', 'role', 'discoverable', 'inherited']) &&
  text(g.id) && ['user', 'group', 'domain', 'anyone'].includes(g.type) && optional(g.email, email) &&
  ['owner', 'organizer', 'fileOrganizer', 'writer', 'commenter', 'reader'].includes(g.role) &&
  bool(g.discoverable) && bool(g.inherited)
const codes = new Set(('outside_sharing_blocked sign_in_expired wrong_company file_deleted access_removed recipient_refused ' +
  'changed_since busy offline rate_limited too_large unsupported_content unsafe_update suggestions_pending feedback_too_large ' +
  'dependency_failed outcome_unknown failed').split(' '))
export const validError = e => fields(e, ['code', 'retry_after_ms', 'email']) && codes.has(e.code) &&
  optional(e.retry_after_ms, number) && optional(e.email, email)
export const app = a => fields(a, ['id', 'company']) && text(a.id) && text(a.company)
export const account = a => fields(a, ['id', 'email', 'company', 'state', 'app_id']) && text(a.id) &&
  email(a.email) && !/@(?:gmail|googlemail)\.com$/i.test(a.email) && text(a.company) && text(a.app_id) &&
  ['connected', 'needs_sign_in', 'disconnected'].includes(a.state)
export const fileLink = (link, id) => text(link, 2048) && /^[\w-]+$/.test(id) &&
  link === `https://docs.google.com/document/d/${id}/edit`
export const unusedFile = f => fields(f, ['file_id', 'link', 'op_id']) && text(f.file_id) &&
  text(f.op_id) && fileLink(f.link, f.file_id)
const access = a => fields(a, ['stamp', 'access', 'managed_ids', 'not_added']) && stamp(a.stamp) && accessList(a)
const accessList = a =>
  list(a.access, grant) && list(a.managed_ids, id => text(id) && a.access.some(g => g.id === id)) &&
  list(a.not_added, n => fields(n, ['email', 'code']) && email(n.email) && codes.has(n.code), 20)
export const snapshot = s => fields(s, ['provenance', 'stamp', 'title', 'markdown', 'body_sha256', 'structure_sha256', 'complete']) &&
  s.provenance === 'outside_text' && stamp(s.stamp) && text(s.title, 512) && typeof s.markdown === 'string' &&
  s.markdown.isWellFormed() && !s.markdown.includes('\r') && !/data:image\/[\w.+-]{1,64};base64,[\w+/=]/i.test(s.markdown) &&
  Buffer.byteLength(s.markdown) <= PAYLOAD_MAX && hash(s.markdown) === s.body_sha256 &&
  hex(s.structure_sha256) && s.complete === true
export const oauthUrl = value => {
  if (!text(value, 8192)) return null
  try {
    const url = new URL(value)
    return url.origin === 'https://accounts.google.com' && !url.username && !url.password &&
      !url.hash && url.searchParams.getAll('state').length === 1 && text(url.searchParams.get('state'), 2048) ? url : null
  } catch { return null }
}
// Stop removed the access, but the document is gone or could not be read
// afterwards. Nobody Matron added may be left.
function stoppedUnread(op, d) {
  const managed = parse(op.intent_json).managed_ids ?? []
  return fields(d.access, ['stamp', 'access', 'managed_ids', 'not_added']) && d.access.stamp === null && accessList(d.access) &&
    !d.access.managed_ids.length && !d.access.not_added.length && !d.access.access.some(g => managed.includes(g.id)) &&
    number(d.external_people) && (d.access.access.length > 0 || d.external_people === 0)
}
const pdfShape = p => fields(p, ['base64', 'sha256', 'bytes', 'revision_id']) && number(p.bytes) && p.bytes > 0 && p.bytes <= PDF_MAX &&
  typeof p.base64 === 'string' && p.base64.length === Math.ceil(p.bytes / 3) * 4 && hex(p.sha256) && text(p.revision_id, 512)
function resultData(op, d, state, code) {
  const complete = state === 'succeeded'
  const value = (v, valid) => complete ? valid(v) : optional(v, valid)
  if (creates(op.kind)) return fields(d, ['file_id', 'link', 'access', 'snapshot']) &&
    (state === 'reconciling' ? Object.values(d).every(field => field === null) :
      text(d.file_id) && fileLink(d.link, d.file_id) && access(d.access) && snapshot(d.snapshot))
  switch (op.kind) {
    case 'send_version':
      return fields(d, ['published', 'snapshot']) && (complete ? d.published === true : optional(d.published, bool)) &&
        value(d.snapshot, snapshot) && (!d.snapshot || d.published === true) &&
        (state !== 'partial' || d.published === false || !!d.snapshot || d.published === true && code === 'changed_since')
    case 'set_access': return access(d) || (!complete && d === null)
    case 'stop':
      return fields(d, ['access', 'external_people']) && (complete && stoppedUnread(op, d) ||
        value(d.access, access) && value(d.external_people, number)) &&
        (!complete || (!d.access.managed_ids.length &&
          !d.access.access.some(g => g.type === 'anyone' && !g.inherited)))
    case 'reply': {
      // A finished reply that is posted again may have lost its details.
      const expected = parse(op.intent_json).reply
      return fields(d, ['posted', 'stamp']) && value(d.posted, p => fields(p, ['id', 'thread_id', 'google_id']) &&
        text(p.id) && optional(p.thread_id, id => text(id, 256)) && text(p.google_id) &&
        (op.state !== 'claimed' || p.id === expected?.id && p.thread_id === expected?.thread_id)) && value(d.stamp, stamp)
    }
    case 'agree':
      return fields(d, ['pdf', 'access', 'view_only_complete']) && value(d.access, access) &&
        (complete ? d.view_only_complete === true && pdfShape(d.pdf) :
          d.pdf === null && (d.view_only_complete === false || state === 'reconciling' && d.view_only_complete === null))
    case 'connect_account':
    case 'disconnect_account':
      return fields(d, ['account']) && account(d.account) && d.account.state ===
        (op.kind === 'connect_account' ? 'connected' : 'disconnected')
  }
}
export function validateResult(op, r, now) {
  requireInput(fields(r, ['op_id', 'claim_id', 'state', 'data', 'error']) && r.op_id === op.op_id)
  if (r.state === 'awaiting_oauth') {
    requireInput(op.kind === 'connect_account' && r.error === null && fields(r.data, ['authorize_url', 'expires_at']) &&
      oauthUrl(r.data.authorize_url) && number(r.data.expires_at) && r.data.expires_at <= now + TTL)
  } else if (r.state === 'failed') {
    requireInput(validError(r.error) && r.data === null)
  } else if (['reconciling', 'partial', 'succeeded'].includes(r.state)) {
    requireInput((r.state === 'succeeded' ? r.error === null : validError(r.error)) &&
      (r.state !== 'reconciling' || r.error.code === 'outcome_unknown') &&
      (r.state === 'reconciling' && r.data === null || resultData(op, r.data, r.state, r.error?.code)))
  } else requireInput(false)
}
