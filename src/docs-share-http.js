import { createHash, randomUUID } from 'node:crypto'
import { contactRow, getContactRaw, isLiveRemote, isMutual, peerRowOf } from './contacts.js'
import { IDEM_KEY_MAX } from './http-who.js'
import { json, readBody, recheckCaller } from './http-body.js'
import { isPanicLocked } from './panic.js'
import { cleanBody } from './peer-text.js'
import { canUseSharedDocs, docChanged, DOCS_AFTER, DOCS_PAGE, docsPage, MARKDOWN_MAX, nextDocs, recipientLabel, saveDocVersion, validSitting } from './docs.js'
import { publishDocChange } from './docs-http.js'
import { applySharedEdit, prepareSharedEdit, recipientBase } from './docs-share-edit.js'
import { DOC_SHARE_EDIT_RETRY_MS } from './docs-share-schema.js'
import { makeShareFilter } from './docs-share-markdown.js'
import { checkShare, endDocShare, liveForDoc, shareableDoc, touchShare } from './docs-share-state.js'
import { arrivalView, closeArrivalCard, fileArrivalCard, outsideTitle, publishArrivalCard, publishArrivalClosed } from './docs-share-arrivals.js'
import { cardView, markCardSeen, publishDocShareCard, removeCardTarget, saveDocShareCard } from './docs-share-cards.js'

const PAGE = 50
const THREADS = 100
const ENTRIES = 30
const TEXT = 2000
const QUOTE = 500
const VIEW = 192 * 1024
export const INCOMING = 1000
const WRITES_PER_MIN = 30
export const SHOWN_MAX = 512 * 1024
const EDIT_BODY_MAX = 2 * SHOWN_MAX + 1024
export { THREADS, ENTRIES, TEXT, QUOTE, VIEW, WRITES_PER_MIN }

const missing = { status: 404, body: { error: 'not_found' } }
const invalid = { status: 400, body: { error: 'bad_request' } }
const noContent = { status: 204 }
const limit = (error, max) => ({ status: 413, body: { error, limit: max } })
const conflict = (error, extra) => ({ status: 409, body: { error, ...extra } })
const ok = (body) => ({ status: 200, body })
const positive = (value) => Number.isSafeInteger(value) && value > 0
const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validKey = (key) => typeof key === 'string' && key.length > 0 && key.length <= IDEM_KEY_MAX &&
  key.isWellFormed() && !/[\x00-\x1f\x7f]/.test(key)
const shareRequest = (db, userId, key) =>
  db.prepare('SELECT * FROM doc_shares WHERE owner_id=? AND request_key=?').get(userId, fingerprint(key))

const inbox = '/docs/shared-with-me'
const cards = '/docs/share-cards'
export function matchDocsSharePath(path) {
  const agent = path.match(/^\/conversations\/([^/]+)\/shared-docs(?:\/([^/]+))?$/)
  if (agent) return { convoId: agent[1], shareId: agent[2], list: agent[2] === undefined }
  if (path === inbox) return { list: true }
  if (path === cards) return { cards: true }
  const card = path.match(/^\/docs\/share-cards\/([^/]+)$/)
  if (card) return { cards: true, cardId: card[1] }
  const share = path.match(/^\/docs\/([^/]+)\/share(?:\/([^/]+))?$/)
  if (share) return { grant: true, docId: share[1], shareId: share[2] }
  const recipient = path.match(/^\/docs\/shared-with-me\/([^/]+)(\/threads(?:\/([^/]+)(\/comments(?:\/([^/]+))?)?)?)?$/)
  if (recipient) return { shareId: recipient[1], threads: recipient[2], threadId: recipient[3],
    comments: recipient[4], commentId: recipient[5] }
  const owner = path.match(/^\/docs\/([^/]+)\/sharing(\/threads(?:\/([^/]+)(\/comments(?:\/([^/]+))?)?)?)?$/)
  return owner ? { docId: owner[1], threads: owner[2], threadId: owner[3], comments: owner[4], commentId: owner[5] } : null
}

