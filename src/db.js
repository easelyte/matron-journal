import { migrateProjectShares } from './project-shares.js'
import { installGoogleShares } from './docs-google-schema.js'
import { installDeletedDocs } from './docs-deleted-store.js'
import { installDocShares } from './docs-share-schema.js'
import { installPeopleChatWork } from './people-chat-work-schema.js'
import { chatMetaEvent, PEOPLE_CHAT_AGENT_SYSTEM_PREFIX } from './people-chat-view.js'
import { append } from './journal.js'
import { newId, createItem, closeItem } from './items.js'
import { consentMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { conversationKind } from './convo-kind.js'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import Database from 'better-sqlite3'
import { healBakedTitles } from './heal-titles.js'
import { autoTitleColumns, recomputeConvoTitle } from './convo-title.js'
import { imageSizeFromFile } from './image-size.js'
import { backfillMissionLinks, healMissionLinks } from './mission-links.js'
import { backfillDefaultProjects } from './default-project.js'
import { installSearchDocs } from './search-docs.js'
import { FOR_YOU_TYPES_SQL } from './sync-scope.js'
import { MESSAGE_TYPES_SQL } from './message-types.js'
import { backfillLineageFlags } from './cause-hops.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_tokens(
  user_id INTEGER NOT NULL, device_id INTEGER NOT NULL, machine TEXT NOT NULL,
  account TEXT, agent TEXT NOT NULL, convo_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  model TEXT NOT NULL, ts INTEGER NOT NULL, day TEXT NOT NULL,
  tokens INTEGER NOT NULL, cost_usd REAL, input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_create INTEGER NOT NULL,
  PRIMARY KEY(user_id, device_id, agent, convo_id, turn_id, model)
);
CREATE INDEX IF NOT EXISTS usage_tokens_day ON usage_tokens(user_id, day);
CREATE INDEX IF NOT EXISTS usage_tokens_ts ON usage_tokens(ts);

CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices(
  -- A replacement must never inherit a revoked device's identity.
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK(kind IN ('client','agent','integration')),
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  cursor INTEGER NOT NULL DEFAULT 0,
  apns_token TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS conversations(
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL DEFAULT '',
  session_state TEXT NOT NULL DEFAULT 'running'
    CHECK(session_state IN ('running','waiting','done','archived')),
  last_seq INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  snippet TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events(
  user_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  convo_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  sender TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  blob_ref TEXT,
  idem_key TEXT,
  PRIMARY KEY(user_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_events_convo ON events(convo_id, seq);
-- A project's "Files and images" (projects-feed.js) reads only these rows.
CREATE INDEX IF NOT EXISTS idx_events_media ON events(convo_id, seq) WHERE type IN ('image', 'file');
-- The 6-hourly retention passes (retention.js expireLogsPass / offloadPass)
-- select tool_output rows by age. Without these, each pass scans every event.
-- The WHERE terms must match the queries in retention.js exactly or SQLite
-- will not use the index.
CREATE INDEX IF NOT EXISTS idx_events_logs_pending ON events(ts)
  WHERE type='tool_output' AND json_valid(payload) AND json_extract(payload,'$.live_log') AND json_extract(payload,'$.expired') IS NULL;
CREATE INDEX IF NOT EXISTS idx_events_offload_pending ON events(ts)
  WHERE type='tool_output' AND blob_ref IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_idem
  ON events(user_id, convo_id, idem_key) WHERE idem_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS user_seq(
  user_id INTEGER PRIMARY KEY,
  seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blobs(
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  disk_path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS link_preapprovals(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  code_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
-- \`agent_device_id\` cascades from devices deliberately. Historically, a
-- plain INTEGER PRIMARY KEY handed deleted rowids to the next device created.
-- A membership row that outlives its device therefore grants a new agent access to an old room (authorizeAgentWrite)
-- purely by inheriting its number. Enforcing that in the schema rather than
-- at each revoke site is the point: revocation happens from the HTTP route
-- and from the admin CLI, and the CLI used to forget.
--
-- \`initiator_device_id\` has NO such constraint, and must not: it records who
-- ASKED, and a still-pending row whose requester was revoked is a real row
-- the owner may still want to see (listAwaiting LEFT JOINs devices for
-- exactly this case). Cascading there would delete live asks.
CREATE TABLE IF NOT EXISTS convo_agents(
  convo_id TEXT NOT NULL,
  agent_device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  initiator_device_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('awaiting_user','invited','joined','refused','denied','left','expired')),
  justification TEXT NOT NULL DEFAULT '',
  topic TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  delivered_at INTEGER,
  PRIMARY KEY(convo_id, agent_device_id)
);
CREATE TABLE IF NOT EXISTS agent_spawn_requests(
  id                TEXT PRIMARY KEY,
  user_id           INTEGER NOT NULL,
  from_device_id    INTEGER NOT NULL,
  from_convo_id     TEXT NOT NULL,
  target_device_id  INTEGER NOT NULL,
  workdir           TEXT NOT NULL,
  task              TEXT NOT NULL,
  topic             TEXT NOT NULL DEFAULT '',
  model             TEXT,
  link              INTEGER NOT NULL DEFAULT 1,
  child_short       TEXT,
  state             TEXT NOT NULL CHECK(state IN
                      ('awaiting_user','approved','started',
                       'denied','expired','failed')),
  room_id           TEXT,
  child_convo_id    TEXT,
  created_at        INTEGER NOT NULL,
  answered_at       INTEGER,
  resolved_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_spawn_state ON agent_spawn_requests(state, from_device_id);
-- Task & decision tracker (spec: 2026-09-08 task-decision-tracker). Tables
-- are the source of truth; the conversation log only carries 'item' marker
-- events written by src/items-http.js. CHECKs list every value src/items.js
-- writes (the convo_agents lesson: an unlisted value fails silently).
CREATE TABLE IF NOT EXISTS items(
  id               TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  num              INTEGER NOT NULL,
  kind             TEXT NOT NULL CHECK(kind IN ('task','question','decision','notice')),
  state            TEXT NOT NULL CHECK(state IN ('open','closed')),
  resolution       TEXT CHECK(resolution IN ('done','answered','decided','reversed','cancelled')),
  awaiting         TEXT CHECK(awaiting IN ('user','agent')),
  rank             REAL NOT NULL,
  title            TEXT NOT NULL,
  body             TEXT NOT NULL DEFAULT '',
  labels           TEXT NOT NULL DEFAULT '[]',
  links            TEXT NOT NULL DEFAULT '[]',
  supersedes       TEXT REFERENCES items(id),
  origin_convo_id  TEXT NOT NULL,
  origin_device_id INTEGER NOT NULL,
  created_by       TEXT NOT NULL CHECK(created_by IN ('user','agent')),
  idem_key         TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  closed_at        INTEGER,
  UNIQUE(user_id, num),
  UNIQUE(user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_items_user_state ON items(user_id, state, rank);
CREATE INDEX IF NOT EXISTS idx_items_convo ON items(origin_convo_id, state);
CREATE INDEX IF NOT EXISTS idx_items_updated ON items(user_id, updated_at);
CREATE TABLE IF NOT EXISTS item_comments(
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES items(id),
  user_id     INTEGER NOT NULL REFERENCES users(id),
  author      TEXT NOT NULL CHECK(author IN ('user','agent')),
  device_id   INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK(kind IN ('comment','status')),
  body        TEXT NOT NULL DEFAULT '',
  attachments TEXT NOT NULL DEFAULT '[]',
  meta        TEXT,
  idem_key    TEXT,
  created_at  INTEGER NOT NULL,
  UNIQUE(user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_item_comments_item ON item_comments(item_id, created_at);
CREATE TABLE IF NOT EXISTS item_suggestion_mutations(
  user_id       INTEGER NOT NULL REFERENCES users(id),
  item_id       TEXT NOT NULL,
  mutation_key  TEXT NOT NULL,
  status        INTEGER NOT NULL,
  response      TEXT NOT NULL,
  PRIMARY KEY(user_id, item_id, mutation_key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS item_counters(
  user_id  INTEGER PRIMARY KEY,
  next_num INTEGER NOT NULL
);
-- Missions & milestones (spec: 2026-09-10 missions-milestones). Tables are
-- the source of truth; the conversation log carries 'mission' and
-- 'milestone' marker events written only by src/missions-http.js. Numbers
-- come from item_counters, the same counter as items (#61 names one thing).
CREATE TABLE IF NOT EXISTS missions(
  id                     TEXT PRIMARY KEY,
  user_id                INTEGER NOT NULL REFERENCES users(id),
  num                    INTEGER NOT NULL,
  state                  TEXT NOT NULL CHECK(state IN ('open','closed')),
  title                  TEXT NOT NULL,
  body                   TEXT NOT NULL DEFAULT '',
  close_summary          TEXT,
  closed_by              TEXT CHECK(closed_by IN ('user','agent')),
  closed_over_open_items INTEGER NOT NULL DEFAULT 0,
  origin_convo_id        TEXT NOT NULL,
  origin_device_id       INTEGER NOT NULL,
  created_by             TEXT NOT NULL CHECK(created_by IN ('user','agent')),
  idem_key               TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  last_milestone_at      INTEGER,
  closed_at              INTEGER,
  UNIQUE(user_id, num),
  UNIQUE(user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_missions_user_state ON missions(user_id, state, last_milestone_at);
-- Documents have their own storage and never enter the event log.
CREATE TABLE IF NOT EXISTS docs(
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  home_kind TEXT NOT NULL CHECK(home_kind IN ('chat','mission')),
  home_id TEXT NOT NULL,
  origin_convo_id TEXT NOT NULL,
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_convo_id TEXT NOT NULL,
  updated_device_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_docs_home ON docs(user_id, home_kind, home_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS doc_versions(
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_convo_id TEXT NOT NULL,
  updated_device_id INTEGER NOT NULL,
  PRIMARY KEY(doc_id, version)
);
-- Keep successful retry outcomes independently of the bounded history.
-- On delete, keep the keys but remove every saved document summary.
CREATE TABLE IF NOT EXISTS doc_mutations(
  user_id INTEGER NOT NULL REFERENCES users(id),
  device_id INTEGER NOT NULL,
  mutation_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  home_kind TEXT NOT NULL,
  home_id TEXT NOT NULL,
  status INTEGER NOT NULL,
  summary TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, device_id, mutation_key)
);
CREATE INDEX IF NOT EXISTS idx_doc_mutations_age ON doc_mutations(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_doc_mutations_doc ON doc_mutations(user_id, doc_id);
CREATE TABLE IF NOT EXISTS milestones(
  id          TEXT PRIMARY KEY,
  mission_id  TEXT NOT NULL REFERENCES missions(id),
  user_id     INTEGER NOT NULL REFERENCES users(id),
  num         INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK(kind IN ('user_input','progress')),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  convo_id    TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  device_id   INTEGER NOT NULL,
  created_by  TEXT NOT NULL CHECK(created_by IN ('user','agent')),
  idem_key    TEXT,
  created_at  INTEGER NOT NULL,
  UNIQUE(user_id, num),
  UNIQUE(user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_milestones_mission ON milestones(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_milestones_convo ON milestones(convo_id, seq);
-- Search index (spec: agent journal search). Deliberately INSERT-trigger
-- only: \`events\` is append-only — plain INSERT in journal.js append(), no
-- DELETE anywhere. Retention's tool_output offload/expire passes and the
-- media reaper's file/image tombstones (runReapMedia) rewrite payloads only
-- of types that indexableBody never indexes (it reads text and diff
-- bodies). The one path that rewrites an INDEXED event is the per-device
-- content expiry (runExpireDeviceContent), and it deletes the event's
-- search_messages row itself, issuing the FTS5 'delete' command to both
-- mirrors with the old body first, in the same transaction. Any other
-- delete/update path for an indexed type, or indexableBody growing to read
-- file/image captions or tool_output, must do the same or revisit this
-- schema (external-content FTS corrupts when content rows change without
-- the matching fts delete — matron-apple #106). Never INSERT OR REPLACE
-- into search_messages for the same reason.
--
-- \`backfillIsDiff\` (src/search.js) does run an UPDATE against this table,
-- which does not violate the above: it only ever sets \`is_diff\`, a plain
-- column FTS5 never sees. The two virtual tables only index \`body\` (the
-- \`content=\` declaration below), so a column the FTS schema doesn't read
-- can be updated in place with no desync risk. \`body\` itself must still
-- never be UPDATEd — only ever inserted — or this reasoning breaks.
CREATE TABLE IF NOT EXISTS search_messages(
  rowid     INTEGER PRIMARY KEY,
  user_id   INTEGER NOT NULL,
  convo_id  TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  ts        INTEGER NOT NULL,
  sender    TEXT NOT NULL,
  body      TEXT NOT NULL,
  is_diff   INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_search_messages_convo ON search_messages(convo_id, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  body,
  content='search_messages',
  content_rowid='rowid',
  tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS search_messages_ai AFTER INSERT ON search_messages BEGIN
  INSERT INTO search_fts(rowid, body) VALUES (new.rowid, new.body);
END;
-- A second mirror of the same content, unstemmed, for the apps' typed
-- modes (src/search.js "Typed matching"): there a query means the words
-- as typed, and the word still being typed is a prefix. Neither survives
-- the porter index — "run" would find "running", and a prefix "runn"
-- matches nothing because the stored token is "run". Same content table,
-- same insert-only discipline; \`openDb\` rebuilds it once when it is new.
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts_plain USING fts5(
  body,
  content='search_messages',
  content_rowid='rowid',
  tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS search_messages_ai_plain AFTER INSERT ON search_messages BEGIN
  INSERT INTO search_fts_plain(rowid, body) VALUES (new.rowid, new.body);
END;
CREATE TABLE IF NOT EXISTS search_backfill_state(
  id INTEGER PRIMARY KEY CHECK(id=1),
  last_events_rowid INTEGER NOT NULL
);
-- is_diff backfill cursor (spec 2026-10-12 unified search). Same shape as search_backfill_state, but over
-- \`events\` rowids again — search_messages carries no \`type\`, so fixing up
-- is_diff for history written before the column existed means re-walking
-- events for 'diff' rows. openDb seeds the initial row (see below): 0 for a
-- database that already had search_messages (its pre-existing rows may be
-- wrongly defaulted), or the current max events rowid for a table just
-- created now (every row it will ever hold gets is_diff set correctly at
-- insert time — by journal.js append() for a row written from here on, or
-- by backfillSearchIndex's own INSERT for a pre-existing events history
-- this table is only now catching up on — so there is nothing to fix, and
-- the first run is a no-op).
CREATE TABLE IF NOT EXISTS search_isdiff_state(
  id INTEGER PRIMARY KEY CHECK(id=1),
  last_rowid INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_status(
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  reported_at INTEGER NOT NULL,
  status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_status_user ON device_status(user_id);
CREATE TABLE IF NOT EXISTS box_integrations(
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  report TEXT NOT NULL,
  reported_at INTEGER NOT NULL
);
-- The owner's switch per service of a box (src/box-integration-settings.js).
-- services: JSON [{id, agent, when}]. rev: +1 per real change; the row stays
-- when the last service is removed, so rev never restarts.
CREATE TABLE IF NOT EXISTS box_integration_settings(
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL,
  services TEXT NOT NULL
);
-- Login notices (src/sharing-events.js reconcileBoxLoginNotices): what the
-- journal remembers about each box's login to each provider, apart from
-- device_status, which a report without logins replaces. worked_at: when a
-- report last said the login works (NULL: never seen working, so a broken
-- report is a box that does not use that provider, not a login that broke).
-- notified_at: when the notice for the current break was filed (NULL until
-- one is, and again once the login works). notice_id: the item that notice
-- was, kept after the login works, so a later break on the same UTC day,
-- whose idempotency key brings that item back, is not taken for already
-- noticed. A bridge forgets all of this on restart.
CREATE TABLE IF NOT EXISTS box_logins(
  device_id   INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  provider    TEXT NOT NULL CHECK(provider IN ('claude','codex')),
  user_id     INTEGER NOT NULL,
  worked_at   INTEGER,
  notified_at INTEGER,
  notice_id   TEXT,
  PRIMARY KEY(device_id, provider)
) WITHOUT ROWID;
-- Usage history (src/usage-history.js): the past readings of each account's
-- weekly meters. usage_windows has one row per account, meter and weekly
-- window (named by its reset time): the last reading before the reset, the
-- peak, and when the readings were taken. usage_samples has one row per
-- account, meter and hour and is pruned by age; windows are kept.
CREATE TABLE IF NOT EXISTS usage_windows(
  user_id INTEGER NOT NULL,
  account_key TEXT NOT NULL,
  line_id TEXT NOT NULL,
  reset_at INTEGER NOT NULL,
  agent TEXT NOT NULL,
  label TEXT NOT NULL,
  percent INTEGER NOT NULL,
  peak INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  devices TEXT NOT NULL,
  ended_at INTEGER,
  PRIMARY KEY(user_id, account_key, line_id, reset_at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS usage_samples(
  user_id INTEGER NOT NULL,
  account_key TEXT NOT NULL,
  line_id TEXT NOT NULL,
  hour INTEGER NOT NULL,
  percent INTEGER NOT NULL,
  reset_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, account_key, line_id, hour)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_usage_samples_hour ON usage_samples(hour);
-- Per-conversation session header (spec 2026-09-29 coordinator session
-- control §1): the persisted subset of the bridge's status op — model,
-- context gauge, usage-limit stall, account meters — so the roster and a
-- mission's conversations can answer "how full is that session" for a box
-- that is asleep or a journal that has restarted. Same shape as
-- device_status: JSON per row, latest wins, goes with the conversation.
CREATE TABLE IF NOT EXISTS conversation_status(
  convo_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  reported_at INTEGER NOT NULL,
  status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_status_user ON conversation_status(user_id);
-- Per-user settings (spec 2026-09-23 coordinator redesign §1a). A table, not
-- a users column, so later per-user settings have a home. No row = every
-- setting at its default. coordinator_convo_id is not a foreign key — same
-- stance as conversations.mission_id; ownership is checked on write.
CREATE TABLE IF NOT EXISTS user_settings(
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  coordinator_convo_id TEXT,
  coordinator_consent INTEGER NOT NULL DEFAULT 1,
  auto_approve_coordinator_spawns INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
-- Coordinator consent decisions (spec: matron-bridge 2026-09-29 coordinator
-- consent): one row per ask the Coordinator answered — the audit record and
-- the rolling 24 h approval cap's counter. A user's own tap never writes one.
CREATE TABLE IF NOT EXISTS consent_decisions(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL CHECK(kind IN ('chat','spawn','transfer')),
  ask_id     TEXT NOT NULL,
  decision   TEXT NOT NULL CHECK(decision IN ('approve','decline')),
  convo_id   TEXT NOT NULL,
  reason     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_consent_decisions_user ON consent_decisions(user_id, created_at);
-- Consent card holds (src/consent-hold.js): an ask the Coordinator may
-- decide, whose tracker mirror is filed only when due_at passes and the ask
-- still waits. args is the filing's own input as JSON (the ask's key, and
-- the card payload a spawn or chat mirror is written from); attempts counts
-- filings that failed, so one that keeps failing is given up.
CREATE TABLE IF NOT EXISTS consent_holds(
  kind       TEXT NOT NULL CHECK(kind IN ('spawn','chat','transfer')),
  ask_key    TEXT NOT NULL,
  user_id    INTEGER NOT NULL,
  due_at     INTEGER NOT NULL,
  args       TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  filed_at   INTEGER,
  PRIMARY KEY(kind, ask_key)
);
-- Memories (spec: 2026-09-27 memories): the user's shared agent memory.
-- One row per name; PUT /memories/:name overwrites. origin_convo_id is
-- deliberately not a foreign key — deleting the conversation a memory was
-- saved from must not delete the memory (same stance as
-- user_settings.coordinator_convo_id). origin_private is the origin device's
-- privacy flag snapshotted at save time: the row outlives the device
-- (revokeDevice deletes the row, and SQLite may hand the id to the next
-- device), so a live join would flip visibility when the device goes.
CREATE TABLE IF NOT EXISTS memories(
  id               TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  name             TEXT NOT NULL,
  type             TEXT NOT NULL CHECK(type IN ('user','feedback','project','reference')),
  description      TEXT NOT NULL,
  body             TEXT NOT NULL DEFAULT '',
  origin_convo_id  TEXT,
  origin_device_id INTEGER,
  origin_private   INTEGER NOT NULL DEFAULT 0,
  created_by       TEXT NOT NULL CHECK(created_by IN ('user','agent')),
  updated_by       TEXT NOT NULL CHECK(updated_by IN ('user','agent')),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  scope            TEXT NOT NULL DEFAULT 'global',
  tier             TEXT NOT NULL DEFAULT 'always' CHECK(tier IN ('always','on_demand')),
  topic            TEXT,
  UNIQUE(user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_memories_user ON memories(user_id, updated_at);
-- Conversation ↔ mission links (spec 2026-09-30 projects & mission links
-- §3). One row per (mission, conversation) the conversation ever worked on:
-- ended_at NULL = active ("on it now"), set = history ("earlier").
-- conversations.mission_id stays as the CURRENT pointer — invariant: when it
-- is non-null an active link exists for it. No foreign keys (same stance as
-- conversations.mission_id); ownership is checked on write.
CREATE TABLE IF NOT EXISTS mission_conversations(
  mission_id TEXT NOT NULL,
  convo_id   TEXT NOT NULL,
  user_id    INTEGER NOT NULL,
  how        TEXT NOT NULL CHECK(how IN ('origin','joined','spawned','inherited','backfill')),
  joined_at  INTEGER NOT NULL,
  ended_at   INTEGER,
  PRIMARY KEY(mission_id, convo_id)
);
CREATE INDEX IF NOT EXISTS idx_mc_convo ON mission_conversations(convo_id, ended_at);
-- Projects (spec 2026-09-30 §4): groups of missions. Numbered from
-- item_counters like items/missions/milestones. status_device_id and
-- idem_key are internal (never on the wire). merged_into names the project a
-- merge closed this one into.
CREATE TABLE IF NOT EXISTS projects(
  id                        TEXT PRIMARY KEY,
  user_id                   INTEGER NOT NULL REFERENCES users(id),
  num                       INTEGER NOT NULL,
  state                     TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','closed')),
  title                     TEXT NOT NULL,
  body                      TEXT NOT NULL DEFAULT '',
  emoji                     TEXT NOT NULL DEFAULT '',
  colour                    TEXT,
  status                    TEXT,
  status_by                 TEXT CHECK(status_by IN ('user','agent')),
  status_convo_id           TEXT,
  status_device_id          INTEGER,
  status_updated_at         INTEGER,
  health                    TEXT CHECK(health IN ('on','risk','off')),
  health_by                 TEXT CHECK(health_by IN ('user','agent')),
  health_device_id          INTEGER,
  due                       TEXT,
  due_by                    TEXT CHECK(due_by IN ('user','agent')),
  due_device_id             INTEGER,
  close_summary             TEXT,
  closed_by                 TEXT CHECK(closed_by IN ('user','agent')),
  closed_over_open_missions INTEGER NOT NULL DEFAULT 0,
  closed_at                 INTEGER,
  merged_into               TEXT,
  lane                      INTEGER NOT NULL DEFAULT 0 CHECK(lane IN (0,1)),
  origin_convo_id           TEXT,
  origin_device_id          INTEGER NOT NULL,
  created_by                TEXT NOT NULL CHECK(created_by IN ('user','agent')),
  idem_key                  TEXT,
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL,
  UNIQUE(user_id, num),
  UNIQUE(user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_projects_user_state ON projects(user_id, state);
-- Read state (spec 2026-09-30 read state). What the user has actually SEEN,
-- as reported by their client apps: separate from read_marker/unread_count,
-- which stay the unread counts' business. Seq ranges per conversation,
-- coalesced on write (src/seen.js) so a normally-read conversation is one or a few rows.
-- No foreign keys: same stance as mission_conversations; ownership is checked
-- on write.
CREATE TABLE IF NOT EXISTS seen_ranges(
  user_id   INTEGER NOT NULL,
  convo_id  TEXT NOT NULL,
  from_seq  INTEGER NOT NULL,
  to_seq    INTEGER NOT NULL,
  seen_at   INTEGER NOT NULL,
  PRIMARY KEY(user_id, convo_id, from_seq)
);
-- Client devices that report precise ranges. A client read_marker from a
-- device NOT listed here counts as "seen up to that seq" (the legacy
-- fallback for apps that don't send ranges yet).
CREATE TABLE IF NOT EXISTS seen_devices(
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  first_at  INTEGER NOT NULL
);
-- Item threads: the item itself, and its comments up to a created_at.
CREATE TABLE IF NOT EXISTS item_seen(
  user_id                 INTEGER NOT NULL,
  item_id                 TEXT NOT NULL,
  seen_through_comment_at INTEGER NOT NULL DEFAULT 0,
  seen_at                 INTEGER NOT NULL,
  PRIMARY KEY(user_id, item_id)
);
-- What an agent has already raised with the user (the no-repeat rule).
CREATE TABLE IF NOT EXISTS unseen_flags(
  user_id             INTEGER NOT NULL,
  ref                 TEXT NOT NULL,
  flagged_at          INTEGER NOT NULL,
  flagged_in_convo_id TEXT NOT NULL,
  PRIMARY KEY(user_id, ref)
);
-- The unseen nudge's memory: when the Coordinator was last nudged, and
-- every entry a nudge has named, so an entry is nudged about once (even one
-- that only becomes important after a later entry was nudged).
CREATE TABLE IF NOT EXISTS unseen_nudges(
  user_id INTEGER PRIMARY KEY,
  last_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS unseen_nudged(
  user_id  INTEGER NOT NULL,
  ref      TEXT NOT NULL,
  nudged_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, ref)
);
-- Coordinator routines (spec 2026-10-01 coordinator routines): a schedule
-- (or a trigger) and a prompt the journal owns and fires into whichever
-- conversation holds the Coordinator role. Exactly one of schedule (5-field
-- cron in tz) and trigger (JSON: context_over / stalled / disk_under) is
-- set. next_at is the next scheduled fire in ms (NULL while paused, and
-- always NULL for a triggered routine); retry_at the one retry after a
-- failed delivery (internal, never on the wire). Names are the handle
-- agents and prompts use, unique per user.
CREATE TABLE IF NOT EXISTS routines(
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  name          TEXT NOT NULL,
  title         TEXT NOT NULL,
  schedule      TEXT,
  trigger       TEXT,
  tz            TEXT NOT NULL,
  prompt        TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  origin        TEXT NOT NULL CHECK(origin IN ('seed','user','agent')),
  next_at       INTEGER,
  retry_at      INTEGER,
  last_fired_at INTEGER,
  last_outcome  TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE(user_id, name),
  CHECK((schedule IS NULL) <> (trigger IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_routines_due ON routines(enabled, next_at);
-- A triggered routine's currently-tripped subjects (convo:<id> or
-- device:<id>): a row means this crossing has been fired for; it is removed
-- when the condition clears, so the next crossing fires again.
CREATE TABLE IF NOT EXISTS routine_trigger_state(
  routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
  subject    TEXT NOT NULL,
  tripped_at INTEGER NOT NULL,
  PRIMARY KEY(routine_id, subject)
);
-- Coordinator briefings (spec 2026-10-04 latest briefing): what the
-- Coordinator published as a briefing (its sweep and status updates), with
-- the conversation and seq of the chat message the journal wrote for it —
-- the apps' "Open in chat" anchor. The newest BRIEFINGS_KEEP per user are
-- kept. briefing_refresh is the one refresh the user may have asked for:
-- pending until a briefing is published after requested_at, it fails or
-- BRIEFING_REFRESH_TIMEOUT_MS passes.
CREATE TABLE IF NOT EXISTS briefings(
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  body       TEXT NOT NULL,
  convo_id   TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_briefings_user ON briefings(user_id, created_at);
CREATE TABLE IF NOT EXISTS briefing_refresh(
  user_id      INTEGER PRIMARY KEY REFERENCES users(id),
  requested_at INTEGER NOT NULL,
  outcome      TEXT
);
-- Weekly timeline stories (spec 2026-11-09 projects timeline, phase 2): the
-- lede and story cards the user's Coordinator wrote for one local week
-- (week_start is the Monday 00:00 instant in the user's zone, week_key its
-- date), the stories as a JSON array with resolved project/item ids. A final
-- row is a closed week: only a final write replaces it. project_notes is the
-- one sentence the Coordinator keeps on a project, shown in the timeline's
-- went-quiet and open-a-long-time lists.
CREATE TABLE IF NOT EXISTS week_stories(
  user_id    INTEGER NOT NULL REFERENCES users(id),
  week_start INTEGER NOT NULL,
  week_key   TEXT NOT NULL,
  lede       TEXT,
  stories    TEXT NOT NULL,
  written_at INTEGER NOT NULL,
  final      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id, week_start)
);
-- Rows are looked up by week_key: the date survives a change of time zone.
CREATE INDEX IF NOT EXISTS week_stories_key ON week_stories(user_id, week_key);
CREATE TABLE IF NOT EXISTS project_notes(
  user_id    INTEGER NOT NULL REFERENCES users(id),
  project_id TEXT NOT NULL,
  note       TEXT NOT NULL,
  written_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, project_id)
);
-- Contacts and grants (spec 2026-10-02 matron-to-matron sharing, phase 1).
-- A contact is one row PER SIDE; nothing is shared except between two rows
-- that are both 'active'. peer_user is the address's user part and
-- peer_journal its journal (NULL = this journal — the only kind phase 1
-- writes; peer_journal_key is federation's pinned key). peer_user_id is the
-- local users row of a same-journal peer: what every join uses, never on
-- the wire. 'awaiting_user' is an ask the user's own agent made and the
-- user has not approved yet. A row is reused when a request is made again
-- after a decline, removal or expiry (the convo_agents renewal stance), so
-- (user, address) is unique. origin_* name where an agent's ask was made
-- and item_id its tracker mirror (consent-items) — not foreign keys, same
-- stance as conversations.mission_id.
CREATE TABLE IF NOT EXISTS contacts(
  id               TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  peer_user        TEXT NOT NULL,
  peer_journal     TEXT,
  peer_journal_key TEXT,
  peer_user_id     INTEGER REFERENCES users(id),
  display_name     TEXT NOT NULL DEFAULT '',
  state            TEXT NOT NULL CHECK(state IN
                     ('awaiting_user','pending_out','pending_in','active','blocked','declined','removed','expired')),
  requested_by     TEXT CHECK(requested_by IN ('user','agent')),
  origin_convo_id  TEXT,
  origin_device_id INTEGER,
  item_id          TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  accepted_at      INTEGER,
  revoked_at       INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_address ON contacts(user_id, peer_user, COALESCE(peer_journal, ''));
CREATE INDEX IF NOT EXISTS idx_contacts_peer ON contacts(peer_user_id, user_id);
-- A grant: the owner of a subject lets one contact in at a level. Only
-- subject_kind 'mission' at level 'read' is exercised in phase 1; the other
-- values are the spec's and are refused by the route, not the schema.
-- contact_id is the OWNER's contact row. 'awaiting_owner' is an ask the
-- owner's agent made that the owner has not approved; 'pending' waits for
-- the grantee's accept. One row per (subject, contact), renewed like a
-- contact row. revoked_by says which side ended it.
CREATE TABLE IF NOT EXISTS grants(
  id               TEXT PRIMARY KEY,
  owner_user_id    INTEGER NOT NULL REFERENCES users(id),
  subject_kind     TEXT NOT NULL CHECK(subject_kind IN ('mission','project','room')),
  subject_id       TEXT NOT NULL,
  contact_id       TEXT NOT NULL REFERENCES contacts(id),
  level            TEXT NOT NULL CHECK(level IN ('read','contribute','owner')),
  state            TEXT NOT NULL CHECK(state IN ('awaiting_owner','pending','active','declined','revoked','expired')),
  requested_by     TEXT CHECK(requested_by IN ('user','agent')),
  origin_convo_id  TEXT,
  origin_device_id INTEGER,
  owner_item_id    TEXT,
  grantee_item_id  TEXT,
  revoked_by       TEXT CHECK(revoked_by IN ('owner','grantee','contact_removed')),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  answered_at      INTEGER,
  revoked_at       INTEGER,
  UNIQUE(subject_kind, subject_id, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_grants_subject ON grants(subject_kind, subject_id, state);
CREATE INDEX IF NOT EXISTS idx_grants_contact ON grants(contact_id, state);
CREATE INDEX IF NOT EXISTS idx_grants_owner ON grants(owner_user_id, state);
-- A session a user lets one contact's agents address (spec 2026-10-02
-- matron-to-matron sharing, phase 2: "sessions the contact has opted to
-- expose by name"). contact_id is the SHARER's contact row for the peer.
-- 'awaiting_user' is an ask the sharer's own agent made, not yet approved.
-- One row per (session, contact), renewed like a contact row.
CREATE TABLE IF NOT EXISTS session_shares(
  id               TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  convo_id         TEXT NOT NULL,
  contact_id       TEXT NOT NULL REFERENCES contacts(id),
  state            TEXT NOT NULL CHECK(state IN ('awaiting_user','active','declined','revoked','expired')),
  requested_by     TEXT CHECK(requested_by IN ('user','agent')),
  origin_device_id INTEGER,
  item_id          TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  revoked_at       INTEGER,
  fed_title        TEXT,
  UNIQUE(convo_id, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_session_shares_contact ON session_shares(contact_id, state);
-- A room between two people's agents (phase 2): the owner's room, in the
-- owner's log, and its twin in the guest's log, created when the guest
-- accepts. The journal copies each message from one into the other; each
-- side's events, replay, cursors and read state stay its own. The convo_agents
-- rows of the two rooms carry the agent-facing membership exactly as for a
-- same-user room; this row carries the two people's consent:
--   awaiting_owner  the owner's agent asked; the owner has not approved
--   awaiting_guest  the owner approved; the guest person has not accepted
--   invited         the guest accepted; the invite is with the guest agent
--   joined          the guest agent joined
--   starting        (talk only) the guest chose a new session; it is starting
--   declined (owner said no) refused (guest person or agent said no)
--   withdrawn left expired (ended)
-- owner_contact_id is the owner's contact row for the guest. mission_id is
-- the owner's mission the room is attached to, if any.
--
-- kind 'session' is an invite aimed at a session the guest shares; kind
-- 'talk' is a talk request aimed at the PERSON: the guest picks where to
-- talk when they accept, so guest_device_id / guest_convo_id stay NULL
-- until then, and owner_contact_id stays NULL until the owner's Send when
-- the two were not contacts yet. contact_by_talk: the owner's Send made the
-- contact request. pick_options: the label -> session map of the guest's
-- "Pick a session" follow-up. spawn_id: the new session in flight.
CREATE TABLE IF NOT EXISTS person_rooms(
  id               TEXT PRIMARY KEY,
  owner_user_id    INTEGER NOT NULL REFERENCES users(id),
  owner_room_id    TEXT NOT NULL,
  owner_device_id  INTEGER NOT NULL,
  owner_convo_id   TEXT,
  owner_contact_id TEXT REFERENCES contacts(id),
  guest_user_id    INTEGER NOT NULL REFERENCES users(id),
  guest_device_id  INTEGER,
  guest_convo_id   TEXT,
  guest_room_id    TEXT,
  mission_id       TEXT,
  state            TEXT NOT NULL CHECK(state IN
                     ('awaiting_owner','awaiting_guest','starting','invited','joined','declined','refused','withdrawn','left','expired')),
  topic            TEXT NOT NULL DEFAULT '',
  justification    TEXT NOT NULL DEFAULT '',
  owner_item_id    TEXT,
  guest_item_id    TEXT,
  ended_by         TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  answered_at      INTEGER,
  kind             TEXT NOT NULL DEFAULT 'session',
  contact_by_talk  INTEGER NOT NULL DEFAULT 0,
  pick_options     TEXT,
  spawn_id         TEXT,
  UNIQUE(owner_room_id, guest_device_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_person_rooms_guest_room ON person_rooms(guest_room_id) WHERE guest_room_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_person_rooms_owner_room ON person_rooms(owner_room_id, state);
CREATE INDEX IF NOT EXISTS idx_person_rooms_contact ON person_rooms(owner_contact_id, state);
-- Two-factor sign-in (src/two-factor.js). secret is the active TOTP secret,
-- sealed by the token box; NULL means two-factor is off. pending_secret is a
-- setup the user has started but not yet confirmed with a code. last_step is
-- the newest 30-second step a code was accepted for (replay guard).
CREATE TABLE IF NOT EXISTS two_factor(
  user_id        INTEGER PRIMARY KEY REFERENCES users(id),
  secret         TEXT,
  enabled_at     INTEGER,
  last_step      INTEGER NOT NULL DEFAULT 0,
  pending_secret TEXT,
  pending_at     INTEGER
);
-- Single-use recovery codes, SHA-256 only.
CREATE TABLE IF NOT EXISTS two_factor_recovery(
  user_id   INTEGER NOT NULL REFERENCES users(id),
  code_hash TEXT NOT NULL,
  used_at   INTEGER,
  PRIMARY KEY(user_id, code_hash)
);
-- Journal-wide switches set by the operator or an admin (key → value).
CREATE TABLE IF NOT EXISTS journal_settings(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Federation (src/federation-inbound.js): the other journals this one
-- knows, by host, with the key pinned for each. state 'active' accepts
-- envelopes; 'blocked' (the operator's) and 'key_changed' (its well-known
-- began serving another key) refuse them.
CREATE TABLE IF NOT EXISTS fed_peers(
  host        TEXT PRIMARY KEY,
  base_url    TEXT NOT NULL,
  key_pub     TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','blocked','key_changed')),
  first_seen  INTEGER NOT NULL,
  last_ok_at  INTEGER,
  last_error  TEXT
);
-- Contact invites across journals (src/federation-contacts.js): one row per
-- link a user minted. Only the SHA-256 of the 256-bit token is kept, so a
-- link is shown once, when it is made. Single use, 7 days; used_by_address
-- is the name@host that used it.
CREATE TABLE IF NOT EXISTS fed_invites(
  id              TEXT PRIMARY KEY,
  token_hash      TEXT NOT NULL UNIQUE,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  used_at         INTEGER,
  used_by_address TEXT,
  revoked_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_fed_invites_user ON fed_invites(user_id, created_at);
-- A mission share offered to a user here by a contact on another journal
-- (src/federation-grants.js): the grantee's side of a grant whose owner,
-- and whose grants row, live on that journal (peer_grant_ref is its id).
CREATE TABLE IF NOT EXISTS fed_grants_in(
  id              TEXT PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  contact_id      TEXT NOT NULL,
  peer_host       TEXT NOT NULL,
  peer_grant_ref  TEXT NOT NULL,
  owner_name      TEXT NOT NULL,
  level           TEXT NOT NULL,
  state           TEXT NOT NULL CHECK(state IN ('pending','active','declined','revoked')),
  mission_title   TEXT NOT NULL,
  mission_num     INTEGER NOT NULL,
  preview         TEXT,
  offer_sent      INTEGER,
  item_id         TEXT,
  revoked_by      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  answered_at     INTEGER,
  revoked_at      INTEGER,
  UNIQUE(peer_host, peer_grant_ref)
);
CREATE INDEX IF NOT EXISTS idx_fed_grants_in_user ON fed_grants_in(user_id, state);
CREATE INDEX IF NOT EXISTS idx_fed_grants_in_contact ON fed_grants_in(contact_id);
CREATE INDEX IF NOT EXISTS idx_fed_grants_in_item ON fed_grants_in(item_id);
-- The grantee's read-only copy of a mission shared from another journal
-- (src/federation-replica.js), one per fed_grants_in row: the mission, its
-- milestones and its items (each with its thread, as JSON). Every row has
-- an id of its own here; ref is the owner journal's. seen_snap is the
-- snapshot that last carried the row: the last page of a snapshot drops
-- the rows it did not carry. Pages wait in fed_replica_pages until the
-- last is in, and must arrive in order; a gap gives that snapshot up and
-- the copy stays as it was. Served only while the grant is active, and
-- deleted the moment it is not (the trigger below).
CREATE TABLE IF NOT EXISTS fed_replica_missions(
  id                 TEXT PRIMARY KEY,
  fg_id              TEXT NOT NULL UNIQUE,
  user_id            INTEGER NOT NULL REFERENCES users(id),
  num                INTEGER NOT NULL,
  title              TEXT NOT NULL,
  name               TEXT,
  body               TEXT,
  state              TEXT NOT NULL,
  status             TEXT,
  status_by          TEXT,
  status_updated_at  INTEGER,
  close_summary      TEXT,
  closed_by          TEXT,
  created_by         TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  closed_at          INTEGER,
  applied_snap       TEXT,
  complete           INTEGER NOT NULL DEFAULT 0,
  received_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fed_replica_missions_user ON fed_replica_missions(user_id);
CREATE TABLE IF NOT EXISTS fed_replica_milestones(
  id                TEXT PRIMARY KEY,
  fg_id             TEXT NOT NULL,
  ref               TEXT NOT NULL,
  num               INTEGER NOT NULL,
  kind              TEXT NOT NULL,
  title             TEXT NOT NULL,
  body              TEXT,
  created_by        TEXT,
  created_at        INTEGER NOT NULL,
  contributor_name  TEXT,
  contributor_via   TEXT,
  seen_snap         TEXT,
  UNIQUE(fg_id, ref)
);
CREATE TABLE IF NOT EXISTS fed_replica_items(
  id                  TEXT PRIMARY KEY,
  fg_id               TEXT NOT NULL,
  user_id             INTEGER NOT NULL REFERENCES users(id),
  ref                 TEXT NOT NULL,
  num                 INTEGER NOT NULL,
  kind                TEXT NOT NULL,
  state               TEXT NOT NULL,
  resolution          TEXT,
  awaiting            TEXT,
  title               TEXT NOT NULL,
  body                TEXT NOT NULL,
  created_by          TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  closed_at           INTEGER,
  labels              TEXT NOT NULL,
  links               TEXT NOT NULL,
  comment_count       INTEGER NOT NULL,
  last_comment_at     INTEGER,
  contributor_name    TEXT,
  contributor_via     TEXT,
  comments            TEXT NOT NULL,
  comments_truncated  INTEGER NOT NULL DEFAULT 0,
  seen_snap           TEXT,
  UNIQUE(fg_id, ref)
);
CREATE INDEX IF NOT EXISTS idx_fed_replica_items_user ON fed_replica_items(user_id, updated_at);
CREATE TABLE IF NOT EXISTS fed_replica_pages(
  fg_id        TEXT NOT NULL,
  snap         TEXT NOT NULL,
  page         INTEGER NOT NULL,
  body         TEXT NOT NULL,
  received_at  INTEGER NOT NULL,
  PRIMARY KEY(fg_id, page)
);
-- The preview of an item-thread picture whose original the quota reaper
-- deleted (src/retention.js reapMediaPass): the small WebP at
-- previews/<id[0:2]>/<id>.webp is kept, so the thread still shows the
-- picture at thumbnail size. id is the deleted blob's id, which the thread
-- entries still name. It counts in the owner's media quota (userBlobBytes)
-- and is the last thing the reaper drops.
CREATE TABLE IF NOT EXISTS kept_previews(
  id             TEXT PRIMARY KEY,
  owner_user_id  INTEGER NOT NULL REFERENCES users(id),
  size           INTEGER NOT NULL,
  kept_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kept_previews_owner ON kept_previews(owner_user_id, kept_at);
-- An attachment of a copy (src/federation-media.js): one row per attachment
-- the copy's threads name, with an id of its own in the shape of a blob id
-- (GET /media/:id reads it). ref is the owner journal's blob id. The bytes
-- are pulled on first read into disk_path, and count in the user's media
-- quota (userBlobBytes). Rows of a share no longer active here, and their
-- files, go in purgeReplicaMedia's sweep.
CREATE TABLE IF NOT EXISTS fed_media(
  id          TEXT PRIMARY KEY,
  fg_id       TEXT NOT NULL,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  ref         TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  disk_path   TEXT,
  fetched_at  INTEGER,
  created_at  INTEGER NOT NULL,
  UNIQUE(fg_id, ref)
);
CREATE INDEX IF NOT EXISTS idx_fed_media_user ON fed_media(user_id);
CREATE TRIGGER IF NOT EXISTS fed_replica_drop AFTER UPDATE OF state ON fed_grants_in WHEN NEW.state <> 'active' BEGIN
  DELETE FROM fed_replica_pages WHERE fg_id = NEW.id;
  DELETE FROM fed_replica_items WHERE fg_id = NEW.id;
  DELETE FROM fed_replica_milestones WHERE fg_id = NEW.id;
  DELETE FROM fed_replica_missions WHERE fg_id = NEW.id;
END;
-- Items this user filed into a mission shared from another journal
-- (src/federation-contribute.js): the owner's item id (ref) and the
-- conversation that filed it, where the owner's replies go. Kept here only,
-- never sent; gone with the share.
CREATE TABLE IF NOT EXISTS fed_contrib_items(
  fg_id       TEXT NOT NULL,
  ref         TEXT NOT NULL,
  convo_id    TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY(fg_id, ref)
);
CREATE TRIGGER IF NOT EXISTS fed_contrib_items_drop AFTER UPDATE OF state ON fed_grants_in WHEN NEW.state <> 'active' BEGIN
  DELETE FROM fed_contrib_items WHERE fg_id = NEW.id;
END;
-- One journal's half of a room between this user's agent and the agent of a
-- contact on another journal (src/federation-rooms.js). role 'owner': the
-- asking side, ref = id, room_id the asker's room. role 'guest': the side
-- that was asked, ref = the owner journal's id, room_id the room created
-- here when the guest chose where to talk. The other side's room, devices
-- and sessions are never known here.
CREATE TABLE IF NOT EXISTS fed_rooms(
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  role          TEXT NOT NULL CHECK(role IN ('owner','guest')),
  contact_id    TEXT NOT NULL,
  peer_host     TEXT NOT NULL,
  peer_name     TEXT NOT NULL,
  ref           TEXT NOT NULL,
  room_id       TEXT,
  device_id     INTEGER,
  convo_id      TEXT,
  mission_id    TEXT,
  grant_ref     TEXT,
  session_ref   TEXT,
  state         TEXT NOT NULL CHECK(state IN
                  ('awaiting_owner','awaiting_guest','starting','invited','joined','declined','refused','withdrawn','left','expired')),
  topic         TEXT NOT NULL DEFAULT '',
  justification TEXT NOT NULL DEFAULT '',
  item_id       TEXT,
  ended_by      TEXT,
  pick_options  TEXT,
  spawn_id      TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  answered_at   INTEGER,
  sent_at       INTEGER,
  UNIQUE(role, peer_host, ref)
);
CREATE INDEX IF NOT EXISTS idx_fed_rooms_room ON fed_rooms(room_id);
CREATE INDEX IF NOT EXISTS idx_fed_rooms_contact ON fed_rooms(contact_id, state);
CREATE INDEX IF NOT EXISTS idx_fed_rooms_item ON fed_rooms(item_id);
-- Sessions a contact on another journal shares with this user
-- (src/federation-rooms.js, session.share): the title they chose to show and
-- their share's id, which a talk request names. Never a box or device.
CREATE TABLE IF NOT EXISTS fed_sessions_in(
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  contact_id  TEXT NOT NULL,
  peer_host   TEXT NOT NULL,
  peer_name   TEXT NOT NULL,
  ref         TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL CHECK(state IN ('active','ended')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE(user_id, peer_host, ref)
);
CREATE INDEX IF NOT EXISTS idx_fed_sessions_in_contact ON fed_sessions_in(contact_id, state);
-- An agent's ask for an invite link (src/federation-invite-asks.js): parked
-- for the user's tap, which alone mints the invite (invite_id once approved).
CREATE TABLE IF NOT EXISTS fed_invite_asks(
  id               TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  state            TEXT NOT NULL,
  origin_convo_id  TEXT NOT NULL,
  origin_device_id INTEGER NOT NULL,
  item_id          TEXT,
  invite_id        TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fed_invite_asks_device ON fed_invite_asks(origin_device_id, state);
CREATE INDEX IF NOT EXISTS idx_fed_invite_asks_item ON fed_invite_asks(item_id);
-- One row per op a peer's envelope applied here: the receiver's whole replay
-- memory (30 days). hash is SHA-256 of the JCS form of {op, body}; status
-- and response are what was answered, returned again for a repeat.
CREATE TABLE IF NOT EXISTS fed_receipts(
  peer_key    TEXT NOT NULL,
  id          TEXT NOT NULL,
  hash        TEXT NOT NULL,
  status      INTEGER NOT NULL,
  response    TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY(peer_key, id)
);
CREATE INDEX IF NOT EXISTS idx_fed_receipts_created ON fed_receipts(created_at);
-- The outbox (src/federation-outbox.js): every op this journal sends to
-- another one, kept until the peer acknowledges it or the sender gives up.
-- id is the op's ULID, fixed when it is queued and kept on every attempt.
-- Delivery is FIFO per (peer_host, subject) by seq: an entry is not sent
-- while an earlier one on its subject is queued or dead. urgent entries
-- (revocations) go ahead of everything else for that peer. user_id is the
-- user an undelivered op is reported to (NULL: the journal's own).
--   queued     waiting for its next attempt (next_at)
--   sent       acknowledged by a signed 2xx
--   dead       a permanent refusal, or 7 days without an acknowledgement:
--              blocks its subject until resent or discarded
--   cancelled  ended here before it was delivered
CREATE TABLE IF NOT EXISTS fed_outbox(
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT NOT NULL UNIQUE,
  user_id       INTEGER REFERENCES users(id),
  peer_host     TEXT NOT NULL,
  from_addr     TEXT NOT NULL,
  to_addr       TEXT NOT NULL,
  subject       TEXT NOT NULL,
  op            TEXT NOT NULL,
  body          TEXT NOT NULL,
  urgent        INTEGER NOT NULL DEFAULT 0,
  state         TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sent','dead','cancelled')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  skew_attempts INTEGER NOT NULL DEFAULT 0,
  next_at       INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  last_status   INTEGER,
  last_error    TEXT,
  notified      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  acked_at      INTEGER,
  ended_at      INTEGER,
  meta          TEXT
);
CREATE INDEX IF NOT EXISTS idx_fed_outbox_due ON fed_outbox(state, next_at);
CREATE INDEX IF NOT EXISTS idx_fed_outbox_subject ON fed_outbox(peer_host, subject, state, seq);
CREATE INDEX IF NOT EXISTS idx_fed_outbox_user ON fed_outbox(user_id, peer_host, state);
-- Agent-to-agent file transfers (src/transfers.js): one row per file a
-- session sends into a room. Three axes: consent (the user's card), upload
-- (the sender's chunks) and phase (where the file is in its life; every
-- phase but open and released is terminal). size is the declared size,
-- reserved against the user's transfer quota while the phase is live.
-- scan_findings is a JSON array of {kind, line}, never the matched value.
-- Chunk bytes live under <mediaDir>/transfers/<id>/<n>; transfer_chunks
-- records which of them arrived whole and verified.
CREATE TABLE IF NOT EXISTS transfers(
  id               TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  room_id          TEXT NOT NULL,
  sender_device_id INTEGER NOT NULL,
  from_convo_id    TEXT NOT NULL,
  name             TEXT NOT NULL,
  size             INTEGER NOT NULL,
  sha256           TEXT NOT NULL,
  content_type     TEXT NOT NULL,
  reason           TEXT NOT NULL DEFAULT '',
  scan_verdict     TEXT NOT NULL CHECK(scan_verdict IN ('clean','flagged','not_scanned')),
  scan_findings    TEXT NOT NULL DEFAULT '[]',
  consent          TEXT NOT NULL DEFAULT 'awaiting_user' CHECK(consent IN ('awaiting_user','approved','declined')),
  upload           TEXT NOT NULL DEFAULT 'uploading' CHECK(upload IN ('uploading','uploaded','failed')),
  phase            TEXT NOT NULL DEFAULT 'open' CHECK(phase IN ('open','released','delivered','expired','cancelled','failed','declined')),
  item_id          TEXT,
  decided_by       TEXT,
  decided_reason   TEXT,
  created_at       INTEGER NOT NULL,
  approved_at      INTEGER,
  uploaded_at      INTEGER,
  released_at      INTEGER,
  delivered_at     INTEGER,
  deleted_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_transfers_user_phase ON transfers(user_id, phase);
CREATE INDEX IF NOT EXISTS idx_transfers_room ON transfers(room_id);
CREATE TABLE IF NOT EXISTS transfer_chunks(
  transfer_id TEXT NOT NULL,
  n           INTEGER NOT NULL,
  size        INTEGER NOT NULL,
  PRIMARY KEY(transfer_id, n)
);
-- Inbound sources (src/inbound.js): an outside tool the user lets post
-- reports into one conversation of its own. token_hash is the sha256 of a
-- key that can do nothing else. inbound_posts holds one row per accepted
-- report for the caps and the duplicate check: a hash and a size, never
-- the text.
CREATE TABLE IF NOT EXISTS inbound_sources(
  id                TEXT PRIMARY KEY,
  user_id           INTEGER NOT NULL REFERENCES users(id),
  name              TEXT NOT NULL,
  token_hash        TEXT NOT NULL UNIQUE,
  convo_id          TEXT NOT NULL,
  enabled           INTEGER NOT NULL DEFAULT 1,
  hourly_max        INTEGER NOT NULL,
  daily_max         INTEGER NOT NULL,
  announced         INTEGER NOT NULL DEFAULT 0,
  limit_notified_at INTEGER,
  last_post_at      INTEGER,
  created_at        INTEGER NOT NULL,
  replies           INTEGER NOT NULL DEFAULT 0,
  replies_seen_seq  INTEGER NOT NULL DEFAULT 0,
  replies_done_seq  INTEGER NOT NULL DEFAULT 0,
  replies_live      INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inbound_sources_name ON inbound_sources(user_id, name COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS inbound_posts(
  source_id TEXT NOT NULL,
  ts        INTEGER NOT NULL,
  body_hash TEXT NOT NULL,
  bytes     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbound_posts_source ON inbound_posts(source_id, ts);
-- A file an inbound source sends with a report (src/inbound-files.js): a
-- place made first, filled by an upload, shown when a report names it.
-- secret_hash is the hash of a one-file upload address's secret.
CREATE TABLE IF NOT EXISTS inbound_files(
  id           TEXT PRIMARY KEY,
  source_id    TEXT NOT NULL,
  secret_hash  TEXT UNIQUE,
  name         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  blob_id      TEXT,
  content_type TEXT,
  size         INTEGER,
  used_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inbound_files_source ON inbound_files(source_id, created_at);
CREATE INDEX IF NOT EXISTS idx_inbound_files_blob ON inbound_files(blob_id) WHERE blob_id IS NOT NULL;
`

// Rebuild the parent with FK actions disabled: dropping it with enforcement
// enabled would cascade into its children. Preserve the original DDL, including
// newer columns and constraints, and restore schema objects in the transaction.
function migrateDeviceIds(db) {
  const needsMigration = () => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='devices'").get()
    return row && !/\bAUTOINCREMENT\b/i.test(row.sql) ? row.sql : null
  }
  if (!needsMigration()) return
  const quote = (name) => `"${name.replace(/"/g, '""')}"`
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      // Another opener may have migrated while this connection waited.
      const tableSql = needsMigration()
      if (!tableSql) return

      // Include dangling references before later migrations clean up old rows.
      // Device references use device_id or *_device_id; private tombstones use id.
      let highWater = 0n
      const maxOf = (sql) => {
        const value = db.prepare(sql).safeIntegers().get().n
        if (value != null && value > highWater) highWater = value
      }
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
        for (const col of db.prepare(`PRAGMA table_info(${quote(name)})`).all()) {
          if (col.name === 'device_id' || col.name.endsWith('_device_id')
            || (col.name === 'id' && ['devices', 'revoked_private_devices'].includes(name))) {
            maxOf(`SELECT MAX(${quote(col.name)}) AS n FROM ${quote(name)}`)
          }
        }
      }
      // Events retain device-scoped idempotency keys after revocation. Accept
      // only decimal int64 ids; CAST alone also accepts malformed numeric prefixes.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) {
        maxOf(`SELECT MAX(CAST(seg AS INTEGER)) AS n FROM (
          SELECT substr(rest, 1, instr(rest, ':') - 1) AS seg FROM (
            SELECT substr(idem_key, instr(idem_key, ':') + 1) AS rest FROM events
            WHERE idem_key IS NOT NULL
              AND (idem_key LIKE 'client:%:%' OR idem_key LIKE 'agent:%:%')
          )) WHERE length(seg) BETWEEN 1 AND 19 AND seg NOT GLOB '*[^0-9]*'
            AND (length(seg) < 19 OR seg <= '9223372036854775807')`)
      }

      // Views and triggers on other tables can also reference devices and
      // prevent ALTER TABLE from renaming its replacement while they exist.
      const objects = db.prepare(`SELECT type, name, sql FROM sqlite_master
        WHERE type IN ('view','trigger') OR (type='index' AND tbl_name='devices' AND sql IS NOT NULL)`).all()
      for (const obj of objects) db.exec(`DROP ${obj.type} ${quote(obj.name)}`)
      const ddl = tableSql.replace(/^(CREATE TABLE\s+)(?:"devices"|`devices`|\[devices\]|devices)/i, '$1devices_ai')
        .replace(/\bid\s+INTEGER\s+PRIMARY\s+KEY\b/i, '$& AUTOINCREMENT')
      if (!/\bAUTOINCREMENT\b/i.test(ddl)) throw new Error('Unrecognized devices primary key')
      db.exec(ddl)
      db.exec(`INSERT INTO devices_ai SELECT * FROM devices;
        DROP TABLE devices;
        ALTER TABLE devices_ai RENAME TO devices;`)
      for (const obj of objects) db.exec(obj.sql)
      db.prepare("DELETE FROM sqlite_sequence WHERE name='devices'").run()
      db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES('devices', ?)").run(highWater)
    }).immediate()
  } finally {
    db.pragma('foreign_keys = ON')
  }
}

// Integrations (src/integrations.js) are a third device kind. SQLite cannot
// widen a CHECK, so a devices table from before is rebuilt once, the same
// way as migrateDeviceIds: its own definition with the one CHECK replaced
// (every column added by ALTER since is kept), the views, triggers and
// indexes dropped and recreated around it, and the AUTOINCREMENT high-water
// kept, since dropping the table drops its sqlite_sequence row. Idempotent:
// it runs only while the stored definition still has the old CHECK.
const DEVICE_KIND_CHECK_OLD = /CHECK\s*\(\s*kind\s+IN\s*\(\s*'client'\s*,\s*'agent'\s*\)\s*\)/i
const DEVICE_KIND_CHECK_NEW = "CHECK(kind IN ('client','agent','integration'))"
function widenDeviceKinds(db) {
  // A table with no kind CHECK at all (a very old one) already takes the
  // new kind and is left alone.
  const needsWidening = () => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='devices'").get()
    if (!row || row.sql.includes("'integration'") || !/CHECK\s*\(\s*kind\s+IN\b/i.test(row.sql)) return null
    if (!DEVICE_KIND_CHECK_OLD.test(row.sql)) throw new Error('devices: unexpected kind CHECK, cannot add integration')
    return row.sql
  }
  if (!needsWidening()) return false
  const quote = (name) => `"${name.replace(/"/g, '""')}"`
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      // Another opener may have rebuilt while this connection waited.
      const tableSql = needsWidening()
      if (!tableSql) return
      const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='devices'").safeIntegers().get()?.seq ?? null
      const objects = db.prepare(`SELECT type, name, sql FROM sqlite_master
        WHERE type IN ('view','trigger') OR (type='index' AND tbl_name='devices' AND sql IS NOT NULL)`).all()
      for (const obj of objects) db.exec(`DROP ${obj.type} ${quote(obj.name)}`)
      const ddl = tableSql
        .replace(/^(CREATE TABLE\s+)(?:IF NOT EXISTS\s+)?(?:"devices"|`devices`|\[devices\]|devices)/i, '$1devices_kind_new')
        .replace(DEVICE_KIND_CHECK_OLD, DEVICE_KIND_CHECK_NEW)
      if (!ddl.startsWith('CREATE TABLE devices_kind_new') || !ddl.includes(DEVICE_KIND_CHECK_NEW)) throw new Error('devices: cannot rewrite the table definition')
      db.exec(ddl)
      db.exec(`INSERT INTO devices_kind_new SELECT * FROM devices;
        DROP TABLE devices;
        ALTER TABLE devices_kind_new RENAME TO devices;`)
      for (const obj of objects) db.exec(obj.sql)
      db.prepare("DELETE FROM sqlite_sequence WHERE name='devices'").run()
      if (seq != null) db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES('devices', ?)").run(seq)
    }).immediate()
  } finally {
    db.pragma('foreign_keys = ON')
  }
  return true
}

