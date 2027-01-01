// Recently deleted documents: the owner's list, putting one back, and what a
// delete would take away for good. For the owner's own apps only.
import { DELETED_KEEP_MS, putBackDoc } from './docs-deleted-store.js'
import { googleDeleteBlocked, googleDocRestored } from './docs-google-schema.js'
import {
  currentShare, deviceExists, docChanged, docHomeRefusal, docRow, findMutation, homeOf, missing, NO_HOME, ORIGIN_FIELDS,
  ORIGIN_JOINS, originOf, remember, requestHash, summary, validate,
} from './docs.js'
import { ORIGIN_SIEVE } from './missions.js'

export function listDeletedDocs(db, who, now = Date.now()) {
  if (who.kind !== 'client' || !deviceExists(db, who)) return missing
  const rows = db.prepare(`SELECT v.id, v.title, v.deleted_at, v.updated_at, v.home_kind, v.home_id, ${ORIGIN_FIELDS}
    FROM docs_deleted v ${ORIGIN_JOINS} WHERE v.user_id=@owner AND v.deleted_at>@after
    ORDER BY v.deleted_at DESC, v.rowid DESC`).all({ owner: who.userId, after: now - DELETED_KEEP_MS })
  return { status: 200, body: { docs: rows.map((row) => {
    const home = homeOf(row)
    return { id: row.id, title: row.title, deleted_at: row.deleted_at, expires_at: row.deleted_at + DELETED_KEEP_MS,
      updated_at: row.updated_at, home_kind: home.kind, home_id: home.id, ...originOf(row) }
  }) } }
}

// Where it was, unless that is gone or closed: then it has no home, like one
// its owner started. The chat it came from stays on record, for privacy, and a
// private mission stays its home even when closed: that is what keeps it unshared.
function homeNow(db, { user_id: owner, home_kind: kind, home_id: id }) {
  const there = kind === 'chat' ? db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?').get(id, owner) :
    db.prepare(`SELECT 1 FROM missions m WHERE m.id=? AND m.user_id=? AND (m.state='open' OR NOT ${ORIGIN_SIEVE})`).get(id, owner)
  return there ? { kind, id } : NO_HOME
}

export function restoreDeletedDoc(db, who, docId, body) {
  return db.transaction(() => {
    if (who.kind !== 'client' || !deviceExists(db, who)) return missing
    const now = Date.now()
    const kept = db.prepare('SELECT user_id, home_kind, home_id FROM docs_deleted WHERE id=? AND user_id=? AND deleted_at>?')
      .get(docId, who.userId, now - DELETED_KEEP_MS)
    const prior = findMutation(db, who, body.mutation_key, now)
    if (!kept && prior?.doc_id !== docId) return missing
    const fields = validate('UNDELETE', body)
    if (fields.status) return fields
    const hash = requestHash(['UNDELETE', docId, body.mutation_key])
    if (prior) {
      if (prior.request_hash !== hash) return { status: 409, body: { error: 'mutation_key_reused' } }
      // Deleted again since: that delete took the saved answer.
      return prior.summary === null ? missing : { status: prior.status, body: { doc: JSON.parse(prior.summary) } }
    }
    const home = homeNow(db, kept)
    const full = docHomeRefusal(db, who.userId, home)
    if (full) return full
    putBackDoc(db, docId, home)
    // Its comments are gone, so no earlier share has anything to look back at.
    db.prepare("UPDATE doc_shares SET end_reason='deleted' WHERE doc_id=? AND owner_id=? AND ended_at IS NOT NULL").run(docId, who.userId)
    googleDocRestored(db, who.userId, docId, now)
    const row = docRow(db, who, docId)
    const doc = summary(row)
    remember(db, who, body.mutation_key, hash, row, 200, doc, now)
    return { status: 200, body: { doc }, frame: docChanged(row), deletedChanged: true }
  }).immediate()
}

// What the person is told before they delete one: who can open it, and what a
// restore won't bring back.
export function docDeletion(db, who, docId, docShare) {
  return db.transaction(() => {
    if (who.kind !== 'client' || !deviceExists(db, who) || !docRow(db, who, docId)) return missing
    const share = docShare ? currentShare(db, who.userId, docId) : null
    const comments = db.prepare(`SELECT count(*) FROM doc_comments c JOIN doc_shares s ON s.id=c.share_id
      WHERE s.doc_id=? AND s.owner_id=? AND c.text IS NOT NULL`).pluck().get(docId, who.userId)
    const suggestions = db.prepare(`SELECT count(*) FROM google_feedback p JOIN google_doc_state d ON d.current_file_id=p.google_file_id
      WHERE d.owner_id=? AND d.doc_id=? AND p.kind='suggestion' AND p.missing_at IS NULL AND p.resolved_at IS NULL
        AND p.state IN ('new','seen')`).pluck().get(who.userId, docId)
    return { status: 200, body: {
      google: googleDeleteBlocked(db, who.userId, docId, Date.now()) ? 'shared' : 'none',
      people: share ? [{ name: share.recipient_label }] : [],
      comments, open_suggestions: suggestions,
    } }
  })()
}