// `inChat`: posted in a people chat, whose message tells the other person.
export function startShare(db, userId, id, body, relay, probe, editEnabled, inChat = false) {
  const { contact_id: contactId, base_version: base, mutation_key: key } = body
  const doc = shareableDoc(db, id, userId)
  if (!doc) return missing
  if (typeof contactId !== 'string' || !positive(base) || !validKey(key)) return invalid
  const contact = getContactRaw(db, userId, contactId)
  if (!contact || contact.id !== contactId) return missing
  const remote = !!contact.peer_journal
  if (remote ? !isLiveRemote(db, contact) : !isMutual(db, contact)) return missing
  const role = editEnabled && Object.hasOwn(body, 'role') ? body.role : 'comment'
  if (!validRole(role)) return invalid
  const prior = shareRequest(db, userId, key)
  if (prior) {
    if (prior.doc_id !== id || prior.contact_id !== contact.id || prior.base_version !== base ||
        (editEnabled && prior.request_role !== role)) return conflict('mutation_key_reused')
    return authorized(db, prior, { includePaused: true }) ? shareCreated(prior.id) : missing
  }
  if (remote && probe?.error) return probe.error
  if (remote && probe?.key !== contact.peer_journal_key) return missing
  if (doc.version !== base) return conflict('stale_version', { current_version: doc.version })
  const active = liveForDoc(db, id)
  if (active && authorized(db, active, { includePaused: true })) return conflict('already_shared')
  if (!remote && db.prepare(`SELECT
    (SELECT count(*) FROM doc_shares WHERE recipient_id=? AND ended_at IS NULL) +
    (SELECT count(*) FROM doc_share_inbox WHERE user_id=? AND ended_at IS NULL)`).pluck()
    .get(contact.peer_user_id, contact.peer_user_id) >= INCOMING) return limit('incoming_share_limit', INCOMING)
  const shareId = randomUUID()
  const share = db.prepare(`INSERT INTO doc_shares(id,doc_id,owner_id,contact_id,peer_contact_id,recipient_id,base_version,
    request_key,created_at,remote_key,role,request_role) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`)
    .get(shareId, id, userId, contact.id, remote ? null : peerRowOf(db, contact).id,
      contact.peer_user_id, base, fingerprint(key), Date.now(), remote ? contact.peer_journal_key : null, role, role)
  if (remote) relay.queueOffer(share, contact, inChat)
  const arrival = remote || inChat ? null : fileArrivalCard(db, share.recipient_id, shareId, labelFor(db, userId))
  return { ...shareCreated(shareId), arrival }
}
const shareCreated = (id) => ({ status: 201, body: { share_id: id, revision: 1 } })

function stopShare(db, userId, docId, shareId) {
  const share = db.prepare('SELECT id FROM doc_shares WHERE id=? AND doc_id=? AND owner_id=?').get(shareId, docId, userId)
  if (!share) return missing
  endDocShare(db, share.id, 'stopped')
  return noContent
}

const grantRow = (db, userId, docId, shareId) =>
  db.prepare('SELECT * FROM doc_shares WHERE id=? AND doc_id=? AND owner_id=?').get(shareId, docId, userId)

export function changeRole(db, userId, docId, shareId, { role }, probe) {
  const share = grantRow(db, userId, docId, shareId)
  if (!authorized(db, share)) return missing
  if (!validRole(role)) return invalid
  if (share.role === role) return ok({ role, revision: share.revision })
  if (share.remote_key && role === 'edit') {
    const refusal = remoteEditRefusal(getContactRaw(db, userId, share.contact_id), probe)
    if (refusal) return refusal
  }
  db.prepare('UPDATE doc_shares SET role=? WHERE id=?').run(role, share.id)
  return ok({ role, revision: touchShare(db, share.id) })
}

export function authorized(db, share, { includePaused = false, summary = false } = {}) {
  const { doc, reason } = checkShare(db, share, { summary })
  if (reason) endDocShare(db, share.id, reason)
  if (doc && (includePaused || !isPanicLocked(db, share.owner_id))) return doc
}

function threadViews(db, share, actor, filter = (value) => value) {
  const comments = db.prepare(`SELECT c.id, c.thread_id, c.author_id, c.text, c.created_at FROM doc_comments c
    JOIN doc_threads t ON t.id=c.thread_id WHERE c.share_id=? ORDER BY c.rowid`).all(share.id)
  const byThread = Map.groupBy(comments, comment => comment.thread_id)
  return db.prepare('SELECT * FROM doc_threads WHERE share_id=? ORDER BY rowid').all(share.id).map(thread => ({
    id: thread.id, share_id: share.id, state: thread.state, revision: thread.revision,
    author: thread.author_id === share.owner_id ? 'owner' : 'recipient', created_at: thread.created_at,
    anchor: { quote: filter(thread.quote), occurrence: thread.occurrence, occurrences: thread.occurrences },
    comments: boundedEntries(byThread.get(thread.id) ?? []).map(comment => ({
      id: comment.id, author: comment.author_id === share.owner_id ? 'owner' : 'recipient',
      mine: comment.author_id === actor, text: comment.text, created_at: comment.created_at,
    })),
  }))
}

function boundedEntries(entries) {
  let deleted = ENTRIES - entries.filter(entry => entry.text !== null).length
  return entries.reverse().filter(entry => entry.text !== null || deleted-- > 0).reverse()
}

const labelFor = (db, id) => db.prepare('SELECT name FROM users WHERE id=?').pluck().get(id) || 'Contact'
const lastBy = (share, doc) => {
  if (doc.updated_by === 'agent') return 'owner_agent'
  if (doc.updated_by === 'user') return 'owner'
  if (doc.updated_share_id !== share.id) return 'other'
  return doc.updated_by === 'recipient_agent' ? 'your_agent' : 'you'
}

export function incomingSummary(db, share, doc, filter, editEnabled = false) {
  return { share_id: share.id, revision: share.revision,
    title: filter(doc.title), version: doc.version, updated_at: doc.updated_at, owner_label: labelFor(db, share.owner_id),
    ...(editEnabled ? { role: share.role, last_by: lastBy(share, doc) } : {}) }
}