export function defaultCacheMb(totalMem = os.totalmem()) {
  return Math.max(8, Math.min(64, Math.floor(totalMem / 1048576 / 16)))
}

// private_devices: the ids every read-time sieve asks about ("is this
// device private?"): a device whose private flag is set, and a revoked
// private device's tombstone. It used to be a view over the two tables. A
// sieve probes it once per item, milestone or conversation it filters, and
// each probe of the UNION ALL view ran both halves, so on a few thousand
// missions the sieve alone took about half of GET /projects. It is now a
// table the triggers below keep equal to that union, so a probe is one
// primary-key lookup. Every open checks it against the union and rewrites
// it if they differ, so nothing that slipped past the triggers (a build
// from before them, say) can leave a private device unlisted. An older
// build's CREATE VIEW IF NOT EXISTS is a no-op on the table, and the
// triggers live in the database, so they keep it right under that build
// too.
const PRIVATE_DEVICES_UNION = 'SELECT id FROM devices WHERE private = 1 UNION SELECT id FROM revoked_private_devices'
const PRIVATE_DEVICES_TRIGGERS = ['private_devices_device_ai', 'private_devices_device_au', 'private_devices_device_ad',
  'private_devices_revoked_ai', 'private_devices_revoked_au', 'private_devices_revoked_ad']
