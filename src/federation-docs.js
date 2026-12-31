import { contactRow, getContactRaw, isLiveRemote, remoteContactRaw } from './contacts.js'
import {
  authorized, docRateLimited, editNotAllowed, editTooLong, editUnsupported, incomingAgentDoc, incomingSummary, incomingView, INCOMING,
  invalidEditMarkdown, mutateThread, saveRecipientEdit, SHOWN_MAX, THREADS, ENTRIES, TEXT, QUOTE, VIEW,
  validEditFields, WRITES_PER_MIN,
} from './docs-share-http.js'
import { publishDocChange } from './docs-http.js'
import { MARKDOWN_MAX, TITLE_MAX } from './docs.js'
import { markCardSeen, publishDocShareCard, saveRemoteDocCard } from './docs-share-cards.js'
import { fileArrivalCard, outsideTitle, publishArrivalCard } from './docs-share-arrivals.js'
import { makeShareFilter, PRIVATE_ADDRESS } from './docs-share-markdown.js'
import { checkShare, endDocShare, endInboxShare } from './docs-share-state.js'
import { importPublicKey, newOpId, signEnvelope } from './federation-envelope.js'
import { isIJsonString } from './federation-json.js'
import { journalAllowed } from './federation-identity.js'
import { RECEIPT_TTL_MS } from './federation-inbound.js'
import { enqueue } from './federation-outbox.js'
import { isPanicLocked } from './panic.js'
import { chatServices } from './people-chat-services.js'

const FEATURE = 'docs_share_v1'
const EDIT_FEATURE = 'docs_edit_v1'
const MAX_ANSWER = 512 * 1024
const MAX_SUMMARY = 16 * 1024
const LIST_READS_PER_PEER = 6
const agentMode = mode => mode === 'agent_summary' || mode === 'agent_full'
const summaryMode = mode => mode === 'summary' || mode === 'agent_summary'
const answerLimit = mode => summaryMode(mode) || mode === 'card' ? MAX_SUMMARY : MAX_ANSWER
const REF = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const OFFER = 'doc.offer'
const CHANGED = 'doc.changed'
const END = 'doc.end'
const READ = 'doc.read'
const WRITE = 'doc.write'
const EDIT = 'doc.edit'
const missing = { status: 404, body: { error: 'not_found' } }
const badRequest = { status: 400, body: { error: 'bad_request' } }
const unsupported = { status: 409, body: { error: 'peer_unsupported', message: "Their journal can't share documents yet" } }
const unavailable = { status: 503, body: { error: 'peer_unreachable', message: "Their journal can't be reached right now" } }
const directReply = ({ status, body, ended }) => status < 400
  ? { status: 200, body: { ok: true, result: { status, body } } }
  : { status, body: ended ? { error: 'share_ended' } : body }
const fail = code => { throw new Error(code) }
const integer = n => Number.isSafeInteger(n) && n > 0
const ref = value => typeof value === 'string' && REF.test(value)
const split = address => [address.slice(0, address.indexOf('@')), address.slice(address.indexOf('@') + 1)]
const subject = id => 'doc:' + id

const nonnegative = n => Number.isSafeInteger(n) && n >= 0
const text = (value, limit) => typeof value === 'string' && value.length <= limit && value.isWellFormed()
const role = value => value === 'owner' || value === 'recipient'

function commentAnswer(value) {
  const { id, author, mine, text: body, created_at } = value ?? {}
  if (!ref(id) || !role(author) || typeof mine !== 'boolean' || !integer(created_at) ||
      (body !== null && !text(body, TEXT))) return null
  return { id, author, mine, text: body, created_at }
}

function threadAnswer(value, shareId) {
  const { id, share_id, state, revision, author, created_at, anchor, comments } = value ?? {}
  if (!ref(id) || share_id !== shareId || (state !== 'open' && state !== 'resolved') ||
      !integer(revision) || !role(author) || !integer(created_at) ||
      !text(anchor?.quote, QUOTE) || !integer(anchor.occurrence) || !integer(anchor.occurrences) ||
      anchor.occurrence > anchor.occurrences || !Array.isArray(comments) || comments.length > ENTRIES) return null
  const entries = comments.map(commentAnswer)
  if (entries.includes(null)) return null
  return { id, share_id, state, revision, author, created_at,
    anchor: { quote: anchor.quote, occurrence: anchor.occurrence, occurrences: anchor.occurrences }, comments: entries }
}

