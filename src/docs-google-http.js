import { randomBytes, randomUUID } from 'node:crypto'
import { docVersionHistory } from './docs.js'
import { sameContent } from './docs-google-feedback.js'
import { renderGoogleHtml } from './docs-google-html.js'
import { authToken } from './auth.js'
import { isPanicLocked } from './panic.js'
import { cleanBody } from './peer-text.js'
import { json, readBody, recheckCaller } from './http-body.js'
import { decodeEntities, makeShareFilter } from './docs-share-markdown.js'
import { googleVersionChanges } from './docs-google-compare.js'
import { baselineHash, changedWhileSending, deviceHash, fileOf, getAccount, getDoc, getFile, hasDoc, olderFiles, projectOp, seen } from './docs-google-ops.js'
import { googleShareCovers } from './docs-google-schema.js'
import { DAY, MESSAGE_MAX, PAYLOAD_MAX, TTL, account, app, bool, digest, email, encode, fields, hash, hex, list,
  missing, number, oauthUrl, optional, parse, refuse, requireInput, role, text, unusedFile } from './docs-google-wire.js'

const methods = {
  '': ['GET', 'POST', 'DELETE'], '/access': ['PUT'], '/copy': ['POST'], '/outward-preview': ['POST'],
  '/send': ['POST'], '/reply': ['POST'], '/agree': ['POST'], '/new-draft': ['POST'], '/history': ['GET'],
  '/feedback': ['GET'], '/feedback/seen': ['POST'], '/feedback/use': ['POST'], '/feedback/leave': ['POST'],
  '/feedback/review': ['POST'], '/drafts': ['PUT'],
}
const kinds = { '': 'create_and_share', '/access': 'set_access', '/copy': 'new_copy', '/send': 'send_version',
  '/reply': 'reply', '/agree': 'agree' }
const accessKeys = ['people', 'anyone', 'notify', 'message']
const sendKeys = ['file_id', 'version', 'review_revision', 'replies', 'note']
// Sent for the whole host: behind a proxy that adds a prefix, the browser
// comes back to a longer callback address than the one named here.
const cookieName = '__Secure-matron-google'
const conflict = (code, extra) => refuse(409, code, extra)
const unsupported = () => refuse(400, 'unsupported_content')
const positive = value => number(value) && value > 0
const decode = part => { try { return decodeURIComponent(part) } catch { missing() } }

function matchGoogleDocument(path) {
  const point = path.match(/^\/docs\/([^/]+)\/google\/feedback\/([^/]+)\/(use|leave)$/)
  if (point) return { doc: point[1], point: point[2], suffix: '/feedback/' + point[3] }
  const draft = path.match(/^\/docs\/([^/]+)\/google\/drafts\/([^/]+)$/)
  if (draft) return { doc: draft[1], point: draft[2], suffix: '/drafts' }
  const pdf = path.match(/^\/docs\/([^/]+)\/google\/history\/([^/]+)\/pdf$/)
  if (pdf) return { doc: pdf[1], suffix: '/history', pdf: pdf[2] }
  const route = path.match(/^\/docs\/([^/]+)\/google(\/(?:access|copy|outward-preview|send|reply|agree|new-draft|history|feedback(?:\/(?:seen|review))?))?$/)
  return route ? { doc: route[1], suffix: route[2] ?? '', pdf: null } : null
}

function matchGoogleAgent(path) {
  return path.match(/^\/conversations\/([^/]+)\/docs\/([^/]+)\/google\/(share-ask|feedback|review\/([^/]+))$/)
}
export const isGooglePath = path => path.startsWith('/google/') || path === '/docs/google-feedback-cards' ||
  matchGoogleDocument(path) !== null || matchGoogleAgent(path) !== null
export function googleHeaders(res) {
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('Vary', 'Authorization')
}

// Words that look like one of our private markers, however they are written.
const plainMarker = text => decodeEntities(text).normalize('NFKC').replace(/[\p{Cf}\p{DI}]/gu, '')
const markerWords = /matron[\W_]*internal/i
const startsWithMatron = text => /^matron/i.test(text.replace(/[^\p{L}\p{N}]+/gu, ''))
const nearMarker = /<[^<>]{0,60}matron[\W_]*internal|matron[\W_]*internal[^<>]{0,40}--+>/i
const nearComment = /<[^\p{L}\p{N}<>!]{0,20}!([^<>]*)/gu

// Takes out comments and private parts. A comment that starts with our name
// or is close to a marker without being exactly one refuses the document,
// since its words could go out.
function withoutPrivate(source) {
  let inside = false, offset = 0, output = ''
  for (const match of source.matchAll(/<!--[\s\S]*?-->|<!--/g)) {
    if (!inside) output += source.slice(offset, match.index)
    const marker = match[0].slice(4, -3).trim()
    if (match[0] === '<!--' || /<!--/.test(match[0].slice(4))) unsupported()
    const plain = plainMarker(marker)
    if (markerWords.test(plain) || startsWithMatron(plain)) {
      if (marker !== (inside ? '/matron:internal' : 'matron:internal')) unsupported()
      inside = !inside
    }
    offset = match.index + match[0].length
  }
  if (inside) unsupported()
  output += source.slice(offset)
  const plain = plainMarker(output)
  if (nearMarker.test(plain) || [...plain.matchAll(nearComment)].some(([, words]) => startsWithMatron(words))) unsupported()
  return output
}