const EDITABILITY_CACHE_SIZE = 16
const editability = new Map()

function cachedEditable(doc, markdown, base, filter) {
  const cached = editability.get(doc.id)
  if (cached?.base === base && cached.filter === filter && cached.original === doc.markdown) return cached.editable
  const editable = !!prepareSharedEdit(doc.markdown, markdown, filter)
  editability.set(doc.id, { base, filter, original: doc.markdown, editable })
  if (editability.size > EDITABILITY_CACHE_SIZE) editability.delete(editability.keys().next().value)
  return editable
}

function editMetadata(share, doc, filter, markdown) {
  const base = recipientBase(doc.version, markdown)
  return { editable: share.role === 'edit' && cachedEditable(doc, markdown, base, filter), base }
}

export function incomingView(db, share, doc, actor, filter, editEnabled = false) {
  const markdown = filter(doc.markdown, true)
  const metadata = editEnabled && share.role === 'edit' ? editMetadata(share, doc, filter, markdown) : { editable: false }
  return { ...incomingSummary(db, share, doc, filter, editEnabled), markdown, threads: threadViews(db, share, actor, filter),
    ...(editEnabled ? { ...metadata, joins_saves: true } : {}) }
}

export function incomingAgentDoc(db, share, doc, filter) {
  const markdown = filter(doc.markdown, true)
  return { ...incomingSummary(db, share, doc, filter, true), ...editMetadata(share, doc, filter, markdown), markdown }
}

function agentDoc(view) {
  const { share_id, title, owner_label, role, editable, version, base, updated_at, markdown } = view
  return { doc_id: share_id, title, owner: owner_label, can_edit: editable ?? (role === 'edit'), version, updated_at,
    ...(markdown !== undefined ? { base, markdown } : {}) }
}

const LIST_TIMEOUT_MS = 2000
const sharePaused = { status: 423, body: { error: 'share_paused' } }
export const docRateLimited = { status: 429, body: { error: 'rate_limited', message: 'Too many requests. Try again shortly.' } }
export const editNotAllowed = { status: 403, body: { error: 'edit_not_allowed' } }
export const editUnsupported = conflict('peer_unsupported', { message: "Their journal can't edit shared documents yet" })
function remoteEditRefusal(contact, probe) {
  if (probe?.error) return probe.error
  if (probe?.key !== contact.peer_journal_key) return missing
}
const validRole = (role) => role === 'comment' || role === 'edit'

function addsHiddenCharacters(shown, sent) {
  const hidden = /[\p{Bidi_Control}\u{e0000}-\u{e007f}]/gu
  const counts = new Map()
  for (const [char] of shown.matchAll(hidden)) counts.set(char, (counts.get(char) ?? 0) + 1)
  for (const [char] of sent.matchAll(hidden)) {
    const count = counts.get(char) ?? 0
    if (!count) return true
    counts.set(char, count - 1)
  }
  return false
}

export function validEditFields(body) {
  return typeof body.base === 'string' && validKey(body.mutation_key) && validSitting(body.sitting) &&
    Object.keys(body).every(field => ['base', 'markdown', 'mutation_key', 'sitting'].includes(field))
}

// Written out: src/docs.js can still be loading when this line runs.
export const invalidEditMarkdown = { status: 400, body: { error: 'invalid_document',
  reason: 'markdown must be text without control characters other than tabs and line breaks' } }
export const editTooLong = max => ({ status: 413, body: { error: 'markdown_too_large', limit: max,
  message: 'The document is too long. Hidden links count too.' } })

// The caller holds the immediate transaction across access checks, retries,
// version creation and the share revision bump.
export function saveRecipientEdit(db, share, doc, body, filter, by = 'user') {
  if (share.role !== 'edit') return editNotAllowed
  if (!validEditFields(body)) return invalid
  const { base, markdown: submitted, mutation_key: key, sitting } = body
  const now = Date.now()
  const requestKey = fingerprint(key), hash = fingerprint([base, submitted])
  const prior = db.prepare(`SELECT request_hash,version,revision FROM doc_share_edits
    WHERE share_id=? AND request_key=? AND created_at>?`).get(share.id, requestKey, now - DOC_SHARE_EDIT_RETRY_MS)
  if (prior) return prior.request_hash === hash ? ok({ version: prior.version, revision: prior.revision }) : conflict('mutation_key_reused')
  const shown = filter(doc.markdown, true)
  if (base !== recipientBase(doc.version, shown)) return conflict('stale_version', { current_version: doc.version })
  const markdown = typeof submitted === 'string' ? submitted.replace(/\r\n?/g, '\n') : submitted
  if (typeof markdown !== 'string' || !markdown.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(markdown)) {
    return invalidEditMarkdown
  }
  if (Buffer.byteLength(markdown) > SHOWN_MAX) return editTooLong(SHOWN_MAX)
  if (addsHiddenCharacters(shown, markdown)) return { status: 400, body: { error: 'hidden_characters' } }
  const prepared = prepareSharedEdit(doc.markdown, shown, filter)
  if (!prepared) return conflict('not_editable')
  if (markdown === shown) return ok({ version: doc.version, revision: share.revision })
  const edit = applySharedEdit(doc.markdown, markdown, prepared, filter)
  if (edit.error === 'markdown_too_large') return editTooLong(MARKDOWN_MAX)
  if (edit.error === 'private_address') return { status: 400, body: edit }
  if (edit.error) return conflict(edit.error, { locked_lines: edit.locked_lines })
  const bytes = Buffer.byteLength(edit.markdown)
  const row = saveDocVersion(db, doc, { markdown: edit.markdown, title: doc.title, bytes, now,
    convoId: doc.origin_convo_id, deviceId: 0, by: by === 'agent' ? 'recipient_agent' : 'recipient', shareId: share.id,
    sitting: by === 'agent' ? null : sitting })
  const { revision } = liveForDoc(db, doc.id)
  db.prepare(`INSERT INTO doc_share_edits(share_id,request_key,request_hash,version,revision,created_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(share_id, request_key) DO UPDATE SET request_hash=excluded.request_hash,
    version=excluded.version, revision=excluded.revision, created_at=excluded.created_at`)
    .run(share.id, requestKey, hash, row.version, revision, now)
  return { ...ok({ version: row.version, revision }), frame: docChanged(row), ownerId: share.owner_id }
}