function readAnswer(value, mode, id, live, editEnabled) {
  const { share_id, revision, title, version, updated_at, markdown, threads, thread_id, alert_revision } = value ?? {}
  // Each replacement accounts for at least one original character. Allow
  // redaction to expand valid text while bounding unredacted input.
  if (share_id !== id || !integer(revision) || revision < live.revision || !integer(version) || !integer(updated_at) ||
      !text(title, TITLE_MAX * PRIVATE_ADDRESS.length) || !title.trim() || /[\x00-\x1f\x7f]/.test(title) ||
      [...title.replaceAll(PRIVATE_ADDRESS, 'x')].length > TITLE_MAX) return null
  const summary = { share_id, revision, title, version, updated_at, owner_label: contactRow(live.contact).address }
  const editing = editEnabled && mode !== 'card'
  if (editing) {
    if (value.role === undefined) summary.role = 'comment'
    else {
      if (!['comment', 'edit'].includes(value.role) ||
          !['owner', 'owner_agent', 'you', 'your_agent', 'other'].includes(value.last_by)) return null
      summary.role = value.role
      summary.last_by = value.last_by
    }
  }
  if (agentMode(mode) && (!editing || value.role === undefined)) return null
  if (mode === 'agent_full') {
    if (!text(value.base, 128) || !value.base ||
        typeof value.editable !== 'boolean' || (value.editable && summary.role !== 'edit')) return null
    summary.base = value.base
    summary.editable = value.editable
  }
  if (summaryMode(mode)) return summary
  if (mode === 'card') {
    if ((thread_id !== null && !ref(thread_id)) || !nonnegative(alert_revision) || alert_revision > revision ||
        (thread_id === null) !== (alert_revision === 0)) return null
    return { ...summary, thread_id, alert_revision }
  }
  if (!text(markdown, MAX_ANSWER) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(markdown) ||
      Buffer.byteLength(markdown.replaceAll(PRIVATE_ADDRESS, 'x')) > MARKDOWN_MAX) return null
  if (agentMode(mode)) return { ...summary, markdown }
  if (!Array.isArray(threads) || threads.length > THREADS) return null
  const copies = threads.map(thread => threadAnswer(thread, id))
  if (copies.includes(null)) return null
  if (editing) {
    if (summary.role === 'edit') {
      if (typeof value.editable !== 'boolean' || !text(value.base, 128) || !value.base) return null
      summary.editable = value.editable
      summary.base = value.base
      if (value.joins_saves === true) summary.joins_saves = true
    } else summary.editable = false
  }
  return { ...summary, markdown, threads: copies }
}

function writeAnswer(value, request) {
  const { thread_id, comment_id, revision } = value ?? {}
  if (!ref(thread_id) || (request.threadId && request.threadId !== thread_id) || !integer(revision)) return null
  if (request.method !== 'POST') return { thread_id, revision }
  return ref(comment_id) ? { thread_id, comment_id, revision } : null
}

function editAnswer(value) {
  const { version, revision } = value ?? {}
  return integer(version) && integer(revision) ? { version, revision } : null
}

const WRITE_LIMITS = new Map([
  ['comment_too_long', TEXT], ['quote_too_long', QUOTE], ['comment_rate', WRITES_PER_MIN],
  ['thread_limit', THREADS], ['comment_limit', ENTRIES], ['thread_view_limit', VIEW],
])

const editErrors = new Map([
  ['private_address', 400], ['hidden_characters', 400], ['edit_not_allowed', 403],
  ['mutation_key_reused', 409], ['not_editable', 409],
])