function outbound(source, filter, markdown = false) {
  return filter(withoutPrivate(source).replace(/\r\n?/g, '\n'), markdown)
}

function message(value, filter) {
  if (value === null) return null
  requireInput(typeof value === 'string' && value.isWellFormed())
  if (Buffer.byteLength(value) > MESSAGE_MAX) refuse(413, 'too_large', { limit: MESSAGE_MAX })
  const cleaned = outbound(cleanBody(value).body, filter).trim()
  if (Buffer.byteLength(cleaned) > MESSAGE_MAX) refuse(413, 'too_large', { limit: MESSAGE_MAX })
  if (/[@+][a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(cleaned)) unsupported()
  return cleaned || null
}

function contentSource(doc, file, filter, kind) {
  const title = outbound(doc.title, filter).trim()
  if (!title) unsupported()
  const markdown = withoutPrivate(doc.markdown).replace(/\r\n?/g, '\n')
  const after = { title, markdown }
  if (kind !== 'send_version') return { after }
  if (file.sent_markdown === null || file.sent_title === null) conflict('changed_since')
  return { before: { title: file.sent_title, markdown: file.sent_markdown }, after }
}

async function renderContent(source, filter) {
  const { before, after } = source
  const drawings = new Map()
  const redact = markdown => filter(markdown, true)
  const html = await renderGoogleHtml(after.markdown, { drawings, filter: redact })
  const payload = before ? JSON.stringify({
    before: { title: before.title, html: await renderGoogleHtml(before.markdown, { drawings }) },
    after: { title: after.title, html },
  }) : html
  const payload_bytes = Buffer.from(payload)
  if (payload_bytes.length > PAYLOAD_MAX) refuse(413, 'too_large', { limit: PAYLOAD_MAX })
  return { inputHash: digest(source), payload: { title: after.title, source_markdown: redact(after.markdown),
    payload_bytes, sha256: hash(payload_bytes) } }
}

function unsafeSend(before, after) {
  const values = (html, pattern) => [...html.matchAll(pattern)].map(match => match[0])
  const priorLists = values(before, /<ol start="\d+">/g)
  for (const list of values(after, /<ol start="\d+">/g)) {
    const index = priorLists.indexOf(list)
    if (index < 0) return true
    priorLists.splice(index, 1)
  }
  const widths = html => values(html, /<thead>[\s\S]*?<\/thead>/g)
    .map(row => [...row.matchAll(/<th(?:\s[^>]*)?>/g)].length)
  const priorWidths = widths(before)
  return widths(after).some((width, i) => width > (priorWidths[i] ?? 0)) ||
    digest(values(before, /<img [^>]+>/g)) !== digest(values(after, /<img [^>]+>/g))
}

function desired(body, filter) {
  requireInput(list(body.people, p => fields(p, ['email', 'role']) && email(p.email) && role(p.role), 20) &&
    optional(body.anyone, role) && bool(body.notify))
  const people = body.people.map(p => ({ email: p.email.toLowerCase(), role: p.role }))
  requireInput(new Set(people.map(p => p.email)).size === people.length)
  return { people, anyone: body.anyone, notify: body.notify, message: message(body.message, filter) }
}

const invited = people => people.map(p => p.email.toLowerCase() + ' ' + p.role).sort()
// The people and link access a window showed, against what is stored now.
const sameAccess = (shown, file) => shown.anyone === file.anyone &&
  digest(invited(shown.people)) === digest(invited(parse(file.people_json)))

const validReplies = replies => list(replies, d => fields(d, ['id', 'revision']) && text(d.id) && positive(d.revision)) &&
  new Set(replies.map(d => d.id)).size === replies.length

function repliesFor(db, file, doc, body, filter) {
  requireInput(validReplies(body.replies))
  const point = id => db.prepare(`SELECT * FROM google_feedback WHERE id=? AND google_file_id=? AND kind='comment'
    AND thread_id IS NOT NULL AND missing_at IS NULL AND resolved_at IS NULL`).get(id, file.id)
  if (body.reply !== null) {
    requireInput(fields(body.reply, ['point_id', 'text']) && text(body.reply.point_id) &&
      body.version === null && body.replies.length === 0 && body.note === null)
    const p = point(body.reply.point_id)
    const words = message(body.reply.text, filter)
    if (!p || !words) conflict('changed_since')
    return [{ kind: 'reply', point_id: p.id, text: words, thread_id: p.thread_id, id: p.id }]
  }
  if (body.review_revision !== file.review_revision) conflict('changed_since', { review_revision: file.review_revision })
  const messages = body.replies.map(({ id, revision }) => {
    const row = db.prepare(`SELECT * FROM google_reply_drafts WHERE id=? AND google_file_id=? AND revision=?
      AND state='draft' AND prepared_version=?`).get(id, file.id, revision, doc.version)
    const p = row && point(row.point_id)
    if (!p || p.thread_id !== row.thread_id) conflict('changed_since')
    const words = message(row.text, filter)
    if (!words) conflict('changed_since')
    return { kind: 'reply', point_id: p.id, text: words, thread_id: p.thread_id, id }
  })
  const note = message(body.note, filter)
  if (note !== null) messages.push({ kind: 'note', point_id: null, text: note, thread_id: null, id: null })
  return messages
}

// Comparing the draft with the Google file is slow for a big one. A tap that
// runs again after rendering takes the answers from its first run.
function comparison(file, doc, filter, feedback, prior) {
  const key = encode([file.id, file.sent_version, file.sent_at, file.review_revision, doc.version])
  if (prior?.key === key) return prior
  const target = outbound(doc.markdown, filter, true)
  let removed
  return { key, touched: feedback.touchesProtected(file, target), get removed() { return removed ??= feedback.removed(file, doc, target) } }
}

function preview(db, owner, doc, file, accountRow, body, filter, feedback, compared) {
  if (body.reply === null) {
    requireInput(positive(body.version) && number(body.review_revision))
    if (body.version !== doc.version) conflict('stale_version', { current_version: doc.version })
  } else if (body.review_revision !== file.review_revision) conflict('changed_since', { review_revision: file.review_revision })
  const outgoing = repliesFor(db, file, doc, body, filter)
  const messages = outgoing.map(({ kind, point_id, text }) => ({ kind, point_id, text }))
  const removed_edits = body.reply !== null ? [] :
    compared?.removed ?? feedback.removed(file, doc, outbound(doc.markdown, filter, true))
  const { id, company, email } = accountRow
  const preview_sha256 = digest([String(owner), file.file_id, id, body.version, body.review_revision, body.replies, messages,
    doc.version, company, email, removed_edits])
  return { outgoing, public: { preview_sha256, account: { id, company, email }, messages, removed_edits } }
}

function history(db, owner, doc, names) {
  const rows = docVersionHistory(db, owner, doc, names)
  const versions = new Map(rows.map(row => [row.version, { ...row, sent: [], agreed: [] }]))
  const sent = db.prepare(`SELECT p.*,f.file_id FROM google_publications p JOIN google_files f ON f.id=p.google_file_id
    WHERE p.owner_id=? AND p.doc_id=? ORDER BY p.sent_at DESC`).all(owner, doc)
  for (const row of sent) {
    if (!versions.has(row.version)) versions.set(row.version, { version: row.version, title: row.title,
      updated_at: row.sent_at, updated_by: row.updated_by, ...(names ? { by_name: null } : {}), sent: [], agreed: [] })
    const version = versions.get(row.version)
    version.updated_by ??= row.updated_by
    version.sent.push({ file_id: row.file_id, at: row.sent_at, to: row.recipient_label })
  }
  for (const row of db.prepare(`SELECT p.version,f.file_id,p.saved_at,p.recipient_label FROM google_agreed_pdfs p
    JOIN google_files f ON f.id=p.google_file_id WHERE p.owner_id=? AND p.doc_id=? ORDER BY p.saved_at DESC`).all(owner, doc)) {
    versions.get(row.version)?.agreed.push({ file_id: row.file_id, at: row.saved_at, to: row.recipient_label,
      pdf_url: `/docs/${encodeURIComponent(doc)}/google/history/${encodeURIComponent(row.file_id)}/pdf` })
  }
  return { versions: [...versions.values()].sort((a, b) => b.version - a.version) }
}

// Why this file can't be marked as agreed yet, apart from feedback the owner
// still has to see. The screens show it; an Agree tap is refused with it.
function agreeBlocked(db, file, doc) {
  if (file.check_error === 'feedback_too_large') return 'feedback_too_large'
  if (changedWhileSending(file)) return 'send_again_first'
  const baseline = parse(file.baseline_json)?.snapshot
  if (!doc || file.sent_version !== doc.version || !baseline ||
      file.checked_structure_sha256 !== baseline.structure_sha256) return 'changed_since'
  if (!file.suggestions_pending) return file.checked_body_sha256 === baseline.body_sha256 ? null : 'changed_since'
  if (file.checked_body_sha256 === baseline.body_sha256) return 'suggestions_pending'
  // The export holds the suggested words, so its hash differs with nothing edited.
  const checked = parse(db.prepare('SELECT snapshot_json FROM google_checks WHERE google_file_id=?').pluck().get(file.id))
  return checked?.body_sha256 === file.checked_body_sha256 && sameContent(baseline, checked) ?
    'suggestions_pending' : 'changed_since'
}

export function makeGoogleHttp(db, google, origins, authOptions, docEdit) {
  if (!google) return null
  const { now, ops, send, wake, notify, feedback, review } = google
  const filter = makeShareFilter(origins)
  const summarize = (before, after) => {
    if (before?.title == null || before.markdown == null) return undefined
    const outward = ({ title, markdown }) => ({ title: outbound(title, filter), markdown: outbound(markdown, filter, true) })
    try { return googleVersionChanges(outward(before), outward(after), filter) ?? undefined }
    catch (error) {
      if (error.body?.error !== 'unsupported_content') throw error
      return undefined
    }
  }
  const project = op => projectOp(op, now())
  const ownerOp = (owner, id) => {
    const op = ops.lookup(id)
    if (!op || op.owner_id !== owner) missing()
    if (op.finished_at != null && op.finished_at <= now() - 7 * DAY) refuse(410, 'expired')
    return op
  }

  async function accounts(owner) {
    const reply = await send({ read: 'accounts', owner_id: String(owner) })
    const data = reply?.data
    if (!fields(reply, ['ok', 'data', 'error']) || reply.ok !== true || reply.error !== null ||
        !fields(data, ['apps', 'accounts', 'unused_files']) || !list(data.apps, app) ||
        !list(data.accounts, account) || !list(data.unused_files, unusedFile) ||
        new Set(data.apps.map(a => a.id)).size !== data.apps.length ||
        new Set(data.accounts.map(a => a.id)).size !== data.accounts.length) refuse(503, 'offline')
    return data
  }

  function replay(owner, request_id, request_hash) {
    if (ops.resolution(owner, request_id)) conflict('request_id_reused')
    const existing = ops.byRequest(owner, request_id)
    if (!existing) return null
    if (existing.request_hash !== request_hash) conflict('request_id_reused')
    return ownerOp(owner, existing.op_id)
  }

  function makeTap(who, docId, suffix, method, body, accountData, callbackSecret, targetAccount, rendered) {
    const owner = who.userId
    const kind = docId ? method === 'DELETE' ? 'stop' : kinds[suffix] :
      method === 'DELETE' ? 'disconnect_account' : 'connect_account'
    const request_hash = digest([kind, docId, targetAccount, body])
    const doc = docId && getDoc(db, owner, docId)
    const file = docId && (kind === 'stop' ? fileOf(db, owner, docId, body.file_id) : getFile(db, owner, docId))
    if (docId && !doc && !(kind === 'stop' && file)) missing()
    const baseVersion = ['create_and_share', 'new_copy', 'send_version', 'agree'].includes(kind)
    const targetsFile = docId && kind !== 'create_and_share' && kind !== 'new_copy'
    const id = body.account_id ?? targetAccount ?? file?.account_id ?? null
    const currentDeviceHash = deviceHash(db, owner, who.deviceId)
    if (!currentDeviceHash || isPanicLocked(db, owner)) missing()
    const prior = replay(owner, body.request_id, request_hash)
    if (prior) {
      const needsCookie = !!callbackSecret && prior.device_id === who.deviceId &&
        prior.device_token_hash === currentDeviceHash && prior.callback_hash && !prior.callback_used_at &&
        (prior.state === 'queued' || prior.state === 'claimed')
      if (needsCookie) ops.patch(prior.op_id, { callback_hash: hash(callbackSecret) })
      return { op: prior, needsCookie }
    }
    if (targetsFile && (!file || file.file_id !== body.file_id)) missing()
    const accountRow = id && getAccount(db, owner, id)
    if (id && !accountRow) missing()
    const meta = { kind, owner_id: owner, device_id: who.deviceId, device_token_hash: currentDeviceHash,
      request_id: body.request_id, request_hash, doc_id: docId, doc_version: baseVersion ? body.version : kind === 'reply' ? doc.version : null,
      account_id: id, file_id: targetsFile ? file.file_id : null, format: docId ? 'doc' : null }
    if (!google.available()) refuse(503, 'offline')
    if (kind === 'connect_account') ops.supersedeConnect(owner)
    if (ops.busy(owner, meta)) conflict('busy')
    if (baseVersion && body.version !== doc.version) conflict('stale_version', { current_version: doc.version })
    if (docId && accountRow?.state !== 'connected') conflict('sign_in_expired')
    if (targetsFile && kind !== 'stop' && file.state !== 'active') conflict('stop_first')
    const expected = parse(file?.checked_stamp_json)
    const expected_access = parse(file?.checked_access_json)
    const managed_ids = parse(file?.managed_permission_ids_json)
    const receipt = () => ({ review_revision: body.review_revision, shown_revision: file.shown_revision, stamp: expected })
    let args, outgoing, source, payload, compared
    switch (kind) {
      case 'connect_account': {
        const chosenApp = body.app_id ?? (accountData?.apps.length === 1 ? accountData.apps[0].id : null)
        requireInput(accountData?.apps.some(a => a.id === chosenApp))
        if (accountRow && accountRow.app_id !== chosenApp) conflict('wrong_company')
        args = { app_id: chosenApp, return_id: randomUUID() }
        break
      }
      case 'disconnect_account':
        if (accountRow.state === 'disconnected') missing()
        args = {}
        break
      case 'create_and_share':
      case 'new_copy':
        if (!id || body.format !== 'doc') requireInput(false)
        if (kind === 'create_and_share' && file) conflict('already_shared')
        if (kind === 'new_copy' && (!file || file.file_id !== body.previous_file_id || file.state === 'active')) conflict('stop_first')
        args = { ...(kind === 'new_copy' ? { previous_file_id: file.file_id } : {}), ...desired(body, filter) }
        if (body.ask_id != null) review.verifyAsk(owner, docId, id, body.ask_id, args.people)
        source = contentSource(doc, file, filter, kind)
        break
      case 'set_access':
        requireInput(fields(body.shown, ['people', 'anyone']) && optional(body.shown.anyone, text) &&
          list(body.shown.people, p => fields(p, ['email', 'role']) && email(p.email) && text(p.role)))
        if (!sameAccess(body.shown, file)) conflict('changed_since')
        if (!expected || file.check_error && file.check_error !== 'access_removed') conflict('changed_since')
        args = { expected, expected_access, managed_ids: managed_ids.filter(id => expected_access.some(g => g.id === id)),
          ...desired(body, filter) }
        break
      case 'stop':
        if (file.state === 'stopped' || file.id !== getFile(db, owner, docId)?.id &&
            !olderFiles(db, owner, docId).some(f => f.id === file.id)) conflict('invalid_state')
        args = { managed_ids }
        break
      case 'agree': {
        const blocked = agreeBlocked(db, file, doc)
        if (blocked && blocked !== 'changed_since' && blocked !== 'suggestions_pending') conflict(blocked)
        if (blocked === 'changed_since' || !seen(file, body.review_revision)) {
          conflict('changed_since', { review_revision: file.review_revision })
        }
        if (blocked) conflict(blocked)
        const baseline = parse(file.baseline_json).snapshot
        args = { expected, expected_access, seen: receipt(), expected_body_sha256: baseline.body_sha256,
          expected_structure_sha256: baseline.structure_sha256, managed_ids, view_only: body.view_only }
        break
      }
      case 'send_version': {
        requireInput(validReplies(body.replies))
        message(body.note, filter)
        if (!seen(file, body.review_revision)) {
          const tapError = { error: file.check_error === 'feedback_too_large' ? 'feedback_too_large' : 'changed_since', review_revision: file.review_revision }
          const rejected = ops.insert({ ...meta, tap_error_json: encode(tapError) })
          ops.finish(rejected, 'failed', tapError.error)
          return { op: ops.lookup(rejected.op_id) }
        }
        compared = comparison(file, doc, filter, feedback, rendered?.compared)
        if (compared.touched) conflict('unsafe_update')
        const checked = preview(db, owner, doc, file, accountRow, { ...body, reply: null }, filter, feedback, compared)
        if (checked.public.preview_sha256 !== body.preview_sha256) conflict('changed_since')
        if (file.baseline_json === null) conflict('changed_since')
        args = { expected, expected_access, seen: receipt(), baseline_sha256: baselineHash(file) }
        source = contentSource(doc, file, filter, kind)
        outgoing = checked.outgoing
        break
      }
      case 'reply': {
        if (!expected || file.check_error) conflict('changed_since')
        const checked = preview(db, owner, doc, file, accountRow, { version: null, review_revision: file.review_revision,
          replies: [], note: null, reply: { point_id: body.point_id, text: body.text } }, filter, feedback)
        if (checked.public.preview_sha256 !== body.preview_sha256) conflict('changed_since')
        const { id: replyId, thread_id, text: words } = checked.outgoing[0]
        args = { expected, reply: { id: replyId, thread_id, text: words } }
        break
      }
    }
    if (source) {
      if (!rendered) return { source, compared }
      if (rendered.inputHash !== digest(source)) conflict('changed_since')
      payload = { ...rendered.payload, updated_by: doc.updated_by }
      if (kind === 'send_version') {
        const { before, after } = JSON.parse(payload.payload_bytes)
        if (unsafeSend(before.html, after.html)) conflict('unsafe_update')
      }
    }
    const op = ops.insert({ ...meta, ...payload, intent_json: encode(args),
      ...(callbackSecret && { callback_hash: hash(callbackSecret) }) })
    let after_op_id = op.op_id
    for (const outgoingReply of outgoing ?? []) {
      const op_id = randomUUID()
      const { id: replyId, thread_id, text: words } = outgoingReply
      after_op_id = ops.insert({ ...meta, op_id, request_id: randomUUID(), after_op_id, kind: 'reply',
        intent_json: encode({ expected: null, reply: { id: replyId ?? op_id, thread_id, text: words } }) }).op_id
    }
    return { op, needsCookie: !!callbackSecret }
  }

  const queue = db.transaction(makeTap).immediate
  return {
    async callback(req, res, url, bearer) {
      googleHeaders(res)
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      if (req.method !== 'GET') return json(res, 404, { error: 'not_found' })
      const bad = () => json(res, 400, { error: 'sign_in_expired' })
      const secret = req.headers.cookie?.split(/;\s*/).find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1)
      if (!secret || !/^[a-f0-9]{64}$/.test(secret)) return bad()
      const row = db.prepare("SELECT * FROM google_ops WHERE callback_hash=? AND state='claimed' AND kind='connect_account'").get(hash(secret))
      const result = parse(row?.result_json)
      const state = url.searchParams.get('state')
      const code = url.searchParams.get('code')
      const who = bearer && authToken(db, bearer, authOptions())
      // Someone sharing is off for has no callback, signed in here or not.
      if (row && !googleShareCovers(db, row.owner_id) || who && !googleShareCovers(db, who.userId)) {
        return json(res, 404, { error: 'not_found' })
      }
      if (!row || row.callback_used_at != null || result?.state !== 'awaiting_oauth' || result.data.expires_at <= now() ||
          !text(state, 2048) || url.searchParams.getAll('state').length !== 1 ||
          oauthUrl(result.data.authorize_url)?.searchParams.get('state') !== state ||
          (bearer && (!who || who.kind !== 'client' || who.deviceId !== row.device_id || who.userId !== row.owner_id)) ||
          deviceHash(db, row.owner_id, row.device_id) !== row.device_token_hash || isPanicLocked(db, row.owner_id)) return bad()
      const denied = url.searchParams.get('error') === 'access_denied' && !code
      if (!denied && (!text(code, 4096) || url.searchParams.getAll('code').length !== 1)) return bad()
      ops.patch(row.op_id, { callback_used_at: now() })
      if (denied) ops.finish(row, 'failed', 'sign_in_expired')
      else {
        const answer = await send({ oauth_callback: { op_id: row.op_id, owner_id: String(row.owner_id), state, code } })
        if (!fields(answer, ['accepted']) || answer.accepted !== true) {
          const latest = ops.lookup(row.op_id)
          if (latest?.state === 'claimed' && parse(latest.result_json)?.state === 'awaiting_oauth') {
            ops.parkCallback(latest)
            notify(row.owner_id, null)
          }
          return bad()
        }
      }
      res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`)
      res.writeHead(303, { Location: `/?google_return=${encodeURIComponent(parse(row.intent_json).return_id)}` }).end()
    },
    async handle(req, res, url, who, rejectEarly) {
      googleHeaders(res)
      const fail = (status, error) => rejectEarly(req, res, status, { error })
      const { pathname: path } = url
      const { method } = req
      const agent = matchGoogleAgent(path)
      if (agent) {
        if (who.kind !== 'agent') return fail(404, 'not_found')
        const convo = decode(agent[1]), doc = decode(agent[2])
        if (method === 'GET' && agent[3] === 'feedback') {
          return json(res, 200, review.agentRead(who, convo, doc, url.searchParams.get('cursor')))
        }
        if (method !== 'POST' || agent[3] === 'feedback') return fail(404, 'not_found')
        const body = await readBody(req, { maxBytes: 64 * 1024 })
        recheckCaller(req)
        return agent[4] ? json(res, 200, review.prepare(who, convo, doc, decode(agent[4]), body)) :
          json(res, 202, review.ask(who, convo, doc, body))
      }
      if (path === '/docs/google-feedback-cards') {
        if (method !== 'GET' || who.kind !== 'client') return fail(404, 'not_found')
        feedback.sweep()
        return json(res, 200, review.cards(who.userId, url.searchParams.get('cursor')))
      }
      const document = matchGoogleDocument(path)
      const operation = path.match(/^\/google\/ops\/([^/]+)(\/resolve)?$/)
      const disconnect = path.match(/^\/google\/accounts\/([^/]+)$/)
      const connect = path === '/google/accounts/connect' && method === 'POST'
      const pdf = document?.pdf
      const docId = document ? decode(document.doc) : null
      const owner = who.userId
      const suffix = document?.suffix ?? ''
      if (!(document && (pdf ? method === 'GET' : methods[suffix]?.includes(method))) &&
          !(operation && method === (operation[2] ? 'POST' : 'GET')) &&
          !(disconnect && method === 'DELETE') && !connect && !(path === '/google/accounts' && method === 'GET')) return fail(404, 'not_found')
      if (who.kind !== 'client') return fail(method === 'GET' ? 404 : 403, method === 'GET' ? 'not_found' : 'forbidden')
      ops.sweep()
      if (method === 'GET') {
        if (operation) return json(res, 200, { op: project(ownerOp(owner, decode(operation[1]))) })
        if (!document) {
          // An account that changed during the read keeps its stored row.
          const stored = db.prepare('SELECT * FROM google_accounts WHERE owner_id=? AND account_id=?')
          const before = new Map(db.prepare('SELECT * FROM google_accounts WHERE owner_id=?').all(owner)
            .map(row => [row.account_id, encode(row)]))
          const data = await accounts(owner)
          recheckCaller(req)
          const current = db.transaction(() => data.accounts.map(a => {
            const row = stored.get(owner, a.id)
            if ((encode(row) ?? undefined) === before.get(a.id) && (!row || row.app_id === a.app_id) &&
                !ops.busy(owner, { kind: 'connect_account', account_id: a.id })) {
              db.prepare(`INSERT INTO google_accounts(owner_id,account_id,email,company,state,app_id,updated_at)
                VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id,account_id) DO UPDATE SET email=excluded.email,company=excluded.company,
                state=excluded.state,updated_at=excluded.updated_at`).run(owner, a.id, a.email, a.company, a.state, a.app_id, now())
            }
            return getAccount(db, owner, a.id) ?? a
          })).immediate()
          return json(res, 200, { apps: data.apps, accounts: current.filter(a => a.state !== 'disconnected'),
            unused_files: data.unused_files.map(f => ({ link: f.link })) })
        }
        if (suffix === '/feedback') {
          const payload = await review.get(who, docId, url.searchParams.get('file_id'), summarize)
          recheckCaller(req)
          return json(res, 200, payload)
        }
        if (!suffix) {
          await feedback.refresh(owner, docId)
          recheckCaller(req)
        }
        const doc = getDoc(db, owner, docId)
        const file = getFile(db, owner, docId)
        const older = suffix ? [] : olderFiles(db, owner, docId)
        if (!doc && (!file || hasDoc(db, owner, docId) || suffix || file.state === 'stopped' && !older.length)) missing()
        if (pdf) {
          const bytes = db.prepare(`SELECT p.pdf_bytes FROM google_agreed_pdfs p JOIN google_files f ON f.id=p.google_file_id
            WHERE p.owner_id=? AND p.doc_id=? AND f.file_id=?`).pluck().get(owner, docId, decode(pdf))
          if (!bytes) missing()
          res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="agreed.pdf"' })
          return res.end(bytes)
        }
        if (suffix === '/history') return json(res, 200, history(db, owner, docId, docEdit))
        const state = db.prepare('SELECT new_round_at FROM google_doc_state WHERE owner_id=? AND doc_id=?').get(owner, docId)
        const op = db.prepare(`SELECT * FROM google_ops WHERE owner_id=? AND doc_id=? AND state IN ('queued','claimed')
          ORDER BY (kind='stop') DESC,rowid LIMIT 1`).get(owner, docId)
        const counts = { comments: 0, suggestions: 0, edits: 0 }, unseen = { ...counts }
        if (file) for (const { kind, count, fresh } of db.prepare(`SELECT kind,count(*) AS count,sum(shown_at IS NULL) AS fresh
          FROM google_feedback WHERE google_file_id=? AND missing_at IS NULL AND resolved_at IS NULL AND state IN ('new','seen')
          GROUP BY kind`).all(file.id)) {
          counts[kind + 's'] = count
          unseen[kind + 's'] = fresh
        }
        const shown = f => ({ file_id: f.file_id, link: f.link, account: getAccount(db, owner, f.account_id),
          people: parse(f.people_json), anyone: f.anyone, state: f.state, copied_version: f.sent_version,
          agreed_version: f.agreed_at ? f.sent_version : null })
        return json(res, 200, { version: doc?.version ?? null, formats: ['doc'], older_files: older.map(shown), file: file ? {
          ...shown(file), format: file.format,
          external_access: parse(file.checked_access_json).filter(g =>
            g.role !== 'owner' && (g.inherited || g.type !== 'anyone' && !parse(file.managed_permission_ids_json).includes(g.id))),
        } : null, review_revision: file?.review_revision ?? null, shown_revision: file?.shown_revision ?? null,
        counts, unseen, agree_blocked: file?.state === 'active' ? agreeBlocked(db, file, doc) : null, checked_at: file?.checked_at ?? null, check_error: file?.check_error ?? null,
        changed_while_sending: changedWhileSending(file), new_round: !!state?.new_round_at, op: project(op) })
      }
      const body = await readBody(req, { maxBytes: 64 * 1024 })
      recheckCaller(req)
      if (operation) {
        requireInput(fields(body, ['request_id', 'outcome']) && text(body.request_id) && text(body.outcome))
        const id = decode(operation[1])
        ownerOp(owner, id)
        const op = ops.resolve(owner, id, body.request_id, body.outcome)
        wake()
        notify(owner, op.doc_id)
        return json(res, 200, { op: project(op) })
      }
      if (suffix.startsWith('/feedback/') || suffix === '/drafts') {
        const action = suffix === '/drafts' ? 'draft' : suffix.slice('/feedback/'.length)
        return json(res, action === 'review' ? 202 : 200,
          review.mutate(who, docId, action, document.point ? decode(document.point) : null, body))
      }
      if (suffix === '/outward-preview') {
        requireInput(fields(body, [...sendKeys, 'reply']) && text(body.file_id))
        await feedback.refresh(owner, docId)
        recheckCaller(req)
        const doc = getDoc(db, owner, docId)
        const file = getFile(db, owner, docId)
        if (!doc || file?.file_id !== body.file_id || file.state !== 'active') missing()
        if (file.check_error) conflict(file.check_error)
        const a = getAccount(db, owner, file.account_id)
        if (a?.state !== 'connected') conflict('sign_in_expired')
        const answer = preview(db, owner, doc, file, a, body, filter, feedback).public
        if (body.reply === null) answer.changes = summarize({ title: file.sent_title, markdown: file.sent_markdown }, doc)
        return json(res, 200, answer)
      }
      if (suffix === '/new-draft') {
        requireInput(fields(body, ['mutation_key', 'file_id', 'base_version']) && text(body.mutation_key) &&
          text(body.file_id) && positive(body.base_version))
        const out = db.transaction(() => {
          const doc = getDoc(db, owner, docId)
          const file = getFile(db, owner, docId)
          if (!doc || file?.file_id !== body.file_id) missing()
          const requestHash = digest([docId, body])
          const previous = db.prepare(`SELECT request_hash,result FROM google_local_actions
            WHERE owner_id=? AND device_id=? AND mutation_key=?`).get(owner, who.deviceId, body.mutation_key)
          if (previous) {
            if (previous.request_hash !== requestHash) conflict('mutation_key_reused')
            return parse(previous.result)
          }
          if (body.base_version !== doc.version) conflict('stale_version', { current_version: doc.version })
          if (file.state === 'active') conflict('stop_first')
          if (ops.busy(owner, { kind: 'new_copy', doc_id: docId, account_id: file.account_id, file_id: file.file_id })) conflict('busy')
          const result = { new_round: true }
          db.prepare('UPDATE google_doc_state SET new_round_at=? WHERE owner_id=? AND doc_id=?').run(now(), owner, docId)
          db.prepare('INSERT INTO google_local_actions VALUES(?,?,?,?,?,?,?,?)')
            .run(owner, who.deviceId, body.mutation_key, docId, 'new_draft', requestHash, encode(result), now())
          return result
        }).immediate()
        notify(owner, docId)
        return json(res, 200, out)
      }
      const targetAccount = disconnect && !connect ? decode(disconnect[1]) : null
      const accountOrStop = !docId || method === 'DELETE'
      const required = accountOrStop ? (docId ? ['file_id'] : []) : {
        '': ['version', 'account_id', 'format', ...accessKeys],
        '/access': ['file_id', 'shown', ...accessKeys], '/copy': ['version', 'mode', 'previous_file_id', 'account_id', 'format', ...accessKeys],
        '/send': [...sendKeys, 'preview_sha256'], '/reply': ['file_id', 'point_id', 'text', 'preview_sha256'],
        '/agree': ['file_id', 'version', 'review_revision', 'view_only'],
      }[suffix]
      requireInput(fields(body, ['request_id', ...required], connect ? ['account_id', 'app_id'] : docId && method === 'POST' && !suffix ? ['ask_id'] : []) &&
        text(body.request_id) && ['account_id', 'app_id', 'file_id', 'point_id', 'previous_file_id', 'ask_id']
          .every(key => !Object.hasOwn(body, key) || text(body[key])) &&
        (!Object.hasOwn(body, 'version') || positive(body.version)) && (!Object.hasOwn(body, 'review_revision') || number(body.review_revision)) &&
        (!Object.hasOwn(body, 'preview_sha256') || hex(body.preview_sha256)) && (suffix !== '/copy' || body.mode === 'new') &&
        (suffix !== '/agree' || bool(body.view_only)))
      if (['/send', '/agree'].includes(suffix) && !ops.byRequest(owner, body.request_id)) {
        const file = getFile(db, owner, docId)
        if (file?.file_id === body.file_id) await feedback.refresh(owner, docId)
      }
      const priorConnect = connect && ops.byRequest(owner, body.request_id)
      const accountData = connect && !priorConnect ? await accounts(owner) : null
      const callbackSecret = connect ? randomBytes(32).toString('hex') : null
      recheckCaller(req)
      let result = queue(who, docId, suffix, method, body, accountData, callbackSecret, targetAccount)
      if (result.source) {
        const rendered = { ...await renderContent(result.source, filter), compared: result.compared }
        recheckCaller(req)
        result = queue(who, docId, suffix, method, body, accountData, callbackSecret, targetAccount, rendered)
      }
      const { op, needsCookie } = result
      if (needsCookie && callbackSecret) {
        res.setHeader('Set-Cookie', `${cookieName}=${callbackSecret}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${TTL * 2 / 1000}`)
      }
      wake()
      notify(owner, docId)
      const tapError = parse(op.tap_error_json)
      return tapError ? json(res, 409, { ...tapError, op: project(op) }) :
        json(res, 202, suffix === '/send' ? { ops: ops.chain(op.op_id).map(project) } : { op: project(op) })
    },
  }
}
