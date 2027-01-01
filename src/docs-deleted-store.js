// Where a deleted document waits for its owner to want it back
// (src/docs-deleted.js). Tables of their own, so that no list, share or agent
// route can come across one. Apart from that file because src/docs.js and
// src/db.js, which it is built on, need this part.
export const DELETED_KEEP_MS = 30 * 86400 * 1000
export const DELETED_MAX = 200

// Everything of a document but the sitting its last save belonged to.
const DOC = `id,user_id,home_kind,home_id,origin_convo_id,title,markdown,bytes,version,updated_at,
  updated_convo_id,updated_device_id,updated_by,updated_share_id,outside_text`
const VERSION = `doc_id,version,title,markdown,bytes,updated_at,updated_convo_id,updated_device_id,
  updated_by,updated_share_id,outside_text`

export function installDeletedDocs(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS docs_deleted(
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      home_kind TEXT NOT NULL,
      home_id TEXT NOT NULL,
      origin_convo_id TEXT NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      version INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_convo_id TEXT NOT NULL,
      updated_device_id INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      updated_share_id TEXT,
      outside_text INTEGER NOT NULL,
      deleted_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_docs_deleted_user ON docs_deleted(user_id, deleted_at);
    CREATE TABLE IF NOT EXISTS docs_deleted_versions(
      doc_id TEXT NOT NULL REFERENCES docs_deleted(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_convo_id TEXT NOT NULL,
      updated_device_id INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      updated_share_id TEXT,
      outside_text INTEGER NOT NULL,
      PRIMARY KEY(doc_id, version)
    );
  `)
}

// Call inside the transaction that deletes the document, before it does.
export function keepDeletedDoc(db, userId, docId, now) {
  db.prepare(`INSERT INTO docs_deleted(${DOC},deleted_at) SELECT ${DOC},? FROM docs WHERE id=?`).run(now, docId)
  db.prepare(`INSERT INTO docs_deleted_versions(${VERSION}) SELECT ${VERSION} FROM doc_versions WHERE doc_id=?`).run(docId)
  db.prepare(`DELETE FROM docs_deleted WHERE id IN (
    SELECT id FROM docs_deleted WHERE user_id=? ORDER BY deleted_at DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(userId, DELETED_MAX)
}

export function putBackDoc(db, docId, home) {
  db.prepare(`INSERT INTO docs(${DOC}) SELECT ${DOC} FROM docs_deleted WHERE id=?`).run(docId)
  db.prepare('UPDATE docs SET home_kind=?,home_id=? WHERE id=?').run(home.kind, home.id, docId)
  db.prepare(`INSERT INTO doc_versions(${VERSION}) SELECT ${VERSION} FROM docs_deleted_versions WHERE doc_id=?`).run(docId)
  db.prepare('DELETE FROM docs_deleted WHERE id=?').run(docId)
}

// → the owners whose list got shorter.
export function sweepDeletedDocs(db, now = Date.now()) {
  return [...new Set(db.prepare('DELETE FROM docs_deleted WHERE deleted_at<=? RETURNING user_id').pluck().all(now - DELETED_KEEP_MS))]
}
