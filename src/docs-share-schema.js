export const DOC_SHARE_EDIT_RETRY_MS = 7 * 86400 * 1000

// The grant survives document deletion as an opaque tombstone. Local inbox
// reads use its recipient index. A remote recipient's inbox keeps the title,
// role and last change the owner's journal last answered, until the share ends.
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
      remote_key TEXT,
      remote_sent INTEGER NOT NULL DEFAULT 0,
      role TEXT NOT NULL DEFAULT 'comment',
      request_role TEXT NOT NULL DEFAULT 'comment',
      UNIQUE(owner_id, request_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS doc_share_live ON doc_shares(doc_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_share_recipient ON doc_shares(recipient_id, id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_share_contact ON doc_shares(contact_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_share_peer_contact ON doc_shares(peer_contact_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS doc_share_archive ON doc_shares(doc_id, ended_at);
    CREATE INDEX IF NOT EXISTS doc_share_notice ON doc_shares(id) WHERE notice_pending=1;

    CREATE TABLE IF NOT EXISTS doc_share_edits(
      share_id TEXT NOT NULL REFERENCES doc_shares(id),
      request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      version INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(share_id, request_key)
    );
    CREATE INDEX IF NOT EXISTS doc_share_edits_age ON doc_share_edits(created_at);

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
      remote_share_id TEXT,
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
    CREATE TABLE IF NOT EXISTS doc_share_arrivals(
      item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      share_id TEXT NOT NULL,
      seen_at INTEGER,
      UNIQUE(user_id, share_id)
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

    CREATE TABLE IF NOT EXISTS doc_share_asks(
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL UNIQUE,
      owner_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL,
      doc_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      peer_contact_id TEXT,
      contact TEXT NOT NULL,
      request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      closed_at INTEGER,
      state TEXT NOT NULL DEFAULT 'open',
      pending_close INTEGER NOT NULL DEFAULT 0,
      UNIQUE(owner_id,device_id,request_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS doc_share_ask_open ON doc_share_asks(doc_id) WHERE state='open';
    CREATE INDEX IF NOT EXISTS doc_share_ask_rate ON doc_share_asks(owner_id,created_at);
    CREATE INDEX IF NOT EXISTS doc_share_ask_declined ON doc_share_asks(doc_id,contact_id,closed_at) WHERE state='declined';
    CREATE INDEX IF NOT EXISTS doc_share_ask_expiry ON doc_share_asks(expires_at) WHERE state='open';
    CREATE INDEX IF NOT EXISTS doc_share_ask_contact ON doc_share_asks(contact_id) WHERE state='open';
    CREATE INDEX IF NOT EXISTS doc_share_ask_peer_contact ON doc_share_asks(peer_contact_id) WHERE state='open';
    CREATE INDEX IF NOT EXISTS doc_share_ask_pending ON doc_share_asks(id) WHERE pending_close=1;

    -- Record the outcome with its cause. Item updates and their live markers
    -- are reconciled after commit, so the triggers do not depend on items.
    CREATE TRIGGER IF NOT EXISTS doc_share_ask_granted AFTER INSERT ON doc_shares
    WHEN NEW.ended_at IS NULL BEGIN
      UPDATE doc_share_asks SET state=CASE WHEN contact_id=NEW.contact_id AND expires_at>NEW.created_at
        THEN 'shared' ELSE 'cancelled' END, closed_at=NEW.created_at, pending_close=1
        WHERE state='open' AND doc_id=NEW.doc_id;
    END;
    CREATE TRIGGER IF NOT EXISTS doc_share_ask_doc_deleted BEFORE DELETE ON docs BEGIN
      UPDATE doc_share_asks SET state='cancelled', closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER), pending_close=1
        WHERE state='open' AND doc_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS doc_share_ask_contact_ended AFTER UPDATE OF state, peer_journal_key ON contacts
    WHEN OLD.state='active' AND (NEW.state<>'active' OR OLD.peer_journal_key IS NOT NEW.peer_journal_key) BEGIN
      UPDATE doc_share_asks SET state='cancelled', closed_at=NEW.updated_at, pending_close=1
        WHERE state='open' AND (contact_id=OLD.id OR peer_contact_id=OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS doc_share_ask_contact_deleted AFTER DELETE ON contacts BEGIN
      UPDATE doc_share_asks SET state='cancelled', closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER), pending_close=1
        WHERE state='open' AND (contact_id=OLD.id OR peer_contact_id=OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS doc_share_ask_peer_key_ended AFTER UPDATE OF key_pub, state ON fed_peers
    WHEN NEW.key_pub IS NOT OLD.key_pub OR (OLD.state='active' AND NEW.state<>'active') BEGIN
      UPDATE doc_share_asks SET state='cancelled', closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER), pending_close=1
        WHERE state='open' AND contact_id IN
          (SELECT id FROM contacts WHERE peer_journal=NEW.host AND (peer_journal_key IS NOT NEW.key_pub OR NEW.state<>'active'));
    END;
  `)
  const columns = new Set(db.pragma('table_info(doc_shares)').map(({ name }) => name))
  for (const column of ['role', 'request_role']) {
    if (!columns.has(column)) db.exec(`ALTER TABLE doc_shares ADD COLUMN ${column} TEXT NOT NULL DEFAULT 'comment'`)
  }
  // known_revision: the share revision the stored details are from. announce:
  // the share arrived and its card is still to be filed; off for every share
  // from before there were cards.
  const inbox = new Set(db.pragma('table_info(doc_share_inbox)').map(({ name }) => name))
  for (const [column, type] of [['title', 'TEXT'], ['version', 'INTEGER'], ['updated_at', 'INTEGER'], ['role', 'TEXT'], ['last_by', 'TEXT'],
    ['known_revision', 'INTEGER NOT NULL DEFAULT 0'], ['announce', 'INTEGER NOT NULL DEFAULT 0']]) {
    if (!inbox.has(column)) db.exec(`ALTER TABLE doc_share_inbox ADD COLUMN ${column} ${type}`)
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS doc_inbox_end_forget AFTER UPDATE OF ended_at ON doc_share_inbox
    WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
      UPDATE doc_share_inbox SET title=NULL, version=NULL, updated_at=NULL, role=NULL, last_by=NULL
        WHERE user_id=NEW.user_id AND id=NEW.id;
    END;`)
}
