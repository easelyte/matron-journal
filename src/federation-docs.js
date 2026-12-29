import { getContactRaw, isLiveRemote, remoteContactRaw } from './contacts.js'
import { authorized, incomingSummary, incomingView, INCOMING, mutateThread } from './docs-share-http.js'
import { markCardSeen, publishDocShareCard, saveRemoteDocCard } from './docs-share-cards.js'
import { makeShareFilter } from './docs-share-markdown.js'
import { checkShare, endDocShare, endInboxShare } from './docs-share-state.js'
import { importPublicKey, newOpId, signEnvelope } from './federation-envelope.js'
import { journalAllowed } from './federation-identity.js'
import { RECEIPT_TTL_MS } from './federation-inbound.js'
import { enqueue } from './federation-outbox.js'
import { isPanicLocked } from './panic.js'

const FEATURE = 'docs_share_v1'
const MAX_ANSWER = 512 * 1024
const REF = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const OFFER = 'doc.offer'
const CHANGED = 'doc.changed'
const END = 'doc.end'
const READ = 'doc.read'
const WRITE = 'doc.write'
const missing = { status: 404, body: { error: 'not_found' } }
const unsupported = { status: 409, body: { error: 'peer_unsupported', message: "Their journal can't share documents yet" } }
const unavailable = { status: 503, body: { error: 'peer_unreachable', message: "Their journal can't be reached right now" } }
const directReply = result => result.status < 400 ? { status: 200, body: { ok: true, result } } : {
  status: result.status, body: result.ended ? { error: 'share_ended' } : result.body,
}
const fail = code => { throw new Error(code) }
const integer = n => Number.isSafeInteger(n) && n > 0
const ref = value => typeof value === 'string' && REF.test(value)
const split = address => [address.slice(0, address.indexOf('@')), address.slice(address.indexOf('@') + 1)]
const subject = id => 'doc:' + id