function directError({ status, body }, { mode, method, by }) {
  const error = body?.error
  if (status === 429 && error === 'rate_limited') {
    return method === 'PUT' ? { status, body: { error } } : docRateLimited
  }
  if (status === 423 && error === 'share_paused') return { status, body: { error } }
  if (mode) {
    if (agentMode(mode)) {
      // Older peers reject unknown read modes or use not_found when editing is off.
      if ((status === 409 && error === 'peer_unsupported') || (status === 400 && error === 'malformed') ||
          (status === 404 && error === 'not_found')) return editUnsupported
      if (status === 503 && error === 'feature_off') return missing
    }
    return status === 413 && error === 'answer_too_large' ? { status, body: { error, limit: answerLimit(mode) } } : unavailable
  }
  if (method === 'PUT') {
    if (status === 400 && error === 'unknown_op') return by === 'agent' ? editUnsupported : editNotAllowed
    if (status === 400 && error === 'invalid_document') return invalidEditMarkdown
    if (editErrors.get(error) === status) return { status, body: { error } }
    if (status === 409 && error === 'locked_text' && Array.isArray(body.locked_lines) &&
        body.locked_lines.length <= 2000 && body.locked_lines.every(integer)) {
      return { status, body: { error, locked_lines: body.locked_lines } }
    }
    if (status === 413 && error === 'markdown_too_large' && [MARKDOWN_MAX, SHOWN_MAX].includes(body.limit)) {
      return editTooLong(body.limit)
    }
  }
  if (status === 400 && ['bad_request', 'malformed'].includes(error)) return badRequest
  if (status === 404 && error === 'not_found') return missing
  if ((method === 'POST' || method === 'PUT') && status === 409 &&
      error === 'stale_version' && integer(body.current_version)) {
    return { status, body: { error, current_version: body.current_version } }
  }
  if (method === 'POST' && status === 409 && error === 'mutation_key_reused') return { status, body: { error } }
  if (method === 'POST' && status === 413 && WRITE_LIMITS.has(error) && WRITE_LIMITS.get(error) === body.limit) {
    return { status, body: { error, limit: body.limit } }
  }
  return unavailable
}