// Reads only: true when private_devices is the table, every trigger is in
// place and the table equals the union, so an ordinary open takes no lock.
function privateDevicesInPlace(db) {
  const kind = db.prepare("SELECT type FROM sqlite_master WHERE name='private_devices'").get()?.type
  if (kind !== 'table') return false
  const triggers = db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name IN (SELECT value FROM json_each(?))`)
    .get(JSON.stringify(PRIVATE_DEVICES_TRIGGERS)).n
  if (triggers !== PRIVATE_DEVICES_TRIGGERS.length) return false
  return !db.prepare(`SELECT 1 FROM (${PRIVATE_DEVICES_UNION}) u WHERE u.id NOT IN (SELECT id FROM private_devices)
    UNION ALL SELECT 1 FROM private_devices p WHERE p.id NOT IN (${PRIVATE_DEVICES_UNION}) LIMIT 1`).get()
}
// The change itself runs under the write lock (an IMMEDIATE transaction),
// re-checked there: another opener may have done it while this one waited,
// and a deferred transaction that read first could fail with a busy
// snapshot when it came to write instead of waiting.
function ensurePrivateDevices(db) {
  if (privateDevicesInPlace(db)) return
  db.transaction(() => {
    if (privateDevicesInPlace(db)) return
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='private_devices'").get()) db.exec('DROP VIEW private_devices')
    db.exec(`CREATE TABLE IF NOT EXISTS private_devices(id INTEGER PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS private_devices_device_ai AFTER INSERT ON devices WHEN NEW.private = 1 BEGIN
        INSERT OR IGNORE INTO private_devices(id) VALUES (NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS private_devices_device_au AFTER UPDATE OF id, private ON devices BEGIN
        DELETE FROM private_devices WHERE id = OLD.id
          AND NOT EXISTS (SELECT 1 FROM revoked_private_devices WHERE id = OLD.id)
          AND NOT EXISTS (SELECT 1 FROM devices WHERE id = OLD.id AND private = 1);
        INSERT OR IGNORE INTO private_devices(id) SELECT NEW.id WHERE NEW.private = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS private_devices_device_ad AFTER DELETE ON devices BEGIN
        DELETE FROM private_devices WHERE id = OLD.id
          AND NOT EXISTS (SELECT 1 FROM revoked_private_devices WHERE id = OLD.id);
      END;
      CREATE TRIGGER IF NOT EXISTS private_devices_revoked_ai AFTER INSERT ON revoked_private_devices BEGIN
        INSERT OR IGNORE INTO private_devices(id) VALUES (NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS private_devices_revoked_au AFTER UPDATE OF id ON revoked_private_devices BEGIN
        DELETE FROM private_devices WHERE id = OLD.id
          AND NOT EXISTS (SELECT 1 FROM devices WHERE id = OLD.id AND private = 1);
        INSERT OR IGNORE INTO private_devices(id) VALUES (NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS private_devices_revoked_ad AFTER DELETE ON revoked_private_devices BEGIN
        DELETE FROM private_devices WHERE id = OLD.id
          AND NOT EXISTS (SELECT 1 FROM devices WHERE id = OLD.id AND private = 1);
      END;`)
    const drift = db.prepare(`SELECT 1 FROM (${PRIVATE_DEVICES_UNION}) u WHERE u.id NOT IN (SELECT id FROM private_devices)
      UNION ALL SELECT 1 FROM private_devices p WHERE p.id NOT IN (${PRIVATE_DEVICES_UNION}) LIMIT 1`).get()
    if (drift) {
      db.exec('DELETE FROM private_devices')
      db.exec(`INSERT INTO private_devices(id) ${PRIVATE_DEVICES_UNION}`)
    }
  }).immediate()
}

export function openDb(path) {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  // Half of the WAL-checkpoint tail mitigation (measured, not guessed; full
  // method and numbers in docs/wal-checkpoint-profile.md): the WAL file
  // truncates back to <=4MiB on checkpoint reset instead of holding its
  // high-water size forever. Safe and useful for EVERY opener (server, admin
  // CLI, tests). The other half — wal_autocheckpoint=0 — is applied by
  // startServer only, because it is only correct alongside the server's 1s
  // PASSIVE-checkpoint timer; a standalone opener like the admin CLI keeps
  // SQLite's stock inline auto-checkpoint so a long one-shot run (e.g. a
  // backlog retention offload) cannot grow the WAL unbounded.
  db.pragma('journal_size_limit = 4194304')
  // Keep hot pages in-process: synchronous reads can stall the event loop
  // when the disk is busy. The budget is only used as pages are
  // touched but never given back, so the default is small: 64 MiB, capped at
  // 1/16 of RAM for small hosts. Large installs can raise it with
  // MATRON_SQLITE_CACHE_MB.
  const cacheMb = Number(process.env.MATRON_SQLITE_CACHE_MB ?? defaultCacheMb())
  if (Number.isFinite(cacheMb) && cacheMb > 0) db.pragma(`cache_size = -${Math.floor(cacheMb * 1024)}`)
  // Table rebuild needs foreign_keys OFF, which is a no-op inside a
  // transaction, so it runs before the schema transaction below.
  migrateDeviceIds(db)
  // Same reason: widening devices.kind for integrations is a rebuild.
  widenDeviceKinds(db)
  // Schema creation and the search-index bootstrap run in one immediate
  // transaction. db.exec(SCHEMA) is a run of statements, so on its own it is
  // not atomic: if a later statement threw after search_fts_plain had been
  // created but before its 'rebuild', the next open would find the table,
  // skip the rebuild, and the existing rows would never be indexed. Inside
  // the transaction the probes, the CREATE / rebuild / seed steps and the
  // failure rollback go together. A second process opening the same file
  // waits for the write lock (bounded by the busy timeout) instead of
  // interleaving with the probes.
  db.transaction(() => {
    // The unstemmed search mirror is populated by trigger from here on; a
    // database that predates it has rows to index. 'rebuild' reads the
    // content table (seconds for a few hundred thousand prose rows).
    const hadPlainFts = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_fts_plain'").get()
    // Same "was this table already here" probe, for the is_diff migration
    // below — taken before SCHEMA runs, since CREATE TABLE IF NOT EXISTS
    // makes that the only moment a pre-existing search_messages can still be
    // told apart from a table this call is creating for the first time.
    const hadSearchMessages = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_messages'").get()
    const hadBoxLogins = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='box_logins'").get()
    db.exec(SCHEMA)
    // The device zone is private to the sender's agent sockets.
    if (!db.prepare('PRAGMA table_info(events)').all().some((c) => c.name === 'sent_tz')) {
      db.exec('ALTER TABLE events ADD COLUMN sent_tz TEXT')
    }
    const usageWindowCols = db.prepare('PRAGMA table_info(usage_windows)').all()
    if (!usageWindowCols.some((c) => c.name === 'ended_at')) {
      db.exec('ALTER TABLE usage_windows ADD COLUMN ended_at INTEGER')
      // Repair overlapping weekly windows already recorded before early
      // resets were tracked. The later window was observed before the old
      // reset, and its implied start also precedes that reset. The original
      // first percentage is no longer known, so use the dates as evidence.
      // Prefer the first successor, and cap its implied start at its first
      // reading (even if stale reports have since advanced the old last_at).
      db.exec(`UPDATE usage_windows AS a SET ended_at=(
        SELECT MIN(b.first_at, MAX(a.last_at, b.reset_at - 604800000))
        FROM usage_windows AS b
        WHERE b.user_id=a.user_id AND b.account_key=a.account_key AND b.line_id=a.line_id
          AND b.reset_at > a.reset_at + 86400000 AND b.reset_at < a.reset_at + 604800000
          AND b.first_at < a.reset_at
        ORDER BY b.reset_at LIMIT 1
      )`)
    }
    if (!hadBoxLogins) seedBoxLogins(db)
    if (!hadPlainFts) db.exec("INSERT INTO search_fts_plain(search_fts_plain) VALUES('rebuild')")
    // search_messages.is_diff (spec 2026-10-12 unified search): a
    // pre-existing table predates the column and needs the ALTER; SCHEMA's
    // CREATE TABLE IF NOT EXISTS already includes it for a brand new one.
    // Seed search_isdiff_state's cursor the first time either way (see the
    // table's own comment above for the fresh-vs-migrated rule): 0 for an
    // old table whose rows may be wrongly defaulted, or the current max
    // events rowid for a table just created now — every row it will ever
    // hold gets is_diff set correctly at insert time, live or via
    // backfillSearchIndex's own INSERT, so there is nothing to fix.
    const searchMessageCols = db.prepare('PRAGMA table_info(search_messages)').all()
    if (!searchMessageCols.some((c) => c.name === 'is_diff')) {
      db.exec('ALTER TABLE search_messages ADD COLUMN is_diff INTEGER NOT NULL DEFAULT 0')
    }
    if (!db.prepare('SELECT 1 FROM search_isdiff_state WHERE id=1').get()) {
      const seedCursor = hadSearchMessages
        ? 0
        : db.prepare('SELECT COALESCE(MAX(rowid),0) AS r FROM events').get().r
      db.prepare('INSERT INTO search_isdiff_state(id, last_rowid) VALUES(1, ?)').run(seedCursor)
    }
  }).immediate()
  // Older live DBs predate apns_env (only apns_token existed) — in-place
  // migration, never a destructive rebuild. Sygnal lesson: environment
  // ('sandbox'|'prod') has to be tracked per device, not assumed from topic.
  const deviceCols = db.prepare('PRAGMA table_info(devices)').all()
  if (!deviceCols.some((c) => c.name === 'apns_env')) {
    db.exec('ALTER TABLE devices ADD COLUMN apns_env TEXT')
  }
  // Retired per-device notification prefs. Nothing reads or writes the
  // column any more (the user's synced settings and the device's push_level
  // replaced it); it is still added so every database has the same shape.
  if (!deviceCols.some((c) => c.name === 'push_prefs')) {
    db.exec('ALTER TABLE devices ADD COLUMN push_prefs TEXT')
  }
  // Per-device agent-visibility flag (spec: agent visibility & privacy).
  // `private=1` = invisible and unreachable to OTHER agent devices — not to
  // the user's own client devices, which see everything unchanged. Enforced
  // at: GET /roster, GET /search, around_seq context reads, room ops (via
  // loadRoom) and invite targeting, read_marker, convo_upsert's
  // private-owner takeover guard, GET /snapshot, GET /metrics, and
  // GET /missions, GET /missions/:id, GET /milestones — see
  // docs/protocol.md "Device privacy" for the full enumeration.
  // `private_pinned=1` records that
  // matron-admin owns the flag: the bridge's per-hello assertion is ignored
  // while pinned, so a deploy that forgot MATRON_AGENT_PRIVATE can never
  // silently unmark a machine (admin wins — spec precedence decision).
  if (!deviceCols.some((c) => c.name === 'private')) {
    db.exec('ALTER TABLE devices ADD COLUMN private INTEGER NOT NULL DEFAULT 0')
  }
  if (!deviceCols.some((c) => c.name === 'private_pinned')) {
    db.exec('ALTER TABLE devices ADD COLUMN private_pinned INTEGER NOT NULL DEFAULT 0')
  }
  // `private_eligible` decides whether the bridge's hello may RAISE the flag.
  // NULL = the device has not said hello yet: its first hello decides (a box
  // paired with MATRON_AGENT_PRIVATE set comes up private, as before). After
  // that a hello may only raise the flag on an eligible device (1); lowering
  // is always allowed and never clears eligibility, so a private box whose
  // env var goes missing for a restart can come back. An ordinary device
  // (0) cannot make itself private: being private lifts every sieve, so it
  // takes the operator (matron-admin device private <id> on). Existing rows
  // are backfilled from their current flag.
  if (!deviceCols.some((c) => c.name === 'private_eligible')) {
    db.exec('ALTER TABLE devices ADD COLUMN private_eligible INTEGER')
    db.exec('UPDATE devices SET private_eligible = private')
  }
  // Revoked private devices keep a tombstone. Revocation deletes the
  // devices row (the cascades and the token check depend on that), but the
  // conversations, milestones, items, mission and project statuses a private
  // box wrote outlive it, and every read-time sieve asks "is this device
  // private?" by its id. Without the tombstone the answer turns to "no" the
  // moment the row goes, and everything the box wrote becomes readable by
  // ordinary agents. The trigger writes the tombstone whatever deletes the
  // row (the HTTP route, the admin CLI), and the view is what every sieve
  // reads: the live flag for devices that exist, the tombstone for those
  // that do not. A tombstoned id must never be handed to a new device: it
  // would inherit the private flag and read everything private. issueDevice (auth.js)
  // allocates above both tables, and the second trigger refuses anything
  // else that tries.
  db.exec(`CREATE TABLE IF NOT EXISTS revoked_private_devices(
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    revoked_at INTEGER NOT NULL
  )`)
  db.exec(`CREATE TRIGGER IF NOT EXISTS devices_private_tombstone AFTER DELETE ON devices WHEN OLD.private = 1
    BEGIN
      INSERT OR REPLACE INTO revoked_private_devices(id, user_id, revoked_at)
        VALUES(OLD.id, OLD.user_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
    END`)
  db.exec(`CREATE TRIGGER IF NOT EXISTS devices_no_tombstone_reuse AFTER INSERT ON devices
    WHEN EXISTS (SELECT 1 FROM revoked_private_devices WHERE id = NEW.id)
    BEGIN
      SELECT RAISE(ABORT, 'device id belongs to a revoked private device');
    END`)
  // A device's private flag changed (the bridge's hello, or matron-admin
  // from another process): what crossed to other journals may no longer be
  // what their copies should show, either way. Every mission shared with a
  // contact on another journal is queued for a fresh snapshot here, and the
  // outbox's next pass sends it (federation-grants.js resnapshot), so a
  // record from a box that turned private leaves the copy over there.
  db.exec(`CREATE TABLE IF NOT EXISTS fed_resnapshot(
    grant_id   TEXT PRIMARY KEY,
    queued_at  INTEGER NOT NULL
  )`)
  db.exec(`CREATE TRIGGER IF NOT EXISTS devices_private_resnapshot AFTER UPDATE OF private ON devices
    WHEN COALESCE(OLD.private, 0) <> COALESCE(NEW.private, 0)
    BEGIN
      INSERT OR IGNORE INTO fed_resnapshot(grant_id, queued_at)
        SELECT g.id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
        FROM grants g JOIN contacts oc ON oc.id = g.contact_id AND oc.state = 'active' AND oc.peer_journal IS NOT NULL
        WHERE g.subject_kind = 'mission' AND g.state = 'active' AND g.level <> 'owner';
    END`)
  ensurePrivateDevices(db)
  // User-chosen roster tag character (spec: box tag characters). ONE grapheme,
  // NULL = automatic (clients derive a letter from the name). Journal-held so
  // the same letter shows on every device — it used to live in each app's
  // local defaults, which is exactly why it never followed the user.
  if (!deviceCols.some((c) => c.name === 'tag_char')) {
    db.exec('ALTER TABLE devices ADD COLUMN tag_char TEXT')
  }
  // When the wake command last refused this box (exit 2: not a box it can
  // start — a Mac, say). NULL = never refused, or woken since. See
  // isWakeableDevice in src/wake.js.
  if (!deviceCols.some((c) => c.name === 'wake_refused_at')) {
    db.exec('ALTER TABLE devices ADD COLUMN wake_refused_at INTEGER')
  }
  // A box whose asks only the user may approve: POST /consent/answer
  // refuses a Coordinator approval of any ask this device takes part in
  // (src/consent.js isUserOnlyAsk). Admin-set only (matron-admin device
  // consent); no bridge can assert or clear it.
  if (!deviceCols.some((c) => c.name === 'consent_user_only')) {
    db.exec('ALTER TABLE devices ADD COLUMN consent_user_only INTEGER NOT NULL DEFAULT 0')
  }
  // Approval keys (src/approval-keys.js): a P-256 key per client device
  // that signs statements for dangerous actions. A key belongs to the
  // account, not the sign-in: only an explicit revoke (revoked_at) ends it.
  // device_id is the client device that may sign with it; NULL while it is
  // attached to none. enrolled_via 'password' (password and TOTP) or
  // 'device' (approved by enrolled_by, the key_id that signed for it).
  // approval_nonces are single use (used_at) for five minutes;
  // approval_key_requests are a new device's asks, ten minutes each.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_keys(
      id           INTEGER PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id),
      key_id       TEXT NOT NULL UNIQUE,
      public_key   TEXT NOT NULL,
      alg          TEXT NOT NULL,
      name         TEXT NOT NULL,
      device_id    INTEGER,
      enrolled_via TEXT NOT NULL,
      enrolled_by  TEXT,
      created_at   INTEGER NOT NULL,
      revoked_at   INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_approval_keys_user ON approval_keys(user_id, revoked_at);
    CREATE INDEX IF NOT EXISTS idx_approval_keys_device ON approval_keys(device_id);
    CREATE TABLE IF NOT EXISTS approval_nonces(
      nonce      TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      device_id  INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      used_at    INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_approval_nonces_created ON approval_nonces(created_at);
    CREATE TABLE IF NOT EXISTS approval_key_requests(
      id         TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      device_id  INTEGER NOT NULL,
      public_key TEXT NOT NULL,
      name       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approval_key_requests_user ON approval_key_requests(user_id, created_at);
  `)
  // Whatever deletes a device row (a revoke, a password change or reset
  // signing the others out) takes its nonces and key requests with it, and
  // leaves its live keys attached to no device: device ids can be handed out
  // again (auth.js issueDevice), and a key must never follow an id to a new
  // sign-in. The key itself stays enrolled until the app re-attaches it
  // (POST /approval-keys/attach); an explicit revoke (auth.js) revokes it
  // before the row goes. Revoked keys lose the id too, so the key list never
  // names a later device that was given it.
  //
  // A database made with the earlier body (which left a revoked key's id in
  // place) gets this one, in one transaction so no delete runs between the
  // drop and the create; and a key still naming a device that is gone loses
  // the id.
  const detachSql = `CREATE TRIGGER devices_approval_detach AFTER DELETE ON devices
    BEGIN
      UPDATE approval_keys SET device_id = NULL WHERE device_id = OLD.id;
      DELETE FROM approval_nonces WHERE device_id = OLD.id;
      DELETE FROM approval_key_requests WHERE device_id = OLD.id;
    END`
  db.transaction(() => {
    const current = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='devices_approval_detach'").get()?.sql
    if (current !== detachSql) {
      db.exec('DROP TRIGGER IF EXISTS devices_approval_detach')
      db.exec(detachSql)
    }
    db.exec(`UPDATE approval_keys SET device_id = NULL
      WHERE device_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.id = approval_keys.device_id)`)
    // Immediate: a deferred one that read the trigger and then wrote would
    // fail with SQLITE_BUSY (no busy wait) when another opener wrote first.
  }).immediate()
  // An APNs token names a physical app install, so at most one device row may
  // hold it. Re-pairing creates a NEW device row, and until setApnsRegistration
  // learned to claim the token, every superseded row kept it: on one deployment one Mac
  // token was spread across 18 rows, so a single event fanned out as 18 sends
  // to the same device and APNs 429'd all but one (~9,300 rate_limited in a
  // day). Collapse the historical duplicates, newest row wins — it is the live
  // registration, the older ones are dead re-pairs. Runs before the unique
  // index below, which is what keeps the invariant true from here on.
  db.exec(`
    UPDATE devices SET apns_token=NULL, apns_env=NULL
     WHERE apns_token IS NOT NULL
       AND id < (SELECT MAX(d2.id) FROM devices d2 WHERE d2.apns_token = devices.apns_token)
  `)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_apns_token ON devices(apns_token) WHERE apns_token IS NOT NULL')
  // Which agent device manages this conversation — recorded by convo_upsert,
  // read by the delivery scoping in ws.js/hub.js. NULL (every row predating
  // this column, or a convo whose bridge hasn't re-upserted yet) means
  // "unknown": those keep the legacy broadcast-to-all-agents delivery.
  // Deliberately NOT a foreign key: device revocation is a bare DELETE on
  // devices (revokeDevice), and a dangling owner id here must never block
  // it — a dangling id simply matches no live connection.
  const convoCols = db.prepare('PRAGMA table_info(conversations)').all()
  if (!convoCols.some((c) => c.name === 'agent_device_id')) {
    db.exec('ALTER TABLE conversations ADD COLUMN agent_device_id INTEGER')
  }
  // Keep the last known box name independently of the device roster.
  // Person-room twins can point at another account's device: do not copy
  // another account's device metadata into the guest's conversation.
  if (!convoCols.some((c) => c.name === 'agent_device_name')) {
    db.transaction(() => {
      db.exec(`ALTER TABLE conversations ADD COLUMN agent_device_name TEXT;
        UPDATE conversations SET agent_device_name = (
          SELECT name FROM devices WHERE id=conversations.agent_device_id
            AND user_id=conversations.owner_user_id AND kind='agent'
        )`)
    })()
  }
  // Cover every conversation writer. No delete trigger: retain the name.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS convo_device_name_insert AFTER INSERT ON conversations
    WHEN NEW.agent_device_id IS NOT NULL BEGIN
      UPDATE conversations SET agent_device_name = (
        SELECT name FROM devices WHERE id=NEW.agent_device_id AND user_id=NEW.owner_user_id AND kind='agent'
      ) WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS convo_device_name_update AFTER UPDATE OF agent_device_id ON conversations
    WHEN NEW.agent_device_id IS NOT OLD.agent_device_id BEGIN
      UPDATE conversations SET agent_device_name = (
        SELECT name FROM devices WHERE id=NEW.agent_device_id AND user_id=NEW.owner_user_id AND kind='agent'
      ) WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS convo_device_name_rename AFTER UPDATE OF name ON devices
    WHEN NEW.kind='agent' AND NEW.name IS NOT OLD.name BEGIN
      UPDATE conversations SET agent_device_name=NEW.name
        WHERE agent_device_id=NEW.id AND owner_user_id=NEW.user_id;
    END;
  `)
  // Links a subagent's durable child conversation to its parent conversation
  // (spec: subagent sub-chats). Set once at creation by convo_upsert and
  // immutable afterwards (see upsertConversation). NULL for every normal
  // conversation and every row predating this column. Deliberately NOT a
  // foreign key — same rationale as agent_device_id, and a child's upsert may
  // legitimately arrive before its parent's row exists (ordering between the
  // two is not guaranteed), so a dangling reference must be storable as-is.
  if (!convoCols.some((c) => c.name === 'parent_convo_id')) {
    db.exec('ALTER TABLE conversations ADD COLUMN parent_convo_id TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_parent ON conversations(parent_convo_id)')
  // How a session ENDED, as distinct from session_state's where-is-it-now
  // (spec: Codex run visualization). A Codex child run finishes 'completed',
  // 'interrupted' or 'failed' — all three land in session_state 'done', so the
  // distinction needs its own column. NULL for every normal conversation and
  // every row predating this column, which is what clients render as "no
  // outcome to show".
  //
  // Deliberately NOT a CHECK constraint, unlike session_state. The vocabulary
  // is the writing bridge's, not the journal's: a bridge that grows a fourth
  // outcome must not start failing writes against an older server. Shape is
  // validated at the ws boundary (non-empty bounded string) and clients
  // already render an unrecognised value as "status unknown", so an unknown
  // outcome degrades instead of breaking.
  if (!convoCols.some((c) => c.name === 'session_outcome')) {
    db.exec('ALTER TABLE conversations ADD COLUMN session_outcome TEXT')
  }
  // Which KIND of agent backs this conversation — e.g. 'claude' or 'codex' —
  // recorded by convo_upsert. Distinct from
  // agent_device_id: one agent device (a bridge) hosts BOTH claude and codex
  // sessions and stamps the same agent_device_id on every conversation it owns,
  // so the owning device cannot distinguish the backend — the kind is a
  // per-conversation fact. NULL for every normal conversation and every row
  // predating this column, which clients render as "no agent-kind marker".
  //
  // Deliberately NOT a CHECK constraint, mirroring session_outcome: the
  // vocabulary is the writing bridge's, not the journal's. A bridge that grows
  // a third backend must not start failing writes against an older server.
  // Shape is validated at the ws boundary (non-empty bounded string) and
  // clients render an unrecognised value as no marker, so an unknown kind
  // degrades instead of breaking. Mutable last-write-wins (COALESCE) like
  // session_outcome — a conversation can switch backend (a claude<->codex
  // agent switch) and an upsert that omits it leaves the recorded kind alone.
  if (!convoCols.some((c) => c.name === 'agent_kind')) {
    db.exec('ALTER TABLE conversations ADD COLUMN agent_kind TEXT')
  }
  // Classify legacy script-posted conversations once, with the same rule
  // used at creation. Journal-generated non-UUID ids are not channels.
  if (!convoCols.some((c) => c.name === 'kind')) {
    db.transaction(() => {
      db.exec('ALTER TABLE conversations ADD COLUMN kind TEXT')
      const candidates = db.prepare('SELECT id FROM conversations WHERE agent_kind IS NULL AND parent_convo_id IS NULL').all()
      const update = db.prepare("UPDATE conversations SET kind='channel' WHERE id=?")
      for (const row of candidates) {
        if (conversationKind(row) === 'channel') update.run(row.id)
      }
    })()
  }
  // Rolling 2-3 sentence conversation summary, maintained by the owning
  // bridge's title pass (spec: agent chat phase 2) — roster targeting
  // metadata. Same don't-clobber discipline as title: only an upsert that
  // carries it changes it.
  if (!convoCols.some((c) => c.name === 'summary')) {
    db.exec("ALTER TABLE conversations ADD COLUMN summary TEXT NOT NULL DEFAULT ''")
  }
  // Server observation time of the last summary change; 0 means unknown.
  // Legacy rows stay at 0 rather than presenting old text as freshly generated.
  if (!convoCols.some((c) => c.name === 'summary_updated_at')) {
    db.exec('ALTER TABLE conversations ADD COLUMN summary_updated_at INTEGER NOT NULL DEFAULT 0')
  }
  // Displayed pixel size of an image blob (spec: 2026-10-01 item thread
  // layout shift), read from the file's own header by image-size.js. NULL =
  // not read yet (blobs from before this column; backfillImageDims and
  // blobImageDims fill them in), 0 × 0 = read, and not an image we can size.
  const blobCols = db.prepare('PRAGMA table_info(blobs)').all()
  if (!blobCols.some((c) => c.name === 'width')) db.exec('ALTER TABLE blobs ADD COLUMN width INTEGER')
  if (!blobCols.some((c) => c.name === 'height')) db.exec('ALTER TABLE blobs ADD COLUMN height INTEGER')
  // A voice note's words, transcribed at upload when the journal has a cloud
  // transcriber (blob-transcripts.js). transcript_status NULL = never asked,
  // else 'pending' | 'done' | 'failed'; transcript is set only when 'done'.
  if (!blobCols.some((c) => c.name === 'transcript')) db.exec('ALTER TABLE blobs ADD COLUMN transcript TEXT')
  if (!blobCols.some((c) => c.name === 'transcript_status')) db.exec('ALTER TABLE blobs ADD COLUMN transcript_status TEXT')
  // When the words landed: the clock runExpireVoiceNotes (retention.js)
  // measures a chat voice note's audio life from.
  if (!blobCols.some((c) => c.name === 'transcribed_at')) db.exec('ALTER TABLE blobs ADD COLUMN transcribed_at INTEGER')
  // A video upload's words with their timing: JSON [{start_ms, text}], set
  // with transcript when a video job is 'done'; NULL for audio and for every
  // row before this column.
  if (!blobCols.some((c) => c.name === 'transcript_segments')) db.exec('ALTER TABLE blobs ADD COLUMN transcript_segments TEXT')
  // When the journal was last asked to transcribe the row (at upload, or by
  // a retry): the clock blob-transcripts.js recover() judges a leftover
  // 'pending' row by. NULL on rows before it (created_at stands in).
  if (!blobCols.some((c) => c.name === 'transcript_asked_at')) db.exec('ALTER TABLE blobs ADD COLUMN transcript_asked_at INTEGER')
  // Keeps the per-user quota SUM (see userBlobBytes, run on every upload) a
  // read of this index alone. `size` is in it for that: with the owner only,
  // the sum fetched every blob's row (107k of them on a large journal), seconds
  // of disk reads on the event loop when they were not cached.
  db.exec('CREATE INDEX IF NOT EXISTS idx_blobs_owner_size ON blobs(owner_user_id, size)')
  db.exec('DROP INDEX IF EXISTS idx_blobs_owner')
  // Media reaper (runReapMedia) probes events by blob_ref three ways
  // (candidate join, tool_output guard, tombstone refs) — without this,
  // each is a full events scan, synchronous, inside the listen callback.
  // Partial: most events carry no blob_ref.
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_blob_ref ON events(blob_ref) WHERE blob_ref IS NOT NULL')
  // One-off repair, idempotent and cheap (idx_events_media narrows the scan
  // to attachment rows; 1,255 rows in ~5 ms on the 1.4M-event production
  // db): image/file events whose blob is named only inside the payload.
  // Agent publishes set no top-level blob_ref until ws.js publishBlobRef
  // learned to fall back to payload.blob_ref (2026-10-02), so the reaper —
  // which joins on this column — could not see any agent-posted attachment.
  // Tombstones (blob_ref: null) and non-string refs are left alone, as are
  // all other event types (a text row naming a blob is not an attachment).
  db.exec(`UPDATE events SET blob_ref = json_extract(payload, '$.blob_ref')
    WHERE type IN ('image', 'file') AND blob_ref IS NULL AND json_valid(payload)
      AND json_type(payload, '$.blob_ref') = 'text'`)
  // SQLite cannot ALTER a CHECK constraint, so convo_agents needs a rebuild to
  // add consent states (awaiting_user, denied) and new columns (topic, delivered_at).
  // delivered_at = created_at is correct for pre-consent flow (rows were delivered
  // at creation or the row was deleted and recreated).
  const caDef = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='convo_agents'").get()
  if (caDef && !caDef.sql.includes('awaiting_user')) {
    db.exec(`
      CREATE TABLE convo_agents_new(
        convo_id TEXT NOT NULL,
        agent_device_id INTEGER NOT NULL,
        initiator_device_id INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('awaiting_user','invited','joined','refused','denied','left','expired')),
        justification TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        answered_at INTEGER,
        delivered_at INTEGER,
        PRIMARY KEY(convo_id, agent_device_id)
      );
      INSERT INTO convo_agents_new(convo_id, agent_device_id, initiator_device_id, state, justification, created_at, answered_at, delivered_at)
        SELECT convo_id, agent_device_id, initiator_device_id, state, justification, created_at, answered_at, created_at FROM convo_agents;
      DROP TABLE convo_agents;
      ALTER TABLE convo_agents_new RENAME TO convo_agents;
    `)
  }
  // Which of the target device's conversations the requester actually meant
  // (spec: agent chat phase 3.5). An agent picks a CONVERSATION off /roster,
  // but the invite used to resolve down to that conversation's owning DEVICE
  // and drop the convo id — so a receiving bridge running several sessions
  // could not tell which was meant, guessed at the most recently active one,
  // and landed a stranger's chat request in an unrelated conversation.
  // NULL = a pre-3.5 requester that never sent one; the receiver falls back
  // to its old guess for those, so the column is additive in both directions.
  //
  // Deliberately AFTER the CHECK-constraint rebuild above: that path recreates
  // the table from a fixed definition, so an ALTER placed before it would be
  // dropped on exactly the databases that take both migrations.
  const convoAgentCols = db.prepare('PRAGMA table_info(convo_agents)').all()
  if (!convoAgentCols.some((c) => c.name === 'target_convo_id')) {
    db.exec('ALTER TABLE convo_agents ADD COLUMN target_convo_id TEXT')
  }
  // Retrofit the agent_device_id -> devices cascade onto databases created
  // before it (see the CREATE TABLE above for why it exists). Last of the
  // convo_agents migrations for the same reason the ALTER is second: this
  // recreates the table from a fixed definition, so anything placed after it
  // would be lost on the databases that take every migration.
  //
  // The copy filters rows whose device is already gone. That is not
  // defensive tidying — those rows are the bug this constraint closes, left
  // behind by `matron-admin device revoke`, and with foreign_keys=ON the
  // INSERT would fail outright rather than carry them across.
  const caNow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='convo_agents'").get()
  if (caNow && !caNow.sql.includes('ON DELETE CASCADE')) {
    const orphans = db.prepare(
      'SELECT COUNT(*) n FROM convo_agents WHERE agent_device_id NOT IN (SELECT id FROM devices)'
    ).get().n
    db.exec(`
      CREATE TABLE convo_agents_fk(
        convo_id TEXT NOT NULL,
        agent_device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        initiator_device_id INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('awaiting_user','invited','joined','refused','denied','left','expired')),
        justification TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        answered_at INTEGER,
        delivered_at INTEGER,
        target_convo_id TEXT,
        PRIMARY KEY(convo_id, agent_device_id)
      );
      INSERT INTO convo_agents_fk
        SELECT convo_id, agent_device_id, initiator_device_id, state, justification, topic,
               created_at, answered_at, delivered_at, target_convo_id
          FROM convo_agents WHERE agent_device_id IN (SELECT id FROM devices);
      DROP TABLE convo_agents;
      ALTER TABLE convo_agents_fk RENAME TO convo_agents;
    `)
    if (orphans > 0) {
      console.log(`convo_agents: dropped ${orphans} membership row(s) whose device was already revoked`)
    }
  }
  // Which of the REQUESTER's conversations asked (agent_invite's
  // from_convo_id). The card always showed it; now it is also persisted and
  // relayed on the request frame, because the invited bridge keys its
  // one-room-per-pair lookup on the peer device PLUS the peer's conversation
  // and could only ever learn the device — so a guest calling the inviter
  // back found no room and opened a second one in the other direction. NULL
  // for a pre-existing row or a requester that named no conversation. After
  // both rebuilds above, for the reason target_convo_id is.
  const caColsBefore = db.prepare('PRAGMA table_info(convo_agents)').all()
  if (!caColsBefore.some((c) => c.name === 'initiator_convo_id')) {
    db.exec('ALTER TABLE convo_agents ADD COLUMN initiator_convo_id TEXT')
  }
  // Consent items (spec 2026-09-22 consent-items): the tracker item that
  // mirrors a parked chat ask, NULL for rows predating the mirror. After
  // BOTH convo_agents rebuilds above for the reason target_convo_id is: a
  // rebuild recreates the table from a fixed definition. A renewed row
  // (a fresh ask after a deny/expiry) gets a fresh item, overwriting this.
  const caCols = db.prepare('PRAGMA table_info(convo_agents)').all()
  if (!caCols.some((c) => c.name === 'item_id')) {
    db.exec('ALTER TABLE convo_agents ADD COLUMN item_id TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_convo_agents_item ON convo_agents(item_id)')
  // Room participant conversations (participant_convos, see
  // participantConvoIds in participants.js). Both additive; each backfills
  // exactly what the previous derivation produced, once, when it first
  // appears, so no live room's list changes at deploy.
  //
  // convo_agents.spawn_id: the spawn whose approval created this membership
  // generation (recordJoined), reset to NULL by any renewal. A started
  // spawn's child counts only while that same generation is joined. After
  // both convo_agents rebuilds above, for the reason target_convo_id is.
  // Backfill: the old rule (a joined row created no later than the start).
  const caColsSpawn = db.prepare('PRAGMA table_info(convo_agents)').all()
  if (!caColsSpawn.some((c) => c.name === 'spawn_id')) {
    db.exec('ALTER TABLE convo_agents ADD COLUMN spawn_id TEXT')
    db.exec(`
      UPDATE convo_agents SET spawn_id = (
        SELECT s.id FROM agent_spawn_requests s
         WHERE s.room_id = convo_agents.convo_id AND s.target_device_id = convo_agents.agent_device_id
           AND s.state = 'started' AND convo_agents.created_at <= s.resolved_at
         ORDER BY s.created_at DESC LIMIT 1)
       WHERE state = 'joined'`)
  }
  // room_owner_convos: the room owner's sessions that accepted membership
  // brought in (an accepted owner invite's initiator_convo_id, a started
  // spawn's from_convo_id) — kept off the membership row because a re-invite
  // renews that row. Dissolve deletes a room's rows. Backfill: the old
  // owner-side rule, for rooms with a joined row (others were not showing
  // any owner session and a dissolved one must not get them back).
  const hasOwnerConvos = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_owner_convos'").get()
  if (!hasOwnerConvos) {
    db.exec(`
      CREATE TABLE room_owner_convos(
        room_id TEXT NOT NULL,
        convo_id TEXT NOT NULL,
        device_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(room_id, convo_id)
      );
      INSERT OR IGNORE INTO room_owner_convos(room_id, convo_id, device_id, created_at)
        SELECT room_id, convo_id, device_id, created_at FROM (
          SELECT ca.convo_id AS room_id, ca.initiator_convo_id AS convo_id, ca.initiator_device_id AS device_id, ca.created_at AS created_at, ca.rowid AS rk, 0 AS sub
            FROM convo_agents ca JOIN conversations r ON r.id = ca.convo_id
           WHERE ca.initiator_device_id = r.agent_device_id AND ca.state IN ('joined','left') AND ca.initiator_convo_id IS NOT NULL
          UNION ALL
          SELECT s.room_id, s.from_convo_id, s.from_device_id, s.created_at, s.rowid, 1
            FROM agent_spawn_requests s JOIN conversations r ON r.id = s.room_id
           WHERE s.state = 'started' AND s.from_device_id = r.agent_device_id
        ) o
        WHERE EXISTS(SELECT 1 FROM convo_agents j WHERE j.convo_id = o.room_id AND j.state = 'joined')
        ORDER BY created_at, rk, sub;
    `)
  }
  // Which Claude model the spawned session should run (spec: agent-spawned
  // sessions). An alias like 'opus' or a full model id — the target bridge's
  // vocabulary, not the journal's, so no CHECK: a bridge that learns a new
  // alias must not start failing against an older server, exactly the
  // session_outcome stance above. Shape is bounded at the ws boundary
  // (SPAWN_MODEL_MAX_CHARS) and relayed only when non-empty, so a target that
  // predates the field sees the same `start` params it always saw.
  //
  // Nullable rather than NOT NULL DEFAULT '' (topic's shape) because rows
  // predating this column read NULL and no backfill can invent an answer for
  // them; every reader is a falsy test, so '' and NULL mean the same thing —
  // "the requester named no model".
  const spawnCols = db.prepare('PRAGMA table_info(agent_spawn_requests)').all()
  if (!spawnCols.some((c) => c.name === 'model')) {
    db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN model TEXT')
  }
  // The reasoning effort the spawned session should start at ('high'), the
  // target bridge's --effort vocabulary. Same stance as model: no CHECK,
  // bounded at the ws boundary (SPAWN_EFFORT_MAX_CHARS), nullable for rows
  // predating it, relayed only when non-empty.
  if (!spawnCols.some((c) => c.name === 'effort')) {
    db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN effort TEXT')
  }
  // The agent the spawned session should run ('claude' | 'codex'), when the
  // requester named one (matron-bridge docs/specs/box-defaults.md). NULL =
  // the target box's own default — and every row predating the column.
  if (!spawnCols.some((c) => c.name === 'agent')) {
    db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN agent TEXT')
  }
  // Whether the approved spawn opens a chat room between parent and child
  // (2026-09-17: rooms are opt-in — a spawn is normally a clean break, and
  // an automatic room made the child narrate its progress back to a parent
  // that then relayed it on). DEFAULT 1, not 0: a row parked before the
  // column existed was asked under the always-linked contract, and the
  // card the user is about to tap promised a room. New rows always write
  // the value explicitly (createSpawnRequest), so the default only ever
  // speaks for those pre-migration rows.
  if (!spawnCols.some((c) => c.name === 'link')) {
    db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN link INTEGER NOT NULL DEFAULT 1')
  }
  // The child's session short as first learned from its published title —
  // frozen there so the linked room's title never follows a later child
  // rename (bridge rooms freeze the peer short at creation the same way).
  // NULL until the child's bridge publishes a title with a short.
  if (!spawnCols.some((c) => c.name === 'child_short')) {
    db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN child_short TEXT')
  }
  // Spawning onto a mission (spec 2026-09-23 coordinator redesign §1c): the
  // per-user mission #num the child joins as soon as its conversation is
  // known. NULL = no mission (every row predating the column). A number,
  // not an id — it is what the asking agent named and what the card shows.
  if (!spawnCols.some((c) => c.name === 'mission_num')) {
    db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN mission_num INTEGER')
  }
  // 1 when mission_num was not named by the asker but inherited from the
  // parent conversation's current mission (spawns.js inheritedSpawnMission).
  // An inherited mission that closes before the tap drops off the row
  // instead of failing the spawn: the asker never asked for it.
  if (!spawnCols.some((c) => c.name === 'mission_inherited')) {
    db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN mission_inherited INTEGER NOT NULL DEFAULT 0')
  }
  // Consent items (spec 2026-09-22 consent-items): the tracker item that
  // mirrors this ask, NULL for rows predating the mirror (they resolve
  // without one). Not a foreign key — same stance as mission_id.
  if (!spawnCols.some((c) => c.name === 'item_id')) {
    db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN item_id TEXT')
  }
  // items.js isConsentMirror / listItems' excludeConsent look items up by
  // this column on every agent read; keep both point lookups.
  db.exec('CREATE INDEX IF NOT EXISTS idx_spawn_item ON agent_spawn_requests(item_id)')
  // refreshSpawnRoomTitle (spawns.js) looks a started row up by its child
  // on every titled convo_upsert; keep that a point lookup.
  db.exec('CREATE INDEX IF NOT EXISTS idx_spawn_child ON agent_spawn_requests(child_convo_id)')
  // Missions (spec 2026-09-10): conversations.mission_id is the
  // conversation's CURRENT mission (spec 2026-09-30: see
  // mission_conversations); an item follows its origin conversation but
  // can be moved (PATCH /items/:id {mission}). Both are NULL for every row
  // predating the column. Placed here, after every table-rebuild block, so
  // a rebuild can never drop them. Not foreign keys — same stance as
  // parent_convo_id.
  const missionConvoCols = db.prepare('PRAGMA table_info(conversations)').all()
  if (!missionConvoCols.some((c) => c.name === 'mission_id')) {
    db.exec('ALTER TABLE conversations ADD COLUMN mission_id TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_mission ON conversations(mission_id)')
  const itemMissionCols = db.prepare('PRAGMA table_info(items)').all()
  if (!itemMissionCols.some((c) => c.name === 'mission_id')) {
    db.exec('ALTER TABLE items ADD COLUMN mission_id TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_items_mission ON items(mission_id, state, awaiting)')
  // Consent items (spec 2026-09-22 consent-items): 'spawn' | 'chat' on the
  // tracker mirror of a consent card, NULL on every ordinary item. Carried
  // on the ITEM, not derived from the spawn/convo_agents row that points at
  // it: a renewed chat ask reuses its row and re-points item_id, and a
  // device revoke cascades the row away — either would otherwise turn the
  // old mirror, justification and all, into an ordinary agent-readable item.
  const itemConsentCols = db.prepare('PRAGMA table_info(items)').all()
  if (!itemConsentCols.some((c) => c.name === 'consent')) {
    db.exec('ALTER TABLE items ADD COLUMN consent TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_items_consent ON items(consent)')
  // The project feed's decisions: a project's decision items and answered
  // questions, read mission by mission and kind by kind. Partial, so it holds
  // only those two kinds and no other query picks it over idx_items_mission;
  // a query uses it only when its WHERE names the same `kind IN (...)`.
  db.exec("CREATE INDEX IF NOT EXISTS idx_items_decisions ON items(mission_id, kind) WHERE kind IN ('decision', 'question')")
  // Item action buttons (2026-09-24 item-actions contract): `actions` is the
  // JSON array of one-tap answer labels an agent offered, `chosen_action` the
  // label of the user's most recent tap (NULL until one, and again whenever
  // the offered list changes). Every pre-existing row reads as [] / NULL.
  const itemActionCols = db.prepare('PRAGMA table_info(items)').all()
  if (!itemActionCols.some((c) => c.name === 'actions')) {
    db.exec("ALTER TABLE items ADD COLUMN actions TEXT NOT NULL DEFAULT '[]'")
  }
  // Retirement preserves labels and is independent of a tap. Changing the
  // offer advances its version so a delayed reply cannot retire a new one.
  if (!itemActionCols.some((c) => c.name === 'actions_version')) {
    db.exec('ALTER TABLE items ADD COLUMN actions_version INTEGER NOT NULL DEFAULT 0')
  }
  if (!itemActionCols.some((c) => c.name === 'retired')) {
    db.exec('ALTER TABLE items ADD COLUMN retired INTEGER NOT NULL DEFAULT 0')
  }
  if (!itemActionCols.some((c) => c.name === 'chosen_action')) {
    db.exec('ALTER TABLE items ADD COLUMN chosen_action TEXT')
  }
  // Owner-only items (2026-10-17): `private` is 1 on an item that must never
  // leave its owner however its mission is shared — a bridge's secure-input
  // request (its body carries the live form link), a foreign "Allow once"
  // ask (the exact call another person's turn asked for). Hidden from every
  // grantee and contributor, never copied by a hand-over, never counted on
  // a share card. To the owner's own agents and clients it is an item like
  // any other. 0 on every pre-existing row.
  if (!itemActionCols.some((c) => c.name === 'private')) {
    db.exec('ALTER TABLE items ADD COLUMN private INTEGER NOT NULL DEFAULT 0')
  }
  // Comment action buttons (2026-10-04 comment-actions contract): the same
  // pair as the item's, one level down. `actions` is the list an agent
  // offered on ONE comment (a follow-up question in the thread),
  // `chosen_action` the label of the user's most recent tap on that comment.
  // Per comment, so an older question keeps its own buttons and its answer.
  const commentActionCols = db.prepare('PRAGMA table_info(item_comments)').all()
  if (!commentActionCols.some((c) => c.name === 'actions')) {
    db.exec("ALTER TABLE item_comments ADD COLUMN actions TEXT NOT NULL DEFAULT '[]'")
  }
  // Match a reply to the item's offer as it stood when the reply was written.
  if (!commentActionCols.some((c) => c.name === 'item_actions_version')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN item_actions_version INTEGER NOT NULL DEFAULT 0')
  }
  if (!commentActionCols.some((c) => c.name === 'retired')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN retired INTEGER NOT NULL DEFAULT 0')
  }
  if (!commentActionCols.some((c) => c.name === 'chosen_action')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN chosen_action TEXT')
  }
  // Comment author: the conversation (session) an agent's comment was
  // written from. device_id already names the box; a box hosts many
  // sessions, so the conversation is what tells two of them apart in one
  // thread. NULL = unknown (a row from before the column, a bridge that does
  // not send it, the user's own comments, the journal's own lines).
  if (!commentActionCols.some((c) => c.name === 'convo_id')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN convo_id TEXT')
  }
  // Withdrawn replies (src/withdrawn-comments.js): when the user cancelled a
  // reply while it waited on a busy session's queue, so it never reached the
  // agent. The row stays for the user; agents and search no longer see its
  // words. NULL = never withdrawn.
  if (!commentActionCols.some((c) => c.name === 'withdrawn_at')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN withdrawn_at INTEGER')
  }
  // Notice items (mission: For you): kind 'notice' widens the items CHECK.
  // SQLite cannot ALTER a CHECK, so a database from before it is rebuilt once
  // from its OWN stored definition (every column added by the ALTERs above
  // included) with only the kind list widened — the documented 12-step
  // procedure, foreign keys off so item_comments' references survive the
  // drop. Placed after every items ALTER so the copy carries them all.
  rebuildItemsForNotice(db)
  // Talk requests: person_rooms rows aimed at a person, not a session.
  migratePersonRoomsForTalk(db)
  // Session shares across journals (src/federation-rooms.js): a room's
  // shared session (fed_rooms.session_ref), and the title last sent for a
  // share with a contact on another journal (session_shares.fed_title).
  if (!db.prepare('PRAGMA table_info(fed_rooms)').all().some((c) => c.name === 'session_ref')) db.exec('ALTER TABLE fed_rooms ADD COLUMN session_ref TEXT')
  // When a room opened without its taps (MATRON_FEDERATION_TRUST_ROOMS); the hourly cap counts these.
  if (!db.prepare('PRAGMA table_info(fed_rooms)').all().some((c) => c.name === 'auto_at')) db.exec('ALTER TABLE fed_rooms ADD COLUMN auto_at INTEGER')
  if (!db.prepare('PRAGMA table_info(session_shares)').all().some((c) => c.name === 'fed_title')) db.exec('ALTER TABLE session_shares ADD COLUMN fed_title TEXT')
  // An invite made for one address (src/federation-contacts.js): only that
  // address may use it, and only such an invite carries a contact over to
  // its journal's new key. Probe and ALTER in one immediate transaction, so
  // a server and an admin CLI opening the database at once cannot both add it.
  db.transaction(() => {
    if (!db.prepare('PRAGMA table_info(fed_invites)').all().some((c) => c.name === 'for_address')) db.exec('ALTER TABLE fed_invites ADD COLUMN for_address TEXT')
  }).immediate()
  // Item handover (mission: hand a tracker item from one session to another).
  // An item's origin_convo_id / origin_device_id is its OWNER: every reply,
  // tap, wake and transcript follows it, and a handover moves it. The
  // conversation that first filed the item is kept in filed_convo_id, set on
  // the first handover (NULL = never handed over: the owner filed it).
  // Placed after the notice rebuild so that rebuild never meets the column.
  const itemHandoverCols = db.prepare('PRAGMA table_info(items)').all()
  if (!itemHandoverCols.some((c) => c.name === 'filed_convo_id')) {
    db.exec('ALTER TABLE items ADD COLUMN filed_convo_id TEXT')
  }
  // An item's `working` block (items.js itemWorking): whether the session
  // that owns the item is busy, for the indicator at the foot of an item
  // thread. turn_requested_at is when the user last said something on the
  // item that reaches the agent as a turn; the conversation's two stamps are
  // when its session_state last entered and last left 'running'. All NULL
  // until the first such write. Placed after the notice rebuild, like
  // filed_convo_id.
  // Approval keys (src/approval-keys.js): an agent marks an item, or one
  // comment's buttons, as needing a signed tap. `step_up` is 0/1 and `subject`
  // the JSON text of a flat string map the key's owner is shown; a comment's
  // `approval` is the JSON {statement, signature} of the signed tap that
  // answered it. All inert (0 / NULL) on every row from before the columns.
  if (!itemHandoverCols.some((c) => c.name === 'step_up')) {
    db.exec('ALTER TABLE items ADD COLUMN step_up INTEGER NOT NULL DEFAULT 0')
  }
  if (!itemHandoverCols.some((c) => c.name === 'subject')) {
    db.exec('ALTER TABLE items ADD COLUMN subject TEXT')
  }
  if (!commentActionCols.some((c) => c.name === 'step_up')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN step_up INTEGER NOT NULL DEFAULT 0')
  }
  if (!commentActionCols.some((c) => c.name === 'subject')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN subject TEXT')
  }
  if (!commentActionCols.some((c) => c.name === 'approval')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN approval TEXT')
  }
  // Multi-select answers: `multi_select` is 1 when the user may tick several
  // of the offered labels and send them together, and `chosen_actions` the
  // JSON array of every label the latest answer picked (NULL until one).
  // `chosen_action` keeps naming the first of them, so a reader that knows
  // only the one-tap shape still sees the question as answered. Inert
  // (0 / NULL) on every row from before the columns.
  for (const [table, cols] of [['items', itemHandoverCols], ['item_comments', commentActionCols]]) {
    if (!cols.some((c) => c.name === 'multi_select')) db.exec(`ALTER TABLE ${table} ADD COLUMN multi_select INTEGER NOT NULL DEFAULT 0`)
    if (!cols.some((c) => c.name === 'chosen_actions')) db.exec(`ALTER TABLE ${table} ADD COLUMN chosen_actions TEXT`)
  }
  // Recommended action: the one of an item's (or a comment's) offered labels
  // the agent would pick, so an app can draw that button as the primary one,
  // and an optional one-line reason shown under the buttons. NULL = no
  // recommendation, which every row from before the columns reads as.
  // Re-checked under the write lock: two processes opening the file during
  // the upgrade must not both add them.
  for (const [table, cols] of [['items', itemHandoverCols], ['item_comments', commentActionCols]]) {
    if (cols.some((c) => c.name === 'recommended_action') && cols.some((c) => c.name === 'recommended_reason')) continue
    db.transaction(() => {
      const now = db.prepare(`PRAGMA table_info(${table})`).all()
      if (!now.some((c) => c.name === 'recommended_action')) db.exec(`ALTER TABLE ${table} ADD COLUMN recommended_action TEXT`)
      if (!now.some((c) => c.name === 'recommended_reason')) db.exec(`ALTER TABLE ${table} ADD COLUMN recommended_reason TEXT`)
    }).immediate()
  }
  if (!itemHandoverCols.some((c) => c.name === 'turn_requested_at')) {
    db.exec('ALTER TABLE items ADD COLUMN turn_requested_at INTEGER')
  }
  // The comment whose write made that ask (NULL when the ask had none, e.g.
  // a task the user filed): what item_taken matches before it clears the ask.
  // Re-checked under the write lock: two processes opening the file during
  // the upgrade must not both add it.
  if (!itemHandoverCols.some((c) => c.name === 'turn_request_comment_id')) {
    db.transaction(() => {
      const now = db.prepare('PRAGMA table_info(items)').all()
      if (!now.some((c) => c.name === 'turn_request_comment_id')) db.exec('ALTER TABLE items ADD COLUMN turn_request_comment_id TEXT')
    }).immediate()
  }
  const turnCols = db.prepare('PRAGMA table_info(conversations)').all()
  if (!turnCols.some((c) => c.name === 'turn_started_at')) db.exec('ALTER TABLE conversations ADD COLUMN turn_started_at INTEGER')
  if (!turnCols.some((c) => c.name === 'turn_ended_at')) db.exec('ALTER TABLE conversations ADD COLUMN turn_ended_at INTEGER')
  // The background-work lease (epoch ms) a 'waiting' session's bridge last
  // gave it: its agent still works in the background until then unless the
  // lease is renewed. Written with each session_status event (journal.js
  // append), NULL otherwise. Re-checked under the write lock: two processes
  // opening the file during the upgrade must not both add it.
  if (!turnCols.some((c) => c.name === 'background_until')) {
    db.transaction(() => {
      const now = db.prepare('PRAGMA table_info(conversations)').all()
      if (!now.some((c) => c.name === 'background_until')) db.exec('ALTER TABLE conversations ADD COLUMN background_until INTEGER')
    }).immediate()
  }
  // One row per offer. 'awaiting_user' = parked for the user's tap (a
  // user-only device on either side), 'offered' = with the target session;
  // the rest are settled. At most one pending offer per item.
  db.exec(`CREATE TABLE IF NOT EXISTS item_handovers(
    id                  TEXT PRIMARY KEY,
    item_id             TEXT NOT NULL,
    user_id             INTEGER NOT NULL,
    from_convo_id       TEXT NOT NULL,
    from_device_id      INTEGER,
    to_convo_id         TEXT NOT NULL,
    to_device_id        INTEGER,
    offered_by          TEXT NOT NULL CHECK(offered_by IN ('owner','coordinator','user')),
    offered_by_device_id INTEGER NOT NULL,
    offered_by_convo_id TEXT,
    note                TEXT NOT NULL DEFAULT '',
    state               TEXT NOT NULL CHECK(state IN ('awaiting_user','offered','accepted','declined','withdrawn','refused','expired')),
    approval_comment_id TEXT,
    prior_awaiting      TEXT,
    reason              TEXT NOT NULL DEFAULT '',
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    expires_at          INTEGER NOT NULL
  )`)
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_item_handovers_pending ON item_handovers(item_id) WHERE state IN ('awaiting_user','offered')")
  db.exec('CREATE INDEX IF NOT EXISTS idx_item_handovers_state ON item_handovers(state, expires_at)')
  // Memory proposals (src/memory-proposals.js): a memory save or delete an
  // agent asked for that waits for the user's answer on a tracker item
  // (item_id). The row holds the change exactly as proposed. At most one
  // pending proposal per (user, memory name). For a save, type and scope are
  // the ones the memory will have (the proposed value, else the memory's at
  // proposal time, else the default), fixed when the proposal is recorded.
  // memory_id and base_updated_at are the memory the proposal was made
  // against and its updated_at then (both NULL: there was none); an
  // approval applies only while that still holds. told_at is when the
  // proposing conversation was told the outcome (NULL: not yet).
  db.exec(`CREATE TABLE IF NOT EXISTS memory_proposals(
    id             TEXT PRIMARY KEY,
    user_id        INTEGER NOT NULL,
    name           TEXT NOT NULL,
    action         TEXT NOT NULL CHECK(action IN ('save','delete')),
    description    TEXT NOT NULL DEFAULT '',
    body           TEXT NOT NULL DEFAULT '',
    type           TEXT,
    scope          TEXT,
    memory_id      TEXT,
    from_device_id INTEGER NOT NULL,
    from_convo_id  TEXT,
    item_id        TEXT,
    state          TEXT NOT NULL CHECK(state IN ('pending','approved','declined','replaced','expired','stale')),
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL,
    base_updated_at INTEGER,
    told_at        INTEGER
  )`)
  const proposalCols = db.prepare('PRAGMA table_info(memory_proposals)').all()
  if (!proposalCols.some((c) => c.name === 'base_updated_at')) db.exec('ALTER TABLE memory_proposals ADD COLUMN base_updated_at INTEGER')
  if (!proposalCols.some((c) => c.name === 'told_at')) db.exec('ALTER TABLE memory_proposals ADD COLUMN told_at INTEGER')
  // A proposed save's tier and topic, as asked (NULL tier = not named, so
  // the cap may place a new memory on_demand when it is approved).
  if (!proposalCols.some((c) => c.name === 'tier')) db.exec('ALTER TABLE memory_proposals ADD COLUMN tier TEXT')
  if (!proposalCols.some((c) => c.name === 'topic')) db.exec('ALTER TABLE memory_proposals ADD COLUMN topic TEXT')
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_proposals_pending ON memory_proposals(user_id, name) WHERE state='pending'")
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_proposals_state ON memory_proposals(state, expires_at)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_proposals_item ON memory_proposals(item_id)')
  // Mission status (spec 2026-09-28 missions dashboard §1): one short
  // markdown paragraph agents keep current — who wrote it (status_by), from
  // which conversation (status_convo_id), and when. status_device_id is
  // internal and never on the wire: the privacy sieve keys on the WRITING
  // DEVICE as well as the conversation, so a private agent that names no
  // conversation is still withheld from ordinary agents. No backfill —
  // every existing row reads all NULL.
  const missionCols = db.prepare('PRAGMA table_info(missions)').all()
  const addMissionCol = (name, ddl) => {
    if (!missionCols.some((c) => c.name === name)) db.exec(`ALTER TABLE missions ADD COLUMN ${ddl}`)
  }
  addMissionCol('status', 'status TEXT')
  addMissionCol('status_by', "status_by TEXT CHECK(status_by IN ('user','agent'))")
  addMissionCol('status_convo_id', 'status_convo_id TEXT')
  addMissionCol('status_updated_at', 'status_updated_at INTEGER')
  addMissionCol('status_device_id', 'status_device_id INTEGER')
  addMissionCol('plan', 'plan TEXT')
  addMissionCol('plan_device_id', 'plan_device_id INTEGER')
  const projectCols = db.prepare('PRAGMA table_info(projects)').all()
  const addProjectCol = (name, ddl) => {
    if (!projectCols.some((c) => c.name === name)) db.exec(`ALTER TABLE projects ADD COLUMN ${ddl}`)
  }
  for (const addCol of [addMissionCol, addProjectCol]) {
    addCol('health', "health TEXT CHECK(health IN ('on','risk','off'))")
    addCol('health_by', "health_by TEXT CHECK(health_by IN ('user','agent'))")
    addCol('health_device_id', 'health_device_id INTEGER')
    addCol('due', 'due TEXT')
    addCol('due_by', "due_by TEXT CHECK(due_by IN ('user','agent'))")
    addCol('due_device_id', 'due_device_id INTEGER')
  }
  // The look the user gives a project (src/projects.js lookFields): '' and
  // NULL are none, the apps' default.
  addProjectCol('emoji', "emoji TEXT NOT NULL DEFAULT ''")
  addProjectCol('colour', 'colour TEXT')
  // Which conversation closed the mission, when the closing agent named one
  // (spec 2026-09-29 coordinator session control, "Coordinator mission
  // close"): the audit line behind "closed by the Coordinator". NULL for a
  // client close and for a bridge that predates the field.
  addMissionCol('closed_convo_id', 'closed_convo_id TEXT')
  // The project a mission is filed in (spec 2026-09-30 §4.1): at most one,
  // NULL = unfiled. Not a foreign key. The index cannot live in SCHEMA: on an
  // upgraded database SCHEMA runs before this ALTER adds the column.
  addMissionCol('project_id', 'project_id TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_missions_project ON missions(project_id, state)')
  // When a conversation FIRST joined a mission: joined_at is re-stamped on
  // every rejoin (activateLink), which would hide an earlier stint's files
  // from the project page (projects-feed.js). NULL on older rows reads as
  // joined_at there.
  if (!db.prepare('PRAGMA table_info(mission_conversations)').all().some((c) => c.name === 'first_joined_at')) {
    db.exec('ALTER TABLE mission_conversations ADD COLUMN first_joined_at INTEGER')
  }
  // A conversation's role on a mission (convo-title.js): a short suffix the
  // session sets on mission_join, so several conversations on one mission
  // read "[xx] <mission> · <role>" instead of all sharing one name. Per link,
  // so a role never follows the conversation onto another mission. Probe and
  // ALTER in one immediate transaction (as addIntegrations does), so a server
  // and an admin CLI opening the same database at once cannot both add it.
  db.transaction(() => {
    if (!db.prepare('PRAGMA table_info(mission_conversations)').all().some((c) => c.name === 'role')) {
      db.exec('ALTER TABLE mission_conversations ADD COLUMN role TEXT')
    }
  }).immediate()
  // Every open mission has a project (default-project.js).
  const filed = backfillDefaultProjects(db)
  if (filed > 0) console.log(`missions: gave ${filed} open mission(s) a project of their own`)
  // Spec 2026-09-30 §3 backfill: once, while the link table is empty. After
  // every mission/conversation/item column it reads has been added above.
  const backfilled = backfillMissionLinks(db)
  if (backfilled > 0) console.log(`mission_conversations: backfilled ${backfilled} link(s)`)
  // And on EVERY open: a pointer written without a link (old code after a
  // rollback) gets its active link back, so the invariant always holds.
  const healed = healMissionLinks(db)
  if (healed > 0) console.log(`mission_conversations: healed ${healed} link(s)`)
  // Coordinator consent approval (spec: matron-bridge 2026-09-29 coordinator
  // consent): the off switch (default ON), and on both
  // ask tables who answered a parked row and why — 'coordinator' + reason
  // when the Coordinator did, NULL for a tap or a sweep. No backfill.
  const settingsCols = db.prepare('PRAGMA table_info(user_settings)').all()
  if (!settingsCols.some((c) => c.name === 'auto_approve_coordinator_spawns')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN auto_approve_coordinator_spawns INTEGER NOT NULL DEFAULT 0')
  }
  if (!settingsCols.some((c) => c.name === 'coordinator_consent')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN coordinator_consent INTEGER NOT NULL DEFAULT 1')
  }
  // Coordinator routines (spec 2026-10-01): when the starter set was seeded
  // for this user, so it happens once — never again after the user empties
  // the list. NULL = not yet.
  if (!settingsCols.some((c) => c.name === 'routines_seeded_at')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN routines_seeded_at INTEGER')
  }
  // Notification settings (spec 2026-10-01 notification settings): the
  // user's synced mode + event switches (JSON, NULL = Coordinator mode
  // defaults), the per-device level beside the APNs token it gates (NULL =
  // 'all'), and per-conversation levels and mutes.
  if (!settingsCols.some((c) => c.name === 'notify_prefs')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN notify_prefs TEXT')
  }
  // Default model and effort for new chats (src/defaults.js): NULL = the
  // box's own default.
  if (!settingsCols.some((c) => c.name === 'default_model')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN default_model TEXT')
  }
  if (!settingsCols.some((c) => c.name === 'default_effort')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN default_effort TEXT')
  }
  // "Send things I need to read to For you" (mission: For you). Default ON,
  // and no row reads as on too (src/settings.js).
  if (!settingsCols.some((c) => c.name === 'notices')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN notices INTEGER NOT NULL DEFAULT 1')
  }
  // Auto-archive idle conversations after this many days (src/archive.js).
  // NULL = the default, 0 = off.
  if (!settingsCols.some((c) => c.name === 'auto_archive_days')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN auto_archive_days INTEGER')
  }
  if (!settingsCols.some((c) => c.name === 'coordinator_avatar')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN coordinator_avatar TEXT')
  }
  if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'push_level')) {
    db.exec('ALTER TABLE devices ADD COLUMN push_level TEXT')
  }
  // The public key a device registered for sealed notification content
  // (src/push-box.js). NULL = none: its pushes carry no content.
  if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'push_key')) {
    db.exec('ALTER TABLE devices ADD COLUMN push_key TEXT')
  }
  // A client's sync scope as its last hello named it (src/sync-scope.js):
  // NULL = everything, 'for_you' = the tracker and the chats it opens.
  if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'sync_scope')) {
    db.exec('ALTER TABLE devices ADD COLUMN sync_scope TEXT')
  }
  // A for_you replay (src/sync-scope.js) reads only these rows, a small share
  // of the table, so it never walks the conversation content in between.
  // The index's WHERE must match the replay's type list exactly, or SQLite
  // will not use it: rebuilt when the list changes.
  // One immediate transaction, so a second opener (the admin CLI next to
  // the server) waits, then reads the rebuilt index and leaves it alone.
  const forYouWhere = `WHERE type IN (${FOR_YOU_TYPES_SQL})`
  db.transaction(() => {
    const forYouIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_events_for_you'").get()
    if (forYouIndex && !forYouIndex.sql.endsWith(forYouWhere)) db.exec('DROP INDEX idx_events_for_you')
    db.exec(`CREATE INDEX IF NOT EXISTS idx_events_for_you ON events(user_id, seq) ${forYouWhere}`)
  }).immediate()
  // A conversation's last message time (/snapshot, /roster, the auto-archive
  // sweep) is read once per conversation. With every column in the index,
  // that read never touches the much larger events rows, which on a cold
  // cache held the event loop for seconds. Same rule as above: the WHERE
  // must match MESSAGE_TYPES_SQL, so it is rebuilt when the list changes.
  const lastMessageWhere = `WHERE type IN (${MESSAGE_TYPES_SQL})`
  db.transaction(() => {
    const lastMessageIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_events_last_message'").get()
    if (lastMessageIndex && !lastMessageIndex.sql.endsWith(lastMessageWhere)) db.exec('DROP INDEX idx_events_last_message')
    db.exec(`CREATE INDEX IF NOT EXISTS idx_events_last_message ON events(convo_id, seq, ts, type) ${lastMessageWhere}`)
  }).immediate()
  // Per-box defaults for new sessions (matron-bridge docs/specs/box-defaults.md,
  // src/box-defaults.js): the agent, model and effort a session started on
  // this box gets when nobody names one. Agent devices only; NULL = the
  // bridge's own fallback (its env), which is every row predating them.
  const boxCols = db.prepare('PRAGMA table_info(devices)').all()
  for (const col of ['default_agent', 'default_model', 'default_effort']) {
    if (!boxCols.some((c) => c.name === col)) db.exec(`ALTER TABLE devices ADD COLUMN ${col} TEXT`)
  }
  if (!boxCols.some((c) => c.name === 'avatar')) {
    db.exec('ALTER TABLE devices ADD COLUMN avatar TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_devices_avatar ON devices(avatar) WHERE avatar IS NOT NULL')
  db.exec(`CREATE TABLE IF NOT EXISTS convo_notify(
    user_id INTEGER NOT NULL REFERENCES users(id),
    convo_id TEXT NOT NULL,
    level TEXT CHECK(level IN ('all','needs_me','none')),
    mute_until INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(user_id, convo_id)
  )`)
  // Pinned desk chats (spec: mission "pinned desk chats", 5 Oct): the
  // user's own sidebar entries for standing conversations — a label and an
  // emoji chosen by the user, in the user's order, synced to every device.
  // A pin points at a conversation, never a box: a desk's conversation id
  // already survives reaps, restarts and sleeps. device_id is the box the
  // pinned conversation ran on when last seen, kept so the "new session on
  // that box" hint (pins.js) still works if the conversation row is gone.
  // hint_dismissed_id: the newest suggested successor the user waved away.
  db.exec(`CREATE TABLE IF NOT EXISTS convo_pins(
    user_id INTEGER NOT NULL REFERENCES users(id),
    convo_id TEXT NOT NULL,
    label TEXT NOT NULL,
    emoji TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL,
    device_id INTEGER,
    hint_dismissed_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(user_id, convo_id)
  )`)
  // The user's own name and emoji for a chat (src/labels.js), which a pin
  // shows too. Pins had their own two before: those carry over, marked as
  // the pin's (from_pin), when the table is first made and never again.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='convo_labels'").get()) {
    db.transaction(() => {
      db.exec(`CREATE TABLE convo_labels(
        user_id INTEGER NOT NULL REFERENCES users(id),
        convo_id TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        emoji TEXT NOT NULL DEFAULT '',
        from_pin INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(user_id, convo_id)
      )`)
      db.exec('CREATE INDEX idx_convo_labels_updated ON convo_labels(user_id, updated_at)')
      db.exec(`INSERT INTO convo_labels(user_id, convo_id, label, emoji, from_pin, updated_at)
        SELECT user_id, convo_id, label, emoji, 1, updated_at FROM convo_pins`)
    })()
  }
  // Archived conversations (src/archive.js): the user's own "out of the
  // way" flag, synced to every app. archived_at NULL = not archived; the
  // row stays after an unarchive so unarchived_at can restart the
  // auto-archive idle clock. updated_at versions changes for `since` reads.
  db.exec(`CREATE TABLE IF NOT EXISTS convo_archive(
    user_id INTEGER NOT NULL REFERENCES users(id),
    convo_id TEXT NOT NULL,
    archived_at INTEGER,
    auto INTEGER NOT NULL DEFAULT 0,
    unarchived_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(user_id, convo_id)
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS idx_convo_archive_updated ON convo_archive(user_id, updated_at)')
  // Marked unread conversations (src/unread-marks.js): a user's view flag.
  // marked_at NULL = not marked; the row stays after clearing so
  // updated_at versions the clear for `since` reads.
  db.exec(`CREATE TABLE IF NOT EXISTS convo_unread_marks(
    user_id INTEGER NOT NULL REFERENCES users(id),
    convo_id TEXT NOT NULL,
    marked_at INTEGER,
    bumped INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(user_id, convo_id)
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS idx_convo_unread_marks_updated ON convo_unread_marks(user_id, updated_at)')
  // The startup resume of held consent pushes (push.js resumeHeldConsent)
  // reads recent permission_request cards; partial, so ordinary appends
  // never touch it.
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_permission_request ON events(ts) WHERE type='permission_request'")
  // The same for held item pushes (push.js resumeHeldItems).
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_item ON events(ts) WHERE type='item'")
  for (const table of ['convo_agents', 'agent_spawn_requests']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all()
    if (!cols.some((c) => c.name === 'answered_by')) db.exec(`ALTER TABLE ${table} ADD COLUMN answered_by TEXT`)
    if (!cols.some((c) => c.name === 'answer_reason')) db.exec(`ALTER TABLE ${table} ADD COLUMN answer_reason TEXT`)
  }
  // The causes the asking bridge stamped on a spawn or chat ask
  // (src/ask-causes.js): a JSON array of {kind, ref?, at?}, NULL when the
  // ask carried none — a bridge that predates the field, and every row
  // predating the column. On convo_agents it describes the CURRENT ask:
  // upsertRow rewrites it on every renewal like justification and topic.
  for (const table of ['convo_agents', 'agent_spawn_requests']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all()
    if (!cols.some((c) => c.name === 'causes')) db.exec(`ALTER TABLE ${table} ADD COLUMN causes TEXT`)
  }
  // The journal's own record of the hops an ask the Coordinator had another
  // session make passes through (src/cause-hops.js): every carry-on the
  // Coordinator sends (`carry_on:<id>`, with its target) and every room
  // message it posts (`room:<room>@<seq>`), each with the causes of the
  // Coordinator's turn that sent it (coordinator = 1); and every room
  // message another session posts in a turn such a hop reached, with the
  // keys of those hops in `origins` (coordinator = 0). Pruned after 14 days.
  db.exec(`
    CREATE TABLE IF NOT EXISTS cause_hops(
      user_id       INTEGER NOT NULL,
      key           TEXT NOT NULL,
      room_id       TEXT,
      seq           INTEGER,
      from_convo_id TEXT NOT NULL,
      to_convo_id   TEXT,
      coordinator   INTEGER NOT NULL,
      causes        TEXT,
      origins       TEXT,
      integration   INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY(user_id, key)
    );
    CREATE INDEX IF NOT EXISTS cause_hops_room ON cause_hops(user_id, room_id, seq) WHERE room_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS cause_hops_age ON cause_hops(created_at);
  `)
  // A turn with an integration cause in its lineage marks the room message it
  // posts (src/cause-hops.js integrationInLineage); older tables lack it.
  if (!db.prepare('PRAGMA table_info(cause_hops)').all().some((c) => c.name === 'integration')) {
    db.exec('ALTER TABLE cause_hops ADD COLUMN integration INTEGER NOT NULL DEFAULT 0')
  }
  // When the Coordinator approves an ask it made itself, the root cause the
  // journal resolved it to ('user' | 'item' | 'routine', and its ref) and
  // what the verifier said about it. NULL on every other decision and on
  // every decision made before the columns.
  const decisionCols = db.prepare('PRAGMA table_info(consent_decisions)').all()
  for (const c of ['cause_kind', 'cause_ref', 'verifier_note']) {
    if (!decisionCols.some((d) => d.name === c)) db.exec(`ALTER TABLE consent_decisions ADD COLUMN ${c} TEXT`)
  }
  widenConsentDecisionKinds(db)
  addTransferCauses(db)
  addTransferRecipient(db)
  addTransferConsentSetting(db)
  addOwnBoxTransfersSetting(db)
  addDisplayModeSetting(db)
  addPeopleChatSetting(db)
  addPeerFailingSince(db)
  addProtectedDevices(db)
  addSpawnPlannedRoom(db)
  addInboundReplies(db)
  addApprovalLockdown(db)
  addVerifierRefusals(db)
  addSecurityEvents(db)
  addPanicLocks(db)
  addIntegrations(db)
  migratePersonRoomsForChat(db)
  // 1 once a cause_hops row's `integration` holds the answer for the hop's
  // whole lineage, worked out when it was recorded (src/cause-hops.js
  // lineageFlag). Older rows are worked out again when the column arrives,
  // which also clears the marks a scan left when it ran out of lookups.
  // After addIntegrations, which widens devices.kind. One immediate
  // transaction, as there, so two openers cannot both add it.
  db.transaction(() => {
    if (db.prepare('PRAGMA table_info(cause_hops)').all().some((c) => c.name === 'lineage_checked')) return
    db.exec('ALTER TABLE cause_hops ADD COLUMN lineage_checked INTEGER NOT NULL DEFAULT 0')
    const r = backfillLineageFlags(db)
    if (r.checked || r.deleted) console.log(`cause_hops: lineage checked on ${r.checked} hops, ${r.cleared} wrong integration marks cleared, ${r.deleted} marker rows dropped`)
  }).immediate()
  // keep_window_checked: present once every stored hop has been worked out
  // again under the rule that a cite of a message older than the hop keep
  // window can not be ruled clean (src/cause-hops.js citedBeforeKeepWindow).
  // A hop recorded before that rule may hold a clean answer reached through
  // such a cite; the one-time pass raises it (raiseOnly never lowers a flag
  // or drops a row). Hops recorded from then on are worked out under the
  // rule as they are written, so the column's value is never read. Same
  // immediate transaction as lineage_checked above.
  db.transaction(() => {
    if (db.prepare('PRAGMA table_info(cause_hops)').all().some((c) => c.name === 'keep_window_checked')) return
    db.exec('ALTER TABLE cause_hops ADD COLUMN keep_window_checked INTEGER NOT NULL DEFAULT 1')
    const r = backfillLineageFlags(db, { raiseOnly: true })
    if (r.raised) console.log(`cause_hops: ${r.raised} of ${r.checked} clean hops now count as holding an integration (old cites)`)
  }).immediate()
  // A routine's envelope (JSON): the bounds on what an ask born of one of
  // its fires may do — how many spawns per fire, whether chats, which boxes.
  // NULL = no envelope, the value for every routine predating the column.
  const routineCols = db.prepare('PRAGMA table_info(routines)').all()
  if (!routineCols.some((c) => c.name === 'envelope')) {
    db.exec('ALTER TABLE routines ADD COLUMN envelope TEXT')
  }
  // Standing agent-chat consent ("always allow A -> B") is gone: every ask
  // parks for the user now. Dropped rather than left in place, because a
  // table of grants that nothing consults still reads like a live security
  // control to the next person who finds it.
  db.exec('DROP TABLE IF EXISTS agent_chat_allowances')
  // Retrofit the device_status -> devices cascade onto a database that
  // created the table before it carried one (the constraint cannot be added
  // in place; same rebuild as convo_agents above). Without it a revoked box
  // left its last report behind, and since devices.id was a plain rowid the
  // next box to take that id inherited the old usage, paths and account on
  // /devices and /roster until it reported. The copy skips rows whose device
  // is already gone — with foreign_keys=ON the INSERT would refuse them.
  const dsNow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='device_status'").get()
  if (dsNow && !dsNow.sql.includes('ON DELETE CASCADE')) {
    const orphans = db.prepare(
      'SELECT COUNT(*) n FROM device_status WHERE device_id NOT IN (SELECT id FROM devices)'
    ).get().n
    db.exec(`
      CREATE TABLE device_status_fk(
        device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        reported_at INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      INSERT INTO device_status_fk
        SELECT device_id, user_id, reported_at, status FROM device_status
         WHERE device_id IN (SELECT id FROM devices);
      DROP TABLE device_status;
      ALTER TABLE device_status_fk RENAME TO device_status;
      CREATE INDEX IF NOT EXISTS idx_device_status_user ON device_status(user_id);
    `)
    if (orphans > 0) {
      console.log(`device_status: dropped ${orphans} report(s) whose device was already revoked`)
    }
  }
  // Repo identity (spec 2026-09-23 tracker web/teams). `repo` is the
  // bridge-reported canonical `host/org/name`; `repo_scope` is the derived
  // `host/org`, the unit visibility is decided on. Both NULL for every row
  // predating the column and every conversation with no git remote.
  const repoCols = db.prepare('PRAGMA table_info(conversations)').all()
  if (!repoCols.some((c) => c.name === 'repo')) {
    db.exec('ALTER TABLE conversations ADD COLUMN repo TEXT')
  }
  if (!repoCols.some((c) => c.name === 'repo_scope')) {
    db.exec('ALTER TABLE conversations ADD COLUMN repo_scope TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_repo_scope ON conversations(repo_scope)')
  // System conversations (spec 2026-10-02 matron-to-matron sharing): 'people'
  // marks the one conversation per user the journal itself owns — the home
  // of cards from other people and the contact/grant audit events
  // (people-convo.js). NULL on every ordinary conversation. No agent may
  // read, write or adopt a row that carries it.
  if (!repoCols.some((c) => c.name === 'system')) {
    db.exec('ALTER TABLE conversations ADD COLUMN system TEXT')
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_system ON conversations(owner_user_id, system) WHERE system IS NOT NULL')
  // The number on an app's Chats entry (src/people-chat-unread.js): in one
  // chat, its latest read marker and the other person's posts after it.
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_read_marker ON events(convo_id, seq) WHERE type='read_marker'")
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_from_person ON events(convo_id, seq) WHERE sender GLOB 'person:*'")
  // Memory scopes (spec 2026-10-01 memory scopes): who a memory is for —
  // 'global' (every session, how every memory worked before the column),
  // 'coordinator', or 'repo:<name>'. Additive: every pre-migration row is
  // global, which is exactly what it was.
  const memoryCols = db.prepare('PRAGMA table_info(memories)').all()
  if (!memoryCols.some((c) => c.name === 'scope')) {
    db.exec("ALTER TABLE memories ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'")
  }
  // Memory tiers: 'always' (listed in full in every session of the scope,
  // what every memory was before the column) or 'on_demand' (named under
  // its topic, read when the work needs it). Additive: every
  // pre-migration row is 'always', which is exactly what it was.
  if (!memoryCols.some((c) => c.name === 'tier')) {
    db.exec("ALTER TABLE memories ADD COLUMN tier TEXT NOT NULL DEFAULT 'always' CHECK(tier IN ('always','on_demand'))")
  }
  if (!memoryCols.some((c) => c.name === 'topic')) db.exec('ALTER TABLE memories ADD COLUMN topic TEXT')
  // GitHub account linking. One GitHub identity per journal user and one
  // journal user per GitHub identity (the unique index). `token` is the
  // user's read:org OAuth token, stored as-is (spec: "Token at rest").
  // `state='stale'` = GitHub refused the token on the last refresh; the
  // orgs rows stay but confer nothing until the user re-links.
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_accounts(
      user_id    INTEGER PRIMARY KEY REFERENCES users(id),
      host       TEXT NOT NULL DEFAULT 'github.com',
      github_id  INTEGER NOT NULL,
      login      TEXT NOT NULL,
      token      TEXT NOT NULL,
      state      TEXT NOT NULL CHECK(state IN ('ok','stale')),
      checked_at INTEGER,
      linked_at  INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_github_accounts_id ON github_accounts(host, github_id);
    CREATE TABLE IF NOT EXISTS github_orgs(
      user_id INTEGER NOT NULL REFERENCES github_accounts(user_id) ON DELETE CASCADE,
      scope   TEXT NOT NULL,
      PRIMARY KEY(user_id, scope)
    );
    CREATE INDEX IF NOT EXISTS idx_github_orgs_scope ON github_orgs(scope);
    CREATE TABLE IF NOT EXISTS github_link_flows(
      id          TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id),
      device_id   INTEGER NOT NULL,
      flow        TEXT NOT NULL CHECK(flow IN ('device','web')),
      device_code TEXT,
      state       TEXT,
      expires_at  INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_github_link_flows_state ON github_link_flows(state);
    CREATE TABLE IF NOT EXISTS github_link_confirms(
      id            TEXT PRIMARY KEY,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      nonce         TEXT NOT NULL UNIQUE,
      token         TEXT NOT NULL,
      identity_json TEXT NOT NULL,
      expires_at    INTEGER NOT NULL,
      created_at    INTEGER NOT NULL
    );
  `)
  // SHA-256 of the plaintext token: the refresh path's "only touch the row
  // I read" guard compares this, so the token column itself can be sealed
  // (src/token-box.js). NULL only until sealStoredTokens runs at boot.
  const ghCols = db.prepare('PRAGMA table_info(github_accounts)').all()
  if (!ghCols.some((c) => c.name === 'token_hash')) {
    db.exec('ALTER TABLE github_accounts ADD COLUMN token_hash TEXT')
  }
  // Journal admins (spec 2026-09-23 tracker web/teams, "User
  // administration"). Bootstrapped from the shell with
  // `matron-admin user admin <name> on`; the users admin routes need at
  // least one. Default 0: an upgraded journal has no admin until someone
  // with shell access says so.
  const userCols = db.prepare('PRAGMA table_info(users)').all()
  if (!userCols.some((c) => c.name === 'is_admin')) {
    db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0')
  }
  // Unlisted accounts (person-to-person sharing): an account that is on the
  // journal but is nobody's colleague, such as the App Store review login.
  // It is left out of the "add contact" user list, gets an empty list
  // itself, and can neither send nor be sent a contact request
  // (contacts.js). Set from the shell with `matron-admin user unlisted
  // <name> on`. Default 0.
  if (!userCols.some((c) => c.name === 'unlisted')) {
    db.exec('ALTER TABLE users ADD COLUMN unlisted INTEGER NOT NULL DEFAULT 0')
  }
  // Forgot password (src/password-reset.js): an optional address per
  // account, unique whatever its case, so an address names one account.
  // Reset links are stored only as a SHA-256 of their token, with a hash
  // of the password and address they were mailed for (account_state);
  // password_reset_sends counts the mails per account for the hourly cap.
  if (!userCols.some((c) => c.name === 'email')) {
    db.exec('ALTER TABLE users ADD COLUMN email TEXT')
  }
  // Exempt from "two-factor required for everyone" (src/two-factor.js):
  // such an account, without two-factor of its own, still signs in with
  // its password while two-factor is required. It waives the requirement
  // only, never a factor the user has set up. Set from the shell with
  // `matron-admin user 2fa-exempt <name> on`. Default 0.
  if (!userCols.some((c) => c.name === 'two_factor_exempt')) {
    db.exec('ALTER TABLE users ADD COLUMN two_factor_exempt INTEGER NOT NULL DEFAULT 0')
  }
  // The old default and an explicit choice of London have the same name.
  // Record when home was set so a device report can tell them apart.
  if (!userCols.some((c) => c.name === 'time_zone')) {
    db.exec("ALTER TABLE users ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'Europe/London'")
  }
  // Checked under the write lock: the server and matron-admin can open the
  // database at the same moment.
  db.transaction(() => {
    if (db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'time_zone_set_at')) return
    db.exec('ALTER TABLE users ADD COLUMN time_zone_set_at INTEGER')
  }).immediate()
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON users(lower(email)) WHERE email IS NOT NULL;
    CREATE TABLE IF NOT EXISTS password_resets(
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      account_state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS password_resets_user ON password_resets(user_id);
    CREATE TABLE IF NOT EXISTS password_reset_sends(
      user_id INTEGER NOT NULL REFERENCES users(id),
      sent_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS password_reset_sends_user ON password_reset_sends(user_id, sent_at);
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_push_subscriptions(
      device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)
  // An Android app's Firebase Cloud Messaging registration (src/fcm.js): its
  // token, and the public key its notifications are sealed to (NULL: none).
  // One per device; a token is held by one device at a time.
  db.exec(`
    CREATE TABLE IF NOT EXISTS fcm_registrations(
      device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      push_key TEXT,
      created_at INTEGER NOT NULL
    );
  `)
  // One-time title cleanup (spec: agent box rename). Gated on user_version
  // inside, so this is a cheap pragma read on every subsequent open.
  healBakedTitles(db, { log: (m) => console.log(m) })
  // Mission-named conversations (src/convo-title.js). `auto_title` is the
  // title the bridge sent, with its parsed `session_short` / `title_marker`;
  // `title` becomes the journal-composed display name. `missions.name` is
  // the optional short name a mission lends its conversations. After the
  // title heal above, so the backfill copies healed titles. The one-time
  // recompose of titles follows below.
  const namedCols = db.prepare('PRAGMA table_info(conversations)').all()
  // One transaction, so a crash mid-way never leaves auto_title present
  // (the guard) with the backfill or its sibling columns missing.
  if (!namedCols.some((c) => c.name === 'auto_title')) {
    db.transaction(() => {
      db.exec('ALTER TABLE conversations ADD COLUMN auto_title TEXT')
      db.exec('ALTER TABLE conversations ADD COLUMN session_short TEXT')
      db.exec('ALTER TABLE conversations ADD COLUMN title_marker TEXT')
      const set = db.prepare('UPDATE conversations SET auto_title=@auto_title, session_short=@session_short, title_marker=@title_marker WHERE id=@id')
      for (const r of db.prepare('SELECT id, title FROM conversations WHERE system IS NULL').all()) {
        set.run({ id: r.id, ...autoTitleColumns(r.title) })
      }
    })()
  }
  // recomputeConvoTitle's "is this a spawn room" probe, on every titled upsert.
  db.exec('CREATE INDEX IF NOT EXISTS idx_spawn_room ON agent_spawn_requests(room_id)')
  // A lane: standing work with no end, sorted after every goal (src/projects.js).
  const laneCols = db.prepare('PRAGMA table_info(projects)').all()
  if (!laneCols.some((c) => c.name === 'lane')) db.exec('ALTER TABLE projects ADD COLUMN lane INTEGER NOT NULL DEFAULT 0 CHECK(lane IN (0,1))')
  const missionNameCols = db.prepare('PRAGMA table_info(missions)').all()
  if (!missionNameCols.some((c) => c.name === 'name')) db.exec('ALTER TABLE missions ADD COLUMN name TEXT')
  // One-time: name every eligible conversation already on a mission now.
  // Bridges stop re-sending a title once one is earned, so waiting for the
  // next title upsert could mean never. No convo_meta per conversation —
  // apps re-read titles from /snapshot. Gated on user_version 2 (1 is the
  // title heal's, which only checks >= 1).
  if (db.pragma('user_version', { simple: true }) < 2) {
    db.transaction(() => {
      for (const r of db.prepare('SELECT id FROM conversations WHERE mission_id IS NOT NULL').all()) recomputeConvoTitle(db, r.id)
      db.pragma('user_version = 2')
    })()
  }
  // Hand-over and level changes (person-to-person sharing, phase 3). `brief`
  // is the owner's hand-over brief; `exclude_media` the JSON array of media
  // ids the owner unticked; `copy_subject_id` the recipient's copy once a
  // hand-over is accepted. `pending_level` / `pending_state` carry an ask to
  // raise the level of a grant that is already active (read → owner): the
  // row stays active at its old level until both yeses are in, then takes
  // the new one. pending_state is 'awaiting_owner' | 'pending', like state.
  const grantCols = db.prepare('PRAGMA table_info(grants)').all()
  // `approved` is what the owner said yes to for a hand-over: the mission ids
  // and the attachment ids that would cross, fixed at the owner's approval.
  // `keep_level` is what the old owner keeps on the copy after a hand-over:
  // 'contribute', or NULL for read.
  for (const [name, type] of [['brief', 'TEXT'], ['exclude_media', 'TEXT'], ['copy_subject_id', 'TEXT'], ['pending_level', 'TEXT'], ['pending_state', 'TEXT'], ['approved', 'TEXT'], ['keep_level', 'TEXT']]) {
    if (!grantCols.some((c) => c.name === name)) db.exec(`ALTER TABLE grants ADD COLUMN ${name} ${type}`)
  }
  // `sent_at`: when the row was sent to its grantee (moved to pending). The
  // grantee reads a row only once it has been: an ask its owner never
  // approved — still waiting, declined, expired or revoked — stays a 404 to
  // them. `pending_by` / `pending_at` are a raise's own asker and time, so
  // the share's requested_by and updated_at stay as its grantee knows them
  // while a raise waits. Added together; the backfill runs once, with them.
  // `pick_options`: the boxes a hand-over's "Pick a box" offered its
  // recipient (label -> device id), for the follow-up tap to resolve
  // (src/handover-session.js), as person_rooms.pick_options does for a talk.
  if (!grantCols.some((c) => c.name === 'pick_options')) db.exec('ALTER TABLE grants ADD COLUMN pick_options TEXT')
  if (!grantCols.some((c) => c.name === 'sent_at')) {
    db.transaction(() => {
      db.exec('ALTER TABLE grants ADD COLUMN sent_at INTEGER')
      db.exec('ALTER TABLE grants ADD COLUMN pending_by TEXT')
      db.exec('ALTER TABLE grants ADD COLUMN pending_at INTEGER')
      backfillGrantSent(db)
    })()
  }
  // `first_sent_at`: the sent_at an offer to a contact on another journal
  // first went out under. Sending the same offer again moves sent_at only,
  // so an accept naming a stamp before this one is for an offer the owner
  // has since withdrawn (grants.js answerRemoteGrant). While an agent's ask
  // waits for its owner it holds the last stamp used. NULL on rows from
  // before the column: any accept counts, as it did.
  // Re-checked under the write lock: two processes opening the file during
  // the upgrade must not both add it.
  if (!grantCols.some((c) => c.name === 'first_sent_at')) {
    db.transaction(() => {
      const now = db.prepare('PRAGMA table_info(grants)').all()
      if (!now.some((c) => c.name === 'first_sent_at')) db.exec('ALTER TABLE grants ADD COLUMN first_sent_at INTEGER')
    }).immediate()
  }
  // Contributors (person-to-person sharing, phase 3): a write a contributor
  // made in the owner's log names them. contributor_name/_via ('user' |
  // 'agent') are what the owner reads ("by bob", "by bob's agent").
  // items.contributor_user_id / contributor_convo_id say where the owner's
  // replies go: the conversation, in the CONTRIBUTOR's log, that filed the
  // item — never shown to the owner. missions.status_contributor names who
  // set the status, until the owner next does.
  const contribCols = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
  const addCols = (table, cols) => {
    const have = contribCols(table)
    for (const [name, type] of cols) if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
  }
  addCols('items', [['contributor_user_id', 'INTEGER'], ['contributor_convo_id', 'TEXT'], ['contributor_name', 'TEXT'], ['contributor_via', 'TEXT']])
  addCols('milestones', [['contributor_name', 'TEXT'], ['contributor_via', 'TEXT']])
  addCols('missions', [['status_contributor', 'TEXT']])
  // Federation outbox: the op's local-only context for its hooks (never
  // sent), e.g. the key the user consented to for an invite answer.
  addCols('fed_outbox', [['meta', 'TEXT']])
  // A write its app sent with an Idempotency-Key (src/federation-contribute.js).
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_fed_outbox_idem ON fed_outbox(user_id, json_extract(meta, '$.idem')) WHERE json_extract(meta, '$.idem') IS NOT NULL")
  // A grant's replica keeps one local mission id across snapshots, and
  // across an end and a fresh accept (src/federation-replica.js).
  addCols('fed_grants_in', [['replica_mission_id', 'TEXT']])
  // A raise of an active share across journals (read → contribute) waiting
  // on the grantee's tap: the level asked for, and the owner's pending_at
  // that names this sending of it (src/federation-grants.js).
  addCols('fed_grants_in', [['pending_level', 'TEXT'], ['raise_sent', 'INTEGER']])
  // An item a contributor on another journal filed: the owner's grant it
  // came through, so the owner's replies reach them (src/federation-contribute.js).
  addCols('items', [['contributor_grant_id', 'TEXT']])
  addCols('fed_replica_items', [['attachments', "TEXT NOT NULL DEFAULT '[]'"]])
  for (const table of ['docs', 'doc_versions']) {
    addCols(table, [['updated_by', "TEXT NOT NULL DEFAULT 'agent'"], ['updated_share_id', 'TEXT'],
      ['outside_text', 'INTEGER NOT NULL DEFAULT 0']])
  }
  // The sitting the current text was typed in, when that began and the length
  // of its longest text, for saves in a row that count as one version
  // (src/docs.js). NULL for any other text.
  addCols('docs', [['sitting', 'TEXT'], ['sitting_at', 'INTEGER'], ['sitting_peak', 'INTEGER']])
  installDocShares(db)
  installDeletedDocs(db)
  installGoogleShares(db)
  // The people chat a session works for (src/people-chat-session.js). Set
  // once and kept after the chat ends, so the session stays out of the lists.
  addCols('conversations', [['people_chat_session', 'TEXT']])
  installPeopleChatWork(db)
  // Unified search's tracker mirror (spec 2026-10-12 unified search §1).
  // Must stay LAST: it reads columns added by every migration above (e.g.
  // missions.name), and its triggers must be reinstalled after any table
  // rebuild in this function (rebuildItemsForNotice drops and recreates
  // items, which drops its triggers with it).
  installSearchDocs(db)
  migrateProjectShares(db)
  return db
}

// Whether a row was ever sent to its grantee (sent_at), for rows written
// before the column: one that is pending or active was, and so was one the
// grantee answered or ended — their card (grantee_item_id) or their own
// revoke says so. Anything else (still awaiting the owner, declined or
// revoked by the owner before approving, expired unanswered) was not.
// Idempotent: only rows with no sent_at are touched.
// The grantee's card is filed best-effort, so a sent row may have none: the
// grantee's own "received" audit line, in their People conversation, counts
// as evidence too (only the journal writes `people` events) — but only for
// the row's CURRENT ask. A row is reused for a later ask, which may have
// ended unsent, and an old receipt says nothing about it: so the receipt
// must be newer than the current ask. A client's ask is sent as it is made,
// so any receipt is its own; an agent's ask is dated by its owner's card
// (owner_item_id), and one with no card cannot be dated and is not counted.
// A row still awaiting its owner is never counted.
export function backfillGrantSent(db) {
  return db.prepare(`UPDATE grants SET sent_at = COALESCE(answered_at, updated_at, created_at)
    WHERE sent_at IS NULL AND (state IN ('pending','active') OR grantee_item_id IS NOT NULL OR revoked_by = 'grantee'
      -- Revoked after the grantee answered it: answered_at on a revoked row
      -- is only ever the grantee's accept (a renewal resets it), and it
      -- survives the raises that older code wrote over the card ids.
      OR (state = 'revoked' AND answered_at IS NOT NULL)
      OR (state <> 'awaiting_owner' AND EXISTS (
        SELECT 1 FROM events e
        JOIN conversations pc ON pc.id = e.convo_id AND pc.system = 'people'
        JOIN contacts c ON c.id = grants.contact_id
        WHERE e.user_id = c.peer_user_id AND pc.owner_user_id = c.peer_user_id AND e.type = 'people'
          AND json_extract(e.payload, '$.grant_id') = grants.id
          AND json_extract(e.payload, '$.event') IN ('grant.received', 'grant.handover_received')
          AND (grants.requested_by IS NOT 'agent'
               OR e.ts >= (SELECT oi.created_at FROM items oi WHERE oi.id = grants.owner_item_id)))))`).run().changes
}

export function insertBlob(db, { id, ownerUserId, contentType, size, sha256, diskPath, width = null, height = null }) {
  db.prepare(
    'INSERT INTO blobs(id, owner_user_id, content_type, size, sha256, disk_path, created_at, width, height) VALUES(?,?,?,?,?,?,?,?,?)'
  ).run(id, ownerUserId, contentType, size, sha256, diskPath, Date.now(), width, height)
}

// { width, height } of an image blob as displayed, or null when it isn't one
// we can size (or the blob is gone). Reads the file header once and caches the
// answer on the row — 0 × 0 records "read, unknown" so a non-image is never
// re-read. Sync: a header read is at most a few KB in the common case.
export function blobImageDims(db, blobId) {
  const row = db.prepare('SELECT disk_path, width, height FROM blobs WHERE id=?').get(blobId)
  if (!row) return null
  if (row.width == null || row.height == null) {
    const dims = imageSizeFromFile(row.disk_path)
    const width = dims?.width ?? 0
    const height = dims?.height ?? 0
    db.prepare('UPDATE blobs SET width=?, height=? WHERE id=?').run(width, height, blobId)
    return dims
  }
  return row.width > 0 && row.height > 0 ? { width: row.width, height: row.height } : null
}

export function getBlob(db, id) {
  return db.prepare('SELECT * FROM blobs WHERE id=?').get(id)
}

// Total on-disk bytes attributed to a user's blobs — the input to the
// per-user media quota enforced in POST /media (http.js). Counts every blob
// the user owns, including retention-offloaded tool_output payloads, since
// they consume the same disk. COALESCE so a user with no blobs reads 0, not
// NULL.
// Attachments pulled for the user's copies of missions shared from other
// journals (fed_media) count too: they are on this disk. So do the previews
// kept of reaped pictures (kept_previews).
export function userBlobBytes(db, userId) {
  return db.prepare(`SELECT (SELECT COALESCE(SUM(size),0) FROM blobs WHERE owner_user_id=@u)
    + (SELECT COALESCE(SUM(size),0) FROM fed_media WHERE user_id=@u AND disk_path IS NOT NULL)
    + (SELECT COALESCE(SUM(size),0) FROM kept_previews WHERE owner_user_id=@u) AS bytes`).get({ u: userId }).bytes
}

// The kept preview of a reaped picture (see kept_previews), or undefined.
export function getKeptPreview(db, id) {
  return db.prepare('SELECT * FROM kept_previews WHERE id=?').get(id)
}

// `apnsToken: null` unregisters (both columns cleared together — a token
// without a known environment is unsendable, so they're always set/cleared
// as a pair).
//
// Registering CLAIMS the token: any other row still holding it is cleared
// first, across users as well as within one. A token names a physical app
// install, and re-pairing mints a fresh device row rather than reusing the
// old one, so without this every re-pair left another row pointing at the
// same device — the push pipeline then sent one event N times to it and APNs
// 429'd the surplus. The cross-user case is a privacy rule as much as a
// rate-limit one: a device handed to someone else must stop receiving its
// previous owner's notifications. Unregistering scavenges nothing — it
// touches only the caller's own row.
//
// `pushKey` is the device's public key for sealed notification content
// (src/push-box.js), already validated. It is replaced on every
// registration, so a registration without one, or an unregistration, ends
// content for that device; the old holder of a claimed token loses its key
// with the token.
export function setApnsRegistration(db, deviceId, { apnsToken, apnsEnv, pushKey = null }) {
  if (apnsToken != null) {
    db.prepare('UPDATE devices SET apns_token=NULL, apns_env=NULL, push_key=NULL WHERE apns_token=? AND id<>?').run(apnsToken, deviceId)
  }
  db.prepare('UPDATE devices SET apns_token=?, apns_env=?, push_key=? WHERE id=?').run(apnsToken, apnsEnv, apnsToken != null ? pushKey : null, deviceId)
}

// Called by the push pipeline when APNs says a token is dead (410
// Unregistered, 400 BadDeviceToken), so it stops being tried rather than
// retried on every push. Only the token is cleared, never the device: the app
// registers a fresh one through /push/register. Clears only while the device
// still holds the token AND environment the failed push used, so a late
// answer never drops a registration made since — a new token, or the same
// token re-registered with a corrected environment. Returns whether anything
// was cleared, so a burst of failures for one token is logged once.
export function pruneApnsToken(db, deviceId, apnsToken, apnsEnv) {
  return db.prepare('UPDATE devices SET apns_token=NULL, apns_env=NULL, push_key=NULL WHERE id=? AND apns_token=? AND apns_env=?')
    .run(deviceId, apnsToken, apnsEnv).changes > 0
}

// Claim an endpoint atomically so a browser moved to another account stops
// receiving the previous account's notifications.
export function setWebPushSubscription(db, deviceId, { endpoint, p256dh, auth }) {
  db.transaction(() => {
    db.prepare('DELETE FROM web_push_subscriptions WHERE endpoint=? AND device_id<>?').run(endpoint, deviceId)
    db.prepare(`INSERT INTO web_push_subscriptions(device_id, endpoint, p256dh, auth, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET endpoint=excluded.endpoint,
        p256dh=excluded.p256dh, auth=excluded.auth, created_at=excluded.created_at
      WHERE endpoint IS NOT excluded.endpoint OR p256dh IS NOT excluded.p256dh OR auth IS NOT excluded.auth`)
      .run(deviceId, endpoint, p256dh, auth, Date.now())
  })()
}

export function clearWebPushSubscription(db, deviceId) {
  db.prepare('DELETE FROM web_push_subscriptions WHERE device_id=?').run(deviceId)
}

export function pruneWebPushSubscription(db, deviceId, endpoint) {
  return db.prepare('DELETE FROM web_push_subscriptions WHERE device_id=? AND endpoint=?').run(deviceId, endpoint).changes > 0
}

// An Android device's FCM registration. Registering CLAIMS the token, as
// setApnsRegistration does: a token names one app install, and a re-pair or
// a phone handed to someone else must not leave an older row receiving its
// pushes. `pushKey` (already validated, or null) is replaced on every
// registration, so one without a key ends sealed content for the device.
export function setFcmRegistration(db, deviceId, { token, pushKey = null }) {
  db.transaction(() => {
    db.prepare('DELETE FROM fcm_registrations WHERE token=? AND device_id<>?').run(token, deviceId)
    db.prepare(`INSERT INTO fcm_registrations(device_id, token, push_key, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET token=excluded.token, push_key=excluded.push_key, created_at=excluded.created_at`)
      .run(deviceId, token, pushKey, Date.now())
  })()
}

export function clearFcmRegistration(db, deviceId) {
  db.prepare('DELETE FROM fcm_registrations WHERE device_id=?').run(deviceId)
}

// Called by the push pipeline when FCM says a token is dead (404
// UNREGISTERED). Clears only while the device still holds that token, so a
// late answer never drops a registration made since. Returns whether
// anything was cleared, so a burst of failures is logged once.
export function pruneFcmToken(db, deviceId, token) {
  return db.prepare('DELETE FROM fcm_registrations WHERE device_id=? AND token=?').run(deviceId, token).changes > 0
}

// Client devices (never agent — agents are never pushed to) with a
// registered token, for the push pipeline to fan a journal event out to.
export function clientDevicesForPush(db, userId) {
  return db.prepare(
    `SELECT d.id, d.kind, d.created_at, d.last_seen_at, d.apns_token, d.apns_env,
      d.cursor, d.push_level, d.sync_scope, d.push_key, d.platform,
      w.endpoint AS wp_endpoint, w.p256dh AS wp_p256dh, w.auth AS wp_auth,
      f.token AS fcm_token, f.push_key AS fcm_key
      FROM devices d LEFT JOIN web_push_subscriptions w ON w.device_id=d.id
      LEFT JOIN fcm_registrations f ON f.device_id=d.id
      WHERE d.user_id=? AND d.kind='client'
        AND (d.apns_token IS NOT NULL OR w.device_id IS NOT NULL OR f.device_id IS NOT NULL)`
  ).all(userId)
}

// Records the sync scope a client's hello named. Written only when it
// changes, since every reconnect sends it.
export function setDeviceSyncScope(db, deviceId, scope) {
  db.prepare('UPDATE devices SET sync_scope=? WHERE id=? AND sync_scope IS NOT ?').run(scope, deviceId, scope)
}

// Roster for GET /devices — same devices+user_seq read as buildMetrics
// (src/metrics.js), plus name/created_at, which metrics deliberately omits.
// token_hash and user_id never leave this function. Integrations are not
// listed: they are not signed-in devices, and get their own list.
export function listDevices(db, userId) {
  const head = db.prepare('SELECT seq FROM user_seq WHERE user_id=?').get(userId)
  const headSeq = head ? head.seq : 0
  return db.prepare(
    "SELECT id AS device_id, kind, name, tag_char, avatar, created_at, cursor, last_seen_at, protected, locked, platform FROM devices WHERE user_id=? AND kind <> 'integration' ORDER BY id"
  ).all(userId).map((d) => ({ ...d, protected: d.protected === 1, locked: storedLocked(d.locked), lag: headSeq - d.cursor }))
}

// A box's locked mode as its bridge reports it (hello, status, box_status):
// {on: boolean, until: non-negative integer ms | null, lockdown_until:
// non-negative integer ms | null} (the two times optional, null when
// absent; any other key dropped). `null` is the bridge clearing it. →
// the normalised object, null, or undefined when `raw` is neither.
// The journal does not interpret it: locked with no window ({on:true,
// until:null}), inside an unlock window ({on:false, until}) and a
// lockdown ({on:true, lockdown_until}) are all stored and shown as sent.
const lockedTime = (v) => (v === undefined || v === null ? null : Number.isSafeInteger(v) && v >= 0 ? v : undefined)
export function parseLocked(raw) {
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw) || typeof raw.on !== 'boolean') return undefined
  const until = lockedTime(raw.until)
  const lockdownUntil = lockedTime(raw.lockdown_until)
  if (until === undefined || lockdownUntil === undefined) return undefined
  return { on: raw.on, until, lockdown_until: lockdownUntil }
}

// The feature flags a bridge announces in its hello (`features`): an array
// of at most 16 short strings of [a-z0-9_], at most 64 characters each.
// Anything else is no usable list → null (bad input is ignored, not an error).
const FEATURE_RE = /^[a-z0-9_]{1,64}$/
export function parseFeatures(raw) {
  if (!Array.isArray(raw) || raw.length > 16) return null
  if (!raw.every((f) => typeof f === 'string' && FEATURE_RE.test(f))) return null
  return [...new Set(raw)]
}

// Replaces the device's stored features (null clears them). → true when
// the stored value changed.
export function setDeviceFeatures(db, deviceId, features) {
  const text = features == null ? null : JSON.stringify(features)
  return db.prepare('UPDATE devices SET features=? WHERE id=? AND features IS NOT ?').run(text, deviceId, text).changes > 0
}

// The stored features as a list, or null for none.
export function deviceFeatures(db, deviceId) {
  const row = db.prepare('SELECT features FROM devices WHERE id=?').get(deviceId)
  if (!row || !row.features) return null
  try { return parseFeatures(JSON.parse(row.features)) } catch { return null }
}

// The bridge's report for its own device, stored as it is (on:false
// included: an unlock window is a state of a locked box); null clears it.
// A malformed report is ignored: the caller passes only what parseLocked
// accepted. → true when the stored value changed.
export function setDeviceLocked(db, deviceId, locked) {
  const text = locked == null ? null : JSON.stringify(locked)
  return db.prepare('UPDATE devices SET locked=? WHERE id=? AND locked IS NOT ?').run(text, deviceId, text).changes > 0
}

// What the device list shows: the stored report as the bridge sent it, or
// null when there is none. No expiry here: the app compares `until` and
// `lockdown_until` with its own clock, and the bridge reports again when a
// window or a lockdown ends.
const storedLocked = (text) => {
  if (text == null) return null
  let v
  try { v = parseLocked(JSON.parse(text)) } catch { return null }
  return v ?? null
}

// A device's stored locked report, as GET /devices shows it.
export function deviceLocked(db, deviceId) {
  return storedLocked(db.prepare('SELECT locked FROM devices WHERE id=?').get(deviceId)?.locked)
}

// Box status (spec: 2026-09-21 "usage and allowances live in the journal").
// The last capacity report a bridge sent for its own box — activity,
// limits, disk, account — persisted so every client sees every box's last
// known state, including a box that is asleep and one this client has never
// talked to. One row per device, latest wins; the JSON is already sanitised
// (sanitizeBoxStatus in spawns.js) before it lands here.
export function upsertDeviceStatus(db, { userId, deviceId, status, reportedAt = Date.now() }) {
  db.prepare(
    `INSERT INTO device_status(device_id, user_id, reported_at, status) VALUES (?,?,?,?)
     ON CONFLICT(device_id) DO UPDATE SET user_id=excluded.user_id, reported_at=excluded.reported_at, status=excluded.status`
  ).run(deviceId, userId, reportedAt, JSON.stringify(status))
}

// The partial-report write: refresh the blocks `status` carries, keep the
// stored blocks it omits. For a source that never speaks the whole report —
// a recent_folders reply carries activity/limits/disk at most, never
// account — so one live fan-out cannot erase what the box's own box_status
// said. A bridge's box_status stays a full replacement (upsertDeviceStatus):
// it always sends everything it knows, and omitting a block there means
// "gone". Read-then-write is atomic here: better-sqlite3 is synchronous and
// nothing yields between the two statements.
export function mergeDeviceStatus(db, { userId, deviceId, status, reportedAt = Date.now() }) {
  const { reported_at: _, ...kept } = getDeviceStatus(db, userId, deviceId) || {}
  upsertDeviceStatus(db, { userId, deviceId, status: { ...kept, ...status }, reportedAt })
}

// One device's stored report, {reported_at, ...blocks}, or null when it has
// never reported (or its JSON no longer parses — treated as never).
export function getDeviceStatus(db, userId, deviceId) {
  const row = db.prepare('SELECT reported_at, status FROM device_status WHERE device_id=? AND user_id=?').get(deviceId, userId)
  if (!row) return null
  try { return { reported_at: row.reported_at, ...JSON.parse(row.status) } } catch { return null }
}

// box_logins is new on a database that already has box reports: a login
// whose last stored report says it works counts as having worked, so it is
// still noticed when it breaks. Runs once, when the table is created.
export function seedBoxLogins(db) {
  const rows = db.prepare('SELECT device_id, user_id, status FROM device_status').all()
  const insert = db.prepare('INSERT OR IGNORE INTO box_logins(device_id, provider, user_id, worked_at) VALUES (?,?,?,?)')
  for (const r of rows) {
    let logins
    try { logins = JSON.parse(r.status)?.logins } catch { continue }
    for (const provider of ['claude', 'codex']) {
      const login = logins?.[provider]
      if (login?.state === 'ok' && Number.isInteger(login.checked_at)) insert.run(r.device_id, provider, r.user_id, login.checked_at)
    }
  }
}

// The journal's memory of one box's login to one provider:
// {worked_at, notified_at, notice_id} (each null when unset), or null for no row.
export function getBoxLogin(db, deviceId, provider) {
  return db.prepare('SELECT worked_at, notified_at, notice_id FROM box_logins WHERE device_id=? AND provider=?').get(deviceId, provider) ?? null
}

// A report said the login works: remember it, and end the current break.
export function markBoxLoginWorked(db, { userId, deviceId, provider, at }) {
  db.prepare(`INSERT INTO box_logins(device_id, provider, user_id, worked_at, notified_at) VALUES (?,?,?,?,NULL)
    ON CONFLICT(device_id, provider) DO UPDATE SET user_id=excluded.user_id, worked_at=excluded.worked_at, notified_at=NULL`)
    .run(deviceId, provider, userId, at)
}

// The notice for the current break has been filed: item `noticeId`.
export function markBoxLoginNotified(db, { deviceId, provider, at, noticeId }) {
  db.prepare('UPDATE box_logins SET notified_at=?, notice_id=? WHERE device_id=? AND provider=?').run(at, noticeId, deviceId, provider)
}

// deviceId -> {reported_at, activity?, limits?, disk?, account?} for one
// user. A row whose JSON no longer parses (never expected) is skipped rather
// than failing the whole roster.
export function deviceStatuses(db, userId) {
  const out = new Map()
  for (const r of db.prepare('SELECT device_id, reported_at, status FROM device_status WHERE user_id=?').all(userId)) {
    try { out.set(r.device_id, { reported_at: r.reported_at, ...JSON.parse(r.status) }) } catch { /* skip */ }
  }
  return out
}

// The privacy flag, read side. True for a revoked private device (its
// tombstone, see private_devices): what it wrote stays private after the
// row is gone. False for any other unknown id: a caller checking a
// dangling/deleted device must fall through to the normal not_found path,
// not crash.
export function isPrivateDevice(db, deviceId) {
  return !!db.prepare('SELECT 1 FROM private_devices WHERE id=?').get(deviceId)
}

export function setDeviceConsentUserOnly(db, deviceId, on) {
  db.prepare('UPDATE devices SET consent_user_only=? WHERE id=?').run(on ? 1 : 0, deviceId)
}

// The protected flag (src/consent-subject.js). Leaves consent_user_only as
// it is: protected implies user-only while it is set, on its own.
export function setDeviceProtected(db, deviceId, on) {
  return db.prepare('UPDATE devices SET protected=? WHERE id=?').run(on ? 1 : 0, deviceId).changes > 0
}

// matron-admin's write: sets the value AND takes ownership (pin). Both
// directions pin — `off` is "force-visible", not "hands off".
// The pin also sets eligibility, so `auto` afterwards hands back a flag the
// bridge may keep raising (on) or may not raise (off).
export function pinDevicePrivate(db, deviceId, value) {
  db.prepare('UPDATE devices SET private=?, private_eligible=?, private_pinned=1 WHERE id=?').run(value ? 1 : 0, value ? 1 : 0, deviceId)
}

// Hands the flag back to the bridge's hello assertion. Deliberately does not
// touch the value — the next hello does.
export function unpinDevicePrivate(db, deviceId) {
  db.prepare('UPDATE devices SET private_pinned=0 WHERE id=?').run(deviceId)
}

// The bridge's per-hello assertion (MATRON_AGENT_PRIVATE on the bridge
// side). A no-op while pinned. Hello-without-the-field asserts false — a
// bridge-set flag does NOT survive a re-register without the env var; an
// admin-set one does (the pin). Raising needs eligibility (see
// private_eligible): the first hello decides it, later ones may only lower
// the flag of a device that came up ordinary.
export function applyBridgePrivate(db, deviceId, value) {
  const v = value ? 1 : 0
  db.prepare(`UPDATE devices SET
      private = CASE WHEN ? = 0 THEN 0 WHEN COALESCE(private_eligible, 1) = 1 THEN 1 ELSE private END,
      private_eligible = COALESCE(private_eligible, ?)
    WHERE id=? AND private_pinned=0`).run(v, v, deviceId)
}

const ITEM_KIND_CHECK_OLD = "CHECK(kind IN ('task','question','decision'))"
const ITEM_KIND_CHECK_NEW = "CHECK(kind IN ('task','question','decision','notice'))"

// See the call in openDb. Idempotent: a table whose definition already lists
// 'notice' (a fresh database, or one already rebuilt) is left alone.
export function rebuildItemsForNotice(db) {
  const def = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='items'").get()
  if (!def || def.sql.includes("'notice'")) return false
  if (!def.sql.includes(ITEM_KIND_CHECK_OLD)) throw new Error('items: unexpected kind CHECK, cannot add notice')
  const createNew = def.sql
    .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?items["`]?\s*\(/i, 'CREATE TABLE items_notice_new(')
    .replace(ITEM_KIND_CHECK_OLD, ITEM_KIND_CHECK_NEW)
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='items' AND sql IS NOT NULL").all().map((r) => r.sql)
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      db.exec(createNew)
      db.exec('INSERT INTO items_notice_new SELECT * FROM items')
      db.exec('DROP TABLE items')
      db.exec('ALTER TABLE items_notice_new RENAME TO items')
      for (const sql of indexes) db.exec(sql)
      // Reported, not fatal: the copy is row-for-row, so a violation here
      // was already in the data before the rebuild and must not stop a boot.
      const broken = db.prepare('PRAGMA foreign_key_check(item_comments)').all().filter((r) => r.parent === 'items')
      if (broken.length) console.warn(`items rebuild: ${broken.length} item comment(s) point at no item`)
    })()
  } finally {
    db.pragma('foreign_keys = ON')
  }
  return true
}

// Talk requests (docs/protocol.md "Rooms between people"): a person_rooms
// row may name no guest session yet (and, before the owner's Send, no
// contact row), and has the 'starting' state. SQLite cannot drop NOT NULL
// or widen a CHECK, so a database from before is rebuilt once, the same
// 12-step procedure as rebuildItemsForNotice. The new columns are added
// after, by ALTER, so they land whichever path the table took. Idempotent.
export function migratePersonRoomsForTalk(db) {
  const def = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='person_rooms'").get()
  if (def && !def.sql.includes("'starting'")) {
    const createNew = def.sql
      .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?person_rooms["`]?\s*\(/i, 'CREATE TABLE person_rooms_talk_new(')
      .replace(/(owner_contact_id\s+TEXT)\s+NOT NULL/, '$1')
      .replace(/(guest_device_id\s+INTEGER)\s+NOT NULL/, '$1')
      .replace(/(guest_convo_id\s+TEXT)\s+NOT NULL/, '$1')
      .replace("'awaiting_guest','invited'", "'awaiting_guest','starting','invited'")
    if (!createNew.includes("'starting'")) throw new Error('person_rooms: unexpected state CHECK, cannot add talk requests')
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='person_rooms' AND sql IS NOT NULL").all().map((r) => r.sql)
    db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        db.exec(createNew)
        db.exec('INSERT INTO person_rooms_talk_new SELECT * FROM person_rooms')
        db.exec('DROP TABLE person_rooms')
        db.exec('ALTER TABLE person_rooms_talk_new RENAME TO person_rooms')
        for (const sql of indexes) db.exec(sql)
      })()
    } finally {
      db.pragma('foreign_keys = ON')
    }
  }
  const cols = db.prepare('PRAGMA table_info(person_rooms)').all()
  const add = (name, ddl) => { if (!cols.some((c) => c.name === name)) db.exec(`ALTER TABLE person_rooms ADD COLUMN ${ddl}`) }
  add('kind', "kind TEXT NOT NULL DEFAULT 'session'")
  add('contact_by_talk', 'contact_by_talk INTEGER NOT NULL DEFAULT 0')
  add('pick_options', 'pick_options TEXT')
  add('spawn_id', 'spawn_id TEXT')
}