// Outbound notices contain only opaque IDs, sequence numbers and timestamps.
// Content travels in direct requests/answers and never enters the outbox.
export function makeDocFederation(ctx, { federation, client, enabled, origins, observePeerKey }) {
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

  function entry(userId, id) { return inboxEntry.get(userId, id) }
  function current(userId, id) {
    const row = entry(userId, id)
    if (!row || row.ended_at !== null) return null
    const contact = getContactRaw(db, userId, row.contact_id)
    if (isLiveRemote(db, contact) && journalAllowed(federation, contact.peer_journal)) return { ...row, contact }
    endInboxShare(db, row)
    return null
  }

  async function probe(contact, discovered = new Map(), recheck = () => {}, ending = false) {
    const { peer_journal: host, peer_journal_key: key } = contact
    if (!journalAllowed(federation, host)) return { key, error: missing }
    let identity
    try {
      if (!discovered.has(host)) discovered.set(host, client.fetchWellKnown(host))
      identity = await discovered.get(host)
    } catch (error) {
      // A server without well-known support also cannot share documents.
      return { key, error: error.message === 'bad_well_known' && error.why === 'status 404' ? unsupported : unavailable }
    }
    recheck()
    const now = getContactRaw(db, contact.user_id, contact.id)
    if (now?.peer_journal_key !== key || peerRow.get(host)?.key_pub !== key || (!ending && !isLiveRemote(db, now))) {
      return { key, error: missing }
    }
    if (identity.journal !== host) return { key, error: unavailable }
    if (identity.pub !== key) {
      observePeerKey(host, identity.pub)
      return { key, error: missing }
    }
    const supported = Array.isArray(identity.features) && identity.features.includes(FEATURE)
    return { key, ...(ending || supported ? {} : { error: unsupported }) }
  }

  function sendNotice(share, contact, op, extra = {}) {
    const from = `${nameByUser.get(share.owner_id)}@${federation.host}`
    const to = `${contact.peer_user}@${contact.peer_journal}`
    const ended = op === END
    return enqueue(db, { userId: share.owner_id, from, to, op,
      subject: subject(share.id), urgent: ended, cancelSubject: ended,
      body: { share_id: share.id, revision: share.revision, ...extra }, meta: { key: share.remote_key } })
  }

  function queueOffer(share, contact) {
    sendNotice(share, contact, OFFER, { created_at: share.created_at })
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
        db.prepare('INSERT INTO doc_share_inbox(id,contact_id,user_id,revision) VALUES(?,?,?,?)')
          .run(id, contact.id, contact.user_id, revision)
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

  function authorizeDirect(envelope, peer) {
    const contact = party(envelope, peer)
    const id = envelope.body?.share_id
    if (!ref(id)) fail('malformed')
    const share = ownerShare.get(id)
    if (!share || share.owner_id !== contact.user_id || share.contact_id !== contact.id || share.remote_key !== peer.key_pub) {
      return { refusal: { ...missing, ended: true } }
    }
    const doc = authorized(db, share, true)
    if (!doc) return { refusal: { ...missing, ended: true } }
    if (!enabled) fail('feature_off')
    if (isPanicLocked(db, share.owner_id)) return { refusal: { status: 423, body: { error: 'share_paused' } } }
    // A remote author has no local user row. The contact ID scopes their
    // writes and retry keys across shares without borrowing a user ID.
    return { share, doc, actor: contact.id }
  }

  function read({ envelope, peer }) {
    const { share, doc, actor, refusal } = authorizeDirect(envelope, peer)
    if (refusal) return refusal
    const { mode } = envelope.body
    let body
    if (mode === 'full') body = incomingView(db, share, doc, actor, filter)
    else if (mode === 'summary') body = incomingSummary(db, share, doc, filter)
    else if (mode === 'card') {
      const alert = latestAlert.get(share.id, share.owner_id)
      body = { ...incomingSummary(db, share, doc, filter), thread_id: alert?.thread_id ?? null,
        alert_revision: alert?.result_revision ?? 0 }
    } else fail('malformed')
    const result = { status: 200, body }
    if (Buffer.byteLength(JSON.stringify({ ok: true, result })) > MAX_ANSWER) fail('answer_too_large')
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

  const errors = {
    malformed: 400, not_contact: 403, offer_expired: 410, inbox_full: 413, answer_too_large: 413, feature_off: 503,
  }
  function after({ envelope }) {
    publishDocShareCard(ctx, effects.get(envelope))
  }
  const notice = {
    bindParties: true, recheckReceipt: true, errors, after, apply: applyNotice,
    beforeReceipt({ envelope, peer }) {
      const contact = party(envelope, peer, envelope.op === END)
      const prior = entry(contact.user_id, envelope.body?.share_id ?? '')
      if (prior?.ended_at != null) return { ended: true }
      if (!enabled && envelope.op !== END) fail('feature_off')
    },
  }

  async function direct(userId, id, request, recheck, discovered) {
    if (!ref(id)) return missing
    const row = current(userId, id)
    if (!row) return missing
    const { contact } = row
    if (!request.mode && request.body.share_id !== id) return missing
    const support = await probe(contact, discovered, recheck)
    recheck()
    if (!current(userId, id)) return missing
    if (support.error) return support.error === missing ? missing : unavailable
    const peer = peerRow.get(contact.peer_journal)
    const fields = request.body
    const write = fields && {
      method: request.method, thread: request.threadId ?? null, comment: request.commentId ?? null,
      fields: { mutation_key: fields.mutation_key ?? null, text: fields.text ?? null, base_version: fields.base_version ?? null,
        anchor: fields.anchor == null ? null : { quote: fields.anchor.quote ?? null, occurrence: fields.anchor.occurrence ?? null,
          occurrences: fields.anchor.occurrences ?? null }, state: fields.state ?? null },
    }
    let response
    try {
      const envelope = signEnvelope({ from: `${nameByUser.get(userId)}@${federation.host}`,
        to: `${contact.peer_user}@${contact.peer_journal}`, op: request.mode ? READ : WRITE, id: newOpId(),
        body: { share_id: id, ...(write ?? { mode: request.mode }) } }, federation.key.privateKey)
      response = await client.postEnvelope(peer.base_url, envelope, importPublicKey(peer.key_pub), { maxBytes: MAX_ANSWER })
    } catch { response = null }
    recheck()
    const live = current(userId, id)
    if (!live) return missing
    if (!response?.signed) return unavailable
    const error = response.body?.error
    if (error === 'share_ended' || (response.status === 403 &&
        ['not_contact', 'not_here', 'peer_refused', 'bad_signature', 'unknown_journal'].includes(error))) {
      endInboxShare(db, live)
      return missing
    }
    if (response.status !== 200 || response.body?.ok !== true) {
      if (error === 'answer_too_large') return { status: 413, body: { error, limit: MAX_ANSWER } }
      if ([400, 404, 409, 413, 423].includes(response.status) && error !== 'unknown_op') {
        return { status: response.status, body: response.body }
      }
      return unavailable
    }
    const result = response.body.result
    if (!result?.body || !integer(result.status)) return unavailable
    if (request.mode && result.status === 200) {
      if (result.body.share_id !== id || !integer(result.body.revision) || result.body.revision < live.revision) return unavailable
    }
    return result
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
      if (!enabled && row.op !== END) return 'feature_off'
      const meta = JSON.parse(row.meta)
      const share = noticeShare(row)
      if (!allowed({ ...row, meta }, share)) return
      db.prepare(`UPDATE fed_outbox SET meta=json_set(meta,'$.frozen',1) WHERE seq=? AND state='queued'`).run(row.seq)
      const contact = getContactRaw(db, share.owner_id, share.contact_id)
      const { error } = await probe(contact, new Map(), undefined, row.op === END)
      if (!error || error === missing) return
      if (error === unsupported && row.op === OFFER) {
        endDocShare(db, share.id, 'unsupported')
        return
      }
      return error.body.error
    },
    onSend(d, row) {
      if (row.op === OFFER) db.prepare('UPDATE doc_shares SET remote_sent=1 WHERE id=?')
        .run(JSON.parse(row.body).share_id)
    },
    stillAllowed(d, row) { return allowed(row, noticeShare(row)) },
    onAcked(d, row, ack) {
      if (row.op !== END && ack?.active !== true) endDocShare(db, noticeShare(row)?.id, 'refused')
    },
    onDead(d, row, { status }) {
      if (row.op !== END && (row.op === OFFER || (status >= 400 && status < 500))) {
        endDocShare(db, noticeShare(row)?.id, 'refused')
      }
    },
  }

  return {
    entry, current, direct, probe, queueOffer, queueNotice,
    sweep() {
      for (const share of db.prepare('SELECT * FROM doc_shares WHERE remote_key IS NOT NULL AND ended_at IS NULL').all()) {
        const { reason } = checkShare(db, share)
        if (reason) endDocShare(db, share.id, reason)
      }
    },
    prune() { db.prepare('DELETE FROM doc_share_inbox WHERE ended_at<? AND notice_pending=0').run(Date.now() - RECEIPT_TTL_MS) },
    inbound: {
      [OFFER]: notice, [CHANGED]: notice, [END]: notice,
      [READ]: { errors, fresh: true, reply: directReply, apply: read },
      [WRITE]: { errors, bindParties: true, recheckReceipt: true, keepReceipt: result => result.status < 400,
        beforeReceipt({ envelope, peer }) { return authorizeDirect(envelope, peer).refusal },
        reply: directReply, apply: write, after },
    },
    outbound: { [OFFER]: hooks, [CHANGED]: hooks, [END]: hooks },
  }
}
