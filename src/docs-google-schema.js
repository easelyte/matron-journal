import { parseUserSwitch, userSwitchCovers } from './user-switch.js'

// MATRON_GOOGLE_SHARE: as MATRON_PEOPLE_CHAT, with `1` for on and `0` for off.
export function parseGoogleShareSwitch(raw) {
  const v = raw === true ? 'on' : typeof raw === 'string' ? raw.trim() : ''
  return parseUserSwitch(v === '1' ? 'on' : v === '0' ? 'off' : v)
}

// Set once per database, and only when the helper is there to serve it.
const switches = new WeakMap()
export const enableGoogleShare = (db, value) => switches.set(db, value)
export const googleShareCovers = (db, userId) => userSwitchCovers(db, switches.get(db), userId)

// A file people can still open through access Matron gave.
export const HAS_ACCESS = "state!='stopped' AND (json_array_length(managed_permission_ids_json)>0 OR anyone IS NOT NULL)"

export function installGoogleShares(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS google_accounts(
      owner_id INTEGER NOT NULL, account_id TEXT NOT NULL, email TEXT NOT NULL, company TEXT NOT NULL, app_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('connected','needs_sign_in','disconnected')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(owner_id,account_id)
    );
    CREATE TABLE IF NOT EXISTS google_ops(
      op_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, after_op_id TEXT,
      owner_id INTEGER NOT NULL, device_id INTEGER NOT NULL, doc_id TEXT, doc_version INTEGER,
      account_id TEXT, file_id TEXT, kind TEXT NOT NULL, format TEXT, title TEXT, sha256 TEXT,
      payload_bytes BLOB, intent_json TEXT NOT NULL, signature TEXT, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','claimed','succeeded','partial','failed','expired')),
      claim_id TEXT, claimed_at INTEGER, finished_at INTEGER, result_json TEXT, error_json TEXT,
      source_markdown TEXT, updated_by TEXT, callback_hash TEXT, callback_used_at INTEGER, tap_error_json TEXT, device_token_hash TEXT, resolved_by TEXT, result_hash TEXT, resolution_notified INTEGER,
      UNIQUE(owner_id,request_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS google_ops_successor ON google_ops(after_op_id) WHERE after_op_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS google_pending_doc ON google_ops(owner_id,doc_id) WHERE state IN ('queued','claimed');
    CREATE INDEX IF NOT EXISTS google_pending_account ON google_ops(owner_id,account_id) WHERE state IN ('queued','claimed');
    CREATE INDEX IF NOT EXISTS google_ops_expiry ON google_ops(expires_at) WHERE state='queued';
    CREATE INDEX IF NOT EXISTS google_ops_finish ON google_ops(finished_at) WHERE finished_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS google_files(
      id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, doc_id TEXT NOT NULL, account_id TEXT NOT NULL,
      file_id TEXT NOT NULL, link TEXT NOT NULL, format TEXT NOT NULL, people_json TEXT NOT NULL,
      anyone TEXT, managed_permission_ids_json TEXT NOT NULL, sent_version INTEGER NOT NULL,
      sent_at INTEGER NOT NULL, sent_title TEXT, sent_sha256 TEXT, sent_markdown TEXT, baseline_json TEXT,
      checked_stamp_json TEXT, checked_at INTEGER, check_error TEXT, checked_access_json TEXT NOT NULL,
      access_recorded_at INTEGER, access_op_order INTEGER NOT NULL DEFAULT 0,
      checked_body_sha256 TEXT, checked_structure_sha256 TEXT, suggestions_pending INTEGER NOT NULL DEFAULT 0, review_revision INTEGER NOT NULL DEFAULT 0, shown_revision INTEGER,
      state TEXT NOT NULL CHECK(state IN ('active','agreed','stopped')), created_at INTEGER NOT NULL,
      agreed_at INTEGER, stopped_at INTEGER, UNIQUE(account_id,file_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS google_active_file ON google_files(owner_id,doc_id) WHERE state='active';
    CREATE TABLE IF NOT EXISTS google_publications(
      id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, doc_id TEXT NOT NULL, google_file_id TEXT NOT NULL,
      op_id TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, title TEXT NOT NULL, sent_at INTEGER NOT NULL,
      source_markdown TEXT NOT NULL, sha256 TEXT NOT NULL, recipient_label TEXT NOT NULL, updated_by TEXT
    );
    CREATE TABLE IF NOT EXISTS google_feedback(
      id TEXT PRIMARY KEY, google_file_id TEXT NOT NULL, kind TEXT NOT NULL, google_id TEXT,
      source_key TEXT NOT NULL, source_revision TEXT NOT NULL, shown_at INTEGER, author_label TEXT NOT NULL,
      quote TEXT, text TEXT NOT NULL, old_text TEXT, new_text TEXT, source_range_json TEXT, google_url TEXT,
      occurred_at INTEGER NOT NULL, first_seen_at INTEGER NOT NULL, state TEXT NOT NULL, used_version INTEGER,
      answered_at INTEGER, missing_at INTEGER, origin TEXT NOT NULL, thread_id TEXT, resolved_at INTEGER,
      UNIQUE(google_file_id,source_key)
    );
    CREATE INDEX IF NOT EXISTS google_feedback_live ON google_feedback(google_file_id) WHERE missing_at IS NULL;
    CREATE TABLE IF NOT EXISTS google_review_drafts(
      id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, doc_id TEXT NOT NULL, google_file_id TEXT NOT NULL,
      convo_id TEXT NOT NULL, point_revisions_json TEXT NOT NULL, base_version INTEGER NOT NULL,
      prepared_version INTEGER, outcomes_json TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS google_reply_drafts(
      id TEXT PRIMARY KEY, review_id TEXT, point_id TEXT NOT NULL, google_file_id TEXT NOT NULL,
      thread_id TEXT NOT NULL, text TEXT NOT NULL, prepared_version INTEGER, revision INTEGER NOT NULL,
      state TEXT NOT NULL, sent_google_id TEXT, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS google_agreed_pdfs(
      google_file_id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, doc_id TEXT NOT NULL, version INTEGER NOT NULL,
      content_revision TEXT NOT NULL, sha256 TEXT NOT NULL, byte_count INTEGER NOT NULL, pdf_bytes BLOB NOT NULL,
      saved_at INTEGER NOT NULL, recipient_label TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS google_doc_state(
      owner_id INTEGER NOT NULL, doc_id TEXT NOT NULL, current_file_id TEXT, new_round_at INTEGER,
      feedback_item_id TEXT, alert_revision INTEGER NOT NULL DEFAULT 0, seen_revision INTEGER,
      deleted_at INTEGER, PRIMARY KEY(owner_id,doc_id)
    );
    CREATE TABLE IF NOT EXISTS google_resolutions(
      owner_id INTEGER NOT NULL, request_id TEXT NOT NULL, op_id TEXT NOT NULL, outcome TEXT NOT NULL,
      PRIMARY KEY(owner_id,request_id)
    );
    CREATE TABLE IF NOT EXISTS google_local_actions(
      owner_id INTEGER NOT NULL, device_id INTEGER NOT NULL, mutation_key TEXT NOT NULL, doc_id TEXT NOT NULL,
      kind TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id,device_id,mutation_key)
    );
    CREATE TABLE IF NOT EXISTS google_checks(
      google_file_id TEXT PRIMARY KEY, version INTEGER NOT NULL, stamp_json TEXT NOT NULL, snapshot_json TEXT NOT NULL,
      access_json TEXT NOT NULL, suggestions TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS google_asks(
      id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, device_id INTEGER NOT NULL, doc_id TEXT NOT NULL, convo_id TEXT NOT NULL,
      item_id TEXT NOT NULL UNIQUE, account_id TEXT, email TEXT NOT NULL, request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL, closed_at INTEGER, UNIQUE(owner_id,device_id,request_key)
    );
    CREATE TRIGGER IF NOT EXISTS google_feedback_doc_deleted AFTER DELETE ON docs BEGIN
      DELETE FROM google_checks WHERE google_file_id IN (SELECT id FROM google_files WHERE owner_id=OLD.user_id AND doc_id=OLD.id);
      UPDATE google_asks SET state='cancelled',closed_at=unixepoch('subsec')*1000
        WHERE owner_id=OLD.user_id AND doc_id=OLD.id AND state='open';
    END;
    ${['INSERT', 'UPDATE OF archived_at'].map((event, index) => `
      CREATE TRIGGER IF NOT EXISTS google_archive_${index} AFTER ${event} ON convo_archive
      WHEN NEW.archived_at IS NOT NULL BEGIN
        UPDATE google_asks SET state='cancelled',closed_at=NEW.archived_at
          WHERE owner_id=NEW.user_id AND convo_id=NEW.convo_id AND state='open';
        UPDATE google_review_drafts SET state='cancelled'
          WHERE owner_id=NEW.user_id AND convo_id=NEW.convo_id AND state IN ('requested','ready');
      END;
    `).join('')}
    CREATE TRIGGER IF NOT EXISTS google_doc_deleted AFTER DELETE ON docs
    WHEN EXISTS (SELECT 1 FROM google_doc_state WHERE owner_id=OLD.user_id AND doc_id=OLD.id)
      OR EXISTS (SELECT 1 FROM google_ops WHERE owner_id=OLD.user_id AND doc_id=OLD.id)
    BEGIN
      INSERT INTO google_doc_state(owner_id,doc_id,deleted_at) VALUES(OLD.user_id,OLD.id,unixepoch('subsec')*1000)
        ON CONFLICT(owner_id,doc_id) DO UPDATE SET deleted_at=excluded.deleted_at;
      DELETE FROM google_feedback WHERE google_file_id IN (SELECT id FROM google_files WHERE owner_id=OLD.user_id AND doc_id=OLD.id);
      DELETE FROM google_reply_drafts WHERE google_file_id IN (SELECT id FROM google_files WHERE owner_id=OLD.user_id AND doc_id=OLD.id);
      DELETE FROM google_review_drafts WHERE owner_id=OLD.user_id AND doc_id=OLD.id;
      DELETE FROM google_publications WHERE owner_id=OLD.user_id AND doc_id=OLD.id;
      DELETE FROM google_agreed_pdfs WHERE owner_id=OLD.user_id AND doc_id=OLD.id;
      DELETE FROM google_local_actions WHERE owner_id=OLD.user_id AND doc_id=OLD.id;
      UPDATE google_files SET baseline_json=NULL,sent_markdown=NULL,sent_title=NULL WHERE owner_id=OLD.user_id AND doc_id=OLD.id;
      UPDATE google_ops SET state='failed',finished_at=unixepoch('subsec')*1000,
        payload_bytes=NULL,source_markdown=NULL,intent_json='{}',
        error_json=CASE WHEN after_op_id IS NULL THEN '{"code":"file_deleted","retry_after_ms":null,"email":null}'
          ELSE '{"code":"dependency_failed","retry_after_ms":null,"email":null}' END
        WHERE owner_id=OLD.user_id AND doc_id=OLD.id AND kind!='stop' AND state='queued';
      UPDATE google_ops SET intent_json='{}',result_json=NULL,title=NULL,sha256=NULL,tap_error_json=NULL
        WHERE owner_id=OLD.user_id AND doc_id=OLD.id AND state NOT IN ('queued','claimed');
    END;
  `)
  // Recover authorship from the exact published revision when it is still retained.
  for (const [table, version] of [['google_publications', 'version'], ['google_ops', 'doc_version']]) {
    if (db.pragma(`table_info(${table})`).some(column => column.name === 'updated_by')) continue
    db.transaction(() => {
      db.exec(`ALTER TABLE ${table} ADD COLUMN updated_by TEXT;
        UPDATE ${table} AS g SET updated_by=(
          SELECT d.updated_by FROM docs d WHERE d.user_id=g.owner_id AND d.id=g.doc_id AND d.version=g.${version}
          UNION ALL
          SELECT v.updated_by FROM doc_versions v JOIN docs d ON d.id=v.doc_id
            WHERE d.user_id=g.owner_id AND v.doc_id=g.doc_id AND v.version=g.${version}
        ) WHERE g.source_markdown IS NOT NULL;`)
    }).immediate()
  }
  if (!db.pragma('table_info(google_files)').some(column => column.name === 'access_recorded_at')) {
    db.transaction(() => {
      db.exec(`ALTER TABLE google_files ADD COLUMN access_recorded_at INTEGER;
        ALTER TABLE google_files ADD COLUMN access_op_order INTEGER NOT NULL DEFAULT 0;
        UPDATE google_files AS f SET access_recorded_at=checked_at, access_op_order=COALESCE((
          SELECT MAX(o.rowid) FROM google_ops o WHERE o.owner_id=f.owner_id AND o.doc_id=f.doc_id
            AND o.account_id=f.account_id AND o.file_id=f.file_id AND o.finished_at IS NOT NULL
            AND (o.kind='set_access' AND json_extract(o.result_json,'$.data.stamp') IS NOT NULL
              OR o.kind IN ('stop','agree') AND json_extract(o.result_json,'$.data.access') IS NOT NULL)
        ),0);`)
    }).immediate()
  }
}

export function googleDeleteBlocked(db, owner, doc, now) {
  return !!db.prepare(`SELECT 1 FROM google_ops WHERE owner_id=? AND doc_id=? AND (state='claimed' OR (state='queued' AND expires_at>?))
    UNION ALL SELECT 1 FROM google_files WHERE owner_id=? AND doc_id=? AND ${HAS_ACCESS} LIMIT 1`).get(owner, doc, now, owner, doc)
}

// A document that was deleted and put back starts anew with Google. A file
// people can still open stays its current one, so that it can be stopped.
export function googleDocRestored(db, owner, doc, now) {
  if (db.prepare(`SELECT 1 FROM google_files WHERE owner_id=? AND doc_id=? AND ${HAS_ACCESS} LIMIT 1`).get(owner, doc)) {
    db.prepare('UPDATE google_doc_state SET deleted_at=NULL WHERE owner_id=? AND doc_id=?').run(owner, doc)
    return
  }
  db.prepare("UPDATE google_files SET state='stopped',stopped_at=? WHERE owner_id=? AND doc_id=? AND state!='stopped'").run(now, owner, doc)
  db.prepare(`UPDATE items SET state='closed',awaiting=NULL,resolution='cancelled',closed_at=?,updated_at=? WHERE state='open'
    AND id=(SELECT feedback_item_id FROM google_doc_state WHERE owner_id=? AND doc_id=?)`).run(now, now, owner, doc)
  db.prepare('DELETE FROM google_doc_state WHERE owner_id=? AND doc_id=?').run(owner, doc)
}