// The causes the sending bridge stamped on a transfer (src/ask-causes.js),
// as on a spawn or chat ask: a JSON array of {kind, ref?, at?}, NULL when
// it stamped none — a bridge that predates the field, and every row
// predating the column. Idempotent.
export function addTransferCauses(db) {
  const cols = db.prepare('PRAGMA table_info(transfers)').all()
  if (!cols.some((c) => c.name === 'causes')) db.exec('ALTER TABLE transfers ADD COLUMN causes TEXT')
}

// The user's switch "Let the Coordinator approve file transfers"
// (src/consent-http.js answerTransfer): while on, a transfer the Coordinator
// had another session send is answered like any other. Default OFF, and no
// row reads as off too. Idempotent.
export function addTransferConsentSetting(db) {
  const cols = db.prepare('PRAGMA table_info(user_settings)').all()
  if (!cols.some((c) => c.name === 'coordinator_transfer_consent')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN coordinator_transfer_consent INTEGER NOT NULL DEFAULT 0')
  }
}

// The user's switch "Let the Coordinator approve file transfers between my
// own boxes" (src/consent-http.js answerTransfer, ownBoxTransfer): while on,
// an unflagged transfer between the user's own sessions and boxes is
// approved without the user, whoever sent it. Default OFF; no row reads as
// off. Idempotent.
export function addOwnBoxTransfersSetting(db) {
  const cols = db.prepare('PRAGMA table_info(user_settings)').all()
  if (!cols.some((c) => c.name === 'coordinator_own_box_transfers')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN coordinator_own_box_transfers INTEGER NOT NULL DEFAULT 0')
  }
}

