// The original chat tables, before the live-pair and duplicate guards.
export function legacySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS people_chats(
      id              TEXT PRIMARY KEY,
      user_id         INTEGER NOT NULL REFERENCES users(id),
      convo_id        TEXT NOT NULL UNIQUE,
      role            TEXT NOT NULL CHECK(role IN ('starter','invitee')),
      contact_id      TEXT,
      peer_user_id    INTEGER,
      peer_host       TEXT,
      peer_name       TEXT NOT NULL,
      ref             TEXT NOT NULL,
      peer_convo_id   TEXT,
      mission_id      TEXT,
      grant_ref       TEXT,
      state           TEXT NOT NULL CHECK(state IN ('invited','waiting','not_delivered','open','ended')),
      invite_sent_at  INTEGER,
      hidden_at       INTEGER,
      ended_by        TEXT CHECK(ended_by IN ('me','peer','block','contact_removed','expired')),
      item_id         TEXT,
      first_seq       INTEGER,
      crossed_seq     INTEGER NOT NULL DEFAULT 0,
      undelivered_seq INTEGER,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      ended_at        INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_people_chats_pair ON people_chats(user_id, peer_user_id, state);
    CREATE INDEX IF NOT EXISTS idx_people_chats_ref ON people_chats(ref);
    CREATE INDEX IF NOT EXISTS idx_people_chats_expiry ON people_chats(state, invite_sent_at);
    CREATE TABLE IF NOT EXISTS people_chat_agents(
      chat_id         TEXT NOT NULL,
      agent_ref       TEXT NOT NULL,
      remote          INTEGER NOT NULL DEFAULT 0,
      device_id       INTEGER,
      agent_convo_id  TEXT,
      name            TEXT NOT NULL,
      mode            TEXT NOT NULL DEFAULT 'quiet' CHECK(mode IN ('quiet','listening')),
      listen_from_seq INTEGER,
      call_seq        INTEGER,
      call_until      INTEGER,
      turn_seq        INTEGER NOT NULL DEFAULT 0,
      calls_hour      INTEGER NOT NULL DEFAULT 0,
      reports_hour    INTEGER NOT NULL DEFAULT 0,
      state           TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','active','removed')),
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY(chat_id, agent_ref)
    );
    CREATE INDEX IF NOT EXISTS idx_people_chat_agents_device ON people_chat_agents(device_id) WHERE device_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_people_chat_agents_convo ON people_chat_agents(agent_convo_id) WHERE agent_convo_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_people_chats_item ON people_chats(user_id, item_id) WHERE role = 'invitee' AND item_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_people_chats_gap ON people_chats(state) WHERE undelivered_seq IS NOT NULL;
  `)
}
