import { createHash, randomUUID } from 'node:crypto'
import { getContactRaw, isLiveRemote, isMutual, peerRowOf } from './contacts.js'
import { IDEM_KEY_MAX } from './http-who.js'
import { json, readBody, recheckCaller } from './http-body.js'
import { isPanicLocked } from './panic.js'
import { cleanBody } from './peer-text.js'
import { makeShareFilter } from './docs-share-markdown.js'
import { checkShare, endDocShare, liveForDoc, shareableDoc, touchShare } from './docs-share-state.js'
import { cardView, markCardSeen, publishDocShareCard, removeCardTarget, saveDocShareCard } from './docs-share-cards.js'

const PAGE = 50
const THREADS = 100
const ENTRIES = 30
const TEXT = 2000
const QUOTE = 500
const VIEW = 192 * 1024
const INCOMING = 1000
const WRITES_PER_MIN = 30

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

const inbox = '/docs/shared-with-me'
const cards = '/docs/share-cards'
export function matchDocsSharePath(path) {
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

function startShare(db, userId, id, body) {
  const { contact_id: contactId, base_version: base, mutation_key: key } = body
  const doc = shareableDoc(db, id, userId)
  if (!doc) return missing
  if (typeof contactId !== 'string' || !positive(base) || !validKey(key)) return invalid
  const contact = getContactRaw(db, userId, contactId)
  if (!contact || contact.id !== contactId) return missing
  if (contact.peer_journal && contact.state === 'active') {
    // Exercise the same pinned-key gate that the relay will use.
    if (!isLiveRemote(db, contact)) return missing
    return conflict('peer_unsupported', { message: "Their journal can't share documents yet" })
  }
  if (!isMutual(db, contact)) return missing
  const prior = db.prepare('SELECT * FROM doc_shares WHERE owner_id=? AND request_key=?').get(userId, fingerprint(key))
  if (prior) {
    if (prior.doc_id !== id || prior.contact_id !== contact.id || prior.base_version !== base) return conflict('mutation_key_reused')
    return prior.ended_at !== null ? missing : shareCreated(prior.id)
  }
  if (doc.version !== base) return conflict('stale_version', { current_version: doc.version })
  if (liveForDoc(db, id)) return conflict('already_shared')
  const count = db.prepare('SELECT count(*) FROM doc_shares WHERE recipient_id=? AND ended_at IS NULL').pluck()
  if (count.get(contact.peer_user_id) >= INCOMING) return limit('incoming_share_limit', INCOMING)
  const shareId = randomUUID()
  db.prepare(`INSERT INTO doc_shares(id,doc_id,owner_id,contact_id,peer_contact_id,recipient_id,base_version,request_key,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(shareId, id, userId, contact.id, peerRowOf(db, contact).id, contact.peer_user_id,
    base, fingerprint(key), Date.now())
  return shareCreated(shareId)
}
const shareCreated = (id) => ({ status: 201, body: { share_id: id, revision: 1 } })

function stopShare(db, userId, docId, shareId) {
  const share = db.prepare('SELECT id FROM doc_shares WHERE id=? AND doc_id=? AND owner_id=?').get(shareId, docId, userId)
  if (!share) return missing
  endDocShare(db, share.id, 'stopped')
  return noContent
}

function authorized(db, share, includePaused = false) {
  const { doc, reason } = checkShare(db, share)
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
function incomingSummary(db, share, doc, filter) {
  return { share_id: share.id, revision: share.revision,
    title: filter(doc.title), version: doc.version, updated_at: doc.updated_at, owner_label: labelFor(db, share.owner_id) }
}

const page = (key, rows, id) => ok({ [key]: rows.slice(0, PAGE), next_cursor: rows.length > PAGE ? rows[PAGE - 1][id] : null })

function incomingList(db, userId, after, filter) {
  const rows = db.prepare(`SELECT * FROM doc_shares WHERE recipient_id=? AND ended_at IS NULL AND id>? ORDER BY id`)
  const shares = []
  for (const share of rows.all(userId, after)) {
    const doc = authorized(db, share)
    if (doc) shares.push(incomingSummary(db, share, doc, filter))
    if (shares.length > PAGE) break
  }
  return page('shares', shares, 'share_id')
}

function ownerView(db, userId, docId, params, filter) {
  const doc = db.prepare('SELECT id, title, version, markdown, updated_at FROM docs WHERE id=? AND user_id=?').get(docId, userId)
  if (!doc) return missing
  let active = liveForDoc(db, docId)
  if (active && !authorized(db, active)) active = null
  const archiveId = params.get('archive')
  const archives = db.prepare(`SELECT id AS share_id, ended_at, revision FROM doc_shares WHERE doc_id=? AND ended_at IS NOT NULL
    ORDER BY ended_at DESC, rowid DESC`).all(docId)
  const archive = archiveId === null ? archives[0] : archives.find(row => row.share_id === archiveId)
  const selected = archiveId === null && active ? active : archive && { id: archive.share_id, owner_id: userId, revision: archive.revision }
  if (archiveId !== null && !selected) return missing
  return ok({
    title: filter(doc.title), markdown: filter(doc.markdown, true), version: doc.version, updated_at: doc.updated_at,
    share: active ? { share_id: active.id, contact_id: active.contact_id,
      recipient_label: labelFor(db, active.recipient_id), revision: active.revision } : null,
    thread_share_id: selected?.id ?? null,
    revision: selected?.revision ?? null,
    threads: selected ? threadViews(db, selected, userId, filter) : [],
    archives,
  })
}

function* cardPages(db, userId, after) {
  const page = db.prepare(`SELECT * FROM doc_share_cards WHERE user_id=? AND thread_id IS NOT NULL AND item_id>? ORDER BY item_id LIMIT ?`)
  for (let rows; (rows = page.all(userId, after, PAGE + 1)).length; after = rows.at(-1).item_id) yield* rows
}

function cardRouteResult(db, userId, cardId, body, filter, after) {
  const visible = []
  const rows = cardId
    ? db.prepare('SELECT * FROM doc_share_cards WHERE item_id=? AND user_id=? AND thread_id IS NOT NULL').all(cardId, userId)
    : cardPages(db, userId, after)
  for (const card of rows) {
    const share = db.prepare('SELECT * FROM doc_shares WHERE id=?').get(card.share_id)
    const doc = authorized(db, share)
    if (!doc) continue
    if (body) {
      if (!positive(body.alert_revision)) return invalid
      if (body.alert_revision !== card.alert_revision) return conflict('stale_alert')
      if (card.seen_revision < card.alert_revision) {
        markCardSeen(db, card.item_id, share.revision, Date.now())
        return { ...noContent, refreshUser: userId }
      }
      return noContent
    }
    visible.push(cardView(db, share, doc, card, filter))
    if (visible.length > PAGE) break
  }
  return cardId ? visible[0] ? ok(visible[0]) : missing :
    page('cards', visible, 'id')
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

function mutateThread(db, share, doc, actor, method, threadId, commentId, body, filter) {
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

function methodAllowed(route, method) {
  if (route.list || (route.cards && !route.cardId)) return method === 'GET'
  if (route.cards) return method === 'GET' || method === 'PATCH'
  if (route.grant) return method === (route.shareId ? 'DELETE' : 'POST')
  if (!route.threads) return method === 'GET'
  if (!route.threadId) return method === 'POST'
  if (!route.comments) return method === 'PATCH'
  return method === (route.commentId ? 'DELETE' : 'POST')
}

export function makeDocsShareHandler(ctx, enabled, origins) {
  const { db } = ctx
  const filter = makeShareFilter(origins)
  const run = db.transaction((req, res, who, route, params, body) => {
    recheckCaller(req)
    const { userId } = who
    const { list, cards, cardId, grant, docId, shareId, threadId, commentId } = route
    const cursor = params.get('cursor') ?? ''
    if (cursor.length > 128) return invalid
    if (list) return incomingList(db, userId, cursor, filter)
    if (cards) return cardRouteResult(db, userId, cardId, body, filter, cursor)
    if (grant) return shareId ? stopShare(db, userId, docId, shareId) : startShare(db, userId, docId, body)
    if (docId && req.method === 'GET') return ownerView(db, userId, docId, params, filter)
    const share = docId ? db.prepare('SELECT * FROM doc_shares WHERE id=? AND doc_id=? AND owner_id=?')
      .get(typeof body.share_id === 'string' ? body.share_id : '', docId, userId) :
      db.prepare('SELECT * FROM doc_shares WHERE id=? AND recipient_id=?').get(shareId, userId)
    const doc = authorized(db, share, true)
    if (!doc) return missing
    if (isPanicLocked(db, share.owner_id)) return { status: 423, body: { error: 'share_paused' } }
    if (req.method === 'GET') {
      // Hold the authority snapshot through serialization and enqueue.
      json(res, 200, { ...incomingSummary(db, share, doc, filter), markdown: filter(doc.markdown, true),
        threads: threadViews(db, share, userId, filter) })
      return null
    }
    return mutateThread(db, share, doc, userId, req.method, threadId, commentId, body, filter)
  }).immediate

  return async (req, res, url, who, rejectEarly, route) => {
    if (!enabled || who.kind !== 'client' || !methodAllowed(route, req.method)) return rejectEarly(req, res, 404, missing.body)
    const hasBody = req.method !== 'GET' && !(route.grant && req.method === 'DELETE')
    const result = run(req, res, who, route, url.searchParams, hasBody ? await readBody(req, { maxBytes: 32 * 1024 }) : null)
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
    else if (result) json(res, result.status, result.body)
  }
}