// How much of Matron's working the person sees (src/settings.js
// getDisplayMode). NULL = no choice yet, read as 'quiet'. Idempotent.
// The probe and the ALTER share one immediate transaction (as in
// addIntegrations): the server and the admin CLI both open the database, and
// a probe taken outside the write lock lets two openers both see the column
// missing, so the second ALTER would fail on a duplicate column.
export function addDisplayModeSetting(db) {
  db.transaction(() => {
    if (!db.prepare('PRAGMA table_info(user_settings)').all().some((c) => c.name === 'display_mode')) {
      db.exec('ALTER TABLE user_settings ADD COLUMN display_mode TEXT')
    }
  }).immediate()
}

// How much the person's agent may do in their people chats, as JSON
// (src/people-chat-level.js getPeopleChatLimits). NULL = not set.
export function addPeopleChatSetting(db) {
  db.transaction(() => {
    if (!db.prepare('PRAGMA table_info(user_settings)').all().some((c) => c.name === 'people_chat')) {
      db.exec('ALTER TABLE user_settings ADD COLUMN people_chat TEXT')
    }
  }).immediate()
}

// The one device a transfer goes to (src/transfers.js recipientCandidates),
// fixed at create. NULL on every row predating the column: those fall back
// to the room's current recipients (transferRecipients). Idempotent.
export function addTransferRecipient(db) {
  const cols = db.prepare('PRAGMA table_info(transfers)').all()
  if (!cols.some((c) => c.name === 'recipient_device_id')) db.exec('ALTER TABLE transfers ADD COLUMN recipient_device_id INTEGER')
}