// Outbound notices contain only opaque IDs, sequence numbers and timestamps.
// Content travels in direct requests/answers and never enters the outbox.
export function makeDocFederation(ctx, { federation, client, enabled, editEnabled, origins }) {
  const { db } = ctx
  const filter = makeShareFilter(origins)
  const userByName = db.prepare('SELECT id FROM users WHERE name=?').pluck()
  const nameByUser = db.prepare('SELECT name FROM users WHERE id=?').pluck()
  const ownerShare = db.prepare('SELECT * FROM doc_shares WHERE id=?')
  const inboxEntry = db.prepare('SELECT * FROM doc_share_inbox WHERE user_id=? AND id=?')
  const peerRow = db.prepare("SELECT * FROM fed_peers WHERE host=? AND state='active'")
  const latestAlert = db.prepare(`SELECT thread_id, result_revision FROM doc_comments
    WHERE share_id=? AND author_id=? AND text IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
  const effects = new WeakMap()
  const listPages = new WeakMap()
  const listPeers = new Map()
  let outbox
  let kickPending = false

  function entry(userId, id) { return inboxEntry.get(userId, id) }
  function current(userId, id) {
    const row = entry(userId, id)
    if (!row || row.ended_at !== null) return null
    const contact = getContactRaw(db, userId, row.contact_id)
    if (isLiveRemote(db, contact) && journalAllowed(federation, contact.peer_journal)) return { ...row, contact }
    endInboxShare(db, row)
    return null
  }

  async function probe(contact, recheck = () => {}, { ending = false, editing = false } = {}) {
    const unsupportedFeature = editing ? editUnsupported : unsupported
    const { peer_journal: host, peer_journal_key: key } = contact
    if (!journalAllowed(federation, host)) return { key, error: missing }
    let identity
    try {
      identity = await client.fetchWellKnown(host)
    } catch (error) {
      // A server without well-known support also cannot share documents.
      return { key, error: error.message === 'bad_well_known' && error.why === 'status 404' ? unsupportedFeature : unavailable }
    }
    recheck()
    const now = getContactRaw(db, contact.user_id, contact.id)
    if (now?.peer_journal_key !== key || peerRow.get(host)?.key_pub !== key || (!ending && !isLiveRemote(db, now))) {
      return { key, error: missing }
    }
    if (identity.journal !== host) return { key, error: unavailable }
    if (identity.pub !== key) return { key, error: unavailable }
    const supported = Array.isArray(identity.features) && identity.features.includes(FEATURE)
    const canEdit = supported && identity.features.includes(EDIT_FEATURE)
    return { key, ...(ending || (editing ? canEdit : supported) ? {} : { error: unsupportedFeature }) }
  }

  function sendNotice(share, contact, op, extra = {}) {
    const from = `${nameByUser.get(share.owner_id)}@${federation.host}`
    const to = `${contact.peer_user}@${contact.peer_journal}`
    const ended = op === END
    return enqueue(db, { userId: share.owner_id, from, to, op,
      subject: subject(share.id), urgent: ended, cancelSubject: ended,
      body: { share_id: share.id, revision: share.revision, ...extra }, meta: { key: share.remote_key } })
  }

  function queueOffer(share, contact, inChat) {
    sendNotice(share, contact, OFFER, { created_at: share.created_at, ...(inChat ? { in_chat: true } : {}) })
  }

  function queueNotice(share) {
    const contact = getContactRaw(db, share.owner_id, share.contact_id)
    if (!contact || contact.peer_journal_key !== share.remote_key ||
        peerRow.get(contact.peer_journal)?.key_pub !== share.remote_key) return true
    if (share.ended_at !== null) {
      if (share.remote_sent) sendNotice(share, contact, END)
      else db.prepare(`UPDATE fed_outbox SET state='cancelled', ended_at=?
        WHERE peer_host=? AND subject=? AND state IN ('queued','dead')`)
        .run(Date.now(), contact.peer_journal, subject(share.id))
      return true
    }
    if (!enabled) return false
    if (share.revision === 1) return true
    const alert_revision = latestAlert.get(share.id, share.owner_id)?.result_revision ?? 0
    const body = { share_id: share.id, revision: share.revision, alert_revision }
    // A row is frozen before preflight, including across restart or resend.
    const updated = db.prepare(`UPDATE fed_outbox SET body=?
      WHERE peer_host=? AND subject=? AND op=? AND state='queued' AND json_extract(meta,'$.frozen') IS NULL`)
      .run(JSON.stringify(body), contact.peer_journal, subject(share.id), CHANGED)
    if (updated.changes) return true
    try {
      sendNotice(share, contact, CHANGED, { alert_revision })
      return true
    } catch (error) {
      if (error.message !== 'outbox_full') throw error
      return false
    }
  }

  function party(envelope, peer, ending = false) {
    const userId = userByName.get(split(envelope.to)[0])
    const [name, host] = split(envelope.from)
    const contact = remoteContactRaw(db, userId, name, host)
    if (!contact || contact.peer_journal_key !== peer.key_pub || (!ending && !isLiveRemote(db, contact))) fail('not_contact')
    return contact
  }

  function applyNotice({ envelope, peer, now }) {
    const { body, op } = envelope
    const ending = op === END
    const contact = party(envelope, peer, ending)
    if (!ref(body?.share_id) || !integer(body.revision)) fail('malformed')
    const { share_id: id, revision } = body
    if (op !== CHANGED && ownerShare.get(id)) fail('share_id_conflict')
    const prior = entry(contact.user_id, id)
    if (prior && prior.contact_id !== contact.id) fail('not_contact')
    if (prior?.ended_at != null) return { ended: true }
    if (ending) {
      if (prior) {
        db.prepare(`UPDATE doc_share_inbox SET ended_at=?,revision=MAX(revision+1,?),notice_pending=1
          WHERE user_id=? AND id=?`).run(now, revision, contact.user_id, id)
      } else {
        db.prepare(`INSERT INTO doc_share_inbox(id,contact_id,user_id,revision,ended_at)
          VALUES(?,?,?,?,?)`).run(id, contact.id, contact.user_id, revision, now)
      }
      return { ended: true }
    }
    if (!enabled) fail('feature_off')
    if (op === OFFER) {
      if (revision !== 1 || !integer(body.created_at) || body.created_at > now + 300_000 ||
          body.created_at <= now - RECEIPT_TTL_MS) fail('offer_expired')
      if (!prior) {
        const count = db.prepare(`SELECT
          (SELECT count(*) FROM doc_shares WHERE recipient_id=? AND ended_at IS NULL) +
          (SELECT count(*) FROM doc_share_inbox WHERE user_id=? AND ended_at IS NULL)`).pluck()
        if (count.get(contact.user_id, contact.user_id) >= INCOMING) fail('inbox_full')
        db.prepare('INSERT INTO doc_share_inbox(id,contact_id,user_id,revision,announce) VALUES(?,?,?,?,?)')
          .run(id, contact.id, contact.user_id, revision, body.in_chat === true ? 0 : 1)
      }
    } else {
      const alert = body.alert_revision
      if (!Number.isSafeInteger(alert) || alert < 0 || alert > revision) fail('malformed')
      if (!prior) return { ended: true }
      if (revision <= prior.revision) return { active: true }
      const updated = db.prepare(`UPDATE doc_share_inbox SET revision=?,alert_revision=MAX(alert_revision,?),notice_pending=1
        WHERE user_id=? AND id=? RETURNING *`).get(revision, alert, contact.user_id, id)
      if (alert > prior.alert_revision) effects.set(envelope, saveRemoteDocCard(db, updated, now))
      else if (!alert) {
        const card = db.prepare('SELECT item_id FROM doc_share_cards WHERE user_id=? AND remote_share_id=?').get(contact.user_id, id)
        if (card) markCardSeen(db, card.item_id, revision, now)
      }
    }
    return { active: true }
  }

  function authorizeDirect(envelope, peer, summary = false) {
    const contact = party(envelope, peer)
    const id = envelope.body?.share_id
    if (!ref(id)) fail('malformed')
    const share = ownerShare.get(id)
    if (!share || share.owner_id !== contact.user_id || share.contact_id !== contact.id || share.remote_key !== peer.key_pub) {
      return { refusal: { ...missing, ended: true } }
    }
    const doc = authorized(db, share, { includePaused: true, summary })
    if (!doc) return { refusal: { ...missing, ended: true } }
    if (!enabled) fail('feature_off')
    if (isPanicLocked(db, share.owner_id)) return { refusal: { status: 423, body: { error: 'share_paused' } } }
    // A remote author has no local user row. The contact ID scopes their
    // writes and retry keys across shares without borrowing a user ID.
    return { share, doc, actor: contact.id }
  }

  function read({ envelope, peer }) {
    const mode = envelope.body?.mode
    const { share, doc, actor, refusal } = authorizeDirect(envelope, peer, summaryMode(mode))
    if (refusal) return refusal
    if (agentMode(mode) && !editEnabled) return editUnsupported
    let body
    if (mode === 'full') body = incomingView(db, share, doc, actor, filter, editEnabled)
    else if (summaryMode(mode)) body = incomingSummary(db, share, doc, filter, editEnabled)
    else if (mode === 'agent_full') body = incomingAgentDoc(db, share, doc, filter)
    else if (mode === 'card') {
      const alert = latestAlert.get(share.id, share.owner_id)
      body = { ...incomingSummary(db, share, doc, filter), thread_id: alert?.thread_id ?? null,
        alert_revision: alert?.result_revision ?? 0 }
    } else fail('malformed')
    const result = { status: 200, body }
    if (Buffer.byteLength(JSON.stringify({ ok: true, result })) > answerLimit(mode)) fail('answer_too_large')
    return result
  }

  function write({ envelope, peer }) {
    const { share, doc, actor, refusal } = authorizeDirect(envelope, peer)
    if (refusal) return refusal
    const { method, thread, comment, fields } = envelope.body
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || (thread !== null && !ref(thread)) ||
        (comment !== null && !ref(comment)) || !(
          (method === 'POST' && comment === null) || (method === 'PATCH' && thread && comment === null) ||
          (method === 'DELETE' && thread && comment)
        )) fail('malformed')
    const { notice, ...result } = mutateThread(db, share, doc, actor, method, thread, comment,
      { ...fields, share_id: share.id }, filter)
    if (notice) effects.set(envelope, notice)
    return result
  }

  function authorizeEdit(envelope, peer) {
    const access = authorizeDirect(envelope, peer)
    if (!access.refusal && access.share.role !== 'edit') return { refusal: editNotAllowed }
    return access
  }

  function edit({ envelope, peer }) {
    const { share, doc, refusal } = authorizeDirect(envelope, peer)
    if (refusal) return refusal
    const { share_id, by, ...fields } = envelope.body
    if (by !== 'user' && by !== 'agent') fail('malformed')
    return saveRecipientEdit(db, share, doc, fields, filter, by)
  }

  const errors = {
    malformed: 400, not_contact: 403, share_id_conflict: 409, offer_expired: 410, inbox_full: 413, answer_too_large: 413, feature_off: 503,
  }
  function after({ envelope }) {
    publishDocShareCard(ctx, effects.get(envelope))
  }
  const notice = {
    bindParties: true, recheckReceipt: true, errors, apply: applyNotice,
    after({ envelope }) {
      after({ envelope })
      // One that is in a people chat (src/people-chat-docs.js).
      if (envelope.op === END) return
      const userId = userByName.get(split(envelope.to)[0])
      void learn(userId, envelope.body.share_id)
      chatServices(db).docNoticed?.(userId, envelope.body.share_id)
    },
    beforeReceipt({ envelope, peer }) {
      const contact = party(envelope, peer, envelope.op === END)
      const id = envelope.body?.share_id
      if (!ref(id)) fail('malformed')
      if (envelope.op !== CHANGED && ownerShare.get(id)) fail('share_id_conflict')
      const prior = entry(contact.user_id, id)
      if (prior?.ended_at != null) return { ended: true }
      if (!enabled && envelope.op !== END) fail('feature_off')
    },
  }

  // Keep the signed addresses specific to each share and bound active reads
  // across all pages. A timed-out page removes the jobs still in the queue.
  function drainListReads(host, peer) {
    while (peer.active < LIST_READS_PER_PEER && peer.waiting.size) {
      const job = peer.waiting.values().next().value
      peer.waiting.delete(job)
      peer.active++
      job.run().finally(() => {
        peer.active--
        drainListReads(host, peer)
      })
    }
    if (!peer.active) listPeers.delete(host)
  }

  function listRead(userId, id, mode, signal, recheck) {
    const row = current(userId, id)
    if (!row) return missing
    if (signal.aborted) return unavailable
    const host = row.contact.peer_journal
    if (!listPeers.has(host)) listPeers.set(host, { active: 0, waiting: new Set() })
    const peer = listPeers.get(host)
    if (!listPages.has(signal)) {
      const waiting = new Set()
      listPages.set(signal, { waiting, destinations: new Map() })
      signal.addEventListener('abort', () => {
        for (const cancel of waiting) cancel()
        waiting.clear()
      }, { once: true })
    }
    const { waiting, destinations } = listPages.get(signal)
    return new Promise((resolve, reject) => {
      const job = {
        async run() {
          waiting.delete(cancel)
          try {
            resolve(await direct(userId, id, { mode, signal, destinations }, recheck))
          } catch (error) {
            reject(error)
          }
        },
      }
      const cancel = () => {
        peer.waiting.delete(job)
        resolve(unavailable)
      }
      waiting.add(cancel)
      peer.waiting.add(job)
      drainListReads(host, peer)
    })
  }

  async function direct(userId, id, request, recheck) {
    if (!ref(id)) return missing
    const row = current(userId, id)
    if (!row) return missing
    const { contact } = row
    const { mode, method, signal, destinations, body: fields } = request
    const editing = method === 'PUT'
    if (editing) {
      if (!editEnabled) return editNotAllowed
      if (!validEditFields(fields) || !isIJsonString(fields.base) || !isIJsonString(fields.mutation_key)) return badRequest
      if (typeof fields.markdown !== 'string' || !isIJsonString(fields.markdown)) return invalidEditMarkdown
      if (Buffer.byteLength(fields.markdown) > SHOWN_MAX) return editTooLong(SHOWN_MAX)
    } else if (!mode && fields.share_id !== id) return missing
    if (signal?.aborted) return unavailable
    const op = mode ? READ : editing ? EDIT : WRITE
    const payload = mode ? { mode } : editing ? { ...fields, by: request.by ?? 'user' } : {
      method: request.method, thread: request.threadId ?? null, comment: request.commentId ?? null,
      fields: { mutation_key: fields.mutation_key ?? null, text: fields.text ?? null, base_version: fields.base_version ?? null,
        anchor: fields.anchor == null ? null : { quote: fields.anchor.quote ?? null, occurrence: fields.anchor.occurrence ?? null,
          occurrences: fields.anchor.occurrences ?? null }, state: fields.state ?? null },
    }
    recheck()
    let envelope
    try {
      envelope = signEnvelope({ from: `${nameByUser.get(userId)}@${federation.host}`,
        to: `${contact.peer_user}@${contact.peer_journal}`, op, id: newOpId(),
        body: { share_id: id, ...payload } }, federation.key.privateKey)
    } catch (error) {
      return editing && error.message === 'too_large' ? editTooLong(SHOWN_MAX) : unavailable
    }
    if (!mode) {
      const support = await probe(contact, recheck, { editing })
      recheck()
      if (current(userId, id)?.contact.peer_journal_key !== contact.peer_journal_key) return missing
      if (editing && support.error === editUnsupported) return request.by === 'agent' ? editUnsupported : editNotAllowed
      if (support.error) return support.error === missing ? missing : unavailable
    }
    const peer = peerRow.get(contact.peer_journal)
    let response
    try {
      response = await client.postEnvelope(peer.base_url, envelope, importPublicKey(peer.key_pub), { maxBytes: answerLimit(mode), signal, destinations })
    } catch { response = null }
    if (signal?.aborted) return unavailable
    recheck()
    const live = current(userId, id)
    if (live?.contact.peer_journal_key !== contact.peer_journal_key) return missing
    if (!response?.signed) return unavailable
    const error = response.body?.error
    if ((response.status === 404 && error === 'share_ended') || (response.status === 403 &&
        ['not_contact', 'not_here', 'peer_refused', 'bad_signature', 'unknown_journal'].includes(error))) {
      endInboxShare(db, live)
      return missing
    }
    if (response.status !== 200 || response.body?.ok !== true) return directError(response, request)
    const result = response.body.result
    const expected = request.method === 'POST' ? 201 : 200
    if (result?.status !== expected) return unavailable
    const body = mode ? readAnswer(result.body, mode, id, live, editEnabled)
      : editing ? editAnswer(result.body) : writeAnswer(result.body, request)
    return body ? { status: expected, body } : unavailable
  }

  // A notice says only that a share is new or changed. Its title, role and
  // last change are read from the owner's journal and stored, for the list
  // and the arrival card. What can't be read now is behind (`known_revision`)
  // and read again by the sweep.
  const learning = new Map()
  async function learn(userId, id) {
    const key = JSON.stringify([userId, id])
    if (learning.has(key)) return void learning.set(key, true)
    try {
      do {
        learning.set(key, false)
        const asked = current(userId, id)?.revision
        if (!asked) return
        const answer = await direct(userId, id, { mode: 'summary' }, () => {})
        if (!db.open) return
        const { changed, arrival } = keep(userId, id, asked, answer)
        publishArrivalCard(ctx, arrival)
        if (changed) ctx.hub.sendToClients(userId, { kind: 'docs_share', op: 'refresh' }, conn => conn.docsShare && !conn.authDead?.())
      } while (learning.get(key))
    } catch {
      if (db.open) console.error('A shared document could not be read (tried again later)')
    } finally { learning.delete(key) }
  }

  const keep = db.transaction((userId, id, asked, { status, body }) => {
    const row = current(userId, id)
    if (!row) return {}
    if (status === 423) {
      // Paused: hidden until the owner is back, which is a new revision.
      db.prepare('UPDATE doc_share_inbox SET title=NULL, known_revision=? WHERE user_id=? AND id=?').run(asked, userId, id)
      return { changed: row.title !== null }
    }
    if (status !== 200 || body.revision < row.known_revision) return {}
    const now = Date.now()
    // Their clock can be ahead of this one.
    const next = { title: outsideTitle(body.title), version: body.version, updated_at: Math.min(body.updated_at, now),
      role: body.role ?? null, last_by: body.last_by ?? null }
    db.prepare(`UPDATE doc_share_inbox SET title=@title, version=@version, updated_at=@updated_at, role=@role, last_by=@last_by,
      known_revision=@revision, announce=0 WHERE user_id=@userId AND id=@id`).run({ ...next, revision: body.revision, userId, id })
    return { changed: Object.keys(next).some(field => row[field] !== next[field]),
      arrival: row.announce ? fileArrivalCard(db, userId, id, body.owner_label, now) : null }
  }).immediate

  // One journal at a time in order, so one that is down holds up only its own.
  const catching = new Set()
  function catchUp() {
    if (!enabled) return
    const rows = db.prepare(`SELECT s.user_id, s.id, c.peer_journal AS host FROM doc_share_inbox s JOIN contacts c ON c.id=s.contact_id
      WHERE s.ended_at IS NULL AND (s.known_revision<s.revision OR (? AND s.title IS NOT NULL AND s.role IS NULL))`).all(Number(!!editEnabled))
    for (const [host, shares] of Map.groupBy(rows, row => row.host)) {
      if (catching.has(host)) continue
      catching.add(host)
      void (async () => {
        try { for (const { user_id, id } of shares) if (db.open) await learn(user_id, id) }
        finally { catching.delete(host) }
      })()
    }
  }

  function noticeShare(row) {
    return ownerShare.get(JSON.parse(row.body).share_id)
  }
  function allowed(row, share) {
    if (!share) return false
    const contact = getContactRaw(db, share.owner_id, share.contact_id)
    if (!contact || contact.peer_journal_key !== share.remote_key ||
        peerRow.get(row.peer_host)?.key_pub !== share.remote_key || row.meta?.key !== share.remote_key) return false
    if (row.op === END) return share.ended_at !== null
    if (!enabled) return false
    const { doc, reason } = checkShare(db, share)
    if (reason) endDocShare(db, share.id, reason)
    return !!doc
  }

  const hooks = {
    async preflight(row) {
      if (!enabled && row.op !== END) return { error: 'feature_off' }
      const meta = JSON.parse(row.meta)
      const share = noticeShare(row)
      if (!allowed({ ...row, meta }, share)) return
      db.prepare(`UPDATE fed_outbox SET meta=json_set(meta,'$.frozen',1) WHERE seq=? AND state='queued'`).run(row.seq)
      const contact = getContactRaw(db, share.owner_id, share.contact_id)
      const { error } = await probe(contact, undefined, { ending: row.op === END })
      if (!error || error === missing) return
      return { error: error.body.error, permanent: error === unsupported && row.op === OFFER }
    },
    onSend(d, row) {
      if (row.op === OFFER) db.prepare('UPDATE doc_shares SET remote_sent=1 WHERE id=?')
        .run(JSON.parse(row.body).share_id)
    },
    stillAllowed(d, row) { return allowed(row, noticeShare(row)) },
    onAcked(d, row, ack) {
      if (row.op !== END && ack?.active !== true) endDocShare(db, noticeShare(row)?.id, 'refused')
    },
    onDead(d, row, { status, error }) {
      if (row.op === OFFER) {
        endDocShare(db, noticeShare(row)?.id, 'refused')
        return
      }
      if (row.op === CHANGED && status === 403 && error === 'not_contact') {
        endDocShare(db, noticeShare(row)?.id, 'contact_removed')
      }
      return 'discard'
    },
  }

  return {
    entry, current, direct, listRead, probe, queueOffer, queueNotice, catchUp,
    setOutbox(value) { outbox = value },
    kick() {
      if (kickPending || !outbox) return
      kickPending = true
      setImmediate(() => {
        kickPending = false
        outbox.kick()
      }).unref()
    },
    sweep() {
      for (const share of db.prepare('SELECT * FROM doc_shares WHERE remote_key IS NOT NULL AND ended_at IS NULL').all()) {
        const { reason } = checkShare(db, share)
        if (reason) endDocShare(db, share.id, reason)
      }
    },
    prune() { db.prepare('DELETE FROM doc_share_inbox WHERE ended_at<? AND notice_pending=0').run(Date.now() - RECEIPT_TTL_MS) },
    inbound: {
      [OFFER]: notice, [CHANGED]: notice, [END]: notice,
      [READ]: { errors, rateBucket: 'docs', signedRateLimit: editEnabled, fresh: true, reply: directReply, apply: read },
      [WRITE]: { errors, rateBucket: 'docs', signedRateLimit: editEnabled, bindParties: true, recheckReceipt: true,
        keepReceipt: result => result.status < 400,
        beforeReceipt({ envelope, peer }) { return authorizeDirect(envelope, peer).refusal },
        reply: directReply, apply: write, after },
      ...(editEnabled ? {
        [EDIT]: { errors, rateBucket: 'docs', signedRateLimit: true, immediate: true, bindParties: true, recheckReceipt: true,
          keepReceipt: result => result.status < 400,
          beforeReceipt({ envelope, peer }) { return authorizeEdit(envelope, peer).refusal },
          reply: directReply, apply: edit,
          after({ result }) {
            if (result.frame) publishDocChange(db, ctx.hub, result.ownerId, result.frame)
          },
        },
      } : {}),
    },
    outbound: { [OFFER]: hooks, [CHANGED]: hooks, [END]: hooks },
  }
}
