// Tables of a people chat linked to a mission (src/people-chat-links.js), of
// the work handed over from a people chat (src/people-chat-work.js), and of
// the session that does it when there is one (src/people-chat-session.js).
//
// A link ends in the transaction that ends what it stands on: the share of
// the mission, or the chat. Triggers do that, so no path that ends either
// can leave a link behind, and the open work ends with it. The lines about
// it follow (settleEndedLinks). Work on the chat itself, and its session,
// end with the chat the same way.
const NOW = "CAST(unixepoch('subsec')*1000 AS INTEGER)"

export function installPeopleChatWork(db) {
  // A test database of before this column.
  const had = db.pragma('table_info(chat_docs)')
  if (had.length && !had.some((c) => c.name === 'raised')) db.exec('ALTER TABLE chat_docs ADD COLUMN raised INTEGER NOT NULL DEFAULT 0')
  const files = db.pragma('table_info(chat_files)')
  for (const column of ['sent_at INTEGER', 'peer_ref TEXT']) {
    if (files.length && !files.some((c) => c.name === column.split(' ')[0])) db.exec('ALTER TABLE chat_files ADD COLUMN ' + column)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_links(
      id            TEXT PRIMARY KEY,
      chat_id       TEXT NOT NULL,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      subject_kind  TEXT NOT NULL DEFAULT 'mission' CHECK(subject_kind IN ('mission','project')),
      subject_id    TEXT,
      grant_id      TEXT NOT NULL,
      grant_ref     TEXT NOT NULL,
      title         TEXT NOT NULL,
      num           INTEGER NOT NULL,
      linked_by     TEXT NOT NULL CHECK(linked_by IN ('me','peer')),
      rev           INTEGER NOT NULL,
      work_convo_id TEXT,
      work_new      INTEGER NOT NULL DEFAULT 0,
      work_ok_at    INTEGER,
      card_item_id  TEXT,
      card_kind     TEXT,
      card_ask_seq  INTEGER,
      peer_state    TEXT NOT NULL DEFAULT 'none' CHECK(peer_state IN ('none','waiting','ok')),
      peer_tries    INTEGER NOT NULL DEFAULT 0,
      peer_next_at  INTEGER,
      created_at    INTEGER NOT NULL,
      ended_at      INTEGER,
      end_reason    TEXT,
      told_at       INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_links_live ON chat_links(chat_id, user_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_links_rev ON chat_links(chat_id, user_id, rev);
    CREATE INDEX IF NOT EXISTS idx_chat_links_grant ON chat_links(grant_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_links_untold ON chat_links(ended_at) WHERE ended_at IS NOT NULL AND told_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_links_peer ON chat_links(peer_next_at) WHERE peer_next_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_links_card ON chat_links(card_item_id) WHERE card_item_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS chat_work(
      id            TEXT PRIMARY KEY,
      chat_id       TEXT NOT NULL,
      link_id       TEXT REFERENCES chat_links(id),
      kind          TEXT NOT NULL DEFAULT 'link' CHECK(kind IN ('link','session')),
      user_id       INTEGER NOT NULL REFERENCES users(id),
      ask_seq       INTEGER NOT NULL,
      asked_by      TEXT NOT NULL DEFAULT 'me' CHECK(asked_by IN ('me','peer')),
      peer_seqs     TEXT NOT NULL DEFAULT '[]',
      peer_print    TEXT,
      work_convo_id TEXT,
      item_id       TEXT,
      state         TEXT NOT NULL,
      begun         INTEGER NOT NULL DEFAULT 0,
      line_state    TEXT,
      line_ask      INTEGER,
      answers       INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      ended_at      INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_chat_work_open ON chat_work(link_id, created_at) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_work_convo ON chat_work(work_convo_id) WHERE ended_at IS NULL AND work_convo_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_work_session_ask ON chat_work(user_id, ask_seq) WHERE kind='session';
    CREATE INDEX IF NOT EXISTS idx_chat_work_chat ON chat_work(chat_id, user_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_work_old ON chat_work(created_at) WHERE ended_at IS NULL;
    CREATE TABLE IF NOT EXISTS chat_work_asks(
      user_id     INTEGER NOT NULL,
      ask_seq     INTEGER NOT NULL,
      work_id     TEXT NOT NULL REFERENCES chat_work(id),
      quote_seqs  TEXT NOT NULL DEFAULT '[]',
      peer_texts  TEXT NOT NULL DEFAULT '[]',
      words       TEXT NOT NULL DEFAULT 'none' CHECK(words IN ('none','ask','yes','no')),
      sent_seq    INTEGER,
      result      TEXT,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY(user_id, ask_seq)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_work_asks_work ON chat_work_asks(work_id, ask_seq);
    CREATE INDEX IF NOT EXISTS idx_chat_work_asks_hour ON chat_work_asks(user_id, created_at);
    CREATE TABLE IF NOT EXISTS chat_work_answers(
      work_id TEXT NOT NULL REFERENCES chat_work(id),
      idem    TEXT NOT NULL,
      result  TEXT NOT NULL,
      PRIMARY KEY(work_id, idem)
    );
    CREATE TABLE IF NOT EXISTS chat_sessions(
      chat_id    TEXT NOT NULL,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      convo_id   TEXT NOT NULL UNIQUE,
      device_id  INTEGER NOT NULL,
      agent_kind TEXT NOT NULL,
      read_seq   INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      ended_at   INTEGER
    );
    CREATE TABLE IF NOT EXISTS chat_posts(
      user_id    INTEGER NOT NULL REFERENCES users(id),
      idem       TEXT NOT NULL,
      print      TEXT NOT NULL,
      result     TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, idem)
    );
    CREATE TABLE IF NOT EXISTS chat_docs(
      id         TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      chat_id    TEXT NOT NULL,
      doc_id     TEXT,
      share_id   TEXT,
      made_here  INTEGER NOT NULL DEFAULT 0,
      version    INTEGER NOT NULL DEFAULT 0,
      raised     INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(user_id, chat_id, doc_id),
      UNIQUE(user_id, chat_id, share_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_docs_share ON chat_docs(share_id);
    CREATE INDEX IF NOT EXISTS idx_chat_docs_chat ON chat_docs(chat_id) WHERE made_here=1;
    CREATE TABLE IF NOT EXISTS chat_files(
      id          TEXT NOT NULL,
      version     INTEGER NOT NULL DEFAULT 1,
      user_id     INTEGER NOT NULL REFERENCES users(id),
      chat_id     TEXT NOT NULL,
      seq         INTEGER NOT NULL,
      blob_id     TEXT NOT NULL,
      name        TEXT NOT NULL,
      mime        TEXT NOT NULL,
      size        INTEGER NOT NULL,
      sha256      TEXT,
      width       INTEGER,
      height      INTEGER,
      duration_ms INTEGER,
      created_at  INTEGER NOT NULL,
      -- When a message took it to another journal; and what that journal
      -- calls one of its own, whose bytes are there.
      sent_at     INTEGER,
      peer_ref    TEXT,
      PRIMARY KEY(user_id, id, version)
    );
    -- Bytes of files that went to a contact's journal or came from it, a UTC
    -- day at a time.
    CREATE TABLE IF NOT EXISTS chat_file_days(
      user_id INTEGER NOT NULL REFERENCES users(id),
      peer    TEXT NOT NULL,
      way     TEXT NOT NULL CHECK(way IN ('in','out')),
      day     INTEGER NOT NULL,
      bytes   INTEGER NOT NULL,
      PRIMARY KEY(user_id, peer, way, day)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_files_blob ON chat_files(blob_id, user_id);
    CREATE TABLE IF NOT EXISTS chat_peer_asks(
      user_id    INTEGER NOT NULL REFERENCES users(id),
      chat_id    TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      print      TEXT NOT NULL,
      state      TEXT NOT NULL CHECK(state IN ('open','yes','no','gone')),
      work_id    TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      PRIMARY KEY(user_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_peer_asks_open ON chat_peer_asks(user_id, chat_id, seq) WHERE state='open';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_sessions_live ON chat_sessions(chat_id, user_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id) WHERE ended_at IS NULL;

    -- A role the person sets later is what the end of the chat leaves.
    CREATE TRIGGER IF NOT EXISTS chat_docs_role AFTER UPDATE OF role ON doc_shares WHEN OLD.role<>NEW.role BEGIN
      UPDATE chat_docs SET raised=0 WHERE share_id=NEW.id AND raised=1;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_link_work_end AFTER UPDATE OF ended_at ON chat_links
    WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
      UPDATE chat_work SET state='ended', ended_at=NEW.ended_at, updated_at=NEW.ended_at
        WHERE link_id=NEW.id AND ended_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_link_grant_end AFTER UPDATE OF state, level ON grants
    WHEN NEW.state<>'active' OR NEW.level='owner' BEGIN
      UPDATE chat_links SET ended_at=${NOW}, end_reason='share', peer_next_at=NULL WHERE grant_id=NEW.id AND ended_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_link_grant_delete AFTER DELETE ON grants BEGIN
      UPDATE chat_links SET ended_at=${NOW}, end_reason='share', peer_next_at=NULL WHERE grant_id=OLD.id AND ended_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_link_incoming_end AFTER UPDATE OF state ON fed_grants_in WHEN NEW.state<>'active' BEGIN
      UPDATE chat_links SET ended_at=${NOW}, end_reason='share', peer_next_at=NULL WHERE grant_id=NEW.id AND ended_at IS NULL;
    END;
    ${['person_rooms', 'fed_rooms'].map((table) => `
    CREATE TRIGGER IF NOT EXISTS chat_link_${table}_end AFTER UPDATE OF state ON ${table}
    WHEN NEW.kind='chat' AND OLD.state='joined' AND NEW.state<>'joined' BEGIN
      UPDATE chat_links SET ended_at=${NOW}, end_reason='chat', peer_next_at=NULL WHERE chat_id=NEW.id AND ended_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_session_${table}_end AFTER UPDATE OF state ON ${table}
    WHEN NEW.kind='chat' AND OLD.state='joined' AND NEW.state<>'joined' BEGIN
      UPDATE chat_work SET state='ended', ended_at=${NOW}, updated_at=${NOW} WHERE chat_id=NEW.id AND ended_at IS NULL;
      UPDATE chat_sessions SET ended_at=${NOW} WHERE chat_id=NEW.id AND ended_at IS NULL;
      UPDATE doc_shares SET ended_at=${NOW}, end_reason='chat_ended', revision=revision+1, notice_pending=1
        WHERE ended_at IS NULL AND id IN (SELECT share_id FROM chat_docs WHERE chat_id=NEW.id AND made_here=1);
    END;
    CREATE TRIGGER IF NOT EXISTS chat_docs_${table}_end AFTER UPDATE OF state ON ${table}
    WHEN NEW.kind='chat' AND OLD.state='joined' AND NEW.state<>'joined' BEGIN
      UPDATE doc_shares SET role='comment', revision=revision+1, notice_pending=1
        WHERE ended_at IS NULL AND role='edit' AND id IN (SELECT share_id FROM chat_docs WHERE chat_id=NEW.id AND raised=1);
    END;`).join('')}
  `)
}