// Protected boxes (src/consent-subject.js): devices.protected marks a box
// whose consent asks are the user's alone and, once the account has an
// approval key, need a signed approval. The approval the user's answer
// carried ({statement, signature} as JSON, exactly as received) is kept on
// the ask's row until it is forwarded to the box: the spawn's `start`, the
// chat invite (delivered later, on the box's hello, when it is asleep) and
// the released transfer. NULL for every other answer. Idempotent.
// Replies (src/inbound.js): whether a source may read what the user types
// in its conversation, the newest message it has been handed, the newest
// one its last report answered, and whether connected apps have been sent
// the line that says replies are on. Idempotent.
export function addInboundReplies(db) {
  const has = (col) => db.prepare('PRAGMA table_info(inbound_sources)').all().some((c) => c.name === col)
  for (const col of ['replies', 'replies_seen_seq', 'replies_done_seq', 'replies_live']) {
    if (!has(col)) db.exec(`ALTER TABLE inbound_sources ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`)
  }
}

export function addProtectedDevices(db) {
  const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)
  if (!has('devices', 'protected')) db.exec('ALTER TABLE devices ADD COLUMN protected INTEGER NOT NULL DEFAULT 0')
  if (!has('agent_spawn_requests', 'approval')) db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN approval TEXT')
  if (!has('convo_agents', 'approval')) db.exec('ALTER TABLE convo_agents ADD COLUMN approval TEXT')
  if (!has('transfers', 'approval')) db.exec('ALTER TABLE transfers ADD COLUMN approval TEXT')
}

// A linked spawn's room id, minted when the ask is filed so the approval
// can sign it (src/start-params.js). `room_id` stays NULL until the room
// exists. An ask already waiting gets its id here.
export function addSpawnPlannedRoom(db) {
  // One immediate transaction: two processes opening the database at once
  // (the server and an admin command) must not both add the column, nor
  // one replace an id the other has just minted.
  db.transaction(() => {
    const has = db.prepare('PRAGMA table_info(agent_spawn_requests)').all().some((c) => c.name === 'planned_room_id')
    if (!has) db.exec('ALTER TABLE agent_spawn_requests ADD COLUMN planned_room_id TEXT')
    const waiting = db.prepare("SELECT id FROM agent_spawn_requests WHERE link=1 AND state='awaiting_user' AND planned_room_id IS NULL").all()
    const set = db.prepare("UPDATE agent_spawn_requests SET planned_room_id=? WHERE id=? AND state='awaiting_user' AND planned_room_id IS NULL")
    for (const { id } of waiting) set.run(randomUUID(), id)
  }).immediate()
}

// The verifier's refusals of one parked ask (src/consent-own-ask.js): how
// many times it said no to the Coordinator's approval of that ask, and what
// it last said. ask_id is the spawn's request id or the chat ask's
// '<room>/<device>' pair, as on consent_decisions; ask_created_at tells a
// chat ask renewed in place from the one the count was kept for. The note
// stays here: it is not part of any answer to the Coordinator.
export function addVerifierRefusals(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS verifier_refusals(
      user_id        INTEGER NOT NULL,
      kind           TEXT NOT NULL,
      ask_id         TEXT NOT NULL,
      ask_created_at INTEGER NOT NULL,
      refusals       INTEGER NOT NULL,
      last_note      TEXT,
      updated_at     INTEGER NOT NULL,
      PRIMARY KEY(user_id, kind, ask_id)
    );
    CREATE INDEX IF NOT EXISTS verifier_refusals_age ON verifier_refusals(updated_at);
  `)
}

// Lockdown after failures and locked boxes (src/approval-keys.js).
// approval_failures: every invalid approval a client device sent, with the
// reason and the device's name at the time, kept seven days for review;
// two within ten minutes sign the device out. device_id goes NULL when the
// device row goes (ids are handed out again, auth.js issueDevice): what an
// old sign-in sent never counts against a new one. approval_enrol_failures: a
// wrong password or code on the password-and-code path (bootstrap
// enrolment, revoke by password); approval_enrol_locks: the account's
// current or last lock of that path, its escalation level and when it
// ends. devices.locked: the {on, until} a bridge last reported for its own
// box (JSON), NULL when not locked or never reported. Idempotent.
export function addApprovalLockdown(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_failures(
      id          INTEGER PRIMARY KEY,
      user_id     INTEGER NOT NULL,
      device_id   INTEGER,
      device_name TEXT NOT NULL,
      reason      TEXT NOT NULL,
      at          INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approval_failures_device ON approval_failures(device_id, at);
    CREATE INDEX IF NOT EXISTS idx_approval_failures_at ON approval_failures(at);
    CREATE TABLE IF NOT EXISTS approval_enrol_failures(
      id        INTEGER PRIMARY KEY,
      user_id   INTEGER NOT NULL,
      device_id INTEGER,
      outcome   TEXT NOT NULL,
      at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approval_enrol_failures_user ON approval_enrol_failures(user_id, at);
    CREATE TABLE IF NOT EXISTS approval_enrol_locks(
      user_id   INTEGER PRIMARY KEY,
      level     INTEGER NOT NULL,
      locked_at INTEGER NOT NULL,
      until     INTEGER NOT NULL
    );
  `)
  db.exec(`CREATE TRIGGER IF NOT EXISTS devices_approval_failures_detach AFTER DELETE ON devices
    BEGIN
      UPDATE approval_failures SET device_id = NULL WHERE device_id = OLD.id;
    END`)
  if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'locked')) db.exec('ALTER TABLE devices ADD COLUMN locked TEXT')
  if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'features')) db.exec('ALTER TABLE devices ADD COLUMN features TEXT')
  // Where a client signed in from (parsePlatform), written once when the
  // device row is made and never updated: NULL for a device that did not
  // say, and for every agent and integration.
  if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'platform')) db.exec('ALTER TABLE devices ADD COLUMN platform TEXT')
  // Key kinds. 'enclave': a key in an app's secure hardware, the only kind
  // that turns the account's guards on, signs for a protected box or is
  // stamped on a message. 'passkey': a browser's WebAuthn credential, a
  // lower kind that exists only because an enclave key vouched for it. The
  // rest describe a passkey and are NULL on an enclave key: the credential
  // id, the relying-party id and exact web origin it was made for,
  // backup_eligible (fixed for a credential's life) and backed_up (it is, or
  // has been, backed up), the last signature counter, and suspended_at with
  // the counter that was asserted when the counter went backwards.
  const keyCols = new Set(db.prepare('PRAGMA table_info(approval_keys)').all().map((c) => c.name))
  for (const [name, ddl] of [
    ['kind', "kind TEXT NOT NULL DEFAULT 'enclave' CHECK(kind IN ('enclave','passkey'))"],
    ['credential_id', 'credential_id TEXT'],
    ['rp_id', 'rp_id TEXT'],
    ['origin', 'origin TEXT'],
    ['backup_eligible', 'backup_eligible INTEGER'],
    ['backed_up', 'backed_up INTEGER'],
    ['sign_count', 'sign_count INTEGER'],
    ['suspended_at', 'suspended_at INTEGER'],
    ['pending_sign_count', 'pending_sign_count INTEGER'],
  ]) if (!keyCols.has(name)) db.exec(`ALTER TABLE approval_keys ADD COLUMN ${ddl}`)
  // One credential, one key, for ever: a credential id is never enrolled
  // twice, on any account, revoked keys included (as with key ids).
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_keys_credential ON approval_keys(credential_id) WHERE credential_id IS NOT NULL')
  // A request for a passkey carries what the key record will: its kind,
  // credential id, relying-party id, origin and whether it can be backed up.
  const reqCols = new Set(db.prepare('PRAGMA table_info(approval_key_requests)').all().map((c) => c.name))
  for (const [name, ddl] of [
    ['kind', "kind TEXT NOT NULL DEFAULT 'enclave'"],
    ['credential_id', 'credential_id TEXT'],
    ['rp_id', 'rp_id TEXT'],
    ['origin', 'origin TEXT'],
    ['backup_eligible', 'backup_eligible INTEGER'],
  ]) if (!reqCols.has(name)) db.exec(`ALTER TABLE approval_key_requests ADD COLUMN ${ddl}`)
  // A passkey asking to move to the device that just proved it holds it
  // (POST /approval-keys/attach): waits ten minutes for an enclave key's
  // signed approval. Gone with the device that asked.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_attach_requests(
      id         TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      key_id     TEXT NOT NULL,
      device_id  INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approval_attach_requests_user ON approval_attach_requests(user_id, created_at);
    CREATE TRIGGER IF NOT EXISTS devices_attach_requests_detach AFTER DELETE ON devices
    BEGIN
      DELETE FROM approval_attach_requests WHERE device_id = OLD.id;
    END;
  `)
}

// A client's platform as it declares it at sign-in: one of PLATFORMS, or
// null for anything else (absent, unknown, not a string). The journal takes
// the device's word for it; it is enough to tell a browser session from an
// app, not proof of either.
export const PLATFORMS = Object.freeze(['web', 'ios', 'macos', 'android', 'windows', 'linux'])
export const parsePlatform = (v) => (typeof v === 'string' && PLATFORMS.includes(v) ? v : null)
export function devicePlatform(db, deviceId) {
  return db.prepare('SELECT platform FROM devices WHERE id=?').get(deviceId)?.platform ?? null
}

// Security events (src/security-log.js): one row per event, numbered per
// account. security_event_seqs holds each account's last number apart from
// the rows, which are swept after 30 days, so a number is never handed out
// twice. Idempotent.
export function addSecurityEvents(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS security_events(
      user_id     INTEGER NOT NULL,
      seq         INTEGER NOT NULL,
      ts          INTEGER NOT NULL,
      event       TEXT NOT NULL,
      device_id   INTEGER,
      device_name TEXT,
      source_ip   TEXT,
      target      TEXT,
      decided_by  TEXT,
      PRIMARY KEY(user_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_security_events_ts ON security_events(ts);
    CREATE TABLE IF NOT EXISTS security_event_seqs(
      user_id INTEGER PRIMARY KEY,
      seq     INTEGER NOT NULL
    );
  `)
  // Who minted a pre-approved link code ('admin_cli', 'admin'), named on the
  // device_linked event when it is used; NULL for codes from before.
  if (!db.prepare('PRAGMA table_info(link_preapprovals)').all().some((c) => c.name === 'minted_by')) db.exec('ALTER TABLE link_preapprovals ADD COLUMN minted_by TEXT')
}

// Panic lock (src/panic.js): one row per account that was ever locked;
// locked while cleared_at is NULL. `source` and `alert` are the watcher's
// own text, at most 200 characters each. Idempotent.
export function addPanicLocks(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS panic_locks(
      user_id    INTEGER PRIMARY KEY,
      since      INTEGER NOT NULL,
      source     TEXT,
      alert      TEXT,
      cleared_at INTEGER
    );
  `)
}

// When deliveries to a peer journal started failing (src/federation-outbox.js):
// the first attempt that failed after it last answered, NULL while it
// answers. A contact's unreachable_since (src/contacts.js). Idempotent.
export function addPeerFailingSince(db) {
  const cols = db.prepare('PRAGMA table_info(fed_peers)').all()
  if (!cols.some((c) => c.name === 'failing_since')) db.exec('ALTER TABLE fed_peers ADD COLUMN failing_since INTEGER')
}

// The Coordinator answers file transfers too: consent_decisions.kind gains
// 'transfer'. SQLite cannot widen a CHECK, so a table from before is
// rebuilt once, the same procedure as rebuildItemsForNotice (its own
// definition with the one CHECK replaced, so every column added by ALTER
// since is kept). Idempotent.
const DECISION_KIND_CHECK_OLD = "CHECK(kind IN ('chat','spawn'))"
const DECISION_KIND_CHECK_NEW = "CHECK(kind IN ('chat','spawn','transfer'))"
export function widenConsentDecisionKinds(db) {
  const def = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='consent_decisions'").get()
  if (!def || def.sql.includes("'transfer'")) return false
  if (!def.sql.includes(DECISION_KIND_CHECK_OLD)) throw new Error('consent_decisions: unexpected kind CHECK, cannot add transfer')
  const createNew = def.sql
    .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?consent_decisions["`]?\s*\(/i, 'CREATE TABLE consent_decisions_transfer_new(')
    .replace(DECISION_KIND_CHECK_OLD, DECISION_KIND_CHECK_NEW)
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='consent_decisions' AND sql IS NOT NULL").all().map((r) => r.sql)
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      db.exec(createNew)
      db.exec('INSERT INTO consent_decisions_transfer_new SELECT * FROM consent_decisions')
      db.exec('DROP TABLE consent_decisions')
      db.exec('ALTER TABLE consent_decisions_transfer_new RENAME TO consent_decisions')
      for (const sql of indexes) db.exec(sql)
    })()
  } finally {
    db.pragma('foreign_keys = ON')
  }
  return true
}

// Integrations (src/integrations.js): a device of kind 'integration' with
// its own row here, its feed conversation, and two audit logs, the request
// audit (integration_writes) and the management audit
// (integration_admin_log). integration_held_markers keeps the markers held
// back for an item while no session owns it. items.filed_by_device_id is the
// device that filed an item (the "from" label, and who may update_own it;
// NULL: no device); items.pending_owner is 1 while an item waits for an
// owner; item_comments.source_device_id is the device whose text a comment
// carries (an integration's own comment, or a tap that copies an
// integration's action label). Idempotent.
export function addIntegrations(db) {
  // One immediate transaction around the probes, the ALTERs and the
  // backfill: the server and the admin CLI both open the database, and a
  // probe taken outside the write lock lets two openers both see a column
  // missing, so the second ALTER fails on a duplicate column. Inside, each
  // probe runs after the lock is held, so the second opener sees the first
  // one's columns and does nothing.
  db.transaction(() => addIntegrationsLocked(db)).immediate()
}