// Fetch only the candidates for this page. Keep their cursor even when some
// peers time out, and retain every completed result from the parallel reads.
async function resolvePage(key, rows, cursor, resolve) {
  const candidates = rows.slice(0, PAGE)
  const results = new Map()
  const controller = new AbortController()
  let timer
  const deadline = new Promise(done => {
    timer = setTimeout(done, LIST_TIMEOUT_MS)
    timer.unref()
  })
  try {
    await Promise.race([deadline, Promise.all(candidates.map(async row => {
      const result = await resolve(row, controller.signal)
      if (!controller.signal.aborted) results.set(row, result)
    }))])
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  const visible = []
  let incomplete = false
  let throttled = false
  for (const row of candidates) {
    const result = results.get(row)
    if (result?.status === docRateLimited.status) throttled = true
    if (!result || result.status >= 500 || result.status === 413 || result.body?.error === 'peer_unsupported') incomplete = true
    if (result?.status === 200) {
      const value = result.current()
      if (value) visible.push(value)
    }
  }
  return ok({ [key]: visible, next_cursor: rows.length > PAGE ? candidates.at(-1)[cursor] : null,
    ...(incomplete || throttled ? { incomplete: true } : {}), ...(throttled ? docRateLimited.body : {}) })
}

// The person's own list: what this journal knows, so it answers while the
// owner's is down, newest change first.
function receivedList(db, userId, cursor, filter, relay, editEnabled) {
  const page = docsPage(cursor)
  if (!page) return invalid
  const rows = db.prepare(`SELECT * FROM (
      SELECT s.id, d.updated_at, 0 AS remote FROM doc_shares s JOIN docs d ON d.id=s.doc_id WHERE s.recipient_id=@userId AND s.ended_at IS NULL
      UNION ALL SELECT id, updated_at, 1 FROM doc_share_inbox WHERE user_id=@userId AND ended_at IS NULL AND title IS NOT NULL
    ) WHERE ${DOCS_AFTER}`).all({ ...page, userId })
  const localShare = db.prepare('SELECT * FROM doc_shares WHERE id=? AND recipient_id=?')
  // Where the owner keeps it is theirs: never sent, and never known here.
  const place = { mission: null, project: null }
  const shares = rows.slice(0, DOCS_PAGE).map(({ id, remote }) => {
    if (remote) {
      const entry = relay?.current(userId, id)
      return entry && { share_id: id, revision: entry.known_revision, title: entry.title, version: entry.version, updated_at: entry.updated_at,
        owner_label: contactRow(entry.contact).address, ...place,
        ...(editEnabled ? { role: entry.role ?? 'comment', last_by: entry.last_by } : {}) }
    }
    const share = localShare.get(id, userId)
    const doc = authorized(db, share, { summary: true })
    return doc && { ...incomingSummary(db, share, doc, filter, editEnabled), title: outsideTitle(filter(doc.title)), ...place }
  }).filter(Boolean)
  const unread = db.prepare(`SELECT 1 FROM doc_share_inbox WHERE user_id=? AND ended_at IS NULL AND title IS NULL
    AND known_revision<revision LIMIT 1`).get(userId)
  return ok({ shares, next_cursor: nextDocs(rows), ...(unread ? { incomplete: true } : {}) })
}

// The list of the person's agents, read from the owners' journals.
function agentList(db, userId, after, filter, remoteRead, relay) {
  const rows = db.prepare(`SELECT id, 0 AS remote FROM doc_shares WHERE recipient_id=? AND ended_at IS NULL AND id>?
    UNION ALL SELECT id, 1 FROM doc_share_inbox WHERE user_id=? AND ended_at IS NULL AND id>? ORDER BY id LIMIT ?`)
  const localShare = db.prepare('SELECT * FROM doc_shares WHERE id=? AND recipient_id=?')
  return resolvePage('docs', rows.all(userId, after, userId, after, PAGE + 1), 'id', async ({ id, remote }, signal) => {
    if (remote) {
      const result = await remoteRead(id, 'agent_summary', signal)
      if (result.status !== 200) return result
      return { status: result.status, current: () => {
        const current = relay.current(userId, id)
        if (!current || current.revision > result.body.revision) return null
        return agentDoc(result.body)
      } }
    }
    const share = localShare.get(id, userId)
    const doc = authorized(db, share, { summary: true })
    if (!doc) return missing
    return { status: 200, current: () => {
      const current = localShare.get(id, userId)
      if (current?.revision !== share.revision || !authorized(db, current, { summary: true })) return null
      return agentDoc(incomingSummary(db, share, doc, filter, true))
    } }
  })
}

function ownerView(db, userId, docId, params, filter, editEnabled) {
  const doc = db.prepare('SELECT id, title, version, markdown, updated_at FROM docs WHERE id=? AND user_id=?').get(docId, userId)
  if (!doc) return missing
  let active = liveForDoc(db, docId)
  if (active && !authorized(db, active)) active = null
  const archiveId = params.get('archive')
  const archives = db.prepare(`SELECT id AS share_id, ended_at, revision FROM doc_shares WHERE doc_id=? AND ended_at IS NOT NULL
    AND end_reason IS NOT 'deleted' ORDER BY ended_at DESC, rowid DESC`).all(docId)
  const archive = archiveId === null ? archives[0] : archives.find(row => row.share_id === archiveId)
  const selected = archiveId === null && active ? active : archive && { id: archive.share_id, owner_id: userId, revision: archive.revision }
  if (archiveId !== null && !selected) return missing
  return ok({
    title: filter(doc.title), markdown: filter(doc.markdown, true), version: doc.version, updated_at: doc.updated_at,
    share: active ? { share_id: active.id, contact_id: active.contact_id,
      recipient_label: recipientLabel(db, userId, active),
      revision: active.revision, ...(editEnabled ? { role: active.role } : {}) } : null,
    thread_share_id: selected?.id ?? null,
    revision: selected?.revision ?? null,
    threads: selected ? threadViews(db, selected, userId, filter) : [],
    archives,
  })
}

async function cardRouteResult(db, userId, cardId, body, filter, after, remoteRead, relay, editEnabled) {
  const cardPage = db.prepare(`SELECT item_id FROM doc_share_cards WHERE user_id=@userId AND (thread_id IS NOT NULL OR remote_share_id IS NOT NULL)
    AND item_id>@after UNION ALL SELECT item_id FROM doc_share_arrivals WHERE user_id=@userId AND seen_at IS NULL AND item_id>@after
    ORDER BY item_id LIMIT @limit`)
  const arrivalOf = db.prepare('SELECT * FROM doc_share_arrivals WHERE user_id=? AND item_id=?')
  const one = db.prepare(`SELECT * FROM doc_share_cards WHERE user_id=? AND item_id=?
    AND (thread_id IS NOT NULL OR remote_share_id IS NOT NULL)`)
  const ownerShare = db.prepare('SELECT * FROM doc_shares WHERE id=?')
  // "Priya shared … with you" as it is now, from what this journal has.
  function arrival(card) {
    const share = ownerShare.get(card.share_id)
    const doc = share?.recipient_id === userId && authorized(db, share, { includePaused: true, summary: true })
    const entry = doc ? null : relay?.current(userId, card.share_id)
    if (!doc && !entry) return missing
    if (doc ? isPanicLocked(db, share.owner_id) : entry.title === null) return sharePaused
    const role = (editEnabled && (doc ? share : entry).role) || 'comment'
    return ok(arrivalView(card, doc ? { label: labelFor(db, share.owner_id), title: filter(doc.title), role }
      : { label: contactRow(entry.contact).address, title: entry.title, role }))
  }
  function arrivalSeen(card) {
    if (arrival(card) === missing) return missing
    if (!positive(body.alert_revision)) return invalid
    if (body.alert_revision !== 1) return conflict('stale_alert')
    const closed = closeArrivalCard(db, userId, card.share_id)
    return closed ? { ...noContent, refreshUser: userId, closed } : noContent
  }
  function seen(card) {
    const share = card.remote_share_id ? relay?.current(userId, card.remote_share_id) : ownerShare.get(card.share_id)
    if (!share || (!card.remote_share_id && !authorized(db, share, { includePaused: true }))) return missing
    if (!positive(body.alert_revision)) return invalid
    if (body.alert_revision !== card.alert_revision) return conflict('stale_alert')
    if (card.seen_revision >= card.alert_revision) return noContent
    markCardSeen(db, card.item_id, share.revision, Date.now())
    return { ...noContent, refreshUser: userId }
  }
  async function resolve({ item_id }, signal) {
    const card = one.get(userId, item_id)
    if (!card) {
      // Read when the page is put together: the share can end, or the card be
      // seen, while another journal is slow to answer.
      return { status: 200, current: () => {
        const shared = arrivalOf.get(userId, item_id)
        const view = shared?.seen_at === null ? arrival(shared) : missing
        return view.status === 200 ? view.body : null
      } }
    }
    if (card.remote_share_id) {
      const result = await remoteRead(card.remote_share_id, 'card', signal)
      if (result.status !== 200) return result
      const { thread_id, title, owner_label, revision, share_id } = result.body
      if (!thread_id) return missing
      return { status: 200, current: () => {
        if (!(relay.current(userId, share_id)?.revision <= revision)) return null
        const current = one.get(userId, card.item_id)
        if (current?.remote_share_id !== share_id) return null
        return { id: current.item_id, share_id, thread_id, title: `${owner_label} commented on ${title}`,
          alert_revision: current.alert_revision, seen_revision: current.seen_revision,
          unread: current.seen_revision < current.alert_revision }
      } }
    }
    const share = ownerShare.get(card.share_id)
    const doc = authorized(db, share, { includePaused: true })
    if (!doc) return missing
    if (isPanicLocked(db, share.owner_id)) return sharePaused
    return { status: 200, current: () => {
      const current = ownerShare.get(card.share_id)
      return current?.revision === share.revision && authorized(db, current) ? cardView(db, share, doc, card, filter) : null
    } }
  }
  if (!cardId) return resolvePage('cards', cardPage.all({ userId, after, limit: PAGE + 1 }), 'item_id', resolve)
  const card = one.get(userId, cardId)
  const shared = card ? null : arrivalOf.get(userId, cardId)
  if (shared) return body ? arrivalSeen(shared) : arrival(shared)
  if (!card) return missing
  if (body) return seen(card)
  const result = await resolve(card)
  if (result.status !== 200) return result
  const value = result.current()
  return value ? ok(value) : missing
}

function addComment(db, share, doc, userId, target, body, filter) {
  const starting = !target
  const { mutation_key: key, text, base_version: base, anchor } = body
  if (!validKey(key)) return invalid
  const now = Date.now()
  const clean = cleanBody(text)
  if (clean.empty) return invalid
  if (clean.limit || clean.body.length > TEXT) return limit('comment_too_long', TEXT)
  let quote
  if (starting) {
    if (!positive(base) || !positive(anchor?.occurrence) || !positive(anchor.occurrences) ||
        anchor.occurrence > anchor.occurrences || typeof anchor.quote !== 'string' || !anchor.quote.isWellFormed() ||
        !anchor.quote.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(anchor.quote)) return invalid
    quote = filter(anchor.quote.replace(/\r\n?/g, '\n'))
    if (anchor.quote.length > QUOTE || quote.length > QUOTE) return limit('quote_too_long', QUOTE)
  }
  const hash = fingerprint([target, clean.body, starting ? [base, quote, anchor.occurrence, anchor.occurrences] : null])
  const prior = db.prepare('SELECT * FROM doc_comments WHERE share_id=? AND author_id=? AND request_key=?').get(share.id, userId, fingerprint(key))
  if (prior) return prior.request_hash === hash ? commentResult(prior) : conflict('mutation_key_reused')
  if (target && !getThread(db, share.id, target)) return missing
  if (starting && base !== doc.version) return conflict('stale_version', { current_version: doc.version })
  const writes = db.prepare('SELECT count(*) FROM doc_comments WHERE author_id=? AND created_at>?').pluck().get(userId, now - 60_000)
  if (writes >= WRITES_PER_MIN) return limit('comment_rate', WRITES_PER_MIN)
  if (starting) {
    if (db.prepare('SELECT count(*) FROM doc_threads WHERE share_id=?').pluck().get(share.id) >= THREADS) return limit('thread_limit', THREADS)
  } else if (db.prepare('SELECT count(*) FROM doc_comments WHERE thread_id=? AND text IS NOT NULL').pluck().get(target) >= ENTRIES) {
    return limit('comment_limit', ENTRIES)
  }

  const threadId = target ?? randomUUID()
  const commentId = randomUUID()
  const tooBig = new Error('thread_view_limit')
  try {
    return db.transaction(() => {
      if (starting) db.prepare(`INSERT INTO doc_threads(id,share_id,author_id,quote,occurrence,occurrences,created_at)
        VALUES(?,?,?,?,?,?,?)`).run(threadId, share.id, userId, quote, anchor.occurrence, anchor.occurrences, now)
      else db.prepare('UPDATE doc_threads SET revision=revision+1 WHERE id=?').run(threadId)
      const revision = touchShare(db, share.id)
      const comment = db.prepare(`INSERT INTO doc_comments(id,share_id,thread_id,author_id,text,request_key,request_hash,result_revision,created_at)
        VALUES(?,?,?,?,?,?,?,?,?) RETURNING *`)
        .get(commentId, share.id, threadId, userId, clean.body, fingerprint(key), hash, revision, now)
      // Size with the longest "mine" representation for every entry, plus
      // room for later state and revision changes that add no comment text.
      const views = threadViews(db, share, null)
      if (Buffer.byteLength(JSON.stringify(views)) + views.length * 20 > VIEW) throw tooBig
      const result = commentResult(comment)
      result.notice = saveDocShareCard(db, share, userId, threadId, commentId, now)
      return result
    })()
  } catch (error) {
    if (error === tooBig) return limit('thread_view_limit', VIEW)
    throw error
  }
}

const commentResult = (row) => ({ status: 201,
  body: { thread_id: row.thread_id, comment_id: row.id, revision: row.result_revision } })

const getThread = (db, shareId, threadId) => db.prepare('SELECT * FROM doc_threads WHERE id=? AND share_id=?').get(threadId, shareId)

export function mutateThread(db, share, doc, actor, method, threadId, commentId, body, filter) {
  if (body.share_id !== share.id) return missing
  if (method === 'POST') return addComment(db, share, doc, actor, threadId, body, filter)
  if (method === 'DELETE') {
    const comment = db.prepare('SELECT * FROM doc_comments WHERE id=? AND thread_id=? AND share_id=? AND author_id=?')
      .get(commentId, threadId, share.id, actor)
    if (!comment) return missing
    if (comment.text === null) return ok({ thread_id: threadId, revision: share.revision })
    db.prepare('UPDATE doc_comments SET text=NULL WHERE id=?').run(commentId)
    const remains = db.prepare('SELECT 1 FROM doc_comments WHERE thread_id=? AND text IS NOT NULL LIMIT 1').get(threadId)
    if (remains) db.prepare('UPDATE doc_threads SET revision=revision+1 WHERE id=?').run(threadId)
    else db.prepare('DELETE FROM doc_threads WHERE id=?').run(threadId)
    removeCardTarget(db, share.id, commentId, Date.now())
    return ok({ thread_id: threadId, revision: touchShare(db, share.id) })
  }
  const thread = getThread(db, share.id, threadId)
  if (!thread) return missing
  if (body.state !== 'open' && body.state !== 'resolved') return invalid
  let revision = share.revision
  if (body.state !== thread.state) {
    db.prepare('UPDATE doc_threads SET state=?,revision=revision+1 WHERE id=?').run(body.state, threadId)
    revision = touchShare(db, share.id)
  }
  return ok({ thread_id: threadId, revision })
}

export function methodAllowed(route, method, editEnabled = false) {
  if (route.list || (route.cards && !route.cardId)) return method === 'GET'
  if (route.cards) return method === 'GET' || method === 'PATCH'
  if (route.grant) return route.shareId ? method === 'DELETE' || (editEnabled && method === 'PATCH') : method === 'POST'
  if (!route.threads) return method === 'GET' || (editEnabled && !route.docId && method === 'PUT')
  if (!route.threadId) return method === 'POST'
  if (!route.comments) return method === 'PATCH'
  return method === (route.commentId ? 'DELETE' : 'POST')
}

export function makeDocsShareHandler(ctx, enabled, origins, editEnabled) {
  const { db, relay } = ctx
  const filter = makeShareFilter(origins)
  const run = db.transaction((req, res, who, route, params, body, probe, recheck) => {
    recheck()
    const { userId } = who
    const { grant, docId, shareId, threadId, commentId, convoId } = route
    if (grant) {
      if (req.method === 'PATCH') return changeRole(db, userId, docId, shareId, body, probe)
      return shareId ? stopShare(db, userId, docId, shareId) : startShare(db, userId, docId, body, relay, probe, editEnabled)
    }
    if (docId && req.method === 'GET') return ownerView(db, userId, docId, params, filter, editEnabled)
    const share = docId ? db.prepare('SELECT * FROM doc_shares WHERE id=? AND doc_id=? AND owner_id=?')
      .get(typeof body.share_id === 'string' ? body.share_id : '', docId, userId) :
      db.prepare('SELECT * FROM doc_shares WHERE id=? AND recipient_id=?').get(shareId, userId)
    const doc = authorized(db, share, { includePaused: true })
    if (!doc) return missing
    if (isPanicLocked(db, share.owner_id)) return sharePaused
    if (req.method === 'GET') {
      // Hold the authority snapshot through serialization and enqueue.
      json(res, 200, convoId ? agentDoc(incomingAgentDoc(db, share, doc, filter))
        : incomingView(db, share, doc, userId, filter, editEnabled))
      return null
    }
    if (req.method === 'PUT') return saveRecipientEdit(db, share, doc, body, filter, convoId ? 'agent' : 'user')
    return mutateThread(db, share, doc, userId, req.method, threadId, commentId, body, filter)
  }).immediate

  return async (req, res, url, who, rejectEarly, route) => {
    const agent = route.convoId !== undefined
    if (!enabled || (agent ? !editEnabled || who.kind !== 'agent' : who.kind !== 'client') ||
        !methodAllowed(route, req.method, editEnabled)) return rejectEarly(req, res, 404, missing.body)
    if (agent) {
      try {
        route.convoId = decodeURIComponent(route.convoId)
        if (route.shareId !== undefined) route.shareId = decodeURIComponent(route.shareId)
      } catch (error) {
        if (!(error instanceof URIError)) throw error
        return rejectEarly(req, res, 404, missing.body)
      }
      if (!canUseSharedDocs(db, who, route.convoId)) return rejectEarly(req, res, 404, missing.body)
    }
    const recheck = () => {
      recheckCaller(req)
      if (agent && !canUseSharedDocs(db, who, route.convoId)) {
        throw Object.assign(new Error('not_found'), { statusCode: 404, body: missing.body })
      }
    }
    if (route.check) {
      recheck()
      return json(res, 200, { docs: [], next_cursor: null })
    }
    const saving = req.method === 'PUT'
    const hasBody = req.method !== 'GET' && !(route.grant && req.method === 'DELETE')
    const body = hasBody ? await readBody(req, saving ? { maxBytes: EDIT_BODY_MAX, maxParts: 16 } : { maxBytes: 32 * 1024 }) : null
    const cursor = url.searchParams.get('cursor') ?? ''
    if (cursor.length > 128) return json(res, invalid.status, invalid.body)
    const remoteRead = (id, mode, signal) => {
      if (!relay) return { status: 503, body: { error: 'peer_unreachable' } }
      if (signal) return relay.listRead(who.userId, id, mode, signal, recheck)
      return relay.direct(who.userId, id, { mode }, recheck)
    }
    let result
    if (route.list || route.cards) {
      recheck()
      result = route.cards ? await cardRouteResult(db, who.userId, route.cardId, body, filter, cursor, remoteRead, relay, editEnabled)
        : agent ? await agentList(db, who.userId, cursor, filter, remoteRead, relay)
          : receivedList(db, who.userId, cursor, filter, relay, editEnabled)
      recheck()
    } else if (route.shareId && !route.docId && relay?.entry(who.userId, route.shareId)) {
      recheck()
      result = req.method === 'GET' ? await remoteRead(route.shareId, agent ? 'agent_full' : 'full')
        : await relay.direct(who.userId, route.shareId, { method: req.method, threadId: route.threadId,
          commentId: route.commentId, body, by: agent ? 'agent' : 'user' }, recheck)
      recheck()
      if (!relay.current(who.userId, route.shareId)) result = missing
      if (agent && req.method === 'GET' && result.status === 200) result = ok(agentDoc(result.body))
    } else {
      let probe
      if (route.grant && req.method === 'POST' && typeof body.contact_id === 'string' &&
          (!editEnabled || !Object.hasOwn(body, 'role') || validRole(body.role))) {
        const contact = getContactRaw(db, who.userId, body.contact_id)
        const editing = editEnabled && body.role === 'edit'
        if (contact?.id === body.contact_id && isLiveRemote(db, contact) &&
            positive(body.base_version) && validKey(body.mutation_key) && shareableDoc(db, route.docId, who.userId) &&
            !(editing && shareRequest(db, who.userId, body.mutation_key))) {
          probe = relay ? await relay.probe(contact, recheck, { editing }) : {
            key: contact.peer_journal_key,
            error: editing ? editUnsupported : conflict('peer_unsupported', { message: "Their journal can't share documents yet" }),
          }
        }
      } else if (route.grant && req.method === 'PATCH' && body.role === 'edit') {
        const share = grantRow(db, who.userId, route.docId, route.shareId)
        if (share?.remote_key && share.role !== body.role && checkShare(db, share).doc && !isPanicLocked(db, who.userId)) {
          const contact = getContactRaw(db, who.userId, share.contact_id)
          probe = relay ? await relay.probe(contact, recheck, { editing: true }) : { error: editUnsupported }
        }
      }
      try { result = run(req, res, who, route, url.searchParams, body, probe, recheck) }
      catch (err) {
        if (err.message !== 'outbox_full') throw err
        result = { status: 503, body: { error: 'outbox_full' } }
      }
    }
    // The person opened the document: the card that told them is done.
    if (!agent && req.method === 'GET' && route.shareId && (!result || result.status === 200)) {
      try {
        const closed = closeArrivalCard(db, who.userId, route.shareId)
        if (closed) result = { ...result, closed, refreshUser: who.userId }
      } catch { console.error('Document share card could not be closed') }
    }
    if (result?.closed) {
      try { publishArrivalClosed(ctx, result.closed) }
      catch { console.error('Document share card could not be published') }
    }
    if (result?.arrival) {
      try { publishArrivalCard(ctx, result.arrival) }
      catch { console.error('Document share card could not be published') }
    }
    if (result?.frame) publishDocChange(db, ctx.hub, result.ownerId, result.frame)
    if (result?.notice) {
      try { publishDocShareCard(ctx, result.notice) }
      catch { console.error('Document share card could not be published') }
    }
    if (result?.refreshUser) {
      try {
        ctx.hub.sendToClients(result.refreshUser, { kind: 'docs_share', op: 'refresh' },
          conn => conn.docsShare && !conn.authDead?.())
      } catch {
        console.error('Document share card refresh could not be published')
      }
    }
    if (result?.status === 204) res.writeHead(204).end()
    else if (result?.status) json(res, result.status, result.body)
  }
}
