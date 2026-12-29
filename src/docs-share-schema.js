// The grant survives document deletion as an opaque tombstone. Local inbox
// reads use its recipient index. Remote recipients have a content-free inbox.
export function installDocShares(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS doc_shares(
      id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      owner_id INTEGER NOT NULL,
      contact_id TEXT NOT NULL,
      peer_contact_id TEXT,
      recipient_id INTEGER,
      base_version INTEGER NOT NULL,
      request_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      ended_at INTEGER,
      end_reason TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      notice_pending INTEGER NOT NULL DEFAULT 1,
      UNIQUE(owner_id, request_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS doc_share_live ON doc_shares(doc_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_share_recipient ON doc_shares(recipient_id, id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_share_contact ON doc_shares(contact_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_share_peer_contact ON doc_shares(peer_contact_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_share_archive ON doc_shares(doc_id, ended_at);
    CREATE INDEX IF NOT EXISTS doc_share_notice ON doc_shares(id) WHERE notice_pending=1;

    CREATE TABLE IF NOT EXISTS doc_threads(
      id TEXT PRIMARY KEY,
      share_id TEXT NOT NULL REFERENCES doc_shares(id),
      author_id INTEGER NOT NULL,
      quote TEXT NOT NULL,
      occurrence INTEGER NOT NULL,
      occurrences INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'open',
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS doc_thread_share ON doc_threads(share_id);
    CREATE TABLE IF NOT EXISTS doc_comments(
      id TEXT PRIMARY KEY,
      share_id TEXT NOT NULL REFERENCES doc_shares(id),
      thread_id TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      text TEXT,
      request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      result_revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(share_id, author_id, request_key)
    );
    CREATE INDEX IF NOT EXISTS doc_comment_thread ON doc_comments(thread_id);
    CREATE INDEX IF NOT EXISTS doc_comment_rate ON doc_comments(author_id, created_at);
    CREATE TABLE IF NOT EXISTS doc_share_cards(
      item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      doc_id TEXT NOT NULL,
      share_id TEXT REFERENCES doc_shares(id),
      thread_id TEXT,
      comment_id TEXT,
      alert_revision INTEGER NOT NULL DEFAULT 0,
      seen_revision INTEGER NOT NULL DEFAULT 0,
      seen_through INTEGER NOT NULL DEFAULT 0,
      UNIQUE(user_id, doc_id)
    );
    CREATE INDEX IF NOT EXISTS doc_card_share ON doc_share_cards(share_id);
    CREATE INDEX IF NOT EXISTS doc_card_doc ON doc_share_cards(doc_id);

    CREATE TRIGGER IF NOT EXISTS doc_shares_end_cards AFTER UPDATE OF ended_at ON doc_shares
    WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
      UPDATE doc_share_cards SET share_id=NULL, thread_id=NULL, comment_id=NULL WHERE share_id=NEW.id;
    END;
    -- The ordinary contact end transaction (including a re-add, which can
    -- reuse its contact rows) cannot commit with a share still active.
    CREATE TRIGGER IF NOT EXISTS doc_shares_contact_end AFTER UPDATE OF state, peer_journal_key ON contacts
    WHEN OLD.state='active' AND (NEW.state<>'active' OR OLD.peer_journal_key IS NOT NEW.peer_journal_key) BEGIN
      UPDATE doc_shares SET ended_at=NEW.updated_at, revision=revision+1, notice_pending=1,
        end_reason=CASE WHEN NEW.state='blocked' THEN 'blocked' ELSE 'contact_removed' END
        WHERE ended_at IS NULL AND (contact_id=OLD.id OR peer_contact_id=OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS doc_shares_contact_delete AFTER DELETE ON contacts BEGIN
      UPDATE doc_shares SET ended_at=CAST(unixepoch('subsec')*1000 AS INTEGER), end_reason='contact_removed',
        revision=revision+1, notice_pending=1
        WHERE ended_at IS NULL AND (contact_id=OLD.id OR peer_contact_id=OLD.id);
    END;
    ${['INSERT', 'UPDATE OF cleared_at'].map((event, i) => `
      CREATE TRIGGER IF NOT EXISTS doc_share_pause_${i} AFTER ${event} ON panic_locks BEGIN
        UPDATE doc_shares SET revision=revision+1, notice_pending=1 WHERE owner_id=NEW.user_id AND ended_at IS NULL;
      END;`).join('')}
    CREATE TRIGGER IF NOT EXISTS doc_shares_doc_delete BEFORE DELETE ON docs BEGIN
      UPDATE doc_shares SET ended_at=CAST(unixepoch('subsec')*1000 AS INTEGER), end_reason='deleted',
        revision=revision+1, notice_pending=1 WHERE doc_id=OLD.id AND ended_at IS NULL;
      DELETE FROM doc_comments WHERE share_id IN (SELECT id FROM doc_shares WHERE doc_id=OLD.id);
      DELETE FROM doc_threads WHERE share_id IN (SELECT id FROM doc_shares WHERE doc_id=OLD.id);
      DELETE FROM doc_share_cards WHERE doc_id=OLD.id;
    END;
  `)
  const has = (table, name) => db.pragma(`table_info(${table})`).some(column => column.name === name)
  if (has('doc_shares', 'doc_alias') || has('doc_comments', 'status') || !has('doc_share_cards', 'seen_through')) {
    db.transaction(() => {
      db.exec('DROP INDEX IF EXISTS doc_share_alias')
      for (const [table, column] of [['doc_shares', 'doc_alias'], ['doc_shares', 'peer_key'], ['doc_comments', 'status']]) {
        if (has(table, column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
      }
      if (!has('doc_share_cards', 'seen_through')) db.exec(`
        ALTER TABLE doc_share_cards ADD COLUMN seen_through INTEGER NOT NULL DEFAULT 0;
        UPDATE doc_share_cards SET seen_through=COALESCE(
          (SELECT revision FROM doc_shares WHERE id=share_id), 0) WHERE seen_revision=alert_revision;
      `)
    }).immediate()
  }
  if (!has('doc_shares', 'remote_key')) db.exec('ALTER TABLE doc_shares ADD COLUMN remote_key TEXT')
  if (!has('doc_shares', 'remote_sent')) db.exec('ALTER TABLE doc_shares ADD COLUMN remote_sent INTEGER NOT NULL DEFAULT 0')
  if (!has('doc_share_cards', 'remote_share_id')) db.exec(`
    ALTER TABLE doc_share_cards ADD COLUMN remote_share_id TEXT;
    DROP INDEX IF EXISTS doc_card_page;
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS doc_share_inbox(
      id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      alert_revision INTEGER NOT NULL DEFAULT 0,
      ended_at INTEGER,
      notice_pending INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id,id)
    );
    CREATE INDEX IF NOT EXISTS doc_inbox_contact ON doc_share_inbox(contact_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_inbox_page ON doc_share_inbox(user_id,id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_inbox_pending ON doc_share_inbox(id) WHERE notice_pending=1;
    CREATE INDEX IF NOT EXISTS doc_share_remote ON doc_shares(contact_id) WHERE remote_key IS NOT NULL AND ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_card_page ON doc_share_cards(user_id, item_id)
      WHERE thread_id IS NOT NULL OR remote_share_id IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS doc_inbox_end_cards AFTER UPDATE OF ended_at ON doc_share_inbox
    WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
      UPDATE doc_share_cards SET remote_share_id=NULL WHERE user_id=NEW.user_id AND remote_share_id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS doc_inbox_contact_end AFTER UPDATE OF state, peer_journal_key ON contacts
    WHEN OLD.state='active' AND (NEW.state<>'active' OR OLD.peer_journal_key IS NOT NEW.peer_journal_key) BEGIN
      UPDATE doc_share_inbox SET ended_at=NEW.updated_at, revision=revision+1, notice_pending=1
        WHERE ended_at IS NULL AND contact_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS doc_inbox_contact_delete AFTER DELETE ON contacts BEGIN
      UPDATE doc_share_inbox SET ended_at=CAST(unixepoch('subsec')*1000 AS INTEGER), revision=revision+1, notice_pending=1
        WHERE ended_at IS NULL AND contact_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS doc_shares_peer_key_end AFTER UPDATE OF key_pub, state ON fed_peers
    WHEN NEW.key_pub IS NOT OLD.key_pub OR (OLD.state='active' AND NEW.state<>'active') BEGIN
      UPDATE doc_shares SET ended_at=CAST(unixepoch('subsec')*1000 AS INTEGER), end_reason='contact_removed',
        revision=revision+1, notice_pending=1 WHERE ended_at IS NULL AND remote_key IS NOT NULL AND contact_id IN
        (SELECT id FROM contacts WHERE peer_journal=NEW.host AND (peer_journal_key IS NOT NEW.key_pub OR NEW.state<>'active'));
      UPDATE doc_share_inbox SET ended_at=CAST(unixepoch('subsec')*1000 AS INTEGER), revision=revision+1, notice_pending=1
        WHERE ended_at IS NULL AND contact_id IN
        (SELECT id FROM contacts WHERE peer_journal=NEW.host AND (peer_journal_key IS NOT NEW.key_pub OR NEW.state<>'active'));
    END;
  `)

}