function addIntegrationsLocked(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS integrations(
      device_id            INTEGER PRIMARY KEY REFERENCES devices(id),
      user_id              INTEGER NOT NULL,
      slug                 TEXT,
      display_name         TEXT NOT NULL,
      feed_convo_id        TEXT NOT NULL,
      scopes               TEXT NOT NULL DEFAULT '[]',
      push_level           TEXT NOT NULL DEFAULT 'normal' CHECK(push_level IN ('normal','quiet')),
      caps                 TEXT,
      created_at           INTEGER NOT NULL,
      created_by_device_id INTEGER,
      revoked_at           INTEGER,
      revoked_token_hash   TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_integrations_slug ON integrations(user_id, slug) WHERE slug IS NOT NULL;
    CREATE TABLE IF NOT EXISTS integration_writes(
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      integration_device_id  INTEGER NOT NULL,
      ts                     INTEGER NOT NULL,
      route                  TEXT NOT NULL,
      http_status            INTEGER NOT NULL,
      result                 TEXT NOT NULL CHECK(result IN ('ok','replay','rejected','limited','forbidden')),
      count                  INTEGER NOT NULL DEFAULT 1,
      item_id                TEXT,
      item_kind              TEXT,
      event_seq              INTEGER,
      idem_key               TEXT,
      ip                     TEXT,
      bytes                  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_integration_writes_device ON integration_writes(integration_device_id, ts);
    CREATE INDEX IF NOT EXISTS idx_integration_writes_ts ON integration_writes(ts);
    -- The audit pages (src/integration-manage.js writesOf, adminLogOf) go
    -- newest first by id: without these SQLite sorts the device's whole
    -- history before LIMIT.
    CREATE INDEX IF NOT EXISTS idx_integration_writes_device_id ON integration_writes(integration_device_id, id);
    CREATE TABLE IF NOT EXISTS integration_admin_log(
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      integration_device_id  INTEGER NOT NULL,
      ts                     INTEGER NOT NULL,
      action                 TEXT NOT NULL CHECK(action IN ('create','scopes','push_level','caps','rename','rotate','revoke','remove','adopt','suspend','confirm')),
      actor                  TEXT NOT NULL CHECK(actor IN ('client','admin_cli','journal')),
      actor_device_id        INTEGER,
      ip                     TEXT,
      detail                 TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_integration_admin_log_device ON integration_admin_log(integration_device_id, ts);
    CREATE INDEX IF NOT EXISTS idx_integration_admin_log_device_id ON integration_admin_log(integration_device_id, id);
    CREATE TABLE IF NOT EXISTS integration_held_markers(
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id    TEXT NOT NULL,
      payload    TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_integration_held_markers_item ON integration_held_markers(item_id, id);
  `)
  const itemCols = db.prepare('PRAGMA table_info(items)').all()
  if (!itemCols.some((c) => c.name === 'filed_by_device_id')) db.exec('ALTER TABLE items ADD COLUMN filed_by_device_id INTEGER')
  // The backfill is the derivation the "from" label used before the column:
  // an item never handed over was filed by its owner device; a handed-over
  // one by the box of the conversation that filed it (filed_convo_id), NULL
  // when that conversation is gone or has no box. Device 0 (the journal
  // itself) is no device. It runs at every boot over the rows still NULL:
  // an item filed while a rollback ran the previous binary (which keeps the
  // column but never writes it) gets its filer on the next upgrade. A filer
  // already stored is never touched, and a row whose derivation is NULL
  // stays NULL.
  db.exec(`UPDATE items SET filed_by_device_id = NULLIF(CASE WHEN filed_convo_id IS NULL THEN origin_device_id
      ELSE (SELECT fc.agent_device_id FROM conversations fc WHERE fc.id = items.filed_convo_id AND fc.owner_user_id = items.user_id) END, 0)
    WHERE filed_by_device_id IS NULL`)
  if (!itemCols.some((c) => c.name === 'pending_owner')) db.exec('ALTER TABLE items ADD COLUMN pending_owner INTEGER NOT NULL DEFAULT 0')
  if (!db.prepare('PRAGMA table_info(item_comments)').all().some((c) => c.name === 'source_device_id')) {
    db.exec('ALTER TABLE item_comments ADD COLUMN source_device_id INTEGER')
  }
  // The integration routes' idempotency (src/integration-api.js): an
  // accepted write keeps the hash of the request that made it and the
  // answer it got, so a retry with the same key and body gets that answer
  // again and one with another body is refused. One accepted write per key
  // per integration.
  const writeCols = db.prepare('PRAGMA table_info(integration_writes)').all()
  if (!writeCols.some((c) => c.name === 'body_hash')) db.exec('ALTER TABLE integration_writes ADD COLUMN body_hash TEXT')
  if (!writeCols.some((c) => c.name === 'answer')) db.exec('ALTER TABLE integration_writes ADD COLUMN answer TEXT')
  // A removed integration keeps its row, with no slug and the time it was
  // removed, so the apps can still list it and show its change history.
  if (!db.prepare('PRAGMA table_info(integrations)').all().some((c) => c.name === 'removed_at')) db.exec('ALTER TABLE integrations ADD COLUMN removed_at INTEGER')
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_writes_idem ON integration_writes(integration_device_id, idem_key)
    WHERE result = 'ok' AND idem_key IS NOT NULL`)
  // The idempotency keys themselves outlive the request audit: the audit
  // is pruned at 90 days, a key is honoured for a year (src/retention.js),
  // so they are kept apart. Filled once from the audit when first made.
  const hadIdem = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='integration_idem'").get()
  db.exec(`CREATE TABLE IF NOT EXISTS integration_idem(
      integration_device_id  INTEGER NOT NULL,
      idem_key               TEXT NOT NULL,
      ts                     INTEGER NOT NULL,
      body_hash              TEXT,
      http_status            INTEGER NOT NULL,
      answer                 TEXT,
      PRIMARY KEY(integration_device_id, idem_key)
    );
    CREATE INDEX IF NOT EXISTS idx_integration_idem_ts ON integration_idem(ts);`)
  if (!hadIdem) {
    db.exec(`INSERT OR IGNORE INTO integration_idem(integration_device_id, idem_key, ts, body_hash, http_status, answer)
      SELECT integration_device_id, idem_key, ts, body_hash, http_status, answer FROM integration_writes
      WHERE result = 'ok' AND idem_key IS NOT NULL`)
  }
  // Suspension (src/integration-manage.js): the panic lock suspends every
  // live integration, and only a signed re-confirmation lifts it. While
  // suspended_at is set the token authenticates but every integration call
  // is refused (src/integration-http.js).
  const intCols = db.prepare('PRAGMA table_info(integrations)').all()
  if (!intCols.some((c) => c.name === 'suspended_at')) db.exec('ALTER TABLE integrations ADD COLUMN suspended_at INTEGER')
  if (!intCols.some((c) => c.name === 'suspended_reason')) db.exec('ALTER TABLE integrations ADD COLUMN suspended_reason TEXT')
  widenIntegrationAdminLog(db)
}

// The management audit's CHECKs gained the 'suspend' and 'confirm' actions
// and the 'journal' actor (what the journal does on its own: a panic lock's
// suspension, a reset's revocation). SQLite cannot widen a CHECK, so a table
// from before is rebuilt once, inside addIntegrations' transaction: nothing
// references it, so foreign keys play no part. Its AUTOINCREMENT high-water
// is kept, so an audit row id (a page cursor) is never handed out twice.
// Idempotent: it runs only while the stored definition lacks 'suspend'.
const ADMIN_LOG_ACTION_OLD = "CHECK(action IN ('create','scopes','push_level','caps','rename','rotate','revoke','remove','adopt'))"
const ADMIN_LOG_ACTION_NEW = "CHECK(action IN ('create','scopes','push_level','caps','rename','rotate','revoke','remove','adopt','suspend','confirm'))"
const ADMIN_LOG_ACTOR_OLD = "CHECK(actor IN ('client','admin_cli'))"
const ADMIN_LOG_ACTOR_NEW = "CHECK(actor IN ('client','admin_cli','journal'))"
function widenIntegrationAdminLog(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='integration_admin_log'").get()
  if (!row || row.sql.includes("'suspend'")) return false
  if (!row.sql.includes(ADMIN_LOG_ACTION_OLD) || !row.sql.includes(ADMIN_LOG_ACTOR_OLD)) throw new Error('integration_admin_log: unexpected CHECK, cannot widen')
  const ddl = row.sql
    .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?integration_admin_log/i, 'CREATE TABLE integration_admin_log_new')
    .replace(ADMIN_LOG_ACTION_OLD, ADMIN_LOG_ACTION_NEW)
    .replace(ADMIN_LOG_ACTOR_OLD, ADMIN_LOG_ACTOR_NEW)
  if (!ddl.startsWith('CREATE TABLE integration_admin_log_new')) throw new Error('integration_admin_log: cannot rewrite the table definition')
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='integration_admin_log'").safeIntegers().get()?.seq ?? null
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='integration_admin_log' AND sql IS NOT NULL").all().map((r) => r.sql)
  db.exec(ddl)
  db.exec(`INSERT INTO integration_admin_log_new SELECT * FROM integration_admin_log;
    DROP TABLE integration_admin_log;
    ALTER TABLE integration_admin_log_new RENAME TO integration_admin_log;`)
  for (const sql of indexes) db.exec(sql)
  db.prepare("DELETE FROM sqlite_sequence WHERE name='integration_admin_log'").run()
  if (seq != null) db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES('integration_admin_log', ?)").run(seq)
  return true
}

// Rollback is safe with MATRON_PEOPLE_CHAT off. Once chats exist, roll
// back only to a build that recognises kind='chat' in person_rooms.
// One link owns both logs. The view projects the caller's side without
// storing a second state machine.
export function migratePersonRoomsForChat(db) {
  const foreignKeys = db.pragma('foreign_keys', { simple: true })
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      const has = (table, name) => db.pragma(`table_info(${table})`).some((c) => c.name === name)
      if (!has('conversations', 'chat_kind')) db.exec('ALTER TABLE conversations ADD COLUMN chat_kind TEXT')
      if (!has('fed_rooms', 'kind')) db.exec("ALTER TABLE fed_rooms ADD COLUMN kind TEXT NOT NULL DEFAULT 'room'")
      for (const col of ['hidden_at', 'invite_sent_at', 'first_seq', 'crossed_seq', 'gap_seq', 'undelivered_at', 'received_seq', 'roster_seq', 'remote_roster_seq', 'backfill_at', 'mutual_retry_at', 'mutual_attempts']) {
        if (!has('fed_rooms', col)) db.exec(`ALTER TABLE fed_rooms ADD COLUMN ${col} INTEGER`)
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_fed_chat_live ON fed_rooms(user_id,contact_id)
          WHERE kind='chat' AND state IN ('awaiting_guest','joined');
        CREATE INDEX IF NOT EXISTS idx_fed_chat_due ON fed_rooms(invite_sent_at) WHERE kind='chat' AND state='awaiting_guest';
        CREATE INDEX IF NOT EXISTS idx_fed_chat_user ON fed_rooms(user_id,updated_at) WHERE kind='chat';
        CREATE INDEX IF NOT EXISTS idx_fed_chat_mutual ON fed_rooms(mutual_retry_at)
          WHERE kind='chat' AND state='awaiting_guest' AND mutual_retry_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_fed_chat_gap ON fed_rooms(id) WHERE kind='chat' AND gap_seq IS NOT NULL;
        CREATE TABLE IF NOT EXISTS fed_chat_closed(
          contact_id TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(contact_id,ref)
        );
      `)
      if (!has('contacts', 'fed_chat_closed_floor')) db.exec('ALTER TABLE contacts ADD COLUMN fed_chat_closed_floor INTEGER')
      if (!has('fed_chat_closed', 'closed_at')) {
        db.exec('ALTER TABLE fed_chat_closed ADD COLUMN closed_at INTEGER')
        const now = Date.now()
        db.prepare('UPDATE fed_chat_closed SET closed_at=?').run(now)
        const overflow = db.prepare(`SELECT DISTINCT contact_id FROM (
          SELECT contact_id, ROW_NUMBER() OVER (PARTITION BY contact_id ORDER BY rowid DESC) AS position FROM fed_chat_closed
        ) WHERE position>64`).all()
        for (const { contact_id } of overflow) {
          db.prepare('UPDATE contacts SET fed_chat_closed_floor=? WHERE id=?').run(now + 300000, contact_id)
          db.prepare(`DELETE FROM fed_chat_closed WHERE contact_id=? AND rowid IN (
            SELECT rowid FROM fed_chat_closed WHERE contact_id=? ORDER BY rowid DESC LIMIT -1 OFFSET 64
          )`).run(contact_id, contact_id)
        }
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_fed_chat_closed_at ON fed_chat_closed(closed_at)')
      const rebuild = db.pragma('table_info(person_rooms)').some((c) => c.name === 'owner_device_id' && c.notnull)
      const legacy = has('people_chats', 'id')
      // A dangling reference in an old ordinary room must neither stop the
      // upgrade nor hide a new violation introduced by the copy.
      const refs = () => db.pragma('foreign_key_check(person_rooms)').map((r) => JSON.stringify(r)).sort()
      const before = rebuild || legacy ? refs() : null
      if (rebuild) {
        const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='person_rooms'").get().sql
        const create = sql.replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?person_rooms["`]?\s*\(/i, 'CREATE TABLE person_rooms_chat_new(')
          .replace(/(owner_device_id\s+INTEGER)\s+NOT NULL/i, '$1')
        if (!create.startsWith('CREATE TABLE person_rooms_chat_new(') || /owner_device_id\s+INTEGER\s+NOT NULL/i.test(create)) throw new Error('unexpected person_rooms schema')
        const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='person_rooms' AND type IN ('index','trigger') AND sql IS NOT NULL").all()
        db.exec(create)
        const columns = db.pragma('table_info(person_rooms)').map((c) => '"' + c.name.replaceAll('"', '""') + '"')
        db.exec(`INSERT INTO person_rooms_chat_new(rowid, ${columns.join(',')}) SELECT rowid, * FROM person_rooms`)
        db.exec('DROP TABLE person_rooms')
        // External views and triggers still refer to the final name.
        const legacyAlter = db.pragma('legacy_alter_table', { simple: true })
        try {
          db.pragma('legacy_alter_table = ON')
          db.exec('ALTER TABLE person_rooms_chat_new RENAME TO person_rooms')
        } finally {
          db.pragma(`legacy_alter_table = ${legacyAlter}`)
        }
        for (const row of objects) db.exec(row.sql)
      }
      for (const col of ['hidden_at', 'invite_sent_at', 'first_seq', 'owner_crossed_seq', 'guest_crossed_seq', 'owner_gap_seq', 'guest_gap_seq']) {
        if (!has('person_rooms', col)) db.exec(`ALTER TABLE person_rooms ADD COLUMN ${col} INTEGER`)
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_pair ON person_rooms(min(owner_user_id,guest_user_id),max(owner_user_id,guest_user_id))
          WHERE kind='chat' AND state IN ('awaiting_guest','joined');
        CREATE INDEX IF NOT EXISTS idx_chat_invite ON person_rooms(id)
          WHERE kind='chat' AND state='awaiting_guest' AND invite_sent_at IS NOT NULL AND guest_room_id IS NULL;
        CREATE INDEX IF NOT EXISTS idx_chat_unfiled ON person_rooms(id)
          WHERE kind='chat' AND state='awaiting_guest' AND guest_room_id IS NOT NULL AND guest_item_id IS NULL AND hidden_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_chat_gap ON person_rooms(id) WHERE kind='chat' AND state='joined' AND (owner_gap_seq IS NOT NULL OR guest_gap_seq IS NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_chat_owner ON person_rooms(owner_user_id, updated_at) WHERE kind='chat';
        CREATE INDEX IF NOT EXISTS idx_chat_guest ON person_rooms(guest_user_id, updated_at) WHERE kind='chat';
        CREATE INDEX IF NOT EXISTS idx_chat_expiry ON person_rooms(invite_sent_at) WHERE kind='chat' AND state='awaiting_guest';
        CREATE INDEX IF NOT EXISTS idx_chat_open_item ON items(user_id,id) WHERE state='open' AND consent='people_chat';
        CREATE INDEX IF NOT EXISTS idx_chat_item ON person_rooms(guest_user_id,guest_item_id) WHERE kind='chat' AND guest_item_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS chat_agents(
          link_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
          source TEXT NOT NULL DEFAULT 'dedicated' CHECK(source IN ('dedicated','copy')),
          ordinal INTEGER NOT NULL DEFAULT 1 CHECK(ordinal > 0),
          agent_ref TEXT NOT NULL, remote INTEGER NOT NULL DEFAULT 0,
          device_id INTEGER, agent_convo_id TEXT,
          mode TEXT NOT NULL DEFAULT 'quiet', listen_from_seq INTEGER, call_seq INTEGER, call_until INTEGER,
          turn_seq INTEGER NOT NULL DEFAULT 0, calls_hour INTEGER NOT NULL DEFAULT 0, reports_hour INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','active','removed')),
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY(link_id,agent_ref)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_agents_local_source ON chat_agents(link_id,user_id,source)
          WHERE remote=0 AND state<>'removed';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_agents_local_ordinal ON chat_agents(link_id,user_id,ordinal) WHERE remote=0;
        CREATE INDEX IF NOT EXISTS idx_chat_agents_device ON chat_agents(device_id) WHERE device_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_chat_agents_convo ON chat_agents(agent_convo_id) WHERE agent_convo_id IS NOT NULL;
      `)
      // Older journals reserved numbers for local rows only. Keep the
      // earliest row at each number and use free slots for collisions,
      // including removed agents, before installing the remote constraint.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_chat_agents_remote_ordinal'").get()) {
        const duplicates = db.prepare(`SELECT rowid, link_id, user_id FROM (
          SELECT rowid, link_id, user_id, ROW_NUMBER() OVER (
            PARTITION BY link_id,user_id,ordinal ORDER BY created_at,rowid
          ) AS position FROM chat_agents WHERE remote=1
        ) WHERE position>1 ORDER BY rowid`).all()
        for (const r of duplicates) {
          const used = new Set(db.prepare('SELECT ordinal FROM chat_agents WHERE link_id=? AND user_id=? AND remote=1').pluck().all(r.link_id, r.user_id))
          let n = 1
          while (used.has(n)) n++
          db.prepare('UPDATE chat_agents SET ordinal=? WHERE rowid=?').run(n, r.rowid)
        }
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_agents_remote_ordinal ON chat_agents(link_id,user_id,ordinal) WHERE remote=1;
        CREATE TEMP VIEW IF NOT EXISTS chat_sides AS
          ${chatSide('owner','guest','starter')}
          UNION ALL ${chatSide('guest','owner','invitee')} AND guest_room_id IS NOT NULL
          UNION ALL SELECT id, ref, CASE role WHEN 'owner' THEN 'starter' ELSE 'invitee' END,
            user_id, NULL, room_id, NULL, peer_name,
            CASE state WHEN 'joined' THEN 'open' WHEN 'awaiting_guest' THEN
              CASE WHEN role='guest' THEN 'invited' WHEN undelivered_at IS NOT NULL THEN 'not_delivered' ELSE 'waiting' END
              ELSE 'ended' END,
            ended_by, CASE WHEN state IN ('left','withdrawn','expired') THEN updated_at END,
            created_at, COALESCE(hidden_at,updated_at), invite_sent_at, first_seq, item_id, hidden_at,
            COALESCE(crossed_seq,0), gap_seq, contact_id
          FROM fed_rooms WHERE kind='chat' AND room_id IS NOT NULL;
      `)
      for (const column of [
        'started_at INTEGER', 'pending_seq INTEGER', 'posts_in_call INTEGER NOT NULL DEFAULT 0',
        'break_until INTEGER', 'call_start_seq INTEGER', 'capability_wait_until INTEGER', 'turn_seq_at_ask INTEGER', 'posted_ask_seq INTEGER', 'tagged_ask_seq INTEGER', 'runtime TEXT',
      ]) {
        if (!has('chat_agents', column.split(' ')[0])) db.exec('ALTER TABLE chat_agents ADD COLUMN ' + column)
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS chat_agent_usage(
          link_id TEXT NOT NULL, agent_ref TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_usage ON chat_agent_usage(link_id,agent_ref,kind,at);
        CREATE INDEX IF NOT EXISTS idx_chat_capability_wait ON chat_agents(capability_wait_until)
          WHERE capability_wait_until IS NOT NULL AND state='active';
        CREATE INDEX IF NOT EXISTS idx_chat_timeout ON chat_agents(call_until) WHERE call_until IS NOT NULL;
        CREATE TABLE IF NOT EXISTS chat_agent_departures(
          device_id INTEGER NOT NULL, link_id TEXT NOT NULL, agent_ref TEXT NOT NULL, agent_convo_id TEXT,
          PRIMARY KEY(device_id,link_id,agent_ref)
        );
        CREATE INDEX IF NOT EXISTS idx_chat_agent_idle ON chat_agents(user_id)
          WHERE state='idle' AND remote=0 AND source='dedicated';
        CREATE TABLE IF NOT EXISTS chat_agent_deliveries(
          link_id TEXT NOT NULL, agent_ref TEXT NOT NULL, ask_seq INTEGER NOT NULL,
          PRIMARY KEY(link_id,agent_ref,ask_seq),
          FOREIGN KEY(link_id,agent_ref) REFERENCES chat_agents(link_id,agent_ref) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS chat_agent_settled(
          link_id TEXT NOT NULL, agent_ref TEXT NOT NULL, ask_seq INTEGER NOT NULL,
          PRIMARY KEY(link_id,agent_ref,ask_seq),
          FOREIGN KEY(link_id,agent_ref) REFERENCES chat_agents(link_id,agent_ref) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS chat_agent_card_receipts(
          link_id TEXT NOT NULL, agent_ref TEXT NOT NULL, op TEXT NOT NULL,
          idem TEXT NOT NULL, result TEXT NOT NULL,
          PRIMARY KEY(link_id,agent_ref,op,idem)
        );
      `)
      if (!has('chat_agent_card_receipts', 'ask_seq')) migrateChatNoticeReceipts(db)
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_notice_ask
        ON chat_agent_card_receipts(link_id,agent_ref,ask_seq)
        WHERE op='foreign_notice' AND ask_seq IS NOT NULL`)
      // An older room handler could have answered a chat as a session.
      const invalid = db.prepare(`UPDATE person_rooms SET state='expired', ended_by='expired', owner_gap_seq=NULL, guest_gap_seq=NULL
        WHERE kind='chat' AND state IN ('awaiting_owner','starting','invited','declined','refused')
        RETURNING id,guest_user_id AS user_id,guest_room_id AS convo_id,guest_item_id AS item_id`).all()
      // Room DELETE recorded the actor with a session-specific suffix.
      const terminal = db.prepare(`UPDATE person_rooms SET ended_by=CASE ended_by
          WHEN 'owner_user' THEN 'owner' WHEN 'guest_user' THEN 'guest' END
        WHERE kind='chat' AND state IN ('left','withdrawn','expired') AND ended_by IN ('owner_user','guest_user')
        RETURNING id,guest_user_id AS user_id,guest_room_id AS convo_id,guest_item_id AS item_id`).all()
      for (const r of [...invalid, ...terminal]) {
        db.prepare("UPDATE chat_agents SET state='removed' WHERE link_id=? AND remote=0").run(r.id)
        if (r.item_id) refileChatInvite(db, r, r.id, false)
        appendChatMeta(db, r.id)
      }
      if (legacy) movePeopleChats(db)
      // Earlier activity lines could leave a cached unread count.
      if (has('conversations', 'system')) {
        db.prepare('UPDATE conversations SET unread_count=0 WHERE system GLOB ? AND unread_count>0')
          .run(PEOPLE_CHAT_AGENT_SYSTEM_PREFIX + '*')
      }
      if (before && JSON.stringify(refs()) !== JSON.stringify(before)) throw new Error('person_rooms: references changed')
    }).immediate()
  } finally {
    db.pragma(`foreign_keys = ${foreignKeys}`)
  }
}

function migrateChatNoticeReceipts(db) {
  db.exec('ALTER TABLE chat_agent_card_receipts ADD COLUMN ask_seq INTEGER')
  const active = db.prepare(`SELECT a.*, h.convo_id FROM chat_agents a
    JOIN chat_sides h ON h.id=a.link_id AND h.user_id=a.user_id
    WHERE a.remote=0 AND a.state='active' AND a.call_until IS NOT NULL AND a.call_seq IS NOT NULL`).all()
  const receipts = db.prepare(`SELECT r.rowid, e.seq FROM chat_agent_card_receipts r JOIN events e
    ON +e.user_id=@user_id AND e.convo_id=@convo_id AND e.type='item'
    AND json_extract(e.payload,'$.action')='created'
    AND json_extract(e.payload,'$.item_id')=json_extract(r.result,'$.item_id')
    WHERE r.link_id=@link_id AND r.agent_ref=@agent_ref AND r.op='foreign_notice' AND e.seq>@after
    ORDER BY e.seq`)
  for (const a of active) {
    const notices = receipts.all({ ...a, after: Math.max(a.call_start_seq ?? a.call_seq, a.turn_seq) })
    if (!notices.length) continue
    // Legacy receipts never identified the ask. A single-ask call is unambiguous.
    if (a.call_seq === a.call_start_seq) {
      db.prepare('UPDATE chat_agent_card_receipts SET ask_seq=? WHERE rowid=?').run(a.call_seq, notices[0].rowid)
    }
    // A legacy delivery could be notice-only. Preserve the known latest post.
    db.prepare(`DELETE FROM chat_agent_deliveries WHERE link_id=? AND agent_ref=?
      AND ask_seq<? AND ask_seq IS NOT ?`).run(a.link_id, a.agent_ref, notices.at(-1).seq, a.posted_ask_seq)
  }
}

function chatSide(side, peer, role) {
  return `SELECT p.id, p.id AS ref, '${role}' AS role, ${side}_user_id AS user_id, ${peer}_user_id AS peer_user_id,
    ${side}_room_id AS convo_id, ${peer}_room_id AS peer_convo_id, u.name AS peer_name,
    CASE p.state WHEN 'joined' THEN 'open' WHEN 'awaiting_guest' THEN
      CASE WHEN '${role}'='invitee' THEN 'invited' WHEN invite_sent_at IS NULL THEN 'not_delivered' ELSE 'waiting' END
      ELSE 'ended' END AS state,
    CASE WHEN ended_by='${side}' THEN 'me' WHEN ended_by LIKE '${side}:%' THEN substr(ended_by,7)
      WHEN ended_by LIKE '${peer}%' THEN 'peer' ELSE ended_by END AS ended_by,
    CASE WHEN p.state IN ('left','withdrawn','expired') THEN p.updated_at END AS ended_at,
    p.created_at, CASE WHEN '${role}'='invitee' AND p.state='awaiting_guest'
      THEN COALESCE(hidden_at,p.updated_at) ELSE p.updated_at END AS updated_at,
    invite_sent_at, first_seq, ${side}_item_id AS item_id,
    CASE WHEN '${role}'='invitee' THEN hidden_at END AS hidden_at,
    COALESCE(${side}_crossed_seq,0) AS crossed_seq, ${side}_gap_seq AS undelivered_seq,
    CASE WHEN '${role}'='starter' THEN owner_contact_id ELSE
      (SELECT id FROM contacts WHERE user_id=guest_user_id AND peer_user_id=owner_user_id AND peer_journal IS NULL) END AS contact_id
    FROM person_rooms p JOIN users u ON u.id=p.${peer}_user_id WHERE p.kind='chat'`
}

function reconcileOldChats(db) {
  const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('people_chats','people_chat_agents')").all().map((r) => r.name))
  if (['idx_people_chats_live_pair', 'idx_people_chats_twin', 'idx_people_chat_agents_local'].every((n) => have.has(n))) return
  const now = Date.now()
  const drop = (row) => {
    // Out of every set: ended, its ref its own, its open item closed and
    // its agent rows (and their mirrors on the twin) gone.
    db.prepare("UPDATE people_chats SET state='ended', ended_by=COALESCE(ended_by,'expired'), ended_at=COALESCE(ended_at,?), ref=?, updated_at=? WHERE id=?")
      .run(now, `dup:${row.id}`, now, row.id)
    if (row.item_id) db.prepare("UPDATE items SET state='closed', resolution='cancelled', closed_at=?, updated_at=? WHERE id=? AND state='open'").run(now, now, row.item_id)
    for (const a of db.prepare('SELECT agent_ref FROM people_chat_agents WHERE chat_id=? AND remote=0').all(row.id)) {
      db.prepare('DELETE FROM people_chat_agents WHERE agent_ref=?').run(`r:${a.agent_ref}`)
    }
    db.prepare('DELETE FROM people_chat_agents WHERE chat_id=?').run(row.id)
  }
  // An open half (an invite already accepted) wins over any pending one,
  // then any live one over an ended one, then the newest.
  const newestFirst = "ORDER BY state='open' DESC, created_at DESC, rowid DESC"
  for (const g of db.prepare('SELECT user_id, ref FROM people_chats GROUP BY user_id, ref HAVING COUNT(*) > 1').all()) {
    const rows = db.prepare(`SELECT * FROM people_chats WHERE user_id=? AND ref=? ORDER BY state='open' DESC, state<>'ended' DESC, created_at DESC, rowid DESC`).all(g.user_id, g.ref)
    for (const r of rows.slice(1)) drop(r)
    // The other half's link follows the survivor.
    db.prepare('UPDATE people_chats SET peer_convo_id=? WHERE user_id=? AND ref=? AND id<>?').run(rows[0].convo_id, rows[0].peer_user_id, g.ref, rows[0].id)
  }
  const live = "peer_host IS NULL AND state IN ('invited','waiting','not_delivered','open')"
  for (const g of db.prepare(`SELECT user_id, peer_user_id FROM people_chats WHERE ${live} GROUP BY user_id, peer_user_id HAVING COUNT(*) > 1`).all()) {
    const rows = db.prepare(`SELECT * FROM people_chats WHERE user_id=? AND peer_user_id=? AND ${live} ${newestFirst}`).all(g.user_id, g.peer_user_id)
    for (const r of rows.slice(1)) drop(r)
  }
  for (const g of db.prepare('SELECT chat_id FROM people_chat_agents WHERE remote=0 GROUP BY chat_id HAVING COUNT(*) > 1').all()) {
    const rows = db.prepare('SELECT agent_ref FROM people_chat_agents WHERE chat_id=? AND remote=0 ORDER BY created_at, rowid').all(g.chat_id)
    for (const a of rows.slice(1)) {
      db.prepare('DELETE FROM people_chat_agents WHERE agent_ref IN (?, ?)').run(a.agent_ref, `r:${a.agent_ref}`)
    }
  }
}

// Append only after both rosters and the replacement card are in place.
// An orphan can have lost its conversation as well as its peer.
function appendChatMeta(db, id) {
  const halves = db.prepare(`SELECT h.* FROM chat_sides h JOIN conversations c
    ON c.id=h.convo_id AND c.owner_user_id=h.user_id WHERE h.id=?`).all(id)
  for (const half of halves) append(db, chatMetaEvent(db, half))
}

function movePeopleChats(db) {
  reconcileOldChats(db)
  const rows = db.prepare("SELECT * FROM people_chats ORDER BY state='open' DESC, created_at DESC").all()
  const guests = new Map(rows.filter((h) => h.role === 'invitee').map((h) => [h.ref, h]))
  const used = new Set()
  const insert = db.prepare(`INSERT INTO person_rooms(id,kind,owner_user_id,guest_user_id,owner_room_id,guest_room_id,
    owner_contact_id,state,ended_by,created_at,updated_at,invite_sent_at,hidden_at,first_seq,
    owner_crossed_seq,guest_crossed_seq,owner_gap_seq,guest_gap_seq,mission_id)
    VALUES(?,'chat',?,?,?,?,(SELECT id FROM contacts WHERE id=?),?,?,?,?,?,?,?,?,?,?,?,?)`)
  // A rollback can leave a second invite in the old tables, in either direction.
  const live = db.prepare(`SELECT 1 FROM person_rooms WHERE kind='chat' AND state IN ('awaiting_guest','joined')
    AND min(owner_user_id,guest_user_id)=min(?,?) AND max(owner_user_id,guest_user_id)=max(?,?)`)
  function move(a, b) {
    const id = newId('pr')
    const duplicate = b && live.get(a.user_id, b.user_id, a.user_id, b.user_id)
    const paired = b && !duplicate && a.state !== 'ended' && b.state !== 'ended'
    const state = paired && a.state === 'open' && b.state === 'open' ? 'joined'
      : paired && a.state === 'waiting' && b.state === 'invited' ? 'awaiting_guest'
      : !b || duplicate || a.ended_by === 'expired' || b.ended_by === 'expired' ? 'expired'
      : a.state === 'open' || a.crossed_seq || b?.crossed_seq ? 'left' : 'withdrawn'
    const ended = state !== 'joined' && state !== 'awaiting_guest'
    const by = (h, side) => {
      if (!h?.ended_by || h.ended_by === 'peer') return null
      if (h.ended_by === 'me') return side
      return h.ended_by === 'expired' ? 'expired' : `${side}:${h.ended_by}`
    }
    // While an invite is pending, only the invitee can see when they hid it.
    const updated = state === 'awaiting_guest' ? a.updated_at : Math.max(a.updated_at, b?.updated_at ?? 0)
    insert.run(id, a.user_id, b?.user_id ?? a.peer_user_id ?? a.user_id, a.convo_id, b?.convo_id ?? null,
      a.contact_id, state, ended ? by(a, 'owner') ?? by(b, 'guest') ?? 'expired' : null,
      a.created_at, ended ? a.ended_at ?? b?.ended_at ?? (a.state !== 'ended' ? Date.now() : updated) : updated,
      a.invite_sent_at ?? (state === 'awaiting_guest' ? a.created_at : null), b?.hidden_at ?? null, a.first_seq,
      a.crossed_seq, b?.crossed_seq ?? 0, ended ? null : a.undelivered_seq, ended ? null : b?.undelivered_seq ?? null, a.mission_id)
    for (const h of [a, b].filter(Boolean)) {
      used.add(h.id)
      const peer = h === a ? b : a
      if (peer && h.undelivered_seq != null) {
        const old = `pc:${h.ref}:${h.role}:`
        db.prepare('UPDATE events SET idem_key=? || substr(idem_key,?) WHERE user_id=? AND convo_id=? AND substr(idem_key,1,?)=?')
          .run(`pc:${id}:${h.role}:`, old.length + 1, peer.user_id, peer.convo_id, old.length, old)
      }
      db.prepare('UPDATE conversations SET system=? WHERE id=? AND owner_user_id=?').run('people_chat:' + id, h.convo_id, h.user_id)
      db.prepare('UPDATE conversations SET system=? WHERE owner_user_id=? AND system=?').run('people_chat_agent:' + id, h.user_id, 'people_chat_agent:' + h.id)
      db.prepare(`INSERT INTO chat_agents(link_id,user_id,agent_ref,device_id,agent_convo_id,mode,listen_from_seq,call_seq,call_until,
          turn_seq,calls_hour,reports_hour,state,created_at,updated_at)
        SELECT ?,?,agent_ref,device_id,agent_convo_id,mode,listen_from_seq,call_seq,call_until,turn_seq,calls_hour,reports_hour,
          CASE WHEN ? THEN 'removed' ELSE state END,created_at,updated_at FROM people_chat_agents WHERE chat_id=? AND remote=0`)
        .run(id, h.user_id, +ended, h.id)
      if (h.item_id) refileChatInvite(db, h, id, h === b && state === 'awaiting_guest' && b.hidden_at == null)
    }
    appendChatMeta(db, id)
  }
  for (const a of rows) {
    if (a.role !== 'starter') continue
    const b = guests.get(a.ref)
    move(a, b && !used.has(b.id) && b.user_id === a.peer_user_id && b.peer_user_id === a.user_id ? b : null)
  }
  for (const h of rows) if (!used.has(h.id)) move(h, null)
  db.exec('DROP TABLE people_chat_agents')
  db.exec('DROP TABLE people_chats')
}

// Keep the original, already sanitised card. Its consent URL and filing
// key both need the new link id. Clients replay these markers on reconnect.
function refileChatInvite(db, old, id, pending) {
  const userId = old.user_id
  const consent = 'people_chat'
  const card = db.prepare("SELECT * FROM items WHERE user_id=? AND id=? AND state='open' AND consent='people_chat'").get(userId, old.item_id)
  if (!card) return
  const mark = (item, action, comment) => append(db, {
    userId, convoId: old.convo_id, sender: 'journal', type: ITEM_EVENT_TYPE,
    payload: consentMarkerPayload(item, action, 'agent', comment),
  })
  const closed = closeItem(db, { userId, itemId: card.id, author: 'agent', deviceId: 0, resolution: 'cancelled', comment: 'The chat link changed.' })
  mark(closed.item, 'closed', closed.comment)
  if (!pending) return
  const { item } = createItem(db, {
    userId, kind: 'question', consent, title: card.title, body: card.body, labels: JSON.parse(card.labels), actions: JSON.parse(card.actions),
    links: [{ url: `matron://consent/people_chat/${id}`, title: 'People chat' }], idemKey: `people_chat:${id}:invite`,
    awaiting: 'user', position: 'top', originConvoId: old.convo_id, originDeviceId: 0, createdBy: 'agent',
  })
  db.prepare('UPDATE person_rooms SET guest_item_id=? WHERE id=?').run(item.id, id)
  mark(item, 'created')
}
