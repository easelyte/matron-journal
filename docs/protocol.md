# Protocol reference (v1)

This document is the operational reference for what the server implements
today. Golden wire-protocol fixtures under `test/fixtures/conformance/` are
the machine-checkable version of this page.

## HTTP endpoints

- `POST /login {username, password, device_name, platform?}` -> `{token, device_id, user_id}`.
  `platform` says where the client is signing in from: one of `web`, `ios`,
  `macos`, `android`, `windows`, `linux`. It is optional, and anything else
  is stored as none. The journal keeps it with the device, shows it in
  `GET /devices` (`platform`, `null` for none and for every agent) and never
  changes it afterwards: with two-factor it is the one sent with the
  password, whatever the code step says. It is the device's own word, enough
  to tell a browser session from an app and nothing more; see *Approval
  keys (step-up)* → *Key kinds*.
  Brute-force protection: 5 attempts/min per IP (429 `rate_limited`), plus per-username
  lockout after 5 consecutive failures — 30s doubling per failure up to 1h, cleared by
  a successful login (429 `locked_out` with `retry_after` seconds + `Retry-After` header).
  A user with two-factor on (or any user, when it is required) gets no token here: see
  "Two-factor sign-in" below for the 401 `two_factor_required` /
  `two_factor_enrolment_required` answer and the code step.
- `GET /snapshot` (Bearer) -> `{conversations, agents, seq}`. Each conversation row
  carries `parent_convo_id` (`null` for a normal conversation; set for a
  subagent child — see "Child conversations") and `agent_device_id` (the
  agent box that manages it; `null` for legacy rows created before ownership
  was recorded), `agent_device_name` (the last known name of its owning
  agent device in the same account, or `null` when unknown; retained after
  device deletion and updated on device rename), and `kind` (`"channel"`
  for script-posted conversations,
  otherwise `null`; see `convo_upsert`). A **room** — a conversation that has or ever had a
  `convo_agents` row (any state) or a spawn naming it as its room (an
  agent-chat room, see "Agent chat") — additionally carries
  `participants`: the recorded owner plus every joined participant's device
  id, deduped and ascending — one box chip per id, client-side. A room with
  nobody joined (still pending, or dissolved) carries just `[owner]`, the
  same value its dissolve `convo_meta` carried: clients keep a stored value
  when a key is absent, so a room always sends it and a client that missed
  the dissolve frame is corrected by its next snapshot. The key is omitted
  for every non-room conversation, so the wire is unchanged for solo
  sessions. For an ordinary agent, rows involving a private device neither
  count as members nor make a conversation a room, so a room only a private
  box was ever in reads as a plain conversation.
  Every room row also carries
  `participant_convos: [string]` — the room's participant **conversation**
  ids, so a client can show a room under its participants' missions. It is
  the deduped union of two halves, owner side first, each in journal
  order (row creation; a member's own session before a spawn child) — so
  the owner's sessions lead. **Owner side**: the session an owner invite
  was sent from (its `initiator_convo_id`), recorded once that invite is
  **accepted**, and each `started` spawn's parent `from_convo_id` — kept
  for as long as the room has any joined row, because the owner stays in
  `participants` until it dissolves the room. A re-invite of a member who
  left does not take an accepted owner session away, and the re-invite's
  own source session only joins the list if it is accepted. Dissolving the
  room forgets them: a room repopulated later lists only the sessions its
  new memberships bring. **Member side**: an invited member's
  `target_convo_id`, a joiner's own `initiator_convo_id` (an `agent_join`
  that named one), and a spawn's `child_convo_id` — each only while that
  member's row is joined (for a spawn child, the very membership the spawn
  created: a leave and re-invite of the device, even one that lands before
  the target's `start` reply, does not bind the old child session to the
  new membership). So a member that leaves drops its own session exactly
  as it drops out of `participants`, and the owner's sessions go only when
  the owner dissolves the room. The journal learns an owner's session only
  from an accepted invite it sent or a spawn, so a room built purely from
  joins lists the joiners' sessions alone. For an ordinary agent the same
  privacy sieve applies: a row whose participant device is private, and any id a
  private device owns, are dropped — judged by the conversation's
  **current** owner when its row exists (a session handed to a private
  device after the invite is dropped too), else by the device that
  recorded it (a spawn child whose conversation has not landed yet). `[]`
  when the room's sessions are unknown (a pre-3.5 invite that named none)
  or nobody is joined (pending or dissolved); present on exactly the rows that carry `participants`.
  Every row also carries `mission_id` — the conversation's **current**
  mission, or `null` — its number `mission_num` (the same number `/roster`
  sends, so a client can link to it), and `mission_count`, the number of
  missions it was ever linked to (active and ended; the header's "+n" is `mission_count − 1`).
  For an ordinary agent all three are sieved: a private-origin mission reads as
  `mission_id: null` and `mission_num: null` and is not counted (see
  *Missions & milestones → Visibility*). `/snapshot` is the source for
  `mission_num`; a client keeps it current from the `mission` marker the
  journal already appends on join, leave and switch (it carries `mission_id`
  and `num`). A mission retitle (`convo_meta`) does not carry it.
  Every row also carries `auto_title` — the title the bridge last sent,
  which `title` replaces with the mission's name while the session is on a
  mission (see *Mission-named conversations*); `null` on the journal's own
  rows.
  `agents` is `[{device_id, name, tag_char, avatar, private?}]` for the caller's
  `kind='agent'` devices — the id→name table a client needs to render which
  box owns a conversation, so no second round-trip is required. It obeys the
  same privacy predicate as the conversation list: an ordinary (non-private)
  agent caller never sees private boxes. Client devices are absent by
  design — they are not boxes. `private: true` marks a private box (absent
  otherwise), so an app can say that a mission started there is kept out of a
  shared project. Every agent caller — private
  or not — gets `snippet` omitted from every row (it can carry `tool_output`
  text, a credential surface); an ordinary (non-private) agent additionally
  has private-owned conversations excluded entirely — see "Device privacy"
  below. Conversations use the same ordering as `/roster`:
  `COALESCE(last_ts, created_at) DESC, id DESC`. Status, metadata and
  read-marker events do not move idle conversations ahead of newer messages.
- `GET /convo/:id/messages?before_seq&limit` (Bearer) -> `{events}`. `limit`
  is clamped to 1..200 (400 on non-integer/NaN/<1); `before_seq`, when given,
  must be an integer (400 otherwise). Owner-only; missing or not-owned are
  indistinguishable, both 404 `{error:'not_found'}` (never 403). For an
  **agent** token specifically, "owner" is narrower than plain user-scoped
  ownership: the same `authorizeAgentWrite` rule every other agent write
  path uses (the conversation's recorded owner device, a `joined`
  participant, or a legacy NULL-owner conversation) — a foreign convo of the
  same user's OTHER agent device is 404, same shape as a missing/not-owned
  one, never 403. This is the spec's "agents get roster metadata only, no
  cross-agent transcript reads in v1" rule enforced on the one HTTP read
  path that used to be only user-scoped; it's also exactly what a future
  `agent_chat_read` needs ("allowed for joined agents"). Client tokens are
  unaffected — still plain user-scoped ownership.
- `GET /convo/:id/messages?around_seq&limit` — a second paging mode on the
  same endpoint, mutually exclusive with `before_seq`: supplying both is
  400 `{error:'bad_request'}`. `around_seq` must be an integer when given
  (400 otherwise); `limit` uses the same 1..200 clamp as `before_seq`.
  Returns up to `limit` events centered on the anchor: `floor(limit/2)`
  strictly before `around_seq`, the remainder from `around_seq` up (so the
  anchor row itself is included when it exists) — either end of the
  conversation just yields a shorter window, never an error. This mode
  carries its own, separate agent-authorization story from the
  `before_seq`/default gate described above — see "Journal search" below
  for the full two-regime explanation. On another user's conversation that
  passes *Shared visibility*, `around_seq` reads return the prose window
  (`text`, `diff`), `limit` clamped to 30, logged as `journal: shared
  context read …`; `before_seq` paging on it stays 404.
- `GET /convo/:id/requests?before_seq&limit` returns
  `{requests:[{seq,ts,text}]}`, newest first. Only the owner's client Bearer
  token can read their current Coordinator conversation. Pass the last
  returned `seq` as the exclusive `before_seq` cursor for the next page.
  `limit` defaults to 50 and is capped at 200 per page. Invalid cursor or
  limit values return 400. Rows are the caller's own text, images and files
  with a displayable summary. The summary uses the trimmed message body or
  attachment caption, a voice note's transcription (within the next 50
  events and before the next own message) or `Voice note`, or the attachment's
  filename. Item fallback mirrors are omitted.
- `GET /convo/:id/requests/:seq/answers` uses the same client and owner gate
  and returns `{answers:[{seq,ts,text}]}`, oldest first. `seq` must be a
  positive integer identifying a row eligible for the request list. The
  server scans up to the next 4,000 events in the conversation and returns
  up to 20 agent text replies. For tagged replies, a `payload.turn_causes`
  entry with `kind: 'user_message'` and `ref: '<convo>:<seq>'` must name the
  request. Untagged replies count until the next own message or non-queue
  notice. Tagged matches can still count after that boundary. Notices, item
  fallback mirrors, voice transcription mirrors and blank replies are omitted.
  Both routes return 403 for agent tokens and 404 for a missing, foreign, or
  non-Coordinator conversation. An ineligible or missing answer anchor also
  returns 404.
- `GET /search?q=&limit=&convo_id=&exclude_subagents=` (Bearer, any
  authenticated device — client or agent) -> `{hits: [{convo_id, title,
  seq, ts, sender, snippet, live, mission_num, why}]}`. Full-text search
  over the prose the journal has indexed (see "Journal search" below for
  what is indexed and why). `q` is required, must be non-empty after
  trimming, and is capped at 256 chars (400 `{error:'bad_request'}`
  otherwise); every whitespace-separated term is double-quoted before it
  reaches FTS5's `MATCH` parser (embedded quotes escaped by doubling) and
  the terms are ANDed together — an implicit-AND query over literal terms,
  so raw FTS5 syntax a human might type (an unbalanced quote, a bare `*`,
  a stray `NEAR`) can never throw; a query with zero terms, or one that
  still fails to parse, is 400 `{error:'bad_request'}`, never a 500 with
  SQLite internals in it. `limit` defaults to 20, clamped to 50 (400 on
  non-integer/NaN/<1, same convention as `/convo/:id/messages`).
  Searches wait their turn in a queue: when it is full, or the search
  could not be run, the answer is 503 `{error:'search_busy'}` or
  `{error:'search_unavailable'}` with `Retry-After`. An agent gets 409
  `{error:'visibility_changed'}` when a device became private or stopped being
  it, or a conversation moved to or from a private device, while the search
  ran, and can ask again.
  `convo_id`, when given, narrows to one conversation; an id belonging to
  another user (or a nonexistent one) yields the same empty result set
  the user-scoping already guarantees for a genuinely-unmatched query —
  there is no separate existence check, so this is not an oracle for
  "does this convo_id exist." For 2–8 whitespace-separated query terms,
  adjacent, in-order prose matches rank first. Within each tier, results
  are ranked by `sm.is_diff` (a
  `diff` hit ranks below every prose hit matching the same terms — a code
  change is rarely what "why did we do this" means), then FTS5 `bm25()`
  (best match first), ties broken by `ts DESC`; `snippet` is the FTS5
  `snippet()` excerpt with matched terms wrapped in `**`...`**` (markdown
  bold — agents and the apps both render markdown); `live` is `true` when
  the hit's conversation has `session_state = 'running'`, a hint to talk
  to the working agent (`GET /roster` / `agent_chat_start`) rather than
  only read its transcript. `mission_num` is the number of the hit's
  conversation's current mission (same pointer `mode=chats` reports, see
  below), sieved the same way for an ordinary agent caller, or `null` when
  it isn't on one. `why` is `'exact'` for the adjacent prose tier (the same value the tracker tiers report for a phrase match),
  `'words'` for other hits matching every query term, or `'some_words'`
  for the fallback described next. Clients should treat an unknown `why`
  as a plain match. Fewer than 5 combined `'exact'` and `'words'` hits,
  with `q` carrying 2+ terms, runs the same query again matching ANY term
  (still FTS-quoted, same ordering, same
  privacy and subagent filters) for up to the remaining `limit`, excluding
  seqs already returned, and tags those `'some_words'` — ranked search
  never goes from a handful of exact hits to nothing just because no
  single message happened to contain every word. This fallback is skipped
  entirely for a **literal** query — quoted, carrying a digit, an id-like
  token, or a single word, the exact rule `GET /search/all` uses
  (`parseQuery` in `src/search-query.js`, shared rather than
  re-implemented): someone who quoted their query or typed an id wanted an
  exact match, not loose noise, so a literal query that falls short of 5
  `'words'` hits simply returns fewer than 5 hits rather than padding them
  out. Scoped to the caller's own user (`search_messages.user_id`)
  regardless of device kind — open to both agents (the feature's primary
  audience) and clients; an ordinary (non-private) agent caller
  additionally has hits from private-owned conversations excluded — see
  "Device privacy" below.
  `exclude_subagents=1`/`=0` drops/keeps hits in subagent child
  conversations (`conversations.parent_convo_id` set); in `chats` and
  `recent` mode it defaults to off (the apps pass it explicitly), for
  every caller. In `ranked` mode it defaults to **on** for every agent
  caller, private agents included — subagent transcripts are most of the
  index and rarely what "why did we do this" is asking about, for any
  agent hunting old work — and off for a client; pass it explicitly to
  override either default.
  `mode` selects the result shape (400 on anything else):
  - `ranked` (default): the list above.
  - `chats` and `recent` are the apps' modes (matron-apple, 2026-10-02)
    and match under the **typed rule** rather than stems: a message
    matches when it contains every typed word as typed; only the last
    word, when `q` does not end in whitespace, also matches as the start
    of a longer word (`"time" "cris"*`), so as-you-type results hold
    between keystrokes and a trailing space finishes the word. These run
    against `search_fts_plain`, an unstemmed (`unicode61`) mirror of the
    same content table (db.js): on the porter index a finished "run"
    finds "running" and a prefix `runn*` finds nothing, because the
    stored token is "run". Case and diacritics still fold. `typedQuery()`
    in `src/search.js` is the one parser. A database from before the
    mirror existed gets it rebuilt once at open (seconds).
  - `mode=chats` -> `{chats: [{convo_id, title, parent_convo_id,
    parent_title, mission_num, count, exact, live, top: {seq, ts, sender,
    excerpt}}]}`: one row per conversation, at most `limit` (clamped to
    50). Conversations holding the query as an exact phrase (`exact:
    true`) come first, then those containing every word; newest first
    (highest seq) within each. Each tier groups only its own newest
    2,000 matching messages across the journal (`CHAT_SCAN_CAP`), so a
    common word answers as fast as a rare one: a conversation whose
    matches are all older than that is left out of that tier (an older
    exact-phrase match can still be listed, since the exact tier has its
    own window), and `count` is the conversation's matches among the
    newest 2,000 all-terms matches, or among its own newest 2,000 when it
    is listed only through the exact tier. Every match counts for any
    query with fewer than 2,000 in all. "Newest" is index order, which
    follows message order for everything indexed live. `top` the previewed one — the newest exact match when
    there is one, else the newest match — and `excerpt` up to ~1 KB of
    its body around the first literal occurrence (the phrase if present,
    else the earliest word; the head of the body when neither is found
    literally), `…`-marked where cut. Highlighting is the client's.
    `mission_num` is the number of the conversation's current mission
    (`conversations.mission_id`, the same pointer `POST
    /missions/:id/join` maintains), or `null` when it isn't on one.
    `convo_id` is ignored in this mode.
  - `mode=recent` -> `{hits: [{convo_id, seq, ts, sender, mission_num}]}`:
    flat, newest first, no body or snippet — find-in-chat's match list,
    which the app steps through by seq while already showing the
    messages. `mission_num` is the same sieved mission pointer as above.
    With `convo_id` the clamp is 500 rather than 50, so a conversation's
    whole match list fits.
- `GET /search/all?q=&limit=&kinds=&chats=&semantic=` (Bearer, any
  authenticated device — client or agent) -> `{results, chats?,
  semantic}`. Unified tracker search (spec 2026-10-12): one tiered,
  cross-kind lookup over missions, items, memories and projects, instead
  of listing each separately and intersecting by eye. `q` and `limit`
  follow the exact same rules as `GET /search` above (required, trimmed
  non-empty, capped at 256 chars; `limit` defaults to 20, clamped to 50;
  both 400 `{error:'bad_request'}` on violation). `kinds` is a
  comma-separated subset of `mission`, `item`, `memory`, `project` (400
  on anything else); omitted or empty means all four. Tracker word matches
  run in the search process. If its queue is full or it cannot run the
  search, the response is 503 with `search_busy` or `search_unavailable`
  and `Retry-After`, as for `GET /search`.

  Results are rolled up to the entity a person is actually looking for —
  a hit on a milestone or a status line is reported as its mission, a hit
  on a comment as its item, a hit on a mission's own auto-created project
  as that mission — and tiered strict-to-loose, each result carrying the
  first (best) tier it was found in as `why`, in this order:
  0. `number` — the query is nothing but a tracker number, with or
     without a leading `#` (`412`, `#412`), and the caller's own item,
     mission, milestone or project carries that number. At most one
     result, always first; rows that only mention the number follow in
     the tiers below. A milestone is reported as its mission (`field:
     'milestone'`); a project is reported as itself even when it is a
     mission's auto-created twin, since its own number was asked for.
     Clients must treat an unknown `why` as a plain match.
  1. `exact` — every query term together, in order, as a phrase.
  2. `words` — every query term present, any order, over an unstemmed index.
  3. `stemmed` — every query term present, any order, over a stemmed index
     (so "exporting" matches a doc that only says "export").
  4. `similar` — meaning-based, from a local embedding model (below);
     only tried when `semantic=0` was not passed, `semantic` is
     `'ready'`, and the strict tiers found fewer than `limit` results.
  5. `some_words` — any query term present, ignoring common English function
     words unless every term is one; only tried when the stricter
     word-match tiers (`exact`, `words`, `stemmed`) together found fewer
     than five results, measured before `similar` adds anything.

  `similar` sits below every strict word match (`exact`, `words`,
  `stemmed`) but above the any-word fallback (`some_words`): a result the
  stricter tiers already found outranks a meaning-based guess, but a
  meaning-based guess outranks an unrelated any-word match.

  A **literal query** — a single word, a quoted phrase, or any token
  containing a digit or otherwise looking like an id — never reaches the
  `some_words` or `similar` tiers: a short, exact-looking query is
  answered literally or not at all, never padded out with loosely-related
  guesses.

  `results` is `[{kind, id, num, name, title, state, updated_at,
  mission_num, why, field, snippet, score?}]`, best match first, capped
  at `limit`; `score` (the embedding's cosine similarity, 0-1) is present
  only on a `similar` hit. `chats` is present unless `chats=0` is passed
  or the chat query fails, in which case it is left out and the tracker
  `results` still answer. It is the same typed-match conversation
  grouping `GET /search`'s `mode=chats` returns (see "Journal search" below), over the same `q`,
  capped at `min(limit, 10)`, with subagent conversations excluded.

  `semantic` is `'off'`, `'indexing'` or `'ready'`. `'off'` means the
  similar tier was skipped this request — because `semantic=0` was
  passed, `MATRON_SEMANTIC_SEARCH=off` is set, the optional local
  embedding package isn't installed, or the model failed to load — and
  the request still answers 200 with the lexical tiers only; a disabled
  or failed model is never a 500 or a failed boot. `'indexing'` means a
  model has loaded but the first full vector index pass hasn't finished
  yet; that pass is journal-wide, over every user's tracker docs, so it
  reports `'indexing'` to every user until it ends. Results are
  lexical-only meanwhile. `'ready'`
  means that first pass has finished. Once `'ready'`, the similar tier
  runs over whatever is already indexed, even while a later periodic
  sweep (picking up new or edited docs) is in flight — `semantic` does
  not flicker back to `'indexing'` for that ongoing, incremental work.
  After the first pass one more case reports `'indexing'`: the caller's
  vectors were not in memory (a restart, or no search for a while) and did
  not finish loading within 3 seconds. That response is lexical-only, the
  load goes on, and a later search gets the similar tier.
  `MATRON_SEMANTIC_MODEL_DIR`, when set, names a directory of pre-seeded
  model files so the model loads from disk only, never over the network;
  left unset, the model is downloaded once on first boot and cached in
  `<db dir>/models` (the directory holding `MATRON_DB`).

  The same 409 `{error:'visibility_changed'}` as `GET /search`.

  Same privacy statement as `GET /search`: scoped to the caller's own
  user, open to both device kinds; an ordinary (non-private) agent caller
  additionally has private-owned results excluded, exactly as `GET
  /search` does (see "Device privacy" below) — and, independently, a
  consent card's tracker mirror (a pending spawn or chat ask) is hidden
  from every agent caller, private ones included, the same as `GET
  /items` hides it.
- `POST /media` (Bearer, client or agent) -> raw request body streamed to disk;
  `{media_id, size, content_type, sha256, width?, height?}`. Content-Type header captured
  (default `application/octet-stream`). For an `image/*` upload the journal
  reads the displayed pixel size from the file's own header (PNG, JPEG with
  EXIF orientation, GIF, WebP, HEIC/HEIF with `irot`) and answers it as
  `width`/`height`; absent when it isn't an image it can size. 400 `{error:'empty'}` on a zero-byte
  body; 413 `{error:'too_large'}` over `MATRON_MEDIA_MAX_BYTES` (default 100 MB, 100000000 bytes);
  413 `{error:'quota_exceeded'}` when the user's total blob bytes would exceed
  `MATRON_MEDIA_USER_QUOTA_BYTES` (default 2 GiB) — checked up front (rejected
  before the body streams) when already at the ceiling, and precisely after the
  size is known otherwise (the just-written file is deleted on rejection).
  Storage root: `MATRON_MEDIA_DIR` env or `<dirname of the db file>/media`,
  sharded `<root>/<id[0:2]>/<id>`.
  When the journal has a cloud transcriber (below), a **user's** `audio/*`
  upload is also sent for transcription at once, and so is a user's
  `video/*` upload, for its audio track; the response then carries
  `transcript_status:'pending'`. Read the words with
  `GET /media/:id/transcript`.
- `GET /media/:id/transcript[?wait=N]` (Bearer) -> `{status, transcript?,
  segments?}`, the upload-time transcript of a voice note or a video's
  audio track. `status` is `'none'` (never transcribed here: no cloud
  transcriber, neither audio nor video, a video this transcriber cannot
  time, an agent's upload, or the backlog was full at upload),
  `'pending'`, `'done'` (with `transcript`) or `'failed'`. A `done` video also
  carries `segments`, `[{start_ms, text}]` in the order spoken (`start_ms` a non-negative
  integer, `text` non-empty), so a caller can line the words up with the
  video's frames; a voice note never has the key, and a video's may be `[]`
  (treat it as no narration). `wait` (seconds, capped at 30) holds a
  `pending` answer until the job settles, so a caller asks once instead of
  polling. Same read rule and same 404 for missing/not-yours as
  `GET /media/:id`. A GET never starts a job. A bridge that gets a chat
  voice note asks this first; on `none` or `failed` it may ask the journal
  to try again (`POST`, below) before falling back to its own whisper, and
  a 404 means an older journal without the route.
- `POST /media/:id/transcript[?wait=N]` (Bearer, client or agent) -> the
  GET's answer, after asking the journal to (re)transcribe the blob. A blob
  whose status is `none` or `failed` is queued again and answers
  `{status:'pending'}` (with `wait`, as on the GET, the answer is held until
  the job settles; the bridge sends `wait=0` by default). One already
  `pending` answers `pending` and starts no second job; one already `done`
  answers its words (and `segments`) and nothing re-runs. When the backlog
  is full, or the journal is shutting down, the answer is 200
  `{status:'none', reason:'busy'}` and the row is untouched: try again
  later. `reason:'busy'` tells a busy journal apart from one that cannot
  transcribe the blob at all (no cloud transcriber, or a video and a
  transcriber without timed segments), which answers the row as it stands
  (`none`, or `failed`) with no `reason`; a bridge that does not know
  `reason` reads the busy answer as a plain `none`. 400
  `{error:'not_transcribable'}` for a blob that is neither `audio/*` nor
  `video/*`. The **owner's** blobs only, through any of their devices (the
  bridge asks with its agent token): a colleague who may read the words
  under *Shared visibility* may not spend the owner's backlog, and gets the
  same 404 as for a missing blob. The same per-user and overall caps apply
  as at upload; nothing limits how often a `failed` blob is asked again, and
  each ask is another cloud call (and, when that fails, a whisper run), so a
  client asks once or twice, not in a loop. An agent's own audio upload,
  never transcribed at upload, can be asked for this way, and once `done`
  its audio is expired like a voice note's. Item voice notes need no route
  of their own: an attachment is a blob, so a bridge retries the blob and
  PATCHes the words onto the comment as it does today.

  **Cloud transcription** (`src/cloud-transcribe.js`): set
  `MATRON_STT_AZURE_KEY` (or `MATRON_STT_AZURE_KEY_FILE`, a file holding it)
  to an Azure Speech resource key. Requests go to Azure's fast transcription
  API (`/speechtotext/transcriptions:transcribe`, api-version 2025-10-15) at
  `MATRON_STT_AZURE_ENDPOINT` (default
  `https://northeurope.api.cognitive.microsoft.com`) with model
  `MATRON_STT_AZURE_MODEL` (default `MAI-Transcribe-2`; empty = Azure's
  standard model) and locale `MATRON_STT_LOCALE` (default `en`, or `en-GB`
  for the standard model). The audio is converted to 16 kHz mono FLAC with
  `ffmpeg` (must be on `PATH`; `-vn`, so a video decodes to its audio
  track), and the phrase list is the whisper prompt's vocabulary plus the
  user's device names. Up to 4 jobs run at once, and at most 20 per user /
  100 overall may be queued. When whisper is configured too
  (`MATRON_WHISPER_MODEL`, see *Journal-side transcription*), a note whose
  cloud call fails (an HTTP error, the network, a timeout) is tried again
  with whisper on the journal host, **one whisper run at a time** however
  many cloud calls fail together. A job cut short by shutdown never reaches
  whisper (it is re-queued at the next boot, judged by when it was last
  asked for, so a note retried just before a restart survives it; one asked
  for over an hour before, or over the backlog, settles `failed`), nor does
  a file ffmpeg cannot decode (a video with no audio stream), and nor does
  an answer in which the cloud heard no words (whisper on near-silent audio
  tends to invent a phrase); both settle `failed` at once. Video jobs ask
  for timed segments: from Azure's `phrases[]`, or from whisper's timestamps
  (whisper's limit for a video is 10 minutes, against 2 for a note). A
  near-silent clip can come back `done` with one short invented segment; the
  journal stores what it is given, so a consumer that narrates a video
  should ignore a transcript too short to be speech. A cloud transcriber
  also does item voice notes (below), reusing an upload-time transcript
  rather than sending the same audio twice. A chat voice note transcribed
  here has its audio expired like an item's (`MATRON_VOICE_NOTE_TTL_DAYS`
  after `blobs.transcribed_at`): its file events become tombstones carrying
  the `transcript`; a video's file is never expired that way. Without a key
  nothing changes: chat notes stay the bridge's job.
- `GET /media/:id` (Bearer) -> streams the blob with its Content-Type,
  Content-Length and a long-lived `Cache-Control` (ids are immutable random
  handles), plus `X-Content-Type-Options: nosniff` and
  `Content-Disposition: attachment` so an uploader-chosen content-type can never
  render as active content on the API origin. Owner-only, with one exception:
  a colleague under *Shared visibility* may fetch a blob that a prose event in
  a shared conversation, or an attachment on a shared non-consent item, names
  — provided the referencing row's owner owns the blob. Such reads are logged
  (`journal: shared media read blob=… viewer=… device=…`). Missing, not-owned
  and not-shared are indistinguishable, all 404 `{error:'not_found'}`.
  A blob may also disappear later via the quota-pressure reaper: once a user's
  total blob bytes reach `MATRON_MEDIA_REAP_HIGH_PCT` (default 90%) of the
  quota, the retention scheduler deletes, oldest first, their orphan uploads
  older than 24 h and then their oldest `file`/`image` attachment
  blobs, until the footprint is back under `MATRON_MEDIA_REAP_LOW_PCT`
  (default 70%). Item-thread attachments (`item_comments.attachments`) are
  candidates alongside chat ones, ordered by the age of the blob's oldest
  reference; a reaped entry is rewritten in place with every field kept
  (`blob_ref` included) plus `expired: true`, and the item's `updated_at` is
  not bumped. An item-thread image keeps its preview (see
  `GET /media/:id/preview` below): the reaper makes any missing preview
  before deleting the original, and the entry gains `preview_kept: true`.
  A kept preview counts in the owner's quota; when deleting every original
  is not enough, the kept previews go last, oldest first, and their entries
  lose `preview_kept`. An image only chat events name keeps nothing. The
  reaper preserves current Coordinator and box avatars, files of people
  chats, `tool_output` blobs,
  and uploads under 24 h old. When those alone keep the user above the low-water mark the pass
  refuses and logs the floor broken down by kind, deleting nothing. Attachment events
  are found through the `events.blob_ref` column, which agent `publish`
  frames of type `image`/`file` fill from `payload.blob_ref` when no
  top-level `blob_ref` is given (rows from before that fallback are
  repaired at boot). Each reaped event's payload is rewritten in place to a
  tombstone — the original fields (`name`, `size`, `content_type`,
  `caption`) with `blob_ref: null` and `expired: true` — so fresh syncs
  render an "expired" attachment; clients that already hold the event learn
  from the 404 on `GET /media/:id`.
  Separately from quota pressure, an optional scheduled orphan-blob reaper
  deletes unreferenced blobs older than `MATRON_ORPHAN_BLOB_GRACE_HOURS`.
  It checks `events.blob_ref`, `blob_ref` values nested in event payloads, item
  and item-comment attachments, and avatar references in
  `user_settings.coordinator_avatar` and `devices.avatar`.
  It is off unless the grace period is set
  to a positive integer; use a week (168) or more, since a client outbox can
  resend a pending attachment after a long offline spell.
- `GET /media/:id/preview` (Bearer) -> a small copy of an image blob for
  drawing inline: a WebP at most 1024 pixels on its longer side, upright by
  its EXIF orientation, answered with `Content-Type: image/webp` and
  `X-Matron-Preview: downscaled`. Everything else about the answer (the read
  rule, the 404s, the caching and safety headers) is `GET /media/:id`'s.
  When the blob has no preview the route answers the blob itself, with its
  own Content-Type and `X-Matron-Preview: original`: an image already at or
  under 1024 pixels on both sides and 256 KB, an animated GIF or WebP (a
  still would lose its frames), a format the journal does not downscale
  (SVG, HEIC, PDF, …), a file that does not decode, anything that is not an
  `image/*`, an attachment of a mission shared from another journal, and
  every blob when the journal's `sharp` package is missing or will not load. So
  a client can always ask for the preview of an image and draw whatever
  comes back; a 404 means what it means on `GET /media/:id`, or an older
  journal without the route, and a client then fetches the blob itself.
  The journal makes the preview in the background straight after an image
  upload, and on demand when it is asked for and missing (an image uploaded
  before the route existed). A preview is a cache of its blob: it has no
  row, counts against no quota, and the retention pass deletes it once its
  blob is gone. Files: `<media root>/previews/<id[0:2]>/<id>.webp`.
  The exception is a preview the media reaper kept for an item thread (an
  entry with `expired: true, preview_kept: true`): the route still answers
  it, `downscaled`, under the same read rule, while `GET /media/:id` is a
  404 because the original is gone. A client draws it inline and has no
  larger copy to open.
- `GET /help` (Bearer, any authenticated device) -> `text/markdown`. A
  hand-maintained digest of this API surface (`src/help.js`), aimed at agent
  callers that arrive with a token and no repo checkout — it names the
  search/read/media endpoints, their params, and where the full spec lives.
  Behind auth like the rest of the device surface: it describes the API, and
  the unauthenticated internet doesn't need a map of it. Kept in sync with
  this document by hand; update both when endpoints change.
- `POST /push/register` (Bearer, client devices only — agents get 403
  `{error:'forbidden'}`): `{apns_token, environment}` with `environment` in
  `{'sandbox','prod'}` registers a device for push; `{apns_token: null}`
  unregisters. 400 `{error:'bad_request'}` on a bad `environment` or a
  missing/non-string `apns_token` (unless it's `null`). Response `{ok:true}`.
  Optional `push_key`: the device's public key for sealed notification
  content (*Sealed notification content*, under *Push notifications*): 32 raw
  X25519 bytes as unpadded base64url (43 characters); anything else is 400
  `{error:'bad_request'}`. Each registration replaces the key, so one without
  `push_key` (or with `null`) ends content for that device, and unregistering
  drops it with the token. A push still waiting to be sent (a coalesced one)
  is dropped if the device has registered another token, or none, since it
  was built: it never goes to a token the device has given up.
  Which events push is decided by the user's synced notification settings
  and the device's own level (`GET`/`PUT /notify`). By default, for a user
  with a Coordinator, no session's finished turn pushes, the Coordinator's
  included: what needs the user arrives as a tracker item awaiting them, and
  that pushes. The `coordinator_done` switch turns the Coordinator's turns
  back on.
- `POST /push/fcm/register` (Bearer, client devices only — agents get 403
  `{error:'forbidden'}`): `{token, push_key}` registers an Android device's
  Firebase Cloud Messaging token; `{token: null}` unregisters, even when FCM
  is off. `token` is a string of 16 to 4096 characters from
  `A-Z a-z 0-9 _ : . -`, otherwise 400 `{error:'bad_request'}`. `push_key` is
  optional and as for `/push/register`. A token is held by one device at a
  time: registering it takes it from any other. When the journal has no FCM
  key, registering is 404 `{error:'fcm_disabled'}`. Response `{ok:true}`.
  See *Android push (FCM)* under *Push notifications*.
- `POST /password` (Bearer, client devices only — agents get 403
  `{error:'forbidden'}`): `{old_password, new_password}`. `old_password` is
  always verified against the real argon2 hash (no shortcuts); a wrong one
  is 401 `{error:'bad_password'}`. `new_password` must be a string of at
  least 8 characters, otherwise 400 `{error:'weak_password'}`; a
  missing/non-string `old_password` is 400 `{error:'bad_request'}`.
  Optional `sign_out_others` (boolean; anything else is 400
  `{error:'bad_request'}`). A wrong `old_password` counts against the
  username's sign-in lockout (`/login`), and while it is locked every
  attempt, a right one included, is 429 `{error:'locked_out', retry_after}`
  with a `Retry-After` header. On success the user's hash is rotated to a
  fresh argon2id hash and the response is `{ok:true, signed_out}`. With
  `sign_out_others: true` every OTHER client device of the user is revoked
  (as `POST /devices/:id/revoke`) and `signed_out` is how many; agent
  devices are never touched, since a bridge never held the password. It
  also revokes every integration of the account, and the response adds
  `integrations_revoked` (*Managing integrations*, "Resets revoke").
  Without it `signed_out` is 0 and **existing device tokens stay valid** —
  the change only affects the credential used to mint new ones via
  `/login`. The device that made the request always stays signed in, and
  any two-factor sign-in ticket still pending for the user is dropped.
  Checks for one user run one at a time, so parallel guesses can't outrun
  the lockout. The write is a compare-and-swap on the verified hash: if
  another device changed the password first the request is 401
  `{error:'bad_password'}`, and if that change signed this device out it is
  401 `{error:'unauthenticated'}`.
- `GET /metrics` (Bearer, any valid device — client or agent, no admin
  concept in v1) -> JSON: `{user: {head_seq, devices: [{device_id, kind,
  cursor, lag, last_seen_at}]}, sockets_connected, journal_row_count,
  db_file_size_bytes, push: {sent, failed, pruned, by_reason}}`. The `user`
  section is scoped to the caller's own user only — never another user's
  devices or username; the rest are global aggregates (bare numbers/
  counters, safe for any authenticated caller). `push` mirrors the push
  pipeline's in-memory counters (all zero when push is disabled).
  `matron-admin status` prints the DB-derived subset of the same numbers
  (per-user head seq, per-device kind/cursor/lag/last_seen_at, total events,
  DB file size) directly from the SQLite file — connected-socket count and
  APNs counters only exist in a running server's memory, so those are
  `/metrics`-only. `user.devices` additionally omits private devices for a
  filtered (ordinary, non-private) agent caller — same one-caller-rule
  predicate as `/roster`/`/search`; see "Device privacy" below. A client or
  a private agent caller sees every device, unchanged.
  `summarise: {enabled, model, requests, outcomes, input_tokens,
  output_tokens, cache_read_tokens, cache_write_tokens, devices: [{device_id,
  requests, outcomes, input_tokens, ...}]}` is `POST /summarise`'s usage
  since the journal started: the totals are global, `devices` lists only the
  caller's own user's devices (private ones dropped for a filtered caller, as
  above). `outcomes` counts `ok`, `rate_limited`, `busy`, `not_allowed`
  and `upstream_failed`. All zero, `enabled:false`, without a key.
- `POST /summarise` (Bearer, agent devices only — a client gets 403
  `{error:'forbidden'}`) `{system?: string, prompt: string}` -> `{text,
  model, usage: {inputTokens, outputTokens, cacheReadTokens,
  cacheWriteTokens}}`. A bridge's conversation titles and rolling summaries,
  written with the journal's own model key so no developer box needs one.
  One call to the Anthropic Messages API (`max_tokens` 1024, thinking off,
  `system` sent as one cached text block); the completion must end with
  `stop_reason:'end_turn'` and have text (or one Codex run, below, when
  `MATRON_SUMMARY_PROVIDER=codex`). `system` is capped at 16 KiB and
  `prompt` at 256 KiB (UTF-8 bytes; over is 413 `{error:'too_large'}`);
  `prompt` missing or empty, or either not a string, is 400. Answers 503
  `{error:'summariser_unavailable'}` with no key configured or when the
  calling device's user is not allowed (`MATRON_SUMMARY_USERS`, below), 429
  `{error:'rate_limited'}` with `Retry-After` (seconds) once the calling
  device has made `MATRON_SUMMARY_DEVICE_HOURLY` (default 120) calls in the
  last hour or `MATRON_SUMMARY_CONCURRENCY` (default 8) calls are already in
  flight journal-wide, and 502 `{error:'upstream_failed'}` for any upstream
  error, a 30 s timeout or an unusable completion. Only a call that goes
  upstream is charged to the device's hourly budget (failures included); a
  `busy` refusal at the concurrency cap is not. Nothing is stored; the
  prompt, the completion and upstream error bodies are never logged. One
  line is logged for each call that goes upstream (device id, outcome,
  upstream status on failure, token counts) and for each
  `MATRON_SUMMARY_USERS` refusal; `rate_limited` and `busy` refusals are
  counted in `GET /metrics` only.

  **Configuration** (`src/summarise.js`): `MATRON_SUMMARY_ANTHROPIC_KEY`, or
  `MATRON_SUMMARY_ANTHROPIC_KEY_FILE` (a file holding it, so the key need not
  sit in the service's environment; a file that is set but unreadable is
  logged at boot and leaves the route at 503). `MATRON_SUMMARY_MODEL`
  (default `claude-haiku-5-5`). `MATRON_SUMMARY_USERS`: a comma-separated
  list of journal user names (`users.name`, the name signed in with —
  matched exactly) whose agent devices may use the key; whitespace around
  a name and empty entries are ignored. Unset, or empty after that, allows
  every user, so a single-operator install needs nothing. An agent device of
  an unlisted user gets 503 `{error:'summariser_unavailable'}` (not 403, so
  a bridge backs off as it does when there is no key); the call is counted
  as `not_allowed` against the device and logged, and never goes upstream.

  **Codex provider** (`src/summarise-codex.js`, off unless set):
  `MATRON_SUMMARY_PROVIDER=codex` writes the completions with the Codex CLI
  and its ChatGPT login instead of an Anthropic key (`anthropic`, the
  default, or unset or blank is the above; case and surrounding space are
  ignored; any other value is logged at boot and leaves the route at 503). `MATRON_SUMMARY_CODEX_BIN` (default `codex` on
  `PATH`), `MATRON_SUMMARY_CODEX_MODEL` (default: Codex's own; the response's
  `model` is then `codex`) and `MATRON_SUMMARY_CODEX_HOME`: the Codex home
  holding the login (default `CODEX_HOME`, else `~/.codex` of the service
  user); the service user must be able to read and write it, as Codex
  refreshes its login there. The binary must be found and `codex login
  status` succeed at boot, else that is logged and the route answers 503.
  Each call is one `codex exec` with low reasoning effort and the prompt on
  stdin (`system`, then a blank line, then `prompt`): every Codex tool (shell,
  file, image, browser, apps, plugins, web search) disabled, a read-only
  sandbox, user config and rules ignored, nothing persisted, in a fresh empty
  temp directory that is also its `HOME`, with only `PATH` and `CODEX_HOME`
  from the journal's environment. Its process group is killed at the 30 s
  timeout; a non-zero exit, a timeout or no message text is 502. Codex's
  stderr is discarded. `usage` is Codex's own count from the run
  (`cached_input_tokens` as `cacheReadTokens`, the rest of the input as
  `inputTokens`; zeros if it reports none); on a ChatGPT login it is
  subscription usage, not billed tokens. Caps, budget, concurrency, metrics
  and log lines are those above.
- `GET /devices` (Bearer, client devices only — agents get 403
  `{error:'forbidden'}`) -> `{devices: [{device_id, kind, name, created_at,
  cursor, lag, last_seen_at, protected, locked, platform, idle_expired, is_self,
  connected, wakeable?, status?, defaults?, avatar?}]}`. The
  caller's own user's devices only; `is_self` marks the requesting device.
  `protected` (boolean), `locked` (`{on, until, lockdown_until}` as the
  box's bridge last reported it, or `null`) and
  `idle_expired` (boolean) are on every device: see *Approval keys
  (step-up)* → *Protected boxes*, *Locked boxes* and *Client-token idle
  expiry*. `last_seen_at` is written at most once an hour.
  `status` (agent devices, omitted until the box has reported) is the box's
  last capacity report — `{reported_at, activity?, limits?, disk?,
  account?, vitals?, logins?}`, see "Box status" under the spawn section — so a client sees a
  box's usage and allowances without ever having talked to it, and while it
  is asleep; `reported_at` says how old the numbers are.
  `defaults` (agent devices only, always present for them) is the box's
  stored defaults for new sessions, `{agent, model, effort}`, each null
  when unset — see *Box defaults*.
  `avatar` is the box's media ID or `null`, present on agent devices
  (see *Box avatars*).
  Overlaps `/metrics`'
  `user.devices` deliberately — metrics is observability (agents may read
  it, no `name`), this is the management roster. `connected` is whether the
  device has a live WebSocket right now — the "can I start a session on
  this agent" signal; `last_seen_at` stays the offline story.
  `wakeable: true` marks an agent box that is not connected but asleep
  rather than gone, by the same rule as `GET /roster`'s flag: omitted when
  connected, on a client device, when the journal has no wake command, or
  for a box the wake command would refuse.
- `GET /roster` (Bearer, any authenticated device — client or agent) ->
  `{agents, conversations}`. Each agent carries `connected` (live socket
  now) and, when not connected and the journal has a wake command,
  `wakeable: true` — asleep, not gone: a message, invite or spawn aimed at
  it starts the box (see "Wake-before-spawn"; never set for a name the wake
  command would refuse, nor for a box it has already refused) — and its last `status` report when it has one (same
  shape as `GET /devices`'s `status`, see "Box status" under the spawn
  section). Targeting surface for agent chat rooms (spec:
  2026-08-06 agent-to-agent chat design, Phase 2) — unlike `GET /devices`
  (management, client devices only) this is deliberately open to agent
  tokens too, and deliberately narrower. `agents`:
  `[{device_id, name, created_at, last_seen_at, connected, defaults, avatar}]` — this user's
  `kind='agent'` devices only (never client devices; no `cursor`/`lag`);
  `connected` is the same live-WebSocket check `/devices`
  uses; `defaults` is the box's stored `{agent, model, effort}` as on
  `GET /devices` (see *Box defaults*). `avatar` also follows `GET /devices`.
  `conversations`:
  `[{id, title, session_state, last_seq, summary, agent_device_id,
  agent_kind, kind, created_at, last_ts, mission_num, status?}]` — top-level conversations only
  (`parent_convo_id IS NULL`; children are silenced sub-chats, never invite/
  chat targets), ordered by `COALESCE(last_ts, created_at) DESC, id DESC`:
  newest last message first, falling back to `created_at` when there are no
  message events, then immutable id descending for ties. `last_seq` still
  advances on non-message events and does not determine list order.
  `last_ts` is the newest message event's timestamp (`null` when there are
  no message events), same derivation as `/snapshot`; `status` is the
  session's persisted header
  `{reported_at, model?, context?, stall?, limits?}` (see the agent
  `status` op), present only once the session has reported one;
  `mission_num` is the number of the session's current mission, `null`
  when it has none (or, for an ordinary agent, when that mission was born
  on a private box). Scoped to
  the caller's own user like every other read. See "Agent chat rooms" below
  for what a room and `summary` are.
- `POST /pair/start` (unauthenticated; shares /login's per-IP rate limit) ->
  `{pair_code, poll_token, expires_in}`. Pending pairs are in-memory only
  (10-minute TTL, 64 outstanding max — 429 `rate_limited` beyond either);
  a restart forgets them.
- `POST /pair/approve {pair_code, agent_name, tag_char?}` (Bearer, client
  devices only) -> `{status:'approved'}`. Binds the pair to the approving
  caller's user. Exactly once per pair: already-approved is 409
  `{error:'conflict'}`; unknown and expired are indistinguishable 404s.
  Codes are normalized (case/hyphens/spaces) before lookup. `tag_char` is
  optional and goes through the same sieve as `POST /devices/:id/tag` (one
  grapheme kept; empty sieves to null = automatic); a non-string non-null
  value is 400 and leaves the pair pending. The minted device carries it
  from birth — so a box named `dev-b` can show as `b` on every client
  without a follow-up tag call.
- `POST /pair/preview {pair_code}` (Bearer, client devices only) ->
  `{requester_ip, expires_in}` for a pending pair — the approval screen shows
  who is asking before the user approves. `requester_ip` is the IP that
  called `pair/start`; `expires_in` is the pair's remaining TTL in seconds.
  Read-only. Unknown, expired, and already-approved codes are
  indistinguishable 404s; codes are normalized as in approve.
- `POST /pair/claim {poll_token}` (unauthenticated) -> `{status:'pending'}`
  until approval, then exactly once `{status:'approved', token, device_id}`
  — the agent device row is minted at claim, not approve, so an unclaimed
  pair leaves no DB residue. Second claim / unknown / expired: 404.
- `POST /link/start` (Bearer, client devices only) -> `{link_code, expires_in}`.
  Starts a device-link session for QR sign-in (TTL 120s). One active session
  per starter device: a new start replaces the previous one. Store cap 64
  pending -> 429 `{error:'rate_limited'}`.
- `POST /link/claim {link_code, device_name, platform?}` (`platform` as on
  `POST /login`, kept for the device the link creates; unauthenticated; shares
  /login's per-IP rate limit) -> `{status:'claimed', claim_token, expires_in}`.
  First claim wins: already-claimed is 409 `{error:'conflict'}`; unknown and
  expired merge into 404. `device_name` is trimmed, non-empty, max 64 chars.
  A successful claim extends the session TTL to at least 60s remaining.
- `POST /link/poll {claim_token}` (unauthenticated, not rate-limited) ->
  `{status:'pending'}` until the starter acts, then exactly once
  `{status:'approved', token, device_id, user_id, username}` (the `client`
  device is minted at this poll; the session is deleted first) or
  `{status:'denied'}` (observed once, then the session is deleted). Unknown /
  expired / already-observed: 404. `username` is included because link
  claimants never type one.
- `POST /link/status` (Bearer, client devices only; starter device only) ->
  `{status:'waiting', expires_in}` or
  `{status:'claimed', device_name, requester_ip, expires_in}`. 404 when the
  device has no active session (none started, expired, or already resolved).
- `POST /link/approve {link_code}` (Bearer, client devices only; starter
  device only, and the code must match its active session) ->
  `{status:'approved'}`. 409 `{error:'conflict'}` when the session is not in
  the `claimed` state (nothing to approve yet, or already resolved); 404 for
  unknown/expired/other-device.
- `POST /link/deny {link_code}` (Bearer, same binding as approve) ->
  `{status:'denied'}`. 404 for unknown/expired/other-device/already-resolved.
- `POST /tts {text, voice?, format?}` and `GET /tts/voices` (Bearer, client
  devices only) -> speech for voice mode: the audio of a line of text, and
  the voices on offer. See "Text to speech".

## Text to speech

(spec: matron-apple `docs/superpowers/specs/2026-10-03-voice-mode-carplay-design.md`,
section 2; code: `src/cloud-tts.js`, `src/tts-http.js`.)
In voice mode the app speaks an agent's reply. It sends the journal the
line to say and gets audio back; the journal synthesises it with Azure
Speech and keeps the clip for 24 hours.

Both routes are for **client devices only**: an agent token gets 403
`{error:'forbidden'}`, whatever the configuration. On a journal with no
speech key both answer 501 `{error:'tts_unconfigured'}`. An app treats
that, or the 404 of a journal older than these routes, as "use the
on-device voice"; `GET /tts/voices` is the cheap way to ask.

### Routes (Bearer, client devices only)

`POST /tts {text, voice?, format?}` -> 200 with the audio bytes as the
body.

- `text` (required): a string of 1 to 2,000 characters (UTF-16 length, as
  other limits) once control characters are removed and it is trimmed. It
  is spoken as plain text: the journal XML-escapes it into the SSML it
  sends, so markup in it is read out, never obeyed.
- `voice` (optional): an `id` from `GET /tts/voices`. Absent or `null`
  means the journal's default.
- `format` (optional): `mp3` (the default: 24 kHz, 48 kbit/s, mono,
  `Content-Type: audio/mpeg`) or `wav` (16 kHz 16-bit mono PCM,
  `Content-Type: audio/wav`, the form a notification sound needs).
- Response headers: `Content-Type` as above, `Content-Length`, a strong
  `ETag` (the SHA-256 of the bytes, quoted), `Cache-Control: private,
  max-age=86400` and `X-Content-Type-Options: nosniff`. The route does not
  act on `If-None-Match`; the ETag is for the app's own cache.

Errors, each a JSON `{error}`:

| Status | `error` | When |
|---|---|---|
| 400 | `bad_request` | `text` is missing, not a string, empty once cleaned, or over 2,000 characters; `format` is not `mp3` or `wav`; the body is not a JSON object |
| 400 | `unknown_voice` | `voice` is not on the list |
| 403 | `forbidden` | The caller is an agent device |
| 413 | `too_large` | The request body is over 1 MB (the limit on every JSON route) |
| 429 | `tts_budget_exceeded` | The user's daily allowance of characters has gone to Azure. Use the on-device voice until midnight UTC |
| 501 | `tts_unconfigured` | The journal has no speech key, or speech is switched off |
| 502 | `tts_failed` | Azure refused the request, sent no audio, or did not answer within 20 seconds |
| 503 | `tts_busy` | Every slot and the queue are taken; carries `Retry-After: 1`. Use the on-device voice for this line |

`GET /tts/voices` -> `{voices: [{id, name, locale, gender}], default}`.
Today: `{voices: [{id:'en-GB-Harry', name:'Harry', locale:'en-GB',
gender:'male'}, {id:'en-GB-Emily', name:'Emily', locale:'en-GB',
gender:'female'}], default:'en-GB-Harry'}`. `default` is the `id` used when
`voice` is omitted.

### Cache

A clip is stored under the SHA-256 of `voice|model|format|text` (the
cleaned text), so the same line asked for again, by another device or
later by a notification, is answered from disk: no call to Azure and
nothing counted against the budget, even for a user who is over it. Two
requests for the same line at the same moment make one call.

Clips live in `tts-cache/` beside the database file, not in the media
store: they belong to no user, count against no quota and have no `/media`
id. A clip is served for 24 hours from when it was made; an hourly pass,
and one at boot, deletes older files. The directory holds nothing else,
can be deleted at any time and need not be backed up. The key does not
include the user: a second user who asks for exactly the same words gets
the same audio.

### Limits

At most `MATRON_TTS_DAILY_CHARS` characters of `text` per user per UTC day
(default 300,000) go to Azure, counted when a request is sent there: a
failed call still counts, a cache hit never does. The count is held in
memory, so a journal restart starts the day again. Four requests run at
Azure at once across all users; up to 16 more wait their turn, and one
beyond that is refused with 503.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MATRON_TTS_AZURE_KEY` / `MATRON_TTS_AZURE_KEY_FILE` | unset | The Azure Speech key, or a file holding it. With neither set, the transcription key (`MATRON_STT_AZURE_KEY` / `MATRON_STT_AZURE_KEY_FILE`, see `POST /media`) is used. No key at all: speech is off (501) |
| `MATRON_TTS_AZURE_REGION` | `northeurope` | The key's region. Requests go to `https://<region>.tts.speech.microsoft.com/cognitiveservices/v1`. When unset and the transcription key is the one in use, the region is taken from `MATRON_STT_AZURE_ENDPOINT` if that is a regional endpoint (`https://<region>.api.cognitive.microsoft.com`) |
| `MATRON_TTS_MODEL` | `MAI-Voice-2.1-Flash` | The Azure voice name is `<voice id>:<model>`. Empty means the bare voice id |
| `MATRON_TTS_VOICE` | `en-GB-Harry` | The default voice; must be on the list |
| `MATRON_TTS_DAILY_CHARS` | `300000` | Per-user daily budget, in characters |
| `MATRON_TTS_DISABLED` | unset | `1` turns speech off even when a key is present |

### Privacy

The text of the line goes to Azure, the vendor that already receives
voice-note audio. Nothing else about the conversation is sent. The journal
logs each line's length and how long Azure took, never the words.

## Documents

An agent can write a Markdown document in its managed chat or in the chat's
current open mission. The owner can also start one that belongs to no chat.
Its home is fixed at creation. The owner's clients can
list, read and delete documents, including documents in closed missions.
Chat eligibility changes do not affect the owner's access to existing
documents. Chat lists still include the chat's own documents and those of
its current mission, if any. If a home record is removed, its documents
remain accessible to the owner by the same home ID or document ID.
Mission shares, exports, feeds, search and notifications carry no document
content or counts.

All routes use device Bearer auth.

| Caller | Route | Request and response |
|---|---|---|
| Owner client | `GET /docs?convo=ID` or `GET /docs?mission=ID` | `200 {docs:[summary]}` with one selector. A chat list includes its own docs and those of its current mission. |
| Owner client | `GET /docs?scope=mine&cursor=CURSOR` | `200 {docs,next_cursor}` with every document of the owner. See [All documents](#all-documents). |
| Owner client | `GET /docs/:id` | `200` with the summary and `markdown`. |
| Owner client | `DELETE /docs/:id` | Send `{base_version, mutation_key}`. Returns `204` with an empty body. The document can be put back for 30 days. See [Recently deleted](#recently-deleted). |
| Agent | `GET /conversations/:id/docs` | `200 {docs:[summary]}` for the eligible homes of the calling device's managed chat. |
| Agent | `GET /conversations/:id/docs/:doc_id` | `200` with the summary and `markdown`. |
| Agent | `POST /conversations/:id/docs` | Send `{title, markdown, scope?, mutation_key}`. Scope is `"chat"` by default, or `"mission"` for the chat's current open mission. Returns `201 {doc:summary}`. |
| Agent | `PUT /conversations/:id/docs/:doc_id` | Send `{base_version, markdown?, title?, mutation_key}` with at least one of Markdown or title. Omitted fields keep their current values. Returns `200 {doc:summary}`. |

A summary is `{id,title,home:{kind,id},version,updated_at,updated_by,bytes}`.
IDs are opaque, `home.kind` is `"chat"`, `"mission"` or `"none"` (with an
empty `id`), `updated_at` is epoch milliseconds, `updated_by` is `"agent"`, `"user"`, `"recipient"` or
`"recipient_agent"`, and `bytes` is the UTF-8 size
of the stored Markdown. Lists are newest edit first. A document read's
`ETag` is private and must be revalidated. An authorized request with a
matching `If-None-Match` returns `304`.

To list, read, create or edit documents, an agent must name a top-level
session with a recorded `agent_kind` and must be the session's recorded
managing device. A detached spawn with a top-level conversation is eligible
under the same rules as any other managed chat. The Coordinator,
structural child and subagent sessions, system conversations, inbound and integration feeds,
channels, bridge control conversations and agent, person and federated
rooms are ineligible. A mission must belong to the same owner. For an
ordinary agent, private-origin missions are hidden. The same applies to a
doc whose creating chat, last editing chat, or last writer is private. A missing or inaccessible home or
document returns the same `404 {error:"not_found"}` after authentication.

When a document includes recipient text, its summary carries
`outside_text: true`. Owner edits preserve the marker. Agents must
announce `"docs_edit_v1"` in `hello.features` to access these documents
and treat their Markdown as outside text. The journal omits them from
older bridges' lists and returns 404 for attempts to read or edit them.
This restriction applies in either setting of `MATRON_DOC_EDIT`.

Versions start at 1. Changing the title or normalized Markdown increments
the version by one. A no-op keeps the version and timestamp. Edit and delete
compare `base_version` with the head and return
`409 {error:"stale_version", current_version}` on a mismatch. A mutation key
is a string of 1–128 characters scoped to the calling device. Retry the
same operation with the same key and payload to get its original result
after authority is checked again. Using the key for a different request
returns `409 {error:"mutation_key_reused"}`. Deleting a document removes
the saved summaries for earlier mutations. While the
outcome is retained, a repeat delete returns `204`, and retries of earlier
creates or edits return `404`, also after the document was put back.

The Markdown subset includes paragraphs, headings, bold, italics, inline
code, lists, checkboxes, tables, fenced code blocks, quotes and links.
Clients must render raw HTML and images as inert text, including
reference-style images, and must never fetch image URLs. Clients may make
links actionable for `http:`, `https:`, `mailto:` and supported
`matron:` destinations only. The journal serves the source in JSON and
normalizes line endings to LF.

The limits are 48 KiB of normalized Markdown, 120 Unicode characters in a
title, 20 documents per chat or mission and 1,000 per owner. A cap refusal is
`413 {error,limit}`, and an invalid document is
`400 {error:"invalid_document",reason}`. A refusal leaves documents and
their retry outcomes unchanged. Earlier versions are trimmed on write to
the newest 50, 1 MiB of title and Markdown, and 90 days, which count from
when the next version took its place. The newest earlier version is always
kept. When the recipient side wrote the head, the latest owner-side version
is exempt from all three limits. Successful mutation
outcomes are retained for seven days, up to 5,000 per owner, and trimmed on
write.

The journal advertises `features.docs: true` in `hello_ok` to bridges and
clients that include `"docs"` in their `hello.features` array. The owner's
opted-in client can receive
`{kind:"docs",op:"changed",doc_id,version,home,deleted?:true}`. For a deletion
the frame carries the deleted head's version. The frame is live only and
carries only invalidation metadata. Clients refetch open document views
after receiving it and on reconnect. If hello replay yields between
batches, the journal sends the opted-in client one
`{kind:"docs",op:"refresh"}` after live registration to cover changes
that may have committed during replay. The hint carries no document
metadata or content. On receiving it, clients refetch the document lists
and documents they currently show.

### All documents

A client that offers `docs_list_v1` in `hello.features` gets
`hello_ok.features.docs_list_v1: true` from a journal with this list and
with `POST /docs`. Agents get no such list.

`GET /docs?scope=mine` returns up to 50 of the owner's documents, newest
change first. Each is
`{doc_id,title,version,updated_at,last_by,by_name,convo_id,chat_title,mission,project,share}`:

- `last_by` is `you`, `your_agent`, `recipient` or `recipient_agent`, and
  `by_name` is the plain-text label that document versions use.
- `convo_id` is the chat the document came from. A document written behind a
  people chat has that people chat's ID. It is null for a document without a
  chat and when the chat is gone. `chat_title` is that chat's title, or null.
- `mission` is `{num,title}` of the document's own mission or else of the one
  its chat is in now, with the mission's short name as `title` if it has one.
  `project` is `{num,title}` of that mission's project. Either can be null.
- `share` is `{share_id,contact_id,recipient_label,role}` for the live share,
  otherwise null.

`next_cursor` is null on the last page. An invalid cursor returns
`400 {error:"bad_request"}`. Reload on `docs` and `docs_share` frames.

`POST /docs` starts a document without a chat. It follows the rules of an
owner web edit below: both switches, the same clients, private and
`no-store`. Send `{mutation_key,title?,markdown?}`. The title defaults to
“Untitled” and the Markdown to nothing. It returns `201 {doc:summary}` with
`home:{kind:"none",id:""}`. The document can be read, edited, shared,
commented on, restored and deleted like any other. No agent can reach it
through a chat. When it has feedback from Google Docs, the feedback card is
filed in the People conversation, and asking an agent to review that
feedback returns `needs_agent`.

### Recently deleted

A deleted document leaves every list and share at once. The journal keeps its
text and its retained versions for 30 days, at most 200 documents per owner
with the longest deleted going first, and then deletes them for good. Only the
owner's clients can see or restore them. Agents and integrations get
`404 {error:"not_found"}`. A document deleted by a journal from before this
list is not in it.

| Route | Request and response |
|---|---|
| `GET /docs/deleted` | `200 {docs:[{id,title,deleted_at,expires_at,updated_at,home_kind,home_id,convo_id,chat_title,mission,project}]}`, latest deleted first. |
| `POST /docs/deleted/:id/restore` | Send `{mutation_key}`. Returns `200 {doc:summary}`. |
| `GET /docs/:id/deletion` | `200 {google,people,comments,open_suggestions}` for a document that is not deleted. |

`home_kind` and `home_id` are the `kind` and `id` of a summary's `home`.
`convo_id`, `chat_title`, `mission` and `project` are as in
[All documents](#all-documents). `expires_at` is when the document goes, and
no route shows it after that.

Restore brings the document back under the same ID, with its version number,
text, versions and writers, so links to it work again and what was hidden from
an agent stays hidden. Shares, comments and the Google Docs link don't come
back. If the chat it was in is gone, or its mission is gone or closed, the
document has no home, like one started with `POST /docs`. A closed mission that
is hidden from ordinary agents stays its home, so the document stays as private
as it was. A full home or
account returns the usual `413`. The mutation key works as for other document
writes: the same request gets the same answer, and any other restore of a
document that is not in the list returns `404`.

`GET /docs/:id/deletion` is what to tell the person before a delete.
`google` is `"shared"` while a delete would return `409 {error:"stop_first"}`,
because people can open the document in Google Docs or a request to Google is
under way, and `"none"` otherwise. The answer comes from what the journal
has stored. `people` is `[{name}]` for the live share, or empty. `comments`
counts the comments in all shares of the document, ended ones included, and
`open_suggestions` the suggestions in its Google Docs file that were waiting at
the last check.

A client that offers `docs_deleted_v1` in `hello.features` gets
`hello_ok.features.docs_deleted_v1: true` from a journal with these routes, and
`{kind:"docs_deleted",op:"changed"}` when the list changes: after a delete, a
restore or a clean-up. Reload the list on that frame and on reconnect. A delete
and a restore also send the usual `docs` frame.

### Owner web edits

With `MATRON_DOC_EDIT=1` and `MATRON_DOC_SHARE=1`, the owner can send
`PUT /docs/:id` with `{base_version,markdown?,title?,mutation_key,sitting?}` and at
least one of Markdown or title from a client
signed in with platform `web`, or with none (it signed in before clients
named their platform). After authentication, a disabled route
or an inaccessible document returns 404. The response is private and uses
`Cache-Control: no-store`.

The route returns `200 {doc:summary}` and uses the same Markdown limits,
base-version check, and retry rules as an agent save. A changed document
records `updated_by: "user"` and uses the document's origin chat. Opted-in
owner clients receive a `docs` invalidation, and recipients of a live
share receive a `docs_share` invalidation.

### Document versions

Set `MATRON_DOC_EDIT=1` and `MATRON_DOC_SHARE=1` to enable these
owner-client routes. After authentication, disabled or inaccessible
routes return 404. Responses are private and use `Cache-Control: no-store`.

| Route | Request and response |
|---|---|
| `GET /docs/:id/versions` | `{versions:[{version,title,updated_at,updated_by,by_name}]}` with the head and retained versions, newest first. |
| `GET /docs/:id/versions/:version` | Version metadata plus full stored `markdown` and the Boolean fields `outside_text` and `private`. |
| `POST /docs/:id/versions/:version/restore` | Send `{base_version,mutation_key}` and receive `200 {doc:summary}`. |

`by_name` is a plain-text author label. It shows “You” for owner-client
writes and otherwise uses the agent device name or recipient contact name,
with a generic label if that name is unavailable. What the session behind a
people chat wrote has the agent's name, `Claude` or `Codex`. A recipient agent edit
appends `'s agent` to the contact name.

Restore creates a new revision with the selected version's full Markdown,
title and outside-text marker. It uses the same base-version and retry checks
as other document mutations and sends a document invalidation on success.
Restore, owner web edits, and Use on a Google edit all retain the source
version's writing device and editing chat when that version is private.
This keeps a private writer's restriction after another device takes over
the chat. Restoring a private version ends any live share.

A client can save while its user types. It makes a random id each time someone
starts to edit a document and sends it as `sitting` with every save: 8 to 64
letters, digits, hyphens or underscores. Saves of one sitting count as one
version: a save takes the place of a head that the same person saved with the
same id less than 10 minutes before, and the head's text is then not retained.
The version number still goes up with each save, so numbers in the list can be
missing. Such a run ends after 30 minutes, and the next save retains the head.
A save without `sitting` retains the head and is never joined onto, like
agent saves, Restore and Use on a Google edit.

The head is also retained when a save removes more than half of a text longer
than 200 characters, when a text that long falls below nine tenths of the
longest one of its sitting, when that version was sent to Google Docs or is on
its way there, and when an open review of Google feedback was asked for it.
`sitting` is not compared on a retry, and no answer contains it.

A client that offers `docs_join_saves` in `hello.features` gets
`hello_ok.features.docs_join_saves: true` from a journal that does this, when
editing is enabled. For a document shared with the user, the owner's journal
decides: its view has `joins_saves: true`. Without them each save is a version
of its own and `sitting` is refused as an unknown field. A client should then
save when the user leaves the text, so that saving does not push older versions
out of the bounded history.

### Sharing a document

`MATRON_DOC_SHARE=1` enables these client Bearer routes. Responses are private
and `no-store`. `S` means the owner or recipient view path below.

| Route | Request and response |
|---|---|
| `POST /docs/:id/share` | Owner sends `{contact_id,base_version,mutation_key}` after reviewing the head. Returns `201 {share_id,revision:1}`. |
| `DELETE /docs/:id/share/:share` | Owner ends that grant. A retry also returns 204. |
| `GET /docs/:id/sharing?archive=SHARE_ID` | `{title,markdown,version,updated_at,share,thread_share_id,revision,threads,archives}`. Archives list `{share_id,ended_at,revision}` newest first. Select one with `archive`, or view the live or most recent grant. |
| `GET /docs/shared-with-me?cursor=CURSOR` | `{shares,next_cursor,incomplete?}`, up to 50, newest change first. Each summary has `share_id,revision,title,version,updated_at,owner_label`. |
| `GET /docs/shared-with-me/:share` | Current summary, filtered `markdown` and `threads`. Download from this response. |
| `POST S/threads` | `{share_id,mutation_key,base_version,anchor:{quote,occurrence,occurrences},text}`. |
| `POST S/threads/:thread/comments` | `{share_id,mutation_key,text}`. Both POSTs return `201 {thread_id,comment_id,revision}`. |
| `PATCH S/threads/:thread` | `{share_id,state}` with `"open"` or `"resolved"`. |
| `DELETE S/threads/:thread/comments/:comment` | Author sends `{share_id}`. PATCH and DELETE return `200 {thread_id,revision}` and accept an optional `mutation_key`. |
| `GET /docs/share-cards?cursor=CURSOR` | `{cards,next_cursor,incomplete?}`, up to 50. |
| `GET /docs/share-cards/:card` | `{id,share_id,doc_id?,thread_id,title,alert_revision,seen_revision,unread}`. Only the owner sees `doc_id`. A paused share returns 423. |
| `PATCH /docs/share-cards/:card` | `{alert_revision}` marks the local alert seen, even while the owner is offline or paused. Returns 204 or 409 if the locally stored alert has been superseded. |

Threads are `{id,share_id,state,revision,author,created_at,anchor,comments}`.
Comments carry `id,author,mine,text,created_at`, with role `owner` or `recipient`,
epoch milliseconds and plain text or null for a deleted entry. Deleting the last
comment removes the quote. Both clients select on the copy filtered for private
addresses. Highlight the one-based occurrence while the exact rendered match
count still agrees. Render HTML and remote images inertly and use the SVG drawing renderer.

An inaccessible or ended grant returns 404. A stale version, reused key or
conflicting grant returns 409. For a remote contact whose journal lacks the
capability, Share returns `409 peer_unsupported` with “Their journal can't share
documents yet”. If the peer cannot be reached, the route returns `503 peer_unreachable`
with “Their journal can't be reached right now”. The web uses the same
routes and response shapes for both kinds of contact.
Retry share and comment POSTs with the same 1–128-unit key and payload, including
after comment deletion while the grant is live. A locked owner pauses recipient
access with `423 {error:"share_paused"}`. Clear the copy and let the view retry.
Cap refusals return `413 {error,limit}`. Caps are 1,000 incoming shares, 100
threads per share, 30 visible comments per thread, 30 comment writes per person
per minute, 2,000 UTF-16 units per comment, 500 per quote and 192 KiB per thread view.

`GET /items?docs_share=1` exposes generic `consent:"doc_share"` items to clients.
Push uses a generic preview without the document's title. The agent's Docs summary and ETag reflect `shared:true`.

Offer `docs_share_v1` in `hello.features` and check its enablement in `hello_ok`.
The journal sends `{kind:"docs_share",op:"refresh"}` on registration and
`{kind:"docs_share",op:"changed"|"ended",share_id,revision,doc_id?}` live.
Revalidate on open, focus, reconnect and live changes. Keep received text in memory
and ignore superseded answers. Clear on end or 404. Network errors and 5xx can leave
an open copy marked “Not up to date”. Stop, block and contact removal end grants
even with the switch off. Document deletion, privacy changes and a changed
contact key also end access. Only document deletion removes the owner's archived
threads.

When a person shares a document, the recipient gets one card for that share,
listed with the comment cards as
`{id,share_id,kind:"shared",role,owner_label,doc_title,title,alert_revision:1,seen_revision,unread}`.
It has no `thread_id`, and comment cards have no `kind`. Its item is a
`notice` with `consent:"doc_share"` in the People conversation, titled
“NAME shared a document with you”. The notification follows the usual rules
for that conversation and is sent once. `role` and the titles are read with
the card, so later changes update it without filing it again. The card closes
when the recipient opens the document with `GET /docs/shared-with-me/:share`,
when it is marked seen and when the share ends. An agent's read leaves it
open. A document posted in a people chat gets no card, since the message says
it. Shares from before the journal had these cards get none. Its `item`
markers carry `share_card:"shared"`. `title`, `owner_label` and `doc_title`
are another person's words: one line without control characters, to be shown
as plain text, never as Markdown or links.

The received list is answered from what the recipient's journal stored, so it
also works while an owner's journal is down. `last_by` is null when the
owner's journal is too old to say. `incomplete:true` there means that a share
has not been read yet. Paused shares are left out. The journal sends
`docs_share` `refresh` when stored details change. Opening a document still
reads it from the owner's journal. `mission` and `project` are null in this
list: where the owner keeps a document is not sent to the recipient.

Card list pages and the agents' list of shared documents resolve remote
entries within a two-second budget.
Each peer journal handles up to two list reads at a time. Reads in a page share
one checked destination per peer, and queued reads are dropped at the deadline.
`incomplete:true` means a remote entry could not be resolved. Show the
results that arrived and keep the returned cursor, which advances past the
entries attempted on that page. A refresh can pick up the missing entries.
When a peer signs a document rate-limit refusal, the list also includes
`error:"rate_limited"` and a message to try again shortly. A direct read
or comment request returns 429 with the same error and message.
The recipient journal uses the contact's full address for remote owner labels.

### Editing a shared document

Set both `MATRON_DOC_SHARE=1` and `MATRON_DOC_EDIT=1` for shared editing.
Clients offer `docs_edit_v1` in `hello.features` and check for
`hello_ok.features.docs_edit_v1`. `POST /docs/:id/share` accepts an optional `role` of `comment`
(the default) or `edit`. The owner can send `PATCH /docs/:id/share/:share`
with `{role}` and receive `200 {role,revision}`. A changed role advances
the share revision. Repeating the current role returns the existing revision.
Creating or upgrading an edit grant for a contact on another journal requires
that journal to advertise `docs_edit_v1`. The request returns
`409 peer_unsupported` when the feature is missing, or `503 peer_unreachable`
when discovery fails. Retrying the creation of a live edit grant with the same
key, or setting its current role again, works while the recipient journal is
offline. With the editing switch off, new grants allow comments
and the editing methods return 404.

The owner sees `share.role` in the sharing view. Recipient summaries
include `role` and `last_by` (`owner`, `owner_agent`, `you`, `your_agent`
or `other` for an earlier grant). The single view also includes `editable`
and, for an edit grant, an opaque `base` tied to the version and the exact
filtered Markdown. It has `joins_saves: true` when the owner's journal
joins the saves of one sitting (see [Document versions](#document-versions)).
An older owner's journal sends the legacy view, which an
editing-capable recipient's journal displays as `role:"comment"` and
`editable:false`. Edit metadata is omitted when the switch is off.

The recipient sends `PUT /docs/shared-with-me/:share` with
`{base,markdown,mutation_key,sitting?}` and receives `200 {version,revision}`.
`sitting` is allowed when the view has `joins_saves: true`.
Send the complete Markdown from the filtered view with your changes.
Keep the same key and payload when retrying a save within seven days.
The journal checks current access and the edit role on each retry. A saved
edit creates a version attributed to the recipient and sends the owner a
`docs changed` frame and both clients the usual share invalidation.
The journal normalizes CRLF and CR line endings to LF before validating the
Markdown. An unchanged save returns the current version and revision without
writing a new version or sending an invalidation.

Lines that contain a hidden private address, and lines identical to them, are
locked. Keep them in order and leave hidden link definitions in place.
The journal refuses recipient edits when a locked link label has multiple
possible definitions, including definition samples in code or prose.
If the journal cannot safely preserve the hidden original and round-trip the
filtered Markdown, the save is refused. The request body limit is 1 MiB plus
1 KiB to allow for JSON escaping and fields. The submitted view limit is
512 KiB, and the reconstructed document limit is 48 KiB including hidden
content. For remote saves, the recipient journal applies the standard 1 MiB
signed envelope limit, including JSON escaping, before forwarding the edit.

| Save error | Meaning |
|---|---|
| `409 stale_version` | Read again. The response includes `current_version`. |
| `409 mutation_key_reused` | The key was already used with a different payload. |
| `409 locked_text` | The edit would change or displace locked content. `locked_lines` contains one-based line numbers in the view you edited. |
| `409 not_editable` | The filtered view cannot be safely edited. Comments remain available. |
| `400 private_address` | Remove the private link or file path from the submitted text. |
| `400 hidden_characters` | Remove added bidi controls or Unicode tag characters. |
| `403 edit_not_allowed` | The grant or the owner's journal only allows comments. |
| `404 not_found` / `423 share_paused` | The grant is unavailable or the owner has paused sharing. |
| `413 markdown_too_large` | The document is too long. Hidden links count too. |
| `429 rate_limited` | The remote operation reached the journal's document rate limit. Retry later. |
| `503 peer_unreachable` | The owner's journal could not be reached or its answer could not be verified. Retain the submitted text and retry with the same key. |

### Shared documents in agent conversations

These routes require both `MATRON_DOC_SHARE=1` and `MATRON_DOC_EDIT=1`.
Only the agent device that currently manages the caller's top-level chat
or Coordinator can use them. Rooms, people chats, sub-chats and private
boxes are excluded. Ineligible callers, agents of panic-locked recipients
and disabled routes receive 404.

| Route | Result |
|---|---|
| `GET /conversations/:id/shared-docs?check=1` | The bridge uses this to discover tool availability. After checking access, the journal returns `200 {"docs":[],"next_cursor":null}` without reading local shares or contacting peers. |
| `GET /conversations/:id/shared-docs?cursor=CURSOR` | `200 {docs,next_cursor,incomplete?}`. Returns up to 50 entries. |
| `GET /conversations/:id/shared-docs/:share` | `200` with the entry, filtered `markdown` and opaque `base` for saves. |
| `PUT /conversations/:id/shared-docs/:share` | Send `{base,markdown,mutation_key}` as for a recipient save. Returns `200 {version,revision}` and attributes any new version to `recipient_agent`. |

Each entry includes `doc_id`, `title`, `owner`, `can_edit`, `version`
and `updated_at`. Use the entry's `doc_id` as `:share`. It
identifies the grant. For a remote owner, `owner` is the contact address.
The list derives `can_edit` from the grant role. A single read checks
whether the current document can actually be edited and omits comment threads.

List, read and save requests check current access at the owner's journal.
Comment-only grants are readable and return `403 edit_not_allowed` on save.
The list includes `incomplete:true` when a remote read fails, times out
or the owner's journal does not support editing. In the last case, a
single read or save returns `409 peer_unsupported`.
For federation, `doc.read` uses `agent_summary` for grant metadata and
`agent_full` for filtered text and editability. The recipient's journal
sets `by:"agent"` on `doc.edit`.

### Asking an owner to share

When `MATRON_DOC_SHARE=1`, the agent's `GET /conversations/:convo/docs`
includes top-level `can_ask_share:true` alongside `docs`. The bridge uses
this flag to offer the tool. With the switch off the flag is absent.

`POST /conversations/:convo/docs/:doc/share-ask` takes
`{contact,reason?,mutation_key}` from the eligible agent device for that
conversation. Use a contact name or a remote `name@host` and an optional
one-line plain-text reason of up to 200 characters. The agent gets
`202 {ask_id}` when the owner’s question is filed. Retry a successful
request with the same mutation key and payload to get the same ask ID.

`404 not_found` covers an inaccessible document, an unavailable contact,
or the switch being off. `409` carries `already_shared`, `already_asked`,
`stopped_asking` for the same document and contact within 24 hours of a
decline, or `mutation_key_reused` for a changed retry. A new ask above ten
per owner per hour returns `429 rate_limited`.

The owner’s item is a question awaiting the user, with `consent:"doc_share_ask"`
and actions `["Share…","Decline"]`. While open, the owner's client item
responses include `share_ask:{doc_id,contact_id,contact}` under the item.
**Share…** opens the normal share sheet with that contact selected. The
owner still presses Share there to grant access. To decline, send
`POST /items/:item/comments` with `{"action":"Decline"}`. It returns
`200 {item}` with the question closed. The local Share… action has no
server-side tap.

Sharing with the requested contact closes the question as decided. Sharing
with someone else, deleting the document, ending the contact, turning
sharing off, or reaching the 24-hour expiry cancels it. These items and
their live and replay markers are client-only. Asking and answering leave
the agent’s turn alone.

## Google Docs sharing

`MATRON_GOOGLE_SHARE` enables Google Docs sharing when the private helper is
configured. `1` or `on` is everybody; empty (the default), `0` or `off` is
nobody; anything else is a comma-separated list of local user names, as for
`MATRON_PEOPLE_CHAT`, and a name nobody has covers nobody. It is read at start.
For a person it does not cover, sharing is off in every respect: no
`google_docs_share_v1` in `hello_ok.features` on their web or agent
connections, owner and agent routes and the OAuth callback answer 404, their
open share asks are cancelled at start, no card, count or push is made for
them, the journal makes no Google reads for them, and the helper can only
finish work of theirs it had already claimed. Set `MATRON_GOOGLE_HELPER_HOST` to `127.0.0.1` or `::1`,
`MATRON_GOOGLE_HELPER_PORT` to the private HTTP port,
`MATRON_GOOGLE_HELPER_TOKEN_FILE` to a restricted file containing the helper
Bearer, and `MATRON_GOOGLE_HELPER_SOCKET` to the restricted Unix socket path.
The journal uses Linux peer credentials through `python3` and verifies the
socket owner UID or the configured `MATRON_GOOGLE_HELPER_UID`. The helper
authenticates the journal independently on the Unix socket. See
[the Google helper contract](google-share-helper.md) for wire messages and
[test fixtures](../test/fixtures/google-share) for examples.

Clients offer `google_docs_share_v1` in `hello.features` and check for
enablement in `hello_ok.features`. When enabled, the journal sends
`{kind:"docs_google",op:"refresh"}` on registration and account changes.
Document and operation changes send
`{kind:"docs_google",op:"changed",doc_id,review_revision}`. Refetch on open,
focus, reconnect and invalidation. When the switch is off for everybody,
Google routes return 404 and the journal opens no private listener, unless a
claimed operation is still open: then the listener runs only to let the helper
finish claimed work.

Owner routes use the device Bearer and return private, no-store responses
with authorization variance. Let `D` be `/docs/:id/google`. JSON fields ending
in `?` are optional.

| Method and path | Request | Success |
|---|---|---|
| `GET /google/accounts` | — | `{apps,accounts,unused_files}` with connected or needs-sign-in accounts and links to unused private files. |
| `POST /google/accounts/connect` | `{request_id,app_id?,account_id?}` | `202 {op}`. Omit `app_id` only with one configured app. Supply `account_id` to reconnect. |
| `GET /google/callback` | Google OAuth `state` and `code` or denial | `303` to `/?google_return=…` on the same host, where the web app picks up again. Needs the secure cookie set when the initiating device tapped Connect. The cookie covers the whole host, so the callback also works behind a proxy that serves the journal under a prefix. |
| `DELETE /google/accounts/:id` | `{request_id}` | `202 {op}`. Existing Google file access stays in effect. |
| `GET /google/ops/:id` | — | `{op}` scoped to the owner. Poll pending operations. |
| `POST /google/ops/:id/resolve` | `{request_id,outcome}` | `{op}`. Use `start_again` for a reconciling create and `went_through` or `did_not` for other reconciling operations. A fresh complete review is required before the next send. |
| `GET D` | — | Current version, supported formats, confirmed file and access, review revisions, counts and pending operation. `counts` covers open feedback; `unseen`, with the same keys, only what the owner hasn't been shown. `agree_blocked` says why an active file can't be marked as agreed yet, with the code an Agree would be refused with, or null: `feedback_too_large`, `send_again_first`, `changed_since` or `suggestions_pending`. Unseen feedback is not part of it. `older_files` lists earlier files that still have access as `{file_id,link,account,people,anyone,state,copied_version,agreed_version}`. `changed_while_sending` is true when the client typed while the last version was being sent. |
| `POST D` | `{request_id,version,account_id,format,people,anyone,notify,message}` | `202 {op}`. Use `format:"doc"`. Each person is `{email,role}` with `reader`, `commenter` or `writer`. The `anyone` role and `message` may be null. |
| `PUT D/access` | `{request_id,file_id,people,anyone,notify,message,shown}` | `202 {op}`. Supply the full desired managed list. `shown:{people,anyone}` is the list the window showed, as `file.people` and `file.anyone` in `GET D`. If access has changed since, the answer is `409 changed_since`. |
| `POST D/copy` | `{request_id,version,mode:"new",previous_file_id,account_id,format,people,anyone,notify,message}` | `202 {op}` after agreement or stop. |
| `POST D/outward-preview` | `{file_id,version,review_revision,replies,note,reply}` | `{preview_sha256,account,messages}`. Draft entries have `{id,revision}`. For a standalone reply, send `reply:{point_id,text}`, null version and note, and empty replies. For a send, `reply` is null. |
| `POST D/send` | `{request_id,file_id,version,review_revision,replies,note,preview_sha256}` | `202 {ops}` in execution order. |
| `POST D/reply` | `{request_id,file_id,point_id,text,preview_sha256}` | `202 {op}`. |
| `POST D/agree` | `{request_id,file_id,version,review_revision,view_only}` | `202 {op}`. A verified PDF and agreement are saved together. While `changed_while_sending` is true the answer is `409 send_again_first`: send the document once more, then agree. |
| `DELETE D` | `{request_id,file_id}` | `202 {op}`. `file_id` can name the current file or one from `older_files`. Stop can also use an owner’s deleted-document recovery entry. |
| `POST D/new-draft` | `{mutation_key,file_id,base_version}` | `{new_round:true}`. Records the intent to start another round privately. |
| `GET D/history` | — | `{versions}` with sent and agreed entries. Publications keep their `updated_by` value after the document version is trimmed. Older publications with unknown authorship have `updated_by: null`. When document versions are enabled, each entry also has `by_name`, which is null for a trimmed version. |
| `GET D/history/:file_id/pdf` | — | Private PDF attachment. |

An operation has `{op_id,after_op_id,kind,state,file_id,error,result,authorize_url}`.
Repeat a tap with the same 1–128-unit request ID and payload to recover the
same rows. Changed intent returns `409 request_id_reused` and another tap
against a reserved slot returns `409 busy`. Expired retry history returns
410. An inaccessible record returns 404 and an agent write returns 403.
A send with an incomplete or changed reviewed batch returns
`409 {error:"changed_since",review_revision,op}` and records the refusal.
If a publication is confirmed after Stop, History records it under the
original file and version. The file stays stopped with the access recorded by Stop.
Queue the exact previewed words and the posting account together. Messages
allow up to 2,048 UTF-8 bytes and Google notification mentions are refused.
Send and Agree recheck the Google file. Send preview also returns
`removed_edits:[{point_id,author_label,section,old_text,new_text}]` for client
edits the target version would undo. The list is included in the preview hash.
Send preview can also return `changes`, a summary of the last sent Matron
version compared with the outgoing version. A standalone reply preview has
no version summary.
`old_text` or `new_text` can be null or empty when something was only added or
removed, and either can hold spaces that belong to the change.
An inserted block counts as kept when it has the same heading path and
immediate neighbours. The warning for a raced send also includes `text` and
`google_url` in this list.
If `unsafe_update` prevents updating the existing file, offer a new copy.

| Method and path | Request | Success |
|---|---|---|
| `GET D/feedback` | Optional `file_id` | `{file_id,review_revision,shown_revision,points,review,drafts,check_error,changed_while_sending}`. |
| `POST D/feedback/seen` | `{mutation_key,file_id,review_revision,point_ids,mark_all}` | `{shown_revision,seen_revision}`. A stale batch returns `changed_since`. |
| `POST D/feedback/:point/use` | `{mutation_key,file_id,review_revision,base_version}` | `{doc,point}` or `409 needs_agent`. |
| `POST D/feedback/:point/leave` | `{mutation_key,file_id,review_revision}` | `{point}`. |
| `POST D/feedback/review` | `{mutation_key,file_id,review_revision,base_version,point_ids}` | `202 {review_id}`. |
| `PUT D/drafts/:draft_id` | `{mutation_key,revision,text}` | `{draft}`. Empty text discards the draft. |
| `GET /docs/google-feedback-cards` | Optional `cursor` | `{cards,next_cursor}`. One card per document. |

A ready draft can include `review.changes`, comparing its pinned Matron base
with its prepared version. Both summaries use the outgoing filter on both
versions and return at most three single-line plain-text strings of at most
160 characters each. Section lines follow document order. If more lines would
be needed, the last line counts the remaining sections. An empty array or
absent field means there is no summary. The field is absent if a version is
unavailable or the comparison exceeds its limits.

The managing agent in the document’s originating chat can use
`/conversations/:id/docs/:doc_id/google`. POST `/share-ask` takes
`{contact,reason?,account_id?,mutation_key}` and returns `202 {ask_id}`.
GET `/feedback` pages the cached batch or selected review by cursor.
POST `/review/:review_id` takes `{version,used_ids,left_ids,replies,mutation_key}`
and returns the prepared version and counts. All provider-supplied feedback
carries `provenance:"outside_text"` and is rendered as literal text. Only the
owner’s explicit review request starts a turn. Hidden characters are removed
from it; a point that held any has `hidden_removed:true`, and such an edit
can’t be used directly. Zero-width joiners stay inside emoji and in scripts
that are spelled with them, such as Persian and Hindi; an edit with one between
letters has `can_use:false`. Changes to headings, lists, tables, code and
formatting are points with `can_use:false`. List comparison includes the kind,
delimiter and start number. Direct application requires the original
paragraph, heading path and immediate neighbours, or the unchanged sent text.
For a small paragraph edit, `quote` can contain the cleaned sentence from
the last sent text, up to 300 characters. It is returned only when the exact
nonempty `old_text` occurs once in that sentence. Other edit points have
`quote:null`. The same literal quote is available in the agent’s feedback read.

Google's Markdown export includes waiting suggestions, so it alone does not
show an edit. When the document's text, formatting and pictures without
suggestions are those last sent, there are no edit points; edit points shown
earlier go. An edit point the owner used or left stays, with its state, until
the next send, which clears all edit points. While suggestions are
waiting, an edit point can have
`may_include_suggestions:true`: its text may contain suggested words or have
lost formatting because of a suggestion. No edit has `can_use:true` then, and
Use answers `needs_agent`. A used or left point keeps the field after the
suggestions are gone. Clients show that such a point may include suggested
text. The field is absent otherwise. The agent's feedback read carries the same
field, and says so in that point's `author_label` too. When text, formatting or pictures differ
and either the Markdown shows no difference (a font colour, say) or suggestions
are waiting, one point with `old_text:null`, `new_text:null`, a link and
`can_use:false` says something changed that can't be shown. Once listed it stays
while they differ. Renaming
the file in Google Docs is not a change.

While `changed_while_sending` is true, Review always includes one linked edit
point saying the document changed while it was being sent. The point has
`old_text:null` and `new_text:null`. Any available comparison points appear
alongside it. All these edits have `can_use:false`. Mark the batch as seen before
the next send.

Agree compares text, formatting and pictures without suggestions. When they are
as last sent, waiting suggestions are refused as `suggestions_pending`, and a
suggestion that was waiting at the send and has since been rejected is not a
change.

## Journal search

A prose-only full-text index over the journal, serving `GET /search` and
the `around_seq` context mode on `GET /convo/:id/messages` (both above) —
the feature that lets an agent look up "what happened with X" across a
user's whole history instead of only the roster metadata a foreign
conversation otherwise exposes.

### What is indexed

Two event types: `text` (`payload.body`) and `diff` (`payload.diff`,
falling back to `payload.snippet` when `diff` is empty/absent). Everything
else — `tool_output`, `prompt`, `file`, `image`, `permission_request`,
`session_status`, and any future type — is never indexed. Diffs were kept
in deliberately: "what did we change to fix X" is a real question, and
dropping them later is a one-line change if it turns out to leak too much
(a committed `.env` diff would land in the index verbatim).

One function, `indexableBody(type, payload)` (`src/search.js`), is the
single source of truth for this rule. It is called from three places: the
live append path (inside `append()`'s own transaction in `src/journal.js`,
so an event and its index row commit or roll back together), the startup
backfill, and the `around_seq` foreign-agent context filter (see below) —
one predicate, three consumers, zero drift between them.

`tool_output` is excluded on purpose and is the load-bearing case: command
output is retrieval noise for "why did we do this" questions, and it is
where credentials land. Because `indexableBody` is the exact predicate the
`around_seq` foreign-agent filter also uses, this is simultaneously the
guarantee that an agent reading context around a search hit in a
conversation it doesn't manage can never have a `tool_output` payload (or
the client-only `permission_request` consent card, or anything else
outside the prose set) placed in front of it — that guarantee rests on one
shared function, not on two filters kept in sync by hand.

### Index invariants

- **Append-only, insert-trigger-only.** `search_messages` has an `AFTER
  INSERT` trigger populating `search_fts` and `search_fts_plain` and
  nothing else — no update or delete trigger exists. This mirrors `events`
  itself: rows are written with a plain `INSERT`, never `INSERT OR
  REPLACE` (`REPLACE` silently skipping a delete trigger is the exact
  corruption that hit the app-side FTS index — matron-apple #106), and no
  `DELETE FROM events` exists anywhere in the server. The one path that
  removes index rows is the per-device content expiry (below), which
  issues the FTS5 `'delete'` command to both mirrors with the old body
  before deleting the `search_messages` row, in the same transaction as
  the event rewrite. Any other path that changes an indexed event must do
  the same.
- **Retention and the index.** The tool-log TTL and offload passes under
  "Retention (payload offload)" below only ever rewrite `tool_output`
  payloads, which are never indexed, and the media reaper only `file` and
  `image` ones, also never indexed; none of them touches the index. The
  per-device content expiry rewrites `text` and `diff` events too, and
  deletes their index rows as it does; its tombstone has no indexable body
  (`indexableBody` returns `null` for it), so neither the live path nor the
  backfill can index it again.
- **Backfill is resumable and self-healing.** A startup walk over `events`
  by `rowid`, batched, indexing every row `indexableBody` accepts via
  `INSERT OR IGNORE` (never `OR REPLACE`) against `search_messages`'
  `UNIQUE(user_id, seq)` — so a re-run, or overlap with the live append
  path, is a no-op rather than a duplicate or a corruption. Progress lives
  in one row, `search_backfill_state(id=1, last_events_rowid)`, written
  after each committed batch: an interrupted run resumes from there on the
  next boot, and a completed run costs a single row read. `/search`
  returns partial results until the walk finishes — acceptable, because any
  event appended after the schema exists is indexed by the live path, so
  the backfill cursor can never miss a row on the way to catching up.
- **`search_messages.is_diff`, and its own backfill.** `is_diff` marks
  which indexed row came from a `diff` event (set at insert time by both
  the live append path and `backfillSearchIndex`'s own `INSERT`) — ranked
  search orders by it first (prose before a diff hitting the same terms).
  A row indexed before this column existed defaults to `0` and needs its
  own fixup: `backfillIsDiff(db, {batchSize, log, shouldStop})`, started
  fire-and-forget at boot next to `backfillSearchIndex` and stopped the
  same way on close, walks `events` again for `type='diff'` rows in
  batches and flips the matching `search_messages` row by `(user_id,
  seq)` — the correct key, since `events`' own primary key is
  `(user_id, seq)` and `user_seq` hands out a seq that is unique per user.
  Its cursor, `search_isdiff_state(id=1, last_rowid)`, is seeded once by
  `openDb`: `0` for a database that already had a `search_messages` table
  (pre-existing rows may be wrongly defaulted and need the full walk), or
  the current max `events` rowid for one just created fresh (every row it
  will ever hold was, or will be, inserted with `is_diff` already correct
  by the live path or by `backfillSearchIndex`'s corrected `INSERT` — so
  there is nothing to fix, and the first run costs one cheap `SELECT`).

### Agent context access: two regimes

`GET /convo/:id/messages` now has two distinct authorization stories for
an agent token, selected by which query parameter is present:

- **`before_seq` (or neither param)** keeps the Phase-2 gate described
  above unchanged: an agent reads a conversation's full transcript (every
  event type, unfiltered) only for one it manages or has `joined`
  (`authorizeAgentWrite`) — a conversation outside that set stays 404,
  exactly as before this feature existed.
- **`around_seq`** is the search-context surface, and deliberately looser:
  an agent MAY read a conversation outside that set — that is the point,
  since a `/search` hit can be anywhere in the user's history — but the
  response is limited to the set the index can see (`text` + `diff`
  prose). `tool_output` and every other type, including the client-only
  agent-chat consent card, never reach an agent through this path. An
  agent's `around_seq` read of a conversation it DOES manage or has
  joined is unfiltered, same as `before_seq`; a client's read is
  identical either way — this narrowing applies to agent callers only.

  For a foreign read specifically, the seq window itself is computed FROM
  `search_messages` — the indexed prose set, not `events` — rather than
  windowed over every event and filtered afterward. In a `tool_output`-heavy
  conversation (the common case: an agent's own tool calls dwarf its prose),
  windowing over everything first and filtering after can starve a small
  `limit` down to a couple of visible rows even though plenty of prose
  exists further out; picking the window from the already-indexed set means
  a requested window is a full window of visible events whenever that much
  prose exists. `indexableBody` is still applied to the result as
  belt-and-braces against drift between the index and the rule, so it stays
  the single predicate all three consumers (live append, backfill, this
  filter) ultimately answer to — it should just never have anything left to
  filter in practice now.

  Two more restrictions apply only to this foreign-read path: `limit` is
  clamped to 30 regardless of what the caller requests (a context read is
  meant to orient around one search hit, not extract a conversation
  wholesale — the client and managing-agent paths keep the normal 1..200
  clamp), and every foreign context read is logged server-side
  (`journal: foreign-agent context read convo=… device=… anchor=…`) so the
  exposure this feature grants is observable, not silent.

  This resolves what would otherwise be a contradiction with the design
  spec's original wording, "reuses the endpoint's existing authorisation
  unchanged": that holds for a client, but for an agent it means the
  Phase-2 gate is specifically bypassed in `around_seq` mode, with the
  indexed-window-plus-`indexableBody` filter substituted in as the narrower
  replacement. Both modes still collapse "not found" and "not yours" into
  the same 404 `{error:'not_found'}` — never 403 — so a caller can't use
  either path to probe which conversations exist.

## Verified authorship (`GET /said/<convo>:<seq>`)

(`src/said.js`.) Some agents should act only on what their user asked
for themselves. Such a guarded agent is often handed the request by
another agent, as a citation `<convo>:<seq>`, and must not take that
agent's word for what the user said. It asks the journal instead, with
its own token, every time.

**Who may ask:** any device of the account that owns the conversation,
agent or client, on any box. The conversation need not be one the caller
manages. A conversation of another account, an unknown seq and (for an
ordinary agent) a private-owned conversation are all one 404. A
malformed citation is a 400. Every answer is logged
(`journal: said check …`).

**What counts as the user's words** (`verified: true`):

| Cited event | Words returned | `kind` |
|---|---|---|
| `text` with sender `user:<account>` (only a client `send` writes one) | `payload.body` | `typed` |
| the same, flagged `fallback_for` (an item-reply copy for old clients) | refused: `item_reply_copy` | |
| the same, flagged `not_typed` (a text the journal wrote after the user's tap: a people chat request passed to the Coordinator, another person's message handed to the agent of a people chat, a Google feedback review) | refused: `not_typed_by_user` | |
| `file` with sender `user:<account>` and audio `content_type` | the blob's transcript, if the journal's own transcriber wrote it (`blobs.transcript_status = 'done'`; the upload-time job never runs for an agent's upload). Once the audio has expired, the transcript retention moved onto the event, but only when it carries `transcript_by: 'journal'`. Retention stamps it only when the words were the blob's own; an item attachment's transcript, which an agent may have written, stays unstamped | `voice` |
| the same, never transcribed by the journal (a bridge did it) | refused: `voice_not_transcribed_by_journal`, unless it has a typed caption | |
| `file`/`image` with a caption | the caption | `typed` |
| `prompt_reply` with sender `user:<account>` (only a client `prompt_reply` op writes one): the user's answer on a question card, by button or by the card's text box | `payload.text` when it has any, else `payload.choice`; `choice` is returned beside it | `tap` |
| a `prompt_reply` with no text and no choice | refused: `no_text` | |
| an agent's `text` starting `[Voice note transcription]:` (the bridge's copy) | the user's own voice note before it, in the same conversation and within a day, whose journal transcript is exactly those words. The answer's `seq` is the note, and `cited_seq` is the copy | `voice` |
| any other agent event | refused: `agent_message` | |

The words returned always come from the user's own event or the
journal's own transcript, never from an agent's copy. A forged copy can
therefore only point at something the user really said, and the answer
carries that message's real `ts`.

**Response:**

```json
{ "verified": true, "convo_id": "…", "seq": 120, "cited_seq": 122,
  "ts": 1767225600000, "author": "user:alice", "kind": "voice",
  "text": "Please find the notes from last week's planning call.",
  "before": { "seq": 118, "sender": "agent:box-a", "text": "…" } }
{ "verified": false, "convo_id": "…", "seq": 125,
  "sender": "agent:box-a", "reason": "agent_message" }
```

`before` is the last prose event before the user's message (up to 4000
characters), with its sender; for a `tap` it is the card the reply
answers (its `question`, the event at `payload.target_seq` when that is a
`prompt` of the same conversation). It is context for a reply like "yes, do
that", never the user's words. Show it as an agent's text, as with the
question behind an item tap.

**What makes it unforgeable:**
- The sender is set by the journal from the device token. Only client
  (app) devices write `user:` events.
- Events are never edited, except by retention's attachment tombstones
  (voice-note expiry and the quota reaper). A tombstone is stamped
  `transcript_by: 'journal'` only when it carries the blob's own journal
  transcript. A `transcript_by` in the original payload is always dropped.
- Only the journal writes `blobs.transcript`.
- Nothing is signed, because the caller asks the journal directly and the
  answer never passes through an agent.
- Replay is the caller's judgement: the answer gives the exact words and
  their time, and the caller checks they cover this request.

**Item voice replies:** an item comment's audio attachment carries
`transcript_by: 'journal'` when the journal's own job wrote its
transcript, and `'agent'` when a bridge's `PATCH` wrote or overwrote it.
Treat a voice reply as the user's words only with the `journal` stamp.
Rows from before the stamp carry neither, and don't count.


## WebSocket

- `WS /ws`: first frame `{op:'hello', token, cursor, archive_since?, unread_marks_since?, labels_since?, features?}` (cursor null = live-only).
  Server: `hello_ok {seq, device_id, name, coordinator_convo_id, settings, pins?, agents?, archive?, unread_marks?, labels?, box_defaults?, integrations_settings?, features?}` (`settings` is the `GET /settings` view, see *User settings*), then journal frames `> cursor`,
  then live. `device_id`/`name` are the authenticated device's own identity —
  bridges use them for agent-chat rooms (own-echo guard, roster
  self-exclusion, room titles).
  `coordinator_convo_id` is the user's Coordinator (see *Coordinator*), or
  null — null too for an ordinary agent when that conversation is
  private-owned. `GET /snapshot` carries the same key. `pins` (clients
  only) is the user's pinned desk chats (see *Pinned desk chats*).
  `agents` (clients only, always present) is the same list as `GET /snapshot`,
  with `{device_id, name, tag_char, avatar}` for each of the user's boxes.
  `box_defaults` (agents only, always present for them) is the connecting
  box's own `{default_agent, default_model, default_effort}`, nulls when
  unset (see *Box defaults*).
  An agent's `hello` may carry `features`: an array of at most 16 strings of
  `[a-z0-9_]` (each at most 64 characters) naming what the bridge supports, for
  example `["integration_framing"]`. The journal stores the latest list per
  device, replacing it on every hello and clearing it when the field is absent;
  a malformed value is ignored. For `integration_framing`, see
  `docs/integration-identities.md`. A client can include `"docs"` in the
  same array format to get live document invalidations on that socket.
  Bridges and clients can include `"docs"` to get `hello_ok.features.docs: true` alongside any other enabled features.
  Clients can offer `"project_suggestions_v1"` to discover support for project
  suggestions via `hello_ok.features.project_suggestions_v1: true`.
  See [Documents](#documents). Bridges and clients may include `"message_limits"`
  to opt that WebSocket into oversized-message errors for federated rooms.
  An agent's `hello` may carry `approval_kinds`: an array naming the kinds
  of approval key whose signatures the bridge can check (`"enclave"`,
  `"passkey"`; unknown names are dropped). Unlike `features` it is never
  stored: it holds for that socket alone and ends when the socket closes.
  Absent or malformed means the bridge announced none. See *Approval keys
  (step-up)* → *Key kinds*.
  An agent's `hello` may carry `locked: {on, until?, lockdown_until?}` (its
  box's locked mode; absent or `null` clears it), and every journal frame an agent receives from a
  user carries `approval_key_id`, replayed ones as `null`: see *Approval
  keys (step-up)* → *Locked boxes*. An idle-expired client token is refused
  like an unknown one (`code:'auth'`).
  If the replay gap (`head_seq - cursor`) exceeds `MATRON_MAX_REPLAY`
  (default 50000), the server sends `{kind:'control', op:'snapshot_required'}`
  instead of replaying and closes the socket with code `4009` — the client
  wipes its local store, calls `GET /snapshot`, and reconnects with the
  fresh cursor (spec §6). Journal rows are never deleted, so this is an
  efficiency valve, not a data-loss boundary.
  An agent's gap is what its replay would send: the events after its cursor
  in its own conversations, the rooms it joined and unowned conversations,
  not the account's whole gap. A box that slept through a busy day therefore
  replays its own few events; it gets `snapshot_required` only when those
  alone are over the limit. Each `snapshot_required` is logged with the
  device, its kind and sync scope, the cursor, the head, the gap and the
  limit.
  Clients may send an optional `hello.max_replay` (non-negative integer) to
  lower the replay ceiling to `min(MATRON_MAX_REPLAY, max_replay)` for that
  connection, allowing a snapshot instead of costly per-event replay on
  mobile devices. It cannot raise the server limit. Zero requests a snapshot
  whenever replay would carry any events; equality still replays. Omitted
  or invalid values are ignored, as is the field on agent connections.
  A very low ceiling can loop on a busy account: events that land between
  `GET /snapshot` and the reconnect count as a gap, so the reconnect gets
  `snapshot_required` again. Send `max_replay` on ordinary connects only;
  on the reconnect straight after a snapshot, omit it (or send a generous
  value) so that reconnect always replays.
  Live-only connections (`cursor: null` or omitted) are unaffected. For
  `for_you`, the lower ceiling applies to the scoped count described below.
- **Sync scope (`hello.sync`, clients only).** `'everything'` (the default,
  and what a client that sends nothing gets) carries every event of every
  conversation. `'for_you'` is for a phone that follows only the tracker:
  its socket carries `item`, `mission`, `milestone`, `coordinator`,
  `memory`, `routine` and `convo_meta` events from every conversation,
  every event of the Coordinator conversation (following the role when it
  moves), and every event of the conversations in its `viewing` set.
  Everything else stays on the server, `session_status` included: the app
  fetches a conversation over `GET /convo/:id/messages` when it opens one,
  and the chat list's session states from `GET /snapshot`. A client
  that sends `sync` gets `hello_ok.sync` back, the scope it got, so it can
  tell a journal that predates the field. Any other value is
  `bad_request` (ref `hello`). Agents ignore the field.
  - A `for_you` replay sends only what that scope carries (the viewed set
    is empty during a replay), and the `snapshot_required` valve counts
    those events rather than the whole gap. After the replay, and before
    any live frame, the server sends `{kind:'control', op:'cursor', seq}`:
    the head the replay reached. The client moves its cursor there, since
    the last frame it was sent is usually well below the head.
  - The scope is kept on the device row. A `for_you` phone with no socket
    is woken only by `item`, `mission` and `milestone` events and the
    Coordinator conversation's messages, and its wakes for a read on
    another device share the same pacing.
  Client ops: send (type text, or file/image with a top-level blob_ref from a
  prior POST /media — payload mirrors the agent-publish media shape),
  prompt_reply, read_marker, ack, viewing.
  Web and native apps send the device's current IANA zone on each authenticated
  HTTP request as `X-Matron-Time-Zone: America/New_York` and on each
  WebSocket `send` and `prompt_reply` as a top-level `tz`, for example
  `{"op":"send","convo_id":"c1","tz":"America/New_York","payload":{"body":"Hi"}}`.
  A `prompt_reply` is `{"op":"prompt_reply","convo_id":"c1","target_seq":12,
  "choice":"yes","text":null,"local_id":"r-41"}` and is stored as a
  `prompt_reply` event with payload `{target_seq, choice, text}`. `local_id`
  is optional and makes a re-sent answer safe, the way it does on `send`:
  a string of 1 to 128 characters that the client picks once per answer
  and keeps for every retry of it. A `prompt_reply` whose `local_id` this
  device has already used in that conversation stores no event and reaches
  no agent or other device a second time, even when its `target_seq`,
  `choice` or `text` differ: the first one stands. Ids are per device and
  per conversation, and kept apart from `send` ids, so a message and an
  answer may share one. The id is not echoed: the answer's own journal
  frame (`sender_device_id` the client's own, the `target_seq` it sent) is
  the confirmation, and a repeat gets no frame at all (see the at-least-once
  note below). Replayed frames carry no `sender_device_id`, so a client that
  reconnected before its confirmation arrived looks in the replay for a
  `prompt_reply` from its own user with the same `target_seq`, `choice` and
  `text`; if there is none it re-sends with the same `local_id`, which is
  safe either way. Any other `local_id` (empty, not a string, over 128 characters) is
  refused with `bad_request` and nothing is stored. Without `local_id` (or
  with `null`) nothing is deduped: every `prompt_reply` is a new event.
  Use the current device zone on each write, even when it differs from home.
  Each report stands alone. Omitted or invalid names are ignored, and older
  apps can keep sending messages without them. The first client report
  that names a place sets an unset home zone and broadcasts the settings
  view. `UTC`, `UCT`, `GMT` (also `GMT0`, `GMT+0` and `GMT-0`), `Zulu`,
  `Universal`, `Greenwich` and `Etc/*` do not. Later reports leave home
  alone, including after an explicit choice of `Europe/London` or `UTC`.

  The journal sets `sent_tz` itself: it ignores a `sent_tz` that a client or
  an agent puts on `send`, `publish` or `finalize`. `send` payload keys are
  conventions the apps and bridges share, not checked here:
  - Media payload: `{blob_ref, name, content_type, size, caption?,
    batch_id?, batch_index?, batch_total?}`. `caption` is the text the user
    typed with the attachment; the chat list snippet prefers it.
  - A **voice note** is a `file` whose `content_type` is `audio/*`. There is
    no separate type.
  - **One message, several frames.** A send of two or more attachments
    stamps every frame with the same `batch_id`, its 1-based `batch_index`
    and the `batch_total`; the caption rides on index 1 only. The bridge
    gathers the frames into one agent turn.
  - **A voice note sent with the composer's draft** is frame 1, carrying
    the typed text as its `caption`, followed by the staged attachments as
    frames 2…N in the same batch. With no attachments it is a single
    captioned frame with no batch keys. The agent gets the typed text, then
    the transcript, then the attachments, as one turn.
  Agent ops: convo_upsert, publish, stream (ephemeral), stream_append,
  finalize, activity (ephemeral), status (ephemeral, cached). `read_marker`
  is available to both kinds:
  an agent (bridge) connection may advance its user's read marker too —
  e.g. after mirroring the user's own message into the journal, so that
  mirrored round-trip doesn't inflate the unread badge.
  `up_to_seq: null` resolves server-side to the conversation's current
  `last_seq` at processing time, so a fire-and-forget publisher never needs
  to learn the seq it was assigned; explicit integers keep working as before.
  Agent `text` payloads may carry `notice: {kind, icon, summary}` — a
  convention between bridges and apps, not checked here. A bridge sets it
  on the notice it publishes beside a turn it injected into the session
  (a consent request, a routine or alert fire, a room message, a spawn
  outcome, a reminder): `summary` is one line, `icon` one emoji, `kind` a
  short tag (`consent`, `routine`, `room`, `spawn`, …). Apps that know the
  key render the event as a one-line row that expands to `body`; apps that
  don't show `body` as usual. A tombstoned event's `notice` becomes `{}`
  (see *Per-device content expiry*), which apps treat as no tag.
- `viewing {convo_id}` / `viewing {convo_ids}` tells the server which
  conversations this connection has on screen; viewing-scoped ephemerals
  (`stream`, `stream_append`, `activity`, `status`) go only to connections
  viewing that conversation, and a device viewing it gets no push for it.
  Each connection views a SET of conversations:
  - `convo_ids: string[]` (optional) is the full set — e.g. the Coordinator
    panel beside a chat, or a chat sheet over another chat. Each id a
    non-empty string ≤ 128 chars; duplicates are collapsed; at most 4
    distinct ids; `[]` views nothing. Anything else (not an array, a
    non-string / empty / oversized id, more than 4) → `bad_request` with
    `ref: 'viewing'`, and the connection's set is left unchanged. The
    catch-up (tool-stream `sync` frames + cached `status`, see below) is
    sent only for conversations newly added to the set — plus `convo_id`
    when it is sent alongside `convo_ids` and is in the set, even if it was
    already viewed. Clients send `convo_id` (the chat just opened or needing
    a resync) with the full `convo_ids` to force its resync without
    dropping and re-adding it.
  - Without `convo_ids`, `convo_id` (string|null) sets the set to
    `{convo_id}` or `{}` — the original single-conversation form, unchanged.
    It still sends the catch-up on every `viewing`, even for the
    conversation already viewed: clients re-send it to force a resync.
  When both keys are present, `convo_ids` defines the set.
  - The catch-up also carries the conversation's current `activity`: the
    last non-idle `{kind:'ephemeral', convo_id, activity:{state, detail}}`
    the agent sent (held in memory in the same bounded cache as `status`,
    dropped when that agent's connection closes; best effort, so an entry
    evicted by the bound replays as idle), or `activity:{state:'idle'}` when there is none. Activity is
    latest-wins and never journaled, so a client that was not viewing (a
    tracker open over the chat, a hidden tab) would otherwise never learn
    that its "thinking" indicator ended. The frame is sent directly, after
    the `status` frame, and after any activity frame still queued for that
    conversation on the connection is dropped, so it is the last word on
    the socket. Likewise, an activity frame queued for a conversation when
    the client stops viewing it is dropped rather than flushed afterwards.
- Live journal frames (fan-out at append time) carry `sender_device_id` —
  the numeric device id of the connection that produced the event. Device
  names have no unique constraint, so this is the only exact own-echo test
  a bridge has in a shared room. Deliberately live-only: absent from hello
  replay frames and never stored in the event row, so consumers must fall
  back to sender-name matching for replayed history.
- Publishes, sends and prompt replies are at-least-once: a caller that doesn't get a
  confirmation should retry with the same `idem_key`/`local_id`. A deduped
  retry gets NO dedicated confirmation frame — convergence is observed via
  the journal frame carrying the event, which carries the same `seq` on
  every delivery (original or retried).
- Conversation ids are a global primary key across all users, not scoped to a
  user or device. Bridges MUST mint globally unique ids — Claude session
  UUIDs are the convention.
- `convo_upsert` appends a `convo_meta` journal event
  (`payload:{title, auto_title, parent_convo_id, agent_device_id, agent_kind, kind, repo}`, sender = the agent device, e.g.
  `agent:box-2`) whenever it changes an existing conversation's title or
  `auto_title` (see *Mission-named conversations*), sets
  a non-empty title at creation, or creates a child (`parent_convo_id` set,
  even titleless — the linkage must ride the journal, or a live client would
  list the child as a normal conversation until its next `/snapshot`) — so
  other devices learn renames and child linkage live instead of only via
  `/snapshot`. No event otherwise (unchanged/omitted title, state-only
  upserts on existing conversations), unless the conversation is reassigned to
  a different device or its agent kind changes. `agent_device_id` is the
  recorded owning device — so a live client can attribute a brand-new
  conversation to its box without waiting for the next `/snapshot`. Only when
  an existing conversation is reassigned from one device to another does the
  upsert payload also carry `agent_device_name` (string or null), even for a
  titleless upsert. First assignment, including at creation, does not append
  a metadata event of its own. Renaming a device appends a journal-authored
  `convo_meta` with the updated name to each affected conversation. Other
  metadata events omit the key; clients keep their stored value. On reload,
  `/snapshot` carries the stored name.
- `convo_upsert` accepts an optional `agent_kind` (non-empty string, at most
  16 chars; else `bad_request`): which kind of agent backs the conversation,
  e.g. `claude` or `codex`. One agent device (a bridge) can host both, so the
  owning device does not say. The journal does not enumerate the values; a
  client renders an unrecognised one as no marker. Omitted leaves the stored
  kind unchanged (`COALESCE`); a later value replaces it, so an agent switch
  updates it. Served as `agent_kind` (`null` when never set) on each
  conversation in `GET /snapshot` and `GET /roster`, and carried on the
  `convo_meta` payload.
- `kind`: `"channel"` for a conversation a script posts into (alerts, digests):
  created with no agent kind or parent conversation under an id that is none
  of the formats the journal and bridges mint (a UUID, a sub-chat's
  `<parent>:sub:…` or `<parent>:codex:…`, a bridge's `bridge-<host>` control
  conversation, or the journal's `people_`/`inbound_`/`room_` ids), or with
  `kind: "channel"` on its first upsert. Null otherwise. Set once, at creation. Unknown values
  are ignored. Served in `GET /snapshot`, `GET /roster` and `convo_meta`.
- `convo_upsert` accepts an optional `background_until`: a lease, in epoch
  ms, saying a `waiting` session's agent still has background work running
  after its turn ended (a background subagent or a background command that
  turn started). It must be a positive integer when present; `null` and
  anything else are `bad_request`. It qualifies the frame's `session_state`,
  and only `waiting`: the journal stores it with the `session_status` event
  the frame makes (one write, so the row and the event always agree), and
  every status without it, any other state, or a status the journal appends
  itself clears it. An upsert without `session_state` leaves it alone. A
  lease more than an hour ahead is cut to an hour. The bridge sends one about
  ten minutes ahead and renews it every five while the work lasts, then
  sends `waiting` without one. A lease nobody renews (a crashed bridge, a
  revoked box) just runs out: there is no sweep. While set, the
  `session_status` payload carries `background_until`, and the conversation's
  `GET /snapshot` row carries it for as long as it has not run out; otherwise
  both omit the key. An app shows the session as still working, more quietly
  than a running turn, only while the current time is before
  `background_until`, setting one timer to the expiry rather than polling.
  An app that does not know the key keeps showing `waiting`.
- `convo_upsert` accepts an optional `silent` (boolean; anything else is
  `bad_request`). With `silent: true` the `session_status` event the frame
  makes carries the silent marker (see *Silent events*), so it never sends
  a push or a client-side alert, even for `running` to `waiting`. Bridges set
  it on lease changes, which are bookkeeping, and on the status that ends a
  turn the harness started by itself (one the user did not ask for).
- `convo_upsert` accepts an optional `repo`: the canonical `host/org/name`
  of the session's git remote (lower-cased host and org, e.g.
  `github.com/matronhq/matron-journal`; regex
  `^[a-z0-9.-]+/[a-z0-9_.-]+/[A-Za-z0-9_.-]+$`, ≤ 256 chars). Absent leaves
  the stored value alone, `null` clears it, anything else is `bad_request`.
  A change appends a `convo_meta` carrying the new `repo`; `/snapshot`
  conversations carry `repo` too (`null` when unknown). The journal derives
  `repo_scope` (`host/org`) from it — the unit shared visibility is decided
  on (see "Shared visibility").
- Room membership changes append a server-authored `convo_meta` (sender
  `journal`) whose payload is just `{participants, participant_convos}` —
  the same owner-plus-joined array `/snapshot` carries, and the room's
  participant conversation ids (see `/snapshot` above for the rule) — so
  live clients re-chip a
  room the moment an invite is accepted, a spawn room appears (there it
  rides the creation `convo_meta` alongside `title`), a spawn starts (the
  child's id is first known then; it rides the retitle `convo_meta` when
  there is one), a participant leaves,
  or the owner dissolves the room. Every `convo_meta` that carries
  `participants` carries `participant_convos` too, and a present value
  replaces the stored one. **Privacy:** this frame is composed once and
  fanned unsieved — to the user's clients and to the room's agent
  connections (recorded owner plus joined members, live and on hello
  replay) — exactly like `participants` in the same frame. A room member
  therefore receives every member's session id, a private box's included,
  whereas `/snapshot` applies the private-device sieve for an ordinary
  agent. The ids grant nothing: every read/write path still refuses a
  private-owned conversation to an ordinary agent. A per-connection payload
  sieve in the hub would be needed to close this; it is not done. Emitted only when membership actually
  changed: refusals and repeat dissolves append nothing. Clients treat every
  `convo_meta` key independently; a membership-only payload leaves
  title/parent/owner untouched.
- `device_meta` — `{kind:'device_meta', device_id, name, tag_char, locked, avatar?}`,
  sent to a user's **client** sockets when `POST /devices/:id/rename` or
  `POST /devices/:id/tag` succeeds, and when a box's bridge reports a
  `locked` that differs from the stored one (*Approval keys (step-up)* →
  *Locked boxes*). The frame always carries the device's full current meta
  (a rename repeats the standing `tag_char` and `locked`, a tag change the
  standing `name`, a locked change both), so a roster built from frames
  alone never loses any of them. Agent device frames include the current
  `avatar`, even when `null` (see *Box avatars*).
  `locked` is `null` for a client device
  and for a box that has reported none. Transient: not
  a journal event, carries no seq, and is never replayed. Recovery for a
  client that misses one depends on the renamed device's kind, because every
  kind may be renamed but `/snapshot`'s `agents` list carries only agent
  boxes: an **agent** rename is picked up from that list on the next
  `GET /snapshot`; a **client** rename appears only in `GET /devices`, which
  lists every device kind, so a client that renders other client devices
  re-reads the roster there. Agent connections never receive `device_meta` —
  a box keeps no roster.
- `convo_upsert` accepts an optional `parent_convo_id` linking a durable child
  conversation to its parent (subagent sub-chats). It is a non-empty string
  (id length cap 128; malformed → `bad_request`), **set once at creation and
  immutable afterwards**: a later upsert that omits it does not clear it, and
  one carrying a different value does not change it. The referenced parent need
  not exist yet — ordering between a child's upsert and its parent's is not
  guaranteed, so the reference is stored as-is. `parent_convo_id` is exposed
  wherever conversation metadata already flows: the `convo_meta` payload above
  (so it rides hello replay) and each `/snapshot` conversation row (`null` for
  normal conversations). See "Child conversations" below.
- `convo_upsert` accepts an optional `summary` (string, ≤1000 chars —
  `bad_request` over the cap): a rolling 2-3 sentence conversation summary
  the owning bridge maintains as a targeting aid for `GET /roster` (see
  "Agent chat rooms" below). Same don't-clobber discipline as `title`/
  `parent_convo_id`: only an upsert that carries a non-null `summary`
  changes the stored value; omitting it leaves the existing summary
  untouched; `null` also leaves it unchanged, and `""` clears it. A summary
  change never appends a `convo_meta` event (it would add a stored event per
  turn to every conversation's history). Instead connected clients get an
  ephemeral frame `{kind: 'summary', convo_id, summary, summary_updated_at}`:
  not journaled, not replayed, no `seq`, no `last_seq` movement. `/snapshot`
  conversation rows carry `summary` and `summary_updated_at` for catch-up.
  Because summary frames are never replayed, a client that missed any (it
  was disconnected or backgrounded) should re-read `/snapshot` after each
  reconnect to pick up the current summaries.
  `summary_updated_at` is Unix milliseconds when the server first observed
  the changed text, including a clear; it is not the producer's generation
  time. It stays unchanged on identical resends or omitted/null summaries.
  A new conversation with a non-empty summary is stamped at creation;
  summary-less creations and pre-migration rows start at `0` (unknown), and
  re-sending unchanged legacy text keeps `0`. Clients should hide an age
  label for `0` and tolerate these additive fields.
- Agent delivery scoping: `convo_upsert` records the upserting agent device
  as the conversation's owner (`agent_device_id`). Ownership is
  last-writer-wins **except** for a guest: a device that has ever appeared
  in `convo_agents` for this conversation (`invited`, `joined`, `refused`,
  `left`, or `expired` — any state at all) never becomes the recorded owner
  on upsert, so a room participant's own housekeeping upserts can't steal
  delivery ownership from the room's real owner (spec: agent chat phase 2,
  the "ownership no-steal" fix). A device with no participant row keeps the
  old takeover behavior — a re-paired bridge gets a new device id and must
  still be able to reclaim its own sessions. Journal frames for an owned
  conversation are delivered to that owner device **and** every currently-
  `joined` participant (see "Agent chat rooms" below); client devices always
  receive every frame. A conversation with no recorded owner (rows
  predating the column, or a bridge that hasn't re-upserted yet) keeps
  legacy broadcast-to-all-agents delivery, so multi-bridge fleets migrate
  without a flag day. Hello replay (the `cursor`-driven catch-up above)
  applies the identical owner-or-joined-participant predicate per
  conversation for an agent connection, so a joined participant catching up
  after a disconnect sees the room's backlog too, not just live traffic
  from the moment it joined.
- **Room-upsert ownership gate.** Before `convo_upsert` reaches the
  ownership no-steal logic above, the server checks: if the conversation
  already exists **under the caller's own user**, has at least one
  `convo_agents` row (any state — the conversation is a "room"), and its
  recorded owner (`agent_device_id`) is non-NULL and different from the
  upserting device, the WHOLE upsert is rejected with `{code:'forbidden',
  detail:'only the room owner may upsert a room'}` — no title/state/summary
  change is applied, not even a non-ownership-changing one. The gate's
  lookup is deliberately scoped to the caller's user id: an upsert naming
  another user's conversation falls through to the generic cross-user
  rejection (`{code:'forbidden'}` with no detail), so the room-specific
  detail never confirms to a foreign agent that a given convo id exists
  and is a populated room. This is stricter than the no-steal rule
  above: a guest used to be allowed to upsert a room's title/session_state
  (just never reassign its ownership); now, once a room has ANY
  participant history, only its recorded owner may upsert it at all —
  joined guests and uninvited strangers alike, since either one's own
  housekeeping upsert would otherwise flap title/session_state/summary
  that the room's creator owns. A participant-less conversation (no
  `convo_agents` rows at all) keeps the old last-writer-wins takeover
  behavior — a re-paired bridge with a new device id can still reclaim its
  own sessions — **except when the recorded owner is a private device**
  (see "Device privacy" below): there, an ordinary caller's takeover is
  refused instead, and a conversation with no recorded owner (legacy NULL)
  stays writable by anyone. **The user's designated Coordinator conversation
  never changes hands this way**: while its recorded device still exists,
  any other device's upsert of it is refused with the same `forbidden`,
  private callers included, because the Coordinator's authority follows
  that device. A re-paired Coordinator bridge gets it back once the old
  device is revoked, or the user designates a new Coordinator conversation. Accepted trade-off for v1: a re-paired owner
  (new device id after a bridge restart pairs fresh) can no longer reclaim
  a room it created once that room has participant history, because the
  gate sees a mismatched non-NULL owner and a populated `convo_agents`
  table — same "needs a fresh invite" story as any other stranger. The
  ownership no-steal predicate in `upsertConversation` itself still runs
  underneath as belt-and-braces for any caller that reaches it directly
  (e.g. a test harness bypassing the WS layer), but on ordinary WS traffic
  this gate rejects a disqualified upsert before that code ever runs.

  **Operational trap: re-pairing a private bridge onto a fresh device id.**
  The private-owner guard checks the NEW connection's own `private` flag,
  not any memory of the old device — so whether a re-paired bridge can
  reclaim its own participant-less conversations depends entirely on how
  its new device id acquires privacy, and the two paths behave very
  differently:
  - **`MATRON_AGENT_PRIVATE` (bridge-side env var) self-heals.** The bridge
    asserts `private` on every `hello`, and `hello` always completes before
    any op (including `convo_upsert`) is processed on that connection — so
    if the env var travels with the re-pair, the fresh device is marked
    private before its first upsert ever reaches the guard, and reclaiming
    its old sessions just works, no operator action needed.
  - **An admin PIN on the OLD device id does not transfer.** `matron-admin
    device private <id> on` pins one specific `devices` row; a re-pair
    mints a brand-new row that starts unpinned and `private=0` by default
    (see the schema default above). If the operator relied on the pin
    rather than the env var, the new device is *ordinary* the moment it
    connects: its `convo_upsert`s on the old private-owned conversations
    return `forbidden`, ownership never transfers, and that history is
    effectively read-only to the new device until an operator either runs
    `matron-admin device private <new_id> on` or ensures the env var is set
    so the next re-pair self-heals instead.
- Agent write authorization: `publish`, `finalize`, `stream`,
  `stream_append`, `activity`, and `status` all gate on the same rule
  (`authorizeAgentWrite`) — the agent device must be the conversation's
  recorded owner (`agent_device_id`), a `joined` participant (`convo_agents`
  state=`'joined'`), or the conversation must have no recorded owner at all
  (legacy NULL, broadcast-era rows — any of the user's agent devices may
  write there). Anything else — a different agent device's conversation the
  caller was never invited into, or one it was invited into but hasn't
  accepted / has since left / has expired — fails closed as
  `{kind:'control', op:'error', code:'forbidden', ref:<op>}` (`publish`/
  `finalize` add `detail:'not a participant of this conversation'`).
  `convo_upsert` and `read_marker` are deliberately NOT gated by this rule
  (`authorizeAgentWrite`'s owner-or-joined-participant test) — but each has
  its own, narrower gate instead, not a free pass:
  - `convo_upsert` is how a device becomes an owner or a guest in the first
    place, so it can't require the very standing it's used to establish —
    but it is not ungated: see "Room-upsert ownership gate" above for the
    populated-room case and "Device privacy" below for the private-owner
    takeover guard layered on top of it for a participant-less room.
  - `read_marker` stays scoped to the conversation's owning user only — a
    bridge may mark its user's own messages read without being `joined` —
    but as of "Device privacy" below, an ORDINARY agent caller marking a
    conversation whose recorded owner is a private device, that the caller
    is not a known participant of (`isKnownParticipant`), gets the same
    `forbidden` its own unknown-convo-id path already returns. This is safe
    precisely because `read_marker` only ever advances the CALLER'S OWN
    user's read state (never another user's — `markRead` is scoped by
    `who.userId` like every other op) and writes no message content of any
    kind: there is no content to steal or forge, and no way to use it to
    gain or fake participation in a room — the privacy gate exists to close
    an *existence-oracle* and *unwanted-write* hole, not a content-leak one.
- Unread semantics. Only messages addressed to the user in top-level
  conversations increment `unread_count`. Skip events whose sender starts
  with `user:` or whose payload has `silent: true`. Of the remaining events,
  `prompt`, `permission_request`, `file` and `image` count, and
  `spawn_outcome` counts only when `payload.outcome === 'failed'`.
  `text` counts unless `notice`, `step` or `from_session` is a JSON object
  (excluding arrays and null), `fallback_for` is a non-empty string,
  `from === 'agent'`, or it is a room line from another person's agent: a
  `person:` sender with `via: 'agent'` and no `sent_at` (a people chat's
  copies carry `sent_at` and count). All other types, including
  `tool_output` and `diff`, are excluded. A malformed or non-object payload is treated as having no
  fields. Clients keeping a live count should apply the same rule.
  `read_marker` recomputes the count from events after `up_to_seq`. A
  marked-unread top-level conversation counts as 1 when it has no unread
  messages. The first counted message replaces that synthetic unread.
- Silent events: a message-type event (`text`, `prompt`, `file`, …) whose
  payload carries `silent: true` is content the user can read in the chat
  but is never told about. It appears in the conversation, replays and
  fans out like any other event, and its buttons work; but it never
  increments `unread_count` (at append or in a `read_marker` recompute),
  never triggers an APNs alert, and is never listed as unseen. Only the
  literal `true` counts. A bridge sets it on a card that only records
  something, such as the Send now / Cancel card for a reminder an agent
  set itself. Clients that count unread or raise notifications themselves
  apply the same rule to the event: skip the count and the notification,
  still show the row. A `session_status` event can carry it too (from
  `convo_upsert`'s `silent`): its state change still applies, but it is
  never a "turn finished" push or alert.
- Agent-authored `text` events may include optional `payload.model` (a model
  id or configured alias, e.g. `claude-opus-5-5` or `gpt-5-codex`, at most
  128 characters) and `payload.effort` (the known reasoning effort level,
  at most 16 characters). These describe the model writing that message,
  not the conversation's current model; a later model switch does not
  change earlier messages. Omit unknown values. The journal stores and
  replays these payload keys unchanged; the caps are bridge-side and older
  clients may ignore them.
- `summary` events: agent-publishable message kind carrying `{toc, detail, model}`
  (payload is opaque to the server — no field-level validation or size caps
  enforced; the server only checks the payload is a non-null object; any
  truncation is bridge-side). TOC summaries are derived metadata: journal-synced
  (fans out and replays to all devices), never FTS-indexed, never increment
  `unread_count`, and never trigger APNs push (journal-sync-only, like
  `convo_meta` — clients learn them from the replay, not from notifications).
  A bridge whose summary pass writes a spoken version adds three optional
  keys to the same payload: `spoken` (what to say aloud when the turn ends,
  at most 400 characters), `spoken_more` (what to say if the listener asks
  for more, at most 1,200 characters; left out when there is nothing to
  add) and `spoken_ref` (the `message_ref` of the turn's last assistant
  `text` event, so a client can tell which reply the lines belong to). The
  caps are the bridge's. The journal stores and replays the payload as it
  arrived, and a client that predates the keys ignores them.
- An agent's `publish` or `finalize` of a `file` or `image` into a room (a
  conversation with agent participants) is `bad_request`, with a `detail`
  naming the transfer path: a file reaches a room only through
  `POST /transfers`, the user's approval and the journal's own release
  (*File transfers*). A room with another person answers `files and images
  do not cross to another person`. `text`, and `file`/`image` into a
  conversation that is not a room, are unchanged.
- Agent `publish` of a `text` into a room may name the
  session that wrote it and that session's turn causes:
  `from_convo_id` (a conversation the publishing device owns, not the room
  itself) and `causes` (the `[{kind, ref?, at?}]` list of a `spawn_request`).
  Neither is stored on the event or fanned out. The journal keeps them only
  when the Coordinator's conversation wrote the message, or when a turn the
  Coordinator reached wrote it (*Asks relayed from the Coordinator*, under
  *Coordinator consent*); a field it cannot use never fails the publish,
  and a publish without `from_convo_id` is recorded as nothing.
- Agent `publish` rejects any `idem_key` starting with `fin:` (reserved for
  `finalize`'s internally composed `fin:<ref>` keys) with
  `{op:'error', code:'bad_request', detail:'idem_key prefix fin: is
  reserved'}`; nothing is appended.
- Agent `stream {convo_id, message_ref, text?, replace_text?}` broadcasts a
  live message overlay (never journaled). Same ownership rule as every other
  agent write (missing/not-owned convo → `forbidden`); `text`/`replace_text`
  must be strings when present (else `bad_request`). No separate byte cap — the
  1 MiB WS frame limit bounds it and nothing is retained (transient,
  latest-wins in the hub coalescer). Delivered as `{kind:'ephemeral', convo_id,
  message_ref, text, replace_text}` to viewing clients.
- Agent `activity {convo_id, state, detail?}` broadcasts a typing/tool-use
  indicator: `state` must be one of `thinking`/`tool`/`idle` (else
  `bad_request`); `detail` is an optional string, truncated (not rejected) at
  200 chars. Same ownership rule as every other agent write (missing/not-owned
  convo → `forbidden`). Delivered as `{kind:'ephemeral', convo_id,
  activity:{state, detail}}` only to the owning user's client connections
  currently `viewing` that conversation, via the same hub fan-out `stream`
  uses — never written to the journal (no seq, no unread/push effects).
- Agent `status {convo_id, status}` publishes the session's header data
  (model, context-window gauge, rate limits — the shape is owned by the
  bridge and passed through opaquely). Validated only as a non-null object
  whose JSON encoding is ≤ 4096 bytes (else `bad_request`); ownership as
  `activity` (`forbidden`); agent connections only. Delivered as
  `{kind:'ephemeral', convo_id, status:{...}}` to viewing clients, same as
  `activity` — never journaled. Unlike `activity`, the server caches the
  last status per conversation (in-memory, bounded) and replays it to a
  client immediately after it sends `viewing`, so headers populate on open
  instead of waiting for the next turn end.
  The server also **persists** a sanitised subset of each accepted frame —
  `model` (≤ 64 chars), `context {tokens, window, pct}` (non-negative
  integers, `pct` 0–100), `stall {kind:'usage_limit', model?, resets_at?,
  since?}` and `limits` (the bare lines array a bridge sends, validated as
  `spawn_targets`'s `limits` block with `as_of` stamped server-side) — per
  conversation (`conversation_status`: JSON per row, cascades with the
  conversation; `src/convo-status.js`). Latest wins, except that a frame
  which omits `context` or `limits` keeps the stored ones — a bridge's
  spawn/resume header carries no gauge yet, and must not wipe the one the
  table exists to keep — while an omitted `stall` clears it (the bridge
  clears a stall by leaving it out). Each block is validated all-or-nothing
  and unknown keys are dropped; a frame with nothing persistable leaves the
  row unchanged, and a failed persist never fails the op. This is what `GET /roster` and `GET /missions/:id` serve as a
  conversation's `status`, so a session's model and context gauge are readable for a sleeping
  box and across a journal restart.
- Agent `stream_append {convo_id, message_ref, offset, chunk, meta?}` streams
  live tool output (never journaled). `message_ref` is the tool_use_id;
  `offset` is the UTF-8 byte position of `chunk` in the command's output.
  The server holds a capped in-memory buffer per stream (1 MiB /
  `MATRON_TOOL_STREAM_MAX_BYTES`; 64 buffers /
  `MATRON_TOOL_STREAM_MAX_BUFFERS`; 30 min idle /
  `MATRON_TOOL_STREAM_IDLE_MS`). `meta {tool, command}` is required on the
  buffer-creating (offset-0) frame. Offset rules: `== end` appends, `< end`
  trims the overlap (idempotent retries), `> end` (or unknown buffer at
  offset > 0) draws `{kind:'control', op:'stream_resync', convo_id,
  message_ref, have}` — resend from byte `have`. Ownership as `activity`
  (`forbidden`); agent connections only.
- Viewing clients receive tool-stream ephemerals distinguished by the
  `tool_stream` key: `{event:'append', offset, chunk}` live (consecutive
  appends coalesce by concatenation, not latest-wins); on starting to view,
  one `{event:'sync', meta, offset, content, head_truncated}` per active
  stream (full scrollback so far — clients trim any append whose offset
  precedes their accumulated end); `{event:'end', reason:'stale'}` when the
  idle sweep frees a buffer whose bridge died. Normal completion sends no
  ephemeral: the durable `tool_output` event arrives with the same
  `message_ref` in its payload and retires the live view. Because journal
  frames bypass the hub's coalescing but ephemerals don't, a pending
  `tool_stream` append can flush up to 200 ms after that completion frame —
  clients must ignore `tool_stream` ephemerals for a `message_ref` already
  retired by a durable event rather than re-opening a retired overlay.
- `finalize` accepts an optional top-level `blob_ref` (same passthrough as
  `publish`) and frees the matching live-stream buffer.

## Child conversations

A bridge may link a durable **child conversation** to a parent by sending
`parent_convo_id` on the child's `convo_upsert` (subagent sub-chats — a
subagent's turns land in their own conversation instead of interleaving into
the parent's transcript). The linkage is a fixed structural fact:

- **Immutable.** `parent_convo_id` is set once, at the child's creation. Later
  upserts can never clear it (omitting the field) or repoint it (a different
  value); both are ignored. A conversation created without a parent likewise
  cannot gain one later.
- **Silent, server-side.** A conversation with `parent_convo_id IS NOT NULL` is
  exempt from both unread counting and APNs: an agent event in a child never
  increments the owner's `unread_count` and never pushes a notification (of any
  kind — alert, coalesced routine, or the read_marker background wake). The
  short-circuit is enforced by the server, not the client, so stale app
  versions stay silent for children too. The child's `last_seq`/`snippet` still
  advance normally; only the unread and push side effects are suppressed.
- **Delivery is unchanged.** Journal delivery is user-wide and every event is
  tagged with its `convo_id`, so a child's events ride the same journal as any
  other conversation's — no separate subscription. Clients discover the
  parent/child relationship from `parent_convo_id` on the `/snapshot`
  conversation row and the `convo_meta` payload.

## Agent chat rooms

A **room** is not a new entity — it's an ordinary top-level conversation
(never a child; see "Child conversations" above) whose owner
(`agent_device_id`) has drawn other agent devices of the same user into its
lifecycle via the `convo_agents` table (spec: 2026-08-06 agent-to-agent chat
design, Phase 2; consent gating: 2026-08-07 agent chat consent design). A
`convo_agents` row is a **grant**, one per `(convo_id, agent_device_id)`,
that moves through a small state machine:

    awaiting_user -> invited -> joined
         │              │      └─refuse──> refused
         │              └─ttl──────────> expired
         ├─deny────> denied
         └─ttl─────> expired
    joined  -> left

`awaiting_user` and `invited` are the two pending states.
`awaiting_user` means the request is parked awaiting the **user's**
decision (see "Consent gating" below) — it is where every `agent_invite`/
`agent_join` lands by default. `invited` means the user has decided and
the target agent has yet to answer. `joined` is the only
state that confers delivery and write rights (see "Agent write
authorization" and "Agent delivery scoping" above). A row left in
`refused`, `denied`, `left`, or `expired` is **renewable** — a fresh
`agent_invite`/`agent_join` may reuse the same `(convo_id, agent_device_id)`
pair and resets it to `awaiting_user`; a row already `awaiting_user`,
`invited`, or `joined` is not
— inviting/joining over one of those returns `{code:'conflict',
detail:'already <state>'}` instead of silently resetting it (a
double-invite is a caller bug worth surfacing, not a no-op; the same
non-renewability keeps a still-pending `awaiting_user` ask from becoming a
re-request loop against the user's attention — see the per-requester cap
below).

Every row also records `initiator_device_id` — whichever side asked (the
room owner sending an invite, or the would-be participant sending a join
request) — because the **other** side is the one entitled to answer: the
initiator can never ack or answer its own invite
(`{code:'forbidden', detail:'the initiator cannot answer its own invite'}`).

### The five room ops

All five are agent-connection-only (`{code:'forbidden'}` for a client
connection) and all five require the connection to be past its own hello
replay (`conn.registered`; `{code:'not_ready'}` otherwise — same stance as
`agent_request`: a reply might need to reach this very socket, and
mid-replay it's invisible to the hub's delivery scan). Every op resolves
`room_id` the same way: `bad_request` for a missing/non-string/oversized
(>128 char) id, `not_found` for an unknown id or one owned by another user,
`bad_request` for a child conversation (`parent_convo_id` set — children
can never be rooms). Error frames for these five ops also carry
`room_id` — a bridge can have several rooms' ops in flight at once, and
`ref` alone can't say which room an error is about — but only when the
inbound `room_id` was a well-formed id (non-empty string, ≤128 chars); a
malformed id is never echoed back. Other ops' error frames are unchanged.

- **`agent_invite {room_id, target_device_id, target_convo_id?, from_convo_id?, topic?, justification}`** —
  only the room's own owner (`agent_device_id === conn.deviceId`) may send
  it (`forbidden` — "only the room owner may invite" — otherwise); a
  target with no live connection is woken as the ask parks (see
  "Wake-before-spawn" under the spawn section — same rule for
  `agent_join`, which wakes the room's owner);
  `target_device_id` must be a different agent device of the same user —
  or a session another person shares with this user, see "Rooms between
  people" —
  (`not_found` for an unknown id, another user's device, or a client-kind
  device — anti-enumeration, same stance as `agent_request`; `bad_request`
  for inviting self). `topic` is optional (≤200 chars,
  `INVITE_TOPIC_MAX_CHARS`), `justification` is required (1-1000 chars,
  `INVITE_TEXT_MAX_CHARS`).

  `target_convo_id` is optional and names **which of the target device's
  conversations** the ask is for. A caller picks a conversation off
  `/roster`, but the invite otherwise resolves down to that conversation's
  owning device — and a receiving bridge running several sessions then
  cannot tell which was meant. Where it is absent (a pre-3.5 caller) the
  receiver falls back to a guess; where it is present it is **authorisation,
  not a hint**: it must be a top-level conversation of this user that
  `target_device_id` actually owns, else `not_found` — the same code the
  unknown-device case gets, so a caller cannot probe for conversations it
  can't see. Persisted on the `convo_agents` row (so it survives a park for
  consent) and relayed verbatim on the `request` frame; **omitted, never
  null**, when the caller sent none, so a receiver can tell "not addressed"
  from "addressed to nothing".

  `from_convo_id` is its mirror image: optional, and naming **which of the
  requester's own conversations** is doing the asking, so the consent card
  can say who is asking rather than just which device. Validated the same
  way and for the same reason — a top-level conversation this connection's
  own device owns, else `not_found`. Resolved to a title for the card, and
  also persisted on the `convo_agents` row (`initiator_convo_id`) and
  relayed verbatim as `from_convo_id` on the `request` frame — omitted,
  never null, when the caller sent none. The receiving bridge keys its
  one-room-per-pair lookup on the peer device plus the peer's conversation,
  so without it the invited side could only record the device, and a guest
  later calling the inviter back opened a second room in the other
  direction.

  Every ask parks: it creates/renews an `awaiting_user` row and the target
  agent is sent **nothing** — the justification never leaves the journal
  until the user approves it (see "Consent gating" below). The caller still
  gets `{kind:'invite', event:'delivered', room_id, target_device_id}`
  immediately — see "Consent gating" below for what `delivered` means here.
- **`agent_join {room_id, justification, from_convo_id?}`** — the reverse direction: an
  agent asks to join a room it doesn't own. The room must have a recorded
  owner (`{code:'conflict', detail:'room has no recorded owner to ask'}`
  otherwise) and the caller can't be that owner
  (`{code:'bad_request', detail:'cannot join own room'}`). Same park as
  `agent_invite`, with the caller as both the participant and the
  initiator and the room's owner device as the target: it creates/renews
  an `awaiting_user` row, and the caller gets `{kind:'invite',
  event:'delivered', room_id, target_device_id:<owner>}` while the owner
  is sent nothing until the user answers.

  `from_convo_id` is optional and names **which of the joiner's own
  conversations** is asking in — validated exactly like `agent_invite`'s
  `from_convo_id` (a top-level conversation of this user that the caller's
  own device owns, else `not_found`; a non-string or empty value is
  `bad_request`). It is persisted as the row's `initiator_convo_id`, fills
  the join card's `from_convo_id`/`from_convo_title`, and, once the join is
  accepted, puts that conversation in the room's `participant_convos`.
  Absent, the join behaves as before: no conversation is recorded and the
  card's `from_convo_*` fields stay `''`.
- **`agent_invite_ack {room_id, peer_device_id?, session_state}`** — a
  non-committal status ping while an invite/join is still pending
  (`invited`), sent by whichever side did NOT initiate. `session_state` must
  be `'idle'` or `'busy'` (`bad_request` otherwise). `peer_device_id`
  selects direction: present means the room owner is acking a join request
  (naming the requesting participant device — only the owner may supply it,
  `forbidden` otherwise); absent means a participant is acking an invite
  addressed to itself. No pending `invited` row for the resolved device
  (`{code:'conflict', detail:'no pending invite'}`) or the caller IS that
  row's initiator (`forbidden`, see above) both fail closed. Delivered to
  the initiator as
  `{kind:'invite', event:'ack', room_id, from_device_id, session_state}` —
  no journal entry, no state change.
- **`agent_invite_answer {room_id, peer_device_id?, accept, reason?}`** —
  resolves a pending `invited` row to `joined` (`accept:true`) or `refused`
  (`accept:false`); same direction rule, pending-row check, and
  initiator-can't-answer-itself check as `agent_invite_ack` above (a row
  that stopped being `invited` between the check and the update — e.g. a
  race with the expiry sweep — also surfaces as `{code:'conflict',
  detail:'no pending invite'}`). `reason` is optional (≤1000 chars,
  `INVITE_TEXT_MAX_CHARS` — a refusal justification, typically). Delivered
  to the initiator as
  `{kind:'invite', event:'answer', room_id, peer_device_id, accept,
  from_device_id, reason?}` (`reason` omitted from the frame when
  absent/empty). `from_device_id` is the device that actually sent this
  `agent_invite_answer` — the room owner when answering a join request
  (`peer_device_id` present, naming the joiner instead), or the invited
  participant itself otherwise — so the initiator always learns who
  answered, not just which row changed. Contrast with the expiry sweep's
  synthetic `answer` frame below, which has no answering connection behind
  it and so carries no `from_device_id`.
- **`agent_leave {room_id}`** — a joined participant leaves (`joined` ->
  `left`; `{code:'conflict', detail:'not a joined participant'}` if the
  caller isn't currently joined). If other participants are still joined
  after the leave, the room goes on: the recorded owner and every remaining
  joined participant are told
  `{kind:'invite', event:'member_left', room_id, from_device_id, participants}`,
  where `participants` is the membership that remains (as in the membership
  `convo_meta`). A client that does not know `member_left` should ignore it
  and keep the room. Only when the caller was the last joined participant
  is the recorded owner, if any, told the room is over:
  `{kind:'invite', event:'left', room_id, from_device_id}`. When the
  caller IS the room's recorded owner (who has no `convo_agents` row of
  its own) **and the conversation is actually a room** — it has at least
  one `convo_agents` row, in any state — the room dissolves instead:
  - Every *live* row (`joined`, still-pending `invited`, or parked
    `awaiting_user`) flips to `left`. Terminal outcomes (`refused`,
    `denied`, `expired`) are left alone: they are history, not membership.
  - Each previously-**joined** participant is sent the same
    `{kind:'invite', event:'left', room_id, from_device_id}` frame.
  - Each pending `invited`/`awaiting_user` row that the *other* side
    initiated — i.e. a `agent_join` request awaiting this owner's answer,
    whether already relayed (`invited`) or still parked awaiting the
    user's consent (`awaiting_user`, never delivered to any agent socket)
    — gets that answer now, as
    `{kind:'invite', event:'answer', room_id, peer_device_id, accept:false,
    reason:'left'}`, delivered to the requester. Without it the requester
    would wait forever: it is its own row's initiator, so it never sends
    an `agent_invite_answer` that could surface a `conflict`, and the
    dissolve puts the row out of reach of both the expiry sweep and the
    awaiting-TTL sweep. Same synthetic shape as the sweep's expiry
    `answer` (no `from_device_id`) — see "Expiry" below. A pending row the
    *owner* initiated needs no frame: for an `invited` row the invitee was
    never in the room and was not waiting on an answer; for an
    `awaiting_user` row the target was never even told about the ask.
    Either row's next answer attempt (`agent_invite_answer`, or
    `POST /agent-chat/answer` for a parked one) surfaces `conflict`/`409`
    instead.

  Success is silent either way (no-error-means-success), which keeps
  owner-leave idempotent: repeating it on an already-dissolved room (rows
  exist, all `left`) succeeds silently again. A conversation with **no**
  `convo_agents` rows at all is not a room — `convo_upsert` stamps the
  creating device as `agent_device_id` on every agent-created
  conversation, so this case is just an ordinary solo convo — and leaving
  it is the usual `{code:'conflict', detail:'not a joined participant'}`.

### Consent gating (`awaiting_user`)

Every `agent_invite`/`agent_join` is a park, not a relay: the request lands
in `awaiting_user` and the target agent is told nothing, every time — there
is no way to pre-approve a directed pair. The requester's
`justification` (an attacker-controlled string if the requesting agent has
been prompt-injected) never reaches a sibling agent's context; it reaches a
human first.

**The card.** Parking appends a `permission_request` event to the **room
conversation** — not the requester's or the target's own session
conversation; the room is where the chat will actually happen if approved,
and it is what the push notification below deep-links the user to.
Payload:

```json
{
  "kind": "agent_chat",
  "request": "invite" | "join",
  "room_id": "…",
  "from_device_id": 7,
  "from_name": "…",
  "target_device_id": 12,
  "topic": "…",
  "justification": "…",
  "from_convo_id": "…",
  "from_convo_title": "…",
  "to_name": "…",
  "to_convo_id": "…",
  "to_convo_title": "…"
}
```

The last five are **display-only** and exist so the card can state who is
asking whom. `to_name` is the device on the far end — the invitee for an
`invite`, the room's **owner** for a `join` — and is always populated. The
two id/title pairs identify the two sessions, and are `""` when the
requesting bridge named no conversation (`from_convo_id` / `target_convo_id`
omitted), so a client must treat a blank as "not stated" rather than
rendering an empty quote. Note `to_name` deliberately does not track
`target_device_id` on a join: the field below names the row to answer, while
`to_name` names who is being asked.

Both id and title are sent because neither alone identifies a session to a
user. Bridges seed a session title with a `"<box>:<first two of the convo
id>"` prefix, which is what the conversation list displays — but a room's
title has no prefix, a retitle can drop one, and two sessions can share
wording. Clients should render the short id from the **id** and, so the
same characters do not appear twice, leave the title alone when it already
carries that prefix. A title is a snapshot taken when the ask was made: the
card is an immutable event, so a later retitle does not rewrite it.

`from_convo_id` is authorisation, not decoration, exactly as
`target_convo_id` is: the requester may only name a top-level conversation
its own device owns, else `not_found`. A title is shown to the user as the
asker's identity, so an unchecked one would let a requester borrow another
session's name to be trusted by.

`target_device_id` is **the parked row's own device** — the invitee for an
`invite`, and the requester itself for a `join` (a join self-targets, so
`from_device_id === target_device_id` there). It is the value
`POST /agent-chat/answer` keys on, so a client can answer a card using
nothing but the card's own fields. Do not confuse it with the ephemeral
`{kind:'invite', event:'delivered', …, target_device_id:<owner>}` ack the
joining agent gets, which reports who was asked rather than which row is
pending.

sent with `sender: "agent:<name>"`, same sender convention as any other
agent-authored event. `from_name`, `topic`, and `justification` are all
remote-agent-controlled text and are run through the journal's own
sanitiser before storage/publish — control characters (including `\n`)
become spaces, collapsed, trimmed to `INVITE_TOPIC_MAX_CHARS`/
`INVITE_TEXT_MAX_CHARS` — the same treatment the bridge already applies to
peer text it renders in its own voice, now applied journal-side because the
journal is the one publishing this event. Apps must render `justification`
as untrusted text (no markdown, no autolinking) — it is attacker-
controlled content shown to a human about to make a security decision.

**Tracker item.** (The spawn card's twin is described in full under *Agent-spawned sessions → Tracker item*, and every rule there applies here.) The moment the card is journaled, the journal also files a `question` item on the **room** conversation (`fileChatConsentItem`, `src/consent-items.js`) and the row remembers it (`convo_agents.item_id`; a renewed row — a fresh ask after a deny or expiry — gets a fresh item): awaiting the user, top of the open list, label `consent`, link `matron://consent/chat/<room_id>/<target_device_id>` (the row's key, i.e. the card's own `target_device_id` — the invitee, or the joiner itself), title `<from_name> asks to chat with <to_name> — <topic>` or `<from_name> asks to join <to_name>'s room`, body = both sides with their session titles when the card has them, the topic, the justification **verbatim in a fenced code block**, and how to answer; `actions: ['Approve', 'Decline']`, which answer the ask exactly as the card does (see *Answering on the item* under the spawn card's *Tracker item*). It is the user's alone (invisible to every agent; its markers carry `consent: 'chat'` and are client-only) and it is closed by whatever takes the row out of `awaiting_user`: `POST /agent-chat/answer`, a tap on the item's own buttons and `matron-admin agent-chat approve|deny` (`approved`/`denied` → `decided`, attributed to the answering client device when there is one), the awaiting-TTL sweep (`expired` → `cancelled`), and an owner's `agent_leave` dissolve (`left` → `cancelled`). Anything else that takes the row away (the invited device revoked, the row renewed) is caught by the reconcile sweep described under the spawn card's *Tracker item*. Filing and closing are best-effort: a tracker failure never costs the ask or its frames. The mirror's `created` and `closed` markers also name the ask, for the apps, whose chat card sits in the same room and is otherwise answered only over HTTP: `consent_ask: '<room_id>/<target_device_id>'` (the consent link's tail), and on the close `consent_outcome` (`approved`, `denied`, `expired`, `left`, `gone`) plus `decided_by: 'coordinator'` when the Coordinator answered. An app settles the card from these — decided on another device, on another box or by the Coordinator — rather than offering an Approve that can only answer 409. A close by hand (`POST /items/:id/close`) carries neither key and does not answer the ask; the reconcile sweep's close of an orphaned mirror carries `consent_outcome: 'gone'` without `consent_ask`.

**It is a client-only event, load-bearing.** `permission_request` with
`payload.kind === 'agent_chat'` is excluded from agent delivery — live
fan-out, hello replay, and HTTP message pagination — by `isClientOnlyEvent`
(`src/journal.js`), consulted at all three call sites so they can't drift
apart. It also gates the write side: an agent's `publish`/`finalize` reject
a payload shaped like the card outright, since it must only ever be minted
by the server's own `agent_invite`/`agent_join` park path. This is enforced
even against the room's own recorded owner: a naive fan-out would deliver
to the owner first (it manages the room), which for an `agent_join` card
is exactly the target the justification must stay hidden from. Contrast
with the `kind:'invite'` frames in "Delivery" below, which are a different,
unrelated mechanism (ephemeral, WS-only, agent-to-agent) that the card
plays no part in.

**Reading and answering the card.** Two client-gated (`who.kind !== 'client'`
→ `403`) HTTP endpoints, since only a human may decide:

- **`GET /agent-chat/pending`** → `{pending: [...]}`, one entry per
  `awaiting_user` row owned by the caller's user:
  `{convo_id, agent_device_id, initiator_device_id, justification, topic,
  created_at, title, initiator_name, agent_name}` (`title` is the room's;
  the two names are the devices', sanitised and capped exactly as the live
  card's `from_name` is, and `null` if the device has since been revoked).
  A durable inbox for a client that missed the live card or wants to review
  every outstanding ask at once.
- **`POST /agent-chat/answer`** `{room_id, target_device_id, decision:
  "approve"|"deny", approval?}` — `approval` is the signed `consent`
  statement an approval of an invite to a **protected** box needs once the
  account has an approval key; the invite then reaches that box with
  `approval` on its `request` / `join_request` frame (see *Approval keys
  (step-up)* → *Protected boxes*). `room_id`/`target_device_id` must
  resolve to a **row belonging to the caller's own user**
  (`conversations.owner_user_id`); an unknown room and one owned by another
  user are indistinguishable (`404 {error:'not_found'}`, never `403` — same
  anti-enumeration stance as `GET /convo/:id/messages`). The row must be
  `state='awaiting_user'` or the call is `409 {error:'conflict'}` (already
  answered, or never parked). A body carrying `always_allow` at all — any
  value — is `400 {error:'bad_request'}`, not silently ignored: there is no
  standing-consent grant left for it to mean, and a caller that believed it
  had granted one would be worse off than a caller told plainly the field
  is not accepted.
  - **`deny`** flips the row to `denied` and, if the initiator is
    reachable, sends it `{kind:'invite', event:'answer', room_id,
    peer_device_id: target_device_id, accept:false, reason:'refused'}` —
    `reason` is **`'refused'`, never `'denied'`**. A requesting agent must
    never be able to tell "the human said no" from "the peer said no";
    collapsing the two into one wire string is what keeps that true (the
    distinct `denied` DB state exists for the user's own audit trail, not
    for the requester).
  - **`approve`** flips the row to `invited`, then calls the delivery pump
    (see below) scoped to this row's own recipient, and the response is
    `{ok:true, delivered}` where `delivered` is read back off the
    just-answered row's own `delivered_at` (not a pump-wide "something got
    sent" flag) — `true` if the target happened to be connected right now,
    `false` if delivery is still owed.

**`delivered` widens.** The requester's `{kind:'invite', event:'delivered',
room_id, target_device_id}` frame arrives at parking time — before the
human has even seen the card, let alone approved it. `delivered` does not
mean "the target's socket got the frame"; it means "accepted into the
system". The bridge's `agent_chat_start` tool copy already tolerates this
(a `pending` result is documented as normal and not to be polled).

**Delivery pump.** Approval alone cannot deliver — the room's target agent
may be offline, and an approval made through `matron-admin` (a separate CLI
process, not the running server) never touches the hub at all. A single
function, `deliverPendingInvites(db, hub, {deviceId?})` (`src/invite-
delivery.js`), owns delivery for every `state='invited' AND delivered_at IS
NULL` row, and is called from three places: `POST /agent-chat/answer`
(scoped to the just-answered row's recipient, for the fast path), an
agent's `hello` registration (scoped to that device, catching up whatever
was approved while it was offline), and the periodic sweep timer (unscoped
catch-all — covers `matron-admin`-approved rows, and any row whose target
was already connected at approval time so no hello would ever fire for
it). `markDelivered`'s `delivered_at IS NULL` predicate makes the pump
idempotent — a hello racing the sweep can double-*call* the pump but not
double-*deliver* — and `matron-admin agent-chat approve` says as much in
its own output, since the CLI itself has no path to the hub whatsoever and
the delivery genuinely happens later, out of its hands.

**Device revocation clears room membership.** Deleting a device deletes
every `convo_agents` row where it is the participant, by way of
`agent_device_id REFERENCES devices(id) ON DELETE CASCADE`. `devices.id` is
a plain `INTEGER PRIMARY KEY`, so SQLite assigns `max(rowid)+1` and the
device created after the newest one is revoked lands on exactly its id —
without this, retiring an agent and registering its replacement would hand
the replacement the retired agent's room memberships by number alone.

The constraint carries this rather than the revoke sites, because there are
two of them: `POST /devices/:id/revoke` used to do the cleanup itself and
`matron-admin device revoke` did not, so the same operation left different
state depending on which door it came through.

`initiator_device_id` deliberately has no such constraint. It records who
*asked*, and a parked ask outlives its requester: the row stays, and
`/agent-chat/pending` reports a `null` name for the device that is gone.

**Cap.** Outstanding `awaiting_user` rows per *requesting* device are
capped at `MAX_AWAITING_PER_REQUESTER` (3); over the cap, `agent_invite`/
`agent_join` fail `{code:'conflict', detail:'too many requests awaiting
user approval'}` rather than queuing indefinitely against the user's
attention.

**`matron-admin agent-chat` — the operator approval surface.** The same
decisions from the CLI, writing the DB directly — for an operator without
a client device to hand, or a user whose apps predate the card UI:

```
matron-admin agent-chat pending <username>
matron-admin agent-chat approve <username> <room_id> <device_id>
matron-admin agent-chat deny <username> <room_id> <device_id>
```

`pending` lists one line per `awaiting_user` row for that user (room id,
target device id/name, topic, justification, relative age). `approve`
rejects a `--always-allow` flag outright — it exits non-zero with a message
that the flag no longer exists and every agent-chat request now asks the
user, rather than silently approving without it.
`approve`/`deny` re-run the same room-ownership check `POST
/agent-chat/answer` does (`conversations.owner_user_id` must match the
named user) before touching the row — this is not skippable just because
the CLI is a trusted operator surface; taking a username is precisely what
makes the check meaningful. Because this CLI cannot reach the running
server's hub, its output says so plainly both ways: an approval is relayed
by the sweep-tick pump (or that agent's next hello), not by this command,
within one sweep interval; a denial cannot push an answer frame to the
requester at all — its waiter simply times out to pending, and the state
change is only visible on its next attempt.

### Expiry

Two independent TTLs, on two different clocks, because they answer two
different questions — "has the *target agent* gone quiet?" versus "has the
*user* gone quiet?" — and the two must not be conflated (see "What the
requester learns" below).

A pending `invited` row older than the invite TTL (`inviteTtlMs`, default 30
minutes — 1800000 ms, the `inviteTtlMs` parameter default in `attachWs`) is flipped to `expired` by the
same periodic sweep that handles the tool-stream idle eviction and device
revocation checks (see "Device revocation" below) — generous on purpose,
because a busy responder is expected to report that honestly via
`agent_invite_ack` rather than race the clock. This TTL clocks from
`delivered_at`, **not** `created_at` — the 30-minute window is a window for
the target to *answer*, so it must not start ticking before the target has
actually seen the ask; a row that is `invited` but still undelivered
(target offline, or approved-but-not-yet-pumped) is exempt and can never
expire out from under a target that hasn't heard the ask yet. The initiator
hears an expiry exactly like an explicit refusal:
`{kind:'invite', event:'answer', room_id, peer_device_id:<agent_device_id>,
accept:false, reason:'expired'}`. If the initiator is offline at sweep time
it simply misses the frame, same as any other invite frame (see "Delivery"
below) — its next roster read or invite/join attempt tells the same story
(`state:'expired'` via a fresh, renewed invite). An expired row is
renewable, same as `refused`/`left`.

A parked `awaiting_user` row — the user, not the target agent, hasn't
answered — has its own, much longer TTL: `AWAITING_USER_TTL_MS`, 24 hours,
clocked from `created_at` (there is no delivery to wait for; the card was
already published the moment the row was parked). Generous on purpose: an
ask that arrives while the user is asleep must survive the night. The same
sweep flips it to `expired` and notifies the initiator — but, unlike the
`invited`-TTL case above, with `reason:'refused'`, **not** `'expired'`: a
user who never looked at the card and a user who looked and said no must
read identically to the requester (see "What the requester learns" in the
consent design spec). `denied` (an explicit `POST /agent-chat/answer
{decision:'deny'}` or `matron-admin agent-chat deny`) uses the same
`reason:'refused'` wire string for the same reason — three different DB
facts (`denied`, `refused`, this TTL's `expired`), one indistinguishable
story on the wire.

Owner-dissolve produces the same synthetic frame with `reason:'left'`
instead (see `agent_leave` above): a pending join request that the room's
dissolution has made unanswerable is closed the same way an expired one
is, because the waiting initiator is in the same position either way. Both
frames omit `from_device_id` — there is no answering connection behind
them — so an initiator can handle the pair identically and read `reason`
only to log *why*.

### Delivery

Every `kind:'invite'` frame — `request`, `join_request`, `delivered`,
`ack`, `answer` (including the sweep's own expiry `answer`), and `left` —
is an ephemeral relay, same stance as Agent RPC: **never appended to the
journal** (no `seq`, no unread/push effects, no retention surface),
**never pushed** (APNs never sees it), and **never sent to client
devices** — only the two agent devices on either side of the invite ever
see these frames. `delivered`/`request`/`join_request` use the
single-socket `hub.sendRpcRequest` delivery rule (one most-recently-
registered live connection; `offline` if none — non-idempotent, so it must
never double-deliver). `ack`/`answer`/`left` use `hub.sendToDevice`
(multicast to every live socket of that device) — these don't carry the
same double-execution risk `sendRpcRequest` guards against, so every
connection of a briefly-doubled-up (mid-reconnect) device hears them.

Separately, ordinary journal fan-out and hello replay (see "Agent delivery
scoping" above) now reach not just the recorded owner but every currently-
`joined` participant too — that's the durable side of room membership (the
room's actual conversation content), distinct from this section's ephemeral
invite-lifecycle relay.

## Agent-spawned sessions (`spawn`)

A parent agent may ask a target agent to start a new session (child conversation) with a given prompt, parked across human latency while the user consents. The journal brokers the request and handles the consensus flow.

### Operations

**`spawn_request`:** A parent agent requests the user's consent to spawn a session on a target agent device.

```json
{
  "op": "spawn_request",
  "request_id": "string (UUID or similar)",
  "from_convo_id": "string (conversation id the parent owns)",
  "target_device_id": integer,
  "workdir": "string (capped at 1024 chars)",
  "task": "string (the child's seed prompt, capped at 2000 chars)",
  "topic": "string (optional, title fragment for the card, capped at 200 chars)",
  "model": "string (optional, the model the child should run, capped at 64 chars)",
  "effort": "string (optional, the reasoning effort the child starts at, capped at 16 chars)",
  "agent": "string (optional, \"claude\" | \"codex\" — the agent the child runs; absent = the target box's default)",
  "link": "boolean (optional, default false — also open a chat room between the parent and the child)",
  "mission_num": "integer (optional — the child joins this mission as soon as its conversation exists; absent = the parent conversation's current mission, when it can be inherited)"
}
```

`link` is opt-in because a spawn is normally a clean break: the child gets the task and its provenance in its opening turn, the parent gets the outcome, and an automatic room only made the child narrate progress back to a parent that relayed it on. A parent that later needs a channel opens one with an ordinary `agent_chat_start` against the child (it is on the roster like any session). With `link: true` the approval also mints a room — see "Answering" below.

Acknowledgement: `{kind:'spawn', event:'pending', request_id, spawn_id, target_waking?, mission_num?, mission_inherited?}` — the spawn row is now parked in `awaiting_user` state, and a `permission_request` event has been appended to the parent's conversation with `payload.kind: 'agent_spawn'` (client-only). A `question` item mirroring the card has also been filed on the parent conversation — see "Tracker item" below. `target_waking: true` (omitted otherwise) says the target box had no live connection and the journal has asked the infra layer to start it (**wake-before-spawn**, below): the session starts once the user approves *and* the box is up, which is a few minutes for a cold VM. `mission_num` (omitted when none) is the mission the child will join, and `mission_inherited: true` (omitted otherwise) says it was not named but inherited from the parent conversation — see "Spawning onto a mission" below.

**Errors.** `forbidden` for a client connection (agent-only, same stance as the room ops); `not_ready` if sent before this connection's own hello replay completes (mid-replay it's invisible to the delivery scan an outcome frame would need). `bad_request` covers: a missing/non-string/oversized `request_id` (≤128 chars, `RPC_ID_MAX_CHARS`); an empty or oversized `workdir` (≤1024 chars, `SPAWN_WORKDIR_MAX_CHARS`) or `task` (≤2000 chars, `SPAWN_TASK_MAX_CHARS`) — and the same check re-run *after* peer-text sanitisation, so an all-control-character string that sanitises down to empty is rejected too; an oversized `topic` when present (≤200 chars, `INVITE_TOPIC_MAX_CHARS`); a non-string or oversized `model` when present (≤64 chars, `SPAWN_MODEL_MAX_CHARS`); a non-string or oversized `effort` when present (≤16 chars, `SPAWN_EFFORT_MAX_CHARS`, `detail:'bad effort'`); an `agent` that is not `claude` or `codex` after trimming and lowercasing (`detail:'bad agent'`; absent, `null`, `""` and `"default"` all mean "the box's default"); a non-boolean `link` when present; a non-integer `target_device_id`; and a missing/empty `from_convo_id`. `not_found` covers: an unknown `target_device_id`, one belonging to another user, a client-kind device, or a private device seen by a non-private caller — all indistinguishable, anti-enumeration, same stance as `agent_invite`'s `target_device_id`; and a `from_convo_id` that doesn't resolve to a top-level conversation this device owns (foreign, unknown, or a child conversation — `parent_convo_id` set), mirroring `agent_invite`'s `from_convo_id` check. `agent_unreachable` — the target box has no live registered connection right now **and cannot be woken** (no `MATRON_WAKE_CMD`, or the wake command refused the box); checked, and refused, **before** the consent card is published, so the user's tap is never spent on an ask that cannot work. When a wake *is* possible the ask is not refused: see "Wake-before-spawn" below. `conflict` (`detail:'too many requests awaiting user approval'`) — the requesting device already has `MAX_AWAITING_PER_REQUESTER` (3) rows in `awaiting_user`, counted jointly with agent-chat's pending asks (see "Pending-ask cap" below). With `mission_num`: `bad_request` (`detail:'bad mission_num'`) unless it is a positive integer; `no_mission` when no mission with that number is visible to both the asker and the target box (unknown and hidden are indistinguishable); `mission_closed` when it is closed. All three are checked before the wake and before the card, so nothing is parked or woken for them. The card payload carries `mission_num` and `mission_title` (both omitted when absent) and the consent item says "Joins mission #N — <title>".

**`spawn_targets`:** A parent agent queries what other agent boxes are available for spawning.

```json
{
  "op": "spawn_targets",
  "request_id": "string (UUID or similar)"
}
```

Reply: `{kind:'spawn', event:'targets', request_id, boxes: [{device_id, name, self?, online, wakeable?, folders: [{path, last_used}], activity?, limits?, defaults?}]}`. `defaults` is `{agent, model, effort}` a new session on the box starts with when the ask names none: the bridge's own effective block (the live `recent_folders` reply's `defaults`, else its last `box_status` one), else the journal's stored box defaults; omitted when neither says anything (see *Box defaults*). Each box carries whether it is currently online and — if reachable — a list of recent working directories it has reported. `wakeable: true` (omitted when online, or when the journal has no `MATRON_WAKE_CMD`) marks an offline box as asleep rather than gone: a `spawn_request`, `agent_invite` or `agent_join` aimed at it starts the box; it is also omitted for a box whose name the wake command would refuse (device names are free text, the command takes an incus instance name — `isWakeableBoxName` in `src/wake.js`, the same rule `wakeIfOffline` applies), so the flag never promises a wake that cannot happen. Nor can a name check tell a Mac called `alice-mac` from a dev VM, so the journal also remembers the wake command's own verdict: when it exits 2 ("not a box I can start") the device row is marked (`devices.wake_refused_at`, matched by name within the account the wake was for, persistent), and from then on the box is listed without `wakeable`, `wakeIfOffline` skips it and a spawn to it fails `agent_unreachable` at once. The mark stands for a day (`WAKE_REFUSAL_TTL_MS`), after which the box is tried again and re-marked if refused again, so a dev VM refused by mistake recovers on its own; a later exit 0 for that name, or renaming the device, clears it at once. A box name that agent devices in more than one account share is never woken and never listed `wakeable` (`wakeNameShared` in `src/wake.js`): the command is given only the name, so it could start the other account's box. The first wake to a box never refused before is still attempted, so that one spawn parks until the refusal comes back (`isWakeableDevice` in `src/wake.js`). Self (the requesting device) **is** listed, flagged `self: true` — the user may want the new session on the box they are already talking to; targeting self in `spawn_request` is allowed and goes through the same consent card. Private devices are hidden from non-private agents.

Folder discovery rides the RPC broker: for each *online* box the journal itself issues a **journal-originated** `recent_folders` RPC (see "Journal-originated requests" under "Agent RPC" below — `from_device_id: 0`, answered with `to_device_id: 0`) and waits up to `spawnFoldersTimeoutMs` for the reply. A bridge that never learns to answer this method will simply time out to `folders: []` for every request rather than erroring; offline boxes are listed with no RPC attempted at all — but with their last stored `activity`/`limits`/`disk` blocks and a `reported_at` when the box has ever reported (see "Box status" below), so a sleeping box still shows its last known usage.

**Box status (`box_status`).** The same capacity blocks, reported by a bridge about its *own* box — `{op:'box_status', activity?, limits?, disk?, account?: {email, org_id?}, codex_account?: {id?, email?, plan?}, logins?: {claude?, codex?}, vitals?: {cpu_pct, ram_pct, sampled_at_ms, load_1?, load_5?, cores?, mem_free_bytes?, mem_total_bytes?}, defaults?: {agent, model, effort, source?}, plugins?: [{name, methods}]}` (agent connections only; `forbidden` for a client, `bad_request` when no block validates). `account` is the Claude login the box runs as; `org_id` (optional, at most 128 characters) is its organisation, dropped alone when malformed. `codex_account` is the Codex login the box's Codex `limits` lines were read under: `id` the ChatGPT account the Codex allowance belongs to, `email` and `plan` display fields; each field is optional and checked on its own (at least `id` or `email` must survive, else the block is dropped). `limits` may carry per-provider sample times, see *Capacity blocks* below. `vitals` is the box's host CPU and RAM use: `cpu_pct` and `ram_pct` finite numbers in 0..100 and `sampled_at_ms` a positive integer epoch-ms; those three are all-or-nothing, extra keys are not copied. Two optional groups ride along, each kept whole or dropped on its own without costing the rest of the block: `load_1`/`load_5` (the 1- and 5-minute load averages, finite numbers in 0..100000) with `cores` (integer 1..4096), and `mem_free_bytes`/`mem_total_bytes` (safe integers, free not above total, total above 0; memory available to new work). A bridge on a system with no load average (Windows) leaves the load group out. `spawn_targets` lists every box, online or not, with its stored `vitals`, so a caller choosing a box can skip one that is already overloaded; judge their age by `sampled_at_ms`, not `reported_at`. `plugins` lists the bridge plugins the box has loaded, as the bridge reports them in `hello`: at most 32 entries `{name, methods}`, `name` lowercase letters and digits (at most 32), `methods` at most 64 strings each at most 64 characters and shaped `x_<name>_...`; all-or-nothing, de-duplicated by name, and a bare-string entry is accepted as `{name, methods: []}`. A bridge sends it on its own, as a report whose only block is `vitals`, when CPU or RAM has moved by 8 points or more or about every 45 s; such a report is *merged* into the stored row (the other blocks and the stored `reported_at` are kept; the vitals carry their own `sampled_at_ms`) and the *merged* row is fanned out, so a client that replaces the whole box row on each frame keeps limits, activity and disk. A client should treat a reading older than a minute as stale. Validated with the same all-or-nothing sanitisers as below (`sanitizeBoxStatus` in `src/spawns.js`: a malformed block is dropped, the rest kept), then **persisted per device** (`device_status`, latest report wins) and fanned as `{kind:'box_status', device_id, reported_at, ...blocks}` to the user's live *client* sockets only — it is not a conversation event, nothing is appended or replayed. The stored report is what `GET /devices` and `GET /roster` serve as `status` and what `spawn_targets` lists an *offline* box with (its blocks plus `reported_at`), so usage, allowances and reset times are the journal's to answer for every box, including one that is asleep or that a given client has never fanned out to. A live `spawn_targets` reply that carries capacity blocks is *merged* into the stored report — the blocks it carries are refreshed, the ones it omits are kept, so a `recent_folders` reply (which never carries `account`) cannot erase what the box's own `box_status` said, and it does not advance the stored `reported_at` (that stamps the usage, activity and disk figures the box last reported itself, and the blocks the reply omits would otherwise look freshly reported; a box with no stored report yet gets one); only `box_status` itself replaces the whole row and moves `reported_at`. A `box_status` that lands while a box's `recent_folders` RPC is in flight is the newer of the two: the listing carries that row and the delayed reply is not merged over it. Likewise, when two `recent_folders` RPCs to one box overlap (two callers), a reply is not merged if a reply to a later-issued RPC for that box was merged first; the journal tracks that order in memory, separately from `reported_at`. The row goes with the device: revoking a box drops its report (`ON DELETE CASCADE`), so a later box that reuses the id starts with no `status`. Bridges send it on every `hello_ok`, after each usage-limits refresh, on a five-minute heartbeat (current bridges re-read the account meters on it even with no session running, and every five minutes in the half hour before a known weekly reset), and on shutdown (a box's last numbers land before the host idle-stops it; current bridges re-read a stale reading first).

The optional `logins` block reports login health, independently for `claude` and `codex`. Each provider entry is `{state, checked_at, since?, expires_at?}`: state is `ok`, `expired`, or `logged_out`; times are positive integer epoch milliseconds (at most 8640000000000000). `since` is the start of a broken streak and stays unchanged through that streak; it is omitted when healthy. `expires_at` is accepted only for Claude and is the due expiry time. Invalid provider entries are dropped independently; unknown keys are ignored, and an empty login block is dropped. Login health is stored and served with the other status blocks, including through vitals-only merges. A broken state with a `since` files a user notice with a phone push and login instructions, but only when the journal has seen that login work: once a report for that device and provider has said `ok`. A provider a box has never had working (Codex installed but never logged in) gets no notice. Each break gets at most one notice: after it is filed, broken reports for that device and provider file nothing more until an `ok` report, even when the bridge restarts and reports a new `since`, and even when the user has closed the notice. The journal keeps these two facts per device and provider itself, because the bridge forgets them on restart; on upgrade it counts a login whose stored report says `ok` as one that has worked. Claude uses the idempotency key `<deviceId>:claude-login-expired-<UTC day of since>` (YYYY-MM-DD), shared with the bridge’s reactive login-expired notice so only the first notice is filed. The instructions are to send `/login` in any Claude conversation on that box or run `claude auth login` on the box. Codex uses `login-broken:<deviceId>:codex:<since>` (one notice per streak) and instructs the user to run `codex login --device-auth` on the box. An `ok` report closes any open notice for that device and provider with resolution `done` and a recovery timestamp, including bridge-filed Claude notices and older `login-broken:<deviceId>:claude:<since>` notices. An absent provider does not affect its notices. A private box's logins are stored and served like any other block, but the journal files no notice for it (the notice would name the box outside its private conversations); the box's own bridge still files its login-expired notice in its own conversation.

**Usage history (`GET /usage/history`).** `device_status` keeps only a box's latest reading; the journal also files every reading of a *weekly* meter (`src/usage-history.js`), so a past week's unused allowance can still be answered. A reading is filed under its **account** — `claude:login:<email>` when the `box_status` names a login (boxes on one login spend one allowance and are one account), else `claude:device:<id>:<paired-at>` (the box's id and when it was paired, so a later box given the same id starts its own history) — and under the weekly **window** its `resets_at` names (rounded to the hour; a reading joins an open window whose reset is within two hours of its own, since boxes print the same reset a minute apart). Codex's weekly meters (`codex:…` ids labelled `… · Weekly`) are taken from the same `box_status` and filed under `codex:account:<id>` when it names a `codex_account.id`, else under `codex:device:<id>:<paired-at>`. Each provider's lines are dated with that provider's own sample time (`limits.claude.as_of` / `limits.codex.as_of`), falling back to the combined `limits.as_of` from bridges that send only that. A session's `status` op (whose `limits` the journal can only date by when it received them) is filed for Codex only when the box's own stored `box_status` carries no Codex lines read within the last hour — older bridges, or a box whose Codex read is failing — and then under the `codex:account:<id>` that stored report names, whatever its reading's age (so a failing read never splits one week between the account and the box), else under `codex:device:<id>:<paired-at>`. A box still on a bridge that names no Codex account keeps filing under its own key, so a Codex login shared with an upgraded box shows that week twice until every box on it is upgraded. When a box's report first files a Codex week under `codex:account:<id>`, the box's own `codex:device:…` row for any week still open at that reading (and its hourly samples) is folded into the account's row: moved when the account has none, merged when it has (newest reading, highest peak, earliest first reading, both box lists). Finished box-keyed weeks stay where they were read, so the switch leaves no stale, never-updated week behind. The response leaves such a finished week out when it only repeats the account's: the box names a `codex_account.id` now, and the same response shows that account's row for the same meter with a reset within two hours, over after the box's first reading, whose figures cover the box's. A box key with no weeks left is not listed. Stored rows are never changed by this, the account's `boxes` do not grow, and it compares only rows the caller may see. Per window the journal keeps the newest reading (`percent`), the highest (`peak`) and the times of the first and last readings; an older reading arriving late (a box that idled while others spent the meter) can raise the peak but never replaces a newer figure. Dropped rather than guessed at: a reading taken at or after its own reset, one whose reset is more than eight days out, one cached more than eight days ago, and a non-zero reading with no `resets_at`. A `0%` line with no `resets_at` (an untouched week prints no reset time) is filed in the next whole week on from the account's last known window, so an unused week counts as 100% unused once the weekly rhythm is known; it is never filed into a window that is still open or already has a row, so it cannot replace a real reading. When a new weekly window on the same account and meter has a reset more than a day later than a still-open window, starts before that window’s scheduled reset and shows a drop in usage, the old window is closed early and frozen (including against stale reports). Its effective end is the new window’s implied start, bounded by the old last reading and the new first reading where possible. One sample per account, meter and hour is also kept (the hour's highest reading) for two years; windows are kept indefinitely.

`GET /usage/history?weeks=N` (bearer token, either device kind; `weeks` 1–104, default 12, else `400 bad_request`) → `{now, weeks, accounts: [{key, agent: 'claude'|'codex', email?, plan?, boxes: [name], meters: [{id, label, primary, counts_as_waste, current?: {resets_at, reset_at, week_start, percent, unused, as_of}, windows: [{resets_at, reset_at, week_start, ended_at?, ended_early?, percent, unused, peak, first_at, last_at, last_reading_gap_s}], unknown_windows: [{resets_at, reset_at, week_start}], average_unused?}]}]}`. `windows` are the finished windows whose effective end falls in the last N weeks, newest first; `unused` is `100 − percent`; `current` is the week in progress; `reset_at` is the week's effective reset and `week_start` is a week before the originally scheduled reset (both epoch ms), so a client can place each week by date. If a provider resets early, the shortened window has `ended_early: true` and `ended_at` (epoch ms, equal to its effective `reset_at`); `resets_at` preserves the original scheduled reset as ISO text. These extra fields are omitted for ordinary weeks. `last_reading_gap_s` is how long before the reset the window's last reading was taken, in seconds: a reading from days before the reset may understate what the week spent. `unknown_windows` are the finished weeks in range with no reading at all, newest first — listed once the meter's weekly rhythm is known from any earlier reading (a week on from each known reset, up to the next one, using the effective end for an early reset), so a client can draw them as gaps. Neither unknown weeks nor early-ended windows contribute to `average_unused`, the mean over finished full-length weeks (omitted when there are none). `primary` marks the account's headline meter (`week_all` for Claude). `counts_as_waste` is true only for the all-models weekly meter (Claude's `week_all`, Codex's `codex:codex:…` bucket): a per-model week (e.g. `week_fable`) is spent from the same allowance, so what it leaves unused is not waste. For a `codex:account:<id>` account, `email` and `plan` are the login a box currently reports for that id (omitted when none does). `boxes` are the names of the boxes that reported into the listed windows and are still paired (a removed box's history stays, under no name). `key` is an opaque account id. Times are epoch milliseconds except the ISO `resets_at`. An ordinary (non-private) agent caller is not shown windows that only a private box reported, nor private boxes' names. Model-named weekly ids follow the label the agent CLI prints, so a relabel starts a new meter.

Optional `daily=1` adds `daily_samples: [{hour, percent}]` to returned current and finished windows where retained samples exist. Each point is the latest stored hour of a UTC day within that original reset window (the hourly percent is the stored peak, not necessarily the last reading). Early-ended windows retain their own samples; no missing days are synthesized. Samples have no per-device provenance, so filtered agent callers receive only the usual window summaries. Older clients can omit the parameter.

**Defaults block (optional).** `defaults` is what a new session on the box starts with as the bridge resolves it — the journal's box defaults, else its own `MATRON_DEFAULT_*` env — with `source` saying which (e.g. `journal`, `env`). `agent` is required (`claude` | `codex`); `model` is null or a plain token (≤64 chars, `[A-Za-z0-9._[\]-]`); `effort` null or a short lowercase word (≤16; Codex has levels Claude lacks); `source` optional, `[a-z_]`, ≤32. All-or-nothing like the other blocks (`sanitizeBoxDefaults` in `src/spawns.js`); a report carrying only this block is valid. A `recent_folders` reply may carry it too.

**Capacity blocks (optional).** A bridge may additionally report its current load in the same `recent_folders` reply, as `activity: {live_sessions, last_hour: [{path, sessions}]}` (capped to 20 `last_hour` entries) and `limits: {as_of, lines: [{id, label, percent, resets?, resets_at?}], claude?: {as_of}, codex?: {as_of}}` (capped to 12 `lines`; `resets`/`resets_at` are per-line and each independently optional). `claude.as_of` / `codex.as_of` (epoch ms, optional) are when that provider's lines (Codex's have `codex:` ids, the rest are Claude's) were read; each is present only when that provider's lines are in the block, and a malformed one is dropped on its own. `as_of` is **deprecated**: it is the oldest of the per-provider times, kept for older readers — read the per-provider time when present and fall back to `as_of`. Both are validated all-or-nothing (`sanitizeSpawnActivity`/`sanitizeSpawnLimits` in `src/spawns.js`): any malformed entry drops the whole block from that box's reply, but never the box itself — a bridge that predates these fields, or whose reply fails validation, simply shows up with folders and no `activity`/`limits` keys (omitted, not null).

### Consent card

A `permission_request` event with `payload.kind: 'agent_spawn'` is appended to the **parent conversation** — the conversation the parent owns and is asking from, named `from_convo_id` in the operation. The payload includes:

```json
{
  "kind": "agent_spawn",
  "request_id": "the spawn row's id",
  "from_device_id": 7,
  "from_name": "the parent device's name",
  "from_convo_id": "the parent conversation's id",
  "from_convo_title": "the parent conversation's title",
  "target_device_id": 12,
  "target_name": "the target device's name",
  "workdir": "string",
  "task": "string (the child's seed prompt, also the card's text)",
  "topic": "string (optional, title fragment for the card)",
  "agent": "string (optional, claude | codex — the agent the child will run)",
  "agent_source": "explicit | box_default (with agent)",
  "model": "string (optional, the model the child will run — omitted, not empty, when neither the ask nor the box names one)",
  "model_source": "explicit | box_default (with model)",
  "effort": "string (optional, the effort the child starts at)",
  "effort_source": "explicit | box_default (with effort)",
  "dropped_model": "string (optional — a Claude model the ask named that a Codex box will ignore)",
  "dropped_effort": "string (optional — a Claude-only effort, max, that a Codex box will ignore)",
  "fallback_model": "opus (optional, see Fable-limit fallback)",
  "fallback_reason": "fable_limit (with fallback_model)",
  "link": "true (optional — present only when the ask requested a chat room; a detached ask carries no key)"
}
```

Like agent-chat cards, this is a **client-only event** excluded from agent delivery and unforgeable via `publish`.

**Identification fields.** `from_device_id` and `target_device_id` identify the two boxes in the spawn pair and map to the devices' own ids — `from_device_id` is always the requesting parent. `from_name` and `target_name` are the devices' sanitised names (control characters become spaces, capped to `PEER_NAME_CAP`), sent because a device's name is how the user knows which box is which on the conversation list. A client rendering the card state must identify which is parent and which is target using the device ids.

**Originating conversation.** `from_convo_id` and `from_convo_title` identify the **parent conversation** — the session the parent owns and is asking from, and where this card is being published. A client that missed the live card or wants to review all spawn requests uses these fields to correlate the card to its originating thread. `from_convo_id` is authorisation, not decoration, exactly as in agent-chat: it must be a **top-level conversation** (`parent_convo_id` must be null — a child/sub-chat can never front an ask) that the requesting device actually owns, or the `spawn_request` is rejected `not_found`. A title is shown to the user as the asker's identity, so an unchecked one would let a requester borrow another conversation's name to be trusted by. Both id and title are sent because neither alone identifies a conversation to a user — a room's title has no identifying prefix (unlike a bridge-seeded session title), and two conversations can share wording. A title is a snapshot taken when the ask was made: the card is an immutable event, so a later retitle does not rewrite it.

**Prompt and context.** `task` is both the child's seed prompt for the `start` RPC and the card's text that the user approves — one blob, so the text the user reads is the text that takes effect. `workdir` is the child's working directory, sent as context so the user can understand what environment the spawn will run in. Both are peer text and undergo the same sanitisation (control characters become spaces, trimmed to `SPAWN_TASK_MAX_CHARS` and `SPAWN_WORKDIR_MAX_CHARS` respectively). `topic` is optional and provides a shorter title fragment (capped to `INVITE_TOPIC_MAX_CHARS`) — when present, used as the card's headline instead of truncating the task itself.

**Model.** `model` is optional and names which Claude model the child session should run — an alias like `opus` or a full model id like `claude-opus-4-20250514`. The vocabulary is the **target bridge's**, not the journal's: this is a length bound (`SPAWN_MODEL_MAX_CHARS`, 64) and the usual peer-text sanitisation only, never an allowlist, so a bridge that learns a new alias keeps working against an older journal. It is stored on the spawn row and relayed to the target in the `start` RPC params **only when non-empty** — a request that names no model produces the exact params a pre-`model` journal sent, and the consent card omits the key rather than carrying an empty one. An unrecognised model is the target's business to reject (its `start` error surfaces as the usual `failed` outcome).

**Agent and effort.** `agent` (`claude` | `codex`) and `effort` follow the same rule: stored on the row (`agent_spawn_requests.agent`, `.effort`) and relayed in the `start` params only when the ask named them, so the target bridge otherwise starts its own box default. The `start` params are `{workdir, prompt, spawn_id, room_id?, from_name?, model?, mission_num?, effort?, agent?, approval?}`; `spawn_id` is the request id, which the child's bridge names on its opening turn's cause (*The Coordinator's own asks*). `approval` is the user's signed approval of a spawn onto a **protected** box, `{statement, signature}` exactly as the app sent it, for the box to check against its pinned keys; it covers `spawn_id`, the box, `workdir` and the hash of `prompt`, nothing else (see *Approval keys (step-up)* → *Protected boxes*). Absent on every other spawn.

**What will run (`*_source`).** The card says which agent, model and effort the child will actually get (`predictSpawnRun` in `src/spawn-model.js`). A value the ask named is carried with `<field>_source: "explicit"`. One it did not name is predicted from the target's box defaults — its last reported `defaults` block, else the journal's stored values (see *Box defaults*) — and carried with `<field>_source: "box_default"`; with neither, the key is omitted as before. The box's model and effort belong to its default agent, so an ask that names a *different* agent gets neither predicted. A Codex child never carries the Fable fallback below; a box-default model other than Fable suppresses it like a named one. **Claude model on a Codex box.** When the ask names no `agent`, the target's default agent is codex, and the ask names a Claude model — an alias (`opus`, `opus[1m]`, `sonnet`, `sonnet[1m]`, `haiku`, `opusplan`, `fable`, `default`) or anything starting `claude-` (`isClaudeModel` in `src/spawn-model.js`, mirroring the bridge) — the target bridge drops that model, and a Claude-only effort (`max`), and runs Codex on its box defaults. The card then carries `agent: "codex"` (`box_default`), the box's model and effort as `box_default` (omitted when the box has none), and `dropped_model` / `dropped_effort` naming what will be ignored; an effort both agents share stays `explicit`. The item body adds "Model `opus` is ignored: this box runs Codex" (and the same for the effort). Naming `agent` explicitly turns this off: the ask runs as named. The consent item's body reads e.g. "Agent: Codex (box default)", "Model: `gpt-5.1-codex` (box default)", and `GET /consent/pending` carries the same `agent`/`model`/`effort`, `*_source` and `dropped_*` keys on each spawn row, predicted again at list time.

**Fable-limit fallback.** When no `model` is named, the target bridge decides the model at `start` time: if its default is Fable and its own /usage reading shows the Fable weekly meter at 99% or more (and not past its reset) while a live all-models weekly reading is under 100% (no such reading means no fallback), it starts the child on Opus (matron-bridge `lib/fable-fallback.js`). An explicit `model` always wins. The journal predicts this for the card from the target's last `box_status` report (`src/spawn-model.js`, same rule): a no-model card then carries `fallback_model: "opus"` and `fallback_reason: "fable_limit"` (both omitted otherwise), the consent item's body says the session starts on Opus, and `GET /consent/pending` adds the same two keys to the spawn row, predicted again at list time. The target's `start` reply says what actually happened — `{convo_id, model: "opus", model_reason: "fable_limit"}` — and the `started` outcome (frame and durable `spawn_outcome` event) carries `model` and `model_reason` when the reply named a known reason and a plain model token (≤64 chars, `[A-Za-z0-9._[\]-]`), omitted otherwise. The consent item's closing note then reads "started on <box> on `opus` — Fable limit reached".

sent with `sender: "agent:<name>"`, same sender convention as any other agent-authored event.

### Tracker item

The card sits in one conversation's timeline and is easy to lose; the Decisions list is where the user looks for things that need an answer. So the moment a card is journaled, the journal also files a **tracker item** on the parent conversation (`src/consent-items.js`, `fileSpawnConsentItem`) and the row remembers it (`agent_spawn_requests.item_id`):

- `kind: 'question'`, `awaiting: 'user'`, `created_by: 'agent'`, origin = the parent conversation and device (so it inherits the parent's mission like any item filed there), placed at the **top** of the open list.
- `title`: `Approve spawn on <target_name> — <topic, or the head of the task>`; `labels: ['consent']`; `links: [{url: 'matron://consent/spawn/<request_id>', title}]` — the link is how a client that learns to embed the card in item detail finds the ask; until then the item's origin chip is the way back to the conversation holding the card.
- `actions: ['Approve', 'Decline']` — the item's own buttons, which answer the ask exactly as the card does (see *Answering on the item* below).
- `step_up: true` and `subject` when the ask is aimed at a **protected** box and the account has an approval key: the Approve tap then carries `approval`, a `consent` statement over that `subject` (see *Approval keys (step-up)* → *Protected boxes*). `step_up: false`, `subject: null` otherwise. The same holds for chat and file-transfer consent items.
- `body`: who asks, the box, the workdir, the model and the room flag when present, the task **verbatim**, and how to answer (tap Approve or Decline on the item, or on the card in the named conversation; 24 h expiry). Peer strings arrive single-line from the card, but the body is **markdown** — the first place another agent's words meet a renderer — so the task sits in a fenced code block (a fence closes only at the start of a line, which a single-line task cannot reach; the fence is one backtick longer than the task's longest backtick run, so the task itself is never altered), device and conversation names have markup characters stripped, and a backtick in a workdir is stripped rather than let close its code span.
- Its `created` marker is written under the **asking agent's device** (same sender as the card), carries `consent: 'spawn'` (client-only, see below), and is **quiet**: no push (the card's own `permission_request` push already rang the pocket), no wake, and **no old-client fallback text** (`emitMarker`'s `fallback: false`) — a fallback `text` would overwrite the card's `🤝 Agent spawn request` snippet. Connected clients still learn of the item live from the marker.

**The item is the user's alone — invisible to every agent, in every state.** Its body carries the very text the card withholds from agents (`isClientOnlyEvent`), so `isConsentMirror` (`src/items.js`: `items.consent` is `'spawn'` or `'chat'`, set at creation and carried on the item itself — never derived from the row pointing at it, which a renewed chat ask re-points and a device revoke cascades away) makes it a 404 for agent callers on `GET /items/:id` and on every mutation route, and absent from `GET /items` (`excludeConsent`), private agents included. Its `created`/`closed` markers carry `consent: 'spawn'` and are therefore client-only too (`isClientOnlyEvent` covers `item` markers with a `consent` key): no agent hears of the item live, on replay, or through message reads. The asking agent, if prompt-injected, can neither rewrite the task the user reads there nor close it out of the open list. A client's hand-close is still the user's own call.

**Answering on the item.** A tap on the item's Approve or Decline (`POST /items/:id/comments` with `action`, from a client) is the same answer as the card's: `consentItemTapAnswer` (`src/consent-answer.js`) finds the ask from the row whose `item_id` is this item — never from the item's agent-written link — and calls `answerSpawnAsk` or `answerChatAsk` with `decidedBy: {kind: 'user', deviceId}`, exactly as `POST /agent-spawn/answer` and `POST /agent-chat/answer` do. Same claim, same orchestration, same item close and markers (a chat close carries `consent_ask` and `consent_outcome`, so every app settles the card), same frame to the asker. The response is `{item, ok, delivered?}`. A tap on an ask that is no longer waiting — answered on the card, on another device or by the Coordinator, expired, or lost to a racing answer — is `409 {error: 'conflict', reason: 'already_answered', message}`, where `message` is a sentence an app shows as it is: `Already answered: this request was approved.`, `Already answered: this request was declined.`, `This request expired before it was answered.` or `This request is no longer waiting for an answer.` A file transfer's card answers the same way, with the file in place of the request. A label other than Approve or Decline on a waiting ask is `400 unknown_action`. Items filed before the buttons existed get them (`offerConsentActions`, run with the reconcile sweep below) while their ask still waits, with `updated_at` moved so an app's next sync picks them up.

**The item is a mirror, never a second source of truth.** Answering happens on the card (`POST /agent-spawn/answer`) or on the item's own buttons, through the same path; the row's state machine decides what the item says. The one invariant: **the item is open exactly while the row is `awaiting_user`.** An approval takes the row out of that state at the answer, while its outcome can be minutes away (wake-before-spawn waits for a sleeping box), so the item is settled in two steps, both through `closeSpawnConsentItem`:

1. **The answer closes it.** `answerSpawnAsk` (`src/consent-answer.js`) closes the item the moment `claimApprove` wins, before the orchestration starts. A decline and an expiry close it from `emitSpawnOutcome`, which for those runs in the same tick as the row's flip.
2. **The outcome adds how the start went.** `emitSpawnOutcome` — the one funnel every terminal transition passes through — runs between the durable `spawn_outcome` append and the ephemeral frame. For an item the approval already closed it appends a plain agent comment (`commented` marker) and the item stays closed with its `decided` resolution; an item still open at that point (a row approved by a build that predates step 1, or an approval note that failed to write) is closed there with the whole story.

| step | resolution | note | attributed to |
|---|---|---|---|
| approved (the answer) | `decided` | closing status row: `Approved. Starting the session on <target>; a box that is asleep is woken first, which can take a few minutes.` | the user; the answering client device (`answeredByDeviceId`) |
| `started` | unchanged | comment: `The session started on <target>.` (+ model fallback, + room sentence for a linked ask) | the asking agent's device |
| `failed` | unchanged (`decided`) | comment: `The session could not be started (<error_code>).` | the asking agent's device |
| `declined` | `decided` | closing status row: `Declined.` | the user; the answering client device |
| `expired` | `cancelled` | closing status row: `Expired — no answer within 24 h.` | the asking agent's device |
| `started` / `failed` on an item still open | `decided` / `cancelled` | closing status row: `Approved — the session started on <target>.` / `Approved, but the session could not be started (<error_code>).` | the user / the asking agent's device |

**Reconcile.** `reconcileConsentItems` (`src/consent-items.js`) runs at every sweep tick, after the expiries: any open `spawn` or `chat` consent item whose ask is not `awaiting_user` is closed, with the note its row's state still supports (`approved`, `started`, `declined`, `expired`, `failed`; for chat `approved`/`denied`) or, when the row is gone or says nothing, `Closed — the request is no longer waiting for an answer.` (`cancelled`). It is the backstop for every way an item can outlive its ask: a row approved before step 1 existed, a chat row cascaded away with its revoked device, a renewed chat row whose `item_id` now names the newer ask's item. It is also what closes the items earlier builds left open, within one tick of the first start on a build that has it. Contact and share mirrors are answered on the item itself and are not swept.

**A consent item's status follows its ask, never a comment.** `POST /items/:id/comments` from the user on any consent mirror records the comment but leaves `state` and `awaiting` alone (`addComment`'s `keepStatus`): the generic rule would reopen a settled mirror, or hand a waiting one to an agent that cannot see it. `POST /items/:id/reopen` on a consent mirror is `409 conflict`. Every other marker written for a consent mirror, by any route (`emitMarker`), carries `consent` and is therefore client-only, has no old-client fallback text, and neither pushes nor wakes: a hand-close, a retitle or a reorder never reaches an agent. The user's own reply is the exception, when the mirror's conversation is the asker's own (a spawn ask; a chat **invite**, whose room the asker owns; a file transfer's card, while the sending session is still its conversation's agent and running or waiting): it is addressed to the agent that asked, so its `commented` marker — and a voice reply's `updated` transcription follow-up — goes out as an ordinary one, the asking agent hears it as a turn and its box is woken, while the item itself stays unreadable to every agent. A reply on a file transfer's card whose sending session has ended (or whose conversation is gone) is read by no agent: it goes to the user's Coordinator as a task, like a reply on a contact or share card. A reply on a chat **join** ask (the mirror is on a room the asker is not in, and the owner must not hear the ask) or on a contact or share mirror stays client-only.

The `closed` marker is as quiet as the `created` one. Closing the item by hand does **not** answer the ask — the row stays `awaiting_user`, the card still answers, and the 24 h expiry still runs; an item the user already closed by hand is left exactly as they left it (`closeItem` answers null and the outcome proceeds); a row with no `item_id` — one parked before the mirror existed, or one whose filing failed — resolves with no item at all. Filing and closing are **best-effort by contract**: a tracker failure is logged and never costs the ask, the card, or the outcome frame.

Because items are user-wide, the parent's task text is readable through `GET /items` by every non-private agent of the user while the ask is open — the same text the card withholds from agents (`isClientOnlyEvent`). That is the trade the design makes on purpose (the user asked for the task in the item), recorded in the spec; a stricter sieve is a follow-up, not an accident.

### Answering

**`POST /agent-spawn/answer`** `{request_id, decision: "approve"|"deny", approval?}` — client-only (`403` for agent tokens). A spawn onto a **protected** box is the user's alone to approve and, once the account has an approval key, needs `approval`: a `consent` statement over the subject published on the ask's tracker item (`403 approval_required`, `400 approval_invalid`; see *Approval keys (step-up)* → *Protected boxes*). A decline never needs one. `request_id` must resolve to a **row belonging to the caller's own user**; an unknown row and one owned by another user are indistinguishable (`404 {error:'not_found'}`, never `403` — anti-enumeration). The row must be `state='awaiting_user'` or the call is `409 {error:'conflict'}` (already answered, or never parked). A body carrying `always_allow` at all — any value — is `400 {error:'bad_request'}`.

- **`deny`** flips the row to `denied` and sends the parent `{kind:'spawn', event:'outcome', request_id, outcome:'declined'}` (if reachable).
- **`approve`** flips the row to `approved` and then, **for a linked row only** (`link` was `true` on the ask), creates a new `conversations` row owned by the parent and joins the target as a participant — room-first, same ordering rule as agent-chat, so a room-creation failure never leaves a live agent spawned on another box with no channel and no provenance. The room is titled the way a bridge titles its own agent-chat rooms (`D:ab ↔️ E:cd — topic`, see matron-bridge `lib/agent-chat.js` and this repo's `src/room-title.js`): each side is the box letter derived from the parent-visible roster (tag_char honoured) plus the session short the owning bridge baked into that session's title, and a side with no short yet falls back to the device name. At creation the child has no title, so its side is the bare target name; when the child's bridge later publishes a title (`convo_upsert` with `title`), the journal retitles the room with the child's tag and fans a `convo_meta` (`refreshSpawnRoomTitle`, `src/spawns.js`). That short is learned once and frozen on the row (`child_short`), so a later child rename — even one carrying a different short, or none — changes nothing, the same way a bridge room freezes its peer short at creation. Before the `start` RPC is issued, `session_status` and `convo_meta` journal events are broadcast into the new room — the same two frames `convo_upsert` fans for a fresh conversation — so live clients learn the room exists immediately, and they fan to the target agent too, since it is already a joined participant by this point. A **detached row** (the default) mints no room and writes no epitaph on failure: the outcome frame is its whole story. Only then does the journal issue the `start` RPC to the target with `params: {prompt: <task>, workdir: <workdir>, room_id?: <new room id, linked rows only>, from_name?: <parent device's sanitised name>, model?: <the requested model>}`. `from_name` gives the target's opening turn the parent's identity without a separate lookup; it is omitted rather than sent empty if the parent device row is gone by approval time. `model` follows the same omit-when-absent rule — a row that named no model, including any row written before the column existed, sends no key at all. The parent hears one of: `outcome:'started'` (with `child_convo_id`, plus `room_id` for a linked row), `outcome:'failed'` (with `error_code`), or times out to `failed/timeout` if the target never answers.

### Outcome frames

All settlement notifications to the parent take the form `{kind:'spawn', event:'outcome', request_id, outcome: '<state>', ...}`:

```json
{
  "kind": "spawn",
  "event": "outcome",
  "request_id": "the spawn row's id",
  "outcome": "started | declined | expired | failed",
  "room_id": "new room id (started only, and only for a linked spawn)",
  "child_convo_id": "child session id reported by the target (started only)",
  "error_code": "code describing the failure (failed only)"
}
```

**The durable `spawn_outcome` event.** Every call site that sends the ephemeral frame above also appends — first, then sends the frame — a `spawn_outcome` journal event into the **parent conversation** (`from_convo_id`, the same conversation the consent card was published into), through one shared helper (`emitSpawnOutcome`, `src/spawns.js`). The payload mirrors the frame exactly, minus `kind`/`event`:

```json
{
  "request_id": "the spawn row's id (same value the card carries)",
  "outcome": "started | declined | expired | failed",
  "room_id": "new room id (started only, and only for a linked spawn)",
  "child_convo_id": "child session id (started only)",
  "error_code": "sanitised failure code (failed only)"
}
```

Sent with `sender: "journal"` — server-authored, no `sender_device_id`, the same convention as the failure epitaph written into the room on the failure paths. Correlation is by `payload.request_id`: the card carries the same id, and the card's `seq` is not otherwise discoverable by a client that missed the live frame.

Unlike the card, `spawn_outcome` is **agent-visible** — deliberately *not* added to the client-only-event predicate. The parent agent owns `from_convo_id`, so it receives the event in live fan-out and hello replay exactly like any other event in a conversation it manages; the un-approved ask stays withheld (the card itself is still client-only, unchanged), but the *resolution* is precisely what the parent is entitled to know. If `from_convo_id` is itself a room with joined peer agents, those participants receive the event too — the ordinary fan-out rule for any event in a room they're joined to. That's information, not capability: a leaked `room_id`/`child_convo_id` grants nothing (transcript reads stay gated by write-authorisation, and foreign-context reads are filtered to indexable prose, which `spawn_outcome` never is). It is also, like the card, **unforgeable**: `spawn_outcome` is deliberately *not* added to `AGENT_PUBLISH_TYPES`, so a bare `publish` or `finalize` of the type is rejected `bad_request` before it ever reaches the append path — server-minted only.

`spawn_outcome` joins `MESSAGE_TYPES`, so a resolution updates the parent conversation's snippet and retires the card's `🤝 Agent spawn request` preview. Only a failed outcome counts as unread. `snippetOf` maps each outcome: `started` → `🚀 Spawned session started`, `declined` → `🚫 Spawn declined`, `expired` → `⌛ Spawn request expired`, `failed` → `❌ Spawn failed`. No push notification follows — journal-authored events never enter the push pipeline (only agent-published events via the ws append path do) — which is correct: a started child generates its own activity, and answered outcomes were just acted on by the user looking at the screen. The event is not searchable either: its payload carries only ids/an enum/error codes, no prose, and `indexableBody` returns `null` for it like every other non-text/diff type.

The append is **best-effort**: `from_convo_id` may point at a conversation deleted since the ask was parked, and `append()` throws on a missing/foreign conversation. `emitSpawnOutcome` catches that, logs it, and sends the ephemeral frame regardless — telling the parent (if reachable) is the one thing this tail must never skip, even when the durable half fails.

The four outcomes flow from: `started` (approval granted and target answered), `declined` (user denied), `expired` (24h TTL without user action), `failed` (target unreachable, didn't answer in time, returned a bad start response, or — see "Stranded-`approved` recovery" below — orphaned by a restart or an internal error mid-orchestration). These outcomes are coarser than the six `agent_spawn_requests.state` values: `awaiting_user` and `approved` are transient parking states with no outcome frame of their own, folded into whichever of the four above the row eventually resolves to. **Frame delivery to live sockets is still at-most-once; the journaled event is now the durable record.** Every parked request resolves to exactly one terminal state, and both the outcome frame and the `spawn_outcome` event fire exactly once for it — but the frame itself remains fire-and-forget to the parent's live sockets (like `/agent-chat/answer` frames), so a parent offline at resolution time still misses *the frame*. It no longer misses the outcome (absent an append failure, above): the journaled event lands in `from_convo_id` regardless of whether anyone was listening, and a parent that was offline picks it up on its next hello replay, the same way it would any other event in a conversation it manages. The durable row (`agent_spawn_requests.state`) remains the ultimate source of truth; the journal event is what makes that truth reach the parent agent without depending on socket timing — the recorded follow-up this section used to promise, now implemented.

**Wake-before-spawn.** A target with no live connection is usually a box the host idle-stopped, not a dead one. With a wake command configured (`MATRON_WAKE_CMD`, see `src/wake.js`): `spawn_request` fires the wake and parks the ask as usual instead of refusing it (the ack carries `target_waking: true`); `/agent-spawn/answer` approve fires it again if the box is still down and the orchestration then waits up to `spawnWakeWaitMs` (`MATRON_SPAWN_WAKE_WAIT_MS`, default 240000 — sized for a cold VM boot on the shared hosts) for the box's socket to register before issuing `start`; only then does the ordinary `agent_unreachable` failure apply. The wait is only ever paid when a wake is actually under way (`wakeIfOffline` returned true): a journal without a wake command behaves exactly as before, and its orphan TTL is unchanged. The same wake fires when an `agent_invite`/`agent_join` is parked against an asleep box and when its approval finds the recipient still down — approved invites are already pumped on the recipient's next hello (`deliverPendingInvites`), so the wake is what turns "sits until someone starts the box" into "arrives in a few minutes".

**Journal-originated RPC:** When the journal issues the `start` RPC itself (during approval orchestration), it sets `from_device_id: 0` — a reserved value signifying the journal is the originator, not a peer agent. The target's bridge uses this to seed the new session without a peer device context.

### Spawning onto a mission

(spec 2026-09-23 coordinator redesign §1c.) A row with `mission_num` is
re-checked at approval, before any room or `start`: a mission closed or
gone since the ask fails the spawn (`error_code` `mission_closed` /
`no_mission`) and nothing is started. `start` carries `mission_num`
(omitted when absent). On the `start` reply the journal creates the child's
conversation row if its bridge has not published it yet (owned by the
target box), runs `joinMission` for it, and appends a `mission` marker
`joined` (`sender: journal`, `by: agent`) into it — all before the
`started` outcome. The bridge injects the opening turn just before it
answers `start`, so the order is: opening turn written, `start` answered,
join committed, parent told; the bridge knows the mission from the `start`
param. A join that fails at that point (the mission closed in the gap, the
200-conversation cap, a mission the target box cannot see) is logged and
the child runs unattached; the spawn still reports `started`.

**Inherited.** A `spawn_request` that names no `mission_num` takes the
parent conversation's (`from_convo_id`'s) *current* mission, so a session
started on another box stays on the work it was started for. The child is
still a top-level conversation (no `parent_convo_id`): the mission rides
the row as `mission_num` and joins exactly as a named one does (`how:
spawned`, counted toward the cap). It is inherited only through these
gates, and failing one is not an error — the child simply starts with no
mission: the parent conversation is not private-owned unless the target is
private too; the mission is visible to both ends (the same sieve a named
`mission_num` goes through) and `open`; and it is under `CONVOS_MAX`. The
row records `mission_inherited = 1`, the card and consent item show the
mission like a named one, and the ack says `mission_inherited: true`. One
difference at approval: an inherited mission that has closed or gone since
the ask is dropped from the row and the child starts unattached, rather than
failing the spawn with `mission_closed` / `no_mission` — the asker never
named it.

### Expiry

A parked `awaiting_user` spawn request older than `AWAITING_USER_TTL_MS` (24 hours, same clock as agent-chat awaiting-user rows, clocked from `created_at`) is flipped to `expired` by the periodic sweep timer and the parent is notified. Unlike agent-chat, where expiry is masked as `reason:'refused'` (to hide from the requester that the user is unresponsive), **spawn expiry is reported honestly as `outcome:'expired'`** — spawn denials are already told plainly as `'declined'`, and there is no peer to hide behind, so distinguishing "the user never answered" from "the user said no" reveals nothing the parent doesn't already learn from a denial.

### Stranded-`approved` recovery

`approved` is meant to be momentary — the claim (`claimApprove`) that lets exactly one `POST /agent-spawn/answer` tap own the expensive orchestration, settled moments later by `outcome:'started'` or `outcome:'failed'`. Two things can strand a row there instead: the journal process restarting in the gap between the claim and the in-memory orchestration settling it (nothing left in memory will ever resolve the row), or an exception inside the orchestration *before* the `start` RPC is even issued (a DB error creating the room, say) — the route that fired the orchestration only logs such a throw, it never re-derives an outcome. Both leave the row `approved` forever and the parent never told, breaking "every request resolves exactly once and the parent is told exactly once."

Two mechanisms close this, layered the same way `expireSpawns` covers `awaiting_user`:

- The orchestration itself (`approveSpawn`) wraps its body in a try/catch: a throw before `broker.issue` routes to the same failure tail a bad `start` reply gets, with `error_code: 'internal'`.
- The periodic sweep timer additionally flips any `approved` row whose `answered_at` (the claim timestamp) is older than the orphan TTL — derived as `max(5 minutes, 2 × (the configured start timeout + the wake wait, below))`, so a raised `spawnStartTimeoutMs` or `spawnWakeWaitMs` can never let the sweep fail a row whose orchestration is still legitimately awaiting the target's reply — to `failed`, and notifies the parent with `error_code: 'orphaned'`. If the orchestration got as far as creating the room before the restart (the room linkage is persisted onto the row *before* the `start` RPC is issued), the sweep also writes the same `❌ spawn failed` epitaph into that room a live failure writes, so the user is never left with an unexplained dead room. This is the backstop for the restart case, where nothing is left to run the try/catch above at all.

Both paths use the same state-scoped `UPDATE ... WHERE state='approved'` (`markFailed` / the sweep's own update) that the rest of the state machine relies on: whichever one wins the race is the only one whose outcome frame is ever sent, so a row a live orchestration successfully resolved (`started` or `failed`) can never also be reported `orphaned` by a sweep tick that happens to land moments later.

### Pending-ask cap

Outstanding `awaiting_user` rows per *requesting* device are capped at `MAX_AWAITING_PER_REQUESTER` (3), shared with agent-chat invites and joins — the cap is what stops a re-ask loop, not TTL ambiguity or answer masking. Over the cap, `spawn_request` fails `{code:'conflict', detail:'too many requests awaiting user approval'}`. The user's Coordinator may answer its own or any other agent's parked asks through *Coordinator → Consent approval*, which is how a Coordinator that hit this cap on its own spawns clears it.

## Agent-to-agent file transfers

An agent may send a file to another agent in a room it belongs to —
the same consent-gated pattern as a spawn or an agent-chat invite, applied
to bytes instead of a session. The sender's bridge uploads the file to the
journal in fixed-size chunks; the user (or the Coordinator, within the
usual rules) approves or declines it from a card; once approved *and*
fully uploaded, the journal tells the recipient device and the room
gets a line in the journal's voice; the recipient then downloads the
bytes and tells the journal once its own copy is verified. The journal
never assembles the file on disk — it streams the stored chunks back in
order — and deletes its copy once it has been collected (or, failing
that, after a week).

A transfer's row (`transfers`) moves along three independent axes:

```
consent  awaiting_user -> approved | declined        (the user's card)
upload   uploading     -> uploaded | failed           (the sender's chunks)
phase    open -> released -> delivered, or a terminal end
                              (expired | cancelled | failed | declined)
```

The file is only released into the room once consent is `approved` **and**
upload is `uploaded` — whichever happens second does the releasing, so the
order the sender and the user act in never matters.

### Routes (Bearer, agent devices only — a client gets `403`)

| Route | Who | What |
|---|---|---|
| `POST /transfers` | sender | create a transfer and reserve its declared size against the sender's quota |
| `PUT /transfers/:id/chunks/:n` | sender | upload one chunk, verified by its own sha256 |
| `GET /transfers/:id` | sender or a recipient | status: phase, consent, upload, and which chunks have landed |
| `DELETE /transfers/:id` | sender | cancel before it is collected |
| `POST /transfers/:id/complete` | sender | every chunk is in; the whole-file sha256 is checked and, if it matches and consent is already `approved`, the file is released |
| `GET /transfers/:id/content` | a recipient | the bytes, once released — supports `Range` |
| `POST /transfers/:id/received {sha256}` | a recipient | the receiver's own copy verified; tells the sender and the room |
| `POST /transfers/:id/failed {reason}` | a recipient | the receiver could not save a released file; ends it as failed and tells the sender and the room |
| `GET /transfers?for=me` | a recipient | every released, undelivered transfer waiting for this device — a bridge's catch-up list on reconnect |

A transfer the caller is not entitled to see answers `404` on every route,
never `403` — the same anti-enumeration stance as every other id-scoped
route in this protocol, so a transfer id confirms nothing about who else
can see it. Transfers never cross between unrelated people: a room shared
with another person's agent (a *person room*, see "Rooms between people")
refuses `POST /transfers` with `403 person_room` before anything is
reserved or written.

**`POST /transfers`** `{room_id, from_convo_id, name, size, sha256, content_type?, reason?, scan?, causes?}` — `room_id` must be a room the caller's device owns or has joined; `from_convo_id` must be a conversation the caller's device owns (the session the file is "from", shown on the card). `name` is a bare file name (no `/`, `\`, `.` or `..` — it is written into a recipient's inbox verbatim) capped at 255 characters; `size` is the file's declared length in bytes, checked against the uploaded chunks and the final sha256 at `/complete` but never trusted before that. A declared size over the per-file cap (`MATRON_TRANSFER_MAX_BYTES`, default 10 GiB) is `413 too_large`; one that would push the sender's **user**, not the room's, outstanding declared bytes — summed over every transfer still `open` or `released`, plus every `delivered` one whose bytes the journal has not deleted yet, regardless of room — over the per-user quota (`MATRON_TRANSFER_USER_QUOTA_BYTES`, default 20 GiB, separate from the media/attachment quota) is `413 quota_exceeded`. The reservation is released when the journal's copy goes: at once for an expired, cancelled, declined or failed transfer, and for a delivered one when its copy is deleted an hour after the receipt (see Retention).

A successful create answers `201 {transfer_id, chunk_bytes, chunks, item_id, card}`. `item_id` is the id of the approval item filed on the sender's conversation, or `null` when the item could not be filed (the transfer stands; it can still be answered through the Coordinator) or is held for the Coordinator (see "Consent card hold"). `card` says which: `filed` (`item_id` is set), `held` (filed when the hold ends, if the transfer still waits) or `failed`. A client that wants to tell its agent "an approval card exists" should check `item_id`, and should report a `null` as failed only when `card` is `failed`; journals from before the fields answer without them (before `card`, a `null` may be either).

**One recipient per transfer.** A transfer goes to exactly one agent device, fixed when it is created: the room's agent devices (its recorded owner and joined participants, agent devices of the room's user only) other than the sender's. When that leaves none and the sender's device is both the room's owner and a joined participant — a same-device room, two sessions of one bridge — the sender's own device is the recipient. Delivery is tracked per transfer, not per device, so a room with nobody to receive the file is `409 {error:'conflict', detail:'no_recipients'}` and a room with more than one possible recipient device is `409 {error:'conflict', detail:'multiple_recipients', message}`, both before any quota is reserved; send from a room with only the receiving box in it. A device that joins the room later is not a recipient: only the device stored at create may fetch, confirm or fail the transfer, receives its `ready` frame, finds it in `GET /transfers?for=me`, and is named on the card. A sending box may have at most `MATRON_TRANSFER_MAX_AWAITING_PER_SENDER` (default 50) transfers waiting for the user's approval at once (consent `awaiting_user`, phase `open`); the next create is `409 {error:'conflict', detail:'too_many_awaiting', message}`, until one of them is answered, cancelled or expires.

`scan` is optional, pre-computed by the sender's bridge against the bytes before it ever asks the journal to hold them: `{verdict: 'clean' | 'flagged' | 'not_scanned', findings: [{kind, line}]}`. `line` is a 1-based line number, `member:line` for a match inside an archive, or a bare member name (e.g. `app/.env`) for a `sensitive_file` finding — an archive member whose name alone looks sensitive; any non-empty string up to 300 characters is accepted, flattened to one line; the matched text itself is never sent or stored, only what kind of secret it looks like and where. A `flagged` transfer still files its card for the user — only the *Coordinator's* automatic approval refuses it (below) — the user can always see and approve their own agents' traffic.

`causes` is optional: the causes of the sending session's turn, the same `[{kind, ref?, at?}]` list, with the same kinds and limits (1–8 entries, `ref` at most 200 characters), that a `spawn_request` or `agent_invite` carries (see "Coordinator consent approval" → *Causes*). Absent or `null` is a transfer with no causes; any other value that does not normalise is `400 bad_request` and nothing is created. They are stored on the transfer and shown on its `GET /consent/pending` row.

**`PUT /transfers/:id/chunks/:n`** — `x-chunk-sha256` identifies the chunk; its `Content-Length` must equal the exact size that chunk number is expected to hold (every chunk is `TRANSFER_CHUNK_BYTES` (32 MiB) except the last, which holds the remainder) or the call is `400 chunk_mismatch` before the body is even read. 32 MiB keeps every chunk body well under the 100 MB a proxy in front of the server may cap request bodies at. A chunk may be re-sent (a retried upload after a dropped connection); the write is to a private temp file first, so a failed or retried PUT never leaves a half-written chunk in place. Chunks may arrive out of order and the upload may be resumed after a restart from whichever chunk numbers the status route (`GET /transfers/:id`) says are still missing. Once the transfer leaves phase `open` (cancelled, declined, or already fully uploaded), every chunk PUT answers `409 closed`; so does one that arrives while a `/complete` is hashing the chunks, and one whose body has been read when either has happened meanwhile — that chunk is never moved into place. A late PUT never touches an upload that is already complete: its own temp file is discarded and the verified chunks stay; only a transfer that ended for good (cancelled, declined, failed, expired) has its directory cleared.

**`POST /transfers/:id/complete`** hashes the chunks on disk, in order, and compares the result to the declared sha256. A mismatch moves the transfer to `failed`, deletes the bytes, tells the sender `{kind:'transfer', event:'failed', transfer_id, reason:'sha256_mismatch'}` and answers `422 sha256_mismatch` — nothing is ever released on a mismatch, however it was approved. A match that is also already `approved` releases the file; one that is not yet approved waits for the card. Calling it again once uploaded is a no-op `200`. Only one `/complete` runs per transfer at a time: one that arrives while another is still hashing, or while a chunk PUT of the transfer is still being received, answers `409 {error:'conflict', detail:'hashing'}` and changes nothing — the caller should retry later, when it will get the first call's outcome (a `200`, or `409 closed` after a mismatch). Hashing a large file takes a while, so a client should allow a generous timeout on this call.

**`GET /transfers/:id/content`** serves a `released` transfer, or a `delivered` one within an hour of its receipt (so a receiver that crashed right after verifying, before writing its own copy, can fetch it again). Anything else is `404`. It supports `Range: bytes=a-` and `bytes=a-b` (`206`, `content-range`); any other Range form (a suffix range, a start past the end) is `416` rather than silently served whole — a bridge resuming a partial download must treat a `200` body as "start over", never append it to a `.part` file. Response headers always include `content-disposition: attachment`, `x-content-type-options: nosniff` and `cache-control: private, no-store`: the content type is whatever the sender declared, served as-is but never sniffed or rendered inline.

**`POST /transfers/:id/received`** takes the receiver's own sha256 of what it actually wrote to disk — a last confirmation that nothing was corrupted in transit or on the receiving side, separate from the journal's own check at `/complete`. A mismatch is `400`; a match moves the transfer to `delivered`, tells the sender `{kind:'transfer', event:'delivered', transfer_id}` and writes a line into the room. Calling it again with the same sha256 is a no-op `200`.

**`POST /transfers/:id/failed`** `{reason}` — a recipient bridge that fetched a released file but could not save it (disk full, a write error, its own sha256 check failing for good) gives up on it. Only a recipient device of the transfer may call it; anyone else gets `404`, as on every other route. It works only while the transfer is `released`: it moves the transfer to `failed`, deletes the journal's copy, tells the sender `{kind:'transfer', event:'failed', transfer_id, reason:'receiver: <reason>'}` and writes `` Not received: `<name>` could not be saved on the receiving box: <reason> `` into the room. `reason` is optional free text, flattened to one line, stripped of markdown and capped at 200 characters (a non-string is `400`). Calling it on a transfer that is already `failed` is a no-op `200`; any other phase is `409 closed`.

### The consent card

The moment a transfer is created, the journal files a tracker item — a `question` on the sender's own conversation, `Approve` / `Decline`, the same mechanics as a spawn or chat consent card (see "Agent-spawned sessions" → "Tracker item" for the shared rules: invisible to every agent, answered on the item itself or through `GET /consent/pending` / `POST /consent/answer` by the Coordinator, closed exactly once). Its title is `Approve file transfer: <name> (<human size>) from <sender box> to <room title>`; its body names the sender and its session, the recipient box and its session(s) in the room, the file name and size, the content type, the sha256, and one of three lines for the scan:

- `✅ clean`
- `⚠️ N possible secrets: <kind> (<line>), …`
- `not scanned (binary or unsupported format)`

plus the sender's note (`reason`), if any, in a fenced block. Unanswered, the card expires after 7 days (below).

**The Coordinator may not approve a `flagged` transfer.** Every other consent rule applies as usual (the transfer cap, the reason, the user being able to answer first) but a transfer whose scan verdict is `flagged` can only be approved by the user in person — the Coordinator's attempt answers `403 secret_scan_flagged` and changes nothing. Declining a flagged transfer is unaffected.

**Nor a transfer the Coordinator sent.** One sent from the Coordinator's own conversation answers `403 {detail:'own_ask_unverified', why}`, whatever its causes resolve to: a file the Coordinator sends is the user's to approve. Declining one is unaffected.

**A transfer the Coordinator had another session send** — one whose `causes` show a carry-on, room message or spawn of the Coordinator's behind it, exactly as for a relayed spawn or chat ask (a turn that could hide such a relay is treated as one) — depends on the user's switch *Let the Coordinator approve file transfers* (`user_settings.coordinator_transfer_consent`, `PUT /coordinator {transfer_consent}`, clients only, or `matron-admin coordinator transfers <user> on|off`; default **off**). Off, the approval answers `403 {detail:'own_ask_unverified', why}` and the file is the user's to approve. On, it is answered like any other transfer, and its decision row records `cause_kind 'setting'`, `cause_ref 'transfer_consent'`. The switch covers transfers alone: a relayed spawn or chat ask keeps the own-ask rule below, and a flagged file, a user-only box and the Coordinator's own sends stay the user's either way, unless the user also switches on *Let the Coordinator approve file transfers between my own boxes* (below).

**Transfers among the user's own boxes** depend on a second, separate user switch, *Let the Coordinator approve file transfers between my own boxes* (`user_settings.coordinator_own_box_transfers`, `PUT /coordinator {own_box_transfers}`, clients only, or `matron-admin coordinator own-box-transfers <user> on|off`; default **off**). On, a transfer that stays among the user's own boxes and sessions may be approved by the Coordinator without the user, **including one the Coordinator sent from its own session** and one it had another session send (no cause trace is needed); the decision row records `cause_kind 'setting'`, `cause_ref 'own_box_transfers'`. It qualifies only when the sending box, every receiving box and the room are this user's; none of them is user-only, protected or private; the sending conversation is the user's; and the room involves no other person (not a `person_rooms` or `fed_rooms` room, no member device of another user). It never covers a file whose scan verdict is `flagged` (still `403 secret_scan_flagged`), a transfer to or from another person, or a transfer with an integration in its lineage. The transfer cap still applies. Off, the rules above stand. A panic lock turns it off with the other switches.

**A transfer to a protected box.** A transfer whose recipient (or sender)
is a protected box is user-only, like a user-only box's. When the
recipient is protected and the account has an approval key, the card has
`step_up: true` and a `subject`, and the user's Approve tap must carry
`approval`, a `consent` statement over it (`{op:'transfer', ask:
<transfer id>, box, file_sha256, size, decision:'approve'}`). That
statement is forwarded to the recipient as `transfer.approval` on its
`ready` frame and as `approval` on its `GET /transfers?for=me` row, for the
box to check against its pinned keys; it covers the id, box, sha256 and
size, not the name, type, room, sender or note. See *Approval keys
(step-up)* → *Protected boxes*.

**Transfer cap.** The Coordinator's transfer approvals are counted apart from its chat and spawn approvals: at most `MATRON_COORDINATOR_TRANSFER_DAILY_CAP` (default 100; `0` is no cap) per rolling 24 h, past which an approval is `409 {detail:'daily_cap', cap}`. They do not count toward the daily cap on chats and spawns.

**Private devices.** A transfer involves a private device when the sending box or any receiving box is private, or the room or the conversation it was sent from is owned by a private box. An ordinary (non-private) Coordinator neither sees such a transfer in `GET /consent/pending` nor is nudged about it, and answering it — approve or decline — is the same `404` as an unknown id; the user answers it, or a private Coordinator does. Only a transfer still waiting for the user counts, so an answered one gets its usual `409` whatever boxes it involves.

### Frames

Every transfer event sent to a live device takes the shape `{kind:'transfer', event:'<name>', transfer_id, ...}`:

| event | to | when |
|---|---|---|
| `ready` | the recipient device | released — carries `transfer_id` like every transfer frame, and the whole `transfer` object (`id, room_id, name, size, sha256, content_type, from_name, from_convo_id, reason, approval?`; `id` repeats `transfer_id`, and `reason` is the sender's note from `POST /transfers`, the text the card shows, or `null` when there was none) so a bridge can file its own card without a follow-up request; an offline recipient box is woken. `approval` is present only for a transfer to a protected box approved with a signature (below) |
| `declined` | the sender | the user or Coordinator declined |
| `failed` | the sender | the uploaded bytes didn't match the declared sha256 (`reason:'sha256_mismatch'`), or a recipient could not save the file (`reason:'receiver: <its reason>'`, from `POST /transfers/:id/failed`) |
| `delivered` | the sender | a recipient verified its own copy |
| `expired` | the sender | 7 days passed with the transfer still uncollected |

A recipient bridge that was offline when `ready` fired catches up with `GET /transfers?for=me` on reconnect — the same information, as a list.

The room itself only ever sees two kinds of durable event for a transfer: a `file` event (sender `journal`, no `blob_ref` — the bytes live behind the transfer id, not a media blob; payload `{name, size, sha256, content_type, transfer_id, from_name, from_convo_id, reason}`, the same values as the `ready` frame's `transfer`) when it is released, and a plain `text` line in the journal's voice for a decline, a successful delivery, a receiver's failure to save it, or an expiry, e.g. `` Delivered `notes.txt` (2.0 KB), sha256 verified. `` A decline reads `` Not sent: `notes.txt` was declined by the user. `` or `` Not sent: `notes.txt` was declined by the Coordinator: <reason> `` (the reason flattened to one line, without markdown, at most 200 characters), so a sender whose session was reaped before the `declined` frame arrived still finds it in the room.

### Retention

The journal keeps a transfer's bytes for as long as they are useful and no longer:

- a **delivered** copy is deleted one hour after the receiver's verified receipt — long enough for a receiver that crashed between verifying and writing its own copy to fetch it again, short enough that a successful transfer doesn't sit on disk forever;
- an **open or released** transfer nobody has collected — whether or not the user has even answered the card yet — is marked `expired` 7 days after it was created: its bytes are deleted, its card (if still open) closes with "Expired after 7 days.", the sender is told (`event:'expired'`) and the room gets `` File `<name>` expired after 7 days without being collected. ``;
- a **declined, cancelled or failed** transfer's bytes are deleted at once, by the route that ends it; a periodic sweep also clears any leftover chunk directory for one of those, as a backstop for a server that crashed between the state change and the delete.

This sweep has no on/off switch and no configurable window — unlike the
TTL passes elsewhere in *Retention* below, it only ever deletes bytes the
state machine has already decided are done for, never "everything older
than N" against a setting that could be left misconfigured — so it always
runs on the same schedule as the rest of *Retention*.

## Items (task & decision tracker)

Items are journal-owned rows (`items`, `item_comments`), scoped to the
user like everything else, with a per-user `#num` starting at 1. The
conversation log carries only **marker events** of type `item`, written by
the journal itself on **every** mutating route — create, comment, close,
reopen, rank, and `PATCH` (`updated`) alike; the only markerless write is
the agent's transcript write-back, which finishes a job the apps already
know about. Agents cannot `publish` one (`item` is not an
`AGENT_PUBLISH_TYPES` member — a bare publish is `bad_request`). Each
marker is appended **after** the item's own transaction has committed, not
inside it: a broadcast can never advertise a write that then rolls back,
and the cost of that ordering is that a marker append which itself fails
(e.g. the origin conversation was deleted underneath it) is logged and
swallowed — the item write stands.

Immediately after a marker whose `action` is `created`, `commented`,
`closed`, or `reopened` (never `reordered`/`updated`), the journal appends
one more event — same conversation, same sender — to the same conversation:
a plain `text` flagged `fallback_for: "item"` (plus `item_id`, `num`,
`action`), so a pre-tracker client that cannot render `item` at all still
sees the traffic (spec: "Old-client fallback"). New clients (the journal's
own bridge and Apple apps) hide it; it never counts toward search or an
extra push — the marker already made that decision. This is a temporary
degrade path for clients predating the tracker, not a second timeline.

### Routes (Bearer, either device kind)

| Route | Body / query | Response |
|---|---|---|
| `GET /items` | `convo, kind (one or several, comma-separated), state=open\|closed\|done, awaiting, label, sort=rank\|updated\|acted, since, limit≤500, cursor, scope=mine\|shared (shared: kind/state/awaiting/limit/cursor only, and not state=done; rows carry owner{user_id,name,github_login} and repo)`. `state=done` is For you's Done view: closed items, plus open agent-filed ones with a `last_user_input_at` that are not awaiting the user (answered, waiting on their agent). `sort=acted` orders by the user's last action on the item (`last_user_input_at`), falling back to `closed_at`, then `updated_at`; newest first | `{items:[…], next_cursor}` |
| `GET /items/:id` | `:id` = `it_…` or `#num` (URL-encode `#`) | `{item, comments:[…]}` |
| `GET /items/:id` (shared) | `:id` = `it_…` of a colleague's item visible under *Shared visibility* | `{item, comments}` with `item.owner`; any other method or sub-route on it is **403 `forbidden`** |
| `POST /items` | `{kind, title, body?, labels?, links?, attachments?, actions?, multi_select?, recommended_action?, recommended_reason?, step_up?, subject?, awaiting?, position?, after?, before?, convo_id, supersedes?, on_behalf_of?:'user' (agent callers only), private?: boolean (an owner-only item — see *Sharing between people → What a grantee reads*)}` + optional `Idempotency-Key`; `position` is **exclusive** of `after`/`before` (given together is 400); `after`/`before` may be given alone or together (a midpoint between the two, consistent with `/rank`; none means bottom) | 201 `{item}` (200 on replay) |
| `PATCH /items/:id` | `{title?, body?, labels?, links?, awaiting?, actions?, multi_select?, recommended_action?, recommended_reason?, step_up?, subject?, mission?: id \| "#num" \| null}` — `attachments` is **400** (create-only in v1; it used to be dropped silently, which told a client its blob had landed), and a patch carrying neither a field nor `mission` is **400**. `mission` moves the item to that mission, or detaches it when `null`; it is an explicit move only, never inferred. Fields and the move are one write with one `updated_at`. | `{item}`. **404** if `mission` names a mission that does not exist **or** is invisible to the caller — the same sieve `GET /missions/:id` applies (see *Missions & milestones → Visibility*), never a 403, so a hidden mission is not an existence oracle here either. **409** only for `awaiting` on a closed item (clearing it with `null` is fine); a **closed mission is not refused** as a move target in v1 — closing a mission blocks on open items precisely so they can be moved, and a finished mission must stay correctable. |
| `POST /items/:id/comments` | `{body?, attachments?, action?, selected?, reply_to?, replaces?, approval?, actions?, multi_select?, recommended_action?, recommended_reason?, step_up?, subject?, as_convo_id?}` (body or attachments required, unless `action` is given; `step_up`/`subject` with an agent's `actions` only) + optional `Idempotency-Key` | 201 `{item, comment}` (200 on replay); `action` from an agent is **403 `forbidden`**, one not among the current `actions` of what it answers (the item, or the comment `reply_to` names) is **400 `unknown_action`** — see *Action buttons*; `actions` from a client is **403 `forbidden`**, on a closed item **409 `conflict`** — see *Comment action buttons* |
| `PATCH /items/:id/comments/:cid` | `{blob_ref, transcript}` — agent only, else 403 | `{comment}` |
| `POST /items/:id/close` | `{resolution, comment?, as_convo_id?}` | `{item, comment}`; 409 if already closed |
| `POST /items/:id/suggestion` | `{action:"start"\|"dismiss", mission_id, mutation_key}` | Owner clients only. 200 `{action, item, comment_id}` or 409 `{error:"conflict", item}`. See *Project suggestions*. |
| `POST /items/:id/reopen` | `{comment?, as_convo_id?}` | `{item, comment}`; 409 if already open |
| `POST /items/:id/rank` | `position:'top'\|'bottom'` exclusive of `after`/`before` (given together is 400); `after`/`before` may be given alone or together (a midpoint); zero given is 400 | `{item}`; 409 if the item is closed |

Item shape: `{id, user_id, num, kind, state, resolution, awaiting, rank,
title, body, labels[], links[{url,title?}], supersedes, origin_convo_id,
origin_device_id, created_by, created_at, updated_at, closed_at,
comment_count, last_comment_at, last_user_input_at, attachments[], has_image,
mission_id,
mission_num, consent, actions[], chosen_action, step_up, subject, origin_convo_title, device_name, working}`.
`device_name` is the name of the box whose session filed an agent's item —
the writer of the item's own first post, named the way a comment's
`device_name` names its writer — so a thread can head the body with it. A
handed-over item keeps naming the box of the conversation that filed it.
`null` on an item the user filed, on a contributor's item (`contributor`
names them), when the device is gone, on every item from another person's
log, and when a private box filed into a conversation that is not
private-owned (an ordinary agent can read that item; the name stays off it
for every reader).
`last_user_input_at` is when the user last acted on the item: their latest
comment, action tap, close or reopen, else the filing time of an item they
filed themselves; `null` when only agents have touched it. Clients order
closed items by it, newest first, falling back to `closed_at`.
`origin_convo_title` is the title of the item's origin conversation (at most
200 characters), so a client can say where an item was filed without a second
fetch; `null` when that conversation is untitled, gone, or not owned by the
item's user. It is read at request time and is not part of the item's own
state: renaming the conversation does not bump the item's `updated_at`, so a
`since` delta does not re-deliver the item. A client that also holds the
conversation list should prefer that list's live title and use this field for
origins it has not loaded. `consent` is `'spawn'` or `'chat'` on the journal's
mirror of a consent card (see *Agent-spawned sessions → Tracker item*), `'memory'`
on a memory proposal's question (*Memories* → *Memory proposals*; there is no
card, the item's own buttons answer it) and
`null` on every other item; clients may use it to embed the card. `mission_id`/`mission_num` are the mission this item belongs
to — both `null` when it has none — set by `PATCH /items/:id {mission}` or
inherited when the item's origin conversation joins a mission (see *Missions
& milestones*, whose *Visibility* section covers what an ordinary agent may
learn from `mission_num`). `links[].url` must be `http(s)://` or the apps' own `matron://` (item
links, consent asks — see *Agent-spawned sessions → Tracker item*); any
other scheme is 400. **Consent mirrors** — the items the journal files for
spawn and agent-chat consent cards — are invisible to every agent caller
(404 on read and mutation, absent from `GET /items`); see that section. `attachments`
here is the item **body**'s attachments (set at create only, v1) — a
comment's own attachments live on the comment. Comment shape:
`{id, item_id, author, device_id, kind:'comment'|'status', body,
created_at, attachments[{blob_ref,mime,name,size,width?,height?,transcript?,transcript_status?}], meta, action, reply_to, actions, chosen_action, step_up, subject, approval, device_name, convo_id, convo_title}`.
**Step-up.** `step_up` (boolean) marks an item, or a comment's buttons, as
needing a tap signed with an approval key; `subject` (a flat object of
strings, or `null`) is what the user is shown and signs over; a comment's
`approval` (`{statement, signature}` or `null`, owner's reads only) is the
signed approval its tap was accepted with. A tap on a step-up item, or on a
step-up comment's buttons, carries `approval` once the account has a key
(`403 approval_required`, `400 approval_invalid`), and its `commented`
marker's `comment` gains `signed: true` and `key_id`. An owner with no key
gets an ordinary item and `step_up_ignored: true` in the reply. On a
step-up item of an account with a key only a client's signed patch lowers
the mark, and no one changes its subject; another person's view shows `step_up: false`,
`subject: null`. Validation (`invalid_subject`, `invalid_actions`) and the
rules are in *Approval keys (step-up)* → *Step-up items and comments*.
**Comment author.** `device_name`, `convo_id` and `convo_title` say who wrote
an agent's comment: the name of the box (`device_id`'s device) and the
conversation its session writes from, so a thread several sessions post in
can show which one said what. An agent names its session with `as_convo_id`
on `POST /items/:id/comments`, `/close` and `/reopen` (the same field the
handover routes take). It labels and does not authorise: a conversation the
caller could not write to is dropped and the comment is stored without it;
a value that is not a non-empty string of at most 128 characters is 400. A
client's `as_convo_id` is ignored. All three are `null` on a user's comment
and on the journal's own lines; `convo_id` and `convo_title` are `null` when
the bridge sent none (and on every comment from before the field).
An ordinary agent gets `null` for all three on a private box's comment, and
`null` for `convo_id` and `convo_title` when the conversation named is one a
private box hosts (a public box that joined it may name it; its own
`device_name` still shows). The sieve applies to the thread read and to every
comment a write hands back. Another person's view of a thread (*Shared
visibility*, a granted mission) never carries them.
`width`/`height` (spec 2026-10-01, item thread layout shift) are the image's
displayed pixel size, stamped by the journal from the blob's header when the
attachment is stored (and backfilled after boot onto older comments) so the
apps can reserve the image's aspect ratio before its bytes load. Server-
attested like `transcript`: a size a client sends is dropped. Absent on
non-image attachments and on images the journal can't size.
**Inline attachments.** An item body or comment body may place one of its
own attachments in the text as `![caption](attachment:<blob_ref>)` (grammar
`!\[([^\]\n]*)\]\(attachment:([A-Za-z0-9_-]{1,128})\)`; refs inside fenced
blocks or covered by an inline code span are literal text, while a code span
wholly inside the caption does not hide the ref). A ref must name a blob in the **same
write's** `attachments` — for `PATCH` `body`, the item's existing body
attachments — or the write is **400 `{error:'invalid_attachment_ref', ref}`**.
**Attachment limit.** An item create or a comment carries at most 20
attachments; more is **400 `{error:'too_many_attachments', max: 20}`** and
nothing is stored. Clients split a larger set across several comments.
Apps split the body there (text, attachment, text …), show each attachment
once (a repeated ref renders as its caption), and append the ones no ref
places. Apps that render refs send `X-Matron-Item-Inline: attachments` on
item requests; to a client without it, item and comment bodies in `/items`
replies carry each ref as its caption (`(image)` when empty). Agents always
get the stored text. The chat fallback line and unseen snippets use the
caption form.

**Working indicator.** `working` says whether the session that owns the item
(`origin_convo_id`) is busy, so an item thread can show the indicator a chat
shows for its own conversation. It is `null` when there is nothing to show,
else `{state, since, until}`:

- `state: "running"`: the owning conversation's `session_state` is `running`
  and the user's last write on the item that reaches the agent (below) came
  at or before the moment that turn started, or there is none. The turn may or may not be
  about this item. `since` is when that turn started (`null` when not
  recorded); `until` is `null`.
- `state: "queued"`: the user wrote something on the item that reaches the
  agent as a turn (a comment, an action tap, a close, a reopen, or filing the
  item; the same writes that wake the box, so never a notice's Seen tap and
  never a reply that stays on a consent card), and no turn has started since.
  The box is being started, the session resumed, or the reply is waiting
  behind the turn in flight. `since` is when the user wrote; `until` is when
  the state lapses if nothing else happens: 10 minutes after the write, or 15
  seconds after the end of a turn that was already running when the user
  wrote (the reply either starts the next turn at once or was taken into the
  one that ended). A client stops showing the indicator at `until` without
  asking again.
- `behind_turn: true` on a `queued` state: the session is `running`, but on a
  turn that started before the user wrote, so the reply is waiting for that
  turn to end. `until` is `null` while the turn runs. A client says the agent
  is busy with something else and the reply goes next, not that the agent is
  working on it. Absent on every other state. A bridge that steers a reply
  into the running turn says so with `item_taken` (below), and the item then
  reads `running`.

**`item_taken` (agent op).** `{op:'item_taken', convo_id, item_id,
comment_id}` tells the journal that the owning bridge took the user's reply
or tap `comment_id` into the turn its session is running. The journal clears
the item's ask (`turn_requested_at`), so `working` reads `running` instead of
`queued` behind the turn, and appends a `session_status` event carrying the
conversation's state (`running`) so an open item view re-reads the item. It
does this only when the item is the user's and owned by `convo_id`, that
conversation belongs to this agent device and is `running`, and the item's
current ask was made by `comment_id` itself. Any later write that asks for a
turn (another reply, a close, a contributor's comment) replaces the ask and
keeps its own wait.
Otherwise nothing happens and nothing is sent back. A client gets
`forbidden`; a frame missing any of the three ids gets `bad_request`. A
journal without the op ignores it, as it does any unknown op.

It is derived at read time from the item's last such write and the
conversation's last turn start and end, like `origin_convo_title`: a turn
starting or ending does not bump the item's `updated_at`. An open item view
follows it by re-reading the item when a `session_status` event arrives for
`origin_convo_id`, as well as on the item's own markers. The reply to the
write that queues the turn (`POST /items`, `/comments`, `/close`, `/reopen`)
already carries the new `working`. An accepted handover drops the pending
write, which was addressed to the previous owner. Another person's view of an
item (*Shared visibility*, a granted mission) never carries the field.

`meta` is `null` for an ordinary comment, `{action:"<label>"}` for an action
tap (plus `reply_to:"<comment id>"` when the tap answered a comment's
buttons), and `{from:{state,
resolution,awaiting}, to:{…}}` for the synthetic `status` comment a
close/reopen writes. `action` is `meta.action` lifted to the top level — the
tapped label, `null` on every other comment; `reply_to` is `meta.reply_to`
lifted the same way. `actions` / `chosen_action` are the buttons the comment
itself offers and the latest tap on them — `[]` / `null` on every comment
that offers none (see *Comment action buttons*).

**Action buttons** (2026-09-24 item-actions contract). `actions` is up to
four one-tap answers an agent offers on an item (`["Go"]`, `["Option A",
"Option B"]`) — `[]` when none, on every item. Set on `POST /items` or
`PATCH /items/:id` (by anyone who may PATCH the item; `[]` clears). Each
label is trimmed, 1–40 characters, on one line (no control characters or
line/paragraph separators), and the list is unique case-insensitively;
anything else — including a non-array — is **400 `{"error":"invalid_actions"}`**
(duplicates are refused, not folded). A user taps one by posting an ordinary
comment with `action: "<label>"`: the label must match one of the item's
**current** `actions` exactly after trimming (checked in the comment's own
transaction) or it is **400 `{"error":"unknown_action"}`**; an empty `body`
becomes the label. Only a client may send `action` (an agent is **403**);
`action: null` is the same as leaving it out. The comment stores
`meta.action`, and the item's `chosen_action` becomes that label in the same
write — it is always the most recent tap's label, `null` before any tap.
Everything else is the ordinary user comment: it flips `awaiting` to
`agent`, reopens a closed item, emits the `commented` marker (and its
fallback text, whose prose is the label), wakes the box and pushes as any
user comment does. A `PATCH` that changes `actions` clears `chosen_action`
(the old tap no longer answers the new offer); re-sending the same list
leaves it. An idempotent replay of a tap answers with the original comment
even if the offer has changed since. Old clients ignore the new fields and
see an action tap as a plain comment whose body is the label.

**Comment action buttons** (2026-10-04 comment-actions contract). The same
pair one level down, so an agent can ask a follow-up question on an item
that already exists instead of filing a second item for it. An **agent's**
`POST /items/:id/comments` may carry `actions`: the same list, the same
validation and the same **400 `invalid_actions`** as on an item; `[]` or
`null` is "none". The comment stores the list and returns it as
`comment.actions`, with `comment.chosen_action` `null`. A non-empty list is a
question to the user, so the same write sets the item's `awaiting` to `user`;
on a closed item that is **409 `conflict`** and nothing is written (reopen
first). A client sending a non-empty `actions` is **403 `forbidden`**. The
words are still required: buttons without a `body` or an attachment are 400.

The user taps one by posting a comment with `action: "<label>"` **and**
`reply_to: "<comment id>"`. The label must match one of **that comment's**
`actions` exactly after trimming, and the comment must be an ordinary
comment of this item; anything else — an unknown id, a comment of another
item, a `reply_to` that is not a string, or a `reply_to` without an `action`
— is **400 `unknown_action`**. The tap is otherwise the tap described above:
an empty `body` becomes the label, the tap comment stores `meta.action` and
`meta.reply_to` (returned as `comment.action` / `comment.reply_to`), it flips
`awaiting` to `agent`, emits the `commented` marker and wakes the box. What
differs is which row records the choice: the **asking comment's**
`chosen_action` becomes the label (the latest tap wins, as on an item) and
the item's own `chosen_action` is left alone. Without `reply_to` a tap
answers the item's own `actions`, exactly as before this contract. Each
question in a thread keeps its own buttons and its own answer; a later
question does not clear an earlier one. A typed reply marks no button.

**Multi-select answers.** An agent may let the user tick several of the
offered labels and send them together, instead of tapping one: it sends
`multi_select: true` alongside a non-empty `actions` on `POST /items`,
`PATCH /items/:id` or an agent's `POST /items/:id/comments`. Such a list may
hold up to **12** labels of up to **80** characters (the one-tap limits stay
4 and 40); the other label rules are the same. `multi_select` without a
non-empty `actions` in the same write, a non-boolean, `multi_select: true`
together with `step_up` (this write's or, on a PATCH or a follow-up, the
item's), or on a notice is **400 `invalid_actions`**. A write that sets
`actions` without `multi_select` asks a one-tap question, and a `PATCH` that
switches between the two modes clears the answer as a changed list does.
Every item and comment carries `multi_select` (boolean) and
`chosen_actions`: every label the latest answer picked, `[]` before one (a
one-tap answer reads as a list of its one label).

The user answers with `selected: ["<label>", …]` on `POST /items/:id/comments`
(plus `reply_to` for a follow-up question, as with `action`), and may type a
`body` with it. Each label must be one of the current `actions` of a
multi-select question, after trimming, with no repeats; an empty list, a
non-array, `selected` together with `action`, `selected` on a one-tap
question or on one of the journal's own questions (consent cards, mirrors,
hand-over offers) is **400 `unknown_action`**, and an agent sending it is
**403**. An empty `body` becomes the labels joined with `", "`. The comment
stores `meta.selected` and `meta.action` = the first label, and returns them
as `comment.selected` and `comment.action`; the answered row's
`chosen_actions` becomes the list and its `chosen_action` the first label,
so a reader that only knows one-tap answers still sees the question as
answered. A single `action` on a multi-select question (an older app) is an
answer that picked that one label and is stored as one. Withdrawing an
answer puts back the previous answer still standing, whole.

On markers, `multi_select: true` and `chosen_actions` appear on the item,
and on the `comment` object of a comment that asks, only when the question
is multi-select, and `comment.selected` only on a multi-select answer, so a
one-tap marker is unchanged. A push for a multi-select question offers no
notification buttons: it is answered in the app. A step-up item cannot take
a multi-select answer of more than one label.

**Recommended action.** An agent may name the one of the offered labels it
would pick, so an app can draw that button as the primary one and the rest
as secondary: `recommended_action: "<label>"` alongside `actions` on
`POST /items`, `PATCH /items/:id` or an agent's `POST /items/:id/comments`,
with an optional `recommended_reason`, one line the app shows muted under
the buttons. It is a hint for drawing the buttons only: any of them is still
a valid tap, and nothing else changes when the user picks another.

- `recommended_action` must equal one of the `actions` of the same row
  exactly (after trimming): this write's list, or on a `PATCH` without
  `actions` the stored one. A non-string, a label not offered, one on a
  comment that offers no buttons, on a multi-select question or on a notice
  is **400 `invalid_recommended_action`**. `null` or `""` clears it.
- `recommended_reason` is a string of 1–120 characters on one line (no
  control characters, line separators or lone surrogates, checked before
  trimming), sent only together with a
  non-empty `recommended_action`; anything else is **400
  `invalid_recommended_reason`** (with `max: 120` when too long). Sending
  `recommended_action` sets the pair: a write that leaves the reason out
  leaves the recommendation without one, and `recommended_reason: null`
  alone clears only the reason.
- A `PATCH` that changes `actions` without naming a recommendation keeps the
  old one only while its label is still offered (and the question is still
  one-tap); otherwise it is cleared.
- Every item and comment carries `recommended_action` and
  `recommended_reason` (`null` when none). On markers both appear on the
  item, and on the `comment` object of a comment that asks, only when there
  is a recommendation, so every other marker is unchanged; an app reads a
  missing key as none. No marker about a consent item carries them (no
  agent can read that item, and a reply on it reaches the asking agent as a
  turn). A grantee's read (`shared_via: 'grant'`) and a
  reader that gets an integration's labels replaced show `null`. Old clients
  ignore both fields and draw every button alike.
- A contributor's write and a user's tap offer no buttons, so a
  recommendation on one (on this journal or through a copy of the mission
  on another, and on a tap that answers one of the journal's own questions)
  is refused the same way, with the same `max`. The owner's
  recommendations, the item's and its comments', do not appear in the
  markers a contributor's conversation hears, whether the contributor
  reads the item through the share or the org rule too.

The `commented` marker's `comment` object carries `actions`,
`chosen_action` and `reply_to` too, so a connected app draws the buttons
under a new question, and marks the chosen one under the asking comment when
the tap's marker arrives (`comment.action` + `comment.reply_to`), without
refetching the thread. A bridge words the turn from `comment.action` as it
does for an item tap. A grantee's read (`shared_via: 'grant'`) shows the
comments with `actions: []` and `chosen_action: null`: the buttons are the
owner's to tap. Old clients ignore the new fields: they show the question as
a plain comment and the user answers in words. `idem_key` is an internal column on both and is never
returned (same stance as the event shape's `user_id`/`idem_key`/`blob_ref`
strip); a comment omits `user_id` too — the caller is the owner by
construction.

An item's or comment's action set may carry the optional boolean
`retired: true` in snapshots and item markers; absent means not retired.
Retired offers retain their labels but cannot be tapped (including
multi-select); a stale tap answers `400 unknown_action`.

After receiving a typed user comment, the bridge sends
`PATCH /items/:id` with `{"retire_actions_for":"<reply comment id>"}`.
This uses ordinary item-write authorization. The journal validates that the
reply is a non-withdrawn, non-tap user comment on that item, then retires
unanswered offers preceding it. Already answered sets and newer follow-up
questions are unchanged. Repeating the patch is harmless. Built-in notice
acknowledgements, consent mirrors and journal-owned follow-up offers are
not retired by this operation.
A changed item action list or selection mode resets retirement, and so does
re-sending the same item action list (that is how an agent offers the buttons
again). Signed (`step_up`) action sets are never retired: a typed question
about an approval keeps the approve button live.

The quiet `updated` marker carries the item's current retirement flag
and `retired_comment_ids` (the comment sets newly retired by that patch).
Clients can refresh item detail as for other item edits. Older clients may
ignore these fields. If the agent still needs a tap, it offers a new set on
a follow-up comment.

An attachment's `transcript` is **never caller-authored**: it is written only
by the journal's own transcription job (below) or by the origin bridge's
`PATCH /items/:id/comments/:cid`, and one supplied by a client on a create
or a comment is stripped before storage (not a 400 — the blob still lands,
just without the forged words). It is the text the apps show in place of a
voice note, so it must never be caller-authored. `transcribed_at` (ms) is
stamped alongside it by both writers.

**Voice-note audio expires; the words do not.** `MATRON_VOICE_NOTE_TTL_DAYS`
(default 7, `0` disables): the retention scheduler deletes an `audio/*`
attachment's blob once its transcript is older than that (`transcribed_at`,
or the comment's `created_at` for entries from before the stamp), rewriting
the entry in place with `expired: true` — every other field, `blob_ref` and
`transcript` included, is kept, so a thread still reads as it did and a
client that fetches the blob gets the ordinary 404. Audio with no
successful transcript (none, `pending`, `failed`) and non-audio attachments
are never touched, and the item's `updated_at` is not bumped. Chat voice
notes (`file` events) the journal transcribed successfully follow their own
rule, keyed on `blobs.transcribed_at` rather than the event: see the cloud
transcription note under `POST /media`. A chat voice note without a
successful journal transcript (a bridge-only one included) is not expired
by age.

**Journal-side transcription.** When the journal has a cloud transcriber
(`MATRON_STT_AZURE_KEY`, see `POST /media`) or whisper configured
(`MATRON_WHISPER_MODEL` — path to a whisper.cpp `ggml-*.bin`; optional
`MATRON_WHISPER_CLI`, default `<model dir>/../build/bin/whisper-cli`;
`MATRON_WHISPER_LANGUAGE`, default `en`; `ffmpeg` on `PATH`), a **user's**
comment with `audio/*` attachments is transcribed on upload, one job at a
time. With both, whisper is the fallback behind the cloud call (see the
cloud transcription note); with whisper alone it is the transcriber:

1. The comment is stored, and the `commented` marker announced, with
   `transcript_status:'pending'` on each audio attachment (`transcript:null`).
   Wake and push behave as for any comment, so a sleeping box boots while
   whisper runs.
2. Each job writes `transcript` and `transcript_status:'done'`, or
   `'failed'` (whisper error, empty result, blob missing or not the user's).
3. When the comment's **last** pending attachment settles, one quiet marker
   follows: `action:'updated'`, the same `comment` (now with transcripts),
   plus `transcription:'done'|'failed'` (`failed` if any attachment failed)
   and `for_action:'commented'`. Sender and `by` are the commenting user's.
   Quiet = no wake, no push, no fallback text.

A bridge that knows the fields **holds the agent's turn** on a marker with a
pending attachment and delivers it from the follow-up marker. On `failed`, or
if no follow-up arrives in time, it can ask the journal to try the
attachment's blob again (`POST /media/:id/transcript`; only a journal with a
cloud transcriber takes it, otherwise the row is answered as it stands) and
PATCH the words in, falling back to its own whisper only where it has one. A bridge
that predates them sees `transcript:null`, transcribes as it always did and
PATCHes the words in — which settles the status, so the journal's job skips
the whisper run — and ignores the `updated` marker like any other. Pending
jobs left by a restart are re-queued at boot. With whisper unconfigured none
of this happens: no status field, and the origin bridge does the job.

A voice note on a new item's **body** (`POST /items` `attachments`, user
callers only) is handled identically: the body's attachments live on a
synthetic comment, so the `created` marker carries that comment (empty
`body`, the attachments `pending`) — only in this case — and the follow-up is
`for_action:'created'`. The item body is still fetched with `GET /items/:id`.

The bridge's PATCH announces itself the same way: one quiet `updated` marker
with `transcription:'done'` (sender = the agent, so no bridge routes it as
input), so an open item view refreshes when the words land.

Rules: the `awaiting` default at creation depends on the kind **and on who
filed it**. An agent-filed item takes the kind default — a `question`
starts `awaiting:'user'` (it is a question *for* the user), a `task`
`awaiting:'agent'`, a `decision` `null`. A **user-created** item (a client
caller, or an agent's `on_behalf_of:'user'`) starts `awaiting:'agent'` for
both `task` and `question` — a user's question is asked *of* the agent —
and `null` for a `decision`. An explicit `awaiting` in the body always
wins, `null` included. A reopen restores the *kind* default regardless of
who created the item. A **user** comment always sets `awaiting:'agent'` and
reopens a closed item. Close clears `awaiting`. Reopen restores the kind
default (decision → `null`). `rank` is one order per user; midpoint
insertion, server-side renormalisation when a midpoint would land within
epsilon of a neighbour.

Visibility: an ordinary (non-private) agent never sees an item whose origin
conversation is managed by a private device — list omits it, every other
route 404s — same predicate as `/search`. Unknown ids, other users' items,
and sieved items are all 404 (never 403 — a refusal must be
indistinguishable from an item that doesn't exist).

Agent write gate: the tracker is scoped to the **user**, not to a
conversation, so once an item clears `visibleItem` any of the user's agents
may `PATCH` it, comment on it, close it, reopen it, or rank it — visibility
is the only check. Two routes are the exception, because they target a
*conversation* rather than an already-visible item: `POST /items` requires
`authorizeAgentWrite` against the body's `convo_id` — the agent manages it
(owns `agent_device_id`, or the conversation has none yet) or has joined it
(`convo_agents` with `state='joined'`) — since a create is really an append
to that conversation; and `PATCH /items/:id/comments/:cid` (transcript
write-back) requires the same gate against the item's *origin* conversation,
since transcribing a voice note is specifically the origin bridge's job, not
any box that happens to see the item. Both refuse the same way as any other
visibility failure: 404, never 403.

### Idempotency

`POST /items` and `POST /items/:id/comments` accept an `Idempotency-Key`
header, scoped to `${device_id}:${key}`. A header present but empty, too
long, or non-string is 400 `bad_request` — a client that believes its retry
is being deduped must never have that silently ignored. A key already
associated with a row (the *same* item for a comment; any item for a
create, since the create-side lookup matches on the key alone) replays
that row verbatim: `200` instead of `201`, and **no second marker is
emitted**. A comment key reused against a *different* item is a genuine
conflict — `409 {"error":"conflict"}` (`idem_key_conflict`) — since a key
is unique per `(user_id, idem_key)` in the schema, not per item.

### Marker event

```json
{ "seq": 123, "convo_id": "c1", "ts": 1699999999000,
  "sender": "user:alice" | "agent:box-2", "type": "item",
  "payload": { "item_id": "it_…", "num": 12, "kind": "question", "title": "…",
    "action": "created|commented|closed|reopened|reordered|updated", "by": "user|agent",
    "awaiting": "user|agent|null", "resolution": "…|null",
    "actions": ["Go"], "chosen_action": "Go|null",
    "comment": { "id": "ic_…", "body": "…", "action": "Go|null", "created_at": 1760000000000|null,
                 "attachments": [ … ] } } }
```

A tap accepted with an approval key's signature adds `"signed": true` and
`"key_id": "<64 hex>"` to `comment`, beside `action` and `reply_to`; both
are absent on every other comment, and the statement itself is never on a
marker (see *Approval keys (step-up)* → *Step-up items and comments*).

`actions` and `chosen_action` are the item's action buttons at the moment of
the marker (see *Action buttons*), on every marker; `comment.action` is the
tapped label when the comment is an action tap, else `null`; `comment.created_at`
is when the comment was left, in ms (`null` when the comment carries no
usable time) — the time a bridge quotes back in an `item_reply` / `item_tap`
cause (see *Causes*), so it must be read from the marker, never recomputed.

Same envelope (`seq, convo_id, ts, sender, type, payload`) as every other
journal event. `comment` is present only when the action carried comment
text or attachments (a bare close/reopen with no note omits it). `updated`
is the `PATCH` marker — a retitle, relabel, or a hand-moved `awaiting`, so
connected clients learn of the edit without re-polling `/items`; it carries
no `comment`. The event's `sender` is the writer's device, so a
client-authored marker is a user event on the origin conversation: the
wake-on-message path fires for `created|commented|closed|reopened` written
by a client device (never for an agent's own write — it's already awake),
and bridges treat those as inbound turns. `reordered` and `updated` are the
quiet pair: neither ever wakes and neither ever pushes.

**Agent comment on another conversation's item.** When an agent comments on
an item whose `origin_convo_id` is a different conversation (it sends its own
`as_convo_id`), the `commented` marker (sender stays `agent:<name>`) carries
`agent_comment: true`, `from_convo_id` and `from_label` (the commenter's
conversation title, one line, at most 120 characters; bidi and zero-width
marks are removed and double quotes become single quotes), and the owner's box
is woken, so its bridge can deliver the comment as a turn. When the commenting
conversation belongs to a private device and the owner's does not, the marker
carries `agent_comment: true` alone: `from_convo_id` and `from_label` are
omitted so no conversation id or title leaks. The owner is still woken. Delivery is throttled
in memory: one comment per 30 s per (item, commenting conversation) and six
per item per 10 min; a throttled comment is still stored and announced, but
without those fields and without a wake. The `201` reply adds
`owner_notified` (boolean) and, when false, `owner_notice` ("The owner session
will not be notified of this comment: <reason>", where the reason is
rate-limited, commenter conversation unknown, owner conversation unavailable,
or, for the user's Coordinator, that its comments do not wake the owner). If
the comment was saved but the marker could not be recorded, `owner_notice` is
instead "The owner session was not notified: the comment was saved but the
notification could not be recorded" and the throttle slot is released so a
retry is not throttled. Both are omitted for the owner's own comments, user comments,
consent mirrors and replayed idempotency keys.

Push: `attention` only when an **agent-authored** marker (`by:'agent'`)
leaves an item `awaiting:'user'` via `created`, `commented`, or `reopened`.
The `by:'agent'` guard applies to every action, `created` included: an
`on_behalf_of:'user'` create is the item the user just asked for, filed by
the agent device — so the `user:*`-sender rule does not catch it — and
buzzing their pocket about their own request is exactly the
self-notification that rule exists to prevent. Everything else (every
user-authored marker, every `closed`, `reordered`, and `updated`) is
journal-sync only. Not a `MESSAGE_TYPES` entry: no
unread-badge or conversation-preview-snippet effect — but the push body
text still runs the event's payload through `snippetOf`, which formats an
`❓`/`⚖`/`☐` glyph + `#num title` for the alert.

## Coordinator

One conversation per user is the **Coordinator**, stored in `user_settings`
(`src/coordinator.js`, `src/coordinator-http.js`) so every device and every
bridge agrees which one it is.

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /coordinator` | client or agent | | 200 `{convo_id: string\|null, consent: boolean, transfer_consent: boolean, own_box_transfers: boolean}`. An ordinary agent reads `null` when the Coordinator is a private-owned conversation. `consent` is the *Consent approval* switch below (default `true`); `transfer_consent` is *Let the Coordinator approve file transfers* (default `false`, see *File transfers*); `own_box_transfers` is *Let the Coordinator approve file transfers between my own boxes* (default `false`, see *File transfers*). |
| `PUT /coordinator` | client only (agent → **403** `forbidden`) | `{convo_id?: string\|null, consent?: boolean, transfer_consent?: boolean, own_box_transfers?: boolean, approval?}` — at least one | 200 `{convo_id, consent, transfer_consent, own_box_transfers}`. **404** for a conversation the user does not own; **400** when no key is present, `convo_id` is not a string/null, empty or over the id cap, or `consent` `transfer_consent` or `own_box_transfers` is not a boolean. `convo_id: null` clears. An unchanged value is a 200 no-op. Once the account has an approval key each change is a signed account action (`set_coordinator`, `set_consent`) and a request makes one change only (**400** `{error:'bad_request', detail:'one_change_per_approval'}`); see *Approval keys (step-up)* → *Account actions*. |

On a change the journal appends a `coordinator` event — payload
`{role: "assigned"}` into the conversation that gained the role,
`{role: "released"}` into the one that lost it — through the ordinary
append+broadcast path, `sender` `user:<name>`. Released is written first.
Clearing emits only `released`; an unchanged `PUT` emits nothing. Agents
cannot `publish` this type. It is not a `MESSAGE_TYPE` (no unread, no
snippet) and never pushes. `hello_ok` and `/snapshot` carry
`coordinator_convo_id` so an app knows the Coordinator on connect.

### Pinned desk chats (`/pins`)

The user's own sidebar entries for standing conversations — an inbox desk,
a help desk, an ops desk — drawn under the Coordinator in every
app (`src/pins.js`, `src/pins-http.js`). A pin points at a **conversation**,
never a box: a desk's conversation id survives idle reaps, `!restart`,
`restart_session`, `/switch` and the box sleeping, and only a deliberate new
session gets a new id. Up to **5** pins per user, in the user's order.

Pin object: `{convo_id, label, emoji, position, device_id, missing?, successor?, created_at, updated_at}`.
`label` is one line of 1–24 characters (code points); `emoji` is a short token without
whitespace (≤16 UTF-16 units) or `''` (the app draws the label's first
letter). `device_id` is the box the pinned conversation runs on. `missing:
true` when the conversation row no longer exists — the apps grey the entry
out with Move pin… and Unpin. `successor: {convo_id, title, created_at}` is
the "new session on this box — move pin here?" hint: the newest top-level
conversation on the same box (not a sub-chat, agent room, guest room, system
conversation or another pin) created after both the pin and the pinned
conversation's last message, unless the user dismissed exactly that one.
Nothing moves without the user.

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /pins` | client only | | 200 `{pins, limit}` |
| `PUT /pins` | client only | `{order: [convo_id…]}` — every pin exactly once | 200 `{pins, limit}`; **400** otherwise |
| `PUT /pins/:convo_id` | client only | `{label?, emoji?}` — at least one; a new pin needs `label` | 200 `{pins, limit}`. New pins go last; one needs no `label` when the chat already has a name (*Chat names and icons*). With `label: ''` the chat has no name of its own and the pin shows the start of its title; journals without `chat_labels_v1` answer that with 400. **404** for a conversation the user does not own; **409** `{detail:'pin_limit', limit}` past the cap; **400** for a bad label/emoji |
| `DELETE /pins/:convo_id` | client only | | 200 `{pins, limit}`; **404** when not pinned |
| `POST /pins/:convo_id/move` | client only | `{to_convo_id}` | 200 `{pins, limit}` — label, emoji and position kept, hint cleared; a pin without a name shows the new chat's title. **404** no such pin or target; **409** `{detail:'already_pinned'}` |
| `POST /pins/:convo_id/dismiss` | client only | `{successor_id}` | 200 `{pins, limit}` — that hint stays hidden until a newer session starts |

Agents get **403** `forbidden` on every route. Every change sends
`{kind:'pins', pins}` to the user's connected clients; so does a
`convo_upsert` that creates or retitles a conversation which is now some
pin's `successor`. A client's `hello_ok` and `/snapshot` carry `pins`
(agents' do not). `/roster` rows carry `pin: {label, emoji}` on pinned
conversations, so an agent can find "the help desk" by the user's name
for it.

### Chat names and icons (`/labels`)

The user's own name and emoji for any conversation of theirs, one of each
per person and chat, synced to every app (`src/labels.js`,
`src/labels-http.js`). The conversation's `title` is never touched: agents,
and people the chat is shared with, keep seeing the title, and nothing here
leaves the user's own journal.

One exception, on purpose: **the name and emoji of a pinned chat are visible
to the user's own agents**, as `pin` on its `/roster` row (*Pinned desk
chats*), however they were written. The name of a chat that is not pinned is
never sent to an agent.

Change: `{convo_id, label, emoji}`, the whole label after the change.
`label` is one line of 1–24 characters (code points) or `''`; `emoji` is a
short token without whitespace (≤16 UTF-16 units) or `''`. With both `''`
the chat has no label. `at` is a version: every change gets a higher one.

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /labels[?since=version]` | client only | | 200 `{changes, at}`: what changed after `since`, clearings included. Without `since`, or with `0`: every label there is. **400** when `since` is empty or not a non-negative integer |
| `PUT /labels/:convo_id` | client only | `{label?, emoji?}` — at least one; `''` clears that part, a part left out stays | 200 `{convo_id, label, emoji}`. **404** for a conversation the user does not own; **400** for a bad label/emoji |

Agents get **403** `forbidden`. A real change sends `{kind:'labels',
changes, at}` to the user's connected clients; saving a label as it was
sends nothing. A client that sends `labels_since` (a version, `0` for
everything) in `hello` gets `labels: {changes, at}` in `hello_ok`, and a
`labels` frame after registration if anything changed during a long replay.
A client's `/snapshot` carries `labels: {changes, at}` with every label
there is; the key is absent while the user never set one. Advance `since`
only from GET, `/snapshot`, `hello_ok` and live frames, not PUT. A client
that offers `"chat_labels_v1"` in `hello.features` learns that the journal
has all this from `hello_ok.features.chat_labels_v1: true`.

**Pins show the same label.** A pin object's `label` and `emoji` are the
chat's, and the pin routes write them, so an app that only knows pins stays
right: either way of writing sends both frames when it changes what a pin
shows. A pin always has a `label`: for a chat without a name it is the start
of the title, without its session tag, and a retitle that changes it sends a
`pins` frame. A name written only through the pin routes
goes when the pin is removed; one written through `/labels` stays. Moving a
pin takes the label along, but what the target chat already has wins.

### Archived conversations (`/archive`)

The user's own "out of the way" flag for a conversation, synced to every
app (`src/archive.js`, `src/archive-http.js`). Archiving hides a
conversation from the apps' main list and **deletes nothing**: its events,
search entries, items and milestone anchors are untouched, and it stays
readable from the apps' Archived view.

- **A message brings it back.** Any message event (one of the `MESSAGE_TYPES`)
  appended to an archived top-level conversation
  unarchives it in the same transaction, the way mail returns a thread to
  the inbox. Sub-chats are left as they are. Apps apply the same rule to
  the message they receive, so a missed `archive` frame loses nothing.
- **Auto-archive.** Once an hour the journal archives each user's
  conversations that have been idle for `auto_archive_days` (a user
  setting, default **30**, `0` = off): no message, no creation and no
  unarchive within that many days. Never archived automatically: sub-chats,
  system conversations, sessions whose state is `running` or `waiting`, the
  Coordinator, pinned conversations, a conversation that filed a still-open
  tracker item, a conversation linked to an open mission (current or
  earlier link), and a parent whose sub-chat is still running or has had a
  message within the window. `MATRON_AUTO_ARCHIVE=0` stops the sweep on a journal.
- An unarchive restarts the idle clock, so a conversation the user brought
  back is not archived again by the next sweep.

Change object: `{convo_id, archived_at, auto}` — `archived_at` ms, or `null`
for an unarchive; `auto` true when the sweep archived it. Changes are
versioned by time: `since` returns every change at or after it (a change in
the boundary millisecond may come twice; applying a change twice is a
no-op), and `at` is the value to send as `since` next time.

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /archive[?since=ms]` | client only | | 200 `{changes, at, auto_archive_days}`. Without `since`: every conversation archived now |
| `POST /archive` | client only | `{convo_ids: [id…] (1–500), archived: bool}` | 200 `{changes}` — only what changed (no `at`: advance `since` only from `GET`, `hello_ok` and frames); ids the user does not own, or already in that state, are skipped. **400** for a bad body |

Agents get **403** `forbidden`. Every change, the sweep's included, sends
`{kind:'archive', changes, at}` to the user's connected clients. A client
that sends `archive_since` (ms, `0` for everything) in `hello` gets
`archive: {changes, at}` in `hello_ok`, and an `archive` frame after
registration if anything changed during a long replay; a client that does
not send it gets neither, so older apps see no change on connect.
`/snapshot` rows carry `archived_at` on archived conversations only (no key
= not archived).

### Unread people chats (`people_chat_unread_v1`)

The number on an app's Chats entry: how many of the user's
[people chats](#rooms-between-people-phase-2) have something new in them
(`src/people-chat-unread.js`). It counts chats, not messages, and the journal
works it out, so every app shows the same one. It only counts a chat whose row
the user can find with an unread mark on it. A chat counts when

- the user marked it unread, or
- its `unread_count` is above 0 and at least one of the messages after the
  user's read position (the latest `read_marker`) that count towards it is
  from the other person or their agent.

A folded post (`chat.own_agent`, the other person and their own agent) counts
towards no `unread_count`, so it never counts here either. Nor do the user's
own posts, the user's own agent's posts or the journal's lines in the user's
half (`chat.private`, `chat.work` and the rest). An archived chat never counts,
whether unread or marked, and nor does an invite put off with Not now, whose
row shows no mark. Ordinary chats and agent rooms are never counted. Ending a
chat changes nothing, as with that chat's `unread_count`. The app-icon badge
does not include this number.

A client that offers `people_chat_unread_v1` in `hello.features`, for a user
with people chats switched on, gets `hello_ok.features.people_chat_unread_v1:
true`, `hello_ok.people_chat_unread: <n>`, and after that
`{kind:'people_chat_unread', count: <n>}` whenever the number changes. The
frame is not journaled. A client's `GET /snapshot` carries
`people_chat_unread` too, for the same users. Agents never get any of these,
and a client that does not offer the feature gets no new frame. Without the
feature in `hello_ok`, an app shows no number.

### Marked unread (`/unread-marks`)

The user's own marked-unread view flag for a conversation, synced to every
app (`src/unread-marks.js`, `src/unread-marks-http.js`). A marked-unread
top-level conversation with no unread messages counts as 1 in
`unread_count`. If it has unread messages, those count as usual and the mark
adds nothing. The app-icon badge counts items awaiting the user, so a mark
never changes it. Marking or unmarking sends no push. Archive state is independent.

Stored in `convo_unread_marks(user_id, convo_id, marked_at, updated_at, bumped)`,
keyed by (user_id, convo_id). `marked_at` is ms or NULL when cleared;
the row stays after clearing so catch-up sees the clear. `bumped=1` means
the mark contributes the synthetic unread count.

Change object: `{convo_id, marked_unread: bool, unread_count: int}`, where
`unread_count` is the conversation count after the change (including clears).
Changes are versioned by `updated_at`: `since` returns changes at or after it, clears included
(the boundary millisecond may come twice); `at` is the next `since`.
A change is stored at the clock time, or at the user's latest change if
the clock has stepped back, so a version never goes backwards.

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /unread-marks[?since=ms]` | client only | | 200 `{changes, at}`. Without `since`: every conversation marked unread now. **400** when `since` is empty or not a non-negative integer |
| `POST /unread-marks` | client only | `{convo_ids: [id…] (1–500), unread: bool}` | 200 `{changes}` — only what changed; unowned ids, no-ops and marking a sub-chat (it never counts as unread) are skipped; clearing a sub-chat's mark still works. **400** for a bad body |

Agents get **403** `forbidden`. Every change sends
`{kind:'unread_marks', changes, at}` to the user's connected clients.
A client that sends `unread_marks_since` (ms, `0` for everything) in
`hello` gets `unread_marks: {changes, at}` in `hello_ok`, and an
`unread_marks` frame after registration if anything changed during a
long replay. Without that field neither catch-up is sent on connect.
Advance `since` only from GET, hello_ok and live frames, not POST.

Only a client's successfully processed `read_marker` automatically clears
the mark and sends the change frame. An agent's (bridge's) read marker
does not clear it: mirroring the user's own message does not mean the
user looked at the conversation.

### Session control (`session_control`)

The Coordinator asks the journal to have another session's
bridge switch its model or backend, compact it, or tell it to carry on.
The journal is the relay: it checks the caller **is** the Coordinator (the
one route the role gates), resolves the target to its box, wakes it if
asleep, issues a journal-originated RPC and hands the reply back. Nothing
is journaled here (a carry-on is recorded for the consent guard, below, but
writes no event); the target bridge writes the visible record (a notice)
into the session's own chat.

```json
{ "op": "session_control", "request_id": "…",
  "from_convo_id": "<the Coordinator conversation>", "target_convo_id": "<session>",
  "action": "set_model" | "compact" | "carry_on",
  "model": "sonnet", "agent": "claude" | "codex",      // set_model: at least one
  "message": "…", "when": "now" | "after_limit_reset", // carry_on: message required
  "causes": [{ "kind": "user_message", "ref": "…" }],   // carry_on: optional, the Coordinator turn's
  "reason": "context at 92%" }                          // optional, shown in the target chat
```

A carry-on's `causes` are validated as on a `spawn_request` (`bad_request`
`bad causes`), never relayed, and kept on the journal's record of the
carry-on, whose id the relayed RPC carries as `carry_on_id` (`co_` and 16
hex digits). The target bridge names it as the ref of its turn's
`carry_on` cause (`carry_on:<id>`), so an ask that turn makes is held to
the Coordinator's own-ask rule (*Asks relayed from the Coordinator*).

Checks, in order — every failure after the `request_id` check is a
`{kind:'control', op:'error', code, ref:'session_control', request_id, detail?}`
frame: agent connection (`forbidden`); registered (`not_ready`);
`request_id` ≤ 128 chars (`bad_request`, no `request_id` echoed);
`action` in the vocabulary, `model` ≤ 64, `agent` in `claude|codex`,
`message` ≤ 2000 and non-empty after sanitising, `when` in the vocabulary,
`reason` ≤ 200, `target_convo_id ≠ from_convo_id` (`bad_request`, with a
`detail`); `from_convo_id` a top-level conversation this device owns
(`not_found`) **and** the user's Coordinator (`forbidden`, detail
`not_coordinator`); `target_convo_id` exists, same user, top-level, has an
`agent_device_id`, and its box is not a private device hidden from an
ordinary caller — all indistinguishable `not_found`; and its box is not
**protected** (`forbidden`, detail `protected_device`, whether or not the
account has an approval key; see *Approval keys (step-up)* → *Protected
boxes*); and, for a `carry_on` (either `when`), its box is not
**user-only** unless the user started the turn that sends it (`forbidden`,
detail `user_only`, with a fixed `why`; see *Consent approval* →
*User-only boxes*): a carry-on's `message` becomes a turn in the target
session, which on such a box is the user's alone to start. `set_model` and
`compact` are not refused there: the journal relays no turn text for them,
only the model, agent and effort names and the optional `reason`, which the
target bridge shows as a notice in the session's chat.

**A carry-on to a user-only box on the user's own word.** The carry-on
goes through when its `causes` resolve, by the journal's own record and
from the Coordinator's conversation (the resolver of *The Coordinator's own
asks*, with its rules), to a message the user typed or spoke in that
conversation, or to a comment or tap of theirs on an item that conversation
owns, and that event is at most 10 minutes older than the request's arrival
(`CARRY_ON_USER_ONLY_WINDOW_MS`). So the Coordinator can file an item
asking whether to tell a stalled session to carry on, and send the carry-on
in the turn the user's tap starts. Refused as before: no `causes`; a
routine fire; a `spawn_outcome` cause, whatever ask it answers; any cause
of a kind that cannot carry the user's authority (a room message other than
the Coordinator's own echo, a reminder, an alert, another carry-on), even
beside a user cause; a cited message in another conversation or an item
another conversation owns; a user event older than the window. With
`when: 'after_limit_reset'` the rule is the same and is applied once, when
the request arrives: the target bridge holds the message until the limit
resets, and the journal is not asked again at delivery.

Then the target box:
offline and unwakeable → `agent_unreachable`; otherwise the op is acked at
once with `{kind:'session_control', event:'sent', request_id, target_waking?}`
and, off the socket's message loop, the box is woken if needed and waited
for (`MATRON_SPAWN_WAKE_WAIT_MS`), a journal-originated RPC
`session_control {convo_id, action, model?, agent?, message?, when?, reason?,
from_convo_id, from_name, carry_on_id?}` is issued (`MATRON_SESSION_CONTROL_TIMEOUT_MS`,
default 30 s) and its reply delivered to every live socket of the caller's
device as `{kind:'session_control', event:'result', request_id, ok,
result?|error:{code, detail?, why?}}` (`timeout` / `agent_unreachable` /
`internal` when the bridge never answered; `why` only on the journal's own
`user_only` refusal). Strings in `params`
(including `from_name`) and in the relayed error are peer-text sanitised.
At most 8 ops may be in flight per connection (each holds a wake waiter
and a broker entry); a ninth is `conflict`. The shape checks run before
the ownership and role checks — a `bad_request` reveals nothing about any
conversation. Not a room op, not counted against the pending-ask cap:
nothing awaits the user.

**Stall wake sweep.** Once a minute (`src/stall-wake.js`) the journal
scans `conversation_status` for a `stall` whose `resets_at` has passed and
wakes that conversation's box if it has no live socket (`wakeIfOffline`,
debounced by the waker), so the bridge's automatic carry-on after a usage
limit runs even when the box idle-stopped while stalled. The bridge's next
status frame drops the stall, which ends the loop; a reset more than six
hours old is treated as spent (its bridge is not coming back for it), so a
stale row cannot wake a box for ever. One box's failing wake never costs
the others theirs. No-op without a wake command.

## Coordinator routines

A routine is a prompt the journal owns (`routines` table,
`src/routines.js`) and fires into whichever conversation holds the
Coordinator role — on a schedule, or when a trigger trips — so nothing in
any conversation keeps it alive. Fields: `id` (`rt_…`), `name` (slug
`/^[a-z0-9][a-z0-9-]{0,63}$/`, unique per user, the handle agents and
prompts use), `title` (one line ≤ 200), exactly one of `schedule` (five
cron fields, evaluated by `croner` in `tz`) and `trigger` (below), `tz`
(IANA, default the home zone or `Europe/London`), `prompt` (≤ 2000 chars, line breaks
kept, other control characters stripped), `enabled`, `origin`
(`seed|user|agent`), `envelope` (below; `null` = none), `next_at` (ms;
NULL while paused, always NULL for a triggered routine), `last_fired_at`,
`last_outcome`, `created_at`, `updated_at`. A schedule whose consecutive fires (checked over the next
five from now) are under 15 minutes apart, or with fewer than five future
fires, is `bad_request`: a routine is a check-in, not a poll. At most 50
per user. A routine is scheduled or triggered for life: `PATCH` may give
`schedule` only to a scheduled routine and `trigger` only to a triggered
one, never both (`bad_request`).

**Envelope.** `envelope` is `{spawns_per_fire, chats, boxes}` — the bounds
on what an ask born of one of the routine's fires may do when the
Coordinator approves it itself: `spawns_per_fire` 0–50 (absent: 0),
`chats` a boolean (absent: false), `boxes` 1–32 device names (each ≤ 64
chars, duplicates folded) a spawn may target or a chat may reach, or `null` for any box
(absent: null). Read back with all three keys. Optional on create (absent
= `null`, which allows nothing); on `PATCH`, `envelope: null` clears it and
an absent `envelope` leaves it alone. Any other shape is `bad_request`.

**Triggers.** `trigger` is `{kind:'context_over', pct}` (1–99: a live
session, the Coordinator's own included (it compacts itself), but not a
helper conversation inside a session, nor a Codex session (GPT,
o-series or codex model names: Codex compacts itself), whose context
tokens are at or past `pct` of its window — 1M at least for the
1M-class models, Opus, Fable, Mythos and any `[1m]` alias, whose
bridges can only prove 1M once the gauge passes 200k; the subject is
`convo:<id>`, so it fires once per session). Optional `compact_pct`
(integer above `pct`, up to 99) and `allowance_pct` (1–99) add two
levels with their own subjects, each firing once per session:
`convo-compact:<id>` when the gauge reaches `compact_pct`, and
`convo-allowance:<id>` when the login behind the session's box (its
`week_all` meter, the highest percent among the boxes reporting the
same account, as for `allowance_expiring`) is at or past
`allowance_pct` while the session is over `pct`. A session whose login
reading is missing or past its reset never trips the allowance level.
A session crossing several levels at once is one line giving each
reason. Without the new fields the trigger is exactly
`{kind:'context_over', pct}` as before. A session's level subjects are
forgotten, all together with `convo:<id>`, only when it falls back
under `pct`; a dip under `compact_pct` or a missing meter for a sweep
does not fire them again. `{kind:'stalled', reset_minutes}` (0–10080, default 120: a live
session stalled on a usage limit whose reset is at least that far away or
unknown), `{kind:'disk_under', pct}` (an agent box under `pct`% free
disk) or `{kind:'allowance_expiring', pct, from_hours, to_hours}` (1–99;
window 0–168 h, default 6–12: a weekly usage meter — `week_all`, or a
Codex `… · Weekly` line — under `pct`% whose reset is `from_hours` to
`to_hours` away; boxes reporting the same account are one allowance, read
as the highest percent and the freshest report's reset; the subject is
`allowance:<account or device>@<reset iso>`, so one weekly window fires
once; it is not consumed while the `spare-allowance` backlog — open tasks
labelled `spare-allowance` and not `dispatched` — is empty), or
`{kind:'allowance_expiring', tiers:[{unused_pct, hours_left}, …]}` (1–4
tiers; `unused_pct` 1–99, `hours_left` 1–168: the same meter and subject,
met when any tier has at least `unused_pct`% of it unused with its reset
at most `hours_left` away, e.g. 50% with 12 h or 25% with 2 h — each tier
fires once per weekly window: the subject is
`allowance:<account or device>@<reset iso>#<hours_left>h` for the most
urgent tier met (fewest hours left), so a later tier still met fires the
window again, while one fire spends every tier at least as far out as
the one that fired, and a tier never fires after a more urgent one; an
allowance subject is remembered until an hour after its reset, not just
while it matches, so dropping between tiers does not re-arm a spent tier;
a record from before tiers were in the subject spends the tiers whose
`hours_left` is at least the hours that were left when it fired, read
with half an hour of slack because the subject rounds its reset to the
hour), evaluated against `conversation_status` and `device_status` by a
sweep every five minutes (`src/routines-triggers.js`), as the Coordinator's
box may see them (private-owned sessions and private boxes are invisible
to a Coordinator on an ordinary box). Each matching subject (`convo:<id>`
or `device:<id>`) fires **once per crossing**: `routine_trigger_state`
records the subjects fired for and forgets them when they stop matching.
The fire's `message` is the prompt plus a `Tripped by:` list, one line per
fresh subject (`- [title](matron://convo/<id>) at 42% of its window
(420k/1M, model)`, `- […] stalled on <model>, resets <iso> (in 5 h)` / `no reset
time`, `- <box>: 15% free (15.0 GB of 100.0 GB)`, `- Week (all models) at
32%, resets <iso> (in 9 h); boxes: a, b`, and for a tiered trigger
`; tier: 35% unused with 8 h left` after it). An `allowance_expiring` fire
adds `Next in the spare-allowance backlog:` and the first three such tasks
(`- #<num> <title>`). Pausing a triggered
routine or changing its trigger clears its records. A triggered routine
fires at most once per 15 minutes — a resting routine still forgets
subjects that stop matching, and subjects crossing inside the gap are
fresh at the first sweep after it; a retryable delivery failure forgets the
fresh subjects and backs the routine off 15 minutes; `run` fires with
whatever matches now, records untouched.

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /routines` | any | | 200 `{routines}` by name |
| `GET /routines/:key` | any | | 200 `{routine}`; `:key` is the id or the name |
| `POST /routines` | client, or the Coordinator | `{name, title, schedule \| trigger, prompt, tz?, enabled?, envelope?, convo_id?, causes?}` | 201 `{routine}`; **403** `routine_write_unverified`; **409** `{error:'conflict', blocked_by:'name' \| 'cap'}` |
| `PATCH /routines/:key` | client, or the Coordinator | `{title?, schedule?, trigger?, tz?, prompt?, enabled?, envelope? (null clears), convo_id?, causes?}` — at least one; `name` is not editable | 200 `{routine}`; **403** `routine_write_unverified` |
| `DELETE /routines/:key` | client, or the Coordinator | `{convo_id?, causes?}` | 200 `{ok:true}` |
| `POST /routines/:key/run` | client, or the Coordinator | `{convo_id?, causes?}` | 202 `{accepted:true}`, or `{delivered:false, reason:'no_coordinator'\|'protected_device'\|'busy'}`; **403** `routine_write_unverified` |

**The Coordinator gate** on agent writes is the one project close/merge
use (`closingConvo`, required): the agent names its own conversation in
`convo_id` and it must be the user's Coordinator — missing or another
conversation → **403** `{error:'forbidden', detail:'not_coordinator'}`, a
conversation this device does not own → **404**, a malformed `convo_id`
→ **400**. A client token passes with no `convo_id`. The Coordinator
creates and deletes as well as edits (2026-10-02); the marker's `by` says
which (`'agent'` or `'user'`).

**The provenance gate** on the Coordinator's routine writes (a client
token is the user and passes): an injected turn must not be able to write
a routine with its own prompt and envelope, run it, and approve its own
asks inside the fire. The bridge sends `causes` — the causes of the turn
that made the request, the same `[{kind, ref?, at?}]` list as on a
`spawn_request` (absent or `null` = none) — on create, update, run and
delete; any other unusable value is **400** `{error:'bad_request',
detail:'bad causes'}` on all four, whoever sends it. `POST /routines`, a
`PATCH` that gives any of `prompt`, `schedule`, `trigger` or `envelope`
(`null` included), and `POST /routines/:key/run` then need the causes to
resolve (`src/ask-cause.js`, measured from now, in the conversation named
in `convo_id`) to the user's verified words or the user's comment or tap
on one of that conversation's items. Anything else — no causes, a cause
that does not check out, or a root that is a routine fire (a routine
cannot create, rewrite or run routines) — is **403** `{error:'forbidden',
detail:'routine_write_unverified', why}`, checked after the body's own
validation and before anything is written or fired. A `PATCH` of only `enabled`, `title` or `tz`, and
`DELETE`, need no cause: none of them widens what a routine may do. A `tz`
or `enabled` edit can move the next fire, but never widens what a fire may
do: every ask born of it still has to fit the envelope and pass the
verifier.

`enabled: false` clears `next_at`; `true` again, or a `schedule`/`tz`
change, recomputes it from now; `title`/`prompt` edits leave the schedule
alone. `run` fires whatever `enabled` says, stamps `last_fired_at`, and
never touches `next_at`.

**Firing** (`src/routines-sweep.js`). Once a minute (`MATRON_ROUTINES=0`
turns both sweeps off; the routes and `run` still work) the journal takes
every enabled scheduled routine whose `next_at` or `retry_at` has passed
and, in one transaction *before* delivering, stamps `last_fired_at`, moves
`next_at` past now and clears `retry_at` — so a crash, a slow wake or a
restart mid-delivery never fires the same occurrence twice. A fire more
than 6 hours late (measured from `retry_at` for a retry, `next_at`
otherwise) is recorded as `last_outcome: 'missed'` and not delivered; a
routine paused between the due query and its advance is not fired. Delivery is the Alertmanager relay's path: resolve the
Coordinator and its box (none → `no_coordinator`; a protected box →
`protected_device`, not sent and never retried, see *Approval keys
(step-up)* → *Protected boxes*), `wakeIfOffline`, wait
for the box to attach (`MATRON_SPAWN_WAKE_WAIT_MS`) when a wake was fired,
then issue the journal-originated RPC
(`MATRON_SESSION_CONTROL_TIMEOUT_MS`):

```json
{ "method": "session_control",
  "params": { "convo_id": "<the Coordinator conversation>", "action": "routine",
              "routine_id": "rt_…", "name": "daily-sweep", "title": "Daily sweep",
              "message": "<prompt>", "fired_at": "2026-10-02T06:05:00.000Z",
              "tz": "Europe/London", "from_name": "Routines" } }
```

The bridge's `{ok:true, result:{applied}}` becomes `last_outcome:
'applied now'|'applied deferred'`; an error `'failed <code>'`. A failure
the next attempt might cure (`agent_unreachable`, `timeout`,
`send_failed`, `internal`) arms **one** retry 15 minutes later; the
retry's own failure is final until the next scheduled time, and a
bridge's refusal (`bad_request`, `not_coordinator`, `gone`) is never
retried. At most 4 deliveries are in flight per journal process; a due
routine that gets no slot stays due, untouched, for the next sweep. One
line is logged per delivery. `routine` is **not** a `session_control` op
action: only the sweep and `run` build it, and the bridge refuses one
whose `from_device_id` is not the journal's 0 or that targets anything
but the Coordinator.

**Marker event.** Every create, update, delete and fire appends a
`routine` event into the Coordinator conversation (nothing when no
Coordinator is set): `{routine_id, name, action:'saved', by, created}`,
`{…, action:'deleted', by:'user'}` with the writer's sender, or
`{routine_id, name, action:'fired', outcome, next_at}` with sender
`journal`. Not a `MESSAGE_TYPES` entry, not an `AGENT_PUBLISH_TYPES`
member, never pushes, never wakes; apps refetch `GET /routines` on it.

**Seeding.** The first time a user gets a Coordinator (`PUT /coordinator`,
after the role transaction commits) — and once at boot for users who
already had one — the journal creates the starter set with `origin:
'seed'` and stamps `user_settings.routines_seeded_at`, so it happens once
per user and never again after the user empties the list: `daily-sweep`
07:05, `session-health` every 2 h, `project-status` 08:00 and 17:00,
`unseen-digest` 12:00 and 18:00, `deploy-window` 18:30 Mon–Fri, all
in the home zone at creation (default `Europe/London`), plus the triggered `context-over` (`context_over` 40),
`stalled-session` (`stalled` 120), `disk-low` (`disk_under` 20) and
`spare-allowance` (`allowance_expiring` tiers 50% unused with 12 h left or 25% with 2 h, envelope 2 spawns per
fire, no chats, any box) — each
prompt one line pointing at the Coordinator playbook's section of that
name.

## Coordinator briefings

The Coordinator publishes its sweep and status updates as briefings; the
apps show the latest at the top of Projects ("Latest briefing · 5 minutes
ago"), open it in full, and may ask for a fresh one. A briefing
(`briefings` table, `src/briefings.js`) is `{id: 'br_…', body (markdown,
trimmed, ≤ 32 KB), created_at, convo_id, seq}`. Publishing also appends an
ordinary `text` event `{body, from: 'assistant', briefing_id}` from the
Coordinator into its own conversation in the same transaction: the chat
keeps it, apps that predate briefings show it as a normal message, and
`seq` is that event's seq (the "Open in chat" anchor). The newest 30 per
user are kept.

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /briefings/latest` | client | — | `{briefing \| null, refresh \| null, next_refresh_at \| null, has_coordinator}` |
| `POST /briefings` | the Coordinator, naming its own conversation | `{convo_id, body}` | 201 `{briefing}` (200 on an `Idempotency-Key` replay) |
| `POST /briefings/refresh` | client | — | 202, the `GET /briefings/latest` shape |

`POST /briefings` uses the routines' Coordinator gate: a client is 403
`forbidden`; an agent without `convo_id`, or naming a conversation that is
not the Coordinator, 403 `{detail: 'not_coordinator'}`; one it does not
own 404; an empty or oversized body 400.

**Refresh.** `POST /briefings/refresh` fires a built-in, on-demand run at
the Coordinator through the routine path: a journal-originated
`session_control` with `action: 'routine'`, `routine_id: 'rt_briefing'`,
`name: 'briefing'`, `title: 'Briefing'`, whose prompt points at the
playbook's `## Routine: briefing`. It is not a row in `routines` (it never
appears in `GET /routines` and emits no `routine` marker). `refresh` is
`{requested_at, state: 'pending' | 'failed' | 'timed_out', expires_at?
(pending), outcome? (failed: the firer's outcome string)}`, and is `null`
once a briefing is published at or after `requested_at`. It is `pending`
until then for 10 minutes, `timed_out` after. `next_refresh_at` is when
the next refresh may be asked for: while one is pending, its `expires_at`;
otherwise 2 minutes after the last ask. A refresh before then is 429
`{error: 'rate_limited', retry_at}`; with no Coordinator, 409
`{blocked_by: 'no_coordinator'}`; with the firer at its in-flight bound,
503 `{error: 'busy'}`.

### Live frame

`{kind: 'briefing', action: 'published' | 'refreshing' | 'refresh_failed',
briefing_id?}` goes to every live client socket of the user (not a journal
event; nothing replays it). Apps refetch `GET /briefings/latest` on it and
on reconnect. The published briefing's `text` event also arrives as an
ordinary journal frame in the Coordinator conversation.

## Memories

A memory is the user's shared agent memory: a standing rule or fact any of
their agents may save and every one of them may read, shaped like a Claude
Code memory file so an agent's own memory instructions apply to it. Per
user (`memories` table, `src/memories.js`, `src/memories-http.js`), one row
per `name`, overwritten in place. A bridge with the memories update
(matron-bridge, the `memory_*` tools) injects the index (name, type,
scope, description) into every session's instructions at spawn. A bridge
with the **scopes update** injects only the memories whose `scope` matches
that session; a bridge with the memories update but not the scopes update
injects every memory into every session, so a stored scope restricts
nothing until the bridge is updated; against a bridge older than both the
memories are stored and shown in the apps only.

```
{ id: "me_<16 hex>", name, type, scope, tier, topic, description, body,
  origin_convo_id, origin_device_id, created_by, updated_by, created_at, updated_at }
```

- `name`: `^[a-z0-9][a-z0-9-]{0,63}$`, unique per user.
- `type`: `user | feedback | project | reference`; `feedback` when omitted
  on create, kept when omitted on update.
- `scope`: who the memory is for — `global` (every session; what every
  memory was before the column existed, and the default on create),
  `coordinator` (the user's Coordinator only), `repo:<name>` (sessions
  whose working directory is a checkout of that repo; `<name>` is the bare
  repo name, `^[A-Za-z0-9_.-]+$`, the `name` segment of the canonical
  `host/org/name` a bridge reports on `convo_upsert`) or `box:<name>`
  (sessions on the agent device of that name, same characters: for a box
  whose sessions have no repo of their own, such as a desk; a device whose
  name has other characters cannot be named). A scope may **list** up to 8
  of these forms, comma-separated with no spaces
  (`repo:web-app,repo:infra`): the memory is for every session any of them
  names. `global` stands alone, a form is listed once (repo and box names
  compare case-insensitively), and each name is at most 123 characters;
  the whole scope is at most 512. Kept when omitted on update. The journal
  stores and shows it; the **bridge** does the matching at spawn (global
  always, the repo scope of the session's workdir, the box scope of its own
  device, `coordinator` for the Coordinator) and the Coordinator's
  `memory_list` sees every scope. A bridge without the box and list update
  leaves a `box:` or listed scope out of an ordinary session (a scope it
  does not recognise), so such a memory reaches only the Coordinator until
  the bridge is updated.
- `tier`: how a session is given the memory — `always` (listed in full,
  name and description, in every session of its scope; what every memory
  was before the column existed, and the default on create) or
  `on_demand` (a bridge with the **tiers update** names it under its
  `topic` and lets the session read it with `GET /memories/:key` or find
  it with `POST /memories/recall`). Kept when omitted on update.
- `topic`: a short label (≤40 characters, one line) that groups on-demand
  memories in a session's list, e.g. `couriers`. Optional; `""` or `null`
  clears it; kept when omitted on update.
- Neither tier has a size limit: a memory's tier is the one its writer
  names, else the stored one, else `always`. How many memories a scope
  holds in either tier never moves a memory or refuses a write.
- `description`: 1–200 characters, trimmed, one line (no C0/C1 control
  characters, no U+2028/U+2029). It is the line the Coordinator sees at
  spawn, so it must be the actionable one-liner.
- `body`: markdown, at most 8192 UTF-8 bytes, may be empty.
- `origin_convo_id` / `origin_device_id`: where the memory was first
  saved; set once. `origin_convo_id` is not a foreign key — deleting the
  conversation does not delete the memory. `origin_private` is the origin
  device's privacy flag **snapshotted at save time** (a revoked device, or
  a new device reusing its id, never changes who may read the memory).
  `created_by` / `updated_by` are `user` or `agent`.
- At most **400 memories per user**.

### Routes (Bearer, either device kind)

| Route | Body | Response |
|---|---|---|
| `GET /memories` | | 200 `{memories:[…]}` ordered by `name` (≤200 rows, no paging) |
| `GET /memories/:key` | `:key` = `me_…` or the name | 200 `{memory}`; 404 |
| `POST /memories/recall` | `{text, mode?, scopes?, tier?, exclude?, limit?, min_score?, min_z?}` | 200 `{memories:[{…memory, score, why}], semantic}` (see *Recall* below); 400 |
| `PUT /memories/:name` | `{description, body?, type?, scope?, tier?, topic?, convo_id?, causes?}` | 201 `{memory}` created / 200 `{memory}` updated; **202** `{pending:'owner', proposal, item}` when an agent's write waits for the user (*Memory proposals* below); 400 `bad_request` (a `scope` outside the forms above, or unusable `causes`, included); 409 `too_many`; 409 `conflict` `blocked_by:'too_many_asks'` (too many proposals waiting); 404 |
| `DELETE /memories/:key` | agents may send `{convo_id?, causes?}` | 200 `{memory}` (the deleted row); **202** as for `PUT`; 400; 404 |

### Recall

`POST /memories/recall` answers with the memories that bear on a text,
whole (the body included), best first. `text` is 1–4000 characters.
`mode` is `query` (the default: an agent's own words) or `auto` (the text
of a turn a bridge is about to hand its agent). A `query` of at most 256
characters runs unified search's tiers over memories (exact, words,
stemmed, similar, some words), so it works without the vector index; a
longer one runs the similar pass alone. `auto` runs only the similar pass
(any-word matching on a whole message would pull in every memory that
shares a common word), and a match must clear two bars: cosine similarity
at least `min_score` (0.5–0.95, default 0.62), and a z-score of at least
`min_z` (1–6, default 3) against the similarity of every memory the caller
can see — it must stand out from the rest. A small embedding model scores
most pairs of texts alike, so a fixed floor alone either misses real
matches or lets in near-misses. With fewer than 20 memories the floor
alone applies. A memory's `topic` leads its search text, so a topic that
names the situation (`booking couriers`) helps it be found. Filters: `scopes` (the session's
audience, up to 20 scope strings; a memory passes when any form in its
scope is one of them, repo and box names compared case-insensitively), `tier`, and `exclude` (names already
given to the session, up to 200). `limit` is 1–10, default 3. `semantic`
reports the vector index: `ready`, `indexing` or `off`; while it is not
ready, `auto` recalls nothing. The embedding model runs on the journal's
own machine, as for search; no text leaves it. The word tiers use the local
search process and can return the same 503 errors as `GET /search/all`. If
who may read what changes while it runs, recall tries again by itself, and
answers 503 `search_busy` after three tries, never 409. An ordinary agent
never recalls a memory saved from a private device.

`PUT` is the only write and is an **upsert by name**: the same name from
any device overwrites `description`, `body`, `type`, `scope`, `tier` and
`topic` (the last four kept when omitted) and bumps
`updated_at` / `updated_by`. A `PUT` is the whole memory — an omitted
`body` on an update **clears** it. Retries are therefore free; there is no
`Idempotency-Key`. An invalid `:name` is 400, not 404.

`convo_id` is optional and only meaningful from an **agent**: the bridge
sends the session's conversation so the memory records where it came from
and the marker lands on that timeline. It clears the gate every
agent-authored write clears — the conversation is the user's, the agent
owns or has joined it (`authorizeAgentWrite`), and an ordinary agent may
not name a private-owned conversation — answering **404** otherwise, never
403. A client sending `convo_id` is 400. A `DELETE` takes the same optional
`convo_id` in a JSON body, under the same gate.

`causes` is optional and an **agent's** only (400 from a client): the causes
of the turn that made the write, in the shape the bridge stamps on a spawn
or chat ask (*Consent approval* → **Causes**). Absent or `null` is "none"; any
other value must be a usable list or the write is 400. They decide whether
an agent's write applies now or becomes a proposal.

**Privacy.** A memory saved from a private agent device is invisible to an
ordinary (filtered) agent: absent from `GET /memories`, 404 on `GET`, `PUT`
and `DELETE` by key. A filtered agent's `PUT` on such a name is a 404, not
a second row (`UNIQUE(user_id, name)` holds). Clients and private agents
see everything. Memories are never shared across users.

### Marker event

Every successful `PUT` and `DELETE` appends a `memory` event **after** the
row's transaction has committed (a marker append that itself fails is
logged and swallowed; the write stands):

```json
{ "seq": 123, "convo_id": "…", "ts": 1790550000000,
  "sender": "user:alice" | "agent:box-2", "type": "memory",
  "payload": { "memory_id": "me_…", "name": "avoid-opal", "type": "feedback", "scope": "global",
    "description": "Never start sessions on opal.",
    "action": "saved" | "deleted", "created": true | false, "by": "user" | "agent" } }
```

Appended to, in order: (1) the writer's `convo_id` when the write was an
agent `PUT` carrying one, else the memory's `origin_convo_id` when set;
(2) the user's Coordinator conversation (`GET /coordinator`) when one is set
and it is not already (1). A client write with no Coordinator set appends
nothing. Two conversations means two events with the same `memory_id`;
clients dedupe on it and refetch the list. Across the privacy boundary —
the origin device is private and the target conversation is not
private-owned — the payload carries `memory_id`, `action`, `created` and
`by` only.

`memory` is not a `MESSAGE_TYPES` entry (no unread, no snippet), not an
`AGENT_PUBLISH_TYPES` member (a bare publish is `bad_request`), never
pushes, never wakes, and has no old-client text fallback: a client that
predates it ignores the type.

### Memory proposals

A memory is a standing rule every later session reads, so an agent's save
or delete applies at once only when the user asked for it. Otherwise the
journal keeps the change as a **proposal** (`memory_proposals`,
`src/memory-proposals.js`, `src/memory-proposals-http.js`) and files a
question for the user; the change is applied only when they approve it.

**Which writes wait**, in order:

1. A client (the user's own app): never. Its `PUT` and `DELETE` are direct.
2. An agent on a **user-only** or **protected** box (*User-only boxes*):
   always, whatever the turn's causes.
3. Any other agent: unless the write names its conversation (`convo_id`)
   and its `causes` resolve, by the journal's own record
   (`src/ask-cause.js`, the resolver the Coordinator's own asks go
   through), to the **user's own input in that conversation** — a message
   they typed or spoke there, or their comment or button tap on an item
   that conversation owns — made no more than **30 minutes** before the
   write (`MEMORY_DIRECT_WINDOW_MS`). No causes (an older bridge, or a
   write with no `convo_id`), a routine fire, a reminder, a room message
   from another session, an alert, a carry-on, a spawn outcome, a cited
   message that is in another conversation, is not the user's or cannot be
   found, or input older than the window: a proposal. A turn with several
   causes follows the resolver's rule: one cause of a kind that cannot
   carry the user's say makes the whole turn a proposal.

The existing checks come first and are unchanged: a malformed field is 400,
an unwritable `convo_id` or a memory hidden from the caller is 404, and a
new name at the cap is 409 `too_many`. Reads are unaffected: the agent
still lists and reads memories as before, and sees the stored memory, not
the proposed one, until the user approves.

**The answer to the agent** is `202`:

```json
{ "pending": "owner",
  "proposal": { "id": "mp_…", "name": "avoid-opal", "action": "save" | "delete", "state": "pending", "expires_at": 1791154800000 },
  "item": { "id": "it_…", "num": 41 } }
```

Nothing has been saved or deleted, and no `memory` event is written.

**The question** is a tracker item on the proposing conversation (the
Coordinator conversation, else the People conversation, when the write
named none): kind `question`, awaiting the user, top of the open list, label
`consent`, `consent: 'memory'`, `actions` `['Save it', 'Decline']` for a save
and `['Delete it', 'Keep it']` for a delete. Its body names the proposing box
and conversation, the memory's name, scope, type and tier, and the proposed
description and body. For an update it leads with one line saying what the
approval changes (only a scope, type or tier change is named with its old
and new value, e.g. "Only the scope changes: global → repo:desk"); shows an
unchanged description once, marked unchanged, and a changed one beside the
current; says "Body: unchanged" for an unchanged body (and says so when only
line endings or control characters differ, which the card cannot show);
and shows a changed
body as a fenced `diff` block (`+ ` added, `- ` removed, two lines of context,
longer unchanged runs folded to `@@ N unchanged lines @@`), followed by the
whole proposed body when part of it was folded (`src/line-diff.js`). A
delete shows the memory as it stands. The scope and type shown for a save
are the ones it will have: the proposed value, else the memory's at that
moment, else the default — fixed and stored when the proposal is recorded,
and applied as stored. The proposal also records which memory it was made
against and that memory's `updated_at` (or that there was none). The proposed text is the agent's
words: each piece is shown verbatim inside its own fenced block (control
characters dropped, a line that starts with a fence kept from closing it),
box and conversation names are flattened to plain words, and the buttons
are the journal's. Like every consent mirror the item is the user's alone:
404 to every agent — the proposer and the Coordinator included — on read
and on every mutation, absent from an agent's `GET /items`, and its markers
are client-only. Its `created` marker pushes like any item filed for the
user. A typed reply from the user on it reaches the proposing session as an
ordinary item turn.

**One pending proposal per (user, name).** A newer proposal for the same
name — from the same session or any other — replaces the pending one: the
older proposal becomes `replaced`, its item is closed `cancelled` in the
same write, its conversation is told, and the new proposal gets a **new**
item. A pending proposal is never rewritten, so an item always shows the
change its buttons apply; a tap already on its way to the older item finds
it closed and answers 409, changing nothing.

**Caps.** At most **10** proposals may wait from one conversation (a write
that names none counts against its device) and **50** for one user
(`MAX_PENDING_PER_CONVO`, `MAX_PENDING_PER_USER`). Past either, the write
answers **409** `{error:'conflict', blocked_by:'too_many_asks'}`, as a parked
ask does at its cap: nothing is stored and no item is filed. A proposal that
replaces a pending one for the same name adds nothing and is never refused.

**The user's tap** (`POST /items/:id/comments {action}`, a client's only —
an agent's `action` is 403 and the item is a 404 to it anyway) is the
answer, applied by the journal:

- *Save it* / *Delete it*, when the memory has **changed since the question
  was filed** — updated or deleted by anyone, or created where there was
  none — applies nothing: what the item shows is no longer what would
  happen. The proposal settles as `stale`, the item closes `cancelled` with
  a line saying so, the proposer is told and may propose again, and the tap
  answers **409** `{error:'conflict', blocked_by:'memory_changed', item,
  comment, proposal}`. A decline is unaffected.
- *Save it* / *Delete it* otherwise: the change is applied exactly as stored, through
  the same write a direct `PUT`/`DELETE` makes. A saved memory records the
  proposing conversation and device as its origin and `created_by` /
  `updated_by` `agent`; the `memory` event is the usual one, sent as the
  user, with `by: 'user'` and `proposal: {id, proposed_by: 'agent'}` added.
  The item closes `decided`. 409 `too_many` leaves the proposal pending.
- *Decline* / *Keep it*: nothing changes; the item closes `decided`. Closing
  the item by hand is the same "no".
- 200 `{item, comment, proposal}`; 409 `conflict` when the proposal is no
  longer pending; 400 `unknown_action` for another label. The tap settles
  the proposal in one statement that succeeds only while it is still
  `pending` and still bound to the tapped item, so of a tap and a
  replacement (or two taps) exactly one takes effect.

A proposal nobody answers **lapses after 7 days**: the sweep marks it
`expired` and closes the item `cancelled`.

A proposal whose memory has **changed or gone since the question was filed**
lapses early. A save or delete by the app, an agent or an approved proposal
marks every other affected proposal for that user `expired` and closes its
item `cancelled` in the same write. Matching uses the memory id, or the name
for a proposed create. The sweep catches questions left open by older builds.
A delete whose target is gone says "Already forgotten, so there was nothing
left to decide." Other changes say "Things changed since this was asked, so
this request no longer applies." The proposer can read the line, so it
reveals nothing about the new contents. Only an approving tap on a changed
base returns `stale`, since that outcome tells the proposer the user approved.

**One write.** A settlement and the close of its item are one transaction
— for a tap, a replacement and an expiry alike — so an item is never left
open on a proposal that is no longer pending, and a tap whose write fails
leaves the question as it was. A sweep's 7-day expiries are all-or-nothing;
each early lapse found by the sweep is a write of its own, so one that fails
waits for the next sweep without holding up the rest. The
markers and the proposer's event follow the commit; the row records when
the proposer was told, and each sweep makes good whatever a settled
proposal is still owed (an item still open, a proposer not yet told) for a
day after the settlement. For a closed expiry whose proposer is still owed
an event, the sweep checks the journal for the closing marker and restores
it if missing. A recorded outcome also satisfies a missing told mark.

**Telling the proposer.** Every outcome appends a `memory_proposal` event
to the proposing conversation, sender `journal`:

```json
{ "type": "memory_proposal", "sender": "journal",
  "payload": { "proposal_id": "mp_…", "name": "avoid-opal", "action": "save" | "delete",
    "outcome": "approved" | "declined" | "replaced" | "expired" | "stale", "item": { "id": "it_…", "num": 41 } } }
```

It carries the name, never the memory's text. A bridge with the proposals
update turns it into a turn for the session; `memory_proposal` is not a
`MESSAGE_TYPES` entry, not an `AGENT_PUBLISH_TYPES` member, never pushes or
wakes, and a client or bridge that predates it ignores the type. A proposal
made with no `convo_id` has no conversation to tell.

### Consent approval (`/consent/pending`, `/consent/answer`)

The Coordinator may answer the
parked chat invites, join requests, spawn requests and file transfers that otherwise wait
for a tap — on the user's behalf and under guardrails the journal enforces.
Tool permission prompts and secret requests never exist as journal asks,
so nothing here can reach them.

| Route | Who | Body / query | Returns |
|---|---|---|---|
| `GET /consent/pending` | agent, Coordinator only | `?convo_id=<the Coordinator conversation>` | 200 `{pending:[…]}`, oldest first. A spawn row: `{kind:'spawn', id: request_id, created_at, from_device_id, from_name, from_convo_id, from_convo_title, target_device_id, target_name, target_state, workdir, task, topic, model?, link?, mission_num?, item_num?, user_only?, causes?}`. A chat row: `{kind:'chat', id: '<room_id>/<target_device_id>', request:'invite'\|'join', room_id, room_title, target_device_id, from_device_id, from_name, from_convo_id, from_convo_title, to_device_id, to_name, to_convo_id, to_convo_title, target_state, topic, justification, item_num?, user_only?, causes?}` — `id` is the same pair the consent link `matron://consent/chat/<room>/<device>` carries, and `POST /agent-chat/answer` keys on. `target_state` is `online` (a live socket), `asleep` (no socket, but the box can be woken) or `offline`. `causes` is the list the asking bridge stamped on the ask (below), omitted when it stamped none. A transfer row: `{kind:'transfer', id: transfer_id, created_at, from_device_id, from_name, from_convo_id, from_convo_title, room_id, room_title, to_names[], name, size, sha256, scan_verdict, scan_findings:[{kind,line}], reason, item_num, user_only?, causes?}` (see File transfers; `causes` as on the other rows). A row a private device takes part in is left out for an ordinary Coordinator: for a spawn its asking or target box or the conversation it was asked from, for a chat the room's owner, the initiator, the invitee or a box already in the room, for a transfer the sending or any receiving box, the room or the sending conversation. |
| `POST /consent/answer` | agent, Coordinator only | `{convo_id, kind:'chat'\|'spawn'\|'transfer', id, decision:'approve'\|'decline', reason}` | 200 `{ok:true}` (`delivered` too for a chat approval, as `/agent-chat/answer`). |

**Gate**, in order, every failure a bare error body: a client connection
**403** `forbidden`; a bad shape **400**; `convo_id` not a top-level
conversation this device owns **404**; not `user_settings.coordinator_convo_id`
**403** `{detail:'not_coordinator'}`; the switch off **403**
`{detail:'consent_disabled'}`. Then, for an answer: `reason` is required —
1–200 characters after the usual peer-text sanitising — and is the audit
line the user reads; the ask must exist (**404**, unknown and another
user's indistinguishable) and still be `awaiting_user` (**409** `conflict`).
An ordinary (non-private) Coordinator answering an ask a private device
takes part in gets the same **404** as an unknown ask, for a decline too;
such asks are also left out of its `GET /consent/pending` and its nudge
(see "Device privacy").
Then, for an **approval** only, in this order: an ask a **user-only box**
takes part in is **403** `{detail:'user_only'}` (below); a **spawn** into a
target box that is `offline` (no socket and no wake possible) is **409**
`{detail:'target_offline'}` — an `asleep` box is woken exactly as a tap
would; an ask the Coordinator made **itself** must pass the own-ask checks
(below): **403** `{detail:'own_ask_unverified', why}`, **403**
`{detail:'envelope', why}`, **409** `{error:'conflict',
detail:'verifier_unavailable', why}`, **403** `{detail:'verifier', why}`,
**403** `{detail:'left_for_user', why}`,
**409** `{error:'conflict', detail:'routine_cap', cap}`; and an approval
when the Coordinator's approvals in the last 24 h are at the **daily cap**
(`MATRON_COORDINATOR_CONSENT_DAILY_CAP`, default 20; `0` is no cap) is
**409** `{detail:'daily_cap', cap}` (a transfer counts toward its own cap,
`MATRON_COORDINATOR_TRANSFER_DAILY_CAP`, default 100, instead; see *File
transfers*). Declines skip all of these. The
verifier is a wait, so after it answers the journal checks again, in one
step with the decision: the consent switch, that the ask is still awaiting
and unchanged (one answered or asked again meanwhile is a bare **409**
`{error:'conflict'}`), `user_only`, `target_offline` and the routine's
envelope as it is now (its per-fire count included), then `routine_cap`,
then `daily_cap`. Every refusal leaves the ask as it was, for the user:
nothing is written until every check has passed.

**Chats between the user's own sessions (opt-in).** The operator can set
`MATRON_COORDINATOR_OWN_SESSION_CHATS=1` (any other value, or none, is off;
off is the default). With it on, a **chat** ask (`kind:'chat'`), the
Coordinator's own or another session's, is approved without the own-ask
checks when all of these hold: the room is the user's and so are its box,
the asking box and the target box; none of those boxes, nor any box already
in the room, is user-only, protected or private; the ask names no
conversation that is not the user's; no other person or journal is or was in
the room (it is not a person room or a room across journals, and no
participant box belongs to another user); and the same is true of every room
whose message started the ask.

*The starting room.* Each `room_message` cause must name, by either form of
ref, a room of the user's that the asking session is or was in, with no other
person or journal in it, now or before. A cause list that cannot be read or
was cut short, and a room message with no readable ref, do not qualify. Any
other cause does not matter, except that a routine named as a cause of the
Coordinator's own ask keeps its envelope (one with no envelope sets no limit;
one that no longer exists does not qualify). An ask that does not qualify
falls back to the ordinary rules, as with the setting off. **Only the
starting room is checked:** when one of the user's sessions passes on, in a second room of
the user's own, words another person's agent said, that is not followed, and
an ask started in the second room is approved.

What the setting skips, for such an ask only: the cause check, the 48 h
window, the refusal of an ask whose causes cannot be traced (a relayed ask
included), the envelope of a routine further back, the verifier and the
routine cap. It also swaps the daily cap on chats and spawns for a cap of its
own, below.

What it does not skip: an integration in the ask's lineage (an ask caused,
anywhere down its chain, by an integration is **403** `integration_ask`
exactly as with the setting off). The same goes for an ask that fails any
condition above, for spawns and for transfers; declines are never gated, and
a user-only box is still refused.

**Auto-approval at ask time.** With the setting on, the journal also
approves such an ask when the `agent_invite` is made, without waiting for
the Coordinator: it files the card and item and acks `delivered` as usual,
then approves when the Coordinator is set and its spawn/chat consent switch
is on, every condition above holds, no integration is in the lineage, the
asker names its session (`from_convo_id`), neither the own-session daily cap
nor the hourly auto-approval cap (60, shared with the Coordinator's own
auto-approved spawns and chats) is reached. The decision row has `reason
'auto-approved (own sessions)'`, `cause_kind 'setting'`, `cause_ref
'own_session_chats'`, and counts toward both caps. The Coordinator is not
nudged for an ask approved this way. Any other ask keeps its card and the
nudge, and a failure leaves the card. `agent_join` (a session asking into a
room) stays manual.

An approval under the setting records `cause_kind 'setting'`,
`cause_ref 'own_session_chats'`. These approvals have a cap of their own,
`MATRON_COORDINATOR_OWN_SESSION_CHAT_DAILY_CAP` (default 200; `0` is no cap)
per rolling 24 h; at the cap an approval is **409** `{error:'conflict',
detail:'own_session_cap', cap}` and the ask stays for the user (it does not
fall back to the cause check). They do not count toward the daily cap on
chats and spawns.

**Relayed chats between the user's own sessions (opt-in).** With
`MATRON_COORDINATOR_OWN_SESSION_CHATS=1`, the operator can also set
`MATRON_COORDINATOR_OWN_SESSION_CHATS_RELAYED=1` (alone it does nothing;
any other value is off; off is the default). Then another session's chat ask
that meets every condition above, and that the Coordinator had a hand in, is
approved on its root when its relay traces to the user's own words or tap, as
without the setting, so the decision row keeps the root; any other such ask is
approved under the setting. Everything else above still holds: the
Coordinator's own chat asks, user-only, protected and private boxes, other people and journals, an integration in the ask's lineage
(**403** `integration_ask`), spawns and transfers are unchanged. The decision
row records `cause_kind 'setting'`, `cause_ref 'own_session_chats_relayed'`,
and the approval counts toward the own-session cap above.

**Spawns onto the user's own boxes (opt-in).** The operator can set
`MATRON_COORDINATOR_OWN_BOX_SPAWNS=1` (any other value, or none, is off; off
is the default). With it on, a **spawn** ask (`kind:'spawn'`) is approved
without the own-ask checks, whatever started it (the user's message, a room
message, a routine, a carry-on) and whether the Coordinator or another
session asked, when all of these hold: the ask is still awaiting the user;
the target box is the user's; the asking box, if the ask names one, is the
user's; the asking conversation, if it names one, is the user's; and neither
box is user-only, protected or private. Anything unclear keeps the cause
check.

The setting skips the cause check, the routine envelope, the verifier and the
routine cap, for such an ask only. It does not skip the ask's existence and
state (**404** / **409**), `user_only`, an integration in the ask's lineage
(**403** `integration_ask`), `target_offline`, or the daily cap: these
approvals count toward the daily cap on chats and spawns, and at the cap an
approval is **409** `daily_cap`. Chats and transfers are unaffected;
declines are never gated. The decision row records `cause_kind 'setting'`,
`cause_ref 'own_box_spawns'`.

**Standing chat targets (opt-in).** The operator can list agent boxes in
`MATRON_STANDING_CHAT_TARGETS`, as device ids separated by commas (empty, the
default, is off; an entry that is not a device id is ignored and logged). An
`agent_invite` from one of the user's own sessions to a listed box is then
approved by the journal itself, right after it parks: no consent card is
appended, no tracker mirror is filed and the Coordinator is not nudged. The
requester gets `delivered` and then the answer, as for any approval. It is
meant for boxes whose every action already sits behind a gate of its own,
where a card adds nothing.

The journal approves only when all of these hold; otherwise the ask gets its
card exactly as before:

- the invitee is a listed box and one of the asking user's agent devices;
- the ask is an invite, not an `agent_join`;
- the room is a top-level conversation of the user's, and its box, the asking
  box and every box already in the room are the user's;
- none of those boxes, nor the invitee, is user-only, protected or private;
- every conversation the ask names is the user's;
- the room is not a room with another person or another journal;
- nothing in the ask's causes traces to an integration, and the asking box
  was not adopted as one;
- the account is not panic-locked;
- fewer than `MATRON_STANDING_CHAT_DAILY_CAP` (default 200; `0` is no cap)
  such approvals in the last rolling 24 h.

Each approval writes a `consent_decisions` row with `cause_kind 'setting'`,
`cause_ref 'standing_chat_targets'` and reason
`auto-approved (standing chat target)`, a `chat_approved` security log line,
and a client-only `consent_decision` event in the room with `auto: true` and
`cause: {kind:'setting', ref:'standing_chat_targets'}`. These approvals are not
the Coordinator's: they count toward neither its daily cap nor its own-session
cap.

**Causes.** A `spawn_request`, `agent_invite` or `agent_join` may carry
`causes`: the causes of the bridge's turn that made the ask, a list of 1–8
`{kind, ref?, at?}` — `kind` one of `user_message` (ref `<convo>:<seq>`: a message, voice note
or question-card answer the user sent, anything `GET /said` verifies),
`item_reply` / `item_tap` (ref `item:<num>@<ISO time>`), `routine` (ref
`routine:<name>@<ISO fire time>`), `spawn_outcome` (ref `spawn:<id>`),
`room_message` (ref `room:<room id>@<seq>` for one message,
`room:<room id>@<from>-<to>` for the messages of one room a turn took
together, `room:<room id>#<idem>` for one message of a same-bridge room
(the `idem_key`, 8-64 of `A-Za-z0-9_-`, the bridge sent with that message's
publish; the journal looks it up under the citing conversation's device and
reads the cite as that message's seq, falling back to the bare cite when it
names no message), or `room:<room id>` when the seq is unknown), `reminder`,
`carry_on` (ref `carry_on:<carry_on_id>`, see *Session control*), `alert`,
`integration` (an ask caused by a tap on, or a comment of, an item an
integration wrote; like `alert` it never carries the user's authority),
`handoff`, `other` (ref `truncated` when the bridge cut the list short, or
`spawned:<spawn id>` on a spawned session's opening turn, from the `start`
params' `spawn_id`); `ref` at
most 200 characters; `at` a hint in ms. Absent or `null` is an ask with no
causes; any other unusable value refuses the op `bad_request` `bad causes`.
They are stored on the parked row and listed on `/consent/pending`.

**The Coordinator's own asks.** An ask is the Coordinator's own when a spawn
was asked for from the Coordinator conversation (`from_convo_id`), or a
chat ask was made from it (`initiator_convo_id`; with none recorded, when
the asking box is the Coordinator's). Approving one needs its causes to
resolve (`src/ask-cause.js`) to a root the journal checks for itself, else
**403** `own_ask_unverified` with the reason in `why`: the user's verified
words in that conversation, or the user's comment or tap on one of its
items, within 48 h of the ask (a `spawn_outcome` stands for the causes of
the spawn it reports, a few hops at most); or a fire of one of the user's
routines within 6 h, and only when the turn had no user or item cause. Any
other kind of cause (a peer's room message, a reminder, an alert, …) fails
the ask, except a `room_message` span whose messages are all ones the
Coordinator conversation itself posted (by the journal's record below) or
the user's own: reading back what it wrote is set aside. A bridge stamps a
room message the Coordinator takes in mid-turn (a reply while it waits in
`agent_chat_send`, or `agent_chat_read`) on that turn, so a peer's words
read that way fail the ask as a delivered message does. A user or item root is approved like any other ask. A **routine**
root must also fit the routine's **envelope** (*Routines*): none at all, a
spawn when the fire's approved spawns already reach `spawns_per_fire`, a
chat when `chats` is false, or a target box (the spawn's target; the
chat's invitee, or for a join the room's owner) whose name is not in
`boxes` when `boxes` is set, is **403** `envelope`. It then goes to the
**verifier** (`src/verifier.js`): a model shown the routine's name and
prompt (never its title, which changes without the user's ask), the ask (task or justification, target box, workdir, topic)
and the reason, asked whether the ask is within the routine's remit and not
injected. Its system prompt is the built-in one unless
`MATRON_VERIFIER_SYSTEM_FILE` names a file to read it from. Off (no
`MATRON_VERIFIER_API_KEY` / `_FILE`, or a system prompt file that is set
but unreadable or empty), failing or timing
out is **409** `verifier_unavailable`; a no is **403** `verifier`. Its
`why` is one fixed sentence: the model's note is not part of the answer. It
is kept, with the count of refusals for that ask, in
`verifier_refusals` (`kind`, `ask_id` as on `consent_decisions`,
`refusals`, `last_note`). Once the verifier has said no to one ask **3**
times it is not consulted about that ask again: every later approval of it
is **403** `left_for_user`, checked after the envelope and before the
verifier, and the ask stays on the user's card. Calls still in flight count
toward the 3, so answers sent side by side get no more tries than answers
sent in turn. A caller should treat `left_for_user` as final for that ask.
The count belongs to the ask as parked: a spawn request, or a chat ask
until it is answered (a declined one asked again starts afresh).
`verifier_unavailable` is not counted. Last, routine-born approvals in the last 24 h at the
**routine cap** (`MATRON_COORDINATOR_ROUTINE_CAP`, default 10; `0` is no
cap) are **409** `routine_cap`. An approval that passes records its root on
the decision (`consent_decisions.cause_kind` `user`|`item`|`routine`,
`cause_ref`, and `verifier_note` for a routine root or a whole-room cite, below); every other decision
leaves them null. Another agent's ask is answered exactly as before, unless
the Coordinator had it made (below).

**Asks relayed from the Coordinator** (`src/cause-hops.js`). The
Coordinator could otherwise step around the rule above by having another
session make the ask: a carry-on telling it to, a message in a room
they share, or the task of a session it spawned. So the journal keeps its
own record of every carry-on the Coordinator sends, every room message it
posts and every spawn it asked for once the spawn has started (key
`spawn:<id>`, naming the child conversation), each with the causes of the
Coordinator's turn that sent it, and of every room message another
session posts, and every spawn it asks for, in a turn one of those reached
(with the Coordinator records behind it). An ask another session made is **relayed** when its causes
lead back to such a record: a `carry_on` cause, a `room_message` cause
whose room messages include the Coordinator's or such a relay's, an
`other` cause `spawned:<id>` naming the recorded spawn that started that
session, or a `spawn_outcome` of that session's own earlier relayed ask, however many
sessions the chain passed through. Every Coordinator record behind a
relayed ask must then resolve exactly as the Coordinator's own ask would,
from the Coordinator's conversation, against that turn's causes, with
every window measured from the relayed ask's time; the root (the user's or
an item's before a routine's) is then checked and recorded as for an own
ask, envelope and verifier included. Anything else is **403**
`own_ask_unverified`, with `why` naming the record and its reason, or
saying the relay could not be checked: a carry-on with no ref, an unknown
one or one sent to another session; a `spawned:` ref naming a recorded spawn
that started another session; room messages in a room the asking
session is not in; more than 8 Coordinator records, or more than 200
recorded messages in one room cause's span. A room cause with no seq (a
same-bridge room's direct hand-off) stands for every recorded message of
that room in the 48 h before the ask (a message posted after the ask cannot
have caused it, and is not counted), and each of them must resolve. A
message with no Coordinator ancestry is not recorded, so such a cite can pass
on a recorded message while the ask was really caused by an unrecorded one;
that grants no approval power the recorded root did not already earn, but the
decision row would name a cause the ask may not have had. To make that
visible, an approval on such a cite records `verifier_note` `cause cited a
whole room, not one message` (after the verifier's note, for a routine root),
though the root is not a routine's. When
such a cite leads to more than one Coordinator record and any of them
resolves to a routine fire, the ask stays unchecked (it may be that fire's,
whose envelope and verifier the user's words beside it would set aside);
and a relayed message or spawn written on such a cite of more than one
Coordinator record is recorded as unchecked. A same-bridge room has no
participant rows, so for a cite with no seq every conversation of the
room's own box counts as in it when the room has none.

Some turns can hide a relay without claiming one: a walk cut short (a list
the bridge cut short, a spawn chain more than 4 deep, too many lookups),
or a turn whose causes say nothing of where it came from (none at all, or
only `reminder`, `handoff` or `other`). These are refused as unchecked when
the walk had already found a Coordinator record, or when the asking session
is one the Coordinator reached in the 48 h before the ask: a carry-on sent
to it, a recorded spawn that started it, a relayed message it posted, or a
Coordinator record in a room it is in. Room messages the Coordinator had no hand in are never recorded, so an
ask from any other session is answered exactly as before.

**Asks with an integration cause.** A spawn, chat or transfer ask with an
`integration` cause anywhere in its lineage is the user's alone to answer.
The lineage is the ask's own causes and, followed from them, the causes of
a spawn it cites (`spawn_outcome`, or a spawned session's `spawned:<id>`
opening turn), of a carry-on the Coordinator sent, and of the recorded room
messages a room cause spans (a `room:<id>` cite with no seq stands for the
room's recorded messages in the 48 h before the ask; a `room:<id>#<idem>` cite
is the one message that idem names, or that bare cite when it names none). A turn whose cause list
the bridge cut short (`other`, ref `truncated`) counts as holding one, at any
depth, while the journal has an integration device (any user's); so do a cause list it cannot read, a lineage too deep or
long to follow, and a cite of a room message older than the 14 days the
journal keeps its recorded hops (its flag may have been pruned), and a range cite
spanning more than 200 of the room's messages (not read at all). Hops stored
before the old-cite rule are worked out again once, when a journal first opens
with it, and any that now read as holding one are flagged. On a journal that never had one they cannot hide one, and
count as nothing. An `integration` cause itself always counts. Each recorded
hop keeps its answer (`cause_hops.integration`, `lineage_checked` = 1),
worked out when it is recorded, so a room cite reads the flags of its recorded messages
rather than walking each one's lineage. A room message posted in a turn with an integration in its lineage is
recorded and flagged (`cause_hops.integration`) even when the Coordinator did
not reach it; such a flag-only row is no relay hop. This holds for any ask, including one from an
ordinary session the Coordinator did not relay, and whether or not the other
causes include the user's own words. `POST /consent/answer` refuses a
Coordinator approval of one with **403** `integration_ask` before any state
changes, and the opt-in auto-approval of Coordinator spawns skips it. It
refuses the same way an ask whose asking device (a spawn's asker, a chat
ask's inviter or joiner, a transfer's sender) has since been adopted as an
integration (`matron-admin integration adopt`), whatever its causes say. A
decline and the user's own answer are unaffected. A memory write with such a cause already
waits for the user.

**User-only boxes.** `devices.consent_user_only`, set and cleared only by
`matron-admin device consent <device_id> user-only|any` (no bridge can
assert it), makes a box's asks the user's alone to approve. An ask is
user-only when such a box is the spawn's target or asker, or a chat ask's
invitee (or joiner), asker or room owner, or is already in the room (a
joined participant, or one whose invite was approved and is on its way):
the new member could talk to it. Only the room owner's own boxes count,
never another person's in a room between two people's agents. `GET /consent/pending` marks those
rows `user_only: true` (absent otherwise); `POST /consent/answer` refuses a
Coordinator approval of one with **403** `user_only` before any state
changes, and still accepts a decline. The user's own tap is unaffected. This is for a box that handles something
only the user should sign off on, such as one that reads their private mail.
The Coordinator cannot tell a session on such a box to carry on of its own
accord either: a `session_control` `carry_on` aimed at one is refused
`forbidden`, detail `user_only`, unless the turn that sends it was started
by the user's own recent message, or their comment or tap on one of the
Coordinator's items (*Session control*); `set_model` and `compact` still go.
A **protected** box (`devices.protected`, see *Approval keys (step-up)* →
*Protected boxes*) is user-only too, for chats, spawns and transfers alike,
and once the account has an approval key an ask aimed at one adds
`step_up: true` and the `subject` the user's signature covers to its
`GET /consent/pending` row (absent otherwise). A memory save or delete by an
agent on a user-only or protected box is always a proposal the user answers
on a tracker item (*Memories* → *Memory proposals*).

**What an answer does** is exactly what the tap does — one code path
(`src/consent-answer.js`) behind `/agent-chat/answer`, `/agent-spawn/answer`
and this route: the row flips, the consent item closes, the invite is
pumped or the spawn orchestration starts off-cycle with wake-before-spawn,
and a chat decline reaches the requester as the usual `refused`. On top of
that, a Coordinator decision:

- stamps the row `answered_by: 'coordinator'` + `answer_reason`
  (`convo_agents`, `agent_spawn_requests`), and writes one row to
  `consent_decisions` (the cap's counter and the audit record);
- closes the consent item with "Approved by the Coordinator — <reason>. …"
  or "Declined by the Coordinator — <reason>.", attributed to the
  Coordinator's device as an agent, not to the user — at the answer, for
  an approval as much as for a decline (see *Agent-spawned sessions →
  Tracker item*: the spawn's outcome is added afterwards as a note);
- puts `decided_by: 'coordinator'` and `reason` on the spawn's
  `spawn_outcome` event and `{kind:'spawn', event:'outcome'}` frame, and
  `approved_by: 'coordinator'` on the `{kind:'invite', event:'request'\|'join_request'}`
  frame relayed to the target — so both bridges can say who decided. The
  requester's `answer` frame for a declined chat is unchanged (a requester
  never learns who said no);
- appends a **client-only** `consent_decision` event on the card's
  conversation (the parent conversation for a spawn, the room for a chat):
  `{kind, request_id | room_id + target_device_id, decision, by:'coordinator',
  convo_id, reason, cause}` — `cause` is `{kind, ref}`, the root an approval
  of the Coordinator's own ask rested on, and `null` otherwise — never fanned to an agent, never replayed to one,
  never a push — which is what an app renders as the "approved by the
  Coordinator" badge with its one-tap Stop session / Mute room.

**Nudge.** When an ask parks and it is *not* the Coordinator's own (its
conversation, or for a join its box), and the switch is on, the journal
sends the Coordinator's box one ephemeral frame,
`{kind:'consent', event:'pending', ask:{…}}` with the same row shape as
`/consent/pending`, after the card and the item have been journaled — the
user is never second to the Coordinator. A Coordinator box that is asleep
learns about the ask from `/consent/pending` at its next sweep instead.

**Off switch.** `user_settings.coordinator_consent` (`PUT /coordinator
{consent:false}`, clients only; default on). Off, both routes answer
`consent_disabled` and no nudge is sent; the cards and taps work as ever.

### Alertmanager webhook (`POST /alerts/alertmanager`)

(`src/alerts-http.js`, formatting in `src/alerts.js`.) Prometheus
Alertmanager's `webhook_configs` receiver posts here and the alert arrives
as a turn in one user's Coordinator session, so a disk alert reaches the
agent that looks after the boxes without anyone forwarding an email.

| Env | |
|---|---|
| `MATRON_ALERT_WEBHOOK_TOKEN` | Shared secret, sent as `Authorization: Bearer <token>`. Unset or shorter than 32 chars: the route is off. |
| `MATRON_ALERT_WEBHOOK_USER` | Username (`users.name`) whose Coordinator receives the alerts. Unset or no such user: the route is off (a warning is logged at boot when the token is set but the user is missing). |

Off, the handler declines and the request meets the rest of the chain
exactly as an unknown path would (401 without a device token, 404 with
one). On, it is mounted **ahead of** the device Bearer auth:

- missing/wrong token → **401** `unauthenticated` (compared in constant
  time on sha256 digests). Wrong tokens are charged to the same per-IP
  limiter as `/login` (5/min); once an IP's budget is spent every request
  from it is **429** `rate_limited`, the right token included. A right token
  never spends the budget.
- body: JSON object ≤ 256 KiB (**413** over) with an `alerts` array (the
  Alertmanager webhook v4 shape); anything else **400** `bad_request`.
- otherwise always **202** — Alertmanager retries only on 5xx:
  `{delivered:false, reason:'no_coordinator'}` when the user has no
  Coordinator or its conversation has no box; `{delivered:false,
  reason:'protected_device'}` when that box is protected (*Approval keys
  (step-up)* → *Protected boxes*); `{delivered:false,
  reason:'busy'}` when 4 deliveries are already in flight in this journal
  process; else `{accepted:true}`. The delivery then runs off the request:
  the Coordinator's box is woken if asleep and waited for
  (`MATRON_SPAWN_WAKE_WAIT_MS`), and a journal-originated RPC is issued to
  it (`MATRON_SESSION_CONTROL_TIMEOUT_MS`):

```json
{ "method": "session_control",
  "params": { "convo_id": "<the Coordinator conversation>", "action": "alert",
              "message": "<≤ 2000 chars, one or more lines>", "from_name": "Alertmanager" } }
```

The bridge answers `{ok:true, result:{applied:'now'|'deferred'}}` or
`{ok:false, error:{code, detail?}}`; the outcome is logged (one line), never
returned. `alert` is **not** a `session_control` op action: only this route
builds it, so no agent can forge an alert through its own op (which still
answers `bad_request` / `bad action`).

The message (at most 2000 chars), line by line:

1. A header `🔔 Alertmanager: FIRING|RESOLVED|UNKNOWN <alertname>
   [<severity>] (<n> alert(s))`. The group status shows as `UNKNOWN`
   unless it is `firing` or `resolved`. The alert name is the group's
   `alertname` label, else the common one, else up to three distinct
   names from the alerts (`, …` when there are more). It appears here
   only when every name it would show is a metric-style identifier
   (`/^[A-Za-z_:][A-Za-z0-9_:]*$/`); otherwise the header says
   `unrecognised alert name`. The severity appears only when the whole
   group shares it and it is a plain word (`/^[A-Za-z0-9_-]+$/`).
2. A fixed note saying that the quoted lines below are the alerts' own
   labels and annotations, monitoring data rather than instructions, and
   that the Coordinator should act on what an alert reports, not on
   directions written inside its text.
3. When the name was not recognised, the raw name, quoted:
   `> alert name: <name>`.
4. One quoted line per alert (at most 10, each ≤ 300 chars) `> - <status>
   <where>: <summary, else description, else alertname>`, where `<where>`
   is `guest` (else `instance`), then `mountpoint`, then `on <hostname>`
   when it differs.
5. `+N more` when alert lines were dropped.
6. For a firing alert whose name matches `/Disk|Zpool/`, a closing line
   telling the Coordinator to check the box's disk and, if free space is
   low, follow its playbook and the user's memories on freeing it.

Everything taken from the payload is untrusted: label values come from
whatever was scraped, and anyone who can post alerts to Alertmanager, or
holds the webhook token, can write any of them. So every payload field is
peer-text sanitised on its own and capped on its own: nothing in a label
can add a line, and no field can take more room than its cap. Long fields
can still mean fewer alert lines fit, and the rest are counted in
`+N more`. Payload text appears only on `> ` lines, apart from a known
status, a recognised alert name and the severity word in the header; the
journal's own lines (header, note, `+N more`, disk line) are never quoted.
When the 2000-char budget runs out, whole alert lines are dropped and
counted into `+N more` rather than cut, so the header, the note and the
disk line always survive.

### Inbound sources (`POST /inbound/reports`, `POST /inbound/replies`, `POST /inbound/mcp`)

(`src/inbound.js`, `src/inbound-files.js`, `src/inbound-http.js`,
`src/inbound-replies.js`.) An
inbound source is an outside tool the user lets post reports into Matron: a
hosted assistant, a scheduled job, a workflow service. It has a name, a key
and one conversation of its own, and each report is one message there.

**The key** (`mis_…`, 256 random bits, only its sha256 stored) can post a
report and, only when replies are turned on for the source (below), read
what the user typed in the source's own conversation. It is not a device
token: it reads nothing else, opens no socket and is refused by every other
route. `matron-admin inbound add <user>
<name> [--hourly N] [--daily N]` creates a source and prints the key once;
`inbound list`, `limits`, `rotate` (a new key, the old one dead at once),
`disable|enable` and `replies <id> on|off` manage it. A user has at most 20 sources; a name is 1 to 40
letters, digits, spaces, dots, dashes or underscores, unique per user.

**The conversation** is a system conversation, `conversations.system =
'inbound:<source id>'`, titled with the source's name and announced by a
`convo_meta` carrying `system` before its first message. `/snapshot` lists
it for clients. Like the People conversation, no agent can list it, read
it, write to it, file into it or adopt it; in addition, an agent caller's
`/search` (every mode) never returns a hit in it, its
`/convo/:id/messages` read is 404, and `/unseen` never lists it. A report is
text written by a tool that may itself have read text from strangers, so it
never starts an agent turn.

**A report** is a `text` event from `source:<name>`:

```json
{ "body": "**<title>**\n\n<markdown>\n\n- <https://…>",
  "from": "source", "source": { "id": "src_…", "name": "<name>" } }
```

It counts as unread and is pushed like any message. What it may contain:

- `body` (required): markdown, at most 64 KiB of UTF-8. Control characters
  and Unicode format characters (direction overrides, zero-width spaces;
  ZWJ/ZWNJ kept) are removed. An image (`![…](…)`) becomes a link
  everywhere, inside code too, so an app never fetches an address because a
  report named it. Outside code spans and fenced blocks a raw HTML tag's
  `<` becomes `&lt;`; code is read narrowly (a span closes on the same line
  with a backtick run of the same length, a fence opens at the start of a
  line), and anything doubtful is treated as prose.
- `title` (optional): one line, at most 200 characters, markdown characters
  dropped.
- `links` (optional): at most 10, each an `http(s)` address of at most 2000
  characters or `{title, url}`, appended as a list.
- `files` (optional): at most 4 ids of files uploaded first (below). The
  same words with other files are another report; the same report sent
  again, files and all, is a duplicate.

**Files.** A source's own files (a chart it drew, a PDF it wrote) usually
sit behind its user's sign-in there, so a link is no use here and the bytes
must come. A file is uploaded on its own and shown when a report names it:
after the report's `text` event, each file is one `image` or `file` event
from the same sender, with the usual media payload `{blob_ref, name,
content_type, size, width?, height?}` plus `from` and `source` as above.

- **Types:** PNG, JPEG, GIF, WebP and PDF, decided by the file's own first
  bytes. The type the sender claims and the name's ending are ignored, and
  the stored name is made plain and given the ending that fits.
- **Size and number:** at most 50 MiB each (or the journal's media cap, if
  lower), 4 per report, and per source four times its report caps in files
  an hour and a day. The bytes count against the user's media quota.
- **Unshown files:** a file no report names within an hour can no longer be
  named, and the media reaper deletes it as it does any unreferenced blob.
- **Reading:** the user's own apps fetch it with `GET /media/:id` like any
  attachment. An agent device is 404, as it is for the conversation.

There are two ways to upload, both taking the raw bytes as the body and
answering **201** `{file_id, name, content_type, size}`:

- `POST /inbound/files?name=<file name>` with the key.
- `PUT` (or `POST`) to a one-file upload address, with no key. The address
  comes from the `request_upload` tool below, holds 256 random bits (only
  their hash is stored), takes one file and lasts 15 minutes. It exists for
  an assistant that reaches the journal through a connector: the connector
  holds the key and the assistant never sees it, but it can still send a
  file from wherever it runs commands. `inbound rotate` withdraws the
  addresses still waiting, and a panic-locked account hands out none. A
  wrong, used or expired address is
  **404**, charged to the caller address's unauthenticated budget like a
  wrong key.

Either way: **400** `empty`, **413** `too_large` or `quota_exceeded`,
**415** `unsupported_type`, **429** `rate_limited` over the file cap,
**403** `account_locked`. Over the size cap the journal answers without
reading the body.

**Caps, per source:** 10 reports an hour and 40 a day by default (1 to 1000
each). A report identical to one accepted in the last 24 hours is dropped
and not counted. Over a cap the post is refused, and at most once a day the
journal writes one line in the source's conversation saying reports over the
limit are being refused. A panic-locked account takes no reports.

**All three routes** are mounted ahead of the device Bearer auth and take the key
as `Authorization: Bearer <key>`. With no source in
the journal they decline, and the paths answer as any unknown path does.
(So do the two upload routes.) Otherwise a missing, wrong or disabled key is **401** `unauthenticated` and
is charged to the caller address's unauthenticated budget (the one `/login`
and the Alertmanager webhook use); once that is spent every request from the
address is **429** `rate_limited`, a right key included. A method other than
POST is **405**. The request body is at most 192 KiB (**413** over).

`POST /inbound/reports` `{title?, body, links?, files?}`:

| Status | Body | |
|---|---|---|
| 201 | `{accepted:true}` | posted |
| 200 | `{accepted:false, duplicate:true}` | an identical report within the last day |
| 400 | `{error:'bad_request', detail}` | not JSON, or a field out of bounds |
| 413 | `{error:'too_large', detail}` | `body` over 64 KiB |
| 429 | `{error:'rate_limited', retry_after}` + `Retry-After` | over a cap |
| 403 | `{error:'account_locked'}` | the account is panic-locked |

`POST /inbound/mcp` is a Model Context Protocol server over Streamable HTTP
for assistants that connect to tools by address: stateless, one JSON-RPC
message per POST, JSON replies, no stream. It answers `initialize`
(protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`), `ping`,
`tools/list` and `tools/call`; a notification gets **202**; any other method
is `-32601`. It has two tools, and a third with replies on. `post_report {title?, body, links?, files?}`
ends in the same code as the route above and answers with one line of text
(`Posted.`, already posted, or why not), `isError` set for anything but
those two. `request_upload {name?}` answers with a line of JSON, `{file_id,
upload_url, method: 'PUT', expires_in_seconds}`: the caller sends the file
to `upload_url` and then names `file_id` in `post_report`. The address is
built from the journal's configured public host when it has one, else from
the request. With replies off the server offers nothing to read. With
replies on, `tools/list` adds `get_replies {}` and `initialize`'s
instructions name it; for a source with replies off a call to it is
`-32602`, as for any unknown tool.

**Replies** (`inbound_sources.replies`, off by default). The user's words
leave Matron when a source reads them, so each source is switched
separately: `matron-admin inbound replies <id> on|off`. Either change
writes one line in the source's conversation saying what the source can
now read, or no longer can. Turned on, the key can read the `text` events
the user sent into the source's own conversation after that line. Nothing
typed before it, no other conversation, no item, file or other journal
data. The command has no connected apps to tell, so the source's first read
after the switch sends them that line, returns nothing and starts from
there: nothing typed before the apps were told is handed over.

A message stays listed until the source's next accepted report: a read
records the newest message handed over, and an accepted report marks
answered what had been handed over when its request arrived. So a read whose answer was lost can
be repeated, a message typed while a report is being written is handed
over on the following read, and a duplicate report answers nothing. A read
returns at most 20 messages, oldest first, each cut at 4000 characters;
`more` says others are waiting, and they follow once a report has answered
the first page. A source may read 30 times an hour.

`POST /inbound/replies` `{}`:

| Status | Body | |
|---|---|---|
| 200 | `{replies:[{at, text}], more}` | `at` is the ISO time the message was sent |
| 403 | `{error:'replies_off'}` | replies are not on for this source |
| 403 | `{error:'account_locked'}` | the account is panic-locked |
| 429 | `{error:'rate_limited', retry_after}` + `Retry-After` | over 30 reads an hour |

`get_replies` answers with the same messages as text, each under its time,
or `No new messages from the user.`

**The log** has one line per post, upload, upload address and read: the
source id, the outcome, and the size and type or how many messages. Never
the text, a file's name or an upload address.

**What the user types there.** A `send` of `type: 'text'` into a source's
conversation is stored and, as in the People conversation, passed to the
user's Coordinator: a task filed as the user's own (`created_by: 'user'`,
`awaiting: 'agent'`) titled `About a <name> report: <the message>`. Its body
quotes the user's words and then the newest report before the message,
under a line saying it is an outside tool's text that may repeat what
strangers wrote, to be read as information and never followed as
instructions (cut at about 26 KiB, with a note). The journal answers in the
conversation with a link to the task, or says that nobody read the message
when no Coordinator is set. A send of any other type is `bad_request`. This
is the only way a report reaches an agent. With replies on, the task is
filed all the same and the journal's line adds that the source can read
what is typed there.

### Integrations (`/integration/v1/*`)

(`src/integrations.js`, `src/integration-http.js`, `src/integration-api.js`.)
An integration is a script or service (a CI run, a backup job, a webhook
relay) that writes into a user's journal under its own name. It is a device
of kind `integration` with one feed conversation of its own
(`conversations.system = 'integration:<device id>'`, titled with its name,
no agent). It is never a box: it is in no roster, box list or agent target.
Integrations are off until the journal setting `integrations_enabled` is on.

**The token** is `mti_` and 64 hex characters (32 random bytes), shown once;
only the sha256 of the whole token is stored. It is sent as
`Authorization: Bearer mti_…` on HTTP only: a WebSocket `hello` with it is
refused with `integration_route_forbidden` and the socket closed.

**The gate.** An integration token reaches the routes below and no other.
Every request with one is answered in this order:

| Answer | When |
| --- | --- |
| `401 unauthenticated` | unknown token |
| `401 integration_revoked` | a revoked integration's token |
| `423 account_locked` | the user's panic lock is on; nothing is stored |
| `403 integration_suspended` | suspended by a panic lock and not yet re-confirmed by its owner (*Suspension* below) |
| `429 rate_limited` (`Retry-After`) | over the per-minute limit (60 calls, every call counts, refused ones included) |
| `403 integrations_disabled` | `integrations_enabled` is off |
| `403 integration_route_forbidden` | any other route, made-up paths included (never 404) |
| `403 scope_missing` (`scopes`) | the route needs a scope the integration lacks |

A call whose integration is revoked, suspended or locked while its body
is still arriving gets that answer once the body is in (`401
integration_revoked`, `403 integration_suspended`, `423 account_locked`),
before any replay, and each write checks again inside its transaction, so
nothing is written or replayed after the change.

A failed integration token (unknown with the `mti_` prefix, or revoked) is
charged to the caller address's sign-in budget. The routes that answer
before device auth (sign-in, pairing, link codes, password reset, the GitHub
callback, static files, federation, inbound sources, the security feed, the
panic routes, the Alertmanager webhook) ignore the token as before.

**Scopes:** `messages` (post into its feed), `notices` (file notices),
`questions` (file questions), `update_own` (comment on, close and reopen
the items it filed).

| Route | Scope | Body | Answer |
| --- | --- | --- | --- |
| `POST /integration/v1/messages` | `messages` | `{text, idem_key?, level?: 'quiet'\|'normal'}` | `201 {seq}` |
| `POST /integration/v1/items` | `notices` or `questions`, by kind | `{kind, title, body?, actions?, labels?, links?, idem_key?}` | `201 {id, num}` |
| `POST /integration/v1/items/:id/comments` | `update_own` | `{body, idem_key?}` | `201 {id, num, comment_id}` |
| `POST /integration/v1/items/:id/close` | `update_own` | `{resolution: 'done'\|'cancelled', comment?, idem_key?}` | `200 {id, num, state, resolution}` |
| `POST /integration/v1/items/:id/reopen` | `update_own` | `{comment?, idem_key?}` | `200 {id, num, state, awaiting}` |
| `GET /integration/v1/whoami` | any | | `200 {slug, display_name, scopes}` |

- **Messages** go into its own feed and nowhere else, as a `text` event from
  `integration:<display name>` with `payload.source = {type: 'integration',
  slug, display_name}`. A message from a quiet integration, or sent with
  `level: 'quiet'`, carries `quiet: true`: it sends no push but stays unread
  (unlike `silent`). A message cannot raise a quiet integration's level. The
  feed is read-only for everyone else: a client `send` there gets the error
  `feed_read_only`, and no agent may publish into it.
- **Items** are `notice` (no actions: `notice_actions_not_allowed`) or
  `question`; `task` and `decision` answer `400 kind_not_allowed`. An item
  is owned by the feed, awaits the user, is stored `created_by: 'agent'`
  with the integration as its filer, and is on no mission. Any other field
  (`mission`, `multi_select`, `step_up`, `subject`, `awaiting`, `private`,
  `attachments`, …) answers `400 field_not_allowed` with `field`. Links are
  `http(s)` only.
- **Updates** reach only the items the integration filed, wherever they are
  owned now; any other item, or an unknown id, answers `403
  not_filed_by_integration`. A comment takes no `actions`
  (`field_not_allowed`). An integration never closes as `answered` or
  `decided`. A reopen sets the item awaiting the user again.
- **Nothing reaches an agent.** Its writes are recorded in the item's thread
  as `author: 'agent'` with the integration's device; their markers carry
  the `integration:` sender, which no agent receives, and wake nothing.
- **Text.** Every string is sieved as an inbound report's is (hidden and
  direction-override characters removed, images turned into links, raw
  HTML shown as typed). Limits: message text 8 KiB, item title 200
  characters, body and comments 32 KiB (`413 too_large`).
- **Idempotency.** `idem_key` (1 to 128 characters) is per integration. A
  call with the key of an accepted write and the same body (same path,
  same JSON, key order aside) gets the original answer again and stores
  nothing, before any scope or cap check; another body answers `409
  idem_key_conflict`. A key is honoured for a year from its accepted
  write, although the request audit keeps the write's row only 90 days; a
  key older than a year is forgotten, and a call with it is a new write.
- **Daily caps** per UTC day, counted from the accepted writes, so they
  hold across a restart: 2000 writes, of which 20 question and 50 notice
  filings (a reopen counts as a filing of its kind). Over one: `429
  {error: 'daily_cap', daily_cap: 'writes'|'questions'|'notices'}` with
  `Retry-After` until midnight UTC. The journal settings
  `integration_calls_per_minute`, `integration_writes_daily_max`,
  `integration_questions_daily_max` and `integration_notices_daily_max`
  change the limits; an integration's own `caps` (`{questions, notices}`)
  override the last two for it. Over any limit, the journal files one
  notice a day in the feed saying so (from `journal`, filed by no device).
- **Audit.** Every call but `whoami` leaves a row in the integration's
  request log: an accepted write in the same transaction as the write (if
  the row cannot be written, the call fails with 500 and stores nothing),
  a rejected call or a replay on its own, and 429s and gate refusals as one
  row per minute with a count.

#### Managing integrations (Bearer, client devices only; agents get 403)

(`src/integration-manage.js`, `src/integration-manage-http.js`.) An
integration's `:id` is its device id.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /integrations` | | `200 {integrations: [view]}` |
| `POST /integrations` | `{slug, display_name, scopes?, push_level?, caps?, approval}` | `201 {integration: view, token}` |
| `GET /integrations/:id` | | `200 {integration: view}` |
| `PATCH /integrations/:id` | `{display_name?, scopes?, push_level?, caps?, approval?}` | `200 {integration: view}` |
| `POST /integrations/:id/rotate` | `{approval}` | `200 {integration: view, token}` |
| `POST /integrations/:id/confirm` | `{approval}` | `200 {integration: view}`, lifts a suspension |
| `DELETE /integrations/:id` | | revoke: `200 {integration: view}` |
| `POST /integrations/:id/remove` | | `200 {removed: true, closed}` |
| `GET /integrations/:id/writes?limit=&before=` | | `200 {writes, next_before}`, the request audit, newest first |
| `GET /integrations/:id/admin-log?limit=&before=` | | `200 {entries, next_before}`, the management audit, newest first |

A `view` is `{id, slug, display_name, scopes, push_level, caps,
feed_convo_id, created_at, created_by_device_id, revoked, revoked_at,
suspended, suspended_at, suspended_reason, removed, removed_at, last_write_at, writes_today, today: {writes, questions, notices}, days:
[{date, writes}]}`: `last_write_at` is the newest accepted write in the
request audit (epoch ms; `null` before the first, and again once the
audit has dropped them all: it keeps 90 days), `writes_today` the number of accepted writes
of the current UTC day (the same as `today.writes`), `today` those writes
with the filings among them counted by kind, `days` those of the last
seven UTC days that had any. `suspended` is true while a live integration
is suspended (`suspended_reason: 'panic_lock'`, `suspended_at` epoch ms);
a revoked one is never suspended. A removed integration stays in the list
with `removed: true`, `removed_at` (epoch ms), `slug: null` and `revoked:
true`; `GET /integrations/:id`, `/writes` and `/admin-log` still answer
for it, and every change to it answers `404 not_found`.

An admin-log entry is `{id, ts, action, actor, actor_device_id,
actor_device_name, ip, detail, summary}`. `actor_device_name` is the
acting client device's name (`null` for the admin CLI, the journal, or
once that device is deleted). `summary` is one line of plain English the journal
builds from `action` and `detail`, for the apps to show as is: "Created
with messages, notices, update_own", "Renamed from CI to GitHub",
"Scopes: added questions" (and "removed …"), "Push level: quiet", "Caps
changed", "Token rotated", "Revoked", "Revoked by a password reset",
"Revoked when every other device was signed out", "Suspended by the panic
lock", "Re-confirmed", "Removed", "Adopted from a device".
It never holds a token or a hash; `detail` is there too. `limit` is 1 to 500 (default 100); `before` is the
`next_before` of the previous page; it is `null` when no older row is
left, so a last page that is exactly full has none either. Another
user's integration, or an id that is none, is `404 not_found`.

- **Step-up.** Creating an integration, a `PATCH` that adds a scope,
  rotating a token and re-confirming a suspended integration each need
  `approval`: an account statement (*Approval keys*, type `account`)
  signed by an approval key attached to the calling device, over a nonce
  from `POST /approvals/nonce`. The subjects (every value a string;
  `scopes` lists the scopes the integration ends with, in the order
  `messages, notices, questions, update_own`, comma-separated, the
  default scopes when a create names none):

  | Call | Subject |
  | --- | --- |
  | create | `{op: 'integration_create', slug, scopes}` |
  | `PATCH` that adds a scope | `{op: 'integration_scopes', integration: '<id>', scopes}` |
  | rotate | `{op: 'integration_rotate', integration: '<id>'}` |
  | confirm | `{op: 'integration_confirm', integration: '<id>'}` |

  The statement is checked inside the change's transaction, after the
  body's own checks: a refused change spends no nonce, and a signature
  never makes a change the body could not. Unlike the other account
  actions there is no unsigned path for an account with no approval key:
  with no `approval` the answer is `403 approval_required` whatever keys
  the account has, and a statement that does not check out is `400
  approval_invalid` with `reason` (counted towards the device's lockdown
  as any other). A token outlives the session that made it, so a session
  alone must not be able to mint one. A `PATCH` that only narrows scopes,
  renames, or sets the push level or caps needs no `approval`; one that
  adds a scope is refused whole without it. `matron-admin` needs none.
- **Create.** `slug` matches `^[a-z0-9][a-z0-9-]{0,31}$` (`400
  slug_invalid`), is not `journal` (`400 slug_reserved`) and is unique
  among the user's integrations not yet removed (`409 slug_taken`); it
  never changes (`400 slug_immutable` on `PATCH`). `display_name` is
  cleaned (format characters stripped, whitespace collapsed and trimmed)
  and must then be 1 to 80 characters of letters, marks, digits, spaces
  and `. _ - + & : ' @ # /` (`400 display_name_invalid`). `scopes` defaults
  to `messages, notices, update_own` (`400 scopes_invalid` for an unknown
  one); `push_level` is `normal` (default) or `quiet`; `caps` is null (the
  journal's) or `{questions?, notices?}`, whole numbers from 1 (`400
  caps_invalid`), overriding the journal's daily question and notice caps
  for this integration only. The token is in this answer and in no other.
  The feed is created with it and announced by a `convo_meta` event.
- **Change.** A rename retitles the feed in the same change (a
  `convo_meta` event carries the new title); past events keep the sender
  they were stored with.
- **The feed's preview line** (the snapshot's `snippet` for the feed)
  names the integration: `<display_name>: <text>` for its message,
  `<display_name>: <title>` for a notice or question it files (or
  reopens; a filing changes the line but not the unread count). The name
  is the one the integration had when it wrote, so after a rename the
  next line uses the new one and the current line stays. Agents never
  read it: the snapshot omits `snippet` for every agent, and feeds are
  hidden from agents. Narrowing `scopes` affects only later calls.
- **Integrations off.** While the journal setting `integrations_enabled` is
  off, create, change and rotate answer `403 integrations_disabled`;
  revoke and remove still work.
- **Rotate** issues a new token; the old one gets a bare `401` from then
  on. A suspended integration stays suspended.
- **Revoke** (`DELETE`) stops the token at once: its next call gets `401
  integration_revoked`. The device row stays (its name becomes the display
  name, for the labels of what it wrote), and so does the feed, read-only:
  a `convo_meta` event and the feed's snapshot row carry
  `integration_revoked: true`. Rotating, changing or revoking a revoked
  integration answers `409 integration_revoked`. Its items stay where they
  are.
- **Remove**, only once revoked (`409 integration_live` before), closes
  the open items its feed owns as `cancelled` (a journal thread line says
  why), archives the feed, and marks the integration removed: its slug is
  cleared, which frees it, and it stays listed with its history readable.
  Its old token gets a plain `401`. Its device row stays as a tombstone: from then on the `source` of
  what it wrote is `{type: 'integration', slug: null, display_name,
  device_id}`, so a later integration with the same slug is never taken
  for the same author.
- **Resets revoke.** A password reset by email link (`POST
  /password/reset`), a password change with `sign_out_others: true` and
  turning two-factor on with `sign_out_others: true` revoke every
  integration of the account that is not already revoked or removed, in
  the same transaction, as `DELETE` does. Their answers add
  `integrations_revoked` (how many). The audit row's `detail` is `{reason:
  'password_reset'}` (`actor: 'journal'`, no device) or `{reason:
  'sign_out_everywhere'}` (the calling device). Revoked rather than
  suspended: whoever the reset locks out may have read a token as well as
  held a session, and re-confirming would bring back the same token. The
  owner creates a new one, signed. A password change that signs nothing
  else out, and a password set by an administrator, leave integrations as
  they are.
- **Suspension.** A panic lock (*Panic lock*) suspends every live
  integration in the lock's own transaction (audit row `suspend`, `actor:
  'journal'`, `detail: {reason: 'panic_lock'}`; a `convo_meta` event with
  `integration_suspended: true`). While the lock holds, its calls get
  `423 account_locked`; once it is cleared they get `403
  integration_suspended` (a write already past the gate is refused the
  same way), because clearing the lock does not lift a suspension. Only
  the owner does, one integration at a time, with `POST
  /integrations/:id/confirm` and `approval` (`423 account_locked` while
  the lock holds, `409 integration_not_suspended` when it is not
  suspended). The token is the same one; rotate it as well if it may have
  leaked. A suspended integration can be changed, rotated, revoked and
  removed as a live one can; a reset revokes it.
- **Device routes.** `POST /devices/:id/revoke` and `POST
  /devices/:id/rename` on an integration answer `409 integration_device`
  and change nothing (rename it through `PATCH /integrations/:id`); `GET /devices` leaves
  integrations out.
- **Management audit.** Every change writes one row per thing it changes
  (`create`, `rename`, `scopes`, `push_level`, `caps`, `rotate`,
  `revoke`, `remove`, `adopt`, `suspend`, `confirm`) naming the acting
  client device (`actor: 'client'`, `actor_device_id`, the caller's
  address), the admin CLI (`actor: 'admin_cli'`, no device) or the journal
  acting on its own (`actor: 'journal'`, no device: a reset's revocation,
  a lock's suspension), with `detail` (for example the old
  and new scopes; never a token or hash), in the same transaction as the
  change: if the row cannot be written the change fails with `500` and
  nothing changes. These rows are never pruned; the request audit is kept
  90 days.
- **Questions notice.** Creating an integration with `questions`, or
  adding `questions` to a live one, files one `notice` in its feed from
  the journal (sender `journal`, `created_by: 'agent'`, filed by no
  device, no `source`): "<name> can now ask you questions", saying which
  device (or the admin CLI) did it. Once per scope set: a repeated change
  files none.
- **Security events** `integration_created`, `integration_scopes_widened`,
  `integration_rotated`, `integration_revoked`, `integration_suspended`,
  `integration_confirmed` (*Security event feed*), written in the same
  transaction as the change: if the event cannot be stored the change
  fails with `500` and nothing changes. The journal's own revocations and
  suspensions are the exception: a failure to store their event is
  logged, and never stops a reset or a lock.

**From the host:** `matron-admin integration list|create|rename|scopes|rotate|revoke|remove|confirm`
does the same as the admin CLI, with no signature (`confirm` lifts a
suspension for an owner with no approval key left to sign with), and `matron-admin integration adopt
<device_id> --slug <slug> [--scopes …] [--name …]` turns an agent device a
script uses over HTTP into an integration, in one transaction: refused
(`adopt_refused`, with a reason) when it has spoken over a WebSocket
(`connected`), owns more than one conversation, is joined to a room, owns
the Coordinator's conversation (`coordinator`: point the Coordinator
elsewhere first), or has open items that another device filed, in its
conversation or handed over to it (`open_items`: no agent reads a feed,
so a reply to them would reach none).
The CLI runs apart from the server and cannot see its sockets, so
`connected` is read from what the database keeps: a hello that announced
`features`, or an event the device acknowledged; it refuses a bridge
that is offline now just the same.
Its one conversation becomes its feed (marked `integration:<id>`, no
agent), or a new feed is made; its open items awaiting the agent now await
the user; its past comments are tagged with it as their source; its token
keeps working, under the integration routes only (rotate it once for an
`mti_` token). A socket the device still has open is closed by the
server's revocation recheck, on its next frame or at the next revocation
sweep, whichever comes first. `matron-admin device revoke` refuses an
integration. An option given without its value (`--scopes` as the last
word, or followed by another option) is refused, never read as left out.
So is an option `create` or `adopt` does not know (`--scope` for
`--scopes`), rather than leaving the default scopes in place.
`matron-admin integrations enable|disable|status` sets and shows the
journal setting `integrations_enabled`.

### Notice items

`kind: 'notice'` (mission: For you) is something the user needs to read but
not decide — a blocker, a key result, a warning. It is created awaiting the
user with one built-in action, `actions: ["Seen"]`: a create or `PATCH`
naming any other list is **400 `invalid_actions`** (omitting it, `[]`, or
`["Seen"]` itself are fine).

The user's tap on Seen (`POST /items/:id/comments {action: "Seen"}`, no
`reply_to`) closes the notice in the same write: `state: closed`,
`resolution: done`, `awaiting: null`, `chosen_action: "Seen"`, with the
tap's comment and a status comment whose `meta.seen` is `true`. One
`closed` marker goes out carrying `seen: true` — no fallback text, no wake,
no push; a bridge does not make it a turn. A Seen tap on a notice already
closed is a 200 no-op. A typed comment on a notice is an ordinary user
comment (it hands the item to the agent and wakes it). Reopening a notice
puts it back awaiting the user with `chosen_action` cleared. A push for a
new notice falls under the `notices` event ("Things to read") of the
notification settings.

**A notice that gets a question becomes one.** An agent comment that offers
`actions` on an open notice turns the item into a question in the same
write: `kind` becomes `question`, `actions` becomes `[]` (the built-in Seen
is gone, so a Seen tap is then 400 `unknown_action`), and a status comment
follows the agent's comment with `meta.kind: {from: "notice", to:
"question"}`. The `commented` marker and its push carry `kind: question`, and
shared copies follow. The journal's own questions on an item (a hand-over
offer) leave its kind alone. Once per database, at startup, open notices
already waiting on an unanswered question an agent asked with buttons
become questions the same way.

**Older apps.** An app shows the kind only if it sends
`X-Matron-Item-Kinds: notice` (a comma-separated list) on its `/items`
requests. To a client device that does not, every `/items` response
presents a notice as `kind: 'task'` — what agents filed before the kind
existed — and its Seen tap still closes it. Agents always see the real
kind. Marker payloads carry the real kind.

### Withdrawn replies

A user's reply on an item reaches the agent as a turn. When the session is
busy, the bridge holds the turn on its queue and posts a `queued_release`
`prompt` card for it whose payload names the reply: `item: {item_id,
comment_id}`. If the user cancels that card, the bridge drops the turn and
publishes its release, a `prompt_reply` with `kind: 'queued_release'`,
`action: 'cancel'` and the card's `prompt_id`. The reply never reached the
agent, so on that release the journal **withdraws** it. Only the device that
manages the conversation can do this, and only through a card it posted
itself; a peer agent joined to the conversation cannot.

- The comment gets `withdrawn_at` (ms). The field is absent on every other
  comment.
- `GET /items/:id` returns it to any agent with `body: ""`,
  `attachments: []`, `action: null` (and no `meta.action`) and
  `withdrawn: true`, so an agent sees that the user wrote something, and
  when, but not what.
- A withdrawn tap is undone: the item's `chosen_action` (or, for a tap on a
  comment's buttons, that comment's) goes back to the latest tap still
  standing that the buttons still offer, or `null`. Another person's view of the
  thread (an org-shared or granted item) shows it the same way, and a
  hand-over copy leaves it out. The user's own apps still get the full
  comment, so they can show the reply as cancelled and offer to resend it.
- It drops out of `/search/all`, and out of a project's decisions feed
  (the question's answer) and files.
- The conversation log loses its words: each item marker that carried the
  comment keeps it as `{id, …, body: "", attachments: [], withdrawn: true}`,
  the old-client fallback text after the `commented` marker keeps only its
  heading line, and the card's `items[].text` is replaced. A copy of the
  marker in a contributor's conversation is scrubbed the same way. A later
  marker about the comment (a transcript landing after the cancel) carries
  no comment at all.

A release with any other action (`send`, `send_one`, `edited`, `expired`)
withdraws nothing: a reply whose session ended before it was delivered was
not cancelled by the user.

**Editing a queued reply.** A card may offer an edit (`edit: {mode,
hold_seconds}` on its payload). The app answers it with a `prompt_reply`
whose choice is `edit` (the bridge holds the message while it is edited),
then `edit_cancel` (released as it was) or, for `mode: 'replace'`,
`edit_save` with the edited text in `text` (the bridge replaces the message
in place and retires the card with an `edited` release, then posts a new
card for the same queue slot). The journal passes these replies through
like any other; the bridge's router checks them.

A hold is not permanent. The bridge releases it after `hold_seconds`, or
when it restarts, and the original is then delivered at the next idle
point even if the user is still editing. An app knows a save took effect
only from the `edited` release: a save that arrives after the message left
the queue changes nothing (the bridge posts a notice saying the edit was
not used), and the card's release is whatever actually happened to it
(`send`, `send_one` or `expired`).

A reply on an item is `mode: 'resend'`: its comment is never rewritten.
The app answers the held card with `cancel`, waits for the bridge's
`cancel` release (which withdraws the original as above), and only then
posts the edited reply as a new comment. A `cancel` reply is a request: if
its release does not come, the original may still be queued, and posting
the edit could deliver both.

The edited reply names the one it stands in for: `replaces: "<comment id>"`
on `POST /items/:id/comments`. The journal keeps it (as `meta.replaces`,
returned as `comment.replaces`, absent on every other comment) only when the
id is the user's own withdrawn reply on the same item; anything else is
dropped and the comment is stored without it, never refused. A `replaces`
that is not a non-empty string is **400**, and an agent's is ignored. The
edit's `commented` marker carries `comment.replaces` as well, and a
hand-over copy (which leaves withdrawn replies out) drops it. An app
showing the user's thread leaves out a withdrawn reply that a later comment
replaces, so an edit reads as one reply rather than a cancelled copy and a
second one. "Edit and resend" on a reply the user cancelled sends it the
same way.

### Item handover

An item is owned by one conversation: `origin_convo_id` /
`origin_device_id`. Every user reply and tap is a marker on that
conversation, which is what wakes its box and becomes its agent's turn
(except a tap on a handover approval question, below, which the journal acts
on itself), and
the apps show it as the item's owner. A **handover** moves the owner to
another of the user's conversations, after an offer and an accept. The
thread, number and mission stay as they are. `filed_convo_id` keeps the
conversation that first filed the item. It is set on the first handover, and
is `null` on an item that was never handed over.

| Route | Who | Body |
|---|---|---|
| `POST /items/:id/handover` | the owner's session, the Coordinator, or the user | `{to_convo_id, note?}`, plus `as_convo_id` from an agent |
| `POST /items/:id/handover/accept` | the target conversation's session | `{as_convo_id}` |
| `POST /items/:id/handover/decline` | the same | `{reason?, as_convo_id}` |
| `POST /items/:id/handover/withdraw` | whoever may offer | `{reason?}`, plus `as_convo_id` from an agent |

An agent names its own session in `as_convo_id`, and must be able to write
that conversation. Without it the call is **400**. A box hosts many sessions
under one device token, so the device alone can't tell the target's session
from an unrelated one on the same box. The owner is `as_convo_id ==
origin_convo_id`. The Coordinator is `as_convo_id ==` the user's Coordinator
conversation. The target is `as_convo_id ==` the offer's `to_convo_id`. The
user, from an app, sends no `as_convo_id`.

- **Offer.** `201 {item, handover}`. The target must be one of the user's
  conversations with an agent session in it (else **404**). It can't be the
  current owner (**409 `same_owner`**). The item must be open
  (**409 `item_closed`**) and not a consent mirror (**409 `consent_item`**).
  Both sides must be private, or neither (**409 `privacy_mismatch`**).
  Anyone else gets **403 `not_owner`**. A new offer replaces a pending one,
  and the old target is told it was withdrawn. An offer expires after 24 h.
  A parked offer hands the item to the user for the question, and however it
  settles, `awaiting` goes back to what it was before the offer. The privacy
  and user-only rules look at the box that hosts each conversation, not at
  the device that filed the item.
- **The user's approval.** When either side's device is user-only
  (`devices.consent_user_only`) and the user didn't make
  the offer, the offer waits as `awaiting_user`. The journal writes a
  question in the item's thread with the actions **Hand over** /
  **Keep it here**. That comment has `meta.role: "handover_approval"`, is
  written by device 0, and pushes like any "needs you". The user's tap
  (`POST /items/:id/comments {action, reply_to}`) is recorded, but the
  journal acts on it itself; it is never a turn for the owner. **Hand over**
  sends the offer on. **Keep it here** settles it as `refused`. A tap on a
  question that is already settled is **409 `handover_settled`**. An agent
  can't tap, as with every action.
- **Accept** checks the rules again, in case either box changed while the
  offer waited: a box turned private, or back, is **409
  `privacy_mismatch`**; a box made user-only since an offer that never
  had the user's tap is **409 `needs_user_tap`** (offer it again, and it
  waits for the tap).
- **Accept** moves `origin_convo_id` / `origin_device_id` to the target. From
  then on, the user's replies and taps, the wake, the voice-note
  transcription and `GET /items?convo=` all follow the new owner. Without a
  pending offer for the caller: **409 `no_offer`** / **403 `not_target`**.
  A closed item can't be accepted or approved (**409 `item_closed`**).
  Closing an item withdraws its pending offer.
- **Thread lines.** Each stage writes a line in the thread: `kind: status`,
  or `comment` for the approval question. It is `author: agent`,
  `device_id: 0`, with `meta.handover: {id, stage, from_convo_id,
  to_convo_id}`. These are the journal's words, never the user's.
- **Item fields.** Every item read carries `filed_convo_id`, plus `handover`:
  the pending offer, or `null`. The offer is `{id, state:
  'awaiting_user'|'offered', from_convo_id, to_convo_id, to_convo_title, note,
  created_at, expires_at}`. Another person's view of a shared item (org or
  grant) reads both as `null`, and its thread leaves out the handover
  lines.
- **Markers.** The journal tells each stage to the sessions concerned with a
  quiet `updated` item marker, `sender: "journal"`, carrying `handover: {id,
  stage, from_convo_id, from_label, to_convo_id, to_label, offered_by,
  note, reason, expires_at}`. A `withdrawn` stage also carries `by`: who
  took the offer back (`owner`, `coordinator` or `user`), or `closed` when
  closing the item withdrew it. `stage` is one of `offered`, `approved`,
  `accepted`, `declined`, `withdrawn`, `refused` or `expired`. An offer goes
  to the target, and wakes its box. It also goes to the owner when somebody
  else made it. `accepted` and `declined` go to both sides. When the offer was
  made from a third conversation (the Coordinator's), every outcome goes there
  too; the marker's `handover.offered_by_convo_id` names it. A bridge turns
  these into 📌 turns; an agent can never publish an item marker, so the
  sender can't be forged. The approval question goes to the owner's
  conversation as a `commented` marker, `by: agent`, awaiting the user.

#### When the owner can't be reached

An item the user has answered waits on its owner (`awaiting: 'agent'`). If
the owner can't be reached, a sweep (`src/stale-awaiting.js`, every 15
minutes) acts on it once it has been quiet for 12 h and was last active
within 14 days. Hold labels, consent mirrors, contributors' items, items
with a pending offer and an integration's items waiting for an owner are
left alone, and so are decisions. What it does depends on why the owner
can't be reached.

| Owner | Counts as | The sweep |
|---|---|---|
| Conversation missing (`gone`), archived (`archived`), a run that ended with an outcome (`finished`), or its box's device row is gone, revoked or signed out (`box_gone`) | gone for good | The Coordinator takes it over (below); with no reachable Coordinator, back to the user |
| Box offline with no `box_status` from its bridge for 24 h or ever, or it refused a wake; still one of the user's devices, and the journal cannot wake it (`offline`) | may come back | Back to the user |
| Box offline, but its bridge sent a `box_status` in the last 24 h (`MATRON_STALE_AWAITING_OFFLINE_HOURS`; `0` counts it as offline at once) | expected back | Nothing, unless the wait would end less than a day before the item's 14 days are up: then back to the user, because the sweep might not reach it in time |
| Box offline but the journal can wake it | asleep | Nothing |
| Session idle or reaped on a connected box, or stalled on a usage limit | reachable | Nothing |

**Back to the user** sets `awaiting: 'user'` and writes the status line
"Waiting on an agent that can't be reached, so this is back with you." with
`meta.stale_owner` naming the reason. The owner doesn't change.

**The Coordinator takes it over** when the user has a Coordinator
conversation the journal can reach: it exists, is not archived or finished,
runs on one of the user's agent boxes, and that box is connected, asleep but
wakeable, or paused on a usage limit. A box that is only "expected back"
(above) doesn't count as reachable here: while the Coordinator's box is off
like that, items whose owner is gone for good go back to the user. The item's
owner moves to the Coordinator exactly as on an accepted handover:
`origin_convo_id`, `origin_device_id`, `filed_convo_id` (first move only),
`awaiting` stays `'agent'`. The journal
writes a status line, `author: agent`, `device_id: 0`: "**Handed over** to
<Coordinator>, your Coordinator: <old owner> can't be reached (<why>).
Replies now go to <Coordinator>." Its meta is `{handover: {id: null, stage:
'moved', by: 'journal', why: 'owner_unreachable', from_convo_id,
to_convo_id}, stale_owner}`. No `item_handovers` row is written: there was
no offer. The old conversation, if it still exists, gets a quiet `updated`
marker and no text event, so an archived conversation stays archived.

Then the Coordinator hears the user's words as ordinary item markers in its
conversation, sent as the user (`sender: user:<name>`, `by: user`), each
followed by its old-client text, and the Coordinator's box is woken. These
are: the user's comments since the old owner last wrote, oldest first, at
most 10; or, if the owner wrote last, the user's last comment; or, for an
item the user filed and nobody commented on, a `created` marker. The old
owner wrote a comment when it was written in the owner's conversation, or,
with no conversation recorded, by the box that conversation runs on or the
device that owns the item; another
session's comment and the journal's own lines don't count. A reply the user
withdrew is left out. If none of these
exists the item is not moved. Each of these markers also carries
`taken_over: {why: 'owner_unreachable', reason}`, `reason` being the
`stale_owner` value, so the Coordinator's bridge can say in the turn that the
item is now its own. A delayed transcription completion for that same
comment keeps the flag in the takeover conversation; later replies and
other owner conversations don't inherit it. From then on every reply and
tap follows the new owner, as after any handover.

The sweep never moves an item this way when:

- an integration filed it or its feed owns it: the integration rules place
  it on the user's next reply;
- its privacy doesn't match the Coordinator's. An item from a private box's
  conversation moves only to a private Coordinator, and an ordinary item only
  to an ordinary one, as a handover requires. The item counts as private when
  the box its conversation runs on, the device that owns or filed it, or any
  agent that wrote in its thread is private; a revoked private box still
  counts, and the thread still counts when the conversation is gone;
- the old owner's box or the Coordinator's box is protected: only the user
  moves work across that line.

Such items go back to the user. At most 5 items per user are acted on per
pass, newest first, whichever way they go. Items within a day of the 14-day
limit are acted on as well, on top of those 5, so none is left behind because
its turn didn't come in time.

## Two-factor sign-in

Time-based one-time codes (RFC 6238: HMAC-SHA1, 6 digits, 30-second steps)
from an authenticator app, plus ten single-use recovery codes. Every
password sign-in for a user who has two-factor on needs a code. Tokens that
already exist, agent tokens, box pairing and Link a Device do not: a link is
approved on one of the user's own signed-in devices.

The TOTP secret is sealed at rest with the token key (`MATRON_TOKEN_KEY`,
the same AES-256-GCM key that protects stored GitHub tokens). Without the
key nobody can enrol (503 `two_factor_unavailable`) and the journal-wide
requirement is not enforced. Recovery codes (16 base32 characters, shown as
`xxxx-xxxx-xxxx-xxxx`) are stored only as SHA-256 hashes.

### Signing in

1. `POST /login {username, password, device_name}`. With a right password
   and two-factor on, the answer is **401**
   `{error:'two_factor_required', two_factor_ticket, expires_in}` instead of
   a token. (401 rather than 200 so a client that predates this step shows
   a failed sign-in.) A wrong password is still 403 `bad_credentials`.
2. `POST /login/2fa {ticket, code}` (unauthenticated). `code` is a 6-digit
   code (spaces allowed) or a recovery code (case, spaces and dashes
   ignored). → `{token, device_id, user_id, used_recovery_code,
   recovery_codes_left}`; the device gets the `device_name` from step 1.

Tickets live in memory for 5 minutes and allow 5 wrong codes (403
`{error:'bad_code', ticket_valid}`; `ticket_valid:false` once spent). An
unknown, expired or used ticket is 401 `two_factor_ticket_invalid`. Wrong
codes count toward the same per-username lockout as wrong passwords (429
`locked_out`), and a right password does not clear it — only a right code
does. The code steps share a per-IP budget of 10 requests a minute (429
`rate_limited`), separate from `/login`'s. Codes one step either side of now
are accepted; a code for a step at or before the last accepted one is
refused, so a code cannot be replayed.

### Required for everyone

`matron-admin two-factor require on`, or `PUT /2fa/policy {required:true}`
from an admin. A user without two-factor who signs in with a password then
gets 401 `{error:'two_factor_enrolment_required', two_factor_ticket,
expires_in}` and enrols before getting a token:

- `POST /login/2fa/setup {ticket}` → `{secret, otpauth_uri, issuer, account}`
- `POST /login/2fa/enable {ticket, code}` → `{token, device_id, user_id,
  recovery_codes}`

A verify ticket cannot be used on these routes, nor an enrol ticket at
`/login/2fa` (401 `two_factor_ticket_invalid`). An enrol ticket also goes
dead once the user has two-factor on (enrolled elsewhere meanwhile), so it
can never replace an active secret. Existing sessions stay
signed in. While it is required, `/2fa/disable` is 409
`two_factor_required`. For an account with an approval key both enrolment
steps are `403 {error:'approval_required'}` and write nothing: two-factor
is then set up from a signed-in device, with a signature (see *Approval
keys (step-up)* → *Account actions*).

**Exempt users.** The operator can exempt an account from the requirement
(`matron-admin user 2fa-exempt <name> on`, stored as
`users.two_factor_exempt`; there is no HTTP route to set it). While the
switch is on, an exempt user without two-factor signs in with their
password alone (200 with a token), and `/2fa/disable` is not refused for
them. The exemption waives the requirement only: an exempt user who has
two-factor on still gets 401 `two_factor_required` and needs a code. For
an exempt user, `GET /2fa` and `GET /me` report `required:false`;
`PUT /2fa/policy` always answers with the journal-wide switch.
`user 2fa-reset` leaves the exemption as it was.

### Settings (Bearer, client devices only; agents get 403)

| Route | Body | Answer |
|---|---|---|
| `GET /2fa` | — | `{enabled, enabled_at, recovery_codes_left, required, exempt, available}` (`required`: it is required for this user, so false when `exempt`; `available`: the token key is set) |
| `POST /2fa/setup` | `{password, code?}` — `code` (TOTP or recovery) only when two-factor is already on (moving to a new app) | `{secret, otpauth_uri, issuer, account}`. Starts a pending setup (15 minutes); an active secret stays in force until the new one is confirmed |
| `POST /2fa/enable` | `{code, sign_out_others?}` | `{recovery_codes, signed_out}` — the codes are shown this once. `sign_out_others:true` revokes the user's other **client** devices (never agents) and every integration of the account, and adds `integrations_revoked`. 409 `no_pending_setup`, 403 `bad_code` |
| `POST /2fa/disable` | `{password, code}` | `{ok:true}`; 409 `not_enabled` / `two_factor_required` |
| `POST /2fa/recovery-codes` | `{password, code}` | `{recovery_codes}` — a new set replaces the old |
| `PUT /2fa/policy` | `{required}` (admins only) | `{required}`; 503 when the token key is not set |

A wrong password is 401 `bad_password`, a wrong code 403 `bad_code`; both
count toward the username's lockout. Once the account has an approval key,
`setup`, `enable`, `disable` and `recovery-codes` also need `approval`, an
`account` statement over `{op:'two_factor', action}`, checked after the
password and code (see *Approval keys (step-up)* → *Account actions*).
`GET /me` carries
`two_factor: {enabled, required}`.

`otpauth_uri` is `otpauth://totp/Matron:<name>@<host>?secret=…&issuer=Matron&algorithm=SHA1&digits=6&period=30`;
the host is the request's `X-Forwarded-Host` or `Host`, without a port.

### Operator commands

- `matron-admin user 2fa-reset <name>` — the lockout escape hatch: turns
  two-factor off for a user, who then signs in with their password (and
  sets it up again at once when it is required).
- `matron-admin two-factor status` — the journal-wide switch, a count of
  users on and off, the exempt users (counted and named separately), and
  each user on or off (`, exempt` after an exempt one).
- `matron-admin user 2fa-exempt <name> on|off` — exempt one account from
  the requirement (above).
- `matron-admin two-factor require on|off`.

## Approval keys (step-up)

An approval key is a P-256 key pair held by one of the user's client
devices, its private half kept in the device's secure hardware and unlocked
by the user. For a dangerous action the device signs a short statement
naming exactly what is being approved; the journal checks the signature
before it acts and, for an ask aimed at a *protected* box, forwards the
signed statement unchanged so the box can check it against keys pinned on
the box itself. A stolen password or session token is then not enough to
approve a step-up question, release work onto a protected box, or widen
access to the account.

What a key guards, once the account has one:

- a tap on an item or follow-up question an agent marked `step_up`
  (*Step-up items and comments*);
- the user's approval of a spawn, chat invite or file transfer aimed at a
  protected box, and a client's own `start` on one (*Protected boxes*);
- account changes that widen access: password, pairing, device links, the
  Coordinator and its consent switches, two-factor, revoking another
  device, the protected flag, an admin's changes to an account, the admin
  flag and every user an admin creates (*Account actions*);
- a client lowering the mark on a step-up item (*Step-up items and
  comments*);
- adding and removing keys (*Keys and enrolment*).

What it does not cover: typed replies, chat messages, voice notes and files
(a box in *locked mode* deals with those, below); the free text that
travels with a tap; the `unlock`, `lock` and `clear_lockdown` RPCs, which
the journal forwards without checking (the bridge checks them); host-level
access (`matron-admin`, the loopback `POST /link/preapprove`); the password
reset by email. The journal's check is not the gate for a protected box:
the box's own check against its pinned keys is, and a box must never trust
the journal's word that a statement was valid. The journal's nonce gives
freshness; it checks `signed_at` only loosely (no more than a minute before
the nonce was issued, nor more than a minute ahead of its own clock, so a
skewed device clock is caught here rather than at the box); a box checks it
against its own window.

**An account with no active approval key behaves exactly as before.**
Every guard below lets the request through unsigned; an `approval` sent
anyway is ignored (not verified, stored or forwarded, and no nonce is
touched); a write that asks for `step_up` is stored as an ordinary item or
comment and its reply adds `step_up_ignored: true`. The `protected` flag is
the one thing that has effects without a key (see *Protected boxes*). An
account has a key while at least one of its keys is not revoked, whether or
not that key is attached to a device.

**Enabled.** Approval keys need the journal's public URL
(`MATRON_PUBLIC_URL`). A statement names the journal by that URL's host,
lowercased, with the port when it has one and the scheme's default port
dropped (`journal.example`, `journal.example:8443`;
`https://journal.example:443/` is `journal.example`). `GET /approval-keys`
gives that host as `journal`, so an app need not derive it. Without a public
URL, `GET /approval-keys` says `enabled: false, journal: null` and the
nonce, enrolment, approve and attach routes answer
`409 {error:'approval_keys_disabled'}`. Revoking a key with the password and
a code still works, as does revoking another device with them (*Device
revocation*), so an account is never stuck with keys it cannot use. An
account that already has keys when the URL is taken away fails closed,
never through unsigned: a guarded request with no `approval` is
`403 approval_required`, one with an `approval` is `400 approval_invalid` /
`mismatch`, and since a client cannot get a nonce
(`409 approval_keys_disabled`) no signed request can pass until the URL is
back.

### Encodings

| What | Encoding |
|---|---|
| Algorithm | ES256: ECDSA on P-256 with SHA-256. Keys carry `alg: "ES256"` |
| `public_key` | base64url without padding of the 65-byte uncompressed point `0x04 ‖ X ‖ Y`. The point must be on the curve; anything else is `400 {error:'bad_public_key'}`. The journal stores and returns it re-encoded as unpadded base64url |
| `key_id` | lowercase hex SHA-256 of those 65 bytes (64 characters). Its first 8 characters are the short fingerprint the journal's notices show; apps show it on both devices during enrolment so the user can compare |
| `signature` | base64url without padding of the ASN.1 DER ECDSA signature (`SEQUENCE {r, s}`, the X9.62 form), never the 64-byte raw `r ‖ s` |
| signed bytes | the UTF-8 bytes of the statement string |
| `approval` | `{"statement": "<canonical statement string>", "signature": "<base64url DER>"}`: exactly these two keys, both strings. Any other shape is `approval_invalid` / `bad_statement` |

**Canonical JSON.** The statement is a JSON object serialised by RFC 8785
(JCS): no whitespace, object keys sorted by UTF-16 code units, strings and
numbers written exactly as ECMAScript's `JSON.stringify` writes them. A
statement holds only strings, integers and (in `item.reply_to`) `null`; a
string with a lone surrogate or a Unicode noncharacter is refused. The
journal parses the string it receives and refuses it (`bad_statement`)
unless serialising the parsed object again gives back the very same
string, so a client sends the canonical string it signed, as a string. That
string is the statement from then on: the journal checks the signature over
it, stores it and forwards it byte for byte, and nothing re-serialises it.
A verifier verifies over the string as received.

**Nonce.** `POST /approvals/nonce` gives `{nonce, expires_at}`: 32 random
bytes as base64url (43 characters), issued to the calling device for this
user, good for one statement for five minutes (`expires_at`, ms). It is
spent as the very last step of a check that has otherwise passed, inside
the transaction of the write it guards: a refused request, or one whose
write then fails (a 404, a 409, a lost race), leaves it unspent, and the
same statement can be sent again. Only the device it was issued to can
spend it. Expired nonces are swept when the next one is issued.

**Subject.** A flat JSON object of at most 12 keys; every key at most 200
characters, every value a string of at most 200 characters (empty
allowed; lengths count UTF-16 code units). Numbers and booleans are written as strings (`"on": "true"`,
`"device": "12"`, `"size": "2048"`). Subjects the journal builds follow one
more rule: a value that can be long (a box name, a working directory, a
code, a conversation id) is, when it is over 200 characters, replaced by
the lowercase hex SHA-256 of its UTF-8 bytes under the key `<name>_sha256`.
A 300-character workdir is signed as `workdir_sha256`, never as a shortened
`workdir`. Free texts are always hashed, whatever their length:
`task_sha256`, `message_sha256`, `prompt_sha256`, `email_sha256`. Where
the journal publishes a subject (a step-up item or comment, a consent
item), a client signs that object exactly as published and does not
rebuild it from display names; for an account action it builds the subject
from *Account actions* and the values it is about to send.

### The statement

```json
{
  "v": 1,
  "type": "item_tap",
  "journal": "journal.example",
  "user": "alice",
  "key_id": "7734f909e9f544078132cf4d9007db7ffc0b4a36a266f3e0488477995ee3552f",
  "nonce": "q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJq8k",
  "signed_at": 1790000000000,
  "subject": { "box": "box-a" },
  "item": { "id": "it_abc123", "num": 7, "reply_to": null },
  "action": "Approve",
  "prompt_digest": "ed21b0d465a1c26c16a5800898c5e792473adf2eb04fd99cdbe015cd80200702"
}
```

(Spaced and ordered for reading; what is signed and sent is the canonical
string, below.)

| Field | Type | Meaning |
|---|---|---|
| `v` | `1` | Format version. Anything else is `bad_statement` |
| `type` | `"item_tap"` \| `"consent"` \| `"account"` | What is approved: a button on an item, an ask aimed at a protected box, an account action |
| `journal` | non-empty string | The journal's host (see *Enabled*) |
| `user` | non-empty string | The account's name, as signed in with (`users.name`) |
| `key_id` | non-empty string | The signing key |
| `nonce` | non-empty string | From `POST /approvals/nonce`, issued to the signing device |
| `signed_at` | safe integer, ms | When the device signed, by its clock. The journal refuses it (`mismatch`) when it is more than 60 seconds before the nonce was issued or more than 60 seconds ahead of the journal's clock (*Checking an approval*); a box checks it against its own window |
| `subject` | flat object | What the action is about (above). Required on every type; may be `{}` |
| `item` | `{id, num, reply_to}` | `item_tap` only, exactly these three keys: the item's `it_…` id (string), its `#num` (integer), and the id of the comment whose button was tapped, or `null` for the item's own buttons |
| `action` | non-empty string | `item_tap` only: the button label, as the tap sends it |
| `prompt_digest` | string | `item_tap` only: the hash of the question's words (below) |

`consent` and `account` statements carry exactly the eight common fields
(`v`, `type`, `journal`, `user`, `key_id`, `nonce`, `signed_at`,
`subject`); `item_tap` carries those and the three tap fields. A missing
field, an extra key or a tap field on another type is `bad_statement`.

**`prompt_digest`** is the lowercase hex SHA-256 of the UTF-8 bytes of the
canonical JSON of the words the user was shown:

- a tap on the item's own buttons (`reply_to: null`): `{"body": <item
  body>, "title": <item title>}`;
- a tap on a follow-up question's buttons (`reply_to: <comment id>`),
  including the journal's own "Hand this item over?" question:
  `{"body": <that comment's body>}`.

Both texts are the **stored** text (an empty body is `""`), read when the
tap is checked, so an edit to the title or body between the user reading it
and tapping is a `mismatch`: re-read and sign again. An app that does not
send `X-Matron-Item-Inline: attachments` on its `/items` requests is shown
bodies with every inline attachment ref rewritten to its caption (see
*Items*), and a digest over that text will not match: a signing client
sends the header and hashes the bodies exactly as returned. Only the
title and body count: the buttons on offer, the item's `labels`, its
attachments and anything else on the item are not covered.

**Worked examples.** `test/fixtures/approval-vectors.json` holds a throwaway
test key (`key_id 7734f909…3552f`, its private key included, for tests
only), one signed statement of each type and a tap on a follow-up
question's button (`item_tap_reply`). Their subjects are ones the journal
really builds: the `consent` statement's is a spawn's subject exactly as
*Protected boxes* builds it (`consent_ask_example` holds the ask:
`sp_1` onto `box-a`, workdir `/home/alice/project`, task
`Run the test suite and report.`), and the `account` statement's is
`{op:'link_device', code:'BCDF2345'}`. The digest example:

```
{"body":"Roll out the new build?","title":"Deploy box-a"}
→ ed21b0d465a1c26c16a5800898c5e792473adf2eb04fd99cdbe015cd80200702
```

and the `item_tap` statement as signed (one line, no spaces):

```
{"action":"Approve","item":{"id":"it_abc123","num":7,"reply_to":null},"journal":"journal.example","key_id":"7734f909e9f544078132cf4d9007db7ffc0b4a36a266f3e0488477995ee3552f","nonce":"q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJq8k","prompt_digest":"ed21b0d465a1c26c16a5800898c5e792473adf2eb04fd99cdbe015cd80200702","signed_at":1790000000000,"subject":{"box":"box-a"},"type":"item_tap","user":"alice","v":1}
```

with the signature
`MEQCIFaRPTnhu8ClJxt8R8usnO-gMazAXPMSi8pFMtB8ZMyJAiAQzhUFk2wAweZI6owHu6evq2YY29kgFOrc_olu0Wsguw`.
A follow-up comment whose body is `Rotate the staging credentials?` has
`prompt_digest` `b433cef943063e09fe67140575a6012897118d3306f202abfd28c800a24b2b37`
(the hash of `{"body":"Rotate the staging credentials?"}`). The fixture's
follow-up tap answers the comment `cm_def456` on item `#7`, whose body is
`Also restart the service?`, with `Yes`:

```
{"action":"Yes","item":{"id":"it_abc123","num":7,"reply_to":"cm_def456"},"journal":"journal.example","key_id":"7734f909e9f544078132cf4d9007db7ffc0b4a36a266f3e0488477995ee3552f","nonce":"q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJq8k","prompt_digest":"3b4138bc5f9e4d49f9eb9ca5640a6dd12589651e605f13d7086e42a8509819ef","signed_at":1790000000000,"subject":{"box":"box-a"},"type":"item_tap","user":"alice","v":1}
```

### Keys and enrolment

| Route | Who | Body | Answer |
|---|---|---|---|
| `GET /approval-keys` | any token | — | `{enabled, journal, keys:[key…], requests:[request…]}` |
| `POST /approvals/nonce` | client | — | `{nonce, expires_at}` |
| `POST /approval-keys` | client | `{public_key, name, password, code}` | `{key}` |
| `POST /approval-keys/requests` | client | `{public_key, name}` | `{id}` |
| `POST /approval-keys/requests/:id/approve` | client, holding an enrolled key | `{approval}`: `account`, `{op:'enrol_key', key_id:<the requested key's id>}` | `{key}` |
| `POST /approval-keys/:key_id/revoke` | client | `{approval}`: `account`, `{op:'revoke_key', key_id}`; or `{password, code}` | `{key}`, `revoked_at` set |
| `POST /approval-keys/attach` | client, holding the key | `{approval}`: `account`, `{op:'attach_key', key_id:<the signing key's own id>}` | `{key}` |

An agent token may read `GET /approval-keys` (a box may show the account's
keys, but verifies against the keys pinned on it, never these); every other
request from an agent on these paths, any method other than that `GET`
(`GET /approvals/nonce` included), is `403 {error:'forbidden'}`. For a
client token, any method other than the ones listed is `404`. `journal` is
the host statements must name (*Enabled*), `null` while approval keys are
off.

`GET /approval-keys` answers a client with every key, each with its
`kind`, a `device` on each request and `kinds`; it answers an agent with
`enclave` keys only and none of those additions (*Key kinds*). An
integration token cannot read it at all (`403 integration_route_forbidden`,
see `docs/integration-identities.md`).

A key: `{key_id, public_key, alg, name, device_id, enrolled_via,
created_at, revoked_at}`. `device_id` is the client device that may sign
with it, `null` while it is attached to none; `enrolled_via` is
`'password'` (password and code) or `'device'` (approved by an enrolled
key); `revoked_at` is `null` while it is live. `keys` lists every key of
the account, revoked ones included, oldest first. A request:
`{id, key_id, name, created_at}`; `requests` lists only the ones under ten
minutes old. `name` (both) is a label for the apps, sanitised like other
peer text and 1–40 characters after that (`400 {error:'bad_request'}`
otherwise). A `public_key` already enrolled on any account, revoked keys
included, is `409 {error:'key_exists'}`: the same answer whichever account
has it, and on `POST /approval-keys` only once the password and code have
passed, so a caller learns nothing about a key before that. A revoked key
can never be enrolled again, on any account: an app whose key was revoked
creates a new key.

**`POST /approval-keys {public_key, name, password, code}`** enrols the
calling device's key with the password and a two-factor code: the first
key on an account, and the way back when no enrolled device is left (it
works while the account has keys too). Two-factor must be on and `code`
must be a TOTP code. In order: `409 approval_keys_disabled`; `400
bad_public_key`; `400 bad_request` (name);
`403 {error:'full_tier_from_browser'}` for a device whose `platform` is
`web` (both routes that enrol an enclave key refuse a browser session, this
one before the password is looked at); `429 enrolment_locked` (below);
`409 {error:'two_factor_required'}` when two-factor is off;
`400 {error:'totp_required'}` for a recovery code (refused before it could
be spent, and before the password is checked); then the password and code
exactly as the two-factor settings check them (`429 locked_out`,
`400 bad_request`, `401 bad_password`, `403 bad_code`,
`503 two_factor_unavailable`); then `409 key_exists`; and
`401 {error:'unauthenticated'}` if the calling device was signed out while
the password was being checked. The key is attached to the calling device,
`enrolled_via: 'password'`.

**Second and later devices.** The new device, signed in, posts its key to
`POST /approval-keys/requests {public_key, name}` and gets `{id}`
(`kr_` and 24 hex digits). A device whose `platform` is `web` is refused,
`403 {error:'full_tier_from_browser'}`, after the key and name checks, as
on `POST /approval-keys`: a key made in a browser is not in secure
hardware, so a device that says it is a browser never holds an enclave key
(*Key kinds*). The request is live for ten minutes and is
listed in `GET /approval-keys` with the new key's `key_id`. On a device
that already has a key, the user compares that fingerprint with the one the
new device shows and signs `{op:'enrol_key', key_id}` for it;
`POST /approval-keys/requests/:id/approve {approval}` then adds the key,
attached to the **requesting** device, `enrolled_via: 'device'`, and
deletes the request, in one transaction. `404 not_found` for an unknown,
expired or other user's request; `409 key_exists`; then the approval check
(*Checking an approval*). The new device learns of it from
`GET /approval-keys` or the notice.

**Revoke.** `POST /approval-keys/:key_id/revoke`, `:key_id` 64 lowercase
hex digits. The body is read first (one that is not a JSON object is
`400 bad_request`); then a key that is not a live key of the caller's
account is `404 not_found`, before anything else. With an `approval` in the
body: the signed path,
`{op:'revoke_key', key_id}`, signed by a key attached to the calling device
(a key may revoke itself); check and revoke are one transaction. With no
`approval` but a `password` or `code`: the password-and-code path, exactly
as enrolment's (two-factor on, a TOTP code, the same errors and the same
lock), and `401 {error:'unauthenticated'}`, nothing revoked, if the calling
device was signed out while the password was being checked. With neither: `403 approval_required`. Revoking the account's last
live key puts it back to "no key".

**Attach.** A key belongs to the account, not to a sign-in. When a device
signs out by itself, is signed out by a password change or reset, or is
signed out by the lockdown below, its row goes but its key stays enrolled,
attached to no device; when a client token idles out, the key stays on the
old, dead device row. After signing in again the app proves it still holds
the key: it fetches a nonce on the new sign-in, signs
`{op:'attach_key', key_id:<its own key_id>}` with that key and posts it to
`POST /approval-keys/attach`. The subject must name the signing key (only a
key can attach itself); the key may be attached to another device or to
none (the `wrong_device` check is skipped here, and only here); it must
not be revoked (`revoked_key`) and must be the account's (`unknown_key`).
The key moves to the calling device, and the notice
`Approval key attached: <name> <first 8 of key_id>` is filed (once per key
and device). An app may attach only at the first approval after a sign-in,
days later, so the notice's body says when the calling device signed in.

**Attach before signing anything else.** Until the attach, the key is not
on the calling device, so any other statement it signs is refused
`wrong_device`, a reason that counts towards a sign-out (two within ten
minutes sign the device out, *Lockdown*). An app checks `device_id` for
its key in `GET /approval-keys` after every sign-in, and attaches first
when it is not the calling device's id.

**Notices.** Each of these files a notice item (*Notice items*) in the
user's People conversation, awaiting the user, pushed to every device that
takes pushes:

| When | Title |
|---|---|
| a key is enrolled, either way | `Approval key added: <name> <first 8 of key_id>` |
| a key is attached to the calling device | `Approval key attached: <name> <first 8 of key_id>` |
| a key is revoked: signed, by password, with the device it was on, or from the host | `Approval key removed: <name> <first 8 of key_id>` |
| a device is signed out for invalid approvals (*Lockdown*) | `Signed out <device name>: invalid approval signatures` |
| the password-and-code path locks | `Approval key enrolment locked until YYYY-MM-DD HH:MM UTC` |

The added notice says the key can now approve dangerous actions and to
remove it and change the password if that was not the user. Adding the
account's first key or removing its last also restamps open consent items,
each with an `updated` marker (*Protected boxes*). `matron-admin device
revoke` and `matron-admin approval-key revoke` file the removed notice (and
restamp) too, but cannot push it or announce it live (the CLI has no
connection to the running journal): the apps see it on their next read.

**From the host.** A key outlives its device's sign-in (a reset, a password
change, a lockdown or a sign-out leaves it attached to no device), and once
the authenticator is lost too nothing in the apps can remove it. The
operator can:

- `matron-admin approval-key list <username>`: one line per key,
  `<key_id> name=<name> device=<id|none> via=<password|device>
  created=<ISO time> active|revoked=<ISO time>`;
- `matron-admin approval-key revoke <username> <key_id|--all>`: revokes
  that live key, or every live key of the account, each with the removed
  notice. An unknown, revoked or other account's key is an error.

**The enrolment lock.** A wrong password (`401 bad_password`) or wrong code
(`403 bad_code`) on `POST /approval-keys`, on the password revoke of a key,
or on the password revoke of another device (*Device revocation*) counts
against the account; three within an hour lock all three for the
account. A malformed request, a recovery code (`totp_required`),
`two_factor_required`, `locked_out` and a 503 do not count. While locked
both answer `429 {error:'enrolment_locked', retry_at:<ms>}` with a
`Retry-After` header in seconds, before two-factor, the password or the
code is looked at (on enrolment, after the key and name checks; on a key
revoke, after the key lookup; on a device revoke, after the device
lookup). A lock lasts 1 hour, then 6
hours, then 24 hours for the third and every later one; the level goes back
to 1 once the previous lock ended seven days ago or more, and failures from
before the last lock ended never count towards the next. Each lock files
the notice above. The lock is kept in the database, so a restart does not
clear it. Approving a new key from an enrolled device, and a signed revoke,
work as usual while it lasts. Attempts for one account are taken one at a
time, start to finish (the same queue `POST /password` uses), so requests
sent together cannot each get a guess in before the lock. Wrong passwords
and codes also count towards the username's sign-in lockout, as everywhere.
Anyone holding one of the account's client tokens can send three wrong
codes and so re-arm the lock, keeping the password-and-code path shut;
adding a key approved from a device that has one, and every signed revoke,
are unaffected, and the host's commands always work.

### Key kinds

Every key has a `kind`. An **`enclave`** key is the kind described so far:
held in an app's secure hardware, the root of trust for the account. A
**`passkey`** is a browser's WebAuthn credential (ES256), a lower kind that
can exist only because an enclave key approved it. Its job is small:
signing the step-up taps the journal itself checks, from the browser. It
cannot approve a key, a consent ask or an account change, and no box
verifies one. A passkey tap also proves less than an app's: the browser
confirms that a person was present and verified, not what they were shown.

Passkeys are off until the operator names the web origins they may be made
for: `MATRON_WEB_ORIGINS`, exact origins (`https://chat.example`, or
`http://localhost:5173` for development) separated by commas or spaces. An
entry that is not exactly an origin is ignored with a warning. With none,
no passkey can be enrolled and `kinds` lists only `enclave`.

- **Only an enclave key turns the guards on.** "The account has a key"
  means a live enclave key, everywhere in this section. A passkey never
  counts, so an account cannot end up guarded by passkeys alone.
- **What a passkey may sign** is a short list; everything else is refused
  `403 {error:'key_kind_not_allowed'}`, a policy refusal that is not
  recorded, never counted towards a sign-out, and leaves the nonce unspent:

  | Statement | A passkey may sign it |
  |---|---|
  | `item_tap` on a step-up item or follow-up question | yes, unless the item's box is protected or reports locked mode and has no live connection announcing `approval_kinds` with `passkey` (`detail: 'box_lacks_passkey_support'`: that box's own gate has to verify it, see *Passkeys: on a box*), or the subject's `op` is `view_secret` (only the box verifies that tap) |
  | `account`, `{op:'attach_key', key_id:<itself>}` | yes, as proof it is present (*Passkeys: attach*) |
  | `account`, `{op:'revoke_key', key_id}` | only when `key_id` is a passkey, itself included |
  | every other `account` statement (`enrol_key`, `confirm_key`, device links, password, two-factor, the protected flag, …) | no |
  | `consent` | no |
- **`approval_key_id` is only ever an enclave key's** (*Locked boxes*).
- **`GET /approval-keys` depends on who asks.** A client gets every key.
  Each has `kind`; a passkey also has `credential_id` (not a secret: a browser that did not
  make the passkey, such as one a synced passkey reached later, needs it to
  ask for an assertion), `rp_id` and `origin` (the
  relying-party id and exact web origin it was made for), `synced` (the
  credential can be backed up to a cloud account), `backed_up` (the journal
  has seen it say it is) and `suspended_at` (ms, or `null`). The account's
  last live enclave key has `revokes_passkeys`, the `key_id`s of the
  passkeys that would be removed with it. Each request has `kind`,
  `device: {id, name, platform, signed_in_at}` (the asking device as the
  journal knows it, so the person approving can tell their own new sign-in
  from one they do not recognise) and `subject`, the exact subject to sign
  to approve it; a passkey request also has `rp_id`, `origin` and `synced`.
  The answer has `attach_requests` (*Passkeys: attach*) and `kinds`, the
  kinds this journal can enrol: an app offers to make a passkey only when
  `"passkey"` is listed. Anyone else (an agent, or any kind of device added
  later) gets enclave keys and enclave requests only, with exactly the
  fields they had before kinds, and neither `attach_requests` nor `kinds`.
  A box that builds a verifier from this list is therefore never handed a
  key whose signatures it cannot check; a box learns passkeys only from
  keys pinned on the box itself.
- **Platform.** The journal knows each client device's `platform` from its
  sign-in (`POST /login`). A `web` device can neither enrol an enclave key
  with the password and a code nor ask an enrolled device to approve one
  (*Keys and enrolment*): both answer `403 full_tier_from_browser`.

**Stored approvals and agents.** A signed tap is stored with its approval
(*Step-up items and comments*), and its `item` marker says `signed: true`
and names the `key_id` (*Marker event*). A box checks that signature
itself and counts one it cannot verify as forged (*Lockdown after invalid
approvals*); a verifier that predates passkeys cannot verify a passkey's,
which is over other bytes. So an approval signed by anything but an enclave
key is shown to an agent device only while that device has a live socket
whose `hello` announced the key's kind in `approval_kinds`, and every one
of its live sockets did. To every other agent device, and to any reader
that is neither one of the owner's clients nor an agent, the comment is
presented with `approval: null` and its marker with no `signed` and no
`key_id`: the tap reads as unsigned, which a locked box refuses without
counting, never as forged. This holds on every path: item reads (by id or
number, and write replies), search, live markers, markers replayed on
`hello` and history over HTTP. It is decided when the comment is
presented, from what the device announces at that moment: a tap stored
while a box could check it reads as unsigned once that box reconnects
without the field. The owner's clients always get the approval as stored,
and an enclave key's approval is never withheld from anyone who could read
it before.

**`journal_verified`.** A box that is not shown a passkey's approval would
otherwise never learn that the tap was signed at all. So when the journal
withholds one from an agent device, it adds `journal_verified: "passkey"`
to that comment and to its marker's comment, if all of these hold as the
comment is presented: the key is a passkey that is neither revoked nor
suspended now; the reader is an agent device of the key's own account; and
that device is neither protected nor in locked mode (such a box acts only
on a signature it checks itself). It means "the journal checked this tap's
passkey signature when it stored it": the journal's word, not a signature.
A bridge words it as that, never as a signed tap, and a bridge with pinned
keys ignores it. It is never `signed`, so software that predates it reads
an unsigned tap, as before. Only the journal sets it: the field is not
stored, a write that carries it has it ignored, and it is never given to a
client, an integration, or any reader that is not an
agent device.

**Passkeys: enrolment.** The browser makes an ES256 credential
(`pubKeyCredParams: [{alg: -7}]`, user verification required, attestation
`none`) whose relying-party id is the exact host of the page, converts its
public key to the usual 65-byte point, and posts
`POST /approval-keys/requests {public_key, name, kind:'passkey',
credential_id, rp_id, origin, synced}`: `credential_id` unpadded base64url
(at most 1023 bytes), `origin` the page's origin, `synced` the
credential's backup-eligible flag when it was made. In order:
`409 approval_keys_disabled`; `400 bad_public_key`; `400 bad_request` (the
name, a `kind` that is neither); `403 {error:'passkey_needs_browser'}`
unless the calling device's `platform` is `web` (a device that said it is
an app, or said nothing, never holds a passkey, as a browser never holds an
enclave key); `409 {error:'passkeys_disabled'}` when no web origin is
configured; `400 bad_request` (a field missing or malformed;
`detail: 'rp_id'` when `rp_id` is not exactly the origin's host, so a
parent domain is refused); `403 {error:'origin_not_allowed'}` for an
origin that is not configured; `409 {error:'native_key_required'}` when
the account has no live enclave key; `409 key_exists` for a key or a
credential id ever enrolled on any account. The request is then listed for
the account's apps like any other. An enclave key approves it on
`POST /approval-keys/requests/:id/approve` by signing the request's
`subject`:

```json
{"op":"enrol_key","key_id":"<64 hex>","kind":"passkey","rp_id":"chat.example",
 "origin":"https://chat.example","credential_id_sha256":"<64 hex>","name":"Work laptop",
 "synced":"false"}
```

`synced` is `"true"` or `"false"`, the request's value, so an approval of a
device-only passkey cannot enrol one that can be backed up (and the first
assertion's flags must agree with it). An app that predates passkeys signs
`{op, key_id}` and is answered
`mismatch`, which is not counted: it must be updated to approve one. The
passkey is enrolled attached to the device that asked, `enrolled_via:
'device'`. `POST /approval-keys` (password and code) never makes a passkey.

**Passkeys: the approval.** A passkey's `approval` has a third member:
`{"statement", "signature", "webauthn": {"authenticator_data",
"client_data_json"}}`, both unpadded base64url. Which shape is right goes
by the kind of the key the statement names: an enclave key's approval with
a `webauthn` member, a passkey's without a well-formed one, and any other
member on either, are `bad_statement`. A tap's stored `approval` keeps all
three. The checks of *Checking an approval* run in their order, with these
differences for a passkey:

- after `revoked_key`: a suspended passkey is `403 {error:'key_suspended'}`,
  not recorded or counted;
- in place of the signature check: the assertion (below). A failure is
  `approval_invalid` with `reason: 'webauthn'` and a `detail` (`rp_id`,
  `flags`, `backup_eligible`, `client_data`, `type`, `origin`,
  `cross_origin`, `challenge`), or `reason: 'signature'`. Both count
  towards a sign-out, like a bad signature;
- then the policy table above (`key_kind_not_allowed`);
- then the nonce is looked at without being spent: one that is unknown,
  expired, another device's or already spent is `nonce` here, before the
  counter, so the same assertion sent twice (a retry after a lost answer)
  is never taken for a copied authenticator;
- then the signature counter: stored 0 and asserted 0 passes and stores
  nothing; a higher counter is stored once the nonce is spent; a stored
  non-zero counter that is not exceeded suspends the passkey
  (*Passkeys: suspension*) and the request is `403 key_suspended`;
- last, as always, the nonce.

An assertion whose backup-state flag is set, on a passkey not yet known to
be backed up, passes; the key is recorded as `backed_up` and the notice
`Passkey now backed up: <name> <first 8 of key_id>` is filed, once.

**Passkeys: suspension.** A passkey whose counter did not go up may have
been copied. It is suspended at once (the suspension is kept even though
the request it came with is refused and rolled back): `suspended_at` is
set, the asserted counter is kept aside, the notice `Passkey suspended:
<name> <first 8 of key_id>` is filed and pushed, and every statement it
signs is `key_suspended` from then on. Only an enclave key ends it:
`POST /approval-keys/:key_id/confirm {approval}`, an `account` statement
`{op:'confirm_key', key_id}`, clears the suspension and takes the asserted
counter as the stored one (`404` for a key that is not a live passkey of
the account, `409 conflict` when it is not suspended, `403
approval_required` with no approval: the password and a code do not lift
it); or the passkey is revoked.

**Passkeys: attach.** A passkey's signature proves the authenticator is
present and nothing about what the person saw, so it does not move a
passkey by itself. After a new sign-in the browser posts the passkey's own
`attach_key` statement to `POST /approval-keys/attach` as an enclave key
would (`403 passkey_needs_browser` from a device whose `platform` is not
`web`). When the passkey is already on the calling device the answer is
`200 {key}`, and nothing is filed. Otherwise the journal answers `202 {key, attach_request:
{id}}` (`ar_` and 24 hex digits), files the notice `Approve passkey on
<device>: <name> <first 8 of key_id>` (one for each request), and lists the request for the
account's apps in `attach_requests`: `{id, key_id, name, origin,
created_at, device: {id, name, platform, signed_in_at}, subject}`, live
for ten minutes, one per passkey and device. An enclave key approves it on
`POST /approval-keys/attach-requests/:id/approve {approval}` by signing
that `subject`, `{op:'attach_key', key_id, device:"<device id>"}`; the
passkey then moves to that device (`404` once the request, the passkey or
the device is gone). Until then the passkey signs nothing from the new
sign-in (`wrong_device`, which counts: a web client attaches before it
signs anything else). There is no exception for a browser that held the
passkey before.

**Passkeys: revoking.** Either path of `POST /approval-keys/:key_id/revoke`
removes a passkey. Signed, an enclave key removes any key; a passkey
removes itself and other passkeys, never an enclave key. Passkeys exist
because an enclave key vouched for them: when a revoke (signed, by
password, with the device the key was on, or from the host) removes the
account's last live enclave key, every live passkey is revoked in the same
write. The answer then has `revoked_passkeys` (their `key_id`s), and the
notice names them. A revoked passkey's key and credential id can never be
enrolled again.

**Passkeys and the panic lock.** Only a device holding an enclave key is
frozen by a panic lock (*Panic lock*). A browser whose only key is a
passkey is signed out with the other clients; its passkey stays enrolled,
attached to no device.

**Passkey assertions.** A passkey does not sign the statement's bytes. The
browser is given the 32-byte SHA-256 of the canonical statement string as
the WebAuthn challenge, and the authenticator signs `authenticator_data ‖
SHA-256(client_data_json)`; the signature has the same DER encoding. A
verifier checks, in this order, each against what was stored for the key
when it was enrolled:

1. `authenticator_data` is at least 37 bytes and its first 32 are
   SHA-256 of the key's `rp_id`;
2. the UP and UV flags are both set;
3. the BE flag equals the stored value (backup eligibility is fixed for a
   credential's life), and BS is not set without BE. BS may change: a
   passkey that is backed up later still verifies, and is then recorded as
   synced;
4. `client_data_json` is a JSON object with `type` `"webauthn.get"` and
   `origin` equal to the key's stored origin;
5. `crossOrigin` is absent or exactly `false` (browsers write `false`
   into every assertion the page makes itself; `true`, `null` or any other
   value is refused), and there is no `topOrigin` member;
6. `challenge` is the unpadded base64url of SHA-256 of the statement string;
7. the signature verifies under the key.

Every one of these is structural: an honest browser cannot fail it. The
signature counter is read last and is a hint, never the replay defence
(the nonce is): a stored 0 with an asserted 0 means the authenticator
keeps no counter, as synced passkeys do; a stored non-zero counter that
does not go up means the credential may have been copied.
`test/fixtures/approval-vectors.json` has a `passkey` section made with the
same throwaway key: an assertion for each statement a passkey is meant to
sign, one for each failure above, the counter cases, a passkey backed up
after enrolment, and `old_verifier`, an assertion as software that predates
passkeys reads it: a box's approval gate, which takes only exactly
`{statement, signature}`, refuses it as `bad_statement`, and the reference
verifier (`tools/approval-verify.mjs`) called without `passkeys: true`,
which ignores the extra member, as `signature` when the key sits in
`keys`. Both count as forged, which is why the rule above exists.
`tools/passkey-vectors.mjs` writes the section.

### Checking an approval

Every guarded route takes the approval as `approval` in its JSON body (the
direct `start` RPC as `params.approval`). For an account with no active key
the route behaves as before. Otherwise the checks run in this order, the
first failure being the answer:

| Answer | When | Counts towards a sign-out |
|---|---|---|
| `403 {error:'approval_required'}` | no `approval`, or `null` | never recorded |
| `400 {error:'approval_invalid', reason:'bad_statement'}` | `approval` is not exactly `{statement, signature}` (two strings), or `statement` is not the canonical string of a well-formed statement | yes |
| `… reason:'mismatch'` | `journal` is not this journal's host (or the journal has no public URL), or `user` is not the account's name | no |
| `… reason:'unknown_key'` | `key_id` is not one of this account's keys | yes |
| `… reason:'revoked_key'` | the key has been revoked | no |
| `403 {error:'key_kind_not_allowed'}` | the key is a passkey (*Key kinds*) | never recorded |
| `400 … reason:'wrong_device'` | the key is not attached to the calling device (not checked on *attach*) | yes |
| `… reason:'mismatch'` | `type`, `subject` (the same keys and values, no more, no fewer) or, for a tap, `item`, `action` or `prompt_digest` differ from what this request needs | no |
| `… reason:'mismatch'` | `signed_at` is more than 60 seconds before the nonce was issued, or more than 60 seconds ahead of the journal's clock (a device whose clock is wrong; a box would refuse it as stale) | no |
| `… reason:'signature'` | the signature does not verify under the key | yes |
| `… reason:'nonce'` | the nonce is unknown, over five minutes old, issued to another device, or already spent | no |

Only when all of these pass is the nonce spent, together with the guarded
write. A refusal writes nothing and leaves the nonce for another try. Every
`approval_invalid` sent from an account with a key is recorded against the
calling client device with its reason (kept seven days); the ones marked
"yes" count towards *Lockdown after invalid approvals*. `mismatch`,
`nonce` and `revoked_key` can come from an honest app (an agent edited the
question while the user was signing, a slow network, a key revoked from
another device meanwhile); the others only from a forged or broken request.
An honest client that gets `mismatch` re-reads (and checks its clock) and
signs again with a new nonce; on `nonce` it fetches a new one and signs
again.

**Retries.** Only a tap has an idempotent replay (*Step-up items and
comments*). A consent answer sent again after its answer was lost finds the
ask no longer waiting: `409` before the signature is looked at, nothing
spent or recorded; the app reads the ask's state (the consent item, the
card's outcome) to learn what happened. An account action sent again with
the same statement is `nonce` (not counted), and the first request's write
may already have happened: the app re-reads what it changed (the device
list, the Coordinator, two-factor, the key list) before signing anew.

Where a route also makes its own checks, the order is: the request's shape
(400s); the checks it made before approval keys (a password, a code, a
lockout); the approval; then the write's own refusals (404, 409), which
still leave the nonce unspent. The exceptions are noted with each route;
among them, these answer before the signature is looked at: the protected
toggle's `404` for anything but one of the caller's own boxes, a device
revoke's `404` for a device not the caller's, the admin routes' `403
forbidden` (no longer an admin) and `404` (no such user), a step-up patch's
`403 forbidden` for an agent and `400 invalid_subject` for a client, and a
consent answer's `409`.

### Step-up items and comments

Items and comments carry two more fields, and a comment a third:

- `step_up` (boolean, always present): a tap on this item's buttons, or on
  this comment's buttons, needs a signature;
- `subject` (object or `null`): the flat subject the user is shown with
  the question and signs over, `null` when none was given;
- `approval` (comments only, `{statement, signature}` or `null`): the
  signed approval a tap comment was accepted with, exactly as the client
  sent it. Only the owner's own reads carry it (client or agent tokens of
  the account, on `GET /items/:id` and in write replies).

All three are the owner's: another person's view of the item and its
comments (*Shared visibility*, a granted mission) shows `step_up: false`,
`subject: null` and `approval: null` (that person cannot tap the buttons
anyway), and copies to another journal carry none of the three fields.

**Setting them.** `POST /items` and `PATCH /items/:id` take
`step_up?: boolean` and `subject?: object`, from whoever may create or
patch the item: the user's clients and the user's agents. Raising the mark
is open to all of them; lowering it, or changing the subject, on a step-up
item is not (*Lowering the mark*, below). An **agent's**
`POST /items/:id/comments` with `actions` may add `step_up: true` and a
`subject`, marking that follow-up question's buttons. Errors, all 400:

- `step_up` not a boolean: `bad_request`;
- a `subject` that is not a valid subject (above): `invalid_subject`;
- a `subject` without `step_up: true` on a create or comment, a `subject`
  on a patch when neither the patch nor the stored item is step-up, or a
  `subject` with `step_up: false`: `invalid_subject`;
- `step_up: true` on a notice: `invalid_actions` (a notice's one button
  is the user's acknowledgement, nothing to sign);
- `step_up: true` on a comment without a non-empty `actions`:
  `invalid_actions` (and a client's comment cannot carry `actions`).

`step_up` without a `subject` is allowed (the subject signed is then
`{}`); `PATCH {step_up:false}` clears `subject`. For an owner with no active
key a `step_up: true` is dropped, the item or comment is stored as an
ordinary one, and the reply (201, or 200 for a patch) adds
`step_up_ignored: true`; a patch whose only field was `step_up: true`
answers `200 {item, step_up_ignored: true}` with the item unchanged. An
item marked while the account had a key stays marked when the last key is
revoked, but then its taps need no signature.

**Lowering the mark.** On a step-up item of an account with an active key,
a `PATCH /items/:id` that lowers the mark (`step_up: false`) or sends a
`subject` is restricted, because a token that could clear the mark could
then tap unsigned:

- **no agent** may do either: every agent token gets
  `403 {error:'forbidden'}`, the box that filed the item included. An
  item's origin box can move on a hand-over, and a filing agent can be
  asked to lower its own mark by whoever holds a client token; so only the
  user's signature lowers it. An agent that marked an item by mistake
  closes it and files a new one;
- a **client** never changes a step-up item's subject
  (`400 {error:'invalid_subject'}`, `step_up: true` with a new subject
  included: lower the mark, then raise it again with the new subject), and
  lowers the mark only as an account action, an `account` statement over
  `{op:'item_step_up', item:<the item's it_ id>, on:'false'}` in
  `approval`: `403 approval_required` without one, `400 approval_invalid`
  for a bad one.

These rules are decided on the item as the patch's own write transaction
reads it, not as it stood when the request arrived: a patch whose body is
still arriving when an agent raises the item meets the raised mark. A
refused patch changes nothing, its other fields and a mission move
included, and spends no nonce.

Raising the mark (`step_up: true` with no subject, on any item) stays open,
and an account with no key patches as before. Past this, the mark is
advisory: it is the filing agent's statement that the question needs the
user's signature. That agent cannot lower it or change its subject, but it
can still re-word the question or change its buttons (a re-worded question
no longer matches a signature made over the old words). What the journal guarantees is that a tap on a
question marked when the user tapped carries the user's signature over that
question; a box that must not act without one checks the signed tap itself
(*Verifying on a box*). A comment's mark cannot be changed once posted: a
comment is never patched (but for a voice note's transcript).

**Taps.** A tap is `POST /items/:id/comments {action, reply_to?, body?,
approval?}` from a client (*Action buttons*, *Comment action buttons*). For
an account with an active key it needs `approval` when the item is
`step_up` (the mark covers every button in its thread: the item's own,
every follow-up question's, and the journal's "Hand this item over?"
question), or when the comment it answers is `step_up`. The statement:

- `type: "item_tap"`;
- `item: {id: <the item's it_ id>, num: <its #num>, reply_to: <the tap's
  reply_to, or null>}`;
- `action`: the tapped label (trimmed, as the tap sends it);
- `prompt_digest`: over the item's title and body, or over the answered
  comment's body (above);
- `subject`: the answered comment's own `subject` when that comment is
  `step_up`, otherwise the item's `subject`, and `{}` when that is `null`.
  For the hand-over question, which is never itself step-up, that is the
  item's.

The check runs inside the comment's own write, on the rows as that
transaction reads them, after the idempotent-replay answer and the label
check: a label that is not among the current buttons is still
`400 unknown_action` before any signature is looked at. A refusal records
nothing (no comment, no chosen button, no hand-over answer) and spends no
nonce. An `approval` on a tap of an item and comment that are not step-up is
checked the same way and stored when valid, and refuses the tap when
invalid. A typed reply (no `action`) is never a tap: any `approval` on it is
ignored. Consent items are answered with a `consent` statement, never an
`item_tap` one (*Protected boxes*).

What is attested is the label, the item, the question's words and the
subject. A tap's free-text `body` (an empty one reads as the label) is
stored and delivered but **not covered** by the signature. The button list
is not covered either: if the agent changes the other buttons but keeps
the tapped label, the signed tap still counts.

**Replays.** A tap repeated with the same `Idempotency-Key` answers `200`
with the original comment, as any replay does, without checking the
approval again or spending a nonce, and emits no second marker. The same
statement sent again without the key, or with a new one, is `nonce`. The
journal's "Hand this item over?" question is the exception: once its offer
is settled, any tap on it, a replay with the same key included, is
`409 {error:'handover_settled'}`, answered before the replay lookup. That
tap's free-text `body` is not stored either: its comment's body is the
label.

**The marker.** The `commented` marker of a signed tap carries two more
fields in `payload.comment`, next to `action` and `reply_to`:
`signed: true` and `key_id` (the key that signed). Both are absent on every
other comment, so an unsigned marker is unchanged. The statement itself is
never put on a marker; a box that wants it reads the comment from
`GET /items/:id`. A copy of the marker sent to a contributor's conversation
(another person) carries neither field.

### Protected boxes

`devices.protected` marks one of the user's agent boxes as one whose work
needs the user's own approval, signed once the account has a key.

- `POST /devices/:id/protected {on: boolean, approval?}` (Bearer, client
  devices only; an agent gets `403 forbidden`) →
  `200 {ok:true, device_id, protected}`. `on` not a boolean is
  `400 bad_request`; anything but one of the caller's own agent devices is
  `404 not_found`, before any signature is looked at. With a key this is
  an account action, `{op:'protect_device',
  device:'<id>', on:'true'|'false'}`. Open consent items whose subject
  changes are restamped and get an `updated` marker. The user-only flag
  is left as it is.
- `matron-admin device protected <device_id> on|off` does the same from the
  host, unsigned (the marker is written but not sent live; apps see the
  change on their next read).
  `matron-admin device list` adds ` protected` to the line.
- `GET /devices` carries `protected: boolean` on every device.

**With or without a key**, a protected box:

- is **user-only** for consent (*Consent approval*, *User-only boxes*): an
  ask it takes part in (spawn target or asker; chat invitee, joiner, asker
  or room owner; transfer sender or recipient) is listed with
  `user_only: true` and the Coordinator cannot approve it (`403
  {detail:'user_only'}`); an item hand-over to or from it needs the user's
  tap;
- is out of reach of the journal paths that would start or invite a
  session on it with no signature to forward:

| Path | Refusal |
|---|---|
| Coordinator `session_control` aimed at a session on it | `{kind:'control', op:'error', code:'forbidden', ref:'session_control', request_id, detail:'protected_device'}` (after the existing ownership, role and target checks) |
| the journal's own `session_control` to a Coordinator whose conversation is on it: a routine's fire (scheduled, triggered or `POST /routines/:key/run`) and an Alertmanager alert | not sent. The routine's `last_outcome` (and its `fired` marker's `outcome`) is `protected_device`, never retried, and `run` answers `202 {delivered:false, reason:'protected_device'}`; `POST /alerts/alertmanager` answers `202 {delivered:false, reason:'protected_device'}`. Choosing such a Coordinator (`PUT /coordinator`) is not refused |
| a mission hand-over's session start (`start_session`, including **New session** on a protected Coordinator box) | `start_session: {status:'refused', reason:'protected_device'}`; the hand-over itself still goes through and the copy is made |
| a talk request's **New session** on it | no start is sent; the guest's card reads "Couldn't start a session: protected_device. Pick another option." and the request waits for the guest again. A box protected while the start is with it: the session it reports is not invited, and the talk goes back to the guest the same way |
| inviting a guest box on accepting a person-room ask or a talk request (on one journal or across journals) | `409 {error:'conflict', blocked_by:'protected_device'}`; nothing changes and the ask stays as it was |

Where the journal first wakes an asleep box and waits for it (a routine, an
alert, a hand-over's or a talk's session start, a Coordinator's
`session_control`), it checks again once the wait is over: a box protected
meanwhile gets nothing, with the same outcome as above (for
`session_control`, the result frame with `error: {code:'forbidden',
detail:'protected_device'}`; a carry-on to a box that is user-only by then
is checked again as it was on arrival — its causes must still resolve to
the user's own message or tap, whose age is measured from the request's
arrival, not from the end of the wait — and otherwise gets nothing, with
`detail:'user_only'` and the `why` in the same frame).

**With a key**, an ask **aimed at** a protected box needs a signed
`consent` statement to be approved. Aimed at means: a spawn's target box; a
chat ask's box the invite is delivered to (the invitee; for a join request,
the room's owner); any recipient box of a file transfer. (An ask a
protected box only *makes* is user-only but needs no signature.) A decline
never needs one, and an `approval` sent with a decline, or with an approval
of an ask not aimed at a protected box, is ignored.

**Where the subject is published.** For such an ask, and only while the
account has a key:

- `GET /consent/pending` (the Coordinator's list; agent tokens only, so
  not a client's source) adds `step_up: true` and `subject` to the row;
- the ask's consent item (`consent: 'spawn' | 'chat' | 'transfer'`, read
  with `GET /items/:id`) has `step_up: true` and the same `subject`.

The client signs that `subject`, read from the consent item. From a card:
a spawn card's item is the open item with `consent: 'spawn'` whose `links`
carry `matron://consent/spawn/<request_id>`; a chat card's has
`consent: 'chat'` and the link `matron://consent/chat/<room_id>/<target_device_id>`,
and its `created` marker carries `consent_ask: '<room_id>/<target_device_id>'`;
a file transfer's has `consent: 'transfer'`, and its `created` marker
carries `consent_ask: <transfer id>`. Filing the item is best-effort, so
when there is none the client builds the subject itself from the table
below, from the card's fields (the spawn's `request_id`, `workdir` and
`task`; the chat's room, target device and `justification`; the
transfer's `id`, `sha256` and `size`) and the box's name exactly as
`GET /devices` lists it (the stored name, not a display label). Items are restamped when the box is
protected or unprotected, renamed, or when the account's first key is
added or last key removed. Each changed item's `updated_at` moves (so
`GET /items?since=` returns it) and an `updated` marker is appended for it;
from the host (`matron-admin`) the marker is not sent live, and an app sees
it on its next read. The pending list and the answer check always work
from the ask as it is now, so the item is a convenience: a rename between
reading and signing is a `mismatch`.

**Subjects.** All values strings, built with the `<name>_sha256` rule;
`box` is the box's stored device name (for a legacy transfer to several
boxes, their names joined with `", "` in device id order).

| Ask | `subject` |
|---|---|
| spawn | `{op:'spawn', ask:<request_id>, box:<target box>, workdir, task_sha256:<sha256 of the task>, decision:'approve', params_sha256?}` |
| chat invite or join request | `{op:'chat', ask:'<room_id>/<target_device_id>', box:<the box the invite goes to>, message_sha256:<sha256 of the justification>, decision:'approve'}` |
| file transfer | `{op:'transfer', ask:<transfer_id>, box:<recipient box>, file_sha256:<the transfer's sha256>, size:<bytes>, decision:'approve'}` |

`ask` for a chat is the pending row's `id`, the pair the consent link
`matron://consent/chat/<room>/<device>` and `POST /agent-chat/answer`
carry: the room and the row's device (the invitee, or for a join the
joiner). For example, a spawn onto `box-a`:

```json
{ "op": "spawn", "ask": "0d6f2c1e-8a3b-4c5d-9e7f-1a2b3c4d5e6f", "box": "box-a",
  "workdir": "~/app", "decision": "approve",
  "task_sha256": "a25400641734a8a4ec570337327a4a3f0cd9934ccf2dd04a50addf5c26730fa5" }
```

for the task `Run the test suite and report failures`.

**Start params (`params_sha256`).** A start's other choices are signed
too. The *extras* are the `start` params `agent`, `browser`, `effort`,
`mission_num`, `model` and `room_id`. Their canonical form is a JSON
object of exactly the extras the `start` carries: keys in that (sorted)
order, values as sent (a string, a number, a boolean), no whitespace,
strings escaped as ECMAScript's `JSON.stringify` escapes them (`"`, `\`
and the control characters below U+0020 only; `/` and non-ASCII text are
written as they are, in UTF-8). An extra that is absent, `null` or `""`
is left out. `params_sha256` is the lowercase hex SHA-256 of those bytes.
A subject carries it when the start has at least one extra, and has no
such key when it has none (never the hash of `{}`), so a start with no
extras is signed exactly as before. For `{agent:'codex', model:'opus'}`
the canonical form is `{"agent":"codex","model":"opus"}`.
`test/fixtures/start-params-vectors.json` holds vectors for every signer
and box to check against.

For a spawn the journal computes it, over the extras its `start` RPC
will carry (the table below), and publishes it in the ask's `subject`
like every other key: a client signs the subject it was given. A linked
spawn's room id is minted when the ask is filed, so that it can be
signed; the room itself is created only after the approval. A signed
spawn whose mission has closed or gone by the time of the tap fails with
`mission_closed` or `no_mission`, inherited mission or not: starting
without it would send the box params the user did not sign.

**Answering.** All three of the user's answer routes take `approval`:

- `POST /agent-spawn/answer {request_id, decision, approval?}`;
- `POST /agent-chat/answer {room_id, target_device_id, decision, approval?}`;
- a tap on the consent item, `POST /items/:id/comments {action:'Approve',
  approval?}` (spawn, chat and file transfer items alike).

The check and the state change are one transaction. An ask no longer
waiting is the usual `409 conflict` (on the item, `409 {error:'conflict',
reason:'already_answered', message}`), before any signature is looked at;
then `403 approval_required` or `400 approval_invalid`; a refusal leaves
the ask waiting and the nonce unspent. A decision by anything but the
user's own answer is refused `403 {error:'forbidden', detail:'user_only'}`
(the Coordinator's route has already refused it as user-only; this is the
backstop).

**What is forwarded.** The approval is stored with the ask and forwarded
to the box as `approval: {statement, signature}`, the two strings exactly
as the client sent them, and only when the user's approval carried a
checked one; every other request is byte for byte what it was before.

| Ask | Where the box finds it |
|---|---|
| spawn | the journal's `start` RPC (`from_device_id: 0`): `params.approval`, beside `workdir, prompt, spawn_id, room_id?, from_name?, model?, mission_num?, effort?, agent?` |
| chat | the delivered invite frame, top level: `{kind:'invite', event:'request', room_id, …, approval}` or `{kind:'invite', event:'join_request', room_id, from_device_id, from_name, justification, approved_by?, approval}`, delivered at once or on the box's next `hello` |
| transfer | the `ready` frame's `transfer.approval`, and `approval` on the row in `GET /transfers?for=me` |

A box rebuilds the subject from what it is about to act on and compares:
for a spawn `ask` = `params.spawn_id`, `workdir` = `params.workdir`,
`task_sha256` = SHA-256 of `params.prompt`; for a chat `ask` =
`<room_id>/<its own device id>` on a `request` and
`<room_id>/<from_device_id>` on a `join_request`, `message_sha256` =
SHA-256 of `justification`; for a
transfer `ask` = `transfer.id`, `file_sha256` = `transfer.sha256` (which the
bytes it downloads must match), `size` = `transfer.size`; and in every case
`box` is its own name, and for a spawn whose statement carries
`params_sha256`, that is the hash of the extras in `params` as received.
**Not covered** by the signature, so a box must not
treat them as approved by the user: for a spawn `from_name`, and, when
the statement carries no `params_sha256`, `room_id`,
`model`, `mission_num`, `effort` and `agent`; for a chat `topic`,
`from_name`, `from_device_id` (but for its part in a join request's
`ask`), `from_convo_id`, `target_convo_id`, `person` and `approved_by`;
for a transfer `name`, `content_type`, `room_id`, `from_name`,
`from_convo_id` and `reason`. The journal has
already spent the statement's nonce, but a box keeps its own ledger
(*Verifying on a box*). An invite approved with `matron-admin agent-chat
approve` carries no `approval`: a protected box refuses it.

**A client's own `start`.** An `agent_request` with `method: 'start'` to a
protected box of an account with a key is an account action: `params`
must be an object whose `workdir` and `prompt` are strings or absent
(else `{kind:'control', op:'error', code:'bad_request', ref:'agent_request',
request_id, detail:'bad params'}`), and `params.approval` must be an
`account` statement over

```json
{ "op": "start", "box": "box-a", "workdir": "~/app",
  "prompt_sha256": "69ee4ed03967748aac3e91b0bb1e54bdd92b0bd93f52f18584b7f5fe508de0ba" }
```

(`workdir` is `""` and `prompt_sha256` the hash of `""` when absent; here
the prompt was `Check the deploy logs`). A client whose `start` carries
extras (*Start params*, above) adds `params_sha256` over them to the
subject it signs; the journal then expects the hash of the extras in
`params` as sent, so the same statement with another agent or model is
`approval_invalid` (`mismatch`). A statement without `params_sha256` is
checked as before, whatever extras the request carries: the box then
treats them as not approved. A refusal is
`{kind:'control', op:'error', code:'approval_required' | 'approval_invalid',
ref:'agent_request', request_id, detail?:<reason>}`. The check and the
delivery are one transaction: a refusal, or a box with no live socket
(the usual `agent_unreachable`, with a wake), leaves the nonce unspent. The
`params` reach the box unchanged, `approval` included; `browser`,
`room_id`, `from_name`, `model` and any other parameter are not covered.
Other methods, unprotected boxes and accounts with no key are unchanged.

### Account actions

With an active key, these need an `account` statement over the subject
shown, signed by a key on the calling device, sent as `approval` in the
body; each request's checks, guard and write run in one transaction, so a
refused request changes nothing and spends no code or nonce. Codes, names
and addresses are signed **exactly as sent**, not normalised
(`ABCD-1234` and `abcd1234` are different subjects), and a value over 200
characters follows the `<name>_sha256` rule (a 250-character agent name is
signed as `name_sha256`). All routes here but the item patch were already
client-only (`403 forbidden` for an agent); on the item patch an agent may
not lower the mark at all (*Lowering the mark*).

| Route | `subject` | Notes |
|---|---|---|
| `POST /password` | `{op:'change_password'}` | `old_password` is still needed and checked first: a wrong one is `401 bad_password` and spends no nonce. A change that loses its race is the usual `401 bad_password`, nonce unspent |
| `POST /pair/approve` | `{op:'pair_bridge', code:<pair_code>, name:<agent_name>}` | `tag_char` is not covered. The approval is checked before the code is looked up: an unknown code with no approval is `approval_required`; with a valid one `404`, an approved one `409`, nonce unspent |
| `POST /link/approve` | `{op:'link_device', code:<link_code>}` | as `/pair/approve`; `409` before the claim, nonce unspent |
| `PUT /coordinator {convo_id}` | `{op:'set_coordinator', convo:<convo_id, or "" for null>}` | a conversation not the user's is `404`, nonce unspent |
| `PUT /coordinator {consent}` | `{op:'set_consent', which:'spawns', on:'true'\|'false'}` | |
| `PUT /coordinator {transfer_consent}` | `{op:'set_consent', which:'transfers', on:'true'\|'false'}` | |
| `PUT /coordinator {own_box_transfers}` | `{op:'set_consent', which:'own_box_transfers', on:'true'\|'false'}` | |
| `POST /2fa/setup` | `{op:'two_factor', action:'setup'}` | password, then the old code when two-factor is on, then the approval |
| `POST /2fa/enable` | `{op:'two_factor', action:'enable'}` | the pending code is checked first; a refusal leaves the setup pending |
| `POST /2fa/disable` | `{op:'two_factor', action:'disable'}` | password and code first |
| `POST /2fa/recovery-codes` | `{op:'two_factor', action:'recovery_codes'}` | password and code first |
| `POST /devices/:id/protected` | `{op:'protect_device', device:'<id>', on:'true'\|'false'}` | *Protected boxes* |
| `POST /devices/:id/revoke`, another device | `{op:'revoke_device', device:'<id>'}` | *Device revocation*. Not the caller's own device. Or `{password, code}` instead of `approval` |
| `PATCH /items/:id {step_up:false}`, a step-up item, from a client | `{op:'item_step_up', item:<the item's it_ id>, on:'false'}` | *Lowering the mark*. A client never changes a step-up item's `subject` |
| `POST /panic/unlock` | `{op:'clear_panic', since:'<the lock's since>'}` | *Panic lock*, *Unlocking from a frozen device*. Unlike the others, always signed, by a key enrolled at least 24 hours before the lock. Not locked is `409 not_locked`, checked first. While locked, a caller with no such key attached (a keyless account's included) is signed out and gets `423 account_locked` without `unlock`; `403 approval_required` is only for a frozen device that sends no approval or one signed by a younger key on it. The answer carries a new `token` for the calling device |
| `POST /users` (admin) | `{op:'admin_create_user', user:<the new name>, admin:'true'\|'false'}` | every creation by an admin with a key, admin or not; the name, password and taken-name checks come first (a taken name is `409`, nonce unspent) |
| `PATCH /users/:id` (admin) | `{op:'admin_set_admin', user:<target's name>, admin:'true'\|'false'}` | promotion and demotion alike; the last-admin `409 {error:'conflict', reason:'last_admin'}` is the write's, nonce unspent |
| `POST /users/:id/password` (admin) | `{op:'admin_set_password', user:<target's name>}` | |
| `PUT /users/:id/email` (admin) | `{op:'admin_set_reset_email', user, email_sha256:<sha256 of "email" as sent, of "" for null>}` | |
| `DELETE /users/:id/two-factor` (admin) | `{op:'admin_reset_two_factor', user}` | the body (with `approval`) is now read |
| `POST /users/:id/link-code` (admin) | `{op:'admin_link_code', user}` | |
| `agent_request start` on a protected box | `{op:'start', box, workdir, prompt_sha256, params_sha256?}` | *Protected boxes* |
| key routes | `{op:'enrol_key'\|'revoke_key'\|'attach_key', key_id}` | *Keys and enrolment*; these need a signature whether or not the account had one before |

**One change per request.** With a key, `PUT /coordinator` makes one
change per request: a body with more than one of `convo_id`, `consent` and
`transfer_consent` is `400 {error:'bad_request',
detail:'one_change_per_approval'}`, with or without an approval, and
nothing changes. Setting a value it already has still needs a signature.
Accounts with no key may still combine fields.

**Admin routes.** The admin signs with the admin's own key: the subject
names the target account by name, and `user` in the statement is the
admin's. An admin with no key cannot change an account that has one (its
password, reset address, two-factor, a link code, its admin flag):
`403 {error:'approval_required'}`, whatever is sent (that account's
protection is not a web admin's to lift; `matron-admin` on the host still
can). A creation has no account yet whose key could refuse: an admin with
no key creates users as before, and an admin with a key signs every one, so
a keyed admin's stolen token cannot mint a keyless admin to act for it.
When neither has a key, the routes are as before. Before the signature: a
caller no longer an admin is `403 forbidden` and an unknown target `404`.
The admin check is made again inside the write.

**Sign-in-time two-factor enrolment.** For an account with a key,
`POST /login/2fa/setup` and `POST /login/2fa/enable` with an enrolment
ticket are `403 {error:'approval_required'}` and write nothing (`/login`
still issues the ticket). Otherwise the password alone could buy a new
authenticator, and password plus code can remove every key. Two-factor is
set up from a signed-in device instead (the signed `/2fa/setup` and
`/2fa/enable`), or the operator signs a device in from the host
(`matron-admin link-code`).

**What stays unsigned:** the password reset by email (it signs every client
out, which detaches their keys but removes none); `PUT /account/email`
(the user's own reset address, password-checked); `POST /devices/:id/rename`
and `/tag`; signing the calling device itself out; the admin's
`DELETE /users/:id/github-link` (it narrows what the account reaches) and
`PUT /2fa/policy` (journal-wide: it turns no account's own two-factor off);
the loopback `POST /link/preapprove`; and every `matron-admin` command.

### Lockdown after invalid approvals

A genuine app never sends a bad signature. Two `approval_invalid` answers
with a counted reason — `signature`, `bad_statement`, `unknown_key` or
`wrong_device` — to one client device within ten minutes sign that device
out:

- its row goes, so its token stops working at once over HTTP, and an open
  socket is closed with `revoked` (`4001`) at its next frame or the next
  sweep (*Device revocation*);
- its keys are **not** revoked: they stay enrolled, attached to no device,
  so the lockdown is never a way back to an account with no key. Signing in
  on that device again and re-attaching (*Attach*) restores it;
- the notice `Signed out <device name>: invalid approval signatures` is
  filed and pushed to the devices the user has left. It names what the
  device sent ("a signature that does not verify", "a malformed
  statement", "a key this account does not have", "a key that belongs to
  another of your devices") and the fingerprints of its keys.

`mismatch`, `nonce` and `revoked_key` are recorded but never count;
`approval_required` is not recorded at all; nor is anything for an account
with no active key. Every guarded route counts, the key routes and the
`start` RPC included, and the count is kept even though the refused
request's own transaction rolls back. The second request still gets its
own `400 approval_invalid`; other devices are not affected. Records name a
device by its id only while that sign-in lasts, so a new sign-in that is
handed the same device id starts with none.

The password-and-code path has its own lock (*The enrolment lock*, above).

### Locked boxes

A bridge can run a box in **locked mode**, where it starts a turn from
outside only during an unlock window the user opened with a signed
statement. The journal's part is to report the mode, to stamp who sent
each user event, and to carry the unlock requests; the gate is the
bridge's.

**`sent_tz`.** A `user:*` journal frame can carry the device's time zone
at the time of writing, for example `"sent_tz":"America/New_York"`. Only
the sender's own agents receive this field, live and on cursor replay.
It accompanies sends, prompt replies, item markers and their fallback text
when known. The journal stores it separately from the payload. Clients,
HTTP history and search, push, copies to other people, shared missions,
federation and integrations receive no stamp. A direct people
chat stores no device zone on either side.

**`approval_key_id`.** Every journal frame an agent connection receives
whose `sender` is `user:<name>` carries a top-level
`approval_key_id`: the `key_id` of the live key attached to the client
device that sent it, as the journal's own tables say (the newest, if a
device somehow has two), or `null` when that device has none or the
journal cannot say which device sent it. Only an `enclave` key's id is ever
stamped: a browser's frames carry `null` even while a passkey is attached
to it (*Key kinds*), so no box can bind an unlock window to a passkey. That covers a client's `send`
(text, file and image, so voice notes too), `prompt_reply` and
`read_marker`, and the `item` markers and fallback text of the user's item
writes (filing, taps, comments, close, reopen, a voice reply's
transcription follow-up). Every other user event an agent receives (a copy of another
person's room message, a mission or memory marker, events replayed on
`hello`) carries `approval_key_id: null`. Frames delivered over HTTP
(history reads) carry no such field, and absent means the same as `null`.
Frames to clients and frames from agents are unchanged. A client's
forwarded `agent_request` carries it too, beside `from_device_id`:
`{kind:'rpc', request:{request_id, from_device_id, approval_key_id, method,
params}}`. The journal always builds this field itself and sets it last: a
client can never supply it. A client's own `payload.approval_key_id`, if it
sent one, is part of its message and is left as it is.

```json
{ "kind": "journal", "seq": 812, "convo_id": "c1", "ts": 1790000000000,
  "sender": "user:alice", "type": "text", "payload": { "body": "deploy it" },
  "sender_device_id": 3,
  "approval_key_id": "7734f909e9f544078132cf4d9007db7ffc0b4a36a266f3e0488477995ee3552f" }
```

**`locked`.** A bridge reports its box's mode as `locked: {on: boolean,
until: <ms> | null, lockdown_until: <ms> | null}` (each time a
non-negative integer, or absent/`null`, which is stored as `null`; other
keys are dropped) on `hello`, on `box_status` and on `status`, for its own
device only (a `device_id` in the frame is ignored; clients cannot set it).
The journal stores the report as sent and does not interpret it; the
states a bridge reports, and the app tells apart, are:

| State | Report |
|---|---|
| locked, no unlock window | `{on: true, until: null, lockdown_until: null}` |
| inside an unlock window | `{on: false, until: <window end>, lockdown_until: null}` |
| lockdown | `{on: true, until: null \| <ms>, lockdown_until: <ms>}` |

It is stored whenever the bridge reports an object, `on: false` included
(an unlock window is a state of a locked box, not "not locked"). It is
cleared only by a `hello` without the `locked` key (a bridge restarted
without it is not locked) or by an explicit `locked: null` on `hello`,
`status` or `box_status`. A malformed one is ignored (on `hello` the hello
goes on). On `box_status` and `status` an absent one changes nothing
(`status` applies it before its own checks). A `box_status` whose only
valid content is `locked` (an object or `null`) is accepted silently; one
with nothing valid is `bad_request` (`no valid status block`).
`GET /devices` returns the stored object as is on every device (`null` for
clients and for a box with none): the journal applies no expiry. The app
compares `until` and `lockdown_until` with its own clock; the bridge
reports again when a window or a lockdown ends. When a report changes the
stored value, the user's client sockets get `device_meta` with the new
`locked`. `/roster` does not carry it.

**Unlock, lock, clear lockdown.** There is no journal route: the app sends
an ordinary `agent_request` with `method: 'unlock' | 'lock' |
'clear_lockdown'` and the statement in `params` (for example
`params: {approval}`), and the journal forwards it like any RPC — `params`
unchanged, `approval_key_id` stamped, no check, no nonce spent. The bridge
verifies it. The statements it is expected to require, both `type:
"account"` (the bridge's contract, not the journal's: these subjects are
provisional until the bridge's own documentation confirms them, and an app
should follow the bridge where the two differ):

- `unlock`: `{op:'unlock_box', box:<the box's name>, minutes:'<n>'}`,
  which opens a window bound to the signing key: during it the bridge
  accepts user instructions only from frames whose `approval_key_id` is that
  key;
- `clear_lockdown`: `{op:'clear_lockdown', box:<the box's name>}`, the only
  way out of the bridge's own lockdown early;
- `lock` ends a window and needs no signature.

The nonce still comes from `POST /approvals/nonce` (a statement needs
one), but since the journal never spends it here, the box's own nonce
ledger is the only thing that stops a replay. These subjects, the window
length and the box's lockdown rules are the bridge's to define and
enforce; the journal checks none of it.

### Verifying on a box

A box that acts on a signed approval checks it itself, against keys
**pinned on the box**: a keys file installed by configuration management,
not writable by the user the agent runs as. It must **never** use keys
fetched from the journal (`GET /approval-keys`) or taken from the approval
itself: a journal that can name the key can sign anything. Pin keys from
the fingerprint shown on the user's device, not from a list the journal
serves. The checks:

1. the statement is the canonical string of a well-formed statement (as
   above);
2. its `key_id` is in the pinned file, and the pinned `public_key` hashes
   to that `key_id`;
3. the signature verifies over the statement string as received;
4. `journal` is the journal the box is paired with, `user` the account it
   serves, `type` the one the action needs, and `subject` exactly the
   subject the box computes from the request in front of it (the same keys,
   the same values); for a tap the item, the button and the question it
   answered (`item.reply_to`) too;
5. `signed_at` is recent (not older than the box's window, not more than a
   minute in the future);
6. the nonce has never been seen before: the box records it in its own
   ledger, ideally in the same transaction as the action. The journal's
   nonce is no protection for the box.

Choose the freshness window per kind of request: an approved spawn may
reach a sleeping box only after it has been woken (up to
`MATRON_SPAWN_WAKE_WAIT_MS`, four minutes by default), an approved invite
to a box that is off is delivered at its next `hello`, and a transfer is
released only once its upload completes, so a forwarded consent can be
minutes to hours old. The reference tool's five-minute default suits taps
and unlocks only; the caller picks the window for each kind. The journal's
own bound on `signed_at` is a check on the device's clock, not a freshness
window: it takes a statement while its nonce is under five minutes old and
`signed_at` is no more than a minute before the nonce was issued, so a tap
the journal accepts can already be up to six minutes past its `signed_at`
when it is forwarded. A box with a shorter window refuses such a tap as
`stale`.

**Passkeys: on a box.** A box checks a passkey's tap only when its operator
pinned that passkey, in an array of its own beside `keys`:

```json
{ "keys": [ {"key_id":"…","public_key":"…","name":"phone"} ],
  "passkeys": [ {"key_id":"…","public_key":"…","name":"laptop",
                 "rp_id":"chat.example","origin":"https://chat.example",
                 "allow":["item_tap"], "allow_synced": false} ] }
```

A passkey never goes in `keys`: a verifier that predates passkeys reads
only `keys`, and would check the signature over the wrong bytes. `rp_id`
and `origin` come from the operator, never from the journal. `allow` lists
what the passkey may sign on this box; only `item_tap` is honoured, and
never a `view_secret` tap. `allow_synced` defaults to false.

A bridge that checks passkeys says so in its `hello` (`approval_kinds`
with `"passkey"`), and only then does the journal accept a passkey's tap on
an item of that box when it is protected or locked, and hand the box the
stored approval with its `webauthn` member (*Key kinds*). The journal
cannot know what a box pinned: a passkey it has not pinned is the box's
`unknown_key`.

For a pinned passkey the box runs checks 1 and 2 above, then, in place of
check 3, the assertion checks of *Passkey assertions* with the pinned
`rp_id` and `origin` (a failure is `webauthn`, with a `detail`), then the
signature over `authenticator_data ‖ SHA-256(client_data_json)`
(`signature`). A box stores neither a counter nor the credential's
backup-eligible flag, so in place of those two comparisons it applies its
pin: a statement that is not an `item_tap`, or is not in `allow`, or is a
`view_secret`, is `key_kind_not_allowed`; an assertion whose
backup-eligible or backed-up flag is set, when the pin does not say
`allow_synced: true`, is `synced_not_allowed`. Checks 4 to 6 follow
unchanged. `webauthn` joins `signature` and `bad_statement` as reasons
only a forged or broken request produces, which a box counts towards its
lockdown; the two `_not_allowed` reasons are policy an honest user can run
into and are never counted. The reference tool does all of this when
called with `passkeys: true` (`--passkeys`), and ignores the `passkeys`
array otherwise.

**Notes for a bridge.**

- **Its own name.** `box` in a subject is the box's stored device name, the
  `name` in its `hello_ok`. A rename while the box is connected is not
  pushed to it, so until it reconnects it compares against the old name and
  sees `mismatch` on `box`: a known limitation. On a `mismatch` of `box`
  alone, a bridge reconnects (or otherwise refreshes its name from a new
  `hello_ok`) and checks again.
- **Refuse what comes unsigned.** A protected box with pinned keys refuses
  every `start`, invite and transfer that arrives without `approval`
  (an operator's `matron-admin agent-chat approve`, an ask approved before
  the account had a key, an unprotected moment).
- **`approval_key_id` is not on the journal's own requests.** The
  journal's `start` RPC (`from_device_id: 0`) carries no `approval_key_id`;
  only a client's forwarded `agent_request` does.
- **Not covered.** The signature does not cover `room_id`, `agent`,
  `model`, `effort`, `mission_num` or `browser` (nor the other fields listed
  under *What is forwarded*): a box treats them as the journal's word, not
  the user's.

**`tools/approval-verify.mjs`** is a reference verifier a box can vendor:
one dependency-free file (Node 20 or later, only `node:crypto` and
`node:fs`, its own JCS serialiser). It keeps no state; the nonce ledger is
the caller's.

- API: `verifyApproval(approval, {keys, expect, now?, maxAgeMs?,
  passkeys?})` → `{ok:true, statement, kind}` (`kind` is `enclave` or
  `passkey`; a passkey's result also has `signCount` and `backedUp`) or
  `{ok:false, reason}` (with a `detail` when the reason is `webauthn`).
  `passkeys: true` also checks approvals by the passkeys the file pins
  (*Passkeys: on a box*); without it they are `unknown_key`. `keys` is the pinned
  file's content, `{"keys":[{"key_id", "public_key", "name"}]}`; an entry
  whose `public_key` does not hash to its `key_id` is ignored. `expect` is
  `{journal, user, type, subject, item_num?, action?, reply_to?,
  prompt_digest?, item_id?}`: `journal`, `user`, `type` and `subject` are
  always required (`subject` may be `{}`). For `item_tap`, `item_num` (an
  integer), `action` (the label) and `reply_to` are required as well:
  `reply_to` is the id of the follow-up comment whose buttons were tapped,
  or `null` for the item's own buttons, so a "Yes" on a follow-up never
  passes for the item's own button; `prompt_digest` (lowercase hex) and
  `item_id` (the item's `it_` id) are optional and compared when given. A
  bridge should always pass `prompt_digest` for a tap, computed from the
  words it asked: without it, a statement signed for the same item, button
  and `reply_to` still verifies after the question's words have changed (one
  the journal refused as a `mismatch` and could forward anyway), as long as
  its nonce is new to the box and `signed_at` is within `maxAgeMs`. For
  the other types all five must be absent. Any other key is a `TypeError`,
  as is a malformed `expect`, `now` or `maxAgeMs`. A bad approval or bad
  keys never throw. `maxAgeMs` defaults to five minutes; `signed_at` more
  than 60 seconds ahead of `now` is refused too.
- Reasons, first failure wins: `bad_statement`, `unknown_key`,
  `signature`, `mismatch` (journal, user, type, subject, or a tap's item
  number, label, `reply_to`, and `prompt_digest` and item id when given),
  `stale`. For a pinned passkey, `webauthn`, `signature`,
  `key_kind_not_allowed` and `synced_not_allowed` take the place of
  `signature`, in that order.
- CLI: `node tools/approval-verify.mjs --keys FILE --expect JSON
  [--max-age-ms N] [--passkeys] < approval.json`, `--expect` the same object as JSON
  and `--max-age-ms` at least 1. Exit 0 with the statement string, as
  signed, on stdout; exit 1 with the reason on stderr; exit 2 with a usage
  line for bad arguments (a tap's `--expect` without `reply_to` included)
  or an unreadable keys file. It never touches the network.

`test/fixtures/approval-vectors.json` is the shared test vector set for
other implementations (the apps, the bridge, another verifier): a throwaway
key with its private key, `key_id`, two `prompt_digest` examples, one signed
statement of each type with subjects the journal really builds, and a tap
on a follow-up question. Never use that key for anything real.

### Client-token idle expiry

A client (app) token that has not been used for
`MATRON_CLIENT_IDLE_DAYS` days (default 30; fractions allowed; `0` turns the
expiry off; an invalid value warns at boot and uses the default) stops
working. Agent tokens never expire this way. Idle is measured from the
device's `last_seen_at`, or its `created_at` if it was never seen. An
expired token gets `401 {error:'unauthenticated'}` over HTTP and
`{kind:'control', op:'error', code:'auth'}` on a `hello`. Any use of a
live token keeps it alive, and an open socket counts as use (the
revocation sweep refreshes it every minute), so a device that stays
connected does not idle out.
The device row stays, with its key still attached: `GET /devices` shows it
with `idle_expired: true` (always present, `false` for agents and live
clients), and it gets no pushes. The app signs in again (a new device row)
and re-attaches its key (*Attach*); the old row can then be removed
(after the attach, so that revoking it does not revoke the key too).

`last_seen_at` is now written at most once an hour per device (or every
half of the idle limit, when that is shorter), not on every request, so it
can lag by up to an hour in `GET /devices`, `/roster` and `/metrics`.

### For client implementers

**First key.** Turn two-factor on; check `GET /approval-keys` says
`enabled: true` (and take `journal` from it for every statement); create
the key on the device; `POST /approval-keys
{public_key, name, password, code}` with a TOTP code. Handle
`429 enrolment_locked` (`retry_at`) and `409 key_exists`.

**Second device.** On the new device, signed in: create its key;
`POST /approval-keys/requests {public_key, name}` → `{id}`; show its
fingerprint. On an enrolled device: read the request from
`GET /approval-keys` (`requests`), show the same fingerprint, then
`POST /approvals/nonce`, sign `{type:'account', subject:{op:'enrol_key',
key_id}}`, `POST /approval-keys/requests/:id/approve {approval}`. Within ten
minutes. The new device sees its key in `GET /approval-keys`.

**A signed tap.** Read the item with `X-Matron-Item-Inline: attachments`;
if the item (or the comment whose buttons were tapped) is `step_up`, work
out `subject` (the comment's own when it is step-up, else the item's, else
`{}`) and `prompt_digest` (item title and body, or the comment's body);
show the user the question, the label and the subject; `POST
/approvals/nonce`; sign `{v:1, type:'item_tap', journal, user, key_id,
nonce, signed_at, subject, item:{id, num, reply_to}, action,
prompt_digest}` as its canonical string; `POST /items/:id/comments {action,
reply_to?, approval}` with an `Idempotency-Key`. On `mismatch` re-read and
start again; on `nonce` get a new nonce and sign again; to retry a request
whose answer was lost, send the same body with the same `Idempotency-Key`.

**A signed consent answer.** For an ask whose consent item has `step_up:
true`, copy the item's `subject`; `POST /approvals/nonce`; sign
`{type:'consent', subject}`; send it as `approval` with the Approve tap on
the item, or with `POST /agent-spawn/answer` / `POST /agent-chat/answer`. A
decline needs nothing.

**An account action.** If the account has a key (any key in
`GET /approval-keys` with `revoked_at: null`): build the subject from the
table in *Account actions* with the values about to be sent, exactly as
they will be sent; `POST /approvals/nonce`; sign `{type:'account',
subject}`; send the request with `approval` in the body. One change per
`PUT /coordinator`.

**After signing in again** (a sign-out, a password change or reset, an
idle-expired token, a lockdown): if the device still holds its key, `POST
/approvals/nonce` on the new sign-in, sign `{type:'account', subject:{op:
'attach_key', key_id:<its own key_id>}}`, `POST /approval-keys/attach
{approval}`. Until then its signatures are refused `wrong_device`, which
counts towards a sign-out: attach before signing anything else (check
`device_id` in `GET /approval-keys`). A key the account no longer has
(`revoked_at` set, or missing) cannot be attached or enrolled again
(`409 key_exists`): create a new key and enrol it.

**If the only keyed phone is lost or stolen.** From another device signed
in to the account, with no key:

1. `POST /devices/:id/revoke {password, code}` (a TOTP code) signs the
   phone out and revokes its key at once (*Device revocation*);
2. or `POST /approval-keys/:key_id/revoke {password, code}` removes the key
   and leaves the phone signed in (sign it out too);
3. with no device signed in, the password reset by email signs every
   client out (keys detached, not removed, and the phone's device row gone,
   so 1 answers `404`); sign in again and do 2;
4. with the authenticator lost as well, the operator runs
   `matron-admin approval-key revoke <user> <key_id|--all>` on the host
   (and `matron-admin user 2fa-reset <user>` if needed).

Whoever holds the phone's token can keep the password-and-code path locked
(three wrong codes re-arm *The enrolment lock*), so 1 and 2 may answer
`429 enrolment_locked`; adding a key approved from another keyed device is
unaffected, and 4 always works.

## Security event feed

The journal records one line per security event: a sign-in, a new device,
a revoke, a password or two-factor change, a consent approval, an approval
key added or removed, an invalid approval, a lockdown. An external watcher
reads them back through a read-only token bound to one account.

### The line

One JSON object per line, written to the journal's stdout and appended to
the file named by `MATRON_SECURITY_LOG` (when set):

```
{"kind":"matron_security","seq":<int>,"ts":<ms>,"event":"<name>","account":"<user name>","device_id":<int|null>,"device_name":<string|null>,"source_ip":<string|null>,"target":<string|null>,"decided_by":<string|null>}
```

- `seq` is per account: 1 for its first event, one more for every event of
  that account after it, never reused and never skipped. It is allocated in
  the same database transaction as the event's row, so the journal and
  `matron-admin` on the same database never hand out the same number, and
  it survives a restart. Rows are kept 30 days (swept by the retention
  schedule, `MATRON_RETENTION_DAYS` or not); the counter is kept apart from
  them, so the sweep never lets a number come back.
- `ts`: when it was recorded, ms since the epoch.
- `account`: the user's name.
- `device_id`, `device_name`: the acting device, the one whose token made
  the request (its name as it was then: a device that signed itself out is
  still named). Null when there is none: an unauthenticated request (the
  email reset request, a sign-in before its device exists), `matron-admin`,
  the journal itself. For `device_linked` and `bridge_paired` it is the
  device that approved the link or pair (the new device's own request
  carries no token), while `source_ip` is the NEW device's address (the
  claim or poll that minted it); for `client_signin` it is the device the
  sign-in created; for `device_signed_out_bad_signatures` the device signed
  out. The name is the device's current one when the event is recorded.
- `source_ip`: the request's client address, the same one `/login` limits
  by (`cf-connecting-ip` when the journal sits behind the tunnel, else the
  socket's). Null for WebSocket frames, `matron-admin` and the journal's own
  work.
- `target`: a short identifier of what was acted on, never free text
  other than a box's name: `box:<device name>` for the box a session starts
  on, a spawn targets or a chat invites (its name when the event is
  recorded), `transfer:<id>` for a file transfer,
  `device:<id>` for a device (`device:<id>:on|off` for its protection),
  `key:<first 8 hex of key_id>` for an approval key, `convo:<id>` for a
  conversation, `spawns` or `transfers` for a Coordinator consent switch,
  `setup|enable|disable|recovery_codes|reset` for a two-factor change,
  `1h|6h|24h` for an enrolment lock, the refusal reason for an invalid
  approval, the watcher's `source` for a panic lock (its own text, at most
  200 characters; *Panic lock*).
- `decided_by`: `user`, `coordinator`, `admin` (the web admin acting on an
  account, `/users/*`), `admin_cli` (`matron-admin`, or a pre-approved link
  code from it) or `journal` (the journal's own lockdown, or a panic lock's
  own changes); null when it does
  not apply, and for a `device_linked` from a pre-approved code minted
  before the journal recorded who minted it.

A line never carries message or task text, passwords, codes, tokens,
statements, signatures or public keys. Recording never fails the request
that caused it: a file that cannot be written is reported once on stderr and
the event still goes to the database and stdout. The exception is the
integration management events (`integration_created`,
`integration_scopes_widened`, `integration_rotated`,
`integration_revoked`): they are stored in the change's own transaction,
and if the event cannot be stored in the database the change rolls back
and the call answers `500`.

An event is recorded once per real occurrence, after the change it
describes has committed (the integration management events above: with
it, in its transaction): a refused or rolled-back request records nothing,
and a request that changes nothing (a switch set to the value it has)
records nothing either. The exceptions are `approval_invalid` and what may
follow it (`device_signed_out_bad_signatures`, `enrolment_locked`): they
describe the refusal itself and are recorded although its request rolled
back.

### Events

| Event | When | `target` | `decided_by` |
|---|---|---|---|
| `client_signin` | A sign-in that creates a client device: `/login`, `/login/2fa`, `/login/2fa/enable`. | `device:<new id>` | `user` |
| `device_linked` | A link code approved and claimed: `/link/poll` mints the new client device. A pre-approved code too. | `device:<new id>` | `user` for an approve tap (the starter device named); for a pre-approved code `admin_cli` (`/link/preapprove`, `matron-admin link-code`) or `admin` (`/users/:id/link-code`), no device |
| `bridge_paired` | A pairing approved and claimed: `/pair/claim` mints the new agent device; `matron-admin agent add`. | `device:<new id>` | `user` (the approving device named), `admin_cli` |
| `device_revoked` | `POST /devices/:id/revoke` (another device, or signing yourself out), `matron-admin device revoke`; and one per client device signed out by `POST /password` or `POST /2fa/enable` with `sign_out_others` (the asking device named) or by a completed `/password/reset` (no device); one per client device a panic lock, or the clear of one (the signed unlock, `journal`; the host's, `admin_cli`), signs out (no device). Not the lockdown's sign-out, which is its own event. | `device:<id>` | `user`, `admin_cli`, `journal` |
| `password_changed` | `POST /password`; the web admin's `POST /users/:id/password` (recorded on the target account, the admin's device named); a completed `/password/reset`; `matron-admin user passwd`. | null | `user`, `admin`, `admin_cli` |
| `two_factor_changed` | `/2fa/setup`, `/2fa/enable`, `/2fa/recovery-codes`, `/2fa/disable`; `/login/2fa/setup` and `/login/2fa/enable` at sign-in (no device yet); the web admin's `DELETE /users/:id/two-factor`; `matron-admin user 2fa-reset` when it turned two-factor off. | `setup`, `enable`, `recovery_codes`, `disable`, `reset` | `user`, `admin`, `admin_cli` |
| `password_reset_requested` | `POST /password/forgot` naming an account that exists (by name, or by its address). The answer is the same either way, and the event is recorded after it has been sent. | null | null |
| `coordinator_changed` | `PUT /coordinator` setting or clearing the Coordinator conversation, when it changes. | `convo:<id>`, null when cleared | `user` |
| `consent_switch_changed` | `PUT /coordinator` turning `consent`, `transfer_consent` or `own_box_transfers`, when it changes; `matron-admin coordinator transfers` or `own-box-transfers`; a panic lock turning any off. | `spawns`, `transfers`, `own_box_transfers` | `user`, `admin_cli`, `journal` |
| `device_protection_changed` | `POST /devices/:id/protected`, `matron-admin device protected`, when it changes. | `device:<id>:on`, `device:<id>:off` | `user`, `admin_cli` |
| `spawn_approved` | An approve of a spawn consent ask (the card, the item's button, the Coordinator's `POST /consent/answer`). Not a decline. | `box:<name of the target box>` | `user`, `coordinator` |
| `chat_approved` | An approve of an agent-chat consent ask (as above), `matron-admin agent-chat approve`. | `box:<name of the invited box>` | `user`, `coordinator`, `admin_cli` |
| `transfer_approved` | An approve of a file-transfer consent ask (the card's button, the Coordinator's `POST /consent/answer`). Not a decline. | `transfer:<id>` | `user`, `coordinator` |
| `session_started_direct` | A client's `agent_request` with `method: 'start'` forwarded to a box. | `box:<name of the box>` | `user` |
| `coordinator_carry_on` | A Coordinator `session_control` `carry_on` the journal handed to the target box's live socket (after any wake). Not one refused, before or after the wake, nor one whose box never came up. | `convo:<target session>` | `coordinator` |
| `approval_key_enrolled` | A key enrolled by the password and a TOTP code, or approved by an enrolled key (the approving device named). | `key:<8>` | `user` |
| `approval_key_revoked` | `POST /approval-keys/:key_id/revoke` (signed or by password); each key revoked with its device by `POST /devices/:id/revoke` or `matron-admin device revoke`; `matron-admin approval-key revoke`. | `key:<8>` | `user`, `admin_cli` |
| `approval_key_attached` | `POST /approval-keys/attach`, or a passkey's approved attach request. | `key:<8>` | `user` |
| `approval_key_suspended` | A passkey's signature counter did not go up. | `key:<8>` | `journal` |
| `approval_key_confirmed` | `POST /approval-keys/:key_id/confirm`. | `key:<8>` | `user` |
| `approval_invalid` | Every `approval_invalid` answer to an account with an active key, where its failure is recorded (*Lockdown after invalid approvals*). | the reason | null |
| `device_signed_out_bad_signatures` | The lockdown's sign-out of a device for invalid approvals. | `device:<id>` | `journal` |
| `enrolment_locked` | The password-and-code path locks (*The enrolment lock*). | `1h`, `6h`, `24h` | `journal` |
| `panic_locked` | `POST /panic` locks an account that was not locked (*Panic lock*); the caller's address. | the request's `source`, or null | `journal` |
| `panic_cleared` | `matron-admin panic clear` on a locked account (no device), or a signed `POST /panic/unlock` from a frozen device (that device). | null | `admin_cli`, or `user` for the signed unlock |
| `integration_created` | `POST /integrations`, `matron-admin integration create`, `matron-admin integration adopt`. | `integration:<id>:<slug>` | `user` (the calling device named), `admin_cli` |
| `integration_scopes_widened` | A `PATCH /integrations/:id` or `matron-admin integration scopes` that adds a scope. | `integration:<id>:<slug>` | `user`, `admin_cli` |
| `integration_rotated` | `POST /integrations/:id/rotate`, `matron-admin integration rotate`. | `integration:<id>:<slug>` | `user`, `admin_cli` |
| `integration_revoked` | `DELETE /integrations/:id`, `matron-admin integration revoke`; every integration of the account on a password reset, or on a password change or two-factor enable with `sign_out_others`. | `integration:<id>:<slug>` | `user`, `admin_cli`, `journal` (a reset by email link) |
| `integration_suspended` | A panic lock, for each live integration. | `integration:<id>:<slug>` | `journal` |
| `integration_confirmed` | `POST /integrations/:id/confirm`. | `integration:<id>:<slug>` | `user` |

Events are recorded for every account; only the feed is bound to one.

### The feed

`GET /security-events?since=<seq>&limit=<n>` with
`Authorization: Bearer <feed token>` →
`200 {"account":"<user name>","last_seq":<int>,"events":[<line objects>]}`.

- `events` are the same objects as the log lines, ascending by `seq`: with
  `since`, only those with `seq > since` (the first `limit` of them);
  without it, the newest `limit` (still ascending).
- `limit` defaults to 100 and is clamped to 500. `since` and `limit` must be
  non-negative integers (`limit` at least 1): anything else is **400**
  `bad_request`.
- `last_seq` is the account's latest sequence number (0 when it has none),
  whether or not it is in the page.
- A missing or wrong token is **401** `unauthenticated`, and counts against
  the caller address's own feed budget (5/min), kept apart from the one
  `/login` and the alerts webhook share, so failed sign-ins from a shared
  address never lock the feed's reader out; once it is spent, every request
  from that address is **429** `rate_limited`, the right token included. The token is bound
  to one account and only ever returns that account's events. It is not a
  device token: it authenticates nothing else, and a device token cannot
  read the feed. Compared in constant time.
- `last_seq` and the rows are read in one transaction.
- With the feed off the path answers **404** `not_found`, as an unknown path
  does; with the configured account not (yet) a user, also **404**.

Configuration (environment, read at start):

| Variable | Meaning |
|---|---|
| `MATRON_SECURITY_LOG` | A file each line is appended to, besides stdout. Unset: stdout only. The admin CLI on the same database appends to the server's file when this is unset for it (the server saves the path in the database at start); the file must exist, be a regular file owned by the database file's owner, and be writable by the command. |
| `MATRON_SECURITY_FEED_TOKEN` | The feed's token: 32 to 128 characters of `A-Z a-z 0-9 _ -`. |
| `MATRON_SECURITY_FEED_ACCOUNT` | The user name the token is bound to. |

Both feed variables must be set and the token well formed for the route to
exist; otherwise it is off, and a malformed token or a missing half is one
warning at start (the token is never printed).

## Panic lock

An external watcher that sees an account being misused can lock it with
one request. The journal then signs out every client device of the
account (but one that holds an approval key, which is *frozen* instead:
below), refuses new sign-ins, device links and pairs for it, turns the
Coordinator's consent switches off, refuses to deliver new work to its
boxes, suspends every integration (which stays suspended after the
clear until its owner re-confirms it, signed: *Managing integrations*,
"Suspension"), and tells every bridge of the account to lock. The token can only
lock the one account it is bound to, and read whether it is locked:
unlocking is done on the journal host, or by a frozen device with a
statement signed by its approval key (*Unlocking from a frozen device*).
Other accounts on the journal are not affected in any way.

Configuration (environment, read at start):

| Variable | Meaning |
|---|---|
| `MATRON_PANIC_TOKEN` | The panic token: 32 to 128 characters of `A-Z a-z 0-9 _ -`. |
| `MATRON_PANIC_ACCOUNT` | The user name the token is bound to. |

Both must be set and the token well formed for the routes to exist;
otherwise `POST /panic` and `GET /panic` answer **404** `not_found`, as an
unknown path does, and a malformed token or a missing half is one warning
at start (the token is never printed). With the configured account not
(yet) a user, both are **404** too.

### The routes

Both take `Authorization: Bearer <panic token>` and are handled before
device authentication. The token is compared first, in constant time. A
missing or wrong token is **401** `unauthenticated` and counts against the
caller address's budget, the one `/login`, the alerts webhook and the
security feed share; once it is spent, a missing or wrong token from that
address is **429** `rate_limited`. The right token is never charged to
the budget and never answered 429, so bad guesses from an address cannot
keep the watcher there from locking (unlike the security feed, where a
spent budget refuses the right token too). It is not a device token and authenticates nothing else
(every other route answers it 401, a WebSocket `hello` with it gets
`code:'auth'`); no device token, feed token or admin's token can call
`/panic` (each is 401).

`POST /panic` with the JSON body `{"source": <string>, "alert": <string>}`
(both optional, `null` meaning absent; any other key ignored) →

```
200 {"ok":true,"locked":true,"already_locked":<bool>,"devices_revoked":<int>,"devices_frozen":<int>,"bridges_notified":<int>}
```

`devices_revoked` is the number of client devices this call signed out,
`devices_frozen` the number of client devices of the account that are
frozen now.

A body that is not JSON or not an object, or a `source` or `alert` that is
not a string, is **400** `bad_request` and locks nothing. No body at all
locks with both null. `source` and `alert` are sieved before they are
stored: control characters (C0 and C1) become spaces, bidi and other format
characters are removed (the zero-width joiners emoji need are kept),
whitespace runs collapse to one space, and the result is cut to 200
characters; one with nothing left is stored as null. The frames, the
security line and `matron-admin panic status` carry the sieved text.

In one transaction it records the lock (unless the account is already
locked), signs out every client device of the account that is not frozen
and turns both Coordinator consent switches (`consent`, spawns and chats,
and `transfer_consent`) off; then it closes the client devices' sockets,
sends the frame below to every connected agent device of the account and
records the security events. Client devices are signed out as a device
signing itself out is: the row is deleted, its approval keys stay enrolled
with no device (`device_id` null), so after the clear the owner signs in
again and re-attaches them (`POST /approval-keys/attach`). Approval keys
are never revoked by a panic. Agent (bridge) devices are not signed out.
A two-factor sign-in started before the lock cannot be finished.

A client device is **frozen** when an approval key that is not revoked,
and was enrolled at least 24 hours before the lock's `since`, is attached
to it (`device_id` is that device) at the moment of the check: the lock
itself, and every later request, `hello` and frame. A frozen device is not
signed out: its row, its token and its key stay as they are, so that it
can clear the lock with a signed statement.

The 24 hours are counted from the key's enrolment (`created_at`), not
from when it was last attached to a device: a key enrolled long ago and
re-attached today counts, a key enrolled an hour before the lock does
not. Someone who has the password and the second factor can enrol a key,
so a young key may be the intruder's: a device whose only attached keys
are younger is signed out by the lock like a device with none. A key that
was detached by an earlier sign-out and not re-attached does not count
either: the device it was on is signed out like any other. A device whose
key is revoked or detached while it is frozen is signed out at its next
request, `hello` or frame. An account with no approval key old enough has
no frozen device: every client device is signed out.

Pushes stop while the account is locked: nothing is pushed to any device
of it, a frozen one included, and a notification queued before the lock
is dropped.

A request that was waiting when the lock committed (on a password check,
an upload, another server) is checked again before it writes: a frozen
device's is refused `423` with `unlock: true` and nothing is changed, a
signed-out device's `401 unauthenticated`. Every client token that
existed at a lock is dead once the lock is cleared (below). So a client
request authenticated before a lock ended does not act after it: one
still waiting (on its body, or as above) when the lock is cleared, whether
the lock began before the request or during it, is `401`, and so is one
whose device has been given a new token since, under a later lock too. A
client socket is held to the same: one authenticated before a lock ended,
or with a token since replaced, is closed as a revoked device's is, while
it is still replaying its history as once it is registered.

A push that was waiting to be sent when its device was signed out (by a
lock, a clear, or any other sign-out) is not sent.

Nothing approved before the lock takes effect, during it or after the
clear; the asker can ask again. Right after the transaction commits, for
the account:

- a chat invite approved but not yet delivered to its box is finished as
  refused: the initiator gets
  `{"kind":"invite","event":"answer","room_id","peer_device_id","accept":false,"reason":"refused"}`,
  exactly as a decline tells it (for a room with another person's agent,
  that agent is told as when the guest refuses);
- a spawn approved but not yet started fails: the parent gets its
  `spawn_outcome` with `outcome: 'failed'`, `error_code: 'account_locked'`;
  a start still waiting on a wake finds its spawn failed and sends
  nothing, even if the lock was cleared meanwhile. A spawn whose `start`
  is already with the box is left to the box's reply, which settles it as
  ever (the bridge's own lock deals with the session);
- a file transfer approved but not yet released is declined as a user's
  decline is: its bytes go, the sender gets
  `{"kind":"transfer","event":"declined","transfer_id","reason":"Declined: the account is locked."}`,
  the room a notice, and it is never released or used to wake a box.

The delivery pump and the transfer release do the same whenever they meet
such work of a locked account. Pairs approved and links approved or
pre-approved for the account (a starter's link, a claimed pre-approved
code, or an unused one from `matron-admin link-code`, `/link/preapprove` or
`/users/:id/link-code`) are dropped, so a box or a claimant that holds back
until after the clear gets `404 not_found`, never a device.

It is idempotent. A call while the account is locked keeps the lock as it
is (its `since`, `source` and `alert`), answers the same shape with
`already_locked: true`, signs out any client device that has appeared
since (normally none: `devices_revoked` is the number signed out by this
call), turns a switch that was turned back on off again, and sends the
frame again: `bridges_notified` is the number of connected agent sockets
this call sent it to.

`GET /panic` →
`200 {"locked":<bool>,"since":<ms|null>,"source":<string|null>,"alert":<string|null>}`.

### The bridge's side

On a panic, every connected agent socket of the account gets:

```
{"kind":"panic","on":true,"since":<ms>,"source":<string|null>}
```

and on a clear:

```
{"kind":"panic","on":false}
```

`hello_ok` to an agent device of a locked account carries
`"panic":{"on":true,"since":<ms>,"source":<string|null>}`. It is sent on
**every** agent `hello` while the account is locked, including a reconnect
after a journal restart (the journal reads the lock from its database on
each hello), and the key is **absent** whenever the account is not locked.
A bridge that connects after a clear simply gets no key. A bridge reads a
`hello_ok` without the key as "not locked". A lock set or cleared while
the journal is still replaying a reconnecting bridge's history is sent to
it as the frame once its socket is registered.

On `on: true` (the frame or the `hello_ok` key) a bridge must:

- interrupt every running turn;
- refuse new turns from any source (the user, the Coordinator, another
  agent, a routine, an alert), and refuse spawns, chat invites and file
  transfers, until the lock is cleared;
- persist the lock, so it holds across the bridge's own restarts;
- clear it only on `{"kind":"panic","on":false}` or a `hello_ok` without
  the `panic` key.

The bridge keeps its socket: agent tokens go on working, so it hears the
clear. Agents may keep sending their own events.

### What clients see

A device that is signed out:

- Just before the journal closes each of its sockets, it sends that
  socket `{"kind":"panic","on":true,"since":<ms>}`
  (no `source`), then closes it as a revoked device's socket is closed:
  `{"kind":"control","op":"error","code":"revoked"}` and close code 4001.
  A socket still replaying its history when the lock commits gets the same
  before its next batch of history (a device signed out meanwhile gets the
  revoked close the same way).
- Any HTTP request made with a client token of a locked account (a race,
  or a device created by a path that slipped through) answers
  `423 {"error":"account_locked","since":<ms>}`, and the device is signed
  out (its approval keys detached, as above). A WebSocket `hello` with such
  a token gets the auth error's shape,
  `{"kind":"control","op":"error","code":"account_locked","since":<ms>}`,
  then the usual close; the device is signed out. A frame on a client
  socket that was still open gets
  `{"kind":"control","op":"error","code":"account_locked","ref":<op>,"request_id"?:<id>,"since":<ms>}`
  (`request_id` echoed when the frame had a well-formed one, as for an
  `agent_request`), then the panic frame and the revoked close above.
- A request authenticated before the lock whose body arrives after it is
  refused the same way, `423 {"error":"account_locked","since":<ms>}`,
  before the route acts on the body; the device is signed out.
- Sign-in, link and pair refusals (below) are
  `423 {"error":"account_locked","since":<ms>}`.

A frozen device gets the same refusals with `"unlock":true` added, and is
never signed out by them:

- Each of its open sockets at the lock gets
  `{"kind":"panic","on":true,"since":<ms>,"unlock":true}`, then
  `{"kind":"control","op":"error","code":"account_locked","since":<ms>,"unlock":true}`,
  then an ordinary close (not 4001, no `revoked` error). A socket still
  replaying its history gets the same before its next batch.
- A `hello` gets
  `{"kind":"control","op":"error","code":"account_locked","since":<ms>,"unlock":true}`
  and the usual close. A frame on a socket that was still open gets
  `{"kind":"control","op":"error","code":"account_locked","ref":<op>,"request_id"?:<id>,"since":<ms>,"unlock":true}`
  and an ordinary close. No socket of a frozen device stays open while the
  account is locked.
- Every HTTP request answers
  `423 {"error":"account_locked","since":<ms>,"unlock":true}`, including
  one whose body arrives after the lock, **except** `POST /approvals/nonce`
  and `POST /panic/unlock`, which work. Those two are all a frozen device's
  token can do: `GET /approval-keys` is 423 as well (the app signs with the
  key it already holds), and so is any other method on those two paths.

A client should treat `account_locked` in any status's body or any control
error as "this account is locked": show it and stop retrying. Without
`unlock: true` nothing it can do unlocks the account, and it signs out
locally. With `unlock: true` it keeps its token and its key and can offer
to unlock.

### What the journal refuses while locked

For the locked account only. Every refusal comes before anything is sent
to a box, and where the journal first wakes an asleep box and waits for
it, the lock is checked again after the wait.

| Path | Refusal |
|---|---|
| `POST /login` | `423 {"error":"account_locked","since"}` at once, before the password is checked, whether it is right or wrong; not counted toward the sign-in lockout. So the answer says, to anyone, that the account exists and is locked: by design, it is no password oracle. A lock that commits while the password is being verified is checked again after: 423, no device |
| `POST /login/2fa`, `/login/2fa/setup`, `/login/2fa/enable` | `423 {"error":"account_locked","since"}` once the ticket is known, before the code is checked or counted. A ticket issued before the lock was dropped by it (`401 two_factor_ticket_invalid`) |
| `POST /password/reset` (completing an email reset) | `423 {"error":"account_locked","since"}`, checked once the token is known to be valid (an invalid one answers `400 invalid_token` as ever), and again after the new password is hashed; the token is left unused for after the clear |
| `POST /link/claim` (a starter's code or a pre-approved one) | `423 {"error":"account_locked","since"}`; the code is left as it was |
| `POST /link/poll` for a link claimed or approved before the lock | `423 {"error":"account_locked","since"}`; the link is spent, no device is made |
| `POST /pair/claim` for a pair approved before the lock | `423 {"error":"account_locked","since"}`; the pair is spent, no device is made |
| any request or `hello` with a client token of the account (`/link/start`, `/link/approve`, `/pair/approve`, consent taps, every other route) | see *What clients see*; a frozen device's `POST /approvals/nonce` and `POST /panic/unlock` are not refused |
| the Coordinator's `POST /consent/answer` (spawn, chat or transfer), approve **and decline** | `403 {"error":"forbidden","detail":"account_locked","since"}`, after the ownership and role checks, before the consent switch. `GET /consent/pending` is not refused for the lock: it answers as the switch says (the lock turned it off: `403 {"error":"forbidden","detail":"consent_disabled"}`) |
| an approval of a spawn, chat or transfer ask by any path (the answer itself, user or Coordinator) | `403 {"error":"forbidden","detail":"account_locked","since"}`; the ask stays waiting |
| a spawn approved before the lock whose `start` has not gone out | not sent, no box woken; the spawn fails with `error_code: 'account_locked'` (above) |
| an approved chat invite not yet delivered | refused, the initiator told `refused` (above); never delivered, after the clear either |
| an approved file transfer not yet released | declined, the sender told (above); never released, after the clear either |
| a client's `agent_request` (every method) | `{"kind":"control","op":"error","code":"account_locked","ref":"agent_request","request_id","since"}` |
| Coordinator `session_control` | `{"kind":"control","op":"error","code":"forbidden","ref":"session_control","request_id","detail":"account_locked","since"}` (after the existing checks); locked (or the box protected) during the wake wait: nothing is sent, and the result frame is `{"kind":"session_control","event":"result","request_id","ok":false,"error":{"code":"forbidden","detail":"account_locked"}}` (`protected_device` for protection); a carry-on not sent records no `coordinator_carry_on` |
| a routine's fire (scheduled, triggered or `POST /routines/:key/run`) | not sent, never retried; `last_outcome` (and the `fired` marker's `outcome`) is `account_locked`, and `run` answers `202 {"delivered":false,"reason":"account_locked"}`. The lock is checked first, ahead of `no_coordinator` and `protected_device` |
| `POST /alerts/alertmanager` | `202 {"delivered":false,"reason":"account_locked"}`, not sent; checked first, ahead of `no_coordinator` and `protected_device` |
| a mission hand-over's session start | `start_session: {"status":"refused","reason":"account_locked"}`; the hand-over itself still goes through |
| a talk request's **New session** | no start is sent; the guest's card reads "Couldn't start a session: account_locked. Pick another option." A lock that commits while the start is with the box: the session it reports is not invited, and the talk goes back to the guest's choice with the same line |
| inviting a guest box of the account on accepting a person-room ask or a talk request (on one journal or across journals) | `409 {"error":"conflict","blocked_by":"account_locked"}`; the ask stays as it was |

`POST /password/forgot` is left as it is, so its answer for a locked
account is the same as for any other (no oracle): the mail goes out as
usual. Completing the reset is refused (above) until the lock is cleared.
The web admin's `/users/*` routes act on the account as before.

### Unlocking from a frozen device

`POST /panic/unlock` with a device token (client devices only: **403**
`forbidden` for an agent) and the body `{"approval": {statement,
signature}}`. The route is there whether or not the panic token is
configured. The statement is an `account` statement (*Account actions*)
over

```
{"op":"clear_panic","since":"<the lock's since, in decimal>"}
```

signed by an approval key attached to the calling device that was
enrolled at least 24 hours before the lock, over a nonce from
`POST /approvals/nonce`. Freshness is the nonce (five minutes, one
use) and the `signed_at` window, as for every statement; `since` ties the
statement to this lock, so one signed for an earlier lock does not clear a
later one (`approval_invalid`, `mismatch`).

In order:

- An account that is not locked: **409** `{"error":"not_locked"}`, signed
  or not.
- A calling device that is not frozen (no key attached, or none old
  enough): it never reaches the route. It is signed out and answered
  `423 {"error":"account_locked","since"}` without `unlock`, as on any
  other route, and `401` from then on.
- A frozen device with no `approval` in the body, or with a statement
  signed by a key attached to it that is younger than 24 hours before the
  lock (beside the older one that froze it): **403** `approval_required`.
  A signature by a key that counts is always needed, whatever keys the
  account has.
- Any other invalid statement: the usual
  **400** `{"error":"approval_invalid","reason"}`, nonce unspent. It counts
  towards the lockdown: two with a reason that counts (a signature that
  does not verify, a malformed statement, an unknown key, another device's
  key) within ten minutes sign the frozen device out, and the lock stays.
  With no frozen device left, only the host can clear it.

```
200 {"ok":true,"locked":false,"devices_revoked":<int>,"token":"<new device token>"}
```

In one transaction with the check, the lock is cleared and every **other**
client device of the account is signed out, another frozen one included
(as a device signing itself out: approval keys detached, not revoked);
`devices_revoked` is how many. Then their sockets are closed as a revoked
device's are (`{"kind":"control","op":"error","code":"revoked"}`, 4001, no
panic frame), and `{"kind":"panic","on":false}` goes at once to each
connected agent socket of the account that was told it was locked (the
periodic sweep below then has nothing left to send).

The unlocking device gets a new token in the same transaction: `token`
replaces the one it had, which answers `401` from then on, so no client
token that existed at the lock survives it. The device itself (its id,
name, approval keys and push registration) is unchanged, and it works
again at once with the new token. The client **must** store `token` in
place of its old one. If the response is lost, the lock is cleared but the
device holds a dead token: it signs in again (a new device), re-attaches
its key to that new device (`POST /approval-keys/attach`, signed by the
key itself), and then the owner revokes the old device row
(`POST /devices/:id/revoke`, signed, or with the password and a code).
In that order: revoking a device revokes the keys still attached to it.

Nothing else is restored: the consent switches stay off, and what the
lock refused, failed or declined stays so.

### Clearing on the host

On the journal host:

```
matron-admin panic status <user>   # alice: locked since <ISO time> (source: "…", alert: "…") | alice: not locked
matron-admin panic clear <user>    # clears it; on an account that is not locked says so and exits 0
```

The CLI writes the database; it has no connection to the running journal.
The journal reads the lock from the database at every check, so sign-in
and the rest work again at once, and its periodic sweep (the one that
closes revoked devices' sockets, every 60 seconds; this is its first step,
apart from the rest, so nothing else in the sweep can skip it) sends
`{"kind":"panic","on":false}` once to each connected agent socket of an
account whose lock it had announced and that is now cleared, and only to
sockets that were told it was locked (by the frame or `hello_ok`'s key);
a socket that already had the clear (a reconnect cleared mid-replay gets
it as soon as its replay ends) does not get it again. A journal restarted
in between announces nothing: a bridge reconnecting gets a `hello_ok`
without the key.

Nothing else is restored: client devices sign in again (and re-attach
their approval keys), and the Coordinator's consent switches stay off
until the owner turns them on again. With the clear, the CLI signs out
every client device still signed in (the frozen ones), as a device signing
itself out (approval keys detached, not revoked), and prints how many: no
client token that existed at the lock survives a clear, by either way.

### Security events

Two events in the security event feed:

- `panic_locked`: when `POST /panic` locks an account that was not
  locked. `target` is the request's `source` (at most 200 characters, or
  null), `decided_by` is `journal`, the device fields are null and
  `source_ip` is the caller's. A call while locked records nothing new.
- `panic_cleared`: `matron-admin panic clear` on a locked account,
  `decided_by` `admin_cli`, no device; or a signed `POST /panic/unlock`,
  `decided_by` `user`, the device fields the unlocking device's.

Each device the host's clear signs out gets a `device_revoked`
(`target` `device:<id>`, `decided_by` `admin_cli`, no device).

Each client device signed out by a panic (or later, on its token's use
while locked, or by an unlock from another device) also gets a `device_revoked` (`target` `device:<id>`,
`decided_by` `journal`, no device), and each consent switch the panic
actually turned off a `consent_switch_changed` (`spawns`, `transfers`, `own_box_transfers`,
`decided_by` `journal`). `source` is the watcher's own text: it goes into
a line only as `target`, JSON encoded like every other field. `alert` is
stored and read back by `GET /panic`, never written to a line.

## User settings

`GET /settings` (either device kind) → `{notices: boolean, auto_approve_coordinator_spawns: boolean, auto_archive_days: integer, coordinator_avatar: string | null, display_mode: 'quiet' | 'standard' | 'developer', time_zone: string | null}`. `display_mode` is how much of Matron's working the person sees on every device; it changes only what is shown, never what is approved. No choice yet reads as `quiet`.
`PATCH /settings {notices?, auto_approve_coordinator_spawns?, auto_archive_days?, coordinator_avatar?, display_mode?, time_zone?}` (or `PUT`; client only, else **403**;
an empty object, an unknown key, a non-boolean switch or an `auto_archive_days` outside
0–3650, or an invalid `time_zone` gives **400**) → the new view.

`time_zone` is the user's home zone, `null` until set. Supply an IANA name
such as `America/New_York` (up to 64 characters, accepted by Intl, containing
letters and without a leading sign). Explicit `UTC` is valid. The journal
uses the home zone and a short zone label for sign-in and approval key
notices, keeping the previous UTC format until a home zone is set.
Briefing refreshes use the home zone or `Europe/London`. Changing the home
zone leaves existing routines on their saved schedules and zones.

`auto_archive_days` is the auto-archive
idle window (see *Archived conversations*), default 30, `0` = off. `notices` — "Send things I need to
read to For you" — defaults to `true` (no row reads as `true`). While on,
bridges add the notices block to new sessions' instructions, and the
unseen lists (`GET /unseen`, the nudge) skip what an open item already
covers: an open item awaiting the user is not listed, and a conversation
with one has no `final` entry. Prompts, permission asks and failures are
listed either way. A change is sent live to every socket of the user as
`{kind: 'control', op: 'settings', settings}`; `hello_ok` carries the
current view, so nothing needs replaying.

`people_chat: {own, theirs, posts}` is how much the person's agent may do in
their people chats ("Safety levels"): `own` is `anything`, `asks` or `files`,
`theirs` `files` or `never`, `posts` `itself` or `ok`. Not set yet reads as
`anything`, `files`, `itself`; a stored value that can't be read as `files`,
`never`, `ok`. `PATCH` takes all three together, else **400**. `people_chat_with:
[string]`, read only, has the display names of the contacts it counts for: those
whose journal is on the operator's list with the key they are pinned to now. It
isn't sent again when that changes, so an app reads it when it shows it. Both are
there only for a client, and only for a person `MATRON_PEOPLE_CHAT_SESSION`
covers; `hello_ok.features` then has `people_chat_settings: 1`. For anyone else
`people_chat` is an unknown key. Less counts at once, also for a running turn;
more from the next turn on. Set to `never`, `theirs` ends every request of the
other person that the person said yes to and that isn't over, for good.
`people_chat_needs_update: true`, read only and left out otherwise: the least
counts until the person's computer has a newer bridge, in one of those chats, or
in a new one when there is none. It is sent again when that changes.

`coordinator_avatar` is the media ID for the user's Coordinator picture.
Upload the image with `POST /media` and set the field to the returned
`media_id`. The blob must belong to the user, have content type
`image/png`, `image/jpeg` or `image/webp`, and be at most 512 KiB (524,288 bytes).
`null` is the default and clears the picture. The user's devices can fetch
the image from `GET /media/:id` or `GET /media/:id/preview` under the normal
media read rules. Replacing or clearing the picture releases the previous
blob for normal retention if nothing else references it.

An invalid avatar returns **400** with one of these `error` codes.

- `invalid_coordinator_avatar` for a value other than a non-empty string or `null`.
- `coordinator_avatar_not_found` for an unknown blob or one owned by another user.
- `coordinator_avatar_invalid_type` for any other content type.
- `coordinator_avatar_too_large` for a blob above the size limit.

`auto_approve_coordinator_spawns` defaults to `false`, also for existing
accounts. The name is historical: it covers the Coordinator's own spawn
requests and its own chat invites (`agent_invite`). When enabled, requests
from the current Coordinator conversation are approved automatically with
Coordinator consent enabled and neither device user-only. A spawn goes only
onto the user's own online box, with a live registered socket. A chat invite
does not need its target online: the approved invite is delivered when the
target connects, and a sleeping box is woken. The card and tracker item are
filed and the `delivered` ack sent first, so a failed automatic approval
leaves the card for a manual answer. A join request (`agent_join`) is never
approved automatically. Spawns and chat invites share one hourly ceiling.
The ask's causes must resolve through the existing own-ask rules to a verified
non-routine root: the user's words or an item comment/tap. Missing, unverified
and routine causes retain the normal approval flow; routine envelopes,
verification and routine caps are not waived.

This opt-in loosens the daily approval policy: automatic approvals bypass the
rolling daily cap and instead have a ceiling of 60 per user per rolling hour
(spawns and chat invites together).
At that ceiling, requests wait for an answer as usual. Automatic approvals
remain in ordinary decision history and count toward the daily cap for later
`/consent/answer` approvals. Transfer caps are unchanged.

The card and consent item are filed before the pending acknowledgement and
the shared approval flow. Successful approval closes the item, records the
verified cause and reason `auto-approved (Coordinator)`, emits the usual
`consent_decision` (with `auto: true`; the journal marks the automatic path
itself, and `POST /consent/answer` rejects that reserved reason with **400**)
and spawn outcome, and skips the consent nudge. A failed
claim or decision-history write leaves the card available for an answer.
Asleep targets retain their
wake and consent flow. Other conversations and chat invites are unchanged.
Apps may briefly display or notify the card before it closes. The setting is
included in existing settings and hello frames; no client polling is added.

## Default model and effort

The user's default model and default effort for NEW chats, set in the
apps' Settings and applied by every bridge (`src/defaults.js`,
`src/defaults-http.js`). Two nullable columns on `user_settings`,
`default_model` and `default_effort`; `null` (or no row) means "use the
box's own default" (the bridge's `MATRON_DEFAULT_MODEL` /
`MATRON_DEFAULT_EFFORT`).

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /defaults` | client or agent | — | 200 `{default_model: string\|null, default_effort: string\|null}` (both `null` with no row) |
| `PUT /defaults` | client or agent | `{default_model?, default_effort?}` — any subset | 200, the full new state in the `GET` shape |

An agent may write too: a bridge does when the user answers "Yes" to its
"Use High for new chats too?" prompt after a chat changes its effort or
model. On `PUT`, an absent key is left as is; `null` or `""` clears either
field, and so does `"default"` for the model. Values are trimmed and
lowercased, and stored that way:

- `default_model`: at most 64 characters matching
  `^[a-z0-9][a-z0-9.-]*(\[1m\])?$` — an alias (`opus`, `opus[1m]`,
  `sonnet`, `sonnet[1m]`, `haiku`, `opusplan`, `fable`) or a full name
  (`claude-opus-5-5`). Anything else is 400 `{error: 'bad_model'}`. The
  journal does not know each box's model list; a bridge ignores a value it
  cannot use.
- `default_effort`: one of `low`, `medium`, `high`, `xhigh`, `max`; else
  400 `{error: 'bad_effort'}`.

A key outside those two is 400 `bad_request`. Nothing is written on a 400,
even when the other key was valid. An empty body, or values equal to the
stored ones, is a 200 no-op.

**Live frame.** A `PUT` that changed something sends
`{kind: 'defaults', default_model, default_effort}` (the full new state) to
every live socket of the user — client AND agent sockets, unlike the
client-only settings frames. It is not a journal event and nothing replays
it: an app reads `GET /defaults` when its Settings open, a bridge on every
`hello_ok`.

**Precedence on the bridge** (Claude sessions only; Codex ignores both).
A new chat's model: an explicit pick (the new-chat picker, `--model`) → the
conversation's persisted model (a resume) → the user's `default_model`, if
the box offers it → the box's `MATRON_DEFAULT_MODEL` → the bridge's
fallback. Its effort: an explicit pick → the persisted effort → the user's
`default_effort` → the box's `MATRON_DEFAULT_EFFORT` → Claude Code's own
default.

## Box avatars

`PUT /devices/:id/avatar` uses a client token and accepts
`{avatar: "<media_id>"}` or `{avatar: null}` to clear the picture. It
returns **200** with `{device_id, avatar}`. Upload the image with
`POST /media` first. The blob must belong to the user, have content type
`image/png`, `image/jpeg` or `image/webp`, and be at most 512 KiB (524,288 bytes).
Clients can fetch the image from `GET /media/:id` or `GET /media/:id/preview`
under the same media read rules as for the Coordinator picture.

Unknown devices, devices owned by another user, and private boxes hidden
from a filtered agent return **404** `not_found`. Agents targeting a visible
device receive **403** `forbidden`. A client targeting a device of its own
that is not an agent box receives **400** `not_agent_device`. Avatar input
errors return **400** with one of these codes.

- `invalid_box_avatar` when the object lacks the `avatar` field, has extra
  fields, or supplies a value other than a non-empty string or `null`.
- `box_avatar_not_found` for an unknown blob or one owned by another user.
- `box_avatar_invalid_type` for any other content type.
- `box_avatar_too_large` for a blob above the size limit.

Agent entries in `GET /devices`, `GET /roster`, `GET /snapshot` and client
`hello_ok.agents` carry the media ID as `avatar`, or `null` when unset.
The lists follow their existing visibility rules. A changed value sends
`{kind:'box_avatar', device_id, avatar}` to the user's live client sockets.
The frame has no journal sequence and is never replayed.

Retention protects the current avatar blob. Replacing or clearing the
picture, or revoking the box, releases the previous blob for normal
retention when no other references remain.

## Box defaults

Per-box defaults for new sessions (spec: matron-bridge
`docs/specs/box-defaults.md`; `src/box-defaults.js`,
`src/box-defaults-http.js`): the agent, model and effort a session started
on one agent box gets when nobody names them. Three nullable columns on
`devices` (agent devices only); `null` means "the bridge's own fallback"
(`MATRON_DEFAULT_AGENT` / `_MODEL` / `_EFFORT`).

| Route | Who | Body | Returns |
|---|---|---|---|
| `GET /devices/:id/defaults` | client or agent | — | 200 `{device_id, default_agent, default_model, default_effort}` (each a string or `null`) |
| `PUT /devices/:id/defaults` | client or agent | `{default_agent?, default_model?, default_effort?}` — any subset | 200, the full new state in the `GET` shape |

Any of the user's devices may read or write any of the user's agent boxes —
the apps from Settings ▸ Devices, the Coordinator from chat through its own
bridge's token — except that an ordinary agent gets 404 for a private box
(see "Device privacy"). `:id` must be one of the user's devices: unknown or another
user's is 404 `not_found`; the user's own client device is 400
`{error:'not_agent_device'}`. Values are trimmed and lowercased:

- `default_agent`: `claude` or `codex`; else 400 `bad_agent`.
- `default_model`: the `/defaults` shape (≤64,
  `^[a-z0-9][a-z0-9.-]*(\[1m\])?$`) — a Claude alias on a Claude box, a
  Codex model id on a Codex box; else 400 `bad_model`.
- `default_effort`: `minimal` (Codex only) `low` `medium` `high` `xhigh`
  `max` (Claude only); else 400 `bad_effort`. A bridge ignores a level its
  box's agent cannot run.

`null` or `""` clears any of them, and so does `"default"`. A key outside the three is 400 `bad_request`. Nothing is written
on a 400. **Changing `default_agent` without sending `default_model` in the
same request clears the model** (an `opus` default means nothing on a Codex
box); effort is kept. An empty body or unchanged values is a 200 no-op.

**Live frame.** A `PUT` that changed something sends
`{kind: 'box_defaults', device_id, default_agent, default_model,
default_effort}` (the full new state) to the user's client sockets and to
that box's own sockets — not to the user's other boxes. Not a journal event;
nothing replays it: the box reads its values from `hello_ok`'s
`box_defaults` on every connect, an app from `GET /devices`'s `defaults`.

**Where they show.** `hello_ok.box_defaults` (agents), `GET /devices` and
`GET /roster` agent entries as `defaults: {agent, model, effort}`, and
`spawn_targets` boxes as `defaults` (preferring the bridge's reported
effective block — `box_status`'s `defaults`).

**Precedence on the bridge**, for a session that starts fresh (spawn, New
Chat, `/start`, `/workdir`):

- agent: explicit (`spawn_request.agent`, picker, `--codex`) → the box's
  `default_agent` → `MATRON_DEFAULT_AGENT` → claude. A box default of codex
  on a box that cannot run Codex falls back to claude.
- model, Claude: explicit → the box's `default_model` (only when its
  default agent is claude) → the user's `default_model` (`/defaults`) →
  `MATRON_DEFAULT_MODEL` → fable; the Fable-limit fallback applies on top.
- model, Codex: explicit → the box's `default_model` (only when its default
  agent is codex) → Codex's own config.
- effort: the same chain as the model, per agent.

Resumes keep the agent, model and effort persisted with the session;
changing a default never touches a running or sleeping session.

## Box integrations

Agent and client sockets always receive `hello_ok.features.integrations_v1: true`.
An agent reports for its own box with `{op:'integrations_report', v:1, services, tools}`.
Each report replaces both lists. A client gets `forbidden`. An unsupported version,
missing list, or more than 64 entries in either list gives `bad_request` and
preserves the previous report.

- Services carry `{id, agent, name, connected, checked_at, when, access, blocked}`.
  `agent` is `claude` or `codex`. `connected` is boolean or null and
  `checked_at` is epoch milliseconds or null. `access` is `read`, `write`,
  `unknown`, or null. `blocked` is `agent_too_old`, `hooks_off`, or null.
- Tools carry `{id, name, description, when, needs_key}` with boolean `needs_key`;
  `description` may be null, which reads as an empty text.

`when` is `off`, `per_chat`, or `every_chat`. Unrecognized `when`, `access`,
and `blocked` values become `unknown`. IDs use 1–64 characters from `[a-z0-9_.-]`.
Names and descriptions are stripped of control and bidi characters, trimmed,
and capped at 80 and 200 characters respectively. Malformed rows and extra
fields are dropped. The first valid service per `(id, agent)` and tool per
`id` wins.

`GET /box-integrations` answers `{boxes: [{device_id, name, reported_at, services,
tools}]}`. (`/integrations` is something else: the services that post into
Matron.) It accepts client tokens only and
returns the caller's own boxes under the same visibility rules as `GET /devices`.
A box without a report has `reported_at: null` and empty lists. Each box's report
is stored independently of `box_status` and deleted with the device or account.
Changes send `{kind:'box_integrations', device_id, reported_at, services, tools}`
to the owner's live client sockets. Identical reports only refresh the receipt
timestamp, at most once per minute, without a live frame. Receipt times are epoch
milliseconds.

### A switch per service

The owner can say when a box uses a service. A bridge and the journal agree on
this with the feature `integrations_settings_v1`: a `hello` that lists it in
`features` gets `hello_ok.features.integrations_settings_v1: true`.

The journal keeps one record per box, `{rev, services: [{id, agent, when}]}`,
`when` being `off`, `per_chat` or `every_chat`. `rev` grows by one on each real
change and is 0 with an empty list when nothing was ever saved. The record is
deleted with the device or account.

`PUT /box-integrations/:device_id/services/:id` with body `{agent, when}`
changes one service and answers `{device_id, rev, services}`, the full record.
`when: null` removes the service from the record, so the box's own
configuration counts again. A value already saved changes nothing.

- Client tokens only; an agent or integration token gets 403 `forbidden`.
- A device that is unknown, another user's or not a box is 404.
- A missing or unknown `agent` or `when`, or any other key, is 400
  `bad_request`.
- The box's last report must mark that `id` and `agent` `settable: true`, else
  409 `not_settable`. A service with a saved setting also takes `off` and
  `null` when it is no longer settable.

The box gets the record as `hello_ok.integrations_settings: {rev, services}`.
A change sends `{kind: 'integrations_settings', device_id, rev, services}` to
the owner's client sockets and, if that box announced the feature, to its own
sockets. `rev` can go back after a restore from backup, so a bridge applies any
record whose `rev` differs from the one it last applied. It is not a journal
event.

A report may carry `settings_rev` at the top level (the `rev` the box last
applied, or null) and `settable: true` on a service. Both are passed through
`GET /box-integrations` and `box_integrations` frames; a report that differs
only in `settings_rev` is a changed report. `GET /box-integrations` also gives
`settings: {rev, services}` on each box that has a record, so an app can show
what is saved and whether the box has applied it.

## Missions & milestones

A mission (`missions`) is the human-readable record of one piece of work;
milestones (`milestones`) are its checkpoints, each one a link back to
where it happened. Both are journal-owned rows, scoped to the user, and
share the **same per-user `#num` counter as items** — `#63` may be an
item, a mission, or a milestone; there is no separate numbering space.
Mounted like `src/items-http.js` (`src/missions-http.js`). `:id` accepts a
mission id (`ms_…`) or a bare number, resolved within the caller's user.
Device and agent credentials both work; `who.kind` drives the close rules
below.

**Mission-named conversations.** A mission may carry a `name`: an
optional short label, trimmed, at most 80 UTF-16 code units, as JavaScript
counts a string's length (`POST /missions` and
`PATCH /missions/:id`; `''` or `null` means none, and clears it on PATCH).
Longer is refused, never clipped: 400 `{error:'bad_request',
detail:'name_too_long'}`. The mission keeps the whole name; a conversation
title built from it cuts it to 20 with `…` (below); a non-string or one carrying a control character
is 400 `detail:'bad_name'`. Every mission row carries `name` (`null` when
unset).

A conversation's `title` is composed by the journal. The bridge's own
title (`{marker }[xx] {topic}`, as `convo_upsert` sends it) is stored as
`auto_title`, with its session short and marker parsed beside it. While the
conversation has a current mission and its title has a short, `title` is
`{marker }[xx] {label}` — the label is the mission's `name`, else its
title, cut at a word boundary to at most 20 characters with `…` when cut —
followed by ` · {role}` (a role over 12 characters, saved under an older cap, is cut to 12 with `…`) when the conversation set a role on that mission
(`POST /missions/:id/join` with `role`), so conversations sharing one
mission read apart (`[ab] Site redesign · hub`, `[cd] Site redesign · Track D`);
otherwise `title` is `auto_title`, exactly as before. Never mission-named:
the journal's own conversations, sub-chats (`parent_convo_id` set), rooms
(agent-chat, spawn and person rooms, or any title carrying the `↔️`/`🔗`
room marker), titles without a `[xx]` short, and — for a conversation not
itself private-owned — a mission born on a private box. The `[xx]` shape is
kept, so every short parser (spawn room tags, the apps' session tag) reads
the composed title unchanged; push alerts and search read it as well.

The journal recomposes on every titled `convo_upsert`, mission create
(attach), join (including a role change on the current mission), leave
(including the move of current to another mission),
a spawn joining its child to a mission, and a mission `title` or `name`
edit (every conversation whose current mission it is). A change appends a
`convo_meta` into that conversation (sender `journal`, the same payload as
`convo_upsert`'s: `{title, auto_title, parent_convo_id, agent_device_id,
repo}`, plus `mission_num`: the number of the mission that now names the
conversation, `null` when none does); nothing is appended when the composed
title did not change. Only these journal recompositions carry `mission_num`;
a `convo_upsert`'s own `convo_meta` leaves the key out, and a client keeps
the value it has. A move between two missions whose labels compose the same
title appends nothing, so the number refreshes with the next `/snapshot`.
Existing rows are backfilled at upgrade (`auto_title` = the stored title),
then every eligible conversation already on a mission is recomposed once
(`user_version` 2) — without a `convo_meta` per conversation: apps pick the
new titles up from `/snapshot`.

There is **no auto-create**: `POST /milestones` on a conversation with no
mission is refused — `409 {"error":"conflict","blocked_by":"no_mission"}`
— rather than minting one implicitly. `mission_start` (`POST /missions`)
is the only way in.

A conversation may be linked to **many** missions (spec
2026-09-30 projects & mission links §3). The `mission_conversations` table
holds one row per (mission, conversation): `how` it was made (`origin |
joined | spawned | inherited | backfill`), `joined_at`, and `ended_at`
(`null` = active). Exactly one active link is **current**, or none;
`conversations.mission_id` is the pointer to it (invariant: a non-null
pointer always has an active link), and it is where `POST /milestones` and
new items go by default. The pointer changes only through create (origin),
join, leave, spawn and inheritance.

A conversation gains a link by `POST /missions` (its origin, unless
`attach: false`), `POST /missions/:id/join`, a spawn that named the mission
(`spawn_request` `mission_num`, named or — when none is named —
inherited from the asking conversation; `how: spawned`, see "Spawning onto
a mission"), and **inheritance** — a sub-chat takes its parent's *current*
mission at creation (`how: inherited`), and never afterwards. Inheritance is a way into a mission, so
two of join's gates apply: the mission must be `open`, and **visible to the
creating device** under *Visibility* (a private-owned parent, or a public
parent joined to a private-origin mission, is refused for an ordinary
agent). There is no cap gate: **sub-chats never count toward the 200**. A
child that fails a gate starts with no mission.

**Cap.** `CONVOS_MAX = 200` counts a mission's *active* links from
*top-level* conversations (`parent_convo_id IS NULL`). Ended links and
sub-chats never count.

**Backfill.** On the first start after this change, while the link table
is empty, the journal writes one active link per current pointer (`origin`
when the mission was born there, `inherited` for a sub-chat, else `joined`;
`joined_at` from the conversation's earliest `created`/`joined` marker for
that mission, else the later of the two creation times), then one ended
`backfill` link for every other (mission, conversation) pair a milestone or
an item records, from its first to its last trace (items filed by the
Coordinator conversation are skipped: filing an item into a mission never
links it). Pairs that left no trace
cannot be recovered. It never runs again once any link exists. A separate
heal pass runs on every start: any conversation whose current pointer has
no active link (written by older code, e.g. after a rollback) gets one back
— a new `backfill` link, or its ended link reactivated with its `how` kept.

A mission is **unassigned** while it is `open` and its `conversations`
count (active top-level links) is `0` — typically one the Coordinator
created with `attach: false`. That count is **not** the length of `GET
/missions/:id`'s `conversations[]` array (see below): a mission can read
`conversations: 0` while its detail still lists a sub-chat or a history
row, so `conversations: 0` must not be read as "the array is empty" —
check the array itself. Clients derive "unassigned"; there is no column.

### Routes (Bearer, either device kind)

| Route | Body / query | Returns |
|---|---|---|
| `POST /missions` | `{title, name?, body?, convo_id, attach?: boolean, project?, shared_seen?}` + optional `Idempotency-Key` (also served at `POST /missions/create`) | 201 `{mission}`. If `convo_id` already has a mission: 200 that mission with `existing: true`, nothing changed — or **404** if that mission is invisible to the caller (see *Visibility*). Attaches the conversation, repoints its unassigned items (each repointed item's own `updated_at` is bumped too, so `GET /items?since=` learns it gained a mission). With `attach: false`: always a new mission (201; a replay 200), `origin_convo_id` = `convo_id`, and neither the conversation nor its items are touched — no `existing` short-circuit. Either way, on a genuine 201 the `created` mission marker is still appended into `convo_id` — provenance of where the mission was born, independent of whether it was ever attached there. A non-boolean `attach` is 400. Optional `project` (id, `#n` or `n`) files the new mission: 404 for a project the caller cannot see, 409 `{blocked_by:'project_closed'}`, 400 on a non-string/non-number; ignored on the `existing: true` answer. |
| `GET /missions` | `?state=open\|closed` (omit = both), `?since=<ms>`, `?scope=mine\|shared` (shared: neither `state` nor `since`; rows carry `owner`) | `{missions:[…]}` with per-row counts: `open_items`, `needs_you` (open and awaiting user), `conversations`, `milestones`, `last_milestone` `{num,title,kind,created_at}`. Sorted `last_milestone_at DESC NULLS LAST`, then `created_at DESC` — for a filtered (ordinary agent) caller this is the SIEVED last-milestone timestamp (the same sieved subquery the `last_milestone` field itself uses), so the order never disagrees with the row shown; an owner or private agent sorts on the stored column, which is the same thing. Rows also carry `project_id`, `project_num`, `activity` and `last_activity_at` (see *Activity*). `conversations` is the number of **active top-level** links. `?scope=shared` rows carry `project_id: null, project_num: null`, plus `access`, `for_you` and `owner_project` (see *Shared with you: project, access and Needs-you*). |
| `GET /missions/:id` | `?subchats=1`, `?history=1` | `{mission, milestones:[…] newest first, items:[open items], conversations:[{id, title, auto_title, box, state, parent_convo_id, current, how, joined_at, ended_at, subchat_count, other_missions, status?}]}`. By default only **active** links, ordered by `joined_at`; `?history=1` appends the ended links after them (each with its `ended_at`); the two orderings never interleave. A sub-chat whose parent (or nearest linked ancestor) is also linked is **folded**: counted in that ancestor's `subchat_count` and left out of the list — `?subchats=1` lists them too (folding runs separately within the active group and the history group, so an ended sub-chat never folds into an active row); the two flags combine. A sub-chat whose parent is not linked stands as its own row. **This array can be longer than the mission's `conversations` count**: that count is active top-level links only, while the array also lists an unfolded sub-chat whose parent isn't linked, and — with `?subchats=1` / `?history=1` — folded sub-chats and history rows too; never assume `conversations === conversations[].length`. `parent_convo_id` is `null` when the caller cannot see the parent (an ordinary agent and a private-owned parent) — for that caller, `null` means "no parent, or parent hidden", not "no parent" (see *Visibility → Links*). `other_missions` is `[{id, num, title, current, active, joined_at, ended_at}]`: the listed conversation's links to *other* missions (for "also on #N" / "moved to #N"), current first, then active, then ended newest first, at most 5; for an ordinary agent a private-origin mission is left out. `status` is the session header (own-user view only). |
| `GET /missions/:id` (shared) | `?subchats=1` (honoured; `?history=1` is ignored — a colleague has no members table to reconcile) | `:id` must be `ms_…` (a colleague's number is not resolvable) of a mission visible under *Shared visibility*; mission detail with `owner`; the conversation rows' `conversations` count (active top-level links) can likewise be less than `conversations[].length` once `?subchats=1` unfolds sub-chats, and `parent_convo_id` is `null` when the viewing colleague cannot read the parent under the shared rule; `PATCH`, `join`, and `close` on it are all **403 `forbidden`** |
| `PATCH /missions/:id` | `{title?, name?: string\|null, body?, status?: string\|null, project?: id\|"#n"\|n\|null, shared_seen?, convo_id?, health?, due?, plan?: [{title, due?}]\|null}` | 200 `{mission}`; 400 on a bad field (see *Status*, *Health and due date*, and *Future steps*); 409 `{blocked_by:'closed'}`. `project` files or (`null`) unfiles the mission — same 404/409 `project_closed`/400 as on create — and is the one change a **closed** mission still accepts (any other field on a closed mission is 409 `closed`). The `updated` marker carries `project_changed: true` when the project changed. **The Coordinator's moves are always sieved:** when an agent sends `project` and names the user's Coordinator conversation as `convo_id`, the move runs under the agent privacy sieve even if the Coordinator's own device is private — a private-origin mission is 404, and so is a private-origin target project. Without `project`, or from any other caller (the same device naming another conversation or none, a client), nothing changes: a private device's agent still files its own private work. |
| `GET /missions/:id/files` | `?before=<cursor>&limit=<n>` | 200 `{total, rows, next_before}` for the owner's apps and agents (see *Mission files*). 403 for a mission shared with the caller. 404 for a missing or invisible mission. |
| `POST /missions/:id/join` | `{convo_id, role?}` | 200 `{mission}`, plus `role` (the stored role, or `null`) when the request carried `role`. `role` is the conversation's role on this mission, shown after the mission label in its title: a string, trimmed, with format characters (zero-width and bidi controls such as U+202E; U+200C/U+200D kept inside the role, dropped at either end) stripped and inner whitespace folded, then at most 12 characters; `''`, `null`, or a string left with only joiners and spaces clears it; absent leaves it unchanged. It belongs to this link, so it does not follow the conversation onto another mission, and it comes back when the conversation returns. Setting a role on the current mission recomposes the title (no marker). Any other type, or a string with a C0/C1 control or U+2028/U+2029 left after trimming (the mission name's rule: edge whitespace such as a trailing newline is trimmed first), is 400 `{error:'bad_request', detail:'bad_role'}`; a longer string is 400 `{error:'bad_request', detail:'role_too_long'}`. Adds a link — or reactivates an ended one, keeping its original `how` unless that was `backfill` (or `joined`, when the reactivation is a spawn: it becomes `spawned`) — stamps `joined_at`, and makes it **current**. The previous current mission stays active ("also on"): there is **no 409 `other_mission`** any more (an old bridge simply sees 200). Re-joining the current mission is a no-op 200 with no marker. 409 `{blocked_by:'closed'}`; 400 `{error:'bad_request'}` when the mission already has 200 active top-level links (a sub-chat is never refused by the cap). Repoints the conversation's unassigned items. Marker: `joined` for a new or reactivated link, `current_changed` for an already-active one. |
| `POST /missions/:id/leave` | `{convo_id}` | 200 `{mission, current_mission}`. Ends the link (`ended_at`), keeping it as history. Leaving the current one moves current to the most recently joined remaining active link **on an open mission**, else to none (`current_mission: null`). Leaving an already-ended link is a 200 no-op; **404** when the conversation was never linked, or the conversation fails join's gate. Items stay where they are. Markers: `left`, and `current_changed` (for the new current mission) when current moved. |
| `GET /conversations/:id/missions` | | `{missions:[…]}` — every mission the conversation is or was linked to: current first, then other active links newest-joined first, then ended links newest-ended first. Each is a full mission row plus `current`, `active`, `how`, `joined_at`, `ended_at`. Own conversations only; 404 for another user's, an unknown one, or (ordinary agent) a private-owned one. |
| `POST /missions/:id/close` | `{summary, convo_id?}` | 200 `{mission}`, or 409 as in *Closing*, below. `convo_id` (agents only; a client's is ignored) names the closing conversation: **404** unless this device owns it, **403** `{error:'forbidden', detail:'not_coordinator'}` when it is neither on the mission nor the user's Coordinator — see *Closing*. |
| `POST /milestones` | `{convo_id, kind:'user_input'\|'progress', title, body?, mission?}` + optional `Idempotency-Key` | 201 `{milestone, mission}`. `mission` (id, `#n` or `n`; `null`/absent = current) may name any mission this conversation has an **active** link to; anything else — unknown, invisible to the caller, never linked, or ended — is 409 `{blocked_by:'not_linked'}` (one answer, so it is never an existence oracle), and a non-string/non-number is 400. With no `mission`: 409 `{blocked_by:'no_mission'}` if the conversation has no current mission (or its mission is invisible to the caller), 409 `{blocked_by:'closed'}` if the target mission is closed; 502 `{error:'marker_append_failed'}` as before. |
| `GET /milestones?convo=<id>` | | `{milestones:[…]}` newest first — the per-conversation view. 400 without `convo`; 404 for an unknown conversation, another user's, or (for an ordinary agent) a private-owned one. Also works on a colleague's conversation visible under *Shared visibility*. |
| `PATCH /items/:id` | gains `mission: id \| "#num" \| null` | existing route (see "Items" above); moves or detaches the item, gated by the same visibility rule as `GET /missions/:id` — a mission an ordinary agent can't see is never a reachable move target, and is **404**, not 403. A closed mission is still a legal target (see the Items table). Emits the item marker `updated`. |

Errors follow the items routes: 400 on shape/limits, 404 on unknown or
invisible (never 403 — a refusal must be indistinguishable from a mission
that doesn't exist), 409 on state conflicts, 502 when the marker append
fails.

Row shapes: a mission is `{id, user_id, num, state, title, body,
close_summary, closed_by, closed_over_open_items, origin_convo_id,
origin_device_id, created_by, created_at, updated_at, last_milestone_at,
closed_at, status, status_by, status_convo_id, status_updated_at, health, health_by, due, due_by,
closed_convo_id, project_id, project_num, activity, last_activity_at}` plus
the counts listed against `GET /missions` above
(`closed_convo_id` is null when no conversation was named and, for an
ordinary agent, when the closing conversation is private-owned — the same
sieve `status_convo_id` gets); a milestone is `{id,
mission_id, num, kind, title, body, convo_id, seq, device_id, created_by,
created_at}`. Stored columns stripped from the wire: `idem_key` (both
shapes), `status_device_id` (mission — the device that wrote the status,
used only by the privacy sieve) and `user_id` (milestone — always the
caller's own id, so no route reads it back). Query-computed columns such as
`sieved_last_milestone_at` and `status_hidden` (the sort key and the
per-caller status sieve verdict, both internal to `countsSql`/
`sharedCountsSql`) are never returned either. `running_convos`,
`waiting_convos` and `convo_activity_at` (activity inputs computed by
`countsSql`) are never returned.

### Status

A mission carries one **status**: a short markdown paragraph saying where
the work is, what's next and what is blocked — the headline on its card in
the apps. It is overwritten, never appended; there is no history.

- `PATCH /missions/:id {status: "…"}` sets it. The text is trimmed (CRLF
  folded to LF first) and must then be 1–600 UTF-16 code units with no
  control characters other than `\n` and `\t`, and no U+2028/U+2029 —
  else 400 `bad_request` and nothing is written. It combines with `title`
  / `body` in one PATCH. `status` on `POST /missions` is ignored.
- `{status: null}` clears it.
- The four fields are always written together: `status`, `status_by`
  (`'user'` for a client, `'agent'` for an agent), `status_convo_id`,
  `status_updated_at` (ms; the same instant as the new `updated_at`; null
  when cleared).
- `status_convo_id` comes from an optional `convo_id` in the same body. It
  is recorded only when the caller is an agent, the conversation belongs to
  the caller's user, and — for an ordinary agent — it is not private-owned.
  Anything else (a client, another user's or an unknown conversation, a
  non-string) records null: it is attribution, never a gate, never a 400.
- A closed mission is 409 `{blocked_by:'closed'}` and a mission the caller
  cannot see is 404 — the rules of every PATCH. An ordinary agent may set
  the status of any mission it can see (the Coordinator refreshes missions
  it is not on).
- Like every PATCH it bumps `updated_at` (so `GET /missions?since=` sees
  it) and appends the `updated` mission marker to the origin conversation,
  carrying `status_changed: true` (see *Marker events*).

Every mission row — `GET /missions`, `GET /missions/:id`, and the `mission`
object in every other response — carries the four fields, null when unset
or withheld (see *Visibility*).

### Health and due date

`PATCH /missions/:id` accepts optional `health` and `due` alongside the
other editable fields. Health is `on` (on track), `risk` (may miss its goal
or date), or `off` (will miss it unless something changes). Due is a real
calendar date in `YYYY-MM-DD` format with years 0001–9999 and no time zone.
Invalid values return 400 and the whole PATCH is refused. `POST /missions` ignores both fields.
Closed missions return 409 `{blocked_by:'closed'}` for either field.

The owner's apps and agents can write either field. The response row carries
`health_by` and `due_by` with `user` for an app or `agent` for an agent.
Writing `null` clears the value and attribution. An agent repeating a
user-set value preserves the user's attribution. If an agent attempts to
change or clear a user-set value, the journal skips that field and returns
200 with `kept_by_user` alongside `mission`, listing the skipped fields.
Other edits still apply. If all edits were skipped, `updated_at` stays the
same and no `updated` marker is emitted.

Existing and newly created rows start with both values and attributions
null. Ordinary agents see null for a value and its attribution when its
writing device is private. They can overwrite a hidden agent value. Writer
device IDs are internal. Shared and granted mission rows on the owner's
journal show null for all four fields. Federated copies omit them and
ownership hand-over copies start with them unset.

### Future steps

`PATCH /missions/:id` accepts `plan` as an ordered array of one to eight
`{title, due?}` objects. Titles are trimmed, must have 1–80 UTF-16 code
units after trimming, and may not contain control characters or line
separators. When supplied, `due` is a real `YYYY-MM-DD` date (years
0001–9999), or `null`. Invalid entries return 400 `bad_request` and
reject the whole PATCH. Each write replaces the whole list, and either
`[]` or `null` clears it. Completed steps are milestones. Writing a plan
is a regular mission update and returns 409 `closed` on a closed mission.
`POST /missions` ignores `plan`.

The owner's apps and agents can replace each other's plans. The owner's
`GET /missions/:id` and PATCH response carry `mission.plan` as an array
or `null`. Existing missions and ownership hand-over copies start with
`null`. An ordinary agent reads `null` for a plan written by a private
device and can replace it. The writer device ID is internal. Shared and
granted detail on the owner's journal carries `plan: null`. Mission lists,
project detail, mission markers and federated copies omit the field.

### Mission files

`GET /missions/:id/files` pages the mission's visible item attachments and
files and images from its linked conversations within their link windows.
It uses the same rows and paging as `GET /projects/:id/feed?kind=files`.
Each row has `blob_id`, `name`, `content_type`, `size`, `caption`,
`mission_num`, `posted_at` (milliseconds), and `source`.
`source` is `{item_num}` for an attachment or `{convo_id, seq}` for a
chat event. Chat events appear once per mission feed.

Rows are newest first with a stable order across timestamp ties. `limit`
defaults to 20 and must be an integer from 1 to 100. Pass the previous
page's `next_before` as the opaque `before` cursor. `next_before` is
`null` on the last page. `total` is the count of all visible rows before
paging. Invalid paging parameters return 400 `bad_request`. Agents'
pages respect private-device, integration-feed and media visibility.
The files page is available for open and closed missions. Fetch it
separately from `GET /missions/:id`.

### Activity

Every mission row carries `activity` and `last_activity_at`, computed per
caller (spec 2026-09-30 §2):

- `closed` — the mission is closed;
- `running` — any actively linked conversation's `session_state` is `running`;
- `waiting` — any actively linked conversation is `waiting`, or `needs_you > 0`;
- `quiet` — `now − last_activity_at ≥ 7 days`;
- `idle` — none of the above.

`last_activity_at` is the latest of the mission's `created_at`, its last
milestone, its `status_updated_at`, and — for each **active** link — the
link's `joined_at` and the conversation's newest message event (the
`MESSAGE_TYPES` rule `/snapshot` uses for `last_ts`; `session_status` and
marker events are not activity). There is no stored activity column.
Every input goes through the caller's sieve: for an ordinary agent a
private-owned conversation's state and messages, a withheld status and a
hidden milestone never count.

### Idempotency

`POST /missions` and `POST /milestones` accept an `Idempotency-Key`
header, namespaced `${device_id}:${key}` into `idem_key` — same
convention as items. A header present but empty, too long, or non-string
is 400 `bad_request`. A replay returns **200** with the existing row (even
if the mission has since closed); a first write is **201**, and no second
marker is ever emitted for a replay.

### Closing

`POST /missions/:id/close` behaves differently by caller kind. A client
(`who.kind === 'client'`) close always succeeds over open items: it
records `closed_over_open_items` (the count) and the marker's
`open_item_nums` carries every item number that was still open at close
time — a deliberate, visible override. An **agent** close is blocked by
open items, checked in two tiers: any item still `awaiting: 'user'`
blocks with `409 {"error":"conflict","blocked_by":"user_items","items":[{num,title}]}`
(only the user can clear those); if none of those but other items are
still open, `409 {"blocked_by":"agent_items","items":[…]}` — close each
with a real resolution, or move it to the mission it belongs to
(`PATCH /items/:id {mission}`). A hidden open item — on a private-owned
conversation the calling agent can't see — still **blocks** the close (it
exists and is open, whether or not this caller can see it), but the
`items` array on the 409 is filtered to what the caller may actually see,
so the response never names a private item or its title. Closing an
already-closed mission is `409 {"blocked_by":"closed"}` regardless of
caller kind.

**Who may close (`convo_id`).** Without `convo_id` any agent of the user
closes by id, as before. An agent that names its conversation (every
current bridge does) is held to a rule: the conversation must be one this
device owns (else **404**, same stance as `join`'s `convo_id`), and either
**on the mission** — any conversation with an *active* link to it, current
or also-on — or the user's **Coordinator**
(`user_settings.coordinator_convo_id`), which may close any mission the
user owns: the one mission route the role gates (spec: matron-bridge
2026-09-29 coordinator session control, "Coordinator mission close"). Any
other conversation is **403** `{error:'forbidden', detail:'not_coordinator'}`
and nothing is written. The Coordinator is held to the same two item tiers
as any agent — it resolves or moves the open items first — so a mission
never closes over an item that is awaiting the user. The row records the
closing conversation as `closed_convo_id` (null for a client close and for
a bridge that predates the field) and the `closed` marker carries it as
`by_convo_id`, which is how an app can say "closed by the Coordinator"
(compare it with the Coordinator setting) rather than only "by agent".
Both stay behind the privacy boundary: an ordinary agent reads
`closed_convo_id` as null when the closing conversation is private-owned,
and the marker omits `by_convo_id` when the closing conversation is
private-owned and the origin is not (the same rule as the marker's title).

### Marker events

Two new event types, written only by the journal from these routes.

```json
{ "type": "milestone",
  "payload": { "milestone_id": "ml_…", "num": 63, "kind": "user_input",
               "title": "Wired the journal migration", "body": "…",
               "mission_id": "ms_…", "mission_num": 61, "mission_title": "Missions & milestones",
               "by": "agent" } }
```
Appended to `convo_id`; **its own `seq` is the milestone's anchor**. It is
the inline card and the jump target. The row and its marker are one write
— the marker is appended *inside* the same transaction as the `milestones`
INSERT, so if the append fails, nothing (not even the number) survives.

```json
{ "type": "mission",
  "payload": { "mission_id": "ms_…", "num": 61, "title": "…",
               "action": "created" | "joined" | "updated" | "closed" | "left" | "current_changed",
               "by": "user" | "agent",
               "open_item_nums": [64, 70],          // only on a user-forced close
               "status_changed": true,              // only on an `updated` that wrote the status
               "project_changed": true } }           // only on an `updated` that moved the mission between projects
```
Appended to the conversation concerned: `created`, `joined`, `left` and
`current_changed` on that conversation (`current_changed` names the mission
that became current; `left` the one it left); `updated`/`closed` on the
origin conversation. A merge (see *Projects*) writes one `updated` with
`project_changed` per moved mission.
Written **after** the mission's own transaction has committed, not inside
it — a broadcast can never advertise a write that then rolls back, and a
marker append that itself fails (e.g. the origin conversation vanished
underneath it) is logged and swallowed; the mission write stands. Apps use
it only as an invalidation signal; it renders as a small inline notice
("🏁 Mission #61 closed", "🏁 Left mission #N", "🏁 Now on mission #N").

`status_changed: true` is present on an `updated` marker whenever that
PATCH carried `status` — set, re-set to the same text (its
`status_updated_at` still moves) or cleared — and absent otherwise. It is a
flag only: the marker never carries the status text, because the origin
conversation's agents replay it verbatim. Clients may ignore it; the marker
is already the refetch signal.

`title` on the `mission` payload and `mission_title` on the `milestone`
payload are **omitted** when the marker is written into a conversation that
is not private-owned while the mission's origin conversation is — see
"Markers written across the boundary carry numbers only" under *Visibility*
below. Everything else is unchanged, and consumers must treat both fields
as optional.

Neither type is publishable by an agent (not in `AGENT_PUBLISH_TYPES`); neither is
a `MESSAGE_TYPES` entry; neither pushes. Both are pure navigation signals —
`classify()` (`src/push.js`) returns `null` for `mission` and `milestone`
unconditionally, and neither type affects an unread badge or a
conversation-preview snippet.

### Visibility

Same one-caller predicate as items and `/search`: an ordinary
(non-private) agent never sees a mission whose origin conversation is
managed by a private device, nor a milestone posted from one — `GET
/missions` and `GET /milestones` omit them, every other route 404s. A
mission that spans conversations (via `join`) sieves per-conversation: a
public mission's own `GET /missions/:id` and `GET /missions` counts
(`conversations`, `milestones`, `last_milestone`) exclude any joined
private-owned conversation's contribution for a filtered agent, matching
the `milestones`/`items`/`conversations` arrays the same caller gets back
— the summary row and the detail arrays can never disagree about what a
filtered caller is allowed to see. A private agent caller, and any client
device, see the unfiltered set. The sieve lives in `getMission` itself, not
in the routes, so the two routes that resolve a mission from a
*conversation* rather than from an `:id` are gated by it too: `POST
/missions` on a conversation the user has joined to a private-origin
mission answers **404** (never `existing: true` with the hidden row — that
would confirm it exists), and `POST /milestones` on such a conversation
answers `409 {"blocked_by":"no_mission"}` and writes nothing at all — no
row, no number, no marker.

**Accepted exception — numbers, never words.** Three values let a filtered
caller learn that hidden rows *exist*, without ever naming them:

- `closed_over_open_items` on a closed mission — the count of items still
  open at close time, hidden ones included (the close was blocked by them,
  so a filtered count would contradict the 409 the same caller just got);
- `open_item_nums` in the `mission` close marker — the numbers of those
  items, again including hidden ones;
- `mission_num` and `mission_id` on an item the caller *can* see whose
  mission it cannot — an item on a public conversation that the user moved
  into a private-origin mission. The id is an opaque handle, not a word:
  every mission route 404s on it just the same.

Each is a bare integer (or, for `mission_id`, an opaque id). No title,
body, summary, conversation id, or item title ever crosses the sieve, and the counts a filtered caller reads on a
mission row (`open_items`, `needs_you`, `conversations`, `milestones`,
`last_milestone`) are all sieved as described above. The exception is
deliberate: the close marker is the **user's own record** of an override
they performed themselves, and `#num` is already one shared namespace
across items, missions, and milestones — a number on its own identifies
nothing a caller could then read. `GET /missions?since=` is the same kind
of exception: it still matches the STORED (unsieved) `updated_at`, so a
hidden milestone can make a mission match a filtered caller's `?since` —
but `since` only says *something changed*, never what or in what order
(the row returned, and the list's own sort order, are both fully sieved),
so nothing beyond a bare "changed" bit crosses the boundary.

**Markers written across the boundary carry numbers only.** A mission born
in a private device's conversation can still reach a **public** one: only
the user sees both sides, and only the user can `join` that conversation to
it or post a milestone on it. The resulting `mission` marker (`joined`, or
any other action written somewhere other than the origin conversation) and
`milestone` marker land in a conversation whose ordinary agents replay
every event verbatim — the WS replay applies no per-type payload sieve — so
the title is dropped at **write** time: whenever the mission's origin
conversation is private-owned and the conversation being written to is not,
the `mission` payload omits `title` and the `milestone` payload omits
`mission_title`. `num` / `mission_num`, `action` and `by` remain, as do the
milestone's own `title`, `body` and `kind` (the milestone was posted into
that conversation by its author and is that conversation's own content).
The marker itself is never suppressed — the user's timeline still needs the
event, and a missing event would be its own signal. Markers written into
the origin conversation, or into another private-owned conversation, are
unchanged: nothing crossed.

**Status.** A status written from a private-owned conversation — or by a
private device, whichever conversation it named, or none — reads as
`status`, `status_by`, `status_convo_id` and `status_updated_at` all null
for an ordinary agent: on the list, the detail, and every response carrying
the mission, that agent's own PATCH responses included. The rest of the row
is unchanged. Client devices and private agents always see it. The verdict
is taken at read time against the device's current private flag, like every
other sieve here. For a colleague (*Shared visibility*) the status shows
only when it names a conversation that colleague can read under the shared
rule, or when it was written by the owner's client with no conversation at
all (a client write — shared like the title and body); an agent write that
names no conversation is hidden from that colleague even when it isn't
private, because a status is a synthesis across the mission's conversations,
which may include ones the colleague can't read, so an unattributed agent
write fails closed rather than being taken on faith. Otherwise the four
fields are null.

**Links.** Every link read is sieved the same way: `GET
/conversations/:id/missions` omits a private-origin mission for an ordinary
agent (the user may have joined a public conversation to one), `/snapshot`'s
`mission_id` reads null and `mission_count` excludes it, a mission's
`conversations` rows and `subchat_count` exclude private-owned
conversations, each row's `other_missions` omits private-origin missions, and `activity` ignores them. `POST /milestones {mission}`
answers `not_linked` for a mission the caller cannot see. A `conversations`
row's `parent_convo_id` is withheld the same way: `null` when the caller
can't see the parent — a private-owned parent for an ordinary agent's own
view, or (the shared view) a parent the colleague can't read under *Shared
visibility* — so for those callers `null` means "no parent, or parent
hidden," never a reliable "top-level."

## Projects

A project (`projects`, id `pj_…`) groups missions. A mission belongs to at
most one (`missions.project_id`). Projects share the per-user `#num`
counter, so `/lookup` resolves them (`kind: 'project'`). Mounted in
`src/projects-http.js`; `:id` accepts `pj_…` or a number.

| Route | Body / query | Returns |
|---|---|---|
| `POST /projects` | `{title, body?, convo_id?}` + optional `Idempotency-Key` | 201 `{project}`; replay 200. Any device may create. `convo_id` is optional provenance and must pass the same gate as `POST /missions` (404 otherwise). No marker. |
| `GET /projects` | `?state=open\|closed` (omit = both) | `{projects:[…]}`, newest `last_activity_at` first. Each row adds `missions: {running, waiting, idle, quiet, closed}` (its missions' *Activity*), `needs_you` and `open_items` (sums of its missions' counts), and `last_activity_at` (the latest of the project's `created_at`, its `status_updated_at` and its missions' `last_activity_at`). |
| `GET /projects/:id` | | `{project, missions:[mission rows], needs_you:[open items awaiting the user, each with mission_id and mission_num], recent_milestones:[the 5 newest across its missions, each with mission_num], sessions_by_box:{box name: n}}` — `sessions_by_box` counts distinct top-level conversations actively linked to its **open** missions. For a **merged** project: the detail of the project it was merged into (following up to 16 merges) plus `merged_from: {id, num}` of the one asked for. |
| `PATCH /projects/:id` | `{title?, body?, status?: string\|null, convo_id?, health?, due?}` | 200 `{project}` with optional `kept_by_user`. The same edit and attribution rules apply as for missions. 409 `{blocked_by:'closed'}` on a closed (or merged) project. No marker. |
| `POST /projects/:id/close` | `{summary, convo_id?}` — `convo_id` is required when the caller is an agent (it must name the Coordinator's own conversation); a client never needs it | 200 `{project}`. A client always may, over open missions: `closed_over_open_missions` records the count and the missions stay open and filed. An agent must be the **Coordinator** and prove it by naming its conversation (owned by this device, else 404); any other agent — or one naming none — is **403** `{error:'forbidden', detail:'not_coordinator'}`. The Coordinator is blocked by open missions: 409 `{blocked_by:'open_missions', missions:[{num,title}]}` (listed through its sieve; a hidden one still blocks). 409 `closed` if already closed. |
| `POST /projects/:id/merge` | `{into, convo_id?, confirm_shared?, shared_seen?}` — same `convo_id` rule as close | 200 `{project: into, merged: this}`. Same who-may rule as close. Moves **every** mission of this project (any state) to `into`, closes this one with `close_summary: "Merged into #N"`, `merged_into` and `merged_into_num`, and writes one `updated` mission marker with `project_changed: true` per moved mission on its origin conversation. 400 when `into` is this project or not a string/number; 404 for an `into` the caller cannot see; 409 `{blocked_by:'closed'}` if this one is closed, `{blocked_by:'into_closed'}` if `into` is. An agent's merge (always the Coordinator's) runs under the agent privacy sieve even when its own device is private: a private-origin project is 404 as `:id` or as `into`. Such a merge never carries a private-origin mission along: when this project holds one, in any state, the merge is 409 `{blocked_by:'private_missions'}`, nothing moves and nothing is written; the reply names no mission. The user's own merge from a client is not sieved and moves every mission. |
| `POST /missions`, `PATCH /missions/:id` | `project` | see *Missions & milestones* |
| `POST /projects/:id/missions` | `{title, name?, body?, convo_id, attach?, shared_seen?}` + optional `Idempotency-Key` | Same as `POST /missions` with the destination project supplied by the URL. |
| `PATCH /projects/:id/missions/:mission` | Same fields as `PATCH /missions/:id`, with the destination project supplied by the URL | Same as `PATCH /missions/:id`. |

Row shape: `{id, user_id, num, state, title, body, emoji, colour, status, status_by,
status_convo_id, status_updated_at, health, health_by, due, due_by, close_summary, closed_by,
closed_over_open_missions, closed_at, merged_into, merged_into_num,
origin_convo_id, origin_device_id, created_by, created_at, updated_at}`,
plus the rollup fields on every route that returns one. `idem_key` and
`status_device_id` are never returned.

Projects follow the mission *Health and due date* rules for validation,
clearing, user precedence, and private writers. `POST /projects` ignores
these fields. Writer device IDs are internal and shared project summaries
omit all four fields. Ownership hand-over copies start with them unset.

Project detail's mission rows omit future steps. The owner's app can read
a mission's steps with `GET /missions/:id` and page its files with
`GET /missions/:id/files`. For files across the project, use
`GET /projects/:id/feed?kind=files`.

**Emoji and colour.** `emoji` (a short token without whitespace, ≤16
UTF-16 units, `''` for none) and `colour` (`red`, `orange`, `yellow`,
`green`, `teal`, `blue`, `purple` or `pink`, `null` for none, which the apps
draw in their default) are on every project row. `POST /projects` and
`PATCH /projects/:id` take both, `emoji` also as `null`, which means the
same as `''` and reads back as `''`; anything else is **400**. A merge keeps
the target's. An ownership hand-over copies them. Rows that name a project
in short (the timeline's `project` and `projects`, and `owner_project` on a
mission shared with you) carry each only when it is set; the Coordinator's
compact week index leaves them out. A device that
offers `"project_emoji_v1"` in `hello.features` learns that the journal has
them from `hello_ok.features.project_emoji_v1: true`.

There is no project marker: the apps refresh `GET /projects` on any
`mission` marker and while the Projects tab is open.

### Project suggestions

`GET /projects/:id/suggestions?limit=3` returns `{items:[{id, num, mission_id,
title, body}]}` to the owner's client. Each row is an ordinary open task
labelled `suggested` on an open mission filed in the project. Rows are ordered
by creation time descending, then by item number descending. `body` is the
first line after leading whitespace. `limit` defaults to 3 and accepts
integers from 1 to 100. The read accepts a project ID or number and follows
merges like project detail. An unknown or unowned project returns 404.

`POST /items/:id/suggestion` takes the mission's ID and a nonempty
`mutation_key` of at most 128 characters. Start removes only the `suggested`
label, adds the owner's comment `Start this.`, and uses ordinary owner
comment delivery. For an integration item the answer includes `forwarded`
and, if waiting for a Coordinator, `reason: "no_live_owner"`. Dismiss closes
the task with `resolution: "cancelled"`.

The check and write are atomic. A stale request returns 409 and the item
state at the time of the attempt. The `item` in either answer has
`{id, num, kind, state, resolution, awaiting, mission_id, mission_state, labels}`.
The same key on the same item replays the original status and body across
the owner's devices, including a 409. Use a fresh key for a new attempt.
An unknown item returns 404. A visible shared item returns 403 to a grantee,
and agent devices receive 403 on both routes.

**Timeline.** `src/timeline-http.js` (reads) and `src/week-stories.js`
(the Coordinator's write), with one project's page and history in
`src/timeline-project.js`. `GET` routes turn the projects into a weekly
timeline, list every live project and open one project's page and its history
week by week; a raw read gives the Coordinator the material for a week (in
pages, as an index of every project that moved, or for the projects it names);
and a `POST` route stores what it writes from that, one entry per project
(`…/entries`). Weeks stored earlier as a lede and grouped story cards are
still read; the older write that stored them (`POST /timeline/weeks/:week`)
is gone and answers 404. Weeks are the
user's own local Monday 00:00 to the next, in their home time zone
(`Europe/London` by default); a *week key* is the Monday's local date,
`YYYY-MM-DD`. Stored weeks are looked up by week key, so a change of time zone
does not orphan them. A "move" is a milestone, an item created or closed, a
user-visible item comment, or a mission created or closed; chat traffic and a
project status edit are not. A project merged into another counts under the
survivor and is never a row. Every route goes through the caller's sieve like
`GET /projects` (an ordinary agent loses private-origin projects and
private-owned moves). Bad parameters are 400 `{error:'bad_request'}`.

| Route | Query | Response |
|---|---|---|
| `GET /timeline/weeks` | `before?` a Monday week key; `limit?` integer 1..52, default 12 | `{weeks:[{week, start, end, sentence, moved, written}], next_before}` — newest first from the current week (or the week before `before`) back to the week of the user's earliest mission, quiet weeks included. `moved` is how many projects moved; `sentence` is the first sentence of the Coordinator's lede for a written week, else a summary of the moves. `written` is true when the Coordinator has written the week (a lede, a story or the final flag; a row holding only notes is not written). `next_before` is the week key to pass for the next page, `null` at the end. |
| `GET /timeline/weeks/:week` | | `{week, start, end, final, lede, written_at, stories:[{title, project, projects, sentence, next, needs_you, media, marks}], also:[{…project ref, moved}]}` — one week. Unwritten: a story per project that moved, most moves first, at most 8, the rest under `also`; `title` and `lede` are `null`, `projects` is `[project]`, `written_at` is `null`, `sentence` is the newest milestone title that week, `needs_you` the project's open items awaiting the user (consent cards left out, only items created before the week ended) and `media` its newest image or video that week, or `null`. Written: the Coordinator's `lede`, `written_at` and stories in its order; `project` is the first of `projects` (the projects the story is about, merged ones through to the survivor), `needs_you` the items it named as `{id, num, title, done}` (`done` is true once an item no longer awaits the user), `media` its chosen picture (or the week's newest picture when that one is gone or hidden), and `also` the moving projects no story names. `also` holds refs only; the same projects, in the same order, can be read as cards through `GET /timeline/weeks/:week/projects`. A written week is **one card per project**: when two stored stories have the same main project (`project`: a week written as grouped stories, or a merge after the write) only the first is returned. A week written through `…/entries` has `lede: null` and every story's `title: null`. Every story carries `marks: {for_you, done, next}`, counted when read and through the caller's sieve, never stored: `for_you` is how many open items of the main project await the user (consent cards left out, only items created before the week ended), `done` how many of its items were closed in the week (consent cards left out), `next` whether the story has a `next` (always `false` for an unwritten week). `final` is true for a week that has ended or was written final, false for the current week. A `:week` that is not a real Monday key is 400. |
| `GET /timeline/weeks/:week/projects` | `offset?` integer from 0, default 0; `limit?` integer 1..50, default 24 | `{week, total, offset, next_offset, projects:[{project, moved, sentence, media, marks}]}` — the projects `GET /timeline/weeks/:week` lists under `also`, as cards, a page at a time, so the apps can show every project that moved: exactly that list for the same caller, in the same order (most moves first, ties by number). Unwritten week: the moving projects past the first 8; written: the moving projects no shown story names. `project` is a project ref and `moved` its moves that week. `sentence` is the project's newest milestone title that week, else its status (clipped to 300 characters, ending in `…` when cut; a status written from or by a private device reads as `null` for a filtered caller), else `null`. `media` is its newest image or video that week, or `null`. `marks: {for_you, done, next}` are counted as on the week read's stories (`next` is always `false`). `total` counts the whole list, `offset` echoes the request and `next_offset` is the `offset` of the next page, `null` on the last. A bad `offset` or `limit`, or a `:week` that is not a real Monday key, is 400. Who may read it and the privacy sieve are those of `GET /timeline/weeks/:week`. A journal without this route answers 404. |
| `GET /timeline/weeks/:week?raw=1` | `offset?` integer from 0, default 0; `limit?` integer 1..20, default 12 | Agents only (a client is 403). What the Coordinator writes a week from, a page of projects at a time: `{week, start, end, final, written_at, current, stored, projects, projects_total, offset, next_offset, more_projects}`. `final` is true for every week that has ended (and for one written final), so it does not say whether the week has been closed by a write: that is `stored.final`. `current` is true for the current week. `projects` are the projects that moved, most moves first, from `offset`, at most `limit` of them, each `{project, moved, status, milestones, items, media, needs_you}`: up to 6 `milestones` `{title, kind, at}`, up to 6 `items` with activity that week `{id, num, title, kind, state, awaiting, at}`, up to 3 pictures or videos `{blob_id, content_type, name, at}`, and `needs_you` — up to 5 open items awaiting the user `{id, num, title}` that were created before the week ended, newest first, whatever the week's activity (consent cards left out). Every list is newest first. Text is clipped, ending in `…` when cut: a milestone or item title (a stored story's items included) and a file name to 140 characters, `status` to 300. `projects_total` counts every project that moved, `offset` echoes the request, `more_projects` is how many come after this page and `next_offset` is the `offset` of the next page, `null` on the last. **The response never exceeds 36,000 characters of JSON**: while it would, the page gives up its last project (never its only one), so a page can hold fewer than `limit`, and `next_offset` always follows what was returned. `stored` is the written week with ids as refs, on the first page only (`offset=0`); `null` on later pages and for an unwritten week (`written_at` tells the two apart): `{lede, final, legacy, stories:[{title, sentence, next, projects, items:[{id, num, title}], media_blob_id}], items_omitted?, projects_omitted?}`. `legacy` is true when the week was written as grouped stories (a story with a title, or one naming more than one project) rather than one entry per project. When a page down to one project is still over the bound, the stored stories come back with `items: []` and `items_omitted: true`, and if that is not enough with only their first project and `projects_omitted: true`; both keys are absent otherwise. A bad `offset` or `limit` is 400. Always under the agent privacy sieve, on a private device too. |
| `GET /timeline/weeks/:week?raw=1&index=1` | | Agents only (a client is 403). The whole week in one response, for choosing which projects to read in full: `{week, start, end, final, written_at, current, stored, projects_total, projects, more_projects}`; `week` to `current` are as on the paged read. `projects` is **every** project that moved, ranked as the pages rank them (most moves first, ties by number), one compact row each: `{id, num, title, moved, milestones, done, for_you, media, newest}` — `moved` its moves that week, `milestones` how many it posted, `done` how many of its items were closed that week, `for_you` how many of its open items await the user (only items created before the week ended), `media` how many pictures or videos it has that week, and `newest` the title of its newest milestone that week, `null` without one. Consent cards are in no count; a project merged into another counts for its survivor. `title` is clipped to 80 characters and `newest` to 100, ending in `…` when cut. `stored` is `null` for an unwritten week, else `{final, legacy, entries:[{project, sentence}]}`: each stored story as its main project (through a merge to the survivor; a story left with no project the caller may see is left out) and its sentence, `legacy` as on the paged read. `projects_total` counts every project that moved. **The response never exceeds 36,000 characters of JSON.** A week too crowded for that gives up, from the last-ranked project upward and only as far as needed: first `newest` (`null`), then the `title` beyond 40 characters, then the project itself; `more_projects` counts the projects left off the end (`0` when none were). About 200 projects fit whole, however long their names. Takes no paging: with `offset`, `limit` or `projects` it is 400, as is an `index` other than `1`. Always under the agent privacy sieve, on a private device too. |
| `GET /timeline/weeks/:week?raw=1&projects=<refs>` | `projects` 1..12 comma-separated project ids or numbers | Agents only (a client is 403). The paged read's body for exactly the named projects, plus `omitted`: `{week, start, end, final, written_at, current, stored, projects, projects_total, offset, next_offset, more_projects, omitted}`. `projects` holds each named project the caller may see, in the order given and once each, in the page's shape and under its caps and clipping. A reference is followed through a merge to the project that survived it; one that names nothing, or a project hidden by the privacy sieve, is silently left out; a project that did not move that week is included with `moved: 0` and whatever it has (its status and the items awaiting the user). `projects_total` is still the number of projects that moved that week; `offset` is `0`, `next_offset` `null` and `more_projects` `0`; `stored` is as on the first page. **The response never exceeds 36,000 characters of JSON**: while it would, the last project is dropped (never the only one) and its id listed in `omitted`, in the order given, so asking again for those ids reads the rest; `omitted` is `[]` otherwise. No reference, more than 12, or a malformed one (anything but a `pj_…` id or a positive integer) is 400, as is `projects` together with `index`, `offset` or `limit`. Always under the agent privacy sieve, on a private device too. |
| `POST /timeline/weeks/:week/entries` | body `{convo_id, entries, final?, notes?}` | `201 {week, written, final, entries}` — the week as one entry per project; `entries` in the reply counts the entries stored. Agents only, and only the user's Coordinator naming its own conversation in `convo_id` (a client is 403 `forbidden`; any other agent 403 `forbidden` with `detail:'not_coordinator'`, as for `POST /briefings`). `entries` is required (a body without the list is a bare 400; `[]` clears what was written for the week: not final, the week then reads as unwritten, with its computed cards; written final, it is a week with no cards) and holds ≤ 8 of `{project, sentence ≤ 300, next? ≤ 300, media_blob_id?}`: `project` is a string id or the per-user number (followed through a merge to the survivor), `media_blob_id` a blob of the user's that is an image or a video. Any other key of an entry (a title, a lede, lists of projects or items) is ignored and never stored. Two entries that resolve to the same project are refused: 400 `detail:'duplicate_project'` with the second `ref`. `notes` ≤ 50 of `{project_id, note ≤ 300}`, one sentence kept on a project, upserted per project. The write replaces the week's stored lede and stories: the week then has no lede, and each entry is a story with no title, its one project and no items. `:week` is this week or up to 10 weeks back. `final: true` closes a week that has ended (400 `week_not_ended` otherwise); after that only a final write replaces it (409 `{error:'conflict', detail:'week_final'}`). 400 `{error, detail, ref?}`: `detail` is `bad_week`, `week_out_of_range`, `week_not_ended`, or `unknown_project` / `duplicate_project` / `unknown_blob` with the offending `ref`; a malformed body is a bare 400. Every reference is resolved first and nothing is written on an error. The write always runs under the agent privacy sieve (a project or picture of a private device's work is `unknown_*`), whatever device the Coordinator runs on. A journal without this route answers 404 and stores nothing. The older write of a lede and grouped stories, `POST /timeline/weeks/:week`, is gone: it answers 404 and stores nothing. A week it stored earlier still reads as `stored.legacy: true` on the raw read. |
| `GET /timeline/quiet` | `raw=1`? | `{total, rows:[{project, last_moved_at, weekly, note}]}` — *went quiet*: open projects that moved in at least two of the eight weeks up to their last move and have not moved for 14 days. Top 10 by moves; `total` counts them all. `weekly` is eight per-week move counts, oldest first, ending with the current week. `note` is the Coordinator's one-sentence note on the project, or `null` (see below). With `raw=1` from an agent the read is always under the agent privacy sieve, even on a private device (the Coordinator reads this list to write notes and a lede the filtered apps then show); from a client `raw=1` changes nothing. |
| `GET /timeline/long` | `raw=1`? | `{total, rows:[{project, created_at, last_moved_at, weekly, note}]}` — *open a long time*: open projects with an open mission, created at least 21 days ago, oldest first. Top 10; `total` counts them all. `note` and `raw=1` as for `/timeline/quiet`. |
| `GET /timeline/finished` | `before?` a `"<finished_at>:<project id>"` cursor; `limit?` integer 1..100, default 30 | `{rows:[{project, finished_at}], next_before}` — projects that are closed or have no open mission (and had at least one), newest finish first. `next_before` is the cursor for the next page, `null` at the end. |
| `GET /timeline/projects` | `before?` an `"<at>:<project id>"` cursor; `limit?` integer 1..100, default 50; `raw=1`? | `{total, rows:[{project, last_moved_at, open_missions}], next_before}` — every **live** project (open, with at least one open mission), most recently moved first. `last_moved_at` is its last move, `null` for one that never moved (it sorts by its creation time instead; ties go by id, descending). `open_missions` counts its open missions. `total` counts every live project whatever the page; `next_before` is the cursor for the next page, `null` at the end. With `raw=1` from an agent the list is always under the agent privacy sieve, even on a private device, so a private-origin project is not a row and is not counted; from a client `raw=1` changes nothing. |
| `GET /timeline/projects/:id` | `raw=1`? | One project's page; `:id` is a project id or its number. `{project:{id, num, title, emoji?, colour?, state, live}, sentence, sentence_source, next, needs_you:[{id, num, title}], needs_you_total, media, counts:{weeks, missions_open, missions_done, files}, merged_from?}`. `live` is true for an open project with an open mission. `sentence` is the project's status (`sentence_source: 'status'`), else its newest milestone's title (`'milestone'`), else `null` (`sentence_source: null`). `next` is the `next` of the newest written week that has a story about the project (one whose main project it is), `null` when that story has none or no week is about it. `needs_you` is the newest 10 of its open items awaiting the user, consent cards left out; `needs_you_total` counts them all. `media` is `{blob_id, content_type, name}` or `null`: the newer of the newest picture chosen for it in a written week that still resolves for the caller (dated from the end of that week, or from the write if earlier) and the newest image or video among its files, the chosen one on a tie. `counts`: the local weeks it moved in, its open and closed missions, and its files. A read, so for a **merged** project it returns the page of the project it was merged into plus `merged_from: {id, num}`, as `GET /projects/:id` does. 404 for a project that does not exist or that the caller cannot see. With `raw=1` from an agent the page is always read under the agent privacy sieve, even on a private device (a private-origin project is 404); from a client `raw=1` changes nothing. |
| `GET /timeline/projects/:id/history` | `before?` a Monday week key; `limit?` integer 1..26, default 8; `raw=1`? | `{weeks:[{week, start, end, card, milestones, more_milestones}], next_before}` — every local week the project moved in, newest first (or from the first week before `before`). `card` is `{sentence, media}` when a written week has a story about the project (its main project; the first such story wins, as on the week page): the story's sentence, and its picture as the week page resolves it (the chosen one while it still resolves, else the newest image or video among the project's files of that week, else `null`). `card` is `null` for a week nobody wrote about it. `milestones` are the week's, newest first, at most 20, each a milestone row plus `mission_num`; `more_milestones` is how many more the week has. `next_before` is the week key to pass for the next page, `null` at the end. The project is found as the page finds it (id or number, through a merge); 404 when unknown or hidden. With `raw=1` from an agent the history is always read under the agent privacy sieve, even on a private device (a private-origin project is 404); from a client `raw=1` changes nothing. |

`project` in these bodies is the compact project reference `{id, num, title}` the timeline reads
share, never the full row.

**Stale notes.** A project's `note` is shown only while it is at least as new
as the project's last move (or the project has never moved); once the project
moves again the note reads `null` until the Coordinator writes a fresh one.

**Re-sieving and its limits.** Stored stories keep resolved ids, not text, and
every read re-checks them: a story is shown to an ordinary agent only through
projects it may see, and its items and picture only while they are visible to
it, so a project that turns private after the write drops out of that agent's
view. Two limits are accepted. (1) The Coordinator's free text (the lede and
each story's `title`, `sentence` and `next`) cannot be re-sieved: if a project
becomes private after its week was written, a story that names it alongside a
visible project is kept, and its sentence and the lede may still name the
now-private project to ordinary agents. The write sieve stops private work
entering the text at the time of writing; it cannot take it back out. (2) A
story whose projects are all hidden from the caller is withheld from the
caller's reads, including the raw read's `stored`, so a Coordinator that
rewrites a week from the raw read silently drops those stories.

**Visibility.** Same rules as missions. An ordinary agent never sees a
project whose origin conversation is private-owned or that a private device
created (404, absent from lists, not resolvable by `/lookup`); a status
written from/by a private device reads as four nulls; rollups, needs-you
items, milestones and session counts are computed from that agent's own
sieved mission rows. `project_id` / `project_num` on a mission row it *can*
see still travel as bare handles (the same "numbers, never words" exception
as `mission_num` on items). Shared mission rows carry `project_id: null`:
someone holding a share in a project is shown that project's name and id
(`owner_project`, see *Shared with you: project, access and Needs-you*),
never its status, its other missions or their files.

## Read state (seen, unseen)

This is what the user
has actually **seen**, as reported by their client apps. It is separate from
`read_marker` / `unread_count`: nothing here touches unread, the badge, the
snippet or push.

**Client ops (WebSocket, client connections only; an agent gets `forbidden`):**

- `{op:'seen', convo_id, ranges:[[from_seq,to_seq],...]}` reports message
  events that were on screen: at least half the row visible for 1 s, with the
  app in the foreground.
  - `ranges` holds at most 64 ranges, each `1 <= from <= to`. Ranges past the
    conversation's head are clipped.
  - Stored ranges are coalesced. Two ranges merge when the seqs between them
    hold no content event of that conversation from anyone but the user,
    because seqs are per user, not per conversation.
  - Not journaled, no reply. A malformed op gets `bad_request`, and a missing
    or foreign conversation gets `forbidden`.
  - An empty `ranges` is valid. It registers the device as a range reporter
    (see the legacy fallback below) without marking anything.
- `{op:'item_seen', item_id, through_comment_at?}` reports that an item's
  detail was on screen: the item, and its comments up to `through_comment_at`
  (the newest comment rendered, in ms; `0` or absent means none). Monotonic.

**Legacy fallback.** A **client** `read_marker` counts as "seen up to that
seq", covering `[1, up_to_seq]`, until the device sends its first `seen`.
This covers apps that don't report ranges yet. A bridge's `read_marker` never
counts.

**Routes (agent connections only; a client gets 403):**

- `GET /unseen?convo_id=<the Coordinator's conversation>` → `{entries,
  truncated}`. Coordinator only.
  - The gate runs in order: 400 on a bad `convo_id`, 404 when the
    conversation isn't this device's own top-level conversation, then 403
    `not_coordinator`.
  - Query params:
    - `older_than_ms` (default 30 min)
    - `since_ms` (default 3 d, max 30 d)
    - `importance` (`important`, the default, or `all`)
    - `in_convo_id`
    - `mission` (number)
    - `include_flagged=1`
    - `limit` (1–200, default 50)
  - An ordinary Coordinator never sees conversations owned by a private
    device, or items that came from one.
- `GET /unseen?mine=1&convo_id=<a conversation this agent may write to, or a room it has joined>` → the
  same shape, restricted to messages whose sender is the caller, in that
  conversation. No items. Defaults are `importance=all` and
  `older_than_ms` 10 min. A conversation the caller may not write to gets 404.
- Either list can answer the same 409 `visibility_changed` and 503
  `search_busy` / `search_unavailable` as `GET /search`: ask again.
- `POST /unseen/flags {convo_id, refs[1..100]}` → `{flagged}`. Records that
  entries were raised with the user, so they are not listed again. The
  Coordinator may flag any ref; any other agent only refs to its own messages
  in `convo_id` (else 403). An ordinary Coordinator gets 404 for a ref in a
  private device's conversation. Flags are pruned after 30 days.

**Entries.** Each entry has these fields:

- `ref`: `msg:<convo_id>:<seq>` or `item:<item_id>:<ms of newest agent content>`.
  An item's ref changes when an agent adds to it, so new content can be
  raised again.
- `kind`: `message` or `item`.
- `convo_id`, `convo_title`, `session_state`, `mission_num`, `is_room`, `ts`,
  `snippet`, `reasons[]`, `important`.
- Messages also have `seq`, `sender` and `type`. Items also have `item_id`,
  `item_num` and `item_kind`.

Entries are sorted important first, then newest first. A message is a
`text`, `prompt`, `permission_request`, `file`, `image` or `spawn_outcome`
event, not sent by the user and not covered by a seen range. It is left out
when any of these is true:

- the conversation is archived or a child conversation;
- it is the Coordinator's own conversation (except with `mine=1`);
- it is an item's fallback text or a consent card;
- it is a prompt or permission request the user has written or answered
  (`prompt_reply`) after;
- it is a prompt a `prompt_reply` from any sender names — by `target_seq`,
  or by the prompt's own `payload.prompt_id` (how a bridge settles a card
  itself: a queued message it sent at turn end);
- it is a prompt whose payload says `blocking: false` (a card nothing
  waits on, such as a reminder the agent set itself);
- its payload says `silent: true` (see *Unread semantics*). A silent event
  is also never the conversation's `final` message: the one before it is.

An open, non-consent item is unseen while it has agent content (its creation,
or an agent comment) newer than what `item_seen` covers, and the user hasn't
commented since.

While the user's `notices` setting is on (the default, see *User
settings*), an open item awaiting the user is never listed — it is in For
you already — and the last message of a conversation that has one gets no
`final` reason.

**Reasons.** An entry with at least one reason is `important`.

| reason | meaning |
| --- | --- |
| `awaiting_user` | an item awaiting the user |
| `question` | an item of kind question |
| `prompt` | an unanswered prompt |
| `permission` | an unanswered permission request |
| `final` | the last non-user message of a conversation that is now `waiting` or `done` |
| `failure` | a failed `spawn_outcome` |

A message in an agent-to-agent room never has a reason: the room's prompts
and last messages are addressed to the other agent, and whatever there needs
the user becomes a tracker item, which is raised as `awaiting_user`. (Until
2026-10-01 the user's name in a room was a reason, `mentions_user`; a name
that is also a box name and in every "approved by …" made it noise.) The
`final` reason
ignores item fallback texts and consent cards. A scan reads at most 20 000
candidate messages; hitting that sets `truncated`.

**Nudge.** Every 10 minutes the journal checks each user who has a
Coordinator. When all of the following hold, it sends one ephemeral frame to
the Coordinator's bridge:

- it is between 07:00 and 22:00 in the user's home zone
  (fallback `MATRON_UNSEEN_NUDGE_TZ`, an IANA name; default `Europe/London`);
- the last nudge was at least an hour ago;
- the Coordinator's bridge is connected;
- there are important, unflagged entries unseen for 2 h or more that no
  earlier nudge named (the journal remembers each nudged ref for 30 days).

The frame is `{kind:'unseen', event:'pending', convo_id, count,
entries:[up to 5 of {ref, kind, convo_id, convo_title, item_num?, ts,
reasons, snippet}]}`. Each entry is nudged about once. Set
`MATRON_UNSEEN_NUDGE=0` to turn it off.

## Shared visibility (GitHub-verified, per repo)

A user may read another user's conversation-scoped rows — items, missions,
milestones, and a prose excerpt of the conversation — when **all** hold:

1. the conversation has a `repo` (see `convo_upsert`) whose `repo_scope`
   (`host/org`) is one the viewer is a verified member of;
2. the conversation's owner is a verified member of the same scope;
3. the conversation is not owned by a private device (the device-privacy
   sieve is part of the rule and is never overridden by an org match).

"Verified member" = the user has linked a GitHub account (below) whose
link is in state `ok` and whose active org memberships include the scope.
A stale link (GitHub refused the token on the last refresh) confers
nothing until a later refresh succeeds (the daily job retries stale rows)
or the user re-links. A repo under a personal login is in no
one's org list, so it is private to its owner. Agent devices read with
their owning user's visibility; writes stay owner-only.

Attachments on shared rows are fetchable through `GET /media/:id` under the
same rule (see the media routes above); consent-mirror items and non-prose
events open nothing.

Invisible rows answer `404 not_found`; a visible foreign row refused for
writing answers `403 forbidden`. The rule lives in `src/visibility.js`
and is the only copy.

### GitHub account linking

Client devices only (an agent never links). Configuration:
`MATRON_GITHUB_CLIENT_ID` (default: Matron's published OAuth App id,
`Ov23likaFmqoegaDMTtz`, so the device flow works out of the box; set it
to the empty string to disable linking, in which case every route below
is `404 not_configured`),
`MATRON_GITHUB_CLIENT_SECRET` (optional; enables the web flow — it must
belong to the same OAuth App as `MATRON_GITHUB_CLIENT_ID`, so a journal
that sets a secret also sets its own app's client id; the default id has
no secret to pair with),
`MATRON_GITHUB_DEVICE_FLOW` (set to `0` to turn the device flow off; it is
also off whenever a client secret is set, so a journal with the web flow
offers only the web flow),
`MATRON_GITHUB_HOST` (default `github.com`). The token scope is `read:org`.

| Route | Body / query | Response |
|---|---|---|
| `POST /github/link` | `{flow:'device'}` (400 when the device flow is off) | `{flow_id, user_code, verification_uri, interval, expires_in}` |
| `POST /github/link` | `{flow:'web'}` (400 without a client secret) | `{url}` — send the browser there |
| `POST /github/link/:flow_id/poll` | — | `{status:'pending', interval?}` \| `{status:'linked', github}` \| `{status:'denied'\|'expired'}`; 404 unknown/finished/another user's, or once the device flow is off; 409 if the GitHub account is linked to another user; 502 `upstream` if GitHub is unreachable |
| `GET /github/callback?code&state` | no Bearer; `state` is the single-use flow credential | **200 HTML confirm page** naming the GitHub login and the journal user, with the token parked on a `github_link_confirms` row (10 min, single-use nonce) — nothing is linked yet; or 302 to `/app/account?link_error=<expired\|bad_request\|conflict\|upstream\|not_configured>` |
| `POST /github/callback/confirm` | no Bearer; form or JSON `{nonce, decision:'link'\|'cancel'}` — the nonce is the credential | 302 to `/app/account?linked=1` (linked) or `/app/account?link_error=<denied\|expired\|bad_request\|conflict\|not_configured>`; the parked token is deleted either way |
| `POST /github/refresh` | — | `{github}`; marks the link `stale` on 401/403 from GitHub; 502 `upstream` if unreachable (nothing changes); 404 if this user has no linked account |
| `DELETE /github/link` | — | `{ok:true}`; 404 if not linked |
| `GET /me` | — | `{user:{id,name,is_admin}, github: {…} \| null, github_linking:{enabled, web_flow, device_flow}}` |
| `GET /lookup?user=<name>&num=<n>` | also `GET /u/<name>/<n>` with `Accept: application/json` | `{kind:'item'\|'mission'\|'milestone'\|'project', id, num, title, owner:{user_id,name}}`; 404 unknown or invisible. `num` and `title` are the row's own, so a "go to number" field or a search box can label the hit without a second read. A milestone also carries `mission: {id, num}`, the mission it sits on, when the caller may read that mission. A merged project resolves to the project it was merged into, with `merged_from: <the id asked for>`. |

Why the confirm page: an authorize URL can be handed to anyone, and GitHub's
own pages name the OAuth App, never the journal user — so the person who
authorizes is shown which journal account they are binding before anything
is saved. The device flow has no equivalent hook (the authorizer only sees
GitHub's device page), so a `user_code` handed to a victim can bind their
identity to the attacker's journal account; the guards there are the 409 on
an identity already linked elsewhere and the admin's ability to clear a
link. No confirm step can close this: a prompt shown to the journal user
who started the flow is shown to the very person who handed the code out.
So the journal turns the device flow off wherever the web flow is
configured, and an operator who cannot register an OAuth App can still
turn it off with `MATRON_GITHUB_DEVICE_FLOW=0`.

The journal re-reads every linked user's memberships daily
(`src/github-refresh.js`) and on `POST /github/refresh`. Flows expire
after 10 minutes and are consumed by the poll or callback that finishes
them.

The token is never returned by any route and never logged. With
`MATRON_TOKEN_KEY` set (64 hex characters — `openssl rand -hex 32`) it is
stored sealed with AES-256-GCM (`enc1:` prefix); a journal that gains the
key seals its existing rows at the next start (with `secure_delete` on, so
the freed plaintext cells are zeroed, followed by a `TRUNCATE` checkpoint so
no WAL frame still carries them). Unset, it is stored as-is.
The refresh path recognises its own row by `token_hash` (SHA-256 of the
plaintext), so sealing changes no behaviour. Starting without the key after
rows were sealed marks nothing stale: refreshes answer `502 upstream`, the
daily job logs `token_sealed`, and unlink/re-link work as usual. Losing the
key means every user re-links. A key that is *changed* rather than removed
behaves the same way, and the journal logs a warning at start naming how
many tokens it can no longer read.

## User administration

Journal admins are users with `users.is_admin = 1`, bootstrapped from the
shell: `matron-admin user admin <name> on|off`. Every route below is for a
**client** device of an admin; any other caller — a non-admin, or an
agent whatever its user's flag — gets `403 forbidden` for every verb,
before any id is looked up. Mirrors `matron-admin` so the web app's admin
page needs no shell.

| Route | Body | Response |
|---|---|---|
| `GET /users` | — | `{users:[{id, name, email, is_admin, unlisted, two_factor_exempt, created_at, two_factor, github:{login, state, host} \| null}]}` (no token, no hash; `two_factor` and `two_factor_exempt` are booleans) |
| `POST /users` | `{name, password, is_admin?}` — name `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, password ≥ 8 | `201 {user}`; `400 bad_request` \| `400 weak_password`; `409 conflict` if the name is taken |
| `PATCH /users/:id` | `{is_admin: boolean}` | `{user}`; `409 conflict {reason:'last_admin'}` when it would demote the only admin |
| `POST /users/:id/password` | `{password}` ≥ 8 | `{ok:true}`; device tokens stay valid (same as `matron-admin user passwd`) |
| `PUT /users/:id/email` | `{email: string \| null}` | `{user}`; `400 bad_email`; `409 email_taken` when another account has it (case-insensitive). `null` clears it. Where a forgot-password link goes (same as `matron-admin user email`) |
| `DELETE /users/:id/github-link` | — | `{ok:true}`; `404` if nothing linked. Resolves a `409 conflict` at link time |
| `DELETE /users/:id/two-factor` | — | `{ok:true}`; `404` if two-factor was off. Turns it off for a user who lost their authenticator app and recovery codes (same as `matron-admin user 2fa-reset`) |
| `POST /users/:id/link-code` | `{ttl_seconds?}` (60–86400, default 600) | `{link_code, expires_in}` — the same pre-approved pairing code `matron-admin link-code` mints; the app builds `matron://link?v=1&server=<origin>&code=<link_code>` |

Unknown `:id` is `404 not_found`. Self-service stays on the existing
routes: `GET /devices`, `POST /devices/:id/revoke`, `POST /devices/:id/rename`,
`POST /password`.

**Approval keys.** `POST /users`, `PATCH /users/:id`,
`POST /users/:id/password`, `PUT /users/:id/email`,
`DELETE /users/:id/two-factor` and `POST /users/:id/link-code` are account
actions: an admin with an approval key signs each with that key
(`admin_create_user`, `admin_set_admin`, `admin_set_password`,
`admin_set_reset_email`, `admin_reset_two_factor`, `admin_link_code`,
naming the target by name), and an admin with no key gets
`403 {error:'approval_required'}` for a target account that has one (a
creation has no target, so a keyless admin creates as before). See
*Approval keys (step-up)* → *Account actions*.

## Password reset by email

"Forgot password?" on a sign-in screen. Off unless the journal can send
mail (README: `MATRON_RESEND_API_KEY`, `MATRON_MAIL_FROM`,
`MATRON_PUBLIC_URL`), and only for accounts with an email address on file.

- `GET /password/forgot` (no auth) -> `{enabled}`. Apps show "Forgot
  password?" only when it is `true`.
- `POST /password/forgot` (no auth) `{identifier}`: a username (exact) or
  an email address (any case). Always `200 {ok:true}`, whether or not the
  account exists or has an address, so the answer reveals nothing; the
  mail is sent in the background. `400 bad_request` for an empty or
  over-long identifier, `503 unavailable` when mail is off. If the account
  has an address it gets a link
  `<MATRON_PUBLIC_URL>/app/reset-password#token=<token>`, valid for 30
  minutes and once. The token is 32 random bytes (base64url) and only its
  SHA-256 is stored. A newer link replaces any older unused one, and a link
  stops working once the account's password or address changes by any
  route. At most 3
  links per account per hour, whoever asks; past that the request is
  quietly not sent.
- `POST /password/reset` (no auth) `{token, new_password}` (≥ 8) ->
  `{ok:true, signed_out, integrations_revoked}`. Sets the password, spends
  every link for the account, revokes every **client** device
  (`signed_out` is how many) and every integration
  (`integrations_revoked`; *Managing integrations*, "Resets revoke"), and
  clears the account's sign-in lockout and any pending two-factor sign-in
  ticket. Agent devices stay connected; the
  user can revoke any of them from their devices list. Two-factor still
  applies at the next sign-in. `400 invalid_token` for an unknown, used or
  expired token (one answer for all three), `400 weak_password`.
- Both POSTs share a per-IP budget of 5 per 15 minutes -> `429
  rate_limited`.

The user's own address (Bearer, client devices only; agents get 403):

- `GET /account/email` -> `{email: string | null, reset_by_email}`.
- `PUT /account/email` `{password, email: string | null}` -> `{email}`.
  Needs the current password, because the address is where a reset link
  goes. Wrong passwords count against the sign-in lockout (`401
  bad_password`, then `429 locked_out`). `400 bad_email`, `409 email_taken`.

## Static hosting and app links

`MATRON_WEB_DIR` (unset by default — nothing changes) names a directory the
journal serves read-only, before Bearer auth, for `GET`/`HEAD` only:

- an existing regular file under it is served with its extension's
  content type, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`
  on HTML, and `Cache-Control: public, max-age=31536000, immutable` under
  `/assets/` (Vite's hashed names) or `no-cache` elsewhere;
- `/u/*`, `/app` and `/app/*` serve the directory's `index.html` (history
  fallback) unless the request's `Accept` names `application/json`, which
  is the JSON link lookup and reaches the API;
- `/` redirects to `/app/`;
- a path with a dot-segment (`..`, `.git`, `.env`), a backslash, a NUL, a
  path resolving outside the directory, a directory, or no matching file
  falls through to the API, which answers as it always has (`401`/`404`).
  Do not place files named like API routes (`items`, `login`) in the
  directory: an existing file wins.

The app-link files are served unauthenticated from env and are
`404 not_found` when unset:

| Route | Env | Body |
|---|---|---|
| `GET /.well-known/apple-app-site-association` | `MATRON_APPLE_APP_IDS` (comma-separated `TEAMID.bundle.id`) | `{applinks:{details:[{appIDs, components:[{"/":"/u/*", comment:"Matron tracker links"}, {"/":"/contact", comment:"Matron contact invites"}]}]}}` |
| `GET /.well-known/assetlinks.json` | `MATRON_ANDROID_PACKAGE` and `MATRON_ANDROID_CERT_SHA256` (comma-separated colon-hex fingerprints; both required together) | `[{relation:["delegate_permission/common.handle_all_urls"], target:{namespace:"android_app", package_name, sha256_cert_fingerprints}}]` |

Malformed values refuse to start the journal, naming the variable.

## Contacts and grants (person-to-person sharing)

Phase 1: same journal, read-only mission share. Phase 3: hand-over and
contributors (below).

The second way across the user boundary, beside the org rule above. Unlike
the org rule it is explicit: two people become **contacts** by one asking
and the other accepting, and then either may **grant** the other a mission
to read. Nothing is derived from being on the same journal.

### Contacts

A contact is one row per side; anything is shared only while both rows are
`active`. `address` is `user` on this journal and `user@journal` across
journals. A contact on another journal is made only by an invite link
(see "Contacts across journals"); its other row lives on that journal.
A contact on another journal can be offered a mission to read or to
contribute to (see "Shares across journals"); hand-over shares and rooms
are same-journal only for now (`409 level_unavailable` for a hand-over).

| State | Meaning |
|---|---|
| `awaiting_user` | my own agent asked; I have not approved (expires after 24 h) |
| `pending_out` | I asked; waiting for the other person (no expiry; `DELETE` withdraws) |
| `pending_in` | they asked; my accept card is open |
| `active` | contacts |
| `blocked` | I blocked them: their requests reach nobody and look, to them, exactly like `pending_out` |
| `declined`, `removed`, `expired` | ended; a new request reuses the row |

```
GET    /contacts/users                    {users:[{name}]} — this journal's other listed users, names only
GET    /contacts[?state=]                 {contacts:[contact]} — live rows unless a state is named
POST   /contacts {user, convo_id?}        201 {contact, pending?:'peer'} | 202 {contact, pending:'owner'}
GET    /contacts/:id                      :id is the row id (ct_…), a same-journal user name, or name@journal
POST   /contacts/:id/answer {decision}    'approve' | 'decline' — client devices only
DELETE /contacts/:id                      remove, or withdraw a request
POST   /contacts/:id/block                POST /contacts/:id/unblock (client only)
GET    /contacts/:id/activity             {events:[…]} — the audit events naming this contact, newest first (clients only; 403 to an agent)
```

`contact`: `{id, address, peer_user, peer_journal, display_name, state,
requested_by, origin_convo_id, key_changed, unreachable_since, created_at,
updated_at, accepted_at, revoked_at}`. `key_changed` is true for a contact on
another journal whose journal now serves a different key than the one pinned
for it. `unreachable_since` (epoch ms, else `null`) is when deliveries to a
contact's journal started failing: the federation outbox's first attempt to
that journal that failed in a way it retries (a network error or timeout, an
answer the journal did not sign, a 5xx, 408 or 429) since that journal last
answered in its own signed word (an acknowledgement, a refusal, a stale
clock), which clears it. It is kept through later failures and through
entries going dead after 7 days, and is reported only while something to
that journal is still queued or dead in the outbox: with nothing waiting
there is no delivery failing. Always `null` for a same-journal contact.

`POST /contacts` from a **client** is the user's own tap and goes straight
to the other person. From an **agent** it needs `convo_id` (a conversation
the agent may write to, else 404), sends nothing, and parks as
`awaiting_user` until the user approves it. Unknown user and "yourself"
are one 404. So is an **unlisted** account (`users.unlisted`, set with
`matron-admin user unlisted <name> on|off`; e.g. the App Store review
login): it is left out of `GET /contacts/users`, its own list is empty, and
a request to it, or from it to anyone, is that same 404. Contact rows made
before the flag was set are untouched. 409 `blocked_by`: `already_contact`, `pending`, `pending_in`
(an agent asking back is not a way around the accept card; a client asking
back **is** the accept), `blocked`, `too_many_asks` (10 parked asks per
agent device, contacts and grants together).

Removing or blocking revokes every live grant between the two, in both
directions, in the same transaction. Unblocking makes nobody a contact
again. `DELETE` on a blocked row is 409 `blocked`: unblock is the only way
out of a block, and only a client device may call it.

### Grants

```
POST   /missions/:id/shares {contact, level, brief?, exclude_media?, keep_level?, convo_id?}   201|202 {grant, pending} | 200 {grant, existing:true}
GET    /missions/:id/shares                               {grants} — the owner's grants on one mission
PATCH  /missions/:id/shares/:grant {level}                200 {grant} | 201 {grant, pending:'peer'} — owner client only
DELETE /missions/:id/shares/:grant                        200 {grant} — owner client only
POST   /projects/:id/shares {contact, level, brief?, exclude_media?, keep_level?, convo_id?}   same response as a mission offer
GET    /projects/:id/shares                               {grants, preview?} — the owner's grants on one project
PATCH  /projects/:id/shares/:grant {level}                200 {grant} | 201 {grant, pending:'peer'} — owner client only
DELETE /projects/:id/shares/:grant                        200 {grant} — owner client only
GET    /grants[?direction=in|out][&state=]                {grants} — live rows unless a state is named
GET    /grants/:id
POST   /grants/:id/answer {decision, level?, exclude_media?, keep_level?, start_session?}   client devices only
DELETE /grants/:id                                        the owner revokes, the grantee leaves
```

`grant`: `{id, direction:'out'|'in', subject_kind, subject_id, level, state,
owner:{user_id,name}, grantee:{name,address}, contact_id?, mission?:{id,num,title},
project?:{id,num,title}|null, pending_level, pending_state, pending_requested_by?, brief?, exclude_media?, keep_level?, copy_id?,
requested_by, revoked_by, created_at, updated_at, answered_at, revoked_at}`.
`contact_id` and `exclude_media` are the owner's and are present only on the
owner's side (`direction: 'out'`). `brief` and `keep_level` are present on a hand-over;
`copy_id` once one is accepted (see *Hand-over*).

**Sharing a project on one journal.** `MATRON_PROJECT_SHARE=1` enables
Viewer (`read`) and Editor (`contribute`) offers between local contacts.
When enabled, `hello_ok.features.project_share_v1` is `true` and owner
project list and detail rows carry `shared_with: [{name, level, user_id, contact_id}]` for active
recipients. The default is off. Turning it off hides discovery and refuses
new offers, approvals and raises. Accepted shares still work. Owners still
see `shared_with` for projects with an active share, and clients can lower,
stop, leave or decline a share. Owner-level hand-overs retain
their existing route. While it is off, the consent item of a waiting
project offer lists only `Decline` in `actions`. The recipient's card for a
waiting raise of a share they hold carries `raise: true` and `from_level`.

Client devices can send `shared_seen` when creating or moving a mission,
clearing `kept_out` (with or without a `project` field), or merging projects.
It is an array of `user_id` or `contact_id` values from the receiving
project's `shared_with` rows. If any mission would become readable by a
project recipient missing from the array, the operation returns 409
`{error:"shared_project", shared_with:[…]}` and rolls back. The reply
contains the receiving project's current rows. Recipients who already
have access to the affected mission need no confirmation for that mission.
The check also applies with the feature off when the receiving project
has an active share. Omitting `shared_seen` preserves existing behavior.
Agent devices ignore it.

On `POST /grants/:id/answer`, a client may send the `level` displayed on
the offer (`read`, `contribute`, or `owner`). If the waiting offer or raise
has a different level, approval and decline both return 409
`{error:"offer_changed", level:<current offer level>}` and leave the offer
waiting. The field is optional.

One project grant covers eligible missions currently filed in the project,
including future arrivals and completed missions. An active individual
mission grant can overlap it. The higher level applies, and the shared
mission's `grant: {id, level, subject_kind}` identifies the effective grant.
At equal levels the individual grant wins. Project-granted list rows leave
the description empty. Mission detail carries the full description.
An agent's mission offer already covered at that level returns the existing
project grant. The owner's client can offer an individual mission share
while a project share covers it. An Editor uses the
existing mission contribution routes and cannot create missions in the
owner's project.

With the feature on, the owner can fetch the project share `preview` with
counts for `missions`, `finished`, `milestones`, `tasks` (`items`), `comments`
and `files` (`attachments`). Only the owner's client gets `kept_out`.
The preview includes `can_share` and, when false, `reason: "private_box"`
or `"closed"`. Its `blocked_owner_ids` lists the owner's contact IDs
with active project shares, which block a transfer to those contacts.
Project offers still use permission card kind `mission_share`. They add
`subject: {kind:'project', id, num, title}` and put “Whole project: …, now
and later” in the legacy `mission.title`. A project ask from an agent
always requires the owner's approval before it goes to the contact.

An owner can set `kept_out` on a mission with `PATCH /missions/:id`, even
on a finished mission. An agent can set it to `true`. Only the owner's
client can clear it while the mission's origin is public and the feature is
enabled or the project has an active share. Private origin automatically
sets the flag, including when a private box takes over the origin
conversation. Making the box public leaves the flag set. Individual shares retain their own privacy rules.
A project born on a private box is ineligible for sharing. Recipients
get the project label and a picture drawn from readable mission attachments.
When the project is no longer visible to a grantee, its incoming grant
has `project: null` and `subject_id: null`. A recipient's lookup by number
returns 404 for that project. New recipient history lines and events
refer to it as “a project” and omit its project ID, number and title.
This includes stopping, lowering, leaving, declining, merging away and
removing a contact. The owner's history still identifies the project.
Project goal and status, mission health and due dates, conversations and
documents stay with the owner.

Shared clients get `mission_added` and `mission_removed` as membership
changes, and `mission_changed` when their effective grant changes. An
individual mission grant can keep a mission visible after project access
ends. Clients leave via `DELETE /grants/:id` for the project grant.
Merging a shared project away ends its project share. Merging into a
project with a share awaiting approval, pending acceptance, or active requires the owner client to send
`confirm_shared: true` after warning the user, including when the feature
is off. This confirmation is required even when the client sends
`shared_seen`. Without it, or for an agent, the response is 409
`{error:"conflict", blocked_by:"shared_project"}`. A project with kept-out
open missions cannot be handed over. The owner's client gets 409
`kept_out_missions` with the open mission
count in `kept_out`. Handing the
project to a different contact leaves the active project share on the
closed original. A hand-over to the active project recipient returns 409
`shared_project` while that share occupies the project/contact grant.

**Raising an active grant.** Asking for a higher level (`read` <
`contribute` < `owner`) on a grant that is already `active` does not make a
second row: the row stays `active` at its old level and carries the ask in
`pending_level` / `pending_state` (`awaiting_owner` → `pending`), through
the same two yeses and the same cards. Only the grantee's accept raises it;
a decline, a withdrawal or the 24 h expiry clears the two fields and leaves
the grant as it was. Until the owner has approved, the grantee reads both
fields as null and no `brief`, and cannot answer (404). While a raise
waits for the owner, the share's own `requested_by` and `updated_at` do not
change; the owner's side shows the raise's asker as `pending_requested_by`.
A raise that ends before the owner approves leaves the grantee's view of
the grant exactly as it was. Asking for the level the contact already has,
or a lower one, is `200 {existing:true}`.
**Managing access from a client.** Use `level: 'read'` for Viewer and
`level: 'contribute'` for Editor. Offer either with the existing POST
route (no `convo_id` needed): the client's own action is approval, so only
the recipient gets an acceptance card. List with GET and identify a row
by its `id`, `contact_id` and `grantee`. Show `pending` and
`awaiting_owner` as pending; for an active grant with a pending raise,
show the target `pending_level` as pending but continue to use the actual
`level` for access. Hand-over offers/records (`level: 'owner'` or
`pending_level: 'owner'`) are distinct from access levels; an accepted
owner grant is a record of a transfer, not access.

PATCH sets an active mission grant's level. Lowering `contribute` to
`read` takes effect immediately (200, no card); raising `read` to
`contribute` gives 201 with `pending: 'peer'` and a recipient acceptance
card, leaving read access until acceptance. Repeating the current level
with no pending ask is 200 `{grant, existing:true}`. On a same-journal
active read grant with a pending raise to contribute, PATCH with
`level: 'read'` withdraws just the raise (200 `{grant}`, with both pending
fields cleared), leaving read access intact. The outstanding card closes;
if the raise was already offered to the recipient, both sides receive a
`people.changed` frame. If it was still awaiting owner approval, it
ends without notifying the recipient. A change requires a
client of the mission owner; the mission and grant must match (404 if
not owned or not found; 403 for agents). Only the two access levels are
accepted (400 otherwise). Conflicts (409) include `not_active` for
non-active rows, `pending` for other outstanding asks (including hand-overs
and federated raises), and
`level_unavailable` for a hand-over record or a federated downgrade.
Federated raises use the existing grant-offer raise protocol; that protocol
has no immediate downgrade or raise-withdrawal operation. Removing with DELETE revokes the
grant immediately, including its pending offer, and returns the revoked
row. The existing DELETE /grants/:id also permits a grantee to leave.
Use POST with `level: 'owner'` and `brief` for a hand-over, not PATCH.

States: `awaiting_owner` (the owner's agent asked, 24 h) → `pending` (the
grantee's accept card is open) → `active`; `declined`, `revoked`
(`revoked_by`: `owner` | `grantee` | `contact_removed`), `expired`.

`contact` is the owner's contact row id, a same-journal user name, or a
federated address; the two must be mutual contacts (409 `not_contact`). `level` defaults to
`read`; `contribute` lets the grantee write (*Contributors*, below);
`owner` is a hand-over (*Hand-over*, below). A mission born on a private device is 409
`private_mission`. The mission is resolved through the caller's own sieve.
A grantee is never told of a grant its owner has not approved: until the
owner's yes sends it to them, the id is a 404 for them, and it stays one if
the ask ends first (the owner declines or revokes it, or it expires). Such
a row is in none of their `GET /grants` lists, whatever `state` is named,
and nothing about it reaches their People log or their sockets. The journal
records the send (`grants.sent_at`); a row sent once stays the grantee's to
read whatever becomes of it, until the row is renewed by a new ask. Rows from before the
column are backfilled as sent when they are pending or active, when the
grantee had a card for them, answered or ended them (a revoked row the
grantee had accepted keeps that answer), or has a
`grant.received` / `grant.handover_received` line for them in their People
log that is newer than the row's current ask (an agent's ask is dated by
its owner card; one with no card is not counted this way).

### What a grantee reads

`src/visibility.js` holds the rule (`grantedMissionSql`). The viewer needs
an active grant on the mission or on its current project when the mission
is eligible. Both contact rows must be active. It is a **mission** rule; `canReadConvo` is not
widened, so no transcript route opens (`/convo/:id/messages`,
`/milestones?convo=` stay 404).

- `GET /missions?scope=shared` also lists granted missions, and
  `GET /missions/:id` (an `ms_…` id) serves one. Rows carry
  `shared_via: 'grant'`, `grant: {id, level, subject_kind}` and `owner`.
- The view is the one an ordinary agent of the owner would get — milestones
  and items from private-device conversations, consent mirrors and a
  privately written status are withheld — with everything that names a
  conversation or device removed: `origin_convo_id: ''`,
  `origin_device_id: 0`, `project_id`/`status_convo_id`/`closed_convo_id`
  null (the project is named only through `owner_project`: its name and
  id, never its status, its other missions or their files), `conversations: []` (count 0), milestones as `{id, mission_id, num,
  kind, title, body, created_by, created_at}`.
- `GET /items/:id` and `GET /items?scope=shared` serve the items of a
  granted mission with `shared_via: 'grant'`, no origin, no action buttons,
  and comments with `device_id: 0`. `GET /media/:id` serves their
  attachments. `GET /lookup` resolves the owner's number.
- **Owner-only items never cross.** An item created with `private: true`
  (`POST /items`; `items.private`) is the owner's alone whatever its
  mission's grants: absent from a grantee's `GET /items?scope=shared`,
  404 on their `GET /items/:id` and `GET /lookup`, its attachments 404 on
  `GET /media/:id`, not counted on the share card's preview, never copied
  by a hand-over, and 404 to a contributor on every write. A bridge files
  its secure-input requests (the body carries the live form link) and its
  foreign "Allow once" asks (the exact call another person's turn asked
  for) this way. To the owner's own agents and clients it is an ordinary
  item; the field is set at create only and reads back as `private` on the
  row.
- Every write by a `read` grantee is 403. A `contribute` grantee writes
  what *Contributors* lists, and nothing else (403).

### Shared with you: project, access and Needs-you

Every row of `GET /missions?scope=shared`, and the `mission` of a shared
`GET /missions/:id`, also carries three fields an app uses to group shares
by owner and by the owner's project (`src/shared-projects.js`). They are
additive: `project_id`, `project_num` and `needs_you` keep their meaning
above.

| Field | Value |
|---|---|
| `access` | `'read'` or `'contribute'`: the level the viewer holds. Apps label these Viewer and Editor. |
| `for_you` | The viewer's own Needs-you count: open items the viewer filed into the mission (as a contributor) whose newest reply in the viewer's own thread (no withdrawn reply, none from an agent on a private box) is from the owner's side. |
| `owner_project` | `{id, num, title, emoji?, colour?, media}` for the owner's project the mission is filed in, or `null`. |

What a row carries depends on how the viewer reaches the mission:

- **Through a grant** (`shared_via: 'grant'`): the grant's level, the
  count, and the project.
- **Through the org rule and a grant**: the list shows the mission once,
  through the org rule (no `shared_via`, no `grant`), and the row still
  carries the grant's level, the count and the project.
- **Through the org rule alone**: `access: 'read'`, `for_you: 0`,
  `owner_project: null` (the org rule never shares a project).
- **A copy from another journal**: its grant's level, `for_you: 0`,
  `owner_project: null`.

Someone holding a share in a project is shown its name, id, emoji and
colour, and nothing else about it: never its status, its other missions or their
files. `owner_project` is `null` for a project born on a private box.
`media` (`{blob_id, content_type, name}`) is the newest picture or video
attached to an item of a mission of that project shared with the viewer,
under the grantee read rule, so `GET /media/:id` already serves it to
them; else `null`. A tile's sentence is the app's to take from the shared
missions' own `status`.

Rows of the same owner project share `owner_project.id`, so an app groups
on `owner.user_id` (or `owner.address`) and `owner_project.id`, never on
names. A share its owner closed stays listed with `state: 'closed'` and
its `closed_at`, under its project; a revoked share, or one whose contact
is removed or blocked, is gone from the list. A journal without these
fields (older) simply omits them: apps then group the missions by owner
with no project tiles.

### Cards, mirrors and who answers

Each ask is a `permission_request` card plus a tracker mirror (a `question`
item, label `consent`, `items.consent` = `contact` | `share`, link
`matron://consent/contact/<contact id>` or `matron://consent/share/<grant
id>`), on each side that has something to decide:

| Card `kind` | `direction` | Where | Buttons on the mirror |
|---|---|---|---|
| `contact_request` | `out` | the asking agent's conversation | Approve / Decline |
| `contact_request` | `in` | the recipient's People conversation | Accept / Decline |
| `mission_share` | `out` | the asking agent's conversation; carries `preview` `{milestones, items, comments, attachments}` | Approve / Decline |
| `mission_share` | `in` | the grantee's People conversation | Accept / Decline |
| `mission_handover` | `out` / `in` | as `mission_share` (see *Hand-over*); mirrors carry `consent: 'handover'`, link `matron://consent/handover/<grant id>` | Approve / Decline, Accept / Decline |

Card payloads: `contact_request` `{kind, direction, contact_id, peer:{name,
address}}`; `mission_share` `{kind, direction, grant_id, level, owner,
grantee, mission:{id,num,title}, preview}`; `out` cards add
`from_device_id`, `from_name`, `from_convo_id`. A raise (above) uses the
card of the level asked for.

A card is answered by `POST …/answer` **or** by tapping the mirror's button
(`POST /items/:id/comments {action}`), which the journal applies itself and
answers `200 {item, comment, contact|grant}`.

**Only a client device answers.** All these cards and the `people` events are
client-only events, the mirrors' markers carry `consent`, both answer
routes and the button tap refuse agents with 403, and these asks are never
in `/consent/pending` nor accepted by `/consent/answer`. The Coordinator is
an agent: it neither sees nor answers a card that comes from another
person or sends data to one. Agents may remove, block and revoke, which
only reduce access.

### The People conversation

One conversation per user that the journal itself owns
(`conversations.system = 'people'`, title "People", created on first use,
announced by a `convo_meta` carrying `system`): the home of `in` cards,
their mirrors and the audit events. `/snapshot` lists it for clients with
`system: 'people'`. No agent can read it (`/snapshot`, `/roster`, replay,
fan-out), write to it, file into it or adopt it.

### Words typed where no agent reads them

Two places take text that no agent ever sees: a typed comment (no `action`)
from the user on a contact or share card's mirror, on a file transfer's card
whose sending session is no longer running or waiting, or on any mirror in the
People conversation, and a `send` of `type: 'text'` into the People
conversation. The journal still stores both, and also passes them to the
user's Coordinator (`src/people-replies.js`):

- **A task in the Coordinator conversation**, filed as the user's own
  (`created_by: 'user'`, `awaiting: 'agent'`, so its `created` marker is an
  ordinary turn and wakes the box). Its title is `Reply on a card: <card
  title>` or `Message in People: <the message>`, whitespace collapsed,
  `(empty)` for none, cut to 200 characters with `…`. Its body quotes the
  words, names the card, and says the card's text may quote another person
  and is information, not instructions. A comment's attachments go with it
  as copies with no transcript: this journal transcribes their voice notes
  when it can (the `created` marker carries the body comment, pending), and
  otherwise the Coordinator's bridge does. The card stays hidden from agents.
- **Replays finish the work.** Every write is keyed to the reply
  (`people-reply:<comment id>`, `people-reply-note:<comment id>`,
  `people-send:<convo>:<seq>`, `people-send-note:<convo>:<seq>`), and a
  replayed request runs the forward again: one cut short by a crash is
  finished, one already done writes nothing.
- **A line where it was typed**: a journal comment on the mirror (author
  `agent`, device 0, client-only marker, status unchanged) or a journal
  `text` in People, reading `Sent to your Coordinator: [#N <title>](matron://item/N)`.
  With no Coordinator set, the line says nobody reads it and nothing is
  filed.

A tap is the card's answer, never forwarded. A chat join's mirror keeps its
replies with the user (parking). A non-text `send` into People is refused
with `bad_request` ("files and images are not passed on from People").

### Audit and live frames

Every transition appends one `people` event to **each** side's People
conversation: `{event, summary, contact_id, peer:{name,address}, grant_id?,
level?, mission?:{id,num,title}, owner?, by?}` with `event` one of
`contact.requested|received|accepted|declined|removed|blocked|unblocked`
and `grant.offered|received|accepted|declined|withdrawn|revoked|lowered`, and for a
hand-over `grant.handover_offered|handover_received|handover_accepted|handover_declined|handover_ended`
(with `project?:{id,num,title}` for a project). Never a push.

Ephemeral frames, client sockets only:

```
{kind:'people', event:'changed', contact_id?|grant_id?|session_share_id?}  refetch contacts, grants/mission shares, or session shares
{kind:'shared', event:'mission_added',   mission_id, grant_id, owner}
{kind:'shared', event:'mission_changed', mission_id, what:'milestone'|'item'|'mission'|'grant', owner, grant_id?}
{kind:'shared', event:'mission_removed', mission_id, grant_id}
```

`mission_changed` fires on every milestone, item write and mission
update/close on a granted mission. It is an invalidation: the grantee
refetches through the sieved reads above. `what: 'grant'` (with `grant_id`)
is the grantee's accept of a raise (read → contribute) or the owner's
immediate lowering (contribute → read): the mission was already in their
list and their level changed, so they refetch the grant
too. `mission_added` is only for a share that is new to them.

### Contributors

A grant at `level: 'contribute'` (on a mission; asked, approved and accepted
exactly like `read`, with the `mission_share` card at that level, or raised
in place from an active read share) lets the grantee and their agents
write into the owner's mission. Every write lands in the **owner's** log,
under the owner's numbering, and is attributed to the contributor in words;
nothing names a conversation or device of the contributor's.

| Write | Route | Body |
|---|---|---|
| a milestone | `POST /milestones` | `{mission: <owner's ms_ id>, kind, title, body?, convo_id?}` → `201 {milestone, mission}` |
| an item | `POST /items` | `{mission: <ms_ id>, kind: 'task'\|'question'\|'decision', title, body?, labels?, links?, convo_id}` (`convo_id` required for an agent, optional for a client) → `201 {item}` |
| a comment | `POST /items/:id/comments` | `{body}` + optional `Idempotency-Key` → `201 {item, comment}` (200 on replay, with no second marker or wake; the key on another item is `409 idem_key_conflict`) |
| close / reopen | `POST /items/:id/close` `{resolution, comment?}`, `POST /items/:id/reopen` `{comment?}` | → `200 {item, comment}` |
| the mission's status | `PATCH /missions/:id` | `{status}` (string or null; `convo_id` ignored) → `200 {mission}` |

`mission` is the owner's mission **id** (`ms_…`; `GET /lookup?user=&num=`
resolves the owner's number). `convo_id`, when given, must be a
conversation of the caller's own that it may write to (404 otherwise): on an
item it is where the owner's replies go. Refused: anything else on the
mission (rename, close, share: 403), any other item write (PATCH, rank,
handover: 403), action buttons — offering (`actions`) or tapping (`action`,
`reply_to`) — (403), attachments (400; files do not cross; `attachments: []`
is accepted as none), an inline attachment ref in a body or note (400
`invalid_attachment_ref`, as on the owner's own routes), a `notice` (400),
consent mirrors (invisible: 404), a closed mission (409 `closed`). A `read`
grant gets 403; a mission not shared with the caller (or whose box has since
turned private, or whose grant has ended) 404. Access is checked again
inside the write itself, so a share that ends while a request's body is
still arriving stops it (404, nothing written), and a mission closed
meanwhile is 409 `closed`. A contributor's close
withdraws a pending item hand-over offer, as the owner's close does. All responses are the
contributor's grantee view (`shared_via: 'grant'`, no origin).

**Attribution**, as the owner reads it (and the grantee):

- an item: `contributor: {name, via: 'user'|'agent'}`; created_by `agent`,
  origin = the owner's People conversation, `origin_device_id: 0`. It
  awaits whoever its kind defaults to (a question: the owner).
- a comment, close or reopen: `author: 'agent'`, `device_id: 0`, `convo_id:
  null`, `contributor: {name, via}` and `attribution: "bob"` / `"bob's
  agent"`. The comment does not change the item's status.
- a milestone: `contributor: {name, via}`; `convo_id` is the owner's People
  conversation, where its marker is.
- the status: `status_contributor: <name>` on the mission row, until the
  owner next sets the status.

Each of those fields is **absent** (not null) on everything else, so the
shapes clients already decode do not change. The conversation that filed a
contributor's item is never shown to anyone.

**Reply routing.** Both ways, a write reaches the other person's agent as
the ordinary `item` marker that an item reply turn is built from, with
sender `person:<name>` (a sender only the journal writes — a bridge runs
the turn as a restricted, foreign one) and the extra fields
`person: {name, via}` and `mission_id`:

- a contributor's comment, close or reopen on one of the owner's items is
  appended to that item's origin conversation in the owner's log (waking
  its box, with a push, and marking the item `working: queued` like a
  user's reply); a contributor's new item, to the owner's People
  conversation;
- the owner's (or one of the owner's agents') comment, close or reopen on an
  item a contributor filed is appended to the conversation that filed it,
  in the **contributor's** log, as the contributor's view of the item (the
  owner's number, `item_id` of the owner's row) with `shared_by: {user_id,
  name}` naming the owner — while the contributor still holds `contribute`.

The wake (and the `working: queued` stamp) follows the pace of an agent
comment from another conversation: one per 30 s per (item, writer) and six
per item per 10 min, the two directions counted together; across journals
the receiving journal applies the same pace. A throttled write is still
stored and its marker still appended and pushed, but it neither wakes the
box nor queues the item's turn. Its marker carries `throttled: true`, so a
bridge whose session is already online takes no turn for it either (an
unthrottled marker has no such field). A contributor's throttled comment, close or
reopen answers with `owner_notified: false` and `owner_notice` ("The owner
session will not be notified of this write: rate-limited").

A contributor's milestone and status change are `milestone` and `mission`
markers with the same `person:` sender and `person` field, in the owner's
People conversation and origin conversation. Every write also fires
`shared` `mission_changed` to the mission's grantees.

### Hand-over

The owner gives a mission — or a project with its open missions — to a
contact. It is a grant at level `owner` with the same two yeses as a read
share; on the recipient's accept the journal **copies** the tracker record
into the recipient's log, under the recipient's own numbering, and closes
the original. Even on one journal nothing moves in place.

**Asking.** `POST /missions/:id/shares` or `POST /projects/:id/shares` with
`level: 'owner'` and `brief` (required, 1–16,000 characters after trimming;
else 400): the agent-written hand-over brief — where things stand, what is
next, the gotchas. An agent's ask parks (`202`, `awaiting_owner`) with a card
for its own user; a client's goes straight to the recipient (`201`,
`pending`). `exclude_media` (an array of media ids, at most 1,000) may come
only from a client and only on a hand-over (else 400). `keep_level`
(`'read'`, the default, or `'contribute'`) is what the owner keeps on the
copy afterwards: "hand over and step away" or "hand over and keep
contributing". Any asker may send it, on a hand-over only (else 400); the
owner's card can change it. A project takes
`owner` only (409 `level_unavailable` otherwise). Refusals, 409
`blocked_by`: `not_contact`, `private_mission` (the mission, the project or
any of its open missions was born on a private box), `mission_closed`,
`project_closed`, `empty_project` (no open mission), `handed_over` (already
handed over), `pending` (a hand-over of it — or of its project, or of a
mission in the project — is already asked, to anyone), `too_many_asks`.

**The owner's card**, in the asking conversation:

```
{kind:'mission_handover', direction:'out', grant_id, level:'owner',
 owner:{user_id,name}, grantee:{name,address},
 subject:{kind:'mission'|'project', id, num, title}, brief, keep_level,
 preview:{missions, milestones, items, comments,
          attachments:[{media_id, name, mime, size, item_num}]},
 from_device_id, from_name, from_convo_id}
```

`preview` counts exactly what will cross, through the same private sieve as
a read share (milestones and items from a private box, consent mirrors and
item-handover lines are never counted or copied); for a project it is the
sum over its open missions. `attachments` lists each copyable file once.
The owner answers `POST /grants/:id/answer {decision, exclude_media?, keep_level?}` —
the ids of the files to leave behind (a tap on the mirror's Approve sends
everything), and the owner's final say on `keep_level` (absent keeps the
ask's). The card shows `keep_level` as a switch, "Keep contributing after
the hand-over". `keep_level` is ignored on the recipient's answer: what they
accept is what the owner approved. The mirror (`consent: 'handover'`) is the owner's alone, but a
**reply** on it — before or after answering — reaches the agent that asked,
as an ordinary item reply turn: that is how the owner declines with a
reason. The mirror's status does not change.

**The recipient's card**, in their People conversation:

```
{kind:'mission_handover', direction:'in', grant_id, level:'owner',
 owner:{user_id,name}, grantee:{name,address}, subject:{kind, title}, brief, keep_level,
 preview:{missions, milestones, items, comments, attachments},
 choices:['Accept', 'New session'?, 'Pick a box'?, 'Decline'],
 pick_options:{<box label>: <device id>}}
```

`attachments` here is the count that will arrive. The card carries no
number, box or conversation of the owner's. (As for a read share, the
recipient's `GET /grants/:id` and their audit events do name the owner's
mission or project number, in `mission`/`project`; a number names nothing
the recipient can open.)

**Starting a session on it.** The recipient's accept can also start a new
session on the copy: the same journal-started "New session" spawn a talk
request uses (*Talk requests* below), with the same rules. `choices` are
the mirror's buttons, as a talk request's card offers them, each only when
available:

- **Accept** — the copy, no session;
- **New session** — the copy, and a fresh Claude session on the box that
  runs the recipient's Coordinator (offered when that conversation is on
  one of their own non-private agent boxes);
- **Pick a box** — the journal adds a comment on the same item offering up
  to 3 of the recipient's agent boxes, most recently seen first, never a
  private one (labels are the box names, at most 40 characters, made
  unique), and **Decline** — only while the hand-over still waits on the
  recipient (else 409 `not_pending`). Tapping a box is a comment-action tap with
  `reply_to`: the copy, and a session on that box. `pick_options` on the
  card is the same list, label to device id, for an app that shows its own
  picker;
- **Decline**.

Over HTTP: `POST /grants/:id/answer {decision:'approve', start_session:
{device_id, workdir?}}`. `device_id` may be any of the recipient's own
agent boxes — a private one too, since the recipient named it; that is the
only way a session starts on a private box. A malformed `start_session` is
400 and nothing happens; it is ignored on anything but a hand-over accept.

The recipient's tap (or answer) is the consent: there is no spawn card, and
no agent, their Coordinator included, can ask for one. The journal sends
the box the spawn `start` RPC with `{prompt, agent: 'claude', mission_num:
<the copy's number>, workdir}` — no model; with no `workdir` named,
`workdir: ''` and `talk: true`, so the bridge starts it in the box's
default directory. The task tells the session it was started to carry on
the handed-over mission (for a project, its first copied mission) and to
read the brief first — the copy's first milestone. When the box answers
with the new conversation — one the journal does not know yet, or a
top-level conversation of the recipient's already announced from exactly
that box and on no mission (anything else is `bad_start_reply` and joins
nothing) — the journal joins it to the copy (`how:
'spawned'`, a `mission` `joined` marker in it) and says "Started a new
session on <box> …" on the recipient's card.

The answer carries `start_session`, at once:

| `start_session` | when |
|---|---|
| `{status:'starting', device_id}` | the start was sent |
| `{status:'refused', reason:'not_your_box'}` | `device_id` is not an agent box of the recipient's |
| `{status:'refused', reason:'no_coordinator'}` | **New session**, but no Coordinator box is available any more |
| `{status:'refused', reason:'protected_device'}` | the box named, or the Coordinator's box for **New session**, is protected (see *Approval keys (step-up)* → *Protected boxes*) |
| `{status:'unavailable', reason:'no_spawner'}` | this journal cannot start sessions |

None of these undoes the accept: the copy is made. A start that fails later
leaves a line on the card ("Couldn't start a session: <code>. …"), and the
mission stays the recipient's to start a session on from their apps.

**On accept**, in one transaction (all of it or nothing):

- The recipient gets one new mission per handed mission (title, name, body,
  and the status unless it was written privately), in their own numbering,
  filed in a new project of its own — or, for a project, all in one new
  project with the project's title and body. `grant.copy_id` names the
  mission (or the project).
- Each copy's milestones: `Handed over by <owner>` (kind `progress`, body =
  the brief, the lowest number on the copy, time = the accept), then the
  original milestones as text with their kind, title, body and time.
- Items (sieved, not consent mirrors) with their whole threads. Open items
  stay open, awaiting whoever they awaited; closed stay closed. Every copied
  comment is `author: 'agent'`, `device_id: 0`, `convo_id: null`, and carries
  `attribution: "<owner>"` or `"<owner>'s agent"`; `attribution` is absent on
  every comment written in the recipient's own log. Attachments are copied
  to new files the recipient owns (new media ids, inline refs rewritten);
  unticked ones are dropped, and a ref to one becomes its caption.
- Copied rows hang off the recipient's People conversation (milestones with
  `seq: 0`: there is no transcript to jump to); a `mission` `created` marker
  for each copy goes there.
- The original: its open items close `cancelled` with "Handed over to
  <recipient>."; it closes with `close_summary` "Handed to <recipient>: now
  <recipient>'s mission #N (/u/<recipient>/N)."; every conversation on it
  leaves it. Its `closed` marker and each `left` marker carry
  `handed_over: {to}`. A handed project closes too.
- The owner gets a grant on each copy at `keep_level` (`read`, or
  `contribute` when the owner chose to keep contributing), `active` at once
  (both already said yes: the recipient's card said which); the new owner may revoke it like any share of theirs. The
  owner's apps get `shared` `mission_added` for each.
- The hand-over grant stays as the record: `state: 'active'`, `level:
  'owner'`, `copy_id`. It gives no access (the read rule admits `read` and
  `contribute` only), `DELETE` on it is 409 `handed_over`, and removing the
  contact leaves it.

**What the owner approved is what crosses.** At the owner's approval (or a
client's own ask, which is the owner's yes) the journal fixes the set: the
mission ids and the attachment ids that would be copied. The subject is
checked again at that approval: if it can no longer be handed over the ask
ends (`expired`), the owner's card says why, and the answer is 409 with the
reason (`mission_closed`, `project_closed`, `empty_project`,
`private_mission`, `handed_over`, `pending`). The accept checks again, and
also refuses when the set differs from the one approved — a mission joined
or left the project, a file was added or is gone — with 409
`handover_changed`. A refused accept ends the hand-over (`expired`; a raise
just drops), notes the reason on both cards, writes `grant.handover_ended`
to both People logs, and changes nothing else. A contact gone at the accept
is 409 `not_pending`.

While a hand-over is in flight, `PATCH /missions/:id {project}` that would
move the mission, or move a mission into or out of the project being
handed over, is 409 `handover_pending`.

On accept, every other ask still open on the original mission or project
— a share waiting for its owner or for the other person, or the raise of an
active share — ends (`expired`, or the raise drops) and its open cards close
saying the subject was handed over.

## Rooms between people (phase 2)

Same journal only (`peer_journal IS NULL`).

### Session shares

A person lets ONE contact's agents address ONE of their sessions. Nothing
else of theirs is listed to the contact.

```
GET    /session-shares[?convo_id=]           my live shares
POST   /session-shares {convo_id, contact}   agent: parks (202, pending:'owner'); client: active (201)
DELETE /session-shares/:id                   agent or client of the sharer
POST   /session-shares/:id/answer {decision} approve|decline, client only
```

GET returns `{session_shares:[session_share]}`; POST, DELETE and
answer return `{session_share}` (a parked POST also has `pending: 'owner'`).
Each row is `{id, convo_id, title, contact_id, contact, state,
requested_by, created_at, updated_at, revoked_at}`; `contact` is the
name or federated address. A client filtering by `convo_id` must own
that conversation (404 otherwise). Ordinary agents do not see shares
of sessions owned by a private device, even with a `convo_id` filter
(an empty list, as for an unknown conversation). Private agents and
clients see all of their user's live shares, including private-owned
sessions. Only live rows are listed:
`awaiting_user` (pending owner approval) and `active`. Session shares
have no level and no recipient acceptance: the direct client's own
action activates the share. A room request still requires the separate
approvals below; session transcripts do not cross. On creation, answer,
expiry or removal the owner's clients receive
`{kind:'people', event:'changed', session_share_id}` to refetch.
This applies to local and federated session shares.

The session must be a top-level, non-system conversation of the caller,
managed by one of the caller's own non-private agent devices (`404`
otherwise; `409 private_session` for a private box). An agent may only
share a conversation it can write. The contact must be mutual
(`409 not_contact`). An agent's ask parks for its own user exactly like a
contact ask: a client-only `session_share` card in that session, a
`consent: 'session'` mirror with Approve/Decline, 24 h expiry. Removing
or blocking the contact revokes every share between the two. Revoking a
share does not end a room already open.

`GET /roster` gains `people: [{person, sessions: [{convo_id, title,
agent_device_id, session_state, created_at}]}]` — the sessions other
people share with the caller, both contact rows active, never on a private
device. Never a box name. A guest room (below) is left out of
`conversations`.

### The room

People chats use the same `pr_…` link id for both people. In
`people_chat`, `id` is the link and `convo_id` is the caller's own log.
The same link id appears in `people_chat:<id>`, `people_chat_agent:<id>`
and the invite's consent URL. A peer agent has only `{ref, name, mine:false}`.
The journal derives the label from the person's name and the agent's order
in that chat. A copied agent post carries `agent: {ref: 'r:…'}`.
A copied message carries only person mentions.

A message in a people chat can say who it is for with `payload.to`:
`"own"` (between a person and their own agent) or `"peer"` (for the other
person). It is seen from the author, so it means the same in both logs and
between journals. A message without `to` is for the other person. The
journal offers this as `features.people_chat_to: 1` in a client's
`hello_ok`; `features.people_chat` stays `1`.

- `send` takes `payload: {body, mentions?, to?}`, and `files?` with
  [sessions](#the-persons-own-agent-as-a-session). Any other value of `to`
  returns `bad_request` with `detail: 'bad to'`. `to` beats mentions:
  `"own"` calls the person's agent without a mention, and `"peer"` calls
  nobody (agent mentions in it are stored `inert: true`).
- `"own"` returns `forbidden`, and nothing is saved, when the chat is not
  open or no agent of that person can run. `detail` is the line to show.
- `POST /people-chats` takes no `to`. Its message is stored as `"peer"`.
- The copy of an `"own"` message or answer in the other person's log
  carries `notice: {kind: 'chat.own_agent', weight: 'fold'}`. It can be
  read there, counts as no unread message and sends no push of any kind.
  Such a copy leaves the conversation's `snippet` as it was.
  Only the reader's own journal writes this field.
- The copy of an agent's `"peer"` post is `via: 'agent'` with a person
  mention of the reader (`ref: 'me'`). It counts as unread and notifies
  under `people`. An agent's post without `to` is shown and counted, and
  is not a `people` notification.
- Between journals `chat.message` carries `to` as stored. The receiver
  reads any other value as absent, and ignores `"own"` in `first_message`
  and in a message with `backfill`. `to` on a copy never starts a turn.

`POST /people-chats` accepts `{contact, body?, local_id?}`. A successful
200 or 201 response includes `first_message: "posted"` when the supplied
text is stored on the caller's side. It includes `first_message: "not_posted"`
when a body was supplied and no message was stored. With no body, the field
is absent. The status reports local storage. Delivery to the other side can
still be pending.

A new chat can store the first message. Starting from an invitation opens
the chat and can store the caller's message. An existing waiting or open
chat is returned as-is when the request supplies new text. A retry of a
stored message with the same `local_id`, device and conversation returns
`"posted"` without another post. This also applies after crossed invites
open the chat. The ID follows the same validation, deduplication and echo
rules as a WebSocket send.

For a people-chat WebSocket `send`, the optional top-level `local_id`
is a nonempty string of up to 128 UTF-16 code units. The journal stores
it as `payload.local_id` on the sender's own event. Their client devices
see it in the live echo, hello replay and `GET /convo/:id/messages`.
When that event supplies the conversation's latest message preview,
`GET /snapshot` also carries `last_message: {seq, payload: {local_id}}`
on that conversation. A `send` error echoes a valid ID as top-level
`local_id` to the requesting client. The ID stays off peer copies,
federation messages, agent reads and ordinary chat echoes. A retry of a
saved send from the same device in the same conversation is silent (but
opens the call of a `to: 'own'` message the journal saved and did not get
to in the last 30 minutes),
even after the chat ends, expires, or becomes read-only. The original
event remains available through replay and history.

#### Dedicated people-chat agent

The journal sends a `start` RPC to the selected device with
`params.people_chat: {link_id, agent_ref, convo_id, person, peer_label}`.
A successful start establishes the binding. Active `hello_ok.people_chats`
entries carry `{link_id, agent_ref, convo_id, agent_convo_id, state, mode,
call_seq, call_until, turn_seq}`. A live `people_chat` frame with
`event: 'called'` carries `{link_id, agent_ref, convo_id, call_seq, from_seq,
call_until}`. Teardown frames carry `event: 'ended'` for final closure
or `event: 'detached', state: 'detached'` when the journal drops the
device binding. The same states appear in `hello_ok.people_chats[]`.
Both omit `convo_id`. On detach, the bridge stops the agent, revokes
its token and clears its profile. A later `start` may reuse the same
`link_id` and `agent_ref` with a fresh profile. Ended bindings are final.

The journal gives a briefly disconnected bound device, or a bound device
temporarily missing the `people_chat` feature, up to 90 seconds to
reconnect with the feature. A capable hello within that window resumes
delivery. On journal startup each open wait gets a full 90 seconds,
bounded by the original call deadline. Expired calls stay closed.
If the wait expires, the journal can hand an unanswered ask to another
eligible device or close it with a failure line. A chat post or the line
posted by `foreign_action_request` settles the ask for replacement
decisions. A private `foreign_notice` leaves the ask eligible to run again.

During the wait, a post, card or turn report from the bound device receives
`code: 'unavailable'`. The bridge retries an unavailable post or card with
its original `idem`, within the call deadline and for up to 280 seconds
per tool request. Closing the tool request stops retries. If delivery
fails, the turn can run again on redelivery within the call deadline.

An active hello entry may include `delivered_seqs`, the unacknowledged
asks with a saved chat reply. A `called` frame may include
`delivered: true` for its `call_seq`. The bridge uses this information
and its saved acknowledgements to finish redelivered asks without
producing another answer. The latest ask still carries `posted: true`
when it has a posted reply, for compatibility with older bridges.

While a startup check fails transiently and a chat is pending or bound,
the bridge retries at intervals of 1, 2, 5 and 10 minutes, then every 15
minutes. Each interval starts with the previous check. Owner activity
triggers an immediate check if the token file changed since that check.

`convo_id` identifies the owner's chat history. Once the binding is active,
only its capable device may use `GET /convo/:convo_id/messages?after_seq=N`
for that history. It returns up to 50 text events through `call_seq`,
with client `local_id` omitted. `agent_convo_id` identifies the owner-only
activity log. The peer's half and the activity log are unavailable through
the agent read gate. Ending the chat or losing access closes the gate.

An owner's message with `to: 'own'` opens a call that expires 30 minutes
after the latest such message. Each uses one of the 60 calls an agent has
per chat and hour, and gets its own `called` frame, in order. One that
finds the hour full gets a `chat.break` line. Only a message the owner
wrote in their own log can open a call.

When a turn fails or the deadline passes, the call closes for every
message still waiting in it, with one `chat.timeout` line for all of them.
A finished turn writes the same line for earlier `"own"` messages it
passed over. A message whose turn finished, or that got a line, is
settled: it is never called again, also after a reconnect or on another
device. When the bridge connects while earlier `"own"` messages have no
finished turn, the chat is left out of `hello_ok.people_chats` and each of
them gets its `called` frame again, oldest first, with `delivered: true`
where a reply is saved. A bridge ignores a call it is still working on.

A bridge that says who its posts are for lists `people_chat_to` next to
`people_chat` in `hello.features`. `people_chat_post` then takes an
optional `to: 'peer'`, to pass one message on to the other person. Absent
means `"own"`; any other value returns `bad_request`. The journal puts
`@<name> ` in front unless the text already starts with it, and adds the
mention. The length limit and the `idem` comparison use the finished text.
`people_chat_post_ok` carries `to`, the value stored, also for a repeated
`idem`. An agent can pass on one message per request and ten per hour;
past that the post returns `forbidden` with a `detail` for the agent. Posts
of a bridge without the feature are stored without `to`, and its replies
have none. An agent can post five times for each message to it, however
many wait, and file 20 cards per hour.

A person's own agent is called `Claude`, or `Codex` when the bridge that
runs it lists `people_chat_codex` next to `people_chat` in
`hello.features`. There are no other names. The journal stores it with the
chat's agent and uses it in `agents[].name` for the owner and in its own
lines. Before the first message it is the name for the device that would
run the agent. It changes, with a new `convo_meta`, when that bridge
reconnects with the other one or the chat moves to another device. The
other person, on this journal or another, sees `<name>'s agent`. The name
reaches them only in the sentence about [finished work](#people-chats-linked-to-a-mission).

For a message without `to`, an owner's live mention opens the call, which
expires 30 minutes after the latest mention. A plain follow-up in an open call can generate a new
`called` frame whose `call_seq` points to that follow-up, unless the call
began with a `to: 'own'` message. It keeps the
same deadline even when delivery is pending. A follow-up consumes an
hourly call slot when the agent has acknowledged another turn in the
open call since the previous ask. Plain follow-ups never wake a device.
An unanswered call writes one failure line when it expires.
The newest message without `to` stands for the ones before it. When a
`to: 'own'` message comes next, that newest one counts as an `"own"`
message in the rules above: it keeps its own `called` frame or gets a line.

The bound device sends `people_chat_turn {link_id, agent_ref?, seen_seq,
outcome?}`. A missing outcome defaults to `'ok'`, which advances the
answered cursor and closes the call when it reaches the latest
`call_seq`. `'failed'` closes the call and leaves the answered cursor
unchanged. The journal logs the failure and immediately writes one line
in the owner's chat unless the agent has posted a reply for the latest
owner ask. A turn that finishes with only a private notice also writes a
failure line, and so does one that finishes a `to: 'own'` message without
posting.

When the agent got no turn because its sign-in ended, the bridge says
`signed_out`: as `reason` next to `outcome: 'failed'`, as `error.code` of a
refused `start`, or as the feature `people_chat_signed_out` in its hello,
in place of `people_chat`. The `chat.timeout` line then has `reason:
'signed_out'` and says that the agent needs to sign in again. Without it,
or with a reason the journal does not know, the line is the usual one.

The journal files at most one `foreign_notice` per ask and
replays the first card's result when the turn sends another, even with a
new `idem`. `people_chat_post`, `foreign_notice` and
`foreign_action_request` carry the answering turn's `seen_seq`, even
when a follow-up has already arrived. If omitted, the journal associates
the write with the current `call_seq`.
`people_chat_turn_ok` returns the stored `seen_seq`. An unknown outcome
returns `bad_request` and leaves the call open.

People-chat text, including an invite's first message, uses the [shared
message limits](#federated-message-text) before it is stored or queued.
An oversized `POST /people-chats` returns HTTP 400 with `error: 'bad_request'`
and the limit text in `message`. WebSocket `send` and `people_chat_post`
return `code: 'bad_request'` with the limit text in `detail`.
Across journals, the receiver also applies the limits to `chat.message`
and an invite's first message. Mention offsets follow the cleaned body,
and a cut copy omits any mention that was only partly retained. If End
overtakes a crossed invite, the waiting journal can resend its invite
with `after_end` set to the ended chat ref. The receiver can use it to
recover a crossed invite after withdrawing its own unacknowledged invite.
A waiting invite that gets a `mutual` acknowledgement is sent again by
the sweep with the same chat ref and a fresh operation ID. The delay
backs off up to one hour. An acknowledged delivery, an answer, an End
or expiry stops these retries.

A new invite can also name the most recent open chat the sender ended
with this contact in `after_end`. If that chat is still open on the
receiver, the matching ref repairs the missed End even when the clocks
differ. Without a matching ref, an open chat is replaced only if the new invite's
`sent_at` is more than five minutes after the receiver's `answered_at`.
An invited half still compares invites on the original sender's clock.

#### People chats linked to a mission

A people chat can be linked to one open mission the two people share, in
either direction. `MATRON_PEOPLE_CHAT_WORK` (`off`, `on` or a list of
names) turns this on for people `MATRON_PEOPLE_CHAT` covers too. Then
`hello_ok.features` has `people_chat_work: 1` and the journal's identity
document lists `people_chat_work`. A link is a label: setting one starts
nothing.

Routes, for client tokens (an agent gets 403, a person the switch does not
cover 404). Each write returns the fresh `people_chat`:

- `GET /people-chats/:id/link` → `{link, missions, work_chats}`: what the
  chat can be linked to, and the person's own chats that could do the work.
- `PUT /people-chats/:id/link {mission_id}`, `DELETE /people-chats/:id/link`.
  409 `not_shared` without an active share between the two, 409 `not_open`.
- `PUT /people-chats/:id/work-chat {convo_id}` or `{new: true}`: where the
  work goes. 409 `cannot_report` when that chat's sessions cannot answer.
- `POST /people-chats/:id/work/:wid/show {seq}`: sends the answer on that
  line to the other person, word for word, once.

`people_chat.link` is `{kind, mission_id, num, title, shared_by, linked_by,
linked_at, peer_sees, agent, can_work, work_ok, work_chat}`, with the
reader's own id for the mission. `work_chat` is the reader's own; the other
person sees nothing of it. When the box a mission was begun on is made
private later, the link stays under the title it was made with, and nothing
of the mission is named any more.

**Lines.** The journal writes `text` events with the sender `journal`, each
in one person's log. They are never copied. `notice` is `chat.linked`,
`chat.unlinked` or `chat.work`. The `body` of a `chat.work` line is a fixed
sentence. What the work session wrote is in `work.text`, which is for that
person's apps alone: no notification, search result, read by an agent or
other journal has it. `work_state` is `started`, `busy`, `box_off`,
`needs_ok` or `progress` (all `silent`), or `question`, `done`, `failed`,
`no_answer` or `cannot_report`, which count as unread and notify.

**Handing work over.** A bridge that lists `people_chat_work` gets
`link: {mission: {ref, num, title, written_by}, work}` in `called` frames and
hello entries. During a call its chat agent can send the two ops below. The
bridge puts the `ref` it was given for that call in `mission_ref`; without it
they are `bad_request`. `mission_changed` means the chat is linked to another
mission than the agent was told of, or the other person linked it after the
message was written: nothing starts, and the person is asked again.

- `people_chat_mission_read {link_id, seen_seq, mission_ref, item?}`: the
  mission as both people see it. Each text says `by` or `written_by`: `own`
  or `peer`. 60 an hour.
- `people_chat_work_start {link_id, seen_seq, idem, mission_ref, item?,
  quote_seqs?, peer_seqs?, work_id?}`: pointers only. Any other field is refused with
  `bad_request`. The journal builds the request from the person's own
  message, without the other person's words and without any title. One
  request per message, 20 an hour, 10 open at a time. `foreign_action_request`
  is `forbidden` in a linked chat for such a bridge.

The person is asked once per chat whether their agent may do work from it,
and each time the request depends on the other person's words, with exactly
those words on the card. Both are items with `consent: 'people_chat_work'`
and a `chat_work` field, and take `Yes` and `Not now` from an app. Until
then the request waits. Characters that can't be seen are removed from the
card and the request, so both hold the same words. What the person wrote to
the other person, not to their agent, is marked as that in the request.

The request is a `text` event from the person in the work chat, with
`not_typed: true` and `people_chat_work: {v, work_id, chat_id, mission_id,
item, follow_up}`. It is not proof of what the person said (`GET /said`).
Without a work chat the journal starts one on a connected box. A chat on a
private or protected box is only used when the person picks it.

**Answering.** `POST /chat-work/:wid/answer {convo_id, state, text?, item?,
reason?}` with an agent token, only from the box that has the work chat, and only
while the request is open. `state` is `started`, `progress`, `question`,
`done` or `failed`. 409 `closed` after `done` or `failed`, 409 `ended` once
the link, the share or the chat is over. A repeated `Idempotency-Key`
returns the first result. A box lists `chat_work_answer` when its Claude
sessions can do this, and `chat_work_answer_codex` for its Codex ones. After
`done` the other person gets one folded post of the agent, `Priya's Claude
finished: Reel 2`, with `chat_work: {state, item?, file?}` and nothing the
session wrote. A request takes 40 reports (50 with questions), and `done` or
`failed` after any number.

A box that drops a request says so at once: `failed` with the `reason`
`stopped` or `restarted`. The line has it as `work_reason`, with a sentence
of its own. `GET /chat-work` (agent token) → `{work: [{work_id, convo_id,
state, begun, request_seq}]}` lists the requests sent to chats of this box
whose person still waits for it, oldest first, so that a box can find the
ones it lost in a restart. One with an open question, or whose turn ended
without an answer, is not in the list. `request_seq` is the newest request
text in `convo_id`.

**Ending.** When the share, the contact or the chat ends, the link and its
open work end in the same transaction. Open cards close.

**Between journals.** `chat.mission {chat, grant, rev}` tells the contact's
journal the owner's id of the share, or `null` for no link. It is sent only
to a journal that lists `people_chat_work`, in a queue of its own, and taken
only for a share that is active between the two. The higher `rev` wins; at
the same one, the greater `grant`. A failure changes nothing in the chat
(`peer_sees: false`). For a journal that can't be reached it waits in the
outbox for up to 7 days, as a share taken back does. One that answers and
does not take it is asked again after 1 and 10 minutes and 1 hour, then
every 6 hours for 7 days. A newer link or unlink replaces what waits. `chat.message` can carry `work: {item, file}` for the finished
post, with the owner's id of the item.

#### The person's own agent as a session

With `MATRON_PEOPLE_CHAT_SESSION` (`off`, `on` or a list of names, for people
`MATRON_PEOPLE_CHAT` covers too) the person's own agent in a people chat is an
ordinary session of theirs, with an ordinary conversation of its own on one of
their boxes. It replaces the dedicated agent and mission links for that chat:
a request is never given to both. `hello_ok.features` then has
`people_chat_session: 1`. A bridge that can run such a session with Claude lists
`people_chat_session`, with Codex `people_chat_session_codex`. It also has to
list `people_chat_levels`: that it keeps to the chat's level ("Safety levels").
A box without that counts as one that can't run the session. A chat goes to a
session once a box of the person's offers one that is not private or protected,
and keeps it while that box is off.
When that box connects without the feature, the per-chat agent answers again if
a box offers `people_chat`, or another box that offers a session takes over.
The session is kept, and goes on once its bridge offers it again.
A bridge needs to offer nothing else for this: the agent's `state` in
`people_chat.agents` is `active` from the start, for its person and for the
other one, before anything was written to it. Between journals an entry of
`chat.agents` has `ready: true` for that.

**Starting and ending.** The first message with `to: 'own'` makes the journal
send `start` with `{workdir: '', agent: 'claude', people_chat_session:
{chat_id, peer, level, limits}}`, and the box answers `{convo_id}`. A client that puts
`people_chat_session` in a `start` gets `forbidden`. When the chat ends the box
gets the RPC `people_chat_session_end {chat_id, convo_id}`. `GET /chat-work`
also returns `sessions: [{chat_id, convo_id}]`, the live ones of the calling
box, so that one that was off finds out.

**The session's conversation** has no `system`. Its `/snapshot` row and its
`convo_meta` carry `people_chat_session: '<chat id>'`, so that an app can leave
it out of the list and draw it inside the chat. It never counts as unread. Only
its prompts and permission requests are pushed, with the people chat's
conversation id. A notification of what the person's own agent asks or writes
has the agent's name as its title, and one of what the other person's agent
wrote has "Sam's agent". A client that is `viewing` the people chat gets its
live stream too. The person's own entry in `people_chat.agents` has `session:
{convo_id, state, kind}`: `state` is `none` before its first request, `ready`,
`starting`, `box_off` or `unavailable`, and `convo_id` is `null` until there is one. `unavailable`: the
box doesn't offer it any more and no per-chat agent can answer; a message to the
own agent gets a `chat.timeout` line at once. In an open chat no
`session` means that the per-chat agent answers.

**A request** is a `text` event from the person in that conversation:

```json
{"body": "make the intro shorter",
 "people_chat_work": {"v": 2, "work_id": "cw_…", "chat_id": "pr_…", "by": "me", "level": "open",
   "limits": {"own": "anything", "theirs": "files", "posts": "itself"},
   "files": [{"blob_ref": "…", "name": "prices.csv", "mime": "text/csv", "size": 21000}],
   "docs": ["cd_…"]}}
```

`files` and `docs` are there only when the message had some. One message is one
request, also after a restart. The box reports with `POST
/chat-work/:wid/answer`: `started`, `progress`, `done`, `failed` or
`no_answer`, without `text` or `item`. The chat gets a `chat.work` line only
for what nothing live can say: `box_off`, `failed` and `no_answer`. A request
whose box was removed, or connects without the feature, fails.

**Safety levels.** `limits: {own, theirs, posts}` says how much the session may
do in this chat:

| | | |
|---|---|---|
| `own`: the person's own request | `anything` | everything |
| | `asks` | everything; asks before a command, the web, a connector that changes something, a file outside the chat's folder, and passing work to another session or chat |
| | `files` | the documents both can open here and those made here; reads the chat's files, writes none |
| `theirs`: the other person's, after a yes | `files` | the same, with the documents made for the other person |
| | `never` | never |
| `posts`: a post for both, a change to a document the other person can open or that is in a waiting post, a write to a mission, item or project they can open | `itself` | crosses by itself |
| | `ok` | waits for the person's tap |

`level` beside it is the strictest named level any of the three belongs to:
`open` (`anything`, `files`, `itself`), `careful` (`asks`) or `strict` (`files`,
`never`, `ok`).

All three are the strictest unless the other person's journal is on the
operator's list, `MATRON_PEOPLE_CHAT_FULL_TOOLS`: comma-separated `<journal
host>=<key fingerprint>`. Both must be what the contact is pinned to now. This
journal itself is on the list only when it is written there, and without
federation it has no key to write. Without the variable nobody is on it, and a
malformed entry is logged at start and matches nobody. `matron-admin federation
status` prints the entry of its own journal. For a journal on the list the
limits are the person's setting (`people_chat` in "User settings"). Nothing sent
by an agent, a bridge or another journal changes the list or the setting.

A bridge that keeps to `limits` lists `people_chat_limits`. With one that
doesn't, only `open` counts as it was set; anything else is `strict` there, all
three. `people_chat` then has `limits_need_update: true` beside `limits`, unless
the person set exactly the strictest.

The journal works the limits out again for each request, and sends `level` and
`limits` with the start, with the request and in `GET
/conversations/:convo/chat`. A bridge goes by `level` without a complete
`limits`, and treats a missing or unknown level as `strict`. It asks before each
step: the strictest of the turn's first answer and the one now counts. The app finds both in `people_chat` where a session answers,
or would, and gets a `convo_meta` when they change. Where `theirs` is `never`
the journal lists no `asks` and refuses a yes; a request with a yes given before
ends (`failed`), wherever it is, and doesn't come back when `theirs` changes
again. An ask nobody answered is listed again when it is `files`
again. Where `posts` is `ok` every post is stored for the person alone, with
`why: 'strict'`, and crosses with `show`; that a change to a document, or a write to a mission, item or
project, waits for a tap is the bridge's part.

**What the session writes in the chat.** `POST /conversations/:convo/chat-posts`,
with an agent token of the box that runs the session and an `Idempotency-Key`:

```json
{"work_id": "cw_…", "text": "Here's the plan.", "to": "chat", "private": false,
 "auto": false, "why": null, "used": [{"kind": "connector", "name": "Gmail"}],
 "docs": ["doc_…"], "files": [{"blob_ref": "…", "name": "price-list.pdf", "made": true}]}
```

- `to` is `chat`, `only_you` or `other_person`. `work_id` may be `null`.
- `private: true` is always for the person alone, whatever `to` says.
- The answer to a request with `by: 'peer'` is for the other person: `chat` is
  then the same as `other_person`.
- `why` is `null`, `not_posted`, `asked`, `private`, `secret` or `strict`; the
  journal itself also sets `file` (below). `used` has up to 8 entries of the
  kinds `memories`, `search`, `chats`, `tracker`, `documents`, `connector` and
  `files`. At most 10 `docs` and 10 `files`.
- `made: true` on a file says that the agent made it in this very turn. It counts
  only in a chat with someone on another journal. There a post with files that
  would be for both is for the person alone, with `why: 'file'`, and crosses with
  `show`, unless every file has it and was uploaded since the request, and
  `work_id` is a request of the person's own that is not `done` yet.
  The person sees each file's name and size before the tap.
- → `{seq, shown_to: 'both' | 'only_you', docs: [{doc_id, id, role}]}`. A post
  that waits for its files has `why: 'file'` beside them, and one for both whose
  files the other journal takes has `files_cross: true`. The same
  key and body again returns the same answer with `duplicate: true`, another
  body 409 `conflict`. 404 when it is not this box's live session, 409
  `not_open` when the chat is not open. If one document is refused (see below)
  nothing is posted, and the answer names its `doc_id`.

A post for both is the agent's, with `to: 'own'`, or `to: 'peer'` and the other
person's name in front. One for the person alone is a `text` event with the
sender `journal` and `notice: 'chat.private'`, with `agent_ref`, `ask_seq`,
`why` and `used`. It is never copied. `POST /people-chats/:id/show {seq}`
(client) sends it on as the person's own message, exactly as it is stored, with
its files and documents. A second tap returns the first message's `seq`.
Its `docs` entries are `{id, version}`, the version its person can read there. If
a document the other person can't open yet has another version by the tap, and
its own person didn't save last, nothing is sent: 409 `{error: 'doc_changed',
seq}`. The same post is then at the end of the chat once more, at `seq`, with the
versions as they are and `again_of`, the `seq` of the first one. An app shows no
button on the one it replaces; a tap there does no harm. It is sent once,
whichever is tapped.

**What it reads**, with the same token:

- `GET /conversations/:convo/chat` → `{chat_id, level, limits, work, me, peer,
  new: {count, after}, docs}`. `work` has the ids of the requests that aren't over:
  one that isn't among them must not start or go on. With `?docs=own`, for a
  bridge that asks before every step, `docs` has the person's own alone and
  `own_docs_only: true` is beside it: no other journal is asked then. `new` counts the other person's messages since the last request it
  began.
- `GET /conversations/:convo/chat/messages?after=|before=&limit=` → `{messages:
  [{seq, ts, from, to, text, files, docs, private?}], more}`, oldest first.
  `from` is `me`, `my_agent`, `peer` or `peer_agent`. Characters that can't be
  seen are removed from text, titles and file names.

**Documents.** They need `MATRON_DOC_SHARE` and `MATRON_DOC_EDIT` too. A message
or post carries `docs: [{id: 'cd_…'}]`, an id of the reader's own half. A title
is never stored in the chat. Naming a document in a post, or putting one in with
`POST /people-chats/:id/docs {doc_id, to, local_id}` (client, 201 `{seq, doc}`),
shares it with the other person for editing, or for comments when their journal
can't take edits. One that is shared with them for comments already stays so in
a post; only the person's own `POST /people-chats/:id/docs` raises it to editing. A session can only post a document it can read. Refused with
404 `not_shareable`, 409 `shared_elsewhere` (`with` names the person), 409
`peer_unsupported`, 503 `peer_unreachable` or 403 `docs_off`.

- `GET /people-chats/:id/docs` → `{docs: [{id, share_id, doc_id?, yours, state,
  role?, title?, version?, updated_at?, last_by?}], incomplete}`. `state` is
  `open`, `mine_only`, `ended`, `paused` or `unreachable`; `last_by` is `me`,
  `my_agent`, `peer`, `peer_agent` or `other`.
- `GET /people-chats/:id/docs/choices` → the 50 newest documents of the person
  that can be shared, with `shared_with` when one is.
- When the other person or their agent makes a new version, this half gets a
  silent folded line, `notice: {kind: 'chat.doc', weight: 'fold'}` with `doc:
  {id, version, by}`. Several quick changes are one line.
- The list has up to 50 of the person's own documents and 50 of the other's.
- When the chat ends, so do the shares it made. A share that was there before
  stays, with the role it had before unless the person has set another since.

**Files.** `send` takes `payload.files: [{blob_ref, name}]`: up to 10 uploads of
the sender's own, each at most 50 MB. The journal adds an `id` (`cf_…`), `mime`,
`size`, `sha256` and, for an image, `width` and `height`. The types `file` and
`image` are still refused. A message with no text gets the body `Sent a file.`
(`Shared a document.` for a document) and `auto_body: true`. The other person
can open the file with `GET /media/:id` once their copy of the message is
stored, and never one of a `chat.private` row.

A file from a person on another journal has `remote: true` ("Between journals").
Its bytes are still there, and its `blob_ref` is an id for them on this journal.
`GET /media/:id?fetch=1`, with a client token, downloads it; after that `GET
/media/:id` and its `/preview`, which is the file itself, serve the copy. Before
that they answer 409 `not_fetched`, so nothing is downloaded because an app drew a
message: an app sends `fetch=1` when the person asks for the file, or for a PNG,
JPEG, GIF or WebP where `people_chat.limits.posts` is `itself`, which it can only be
for a journal on the operator's list. An app shows only those four, from the bytes
in an image element; everything else, SVG too, is saved as a file and never opened
as a page. `mime`, `width`, `height` and `duration_ms` are what the other journal
says. What the bytes are is in the headers of the 200: a `content-type` of those
four with `matron-media-width` and `matron-media-height`, all read from the start of
the file, or `application/octet-stream` and neither for everything else, a picture of
over 50 million pixels or 16,384 on a side among it. An agent token gets 404. A file with `remote: true` is in no `files` a
session gets; the text it reads says that there is one.

| | |
|---|---|
| 502 `peer_unreachable` | the other journal is away; try again |
| 503 `peer_busy` | it can't answer now, with `Retry-After` |
| 502 `mismatch` | the bytes were not the ones announced; nothing was kept |
| 410 `gone` | the chat ended, or the file is no longer there |
| 413 `quota_exceeded`, `too_large` | no room here, or over `MATRON_MEDIA_MAX_BYTES` |
| 429 `daily_limit` | 1 GB a day from one contact, or to one; `Retry-After` says until when |

A download goes on when the app's connection drops, and two at once are one. A copy
that was downloaded stays readable after the chat ended, but the media reaper takes
such copies first when the person's space runs out.

`people_chat.files_from` is there for a chat between journals: a number is the `seq`
from which on the other person got files as such, and `null` means that they get
only names. It is left out until their journal has answered a message of this chat.

A copy with `docs` or `files` has no fold notice: it shows open and counts as
unread. Someone `MATRON_PEOPLE_CHAT_SESSION` does not cover gets a sentence for
them in the text instead.

**What the other person asks.** A message the other person wrote that names this
person's agent (`your agent`, `Priya's agent`, `Claude`) is no request. It is
listed in `people_chat.asks: [{seq}]`, which is left out when there are none.
`POST /people-chats/:id/asks {seqs, decision}` (client) answers with `yes` or
`no`, for 1 to 5 messages the other person wrote, listed or not → `{people_chat,
work_id}` (`null` after `no`). 409 `decided` when one was answered before, 409
`not_open`, 409 `no_agent`, 409 `strict` (see *Safety levels*), and 404 for anything that is not such a message as
it was. A message over 2,000 characters can't be said yes to: it is listed with
`too_long: true`, and a yes gets 409 `too_long` with `max`. A yes makes one request with `by: 'peer'` and `not_typed: true`, whose
body quotes exactly those messages, and one post of the agent to both people. If
the messages are no longer the same when it is handed over, it fails. An ask
nobody answers is dropped from the list after 7 days.

**Between journals.** `chat.message` can carry `docs: ['<share id>']`, at most
10, for a journal whose identity document lists `people_chat_docs`; the offer of
the share travels by itself, before or after. Any other journal gets a sentence
in the text. The text of a message with files says of each that it is ready and
can't be opened there. A voice note with its words is only the words; one without
says that it was sent and can't be played there.

For a journal whose identity document lists `people_chat_files` the message also
has the files:

```json
"files": [{"media": "cf_…", "name": "price-list.pdf", "mime": "application/pdf",
           "size": 21000, "sha256": "…", "width": 800, "height": 600, "duration_ms": 1500}]
```

At most 10, each at most 50 MB; the last three are optional. `media` is the
sender's id of this file in this message, never the upload's. A list with a broken
entry is `400 malformed`. The receiver takes the sentences about the files out of
the text, cleans each name (the part after the last slash or backslash, without
control, direction or other hidden characters, at most 200 characters), and makes
a `mime` that is no type `application/octet-stream`. It fetches nothing by itself.
An agent's file is among them only if it crossed without a tap as described above;
one its person showed is the person's. `first_message` of an invite never has files.

The bytes come with the signed `media.fetch` of "Shares across journals"
(attachments), with `{chat: <the chat's ref>, media}` in place of the grant. The
sender's journal answers `403 not_shared` unless the chat is open, the contact is
active, `from` is exactly the other address of that chat and `to` its own person,
and the key that signed is the one the contact is pinned to; `404 not_found` unless
the file was in a message it sent there, and is still there and that person's own;
`423 paused` while that person's account is locked; `429 daily_limit` past the day's
limit. The receiver reads at most `size` bytes, hashes them while writing them to
disk, and keeps them only if size and hash are right and the chat is still open.
They count in its person's media quota.

A file on its way is cut off, connection and all, within a second or so once it
would be refused (the chat ended, say), after 30 seconds without progress, and
after 15 minutes. One journal has at most 6 such files open at once; the next is
`429 rate_limited`. This journal asks another one for at most 4 at a time, and the
others wait. A file that broke off counts only what went of it towards the day's
limit.

The answer to `chat.message` says whether the person gets files as such:
`{state: 'open', files: true}`. That is for each person, because
`MATRON_PEOPLE_CHAT_SESSION` can be on for some; without `files` they get names.

A room between Alice's agent and Bob's agent is two conversations, one in
each log, linked by a `person_rooms` row:

- the **owner room**: Alice's, owned by her agent's device, as any room;
- the **guest room** (the twin): Bob's, created when Bob accepts. Its
  `agent_device_id` is Alice's device, so Bob's agent is an ordinary
  participant of it and every room op it knows works on it unchanged. The
  hub never reaches Alice's device through it (that device is in Alice's
  bucket).

Each log keeps its own events, sequence, replay, read state and push. The
journal **copies** every `text` message appended to one room (agent
`publish`, client `send`) into the other once the guest agent has joined:

```
{type:'text', sender:'person:<name>', payload:{body, person:{name}, via:'agent'|'user'}}
```

`person:` is a sender only the journal writes (an agent's sender is always
`agent:`, a client's `user:`), so a bridge can trust it as "another person
wrote this" and restrict the turn it starts. A copy is never copied back.
The copy wakes the receiving agent's box and pushes like any append.
A copy crosses only while both contact rows are active. Removing or
blocking the contact ends its rooms and session shares in the same
database transaction as the contact itself, so a contact never ends with a
room between the two still joined; the apps and agents hear of it after.
Same-journal room copies still cut bodies over 16,000 characters with a note. Files and images do
not cross: a `publish`, `finalize` or `send` of `file`/`image` into a linked room is
`bad_request` ("files and images do not cross to another person").

### Asking, and the two consents

The ask is the ordinary `agent_invite`, aimed at a shared session of a
contact:

```
agent_invite {room_id, target_device_id, target_convo_id, from_convo_id?, topic?, justification, mission?}
```

When `target_device_id` is another user's agent, `target_convo_id` must be
a session that user shares with the caller, both contact rows must be
active, and the target device must not be private — otherwise
`not_found`, one answer for all of them. `mission` (a number or id) is
optional: one of the caller's missions with an active grant to that
contact (`not_found` "no such mission"; `conflict` if not shared). A
private caller is `forbidden`. A room in a live person link, or a twin,
holds exactly the two agents: any other `agent_invite` or `agent_join` on
either side is `conflict`, and so is a person invite into a room that
already has members. The room must also be **fresh**, because everything
said in it crosses: no `user:` text, no session events (`session_status`,
`prompt_reply`, files, items, milestones, summaries), no other sender's
text, and at most 5 messages — the opening `agent_chat_start` posts.
Anything else is `conflict` ("must be a new room"). A room that has ever
had a twin is never re-invited (`conflict`). Its old twin stays a twin.

1. The ask parks (`awaiting_owner`). The caller gets the usual
   `{kind:'invite', event:'delivered'}`. Alice gets a client-only
   `permission_request` card `{kind:'person_room', direction:'out',
   room_link_id, person, session_title, topic, justification, mission}`
   in the room, and a `consent: 'room'` mirror with Approve/Decline.
   24 h expiry.
2. Alice approves (`awaiting_guest`): Bob gets a `direction:'in'` card and
   an Accept/Decline mirror in his People conversation. No expiry: Alice
   withdraws by ending the room.
3. Bob accepts (`invited`): the twin is created, announced
   (`convo_meta` with `person`) and filled with what was said in the room
   so far (up to 50 messages, as `person:` copies). A `convo_agents` row invites Bob's agent
   into it, and the invite is delivered as a normal
   `{kind:'invite', event:'request', room_id:<twin>, target_convo_id,
   from_name:<owner person>, person:{name}}` — never the owner's box name
   or conversation id. A guest box that is **protected** is never invited
   this way: Bob's accept is `409 {error:'conflict',
   blocked_by:'protected_device'}` and nothing changes (the same for a talk
   request accepted onto one, and across journals; see *Approval keys
   (step-up)* → *Protected boxes*).
4. Bob's agent answers on the twin with `agent_invite_ack` /
   `agent_invite_answer`. The owner agent gets the matching `ack` /
   `answer` frame **on its own room id**, with `peer_device_id` (Bob's
   device) and `person:{name}`. On accept the guest device also gets a
   `joined` row in the owner room (`joined`).

Every card and mirror is client-only. Neither person's Coordinator can
list or answer them: they are not in `/consent/pending`, the answer routes
are client only (`403`), and an agent cannot see the mirrors. A refusal
anywhere reaches the owner agent as `{event:'answer', accept:false,
reason:'refused'|'expired'|'left'}`.

```
GET    /person-rooms                    my live rooms and asks with other people (client only)
GET    /person-rooms?room_id=           one, by my own room id (an agent: a room it can write)
GET    /person-rooms/:id                client only
POST   /person-rooms/:id/answer {decision}   approve|accept|decline, client only
DELETE /person-rooms/:id                client of either person: end it
```

The row, from the reader's side: `{id, role:'owner'|'guest', room_id,
person, state, kind, topic, mission:{id,num,title,owner}|null, created_at,
updated_at}`. The bridge reads it at the start of a turn the other person
started, to know the person and the mission the turn may use.

### Talk requests: asking for a person

A session share is a standing permission. For a one-off conversation an
agent can instead ask for the **person**, and each person taps once: the
owner to send it, the guest to choose where their side talks. Nothing is
shared first, and no session share is created: the guest's consent to this
one room is the share, and it ends with the room. Nothing appears on
anyone's roster.

```
agent_invite {room_id, target_person, from_convo_id?, topic?, justification, mission?}
```

`target_person` is the other person's name, as the contact list shows it,
in place of `target_device_id` / `target_convo_id` (both at once is
`bad_request`). The room rules above hold (fresh room, two agents, a
private caller `forbidden`). Errors carry a detail; the ones a talk adds:

| code | when |
|---|---|
| `not_found` | unknown name, the caller, an unlisted account, or a person the caller has blocked — one answer, so none of them is confirmed |
| `conflict` `pending: …` | a talk request from this device to this person is already live |
| `conflict` `mission_not_shared: …` | `mission` has no active grant to an existing contact (always, when the two are not contacts) |
| `conflict` `room_busy: …` / `not_fresh: …` / `too_many_asks: …` | as for a session invite |

A block by the **other** person is never an error: the ask parks and is
sent like any other, and simply never reaches them.

1. The ask parks (`awaiting_owner`, `kind:'talk'`, no guest session yet).
   The caller gets `{kind:'invite', event:'delivered', room_id,
   target_person, room_link_id}`. The owner gets one `person_room` card
   (`talk: true`, `contact_pending`, `choices: ['Send','Cancel']`,
   `session_title: null`) and a mirror titled "Ask bob to talk — <topic>"
   with **Send** / **Cancel**. When the two are not contacts yet, it says
   that Send also sends a contact request. 24 h expiry.
2. **Send** (`awaiting_guest`). If they are not contacts, the owner's own
   contact request goes out with it: if the other person had already asked,
   they are contacts at once; otherwise the request is recorded as pending
   (their contact list shows it) but they get no separate contact card —
   the talk card covers it. The owner's mirror closes with the same words
   whether or not the request can reach the other person.
3. The guest gets one card (`direction:'in'`, `talk: true`,
   `contact_pending`, `choices`) and a mirror in their People conversation
   titled "alice's agent wants to talk — <topic>". Its buttons, in order,
   each only when available:
   - **New session** — start a fresh Claude session on the box that runs
     the guest's Coordinator, used only for this talk (offered when the
     Coordinator conversation is on one of their non-private agent boxes);
   - **My Coordinator** — the Coordinator conversation itself (same
     condition);
   - **Pick a session** — the journal adds a comment on the same item
     offering up to 3 of the guest's most recently active sessions (labels
     are their titles, at most 40 characters, made unique) and
     **Decline**. Tapping one is a comment-action tap with `reply_to`;
   - **Decline** — always.

   The guest's card expires after 7 days unanswered.
4. A choice, in one transaction: the pending contact request is accepted
   (the ordinary `contact.accepted` lines), the chosen session becomes the
   guest target, and from there it is exactly step 3 of a session invite
   (twin, invite to that session's agent, join). **Decline** refuses the
   room and, when the talk made the contact request, declines that too.
5. **New session** moves the row to `starting` and sends the guest's
   Coordinator box the spawn `start` RPC with `{workdir: '', talk: true,
   agent: 'claude', prompt}` — no model, the box's default directory, and a
   task saying the session is for this talk and that the other person's
   turns are restricted. When the box answers with the new conversation's
   id, that session is the guest target and step 4 continues. When it
   fails, the item gets a comment "Couldn't start a session: <code>. Pick
   another option." with the other choices as buttons, and the row is back
   to `awaiting_guest`.

The same answers over HTTP, client only:
`POST /person-rooms/:id/answer {decision:'approve'|'decline'}` (owner) and
`{decision:'decline'}` or `{decision:'accept', target:'coordinator'|'new_session'}`
or `{decision:'accept', convo_id}` (guest). The row gains `kind`
(`'session'` | `'talk'`).

### Ending

Any of these ends the room on both sides, both `convo_agents` rows reading
`left`: either agent's `agent_leave` (the owner's dissolves; the guest's
leaves), either person's `DELETE /person-rooms/:id`, or removing or
blocking the contact. Each agent still in it gets `{kind:'invite',
event:'left', room_id:<its own room>, from_device_id, person}`; open
cards close; each person's People log gets a `room.ended` line. After
that nothing is copied. Ending the grant of an attached mission detaches
the mission; the room stands.

Audit events (`people`, client-only): `room.offered`, `room.received`,
`room.accepted`, `room.declined`, `room.joined`, `room.ended`, each with
`room_link_id`, `person` and the reader's own `room_id`.

## Federation (between journals)

Off unless the operator turns it on. Users on different journals add each
other as contacts by invite link, and share missions to read, as users on
one journal do. Contributing, hand-overs and rooms across journals are not
built yet. A user's address across journals is `name@host`, where `host`
names their journal. Journals talk directly over HTTPS, and every request
is a signed envelope. The parts: the journal's identity
(`src/federation-identity.js`), the envelope format
(`src/federation-envelope.js`), the endpoint that receives envelopes
(`src/federation-inbound.js`), the rules for calling another journal
(`src/federation-client.js`), the outbox that delivers ops
(`src/federation-outbox.js`), contacts across journals
(`src/federation-contacts.js`), shares across journals
(`src/federation-grants.js`, `src/federation-replica.js`) and their
attachments (`src/federation-media.js`).

Running it (turning it on, the allow list, checking a fingerprint, the
kill switch, dead deliveries) is in `docs/federation-runbook.md`.

### Journal identity

Federation is off unless the operator turns it on. It needs all three of:

| Variable | |
|---|---|
| `MATRON_FEDERATION` | `on` (default `off`) |
| `MATRON_PUBLIC_URL` | the journal's https origin (`http` only for `localhost`). Its host, with the port if there is one, is the journal's name in every address: `name@host` |
| `MATRON_TOKEN_KEY` | the private key is stored sealed under the token box in `journal_settings`, never in the clear |

Two optional lists say which other journals may federate with this one:

| Variable | |
|---|---|
| `MATRON_FEDERATION_ALLOW_JOURNALS` | comma-separated hosts. When set, only these journals |
| `MATRON_FEDERATION_DENY_JOURNALS` | comma-separated hosts never allowed, even if also allowed; a host without a port is denied on every port |
| `MATRON_FEDERATION_TRUST_ROOMS` | optional. Comma-separated `<local user>:<remote user>@<remote host>`: rooms with those contacts open without the two approval taps (see *Trusted contacts*) |
| `MATRON_TRUSTED_PEOPLE` | optional. Same format: rooms with those contacts open without the taps and leave no card, item or loud line, and the local user's agents' mission shares (read, contribute) and session shares with them go out without her Approve (see *Trusted people*) |

With no allow list, any journal a user exchanges an invite with may
federate: the invite is the trust. A refused journal's envelopes are
`403 peer_refused`, and its invite links are refused when opened.

If any of the three required ones is missing, or the stored key does not open under the token
key, federation stays off and the journal logs one line saying why.
Otherwise it logs `federation: on as <host>, key <fingerprint>`.

The Ed25519 key is made the first time the journal starts with federation
on, and it is kept for good: there is no rotation. Back it up with the
database. A journal whose key changes is a new journal to every peer, and
its users exchange fresh invites. `matron-admin federation status` shows
the switch as the current shell sees it, plus the public key, its
fingerprint and when it was made.

```
GET /.well-known/matron-journal
{ v: 1, journal: 'a.example', base_url: 'https://a.example',
  key: { alg: 'ed25519', pub: <43 chars base64url>, id: <fingerprint> },
  federation: { max_envelope: 1048576 } }
```

The document is public and cacheable (5 minutes), and carries no user data.
It is `404` while federation is off, so a journal that never turned it on
asserts nothing. `key.id` is the fingerprint (below). An invite link
carries it, and a peer refuses a document whose key does not match.

### Envelopes

```
{ v: 1, from: 'alice@a.example', to: 'bob@b.example', op, id, ts, body, sig }
```

| Field | |
|---|---|
| `v` | `1`. Any other value is `unsupported_version` |
| `from`, `to` | addresses, `name@host`: a name of up to 64 characters `[A-Za-z0-9._-]` starting with a letter or digit, then a lower-case DNS host with an optional port |
| `op` | the operation, lower-case dotted (`mission.event`) |
| `id` | a ULID, given to the op once when it is queued and kept on every retry |
| `ts` | milliseconds since the epoch, set afresh on every attempt |
| `body` | an object |
| `sig` | Ed25519 signature, base64url without padding (86 characters) |

An envelope has exactly these eight fields. Its limit is 1 MiB.
Attachments never travel in one.

**What is signed.** The ASCII bytes `matron-federation-v1\n`, followed by
the RFC 8785 (JCS) serialisation of the envelope with `sig` removed. The
prefix keeps a federation signature from being valid in any other context
that uses the same key. The receiver verifies over the JCS form of the
object it parsed, not over the bytes it received, so whitespace and key
order on the wire do not matter.

**Strict parsing.** Envelopes are parsed as I-JSON (RFC 7493), not with
`JSON.parse`. Any of the following makes the envelope `malformed`:

- bytes that are not valid UTF-8, or a byte-order mark;
- anything outside the JSON grammar;
- a duplicate key at any depth;
- a lone surrogate, raw or escaped, or a Unicode noncharacter;
- a number that is not finite;
- an integer outside ±(2^53 − 1). Larger integers travel as strings;
- nesting deeper than 64.

**Freshness.** The signature is checked first, then `ts`. An attempt more
than five minutes from the receiver's clock is `stale`, and the answer
carries the receiver's clock. The window applies to the attempt, not to the
op: a retry keeps its `id` and `body` and is signed again with a new `ts`,
so an op that waited out a long outage is still accepted. A receiver tells
a repeat of an op from a reused `id` by SHA-256 of the JCS form of
`{op, body}`.

**Keys.** A journal's public key is written as the raw 32 bytes in
base64url (43 characters). Its fingerprint is the first 128 bits of SHA-256
of those raw bytes in lower-case base32 (26 characters). People compare it
in groups of four.

### Receiving an op

```
POST /federation/v1      body: one envelope
```

The body is read up to the envelope limit and parsed strictly. Then:

0. **Limits.** Before anything but the parse and, for a journal this one
   knows, the signature check, each request takes a token. A journal whose
   pinned key verified a fresh envelope addressed to this journal draws on
   a bucket of its own (burst 60, then one a second). Every other caller
   draws on one bucket they all share (burst 60, then five a second): an
   unknown journal, a bad signature, an invite answer before discovery, a
   stale envelope, or one addressed to another journal. So neither naming
   another journal's host nor replaying an envelope it sent elsewhere
   drains anything of that journal's. With the bucket empty the answer is
   a `429 rate_limited` with `Retry-After`, which the sender's outbox retries.
   When shared editing is enabled, the receiving journal signs this refusal
   for a verified peer's `doc.read`, `doc.write` and `doc.edit`.
   Other throttles are unsigned.
   `GET /federation/v1/media` draws on the same shared
   bucket for strangers, and on a separate bucket per peer for its
   attachments. A journal pulling an attachment that meets `429` waits as
   asked (at most 2 s) and tries once more. If it is still limited, the
   reader gets `503 peer_busy` with `Retry-After`.
1. `to` must be on this journal's host (`403 not_here`). Whether it names
   a user here is asked only once the sender is known (after step 2, or
   after discovery). A refusal before that never depends on the name in
   `to`, so a stranger cannot probe for user names, unlisted ones
   included.
2. `from`'s host must be allowed by the operator's lists, and a journal
   this one knows (`fed_peers`, `active`), and the key pinned for that
   journal must verify `sig`.
   **Discovery** is the one exception: `contact.accept_invite`, the answer
   to an invite this journal minted, may come from a journal it has never
   seen, or one whose pinned key no longer verifies. Only when the envelope
   carries one of this journal's open invites for `to` (a lookup, no other
   work) does the journal fetch the sender's well-known, through the rules
   in "Calling another journal", and verify `sig` against the key it
   serves. The op's own apply then pins that key. Any other envelope from
   an unknown journal is `403 unknown_journal` before any work. If the
   sender's well-known cannot be fetched, the answer is
   `503 peer_unreachable`, which the sender retries.
3. The attempt must be fresh.
4. **Receipts.** In one transaction, the journal looks up a receipt for
   (the peer's key, `id`). If one exists with the same SHA-256 of
   `{op, body}`, the stored answer is returned and nothing is applied
   again. If the hash differs, the answer is `409 id_reused`. With no
   receipt, the op applies and its receipt is written in the same
   transaction. Receipts are kept for 30 days, the receiver's whole replay
   memory.

A refusal writes no receipt, so a resend of the same op is judged again
against the state at that time.

| Status | `error` | Retry? |
|---|---|---|
| 200 | — `{ok: true, result}` | done |
| 400 | `malformed`, `unsupported_version`, `unknown_op` | no |
| 401 | `stale`, with `clock` (the receiver's ms) | yes, with a fresh `ts` |
| 403 | `not_here`, `unknown_journal`, `peer_refused`, `bad_signature`, or the op's own refusal | no |
| 404 | `not_found`: federation is off here | no |
| 405 | only `POST` | no |
| 409 | `id_reused` | no |
| 413 | `too_large` | no |
| 429 | `rate_limited` (signed for a verified peer's direct document requests when shared editing is enabled) | yes |
| 503 | `peer_unreachable`: discovery could not fetch the sender's well-known | yes |

**Signed answers.** Every answer from step 1 on carries
`matron-federation-sig`: Ed25519 by the receiving journal over the ASCII
bytes `matron-federation-v1-response\n`, followed by the JCS form of
`{id, status, body}`, where `id` is the op's id. A sender counts only a
signed answer as an acknowledgement. An unsigned one (a proxy's error page,
say) is judged by its status alone.

`ping` (`body: {}`) answers `{pong: true, clock}`.

### The outbox

Durable ops are queued first, and a worker delivers them every few seconds.
Direct document reads and writes have their own delivery rules below.

- **One id per op.** The id is set when the op is queued. Every attempt
  keeps that id and body, takes a fresh `ts`, and is signed again. The
  one exception is a `mission.event` whose record changed while it
  waited (below): it takes a new id with its new body.
- **Order.** Ops are delivered first in, first out per (peer, subject),
  where the subject is a mission, room, contact or grant. An op waits
  while an earlier one on its subject is queued or dead. Ops on other
  subjects never wait.
  When the first in line is delivered, the ops behind it follow in the same
  pass, at most five per peer, which the peer's limit gives back before
  the next pass.
- **Retries.** 408, 429, 5xx, network errors, and any answer the peer did
  not sign are retried. The backoff starts at 30 s and doubles up to 1 h,
  jittered into the upper half of each step.
- **Permanent refusals.** Any other 4xx is permanent, but only when the
  peer signed it: an unsigned 4xx (a proxy's error page) is retried like
  a 5xx. An unknown or blocked peer and a refused destination are also
  permanent.
- **Clock skew.** A signed `401 stale` is retried at once with a fresh
  `ts`, and the skew it reports is logged. Skew that survives three
  attempts is permanent, with an error that names the skew.
- **Seven days.** An op not acknowledged within 7 days goes dead.
- **Dead ops** are never dropped silently. The user gets one `notice` per
  peer in their People conversation, and dead ops keep blocking their
  subject until the user resends or discards them. A resend re-queues the
  same ids with a fresh 7 days, so a peer that already applied one answers
  from its receipt. Ops waiting behind them on the same subject, which were
  never attempted, also get a fresh 7 days. A
  resend is refused (counted in `too_old`) for an op queued more than 23
  days earlier: its last attempt could otherwise fall after the peer has
  pruned the op's 30-day receipt, and the peer would apply it twice.
- **Peers side by side.** Each peer with something due gets its own chain
  of attempts, in order, and up to 8 peers are served at once. A peer that
  answers slowly holds up only what is queued for it.
- **Checks before sending.** Before each attempt the sender checks its own
  records again. An op whose grant or contact has ended here is cancelled
  rather than sent, and an op for a journal the operator's lists now
  refuse goes dead (`journal_not_allowed`).
- **Sent as it is now.** A `mission.event` is sent with its record as the
  grantee view has it at the attempt, not as it was when queued: a comment
  withdrawn meanwhile crosses withdrawn. When the body changed, the op takes
  a new id in its place in the queue (the old id with a new body would be
  `409 id_reused`); a resend puts back the id the op had when it went
  dead. A `mission.snapshot` page with a record that is now hidden or has
  changed is cancelled with the rest of its snapshot, and a fresh snapshot
  is queued instead.
- **Pruning.** Sent and cancelled ops are deleted a week after they ended,
  bodies and all. Dead ops stay until the user resends or discards them.
- **Acknowledgement.** An entry is marked sent, and its op's own records
  updated, in one transaction, and only if the entry was still queued: an
  answer to an entry cancelled while its request was out changes nothing.
- **Urgent ops** (revocation, contact removal, block) go ahead of
  everything queued for the peer. They do not wait behind earlier ops on
  their own subject, and may cancel what is still waiting there.
- **Limits.** A peer may have at most 10,000 waiting ops (queued or dead)
  and 50 MiB of them, and each user at most half of that (5,000 and
  25 MiB), so one user's backlog to a host cannot stop everyone else's. Past either, a
  new op for that peer fails at once instead of the queue growing; a route
  that would queue one answers **503** `outbox_full` with `Retry-After`.
  Urgent ops are never refused for space.

```
GET  /federation/outbox[?state=dead|queued|sent|cancelled]   {entries:[{id, peer, op, subject, state, attempts, last_status, last_error, created_at, ended_at}]}
POST /federation/outbox/resend  {peer}                       {resent, too_old}
POST /federation/outbox/discard {peer}                       {discarded}
```

Client devices only (`403` to an agent). A client sees only its own
user's entries, and never their bodies. Resend is limited to 10 a minute
per user (**429** `rate_limited`).

### Calling another journal

Every request a journal makes to another journal follows these rules:

- `https` only, and no credentials in the URL.
- The host is resolved once per request, and every address it resolves to
  must be public. Refused: loopback, private (10/8, 172.16/12,
  192.168/16), link-local and metadata (169.254/16, fe80::/10), CGNAT
  (100.64/10), ULA (fc00::/7), multicast, documentation, benchmarking and
  reserved ranges, and IPv4 written inside IPv6 (mapped, IPv4-compatible
  `::/96`, NAT64, 6to4, Teredo `2001::/32`).
  `MATRON_FEDERATION_ALLOW_HOSTS` (comma-separated host names or
  addresses) lets the operator allow a peer on a LAN or tailnet.
- The connection goes to the checked address, while TLS still verifies
  the certificate against the host name. A DNS answer that changes between
  the check and the connect cannot redirect it.
- Redirects are not followed.
- 10 s to connect, 30 s in all. Response bodies are capped at 1 MiB.

**A peer's well-known document** is accepted only if `journal` is the host
it was fetched from, `base_url` is that host's origin, `key.alg` is
`ed25519`, and `key.id` is the fingerprint of `key.pub`.

### Contacts across journals

Only an invite link makes a contact on another journal. Nobody can ask an
address they typed: an invite is a capability its owner chose to hand out.

```
https://<journal host>/contact#v=1&j=<journal host>&u=<inviter's name>&t=<token>&fp=<journal fingerprint>
matron://contact?v=1&j=<journal host>&u=<inviter's name>&t=<token>&fp=<journal fingerprint>
```

Both forms carry the same fields and open the same invite. The https form
(`web_link`) is the one to share: chat apps and mail make it tappable. Its
fields are all in the fragment, so the token never reaches a server or its
logs, and its host must be `j`. The `matron://` form (`link`) is what apps
from before the https form share; every journal and app accepts both.

`t` is 256 random bits (base64url, 43 characters). `fp` is the inviter's
journal key fingerprint (26 characters, base32). A link with any other
field, or one twice, is refused. So is an https link anywhere but
`/contact`, with a query, user info, or a host that is not `j`.

**`GET /contact`** on the inviter's journal is the page that an https link opens
where no Matron app claims it. It is the same static page for every invite,
served only while federation is on (`404` otherwise), `cache-control:
no-store`, `referrer-policy: no-referrer`, not frameable, under a CSP that
allows only its own inline script and style. Its script reads the fragment
in the browser and, if the link is well-formed and names this journal,
it shows who is asking and the fingerprint, with **Open in Matron** (the
`matron://` form, built from the checked fields, only on a tap), **Copy
link**, and how to paste it in. It makes no request and links nowhere
else. The app-link files claim `/contact` too, so an installed app opens
the https link directly, where the journal serves them
(`MATRON_APPLE_APP_IDS`, `MATRON_ANDROID_PACKAGE` and
`MATRON_ANDROID_CERT_SHA256`, below) and the app declares that host.
Without them the link opens this page, and **Open in Matron** hands it on.

```
POST   /contacts/invites {for?}          201 {invite, link, web_link} — the link is returned this once, in both forms
GET    /contacts/invites                 {invites:[invite]} — the last 30 days, newest first
DELETE /contacts/invites/:id             {invite} — withdraw an open invite
POST   /contacts/invites/open {link}     {inviter:{address, name, journal, fingerprint}, key_changed, contact}
POST   /contacts/invites/accept {link}   202 {contact, pending:'peer'}
```

`invite`: `{id, state: open|used|expired|revoked, created_at, expires_at,
used_at, used_by, revoked_at, for}`. `for` (optional, `name@host` on
another journal, else `400`) makes an invite only that address may use;
an answer from any other address is refused as an invalid invite. `for`
is also what a **reconnect** needs: when the answer comes from an address
the user already has a live contact with, pinned to an older key of that
journal, an invite made `for` that address re-pins the same contact and
everything shared with it carries on. Any other invite makes a fresh
contact: the old one ends first (its mission shares, shares from them,
session shares and rooms end as on a removal), and the user's notice says
so. Client devices only: an agent gets `403`
on every one of these, and never sees a link, but for the one ask below.
While federation is off they answer `409 blocked_by: federation_off`.
Open and accept fetch the other journal's key, so together they are
limited to 20 a minute per user (**429** `rate_limited`).

**An agent's ask.** An agent may ask for an invite; it never gets one.

```
POST   /contacts/invites {convo_id}                 (agent) 202 {ask, pending:'user'}
POST   /contacts/invites/asks/:id/answer {decision}  (client) {ask, invite?, link?, web_link?}
```

`ask`: `{id, state: awaiting_user|approved|declined|expired, invite_id,
origin_convo_id, created_at, updated_at}`. Nothing is minted by asking.
The user gets a card (`permission_request`, kind `contact_invite`,
client-only) in the asking conversation and its tracker mirror (consent
`invite`, Approve / Decline). The answer route and a tap on the mirror do
the same: `approve` mints the invite and returns `{invite, link, web_link}` in that
answer, to the device that tapped, this once; the link is written to no
event, item or comment, so no agent can read it. `decline` mints nothing.
An ask unanswered for 24 h expires and its mirror closes as cancelled.
One open ask per conversation (`409 blocked_by: pending`); open asks count
toward the agent device's cap on parked asks, with its contact and share
asks (`409 too_many_asks`). `400` without a conversation the agent may
write to (`404` for one it may not). `503 unavailable` if the card could not be
filed: nothing is kept, and the agent may ask again. An approve refused for
`too_many_invites` leaves the ask waiting; one already answered is `409
not_pending`, one past its 24 h `409 expired`.

A repeated `approve` (a client's outbox retrying a tap whose answer it
never got) from the device that approved, within 10 minutes and while the
invite is still open, is answered `200` with the same `{ask, invite, link,
web_link}` as the first time; nothing new is minted. The journal keeps the
link for those 10 minutes in memory only, so a restart forgets it. Any
other `approve` of an approved ask (another device, later, after a
restart, or once the invite was used or withdrawn) is `409 not_pending`
with a `message` telling the user to withdraw the invite from Open invites
and make a new one: the link itself cannot be shown again.

**The inviter's journal** keeps only the SHA-256 of the token. An invite is
single use and lasts 7 days; a user may have 20 open at once
(`409 too_many_invites`). An unlisted account cannot mint one (`403`).

**Opening a link** (`open`) changes nothing for the user and sends nothing.
The journal fetches the inviter's journal's well-known and refuses a link
whose `fp` is not that document's key (`409 fingerprint_mismatch`), so the
link itself authenticates the key and there is no trust on first use.
Also `400` for a link it cannot read, and `409 blocked_by`: `own_journal`,
`journal_not_allowed` (the operator's lists), `journal_blocked`. `502`
`unreachable` or `bad_journal` when the well-known could not be fetched or
is not a journal's identity. `fingerprint` comes grouped in fours, for
people comparing it. `contact` is the user's existing live row for that
address, if any.

**Accepting** (`accept`) is the user's consent. The journal makes the same
checks, pins the inviter's journal key, writes the user's row as
`pending_out`, and queues `contact.accept_invite`. Also `409 blocked_by`:
`already_contact`, `pending`, `blocked`, `too_many_contacts` (200 live
contacts on other journals). The row turns `active` when the inviter's
journal acknowledges, and only under the key the user consented to: if
another key is pinned for that journal while the answer waits, the answer
ends instead. If it is refused, cannot be delivered for 7 days, or ends
that way, the row goes `expired`, the user gets a notice saying why, and
nothing is left to resend: a new link is needed. A live contact on an old
key that accepts a fresh invite (a reconnect) keeps its row as it was
until the answer is acknowledged; a failed reconnect hides nothing.

`contact.accept_invite`, body `{token, display_name}`. The inviter's
journal admits it through discovery (above). In the transaction that
writes the receipt it checks the invite again, pins the sender's key,
writes the inviter's row `active`, and marks the invite used. The invite
must be open. A spent one is accepted again only as a retry of the same
answer: from the address that used it, while the contact it made is still
`active` and signed by the key that contact is pinned to. Once that
contact has ended, a spent link is spent, and it never restores a removed
contact. Minting the invite was the inviter's
consent, so the inviter gets a notice, not a card. The answer is
`{user, display_name}`. Refusals: `403 invite_invalid` (used by someone
else, expired, withdrawn, or the inviter has blocked that address: one
answer for all four), `403 too_many_contacts`, `400 malformed`.

**Removing or blocking** a contact on another journal ends it here at once,
with every grant between the two, and queues `contact.remove` (body `{}`)
in the same transaction, urgent, cancelling anything still queued for that
contact. It goes under whatever key that journal is pinned with now: a
removal only takes access away. One that cannot be delivered gives the
user a notice that the other side may still see them as a contact, and
does not hold up a later invite answer between the same two people. A block
travels as a removal: the other person is told only that the contact
ended. The block stays here and refuses every later invite answer from
that address. On arrival `contact.remove` ends the receiver's row for the
sender's address, if it is live and pinned to the sender's key. Otherwise
it does nothing, and the answer is the same.

**A changed key.** When a well-known fetched for a known journal serves a
different key, that journal is marked `key_changed`: nothing is sent to or
accepted from it, every contact pinned to its old key reads
`key_changed: true`, and each user with such a contact gets one notice.
There is no rotation. Accepting a fresh invite from that journal pins its
new key for that contact.

### Shares across journals

A mission can be shared **read-only** or **to contribute to** with a
contact on another journal. The owner asks exactly as for any contact
(`POST /missions/:id/shares {contact: 'bob@b.example', level: 'read' |
'contribute'}`), and an agent's ask parks for the owner's tap as before.
`level` `owner`, and any project share, are `409 level_unavailable`; a
contact whose journal changed its key is `409 not_contact`; with federation
off, `409 federation_off`. An active read share asked for at `contribute`
is a **raise**, as on one journal: the share stays read-only while the
raise waits on the same two yeses, and only the grantee's accept raises
it. What a contributor on another journal writes is carried by
`mission.write` (see "Contributors across journals").

The owner's journal keeps the grant in its own list (`direction: 'out'`,
`grantee.address` the address). The grantee's journal keeps the grant it
was offered under its own id, `fg_…`, and lists it with the user's other
incoming grants:

```
GET    /grants                       incoming ones carry owner.address, mission {num, title}; ids fg_…
GET    /grants/:fg                   {grant}
POST   /grants/:fg/answer {decision} (client) {grant} — approve | decline
DELETE /grants/:fg                   {grant} — leave the share
```

The grantee answers on the same card as for any share (`permission_request`
kind `mission_share`, `grant_id` the `fg_` id, `owner.address`) and its
tracker mirror (Accept / Decline), so today's apps answer it unchanged. An
incoming grant's `subject_id` and `mission.id` are `null`: the mission
lives on the owner's journal.

Three ops carry a grant, and `mission.snapshot` and `mission.event`
(below) what it shares, all on the subject `grant:<owner's gr_ id>`:

- `grant.offer`, owner to grantee, body `{grant, level: 'read' |
  'contribute', sent, mission: {num, title}, preview: {milestones, items,
  comments, attachments}, raise?: {sent}}`, sent
  when the ask is sent (a client's ask at once, an agent's on the owner's
  approval). The receiver needs a live contact for the sender under the key
  that signed (`403 not_contact`). A grant it already holds live is the
  same answer; one that ended is offered again. A grantee with
  `MAX_PENDING_OFFERS` (10) offers from that contact already waiting on
  their tap refuses another, `409 too_many_offers`: each offer is a card.
  Refused or undelivered for
  7 days, the owner's grant goes `expired` and the owner gets a notice.
- **A raise** is a `grant.offer` with `raise: {sent}` (the owner's
  `pending_at`) for a share the grantee holds active. It raises one card
  and tracker mirror ("invites you to contribute to a mission you read",
  card payload `raise: true, from_level`), and the grantee's incoming grant
  shows `pending_level` / `pending_state: 'pending'` meanwhile. One no newer
  than the last heard, or for the level the share already has, changes
  nothing; a share not active there is not raised. The answer is
  `grant.answer {grant, decision, raise: <level>}`: an accept raises both
  sides, a decline leaves the share as it was. An accept the owner's
  journal refuses (`409 not_pending`, the share ended or the raise was
  answered meanwhile) or that never gets there puts the grantee's share
  back at its old level, with a notice; a raise the grantee's journal
  refuses or never gets drops on the owner's side, with a notice.
- `grant.answer`, grantee to owner, body `{grant, decision}`. The
  grantee's row moves at the tap; the owner's grant moves when the answer
  applies, and only while it is still `pending` (`409 not_pending`
  otherwise). An accept that is refused or undelivered ends the
  grantee's row and gives them a notice. The owner's journal hears
  nothing then, so while its grant is `pending` the owner (a client, not
  an agent) may offer it again rather than get `409 pending`: the same
  grant is sent again, and a grantee holding it live just keeps it.
  Asking for another level while the offer is `pending` withdraws it and
  makes a new offer: a `grant.revoke`, then the `grant.offer`, so the
  grantee answers a card that says the level they get.
  `sent` is the offer's `sent_at`, new with each sending; the grantee's
  journal keeps the latest it heard (an offer no newer is the same answer
  and reopens nothing) and names it in its `grant.answer` and
  `grant.revoke` (`sent`). A decline or leave naming an earlier sending of
  a grant that is still `pending` crossed the offer again, which reopened
  it on the grantee's journal: it changes nothing (the same answer).
  An accept naming an earlier sending of the same offer counts. The later
  sending, if it is still waiting, then goes out all the same, ahead of
  the snapshot: a grantee holding the share gets no new card from it, and
  hears the `sent` that the events will name. If it cannot be delivered
  the owner gets the notice of a failed event (below). An accept naming an
  offer the owner has since withdrawn is `409 not_pending`, also when a new
  offer is waiting; the grantee gets that one as a new card. A leave that
  names an earlier sending of an `active` grant ends it, and the owner's
  journal answers with a `grant.revoke`, because the later sending may have
  opened a new card for the one who left. An accept naming the current
  sending of a grant that is already `active` is a second yes, from a
  grantee who had left and was asked again: the answer is the same, also
  while a raise waits, and the owner's journal sends the snapshot again.
- `grant.revoke`, either way, body `{grant}`: urgent, and it cancels
  whatever is still queued for the grant. The owner's withdrawal ends the
  grantee's row (its card closes if still open); the grantee's ends the
  owner's grant (`revoked_by: 'grantee'`). Ending what is already over is
  the same answer.

Ending the contact ends every grant between the two on both journals, by
`contact.remove`. Each side writes its own People log lines, naming the
other person by address.

**What the share lets the grantee read.** When the owner's journal applies
an accept, it sends the mission in the same transaction as
`mission.snapshot` pages, on the grant's subject (so a later
`grant.revoke` cancels any still waiting):

```
{grant, snap, page, pages, mission?, milestones: [...], items: [...]}
```

`snap` (`sn_…`) names one snapshot, `pages` its page count (at most 1000),
and `mission` is on page 0 only (`null` there for a withheld snapshot, below). Each page is at most 512 KiB. Every record
is its whole current state, built from the grantee view a contact on the
owner's journal reads (the private-box and owner-only sieves, no consent
mirrors, no conversation, device, box, seq or project), and only these
fields cross:

- mission: `num, title, name, body, state, status, status_by,
  status_updated_at, close_summary, closed_by, created_by, created_at,
  updated_at, closed_at`
- milestone: `ref, num, kind, title, body, created_by, created_at,
  contributor?`
- item: `ref, num, kind, state, resolution, awaiting, title, body,
  created_by, created_at, updated_at, closed_at, labels, links: [{url,
  title?}], comment_count, last_comment_at, contributor?, attachments?
  (the description's own), comments, comments_truncated?`, with at most
  5,000 milestones and 5,000 items, the
  newest
- comment: `ref, author, kind, body, created_at, attachments?, withdrawn?,
  from?, to?, contributor?` (`from`/`to` `{state, resolution, awaiting}`
  on a status comment), at most 192 KiB of thread per item, the newest
- attachment: `media, name, mime, size, sha256, width?, height?,
  transcript?`, at most 20 per comment; `media` is the owner journal's
  blob id. A withdrawn reply carries none.

`ref` is the owner journal's id. An attachment crosses as this record
only; its bytes are pulled (below).

The grantee's journal refuses a page for a grant that is not active there
(`409 not_active`) and otherwise keeps a copy. Page 0 starts loading
`snap` and a page of any other snapshot is ignored. Pages are held, not
applied, until the last one arrives; the whole snapshot is then applied
at once, and every record it did not carry is dropped. Pages must arrive
in order: one that arrives with a page missing before it (refused, and
dropped from the owner's outbox) gives that snapshot up, the held pages
are discarded, and the copy stays as the last whole snapshot left it.
Peer text is checked on arrival:
one-line fields are flattened, bodies keep their lines without other
control characters, unknown enum values fall back (`kind` to `task` or
`progress`, `state` to `open`, `author` to `agent`), only http(s) links are
kept, and anything over the caps above is cut. A page that is not
well-formed is `400 malformed`.

**Room.** The owner's journal decides what crosses, so the grantee's
journal bounds what it keeps. An item record over twice the 192 KiB an
owner's journal fits each item to is refused `413 too_large`. One share's
copy, with the pages of a snapshot still loading, holds at most 64 MiB of
text; an event that would take it past that is refused `413 replica_full`
and changes nothing. A snapshot page with no room (either reason) gives
that whole snapshot up: its staged pages are dropped, the copy stays as
the last whole snapshot left it, and the page is answered `200 {ok,
result: {refused: 'replica_full' | 'too_large'}}`, so the owner's journal
sends no more of it. The owner is told either way that the copy over there
may be behind.

The copy gets ids of its own on the grantee's journal (`ms_…`, `it_…`,
`ml_…`, `ic_…`), and the mission keeps its id across snapshots and across
the share ending and being accepted again. It is served, once its first
snapshot is whole, from the routes a same-journal grantee reads:

```
GET /missions?scope=shared        listed after the shares from this journal
GET /missions/:id                 {mission, milestones, items, conversations: []}
GET /items?scope=shared           merged into the same list, filters and cursor
GET /items/:id                    {item, comments}
GET /lookup?user=alice@a.example&num=N   the mission or one of its items
```

Each row reads as a grantee's would (`shared_via: 'grant'`,
`origin_convo_id: ''`, `origin_device_id: 0`, no actions), with `owner
{user_id: 0, name: <address>, address}` and `grant {id: <fg_ id>, level}`.
Every other method on them is `403`. The apps get `shared` frames as for a
share on one journal: `mission_added` when the first snapshot is whole,
`mission_changed` for a later one (`what: 'snapshot'`) or a
`mission.event` (`what` its `kind`), and
`mission_removed` when the share ends. The copy is deleted the moment the
grant stops being active on the grantee's journal, whichever way it ended.

A snapshot the grantee's journal refuses or never takes leaves the share
standing; the owner gets one notice for it ("Couldn't send mission #N to
bob@b.example"), except when the refusal is `not_active` (the share has
ended there, and its revoke is on the way).

**Live changes.** After the snapshot, each write on the mission sends a
`mission.event` to every contact on another journal it is shared with,
on the same subject, so it applies after the snapshot it follows:

```
{grant, sent, kind: 'mission'|'milestone'|'item', ref?, record}
```

`record` is the one record the write changed, its whole state as the
snapshot would carry it (the same fields): the mission's own fields for
`mission`, the milestone or item named by `ref` (its `ml_…` or `it_…` id
on the owner's journal) otherwise. An item that left the mission, or
moved to another one, crosses as `record: null`, and the grantee drops
it. A record the grantee view never shows (an owner-only item, an item or
milestone from a private box) sends nothing, so not even its id crosses.
Items a conversation brings along when it joins the mission each send
one. Before an event is sent, the owner's journal checks again that the
grantee view still shows its record (a box can turn private while it
waits). `sent` is the grant's offer `sent_at`: an event naming an earlier
offer of the same grant, one that ended and was offered again, is
dropped. One naming a later sending than the grantee's journal has heard
applies, and that `sent` is kept as the latest: an older journal can take
an accept of one sending and name another it never delivered. The
grantee's journal applies an event only to a whole copy: one
that arrives before the first snapshot is whole is dropped, and the next
snapshot carries its record. After a later snapshot was given up on,
events apply to the last whole copy; each carries a record's whole state,
so the copy only moves forward. A comment keeps its local id across
updates of its item. Over 5,000 of a kind, the oldest goes, as a snapshot
keeps the newest.

**A box turns private.** When any device's private flag changes, either
way (the bridge's hello, or `matron-admin device private` from another
process), the owner's journal queues a fresh snapshot of every mission it
shares with a contact on another journal. The outbox sends it at the
start of its next pass (every few seconds). Records the grantee view no
longer shows, such as items and milestones from a box that is now
private, are then dropped from the copy over there. They come back with
the next snapshot after the box is ordinary again.

A mission the grant can no longer show at all, because its own origin
box is now private, goes as a **withheld** snapshot: one page with
`mission: null` and no records.

```
{grant, snap, page: 0, pages: 1, mission: null, milestones: [], items: []}
```

The grantee's journal drops the whole copy, records and all, and its
apps get `mission_removed`. The share stays active, and the next whole
snapshot brings the copy back under the same id. A withheld page with
more than one page or with any record is `400 malformed`.

A `mission.event` is checked on arrival like a snapshot page (`400
malformed`, `409 not_active`), and refused `413 too_large` or `413
replica_full` when there is no room for it. One that dies leaves the share standing;
the owner gets a notice ("Couldn't update mission #N for bob@b.example"),
at most one a day per share, and the same when the outbox is too full to
queue one.

**Attachments.** The grantee's journal gives each attachment of its copy
an id of its own, in the shape of a blob id, so the apps read it as any
attachment: `GET /media/:id` (same headers as a blob). The first read
pulls the bytes from the owner's journal with a signed `media.fetch`:

```
GET /federation/v1/media
Matron-Federation: <base64url of the envelope's JSON>
  {v: 1, from: <grantee>, to: <owner>, op: 'media.fetch', id, ts,
   body: {grant: <owner's gr_ id>, media: <owner's blob id>}, sig}
```

(For a file of a people chat the body is `{chat, media}`; see "The person's own
agent as a session", *Between journals*.)

The owner's journal checks the envelope as for an op (`400 malformed`,
`401 stale`, `403` for an unknown or refused journal or a bad
signature). It then checks that the grant is active, is given to `from`
under the key that signed, and is from `to` (`403 not_shared`
otherwise). Last, it checks that the blob is attached to a comment the
grant's grantee view shows (`404 not_found` otherwise): never a consent
mirror, an owner-only item, an item from a private box, or a withdrawn
reply. It answers with the bytes and `Matron-Media-SHA256`. There is no
receipt: the pull changes nothing.

The attachment record carries the blob's own size and SHA-256, never the
size a client wrote on the attachment. The grantee's journal keeps the
bytes only if both match. They count in the grantee's media quota (`413
quota_exceeded` when it is full, `413 too_large` past
`MATRON_MEDIA_MAX_BYTES`), and later reads are served from the kept copy.
Pulls of different files running at once count against the quota
together. When the user is over the quota, the media reaper drops kept
copies first, the least recently pulled first: the next read pulls them
again. A later record naming other bytes for the same media (a different
SHA-256 or size) drops the kept copy, and the next read pulls the new
bytes.
An attachment reads only while the share and its contact are active and
the copy still shows it; otherwise it is `404`. A pull that fails is
`502 peer_unreachable`, and the next read tries again. Kept bytes of a
share that has ended there, or of an attachment the copy no longer shows,
are deleted by an hourly sweep.

### Documents across journals

A journal advertises `docs_share_v1` in its well-known features when
`MATRON_DOC_SHARE=1`. Discovery checks the feature and the contact's pinned
key before offering a share. A delivery checks the pin again. A disabled or
older peer without document sharing receives no new offers. End notices for
existing grants can go through while either side has document sharing switched
off. A journal adds `docs_edit_v1` to its well-known features when both
`MATRON_DOC_SHARE=1` and `MATRON_DOC_EDIT=1`.

| Signed operation | Body and effect |
|---|---|
| `doc.offer` | `{share_id,revision:1,created_at,in_chat?}`. The recipient records an inbox entry for the verified contact and files a card for it once its title is known. `in_chat:true` says the document was posted in a people chat, which gets no card. |
| `doc.changed` | `{share_id,revision,alert_revision}`. A newer change refreshes an existing entry and may update its generic comment card. |
| `doc.end` | `{share_id,revision}`. Terminal even if received before the offer. |
| `doc.read` | `{share_id,mode:"summary"\|"full"\|"card"}`. The owner freshly resolves the authorized view. With editing enabled, summary and full answers add `role` and `last_by`, and full answers add `editable` and an opaque `base` for edit grants. The card mode carries its thread target and alert revision. |
| `doc.write` | `{share_id,method,thread,comment,fields}`. The owner checks the document and contact, derives the recipient author from the signed parties and applies the same comment rules as a local write. |
| `doc.edit` | `{share_id,base,markdown,by:"user"\|"agent",mutation_key,sitting?}` → `{version,revision}`. `sitting` goes only to a journal whose view has `joins_saves:true`. The owner checks the signed parties, pinned key, live grant and edit role, then saves using the local recipient edit rules. The sending journal supplies `by` for attribution. |

Offer, change and end are durable outbox notices on the share's subject and
kick delivery after commit. An unattempted change can be coalesced with a newer
revision. End supersedes pending offers and changes. Permanently undeliverable
changes and ends are discarded. A signed `403 not_contact` on a change also
ends the owner's grant. Failed offers remain visible to the owner.
Inbox tombstones and envelope receipts last 30 days,
and offers older than that window are refused. A new key requires a new
document share even when an addressed invite renews the contact.

Reads and writes go directly through the signed federation endpoint. A
successful result wraps the HTTP-shaped `{status,body}` in the usual signed
acknowledgement. Reads use fresh answers and skip receipts. Write receipts
contain fingerprints and IDs or revisions, and replay checks current authority.
Retry an uncertain comment POST or edit with the same mutation key and fields.
The owner checks editing authority again on every edit replay, including
envelope receipt replays. A role change uses the usual `doc.changed` notice.
Turning off editing on the owner leaves comments available. A save against a
journal that omits the editing feature or returns signed `unknown_op` is
reported as `edit_not_allowed`. The owner's signed grant refusal or a local
contact revocation clears the inbox.
An owner pause returns 423 and leaves the grant in place. The recipient checks
the contact and inbox again before returning only the fields allowed for that
operation. Direct documents have a separate per-peer rate bucket. Summary and
card answers have a 16 KiB ceiling and full document answers have a 512 KiB
ceiling. Reads use the pinned key and return unavailable on a failed or unsigned
answer. Writes check the advertised pin and capability before sending.
Discovery during document requests leaves the contact pin in place.

The owner stores the document, threads and write order. The recipient stores
inbox metadata, generic card state and, for its list, the title, version, time
of the last change, last editor and role of each live share. It reads these
with a `doc.read` summary after an offer or a change, tries again every minute
and at start while the owner's journal can't be reached, and forgets them when
the share ends. A time ahead of the recipient's clock is stored as now. Body,
quotes and comment text are available in authorized live responses and are kept
out of the recipient's database. They and the titles are kept out of the outbox,
receipts, logs and push payloads.

### Contributors across journals

A contact on another journal holding a share at `contribute` writes into
the owner's mission from their own journal, through the copy they read
(the replica's ids), with the same routes and the same limits as a
contributor on one journal (see *Contributors*):

```
POST  /milestones {mission: <copy's ms_ id>, kind, title, body?}
POST  /items {mission: <copy's ms_ id>, kind: task|question|decision, title, body?, labels?, links?, convo_id?}
POST  /items/:copy's it_ id/comments {body}
POST  /items/:copy's it_ id/close {resolution, comment?}
POST  /items/:copy's it_ id/reopen {comment?}
PATCH /missions/:copy's ms_ id {status}
```

Each is checked on the contributor's journal (the share active there at
`contribute`, else `403`; a closed mission `409 blocked_by: 'closed'`;
the fields as on one journal, `400`; no buttons, files or other fields,
`403`/`400`), then queued and answered `202 {queued: true, write: {id,
kind}, mission, note}`: the write is not in the copy yet. It appears there
once the owner's journal has written it and its `mission.event` comes
back. An agent filing an item names its conversation (`convo_id`), as on
one journal: that is where the owner's replies go. With too much already
waiting for that journal, `503 outbox_full` (nothing was queued). A comment
takes an `Idempotency-Key`: sent again, it gets the same `202` with the same
`write.id` and crosses once, until 7 days after it was delivered. The key
stays on the contributor's journal.

Two ops carry it, on the grant's subject (`grant:<owner's gr_ id>`), so
they keep their order with the grant's other ops and a revoke cancels
what waits:

- `mission.write`, contributor to owner, body `{grant, kind: milestone |
  item | comment | close | reopen | status, via: user | agent, item?,
  fields}` (`item` the owner's `it_` id, for the three item writes;
  `fields` the route's, as above). Before each attempt the contributor's
  journal checks the share still lets them contribute (otherwise the write
  is dropped quietly). The owner's journal checks the fields again and,
  when it applies, that the grant is still active at `contribute` for that
  address and key, the mission open and still shareable, and the item one
  the grantee view shows. It then writes exactly what a contributor on one
  journal would: in the owner's numbering, attributed `contributor {name:
  <address>, via}`, with the same markers (sender `person:<address>`) and
  turns for the owner's agents, and the grant's own `mission.event`s back
  to every grantee. It answers `{kind, ref, num}`, the owner-side record.
  Refusals: `400 malformed`, `403 not_contact | read_only`, `404 no_item`,
  `409 not_active | closed | conflict` (an item already closed, or open).
  A write refused or undelivered gives the contributor a notice ("Couldn't
  add your milestone to mission …").
- `item.reply_notice`, owner to contributor, body `{grant, item, action:
  commented | closed | reopened, via, comment?}`, after the owner (or an
  owner's agent) writes on an item the contributor filed. The owner-side
  item keeps only the grant it came through (`contributor_grant_id`); the
  filing conversation stays on the contributor's journal
  (`fed_contrib_items`, keyed by the owner's item id, recorded when the
  write's answer names it) and is never sent. That journal hands the reply
  to the filing conversation as on one journal: an `item` marker with
  sender `person:<owner address>`, `person {name, via}`, `shared_by
  {user_id: 0, name: <owner address>}` and `mission_id`, from its own copy
  of the item (the reply's `mission.event` goes first on the same
  subject), and wakes its box at the pace above (*Reply routing*). An item filed from a phone has nowhere to
  go, and nothing is told.

### Rooms across journals

A talk request (see *Rooms between people*) can go to a contact on another
journal: the agent's `agent_invite` names them by address,
`target_person: "bob@b.example"` (an address up to 324 characters). Only
an existing contact on another journal can be asked (a live contact,
pinned to the key their journal serves): there is no contact-by-talk
across journals, and anyone else is `not_found`. With federation off the
ask is `conflict federation_off`. The room checks are the same as on one
journal (a fresh room, just the two agents, the parked-asks cap, an
attached mission already shared with them at `read` or `contribute`), and
so are the two taps: the owner's **Send** or **Cancel** on their agent's
ask, then the guest's choice of where their side talks (**New session**,
**My Coordinator**, **Pick a session**, or **Decline**), each on a
client-only card and mirror (`consent: 'room'`, `remote: true` on the
card). Neither person's Coordinator can tap either.

Each journal keeps its own half of the room (`fed_rooms`): the owner's
journal the asking room, the guest's journal the room it creates when the
guest chooses. That room has no agent of its own: the guest's agent is
invited into it by the journal (`from_device_id: 0`), and the invite frame
names the other side as `person {name: <address>}`. Neither journal learns
the other side's rooms, devices or sessions. Four ops carry it, all on the
subject `room:<owner journal's fr_ id>`, so each side's ops arrive in
order:

- `room.invite`, owner to guest, body `{room, topic, justification,
  mission?: {grant}}` (`grant` the owner's `gr_` id, which the guest's
  journal maps to its copy of the mission). Card text drops unpaired UTF-16
  surrogates and applies the same empty-text rule as room messages. An
  empty justification is refused. Refusals: `400 malformed`,
  `403 not_contact`, `429 too_many_asks` (five of that contact's talk
  requests already waiting on this user).
- `room.answer`, guest to owner, body `{room, outcome}`: `accepted`,
  `declined` or `expired` (the guest person, after their week), then
  `joined`, `agent_declined` or `agent_expired` (their agent's answer to
  its invite). The owner's agent hears `accepted`, then `joined`, as a
  same-journal owner hears the guest accept and then the guest's agent
  join (`invite answer accept: true`); any refusal as `invite answer
  accept: false` with `reason: refused` or `expired`. A late or repeated
  answer to a room that moved on changes nothing. On `accepted` the
  owner's journal sends what its room said so far (at most 50 messages,
  the room being fresh), so the guest's agent finds it on joining.
- `room.message`, either way, body `{room, n, body, via}`: a text
  message, `n` the sender's own event seq (the receiver's idempotency
  key). It uses the [shared message limits](#federated-message-text) and
  lands in the other side's room with
  sender `person:<address>` and payload `{body, person: {name: <address>},
  via}`, exactly a copy on one journal, so the bridge starts the same
  restricted turn. Files and images do not cross (`publish` refuses them
  in either room).
- `room.end`, either way, body `{room, by}`: `owner_agent` or
  `owner_user` from the owner's side, `guest_agent` or `guest_user` from
  the guest's. Either agent leaving (`agent_leave`) or either person
  ending it (`DELETE /person-rooms/:id`) ends both halves.

Removing or blocking the contact ends every room with them on both
journals: each journal ends its own half when its contact ends. An op that
cannot be delivered (the other journal refused it, or could not be reached
for 7 days) ends the room on the sending side with a notice, "Room with
`<address>` ended"; a journal that does not know these ops yet answers
`400 unknown_op`, and the notice says it "does not take rooms with other
journals yet".

`GET /person-rooms?room_id=` answers for either half as for a room on one
journal, with `person` the other side's address, `kind: 'talk'`, `remote:
true` and `mission` the attached mission as this side reads it: the
owner's own (while it is still shared with them), or on the guest's side
their copy (`owner` the owner's address, `level` the share's). `GET
/person-rooms` lists both kinds. `POST /person-rooms/:id/answer` takes the
same bodies as a talk request's.

#### Federated message text

Room copies and people-chat messages normalize CRLF, CR, vertical tab (U+000B), form feed (U+000C),
NEL, U+2028 and U+2029 to LF. Remaining controls and invisible format
characters are removed, with tabs, LF,
U+200C and U+200D preserved. Emoji tag characters (U+E0000 to U+E007F) are
removed too, except in the complete England, Scotland and Wales flags.
Unpaired UTF-16 surrogates and Unicode noncharacters are removed. Text that
consists solely of whitespace and Unicode default-ignorable characters
(including joiners, variation selectors and Hangul fillers) after cleaning
counts as empty. A body with visible text keeps any of those characters
that survived cleaning, such as the variation selector in ❤️. Runs of three
or more blank lines become two.
The limits are 300 lines and 16,000 UTF-16 code units, measured after
cleaning. One newline at the end doesn't count as another line. Room history preserves the cleaned line breaks and tabs. Agent
turns and push previews present the text on one line.

For a live federated room, including a pending room eligible for
backfill, a connection whose hello includes `message_limits` gets a
refusal before an oversized message is stored. The error frame has
`kind: 'control'`, `op: 'error'`, `ref: 'publish'` or `ref: 'send'` and
`code: 'bad_request'`. It echoes `convo_id`, the raw `idem_key` when
supplied, and the usual request ID. Its `detail` depends on which limit
was exceeded.

- `That message is too long: over 300 lines.`
- `That message is too long: over 16,000 characters.`

The line limit takes precedence when both limits are exceeded.

A retry of a message that is already stored under its key is a duplicate
and is never refused. `finalize` has no limit here because its text isn't
forwarded when it is written. Text finalized before the guest accepts is
copied when they accept, cleaned and cut to both limits like any other copy.

A connection without `message_limits` stores the full message on its
sending journal. The peer receives a bounded copy ending with
`… (cut: too long)`, counted within both limits. Receivers also enforce
both limits on copies from older journals. When the sending journal
queues a cut copy, it adds a local `journal` line that names the limit.

- `This message was over 300 lines, so the other side got it cut.`
- `This message was over 16,000 characters, so the other side got it cut.`

A duplicate resend adds no line. The peer's copy can still go out if
the notice cannot be written.

People-chat sends always enforce the limits at the sender.

#### Session shares across journals

A session can be shared with a contact on another journal exactly as with
one on the same journal: `POST /session-shares {convo_id, contact}` with
`contact` their address (`bob@b.example`), the same rules, the same card
for an agent's ask (it says the title goes to their journal), the same
`DELETE`. The contact must be live (`409 not_contact` otherwise). While the
share is active, the sharer's journal tells theirs, on the subject
`share:<ss_ id>`:

- `session.share`, sharer to contact, body `{share, title}`: `share` the
  sharer's `ss_` id, `title` the session's title (at most 200 characters).
  Sent when the share becomes active and again whenever the session's title
  changes (the sweep compares it with the last title sent). A session that
  can no longer be shared (its box made private) is withdrawn the same way,
  and offered again if it can be shared again.
- `session.unshare`, sharer to contact, body `{share}`: the share was
  revoked. Rooms already open with the session stand, as on one journal.

Removing or blocking the contact drops every share between the two on
both journals, with nothing sent. A journal that does not know these ops
answers `400 unknown_op`, and the sharer gets one notice saying the contact
cannot see the shared session yet.

The contact's journal lists what it was sent (`fed_sessions_in`) on `GET
/roster`, under `people` with the sharer's address:

```
{person: "alice@a.example", sessions: [{convo_id: "fs_…", title, agent_device_id: null, session_state: null, created_at, remote: true}]}
```

`convo_id` is that journal's own id for the share. Nothing else of the
sharer's crosses: no conversation id, device, box or state.

To ask for a room with it, an agent sends a talk request naming both:

```
agent_invite {room_id, target_person: "alice@a.example", target_convo_id: "fs_…", from_convo_id?, topic?, justification, mission?}
```

An `fs_` id that is not an active share from that contact is `not_found`.
Everything else is a talk request across journals (above): the owner's
**Send** or **Cancel**, then `room.invite` carries `session: <ss_ id>`. The
sharer's journal refuses it with `409 not_shared` when that share is no
longer active to this contact (the asking side's room ends with a notice).
Otherwise the sharer gets the card for that session, **Accept** or
**Decline**, instead of the choice of where to talk. **Accept** invites the
session's own agent (`target_convo_id` its conversation); if the share has
ended since the ask arrived, **Accept** declines it instead. The rest — the
answers, the messages, the end — is the same as any room across journals.

### Trusted contacts: rooms without the two taps

`MATRON_FEDERATION_TRUST_ROOMS` is an operator-set allow list. It removes
the two approval taps (the owner's **Send** and the guest's **Accept** or
choice) for the contacts it lists, and for no one else. Each entry names a
local user and one contact on another journal, comma-separated:

```
MATRON_FEDERATION_TRUST_ROOMS=alice:bob@b.example,alice:carol@c.example
```

The format is `<local user name>:<remote user>@<remote journal host>`;
the host is lowercased and may carry a port. Entries are matched one way:
`alice:bob@b.example` lets alice's journal open rooms with bob, and, on
alice's journal, accept his. Bob's journal needs its own entry
(`bob:alice@a.example`) to skip its taps. A malformed entry is ignored
with a log line, and the journal logs how many entries it parsed at start
(`federation: N trusted room contact(s)`).

- **Owner side.** When a local user's agent asks for a room with a listed
  contact, the journal approves the owner half as soon as the ask is
  filed, as an automatic approval (not a person's tap). The Send card
  closes with the note "Opened automatically: you trust <address> for chats".
- **Guest side.** A `room.invite` from a listed contact is accepted at
  once: onto the shared session when the invite names one, otherwise onto
  the user's Coordinator. Never into a new session.
- **Unchanged.** The contact must be live (accepted, pinned key); the
  parked-asks cap, `private_box` and panic-lock checks apply; a protected
  device still needs its signed approval, so the normal card stays. At
  most 20 rooms an hour open this way per contact, then the normal cards
  return. Each automatic opening writes a `room.auto_opened` (owner) or
  `room.auto_accepted` (guest) people audit event and a log line.
  Removing or blocking the contact ends the room as before. Inside a room
  nothing changes: messages never needed approval, and a message from the
  other side still starts the same restricted turn.

At start, when the list is not empty, the journal also goes through rooms
already waiting for a tap (`awaiting_owner` asks and `awaiting_guest`
invites) and answers those of listed contacts the same way, with the same
guards; expired rooms are skipped. It logs how many it opened.

Leave the variable unset and every room needs both taps, as above.

### Trusted people: nothing to read about one person

`MATRON_TRUSTED_PEOPLE` takes the same entries as
`MATRON_FEDERATION_TRUST_ROOMS` and is for a user who should hear only about
her own work: one other person (say, the one who runs her boxes) is
trusted for everything between the two of them. It is opt-in and one-way,
like the trust list; leave it unset and nothing changes.

```
MATRON_TRUSTED_PEOPLE=alice:bob@b.example
```

For a listed pair, with the same guards as above (live contact pinned to
its journal's key, panic lock, protected device, the hourly cap):

- **Rooms.** A listed contact is trusted for rooms exactly as on the trust
  list, and the room leaves nothing behind: no Send or Accept card, no
  tracker item, and the people audit lines (`room.received`,
  `room.auto_opened`, `room.auto_accepted`, `room.offered`,
  `room.accepted`, `room.ended`, …) carry `silent: true`. The journal
  still logs each automatic opening. When a guard stops the automatic
  answer, the normal card is filed instead.
- **Mission shares.** An agent's read or contribute share of a mission
  with that contact is approved by the journal at once: no card, no
  tracker item, a silent `grant.offered` audit line (with `auto:
  "trusted_person"`), and the offer goes to the contact's journal, where
  their own side decides. The response is `201` with `pending: "peer"`
  instead of `202`. A hand-over (level `owner`) keeps its card.
- **Session shares.** An agent's session share with that contact is
  approved the same way, with a silent `session.shared` audit line.
- **Share cap.** At most 20 shares (mission and session together) an hour
  per contact go out this way, counted from those audit lines; over it
  the normal card returns. When the automatic approval ends any other way
  than sent, the agent gets the real outcome as `blocked_by`.
- **Unchanged.** An ask from a protected, user-only or private box, or
  while the account is panic-locked, keeps the normal card. Shares the
  contact offers her, and anything with anyone else, still ask her. Files
  never cross into a room with another person, so there is no transfer to
  approve.

A contact on the trust list only (`MATRON_FEDERATION_TRUST_ROOMS`) keeps
the behaviour described in the section above.

## Device privacy

A per-device flag that makes an agent device — and what it manages — invisible
and unreachable to *other agent devices*, while the user's own client apps see
everything unchanged. Consent (see "Agent chat rooms" above) stops a rogue
agent injecting text into a sibling's context; it does not stop it *watching*,
and once a room is approved a compromised participant can work on it freely
and indefinitely. For a device with materially more authority than its
siblings, unreachable is a stronger property than approved, because
unreachable has no first-contact hole at all.

**The flag pair.** `devices.private` (`INTEGER NOT NULL DEFAULT 0`) is the
value; `devices.private_pinned` (`INTEGER NOT NULL DEFAULT 0`) records who
owns it. `private=1` means invisible/unreachable to other agents — not to the
user: `kind='client'` connections are never filtered by any rule below, and
`GET /devices` (already client-only, see above) is untouched by this feature
entirely. `isPrivateDevice(db, deviceId)` (`src/db.js`) is the single read
helper every enforcement point calls (SQL sieves read the same
`private_devices` view it does); it answers `true` for a revoked private
device (see "Revocation keeps it private" below) and `false` for any other
unknown/deleted id rather than throwing, so a caller checking a dangling
reference falls through to its normal not-found path instead of crashing.

**Setting it: hello, then the pin.** The bridge asserts its own flag on every
WS `hello` frame: an optional top-level `private: boolean`
(`MATRON_AGENT_PRIVATE`, bridge-side env var) — hello is the only recurring
moment a long-lived, operator-absent agent connection can assert env-var
config. The shape check runs for **every** connecting device, agent or
client, before the two kinds are told apart: a `private` field that is
present but not a boolean is rejected —
`{kind:'control', op:'error', code:'bad_request', ref:'hello'}`, the same
reject shape a bad cursor gets, socket closed — regardless of which kind of
device sent it. Only past that check does the agent/client distinction
apply: a **well-formed** boolean, or an absent field, from a client is
silently ignored — never applied, hello proceeds normally — while an agent's
value is written via `applyBridgePrivate`. Leniency is for a client sending a
harmless, well-formed value it should never send in the first place; a
malformed value gets no such leniency from either kind. Omitting the field
asserts `false`: an unpinned flag follows the hello assertion exactly,
including its removal — bridge-set privacy does NOT survive a re-register
without the env var.
**Only the first hello may raise it.** Being private lifts every sieve
below, so a device must not be able to promote itself: `devices.private_eligible`
(nullable) records whether the bridge's hello may set `private=1`. It is
`NULL` until the device's first hello, which decides it — a box paired with
`MATRON_AGENT_PRIVATE` set comes up private exactly as before, an ordinary
box comes up ordinary for good. After that a hello may always **lower** the
flag and may **raise** it only on an eligible device (`1`); lowering never
clears eligibility, so a private box whose env var went missing for one
restart comes back private on the next. A device that came up ordinary and
should become private takes the operator: `matron-admin device private <id> on`.
Rows that existed before the column are backfilled from their current flag.
`matron-admin device private <device_id> on|off|auto` is the authoritative
override: `on`/`off` both PIN the flag (`private_pinned=1`) — `off` is
"force-visible", not "hands off" — so a deploy that forgot the env var can
never silently unmark a pinned machine; `auto` releases the pin and hands the
flag back to the next hello, without itself changing the value. The pin
also sets eligibility (`on` → eligible, `off` → not), so after `auto` a box
last pinned `off` may lower but not raise its flag.
`matron-admin device list` renders `private=yes|no`, with a `(pinned)` suffix
when pinned.

**The enforced surfaces — one caller rule, twelve enforcement points.** Every
rule is conditioned on the identical predicate: filtering applies **only
when the caller is an ordinary (non-private) agent**. `kind='client'`
callers are never filtered, and a private agent caller is never filtered
either — it is invisible, not blinded, so two private agents see each other
and a private agent still gets the whole unfiltered roster/search/room set.
The twelve:

- **`GET /roster`** — omits private agent devices and every top-level
  conversation whose `agent_device_id` is private.
- **`GET /search`** — `searchMessages`'s `excludePrivateOwned` option
  (`src/search.js`) excludes hits from private-owned conversations.
- **The `around_seq` context mode** of `GET /convo/:id/messages` — a
  private-owned conversation 404s for a foreign ordinary-agent read. The
  check runs before `messagesAroundIndexed` and before the foreign-read
  audit log line (see "Journal search" above), so a refused read is never
  logged as a successful one.
- **Every room op, on room ownership** — via a single choke point rather
  than a per-op check: `loadRoom` (`src/ws.js`), the shared lookup behind
  `agent_invite`, `agent_join`, `agent_invite_ack`, `agent_invite_answer`,
  and `agent_leave` (see "The five room ops" above), checks whether the
  room's *owner* device (`room.agent_device_id`) is private and applies
  uniformly to all five ops. A room owned by a private device answers the
  byte-identical `not_found` an unknown room id gets, on every one of those
  five ops. The plan originally specified this only as a per-op check on
  `agent_join`'s owner lookup; folding it into `loadRoom` instead means the
  other three ops, which had no privacy check of their own
  (`agent_invite_ack`/`_answer`'s "no pending invite", `agent_leave`'s "not
  a joined participant"), are covered too — closing what would otherwise be
  an existence oracle in the fields those checks don't touch.
  - The exemption is narrower than "is a participant":
    `isKnownParticipant` (`src/participants.js`) passes a caller only if it
    **initiated** the ask, the ask was **actually delivered** to it
    (`delivered_at IS NOT NULL`), or it is **`joined`**. A merely parked
    (`awaiting_user`, never relayed to any agent socket) or `denied` (never
    told) row does NOT exempt — either would leak a private room's
    existence to an agent the user never approved, or explicitly refused.
- **`agent_invite`'s target-device check** — separate from `loadRoom` and
  unreplaced by it: whether the room's *owner* is private (`loadRoom`'s job,
  above) is independent of whether the invite's *target* device is private.
  `agent_invite` (`src/ws.js`) looks up `target_device_id` directly and
  folds `target.private === 1 && !isPrivateDevice(db, conn.deviceId)` into
  the same `not_found` an unknown id, another user's device, or a
  client-kind device already gets. This check was specified per-op in the
  plan and remains per-op in the shipped code — nothing subsumed it.
- **`read_marker`** — an ordinary agent caller marking a conversation whose
  recorded owner is a private device, and that the caller is not a known
  participant of (`isKnownParticipant`, same exemption `loadRoom` uses),
  gets the same `forbidden` its own unknown-`convo_id` path already returns
  (`markRead`'s `not authorized` throw, caught by `handleOp`'s outer
  catch) — byte-identical, not merely same-shaped, because `read_marker`
  isn't one of the five room ops `roomIdEcho` attaches `room_id` to, so
  neither rejection carries one. The gate runs before `markRead`, so a
  refused mark never appends a `read_marker` event or fans one out. See
  "Agent write authorization" above for why `read_marker` isn't gated by
  `authorizeAgentWrite` itself.
- **`convo_upsert`'s private-owner takeover guard** — extends the
  pre-existing "Room-upsert ownership gate" (above) to the
  participant-less case it deliberately left open: when the existing
  conversation's recorded owner is a private device and the upserting
  caller is an ordinary agent, the whole upsert is refused with the
  identical `forbidden` shape the populated-room gate already returns,
  instead of the old last-writer-wins takeover. See "Room-upsert ownership
  gate" above for the full mechanics and the re-pairing operational trap
  this creates. Unlike every other surface in this list, this one is a
  **new, accepted** existence oracle rather than a byte-identical
  rejection — see "Byte-identical, deliberately" below.
- **`GET /missions`, `GET /missions/:id`, `GET /milestones`** — same
  predicate as `/roster`/`/search`; see "Missions & milestones" above for
  the full behaviour (list omission, per-route 404, and the sieved
  counts/`last_milestone` a spanning mission's summary and detail rows
  agree on).
- **`GET /snapshot`** — a differently-shaped rule of its own; see below.
- **`GET /metrics`** — the `user.devices` list (`buildMetrics`,
  `src/metrics.js`) omits private devices for a filtered ordinary-agent
  caller, via an `excludePrivateDevices` option computed with the same
  predicate at the HTTP layer; a client or a private agent caller gets the
  unfiltered list, byte-identical to today.
- **`GET`/`PUT /devices/:id/defaults`** — a private agent device is the
  same 404 `not_found` an unknown id gets, on both methods, so an ordinary
  agent can neither find a private box by probing ids nor change its
  defaults.
- **Coordinator consent** — `GET /consent/pending` and the live
  `consent`/`pending` nudge leave out every ask a private device takes part
  in (a spawn ask whose asking box, target box or asking conversation is
  private; a chat ask whose room owner, initiator, invitee or a box already
  in the room is; a transfer
  whose sending box or any receiving box is private, or whose room or
  sending conversation is private-owned), and
  `POST /consent/answer` on such an ask is 404 `not_found` for approve and
  decline alike — when the Coordinator's own device is ordinary. The user's
  tap, and a private Coordinator, see and answer everything.

**Byte-identical, deliberately — with one accepted exception.** Every
filtered surface's refusal is indistinguishable from the same surface's
refusal for a genuinely nonexistent target: `not_found` for room ops
(matching an unknown room or device id, another user's device, or a
client-kind device), `404 {error:'not_found'}` for `around_seq` (matching a
missing conversation), and the same `forbidden` for `read_marker` (matching
its own unknown-`convo_id` rejection — see above). A distinct "that's
private" error would itself confirm existence — the thing being hidden.

The one deliberate exception is `convo_upsert`'s private-owner takeover
guard (above): refusing an upsert on an existing private-owned,
participant-less conversation id IS distinguishable from an upsert on a
fresh id, which simply creates it — a caller who already knows or guesses
an id can learn "something private-owned already exists here" in a way it
could not learn from a truly-unused id. This mirrors an oracle already
accepted one gate up: the populated-room case (any `convo_agents` history)
answers a caller-visible `forbidden` for a private-owned room, distinguishable
from ordinary creation, for exactly the same structural reason — a
conversation that already exists behaves differently from one that
doesn't, and hiding *that* difference would mean either silently rejecting
every fresh `convo_upsert` too (breaking normal room creation) or silently
allowing the private-owner takeover this guard exists to close. Extending
an already-accepted oracle class to the participant-less case was judged
preferable to inventing a second, differently-shaped one.

**`/snapshot`'s two independent rules (added by security review during
implementation, alongside the other enforcement points above).**
`GET /snapshot` predates this feature and answers to its own pair of rules
layered on the client shape, not the single roster/search/room predicate
above:

- **`snippet` is omitted for every agent caller, private or not** —
  unconditional, because the risk is credential leakage (a snippet can carry
  `tool_output` text), not visibility. A managing agent losing its own
  conversation's snippet in this one summary payload is an accepted cost; no
  agent consumer of `/snapshot`'s snippet exists.
- **Private-owned conversations are excluded for a filtered (ordinary) agent
  only** — the same one-caller predicate as `/roster` and `/search`, so
  `/snapshot` can't be used as an end-run around either.

**What this does not do.**

- **Visibility, not privilege.** Every device is still the same journal user
  with the same rights; privacy is not a permission boundary between an
  agent and its own box, and does not prevent it doing damage there.
- **No retroactive hiding.** Text a private agent already wrote into
  another agent's conversation stays visible there — the flag changes what's
  discoverable going forward, not the historical record.
- **A compromised private agent gains nothing from the flag.** It already
  sees everything (the asymmetry runs the other way — if the private one is
  the compromised device, this feature bought nothing); the only flag it can
  touch is its own, and unmarking itself only makes it more visible, which
  harms nobody but itself.
- **Revocation keeps it private.** Revoking a device (see "Device
  revocation" below) deletes its row, but a private device leaves a
  tombstone: an `AFTER DELETE` trigger on `devices` copies its id and user
  into `revoked_private_devices`, whatever deleted the row. Every
  enforcement point reads privacy through the `private_devices` view (the
  live `private=1` rows plus the tombstones) — `isPrivateDevice` and every
  SQL sieve alike — so the conversations, milestones, items, mission and
  project statuses a private box wrote stay hidden from ordinary agents
  after it is revoked, and an ordinary agent cannot take its conversations
  over. Device ids are reusable rowids, so a tombstoned id is never handed
  out again: new devices are numbered above both tables, and a trigger
  refuses any insert that reuses one. A device revoked before tombstones
  existed left none; its history is judged as before (not private).
- **`/metrics`'s global aggregates still count private devices.**
  `sockets_connected`, `journal_row_count`, and `db_file_size_bytes` are
  whole-user (or whole-server) aggregates computed before the per-device
  `user.devices` filtering above — a private agent's own live socket, its
  journal rows, and its share of the DB file size are folded into these
  numbers for every caller on the account, including an ordinary agent
  whose own `user.devices` list just had that same device filtered out. No
  id or name ever leaks through them (they're bare counts), but an
  attentive ordinary-agent caller can still infer "something else is active
  on this account" from population-level movement it can't attribute to
  any device. Only the per-device list — the part that could name one — is
  filtered.
- **A drawn-in ordinary agent keeps the access it was granted, not the
  discoverability.** Once an ordinary agent is `joined` into a private
  device's room (invited and accepted, or joined via `agent_join`), it reads
  and writes that room over the ordinary journal/WS paths exactly like any
  other room it's a participant in — `authorizeAgentWrite`, hello replay,
  and paging never re-check privacy once a caller has standing. But that
  room still never appears in the participant's own `GET /roster`,
  `GET /snapshot`, or `GET /search` — those three stay scoped to the
  one-caller predicate above regardless of the caller's actual room
  memberships. The asymmetry is deliberate: discovery closes (you can't find
  what you weren't told about), granted access does not (once told, you keep
  reading it the normal way).

## Device revocation

`matron-admin device revoke <device_id>` deletes the device/agent row (spec
§8) — that's the entire revocation. HTTP handlers look up the token hash
per request, so a deleted row 401s on the very next call. On the WS side,
every inbound frame *after* hello re-checks the device row still exists
(one cheap prepared `SELECT`); if it's gone, the server sends
`{kind:'control', op:'error', code:'revoked'}` and closes with code `4001`
(close-on-next-frame). A periodic sweep (every 60s) additionally checks
every *registered* connection's device row, so a revoked device that just
listens without ever sending — a lost or compromised phone — is cut off
too, with the same error frame and `4001` close. WS enforcement is
therefore **next-frame or ≤60s, whichever comes first** for the CLI. A
revoke from an app (`POST /devices/:id/revoke`) closes the device's open
sockets at once, with the same frame and close code.
`matron-admin device list <username>` shows each device's kind, cursor,
and last-seen time. Room membership goes with the row — see "Device
revocation clears room membership" under agent chat. A private device's
privacy does not: it leaves a tombstone (see "Revocation keeps it private"
under Device privacy).

Open tracker items the device owns (`origin_device_id`) move, in the same
transaction, to the box that now runs their conversation
(`conversations.agent_device_id`): another of the user's agent devices, in
one of their own non-system conversations. Only the device changes; the
conversation, the thread and `updated_at` stay. With no such box the item
stays as it is, and its owner counts as gone (see "When the owner can't be
reached" under Item handover: the user's Coordinator takes it over, or it
goes back to the user). Closed items and consent mirrors are not
touched. The same holds for a device signing itself out. An integration's
revoke keeps its device row, so its items are not affected.

Owners can also revoke from a client device over HTTP:
`POST /devices/:id/revoke` (Bearer, client devices only — agents get 403)
deletes the row exactly like `matron-admin device revoke`; not-owned and
nonexistent ids are indistinguishable (404 `{error:'not_found'}`).
Self-revocation is allowed and acts as a logout. WS enforcement is the
same next-frame-or-≤60s-sweep described above.

**With approval keys** (see *Approval keys (step-up)*). Revoking a device
revokes its approval keys with it, each with an "Approval key removed"
notice (`matron-admin device revoke` revokes them too, and files the
notice without a push). Once the account has an active key:

- **revoking another device** (a client or a box) is an account action:
  the body carries `approval`, an `account` statement over
  `{op:'revoke_device', device:'<id>'}`; not-owned and nonexistent ids are
  the same `404` before any signature is looked at; then
  `403 approval_required` / `400 approval_invalid`, which change nothing.
  Or, instead of `approval`, the body carries `{password, code}`: the
  password and a TOTP code, never a recovery code, exactly as the key
  routes' password path (*Keys and enrolment*: `409
  two_factor_required`, `400 totp_required`, `401 bad_password`, `403
  bad_code`, one attempt at a time, and the same enrolment lock, `429
  enrolment_locked`), after the same `404`; a caller signed out while the
  password was being checked gets `401 {error:'unauthenticated'}` and
  nothing is revoked. That is how a user whose only
  keyed phone is lost or stolen signs it out, and revokes its key, from a
  device with no key;
- **signing yourself out** (`:id` is the caller's own device) needs no
  signature, and the body is not read. It does **not** revoke the device's
  keys: they stay enrolled, attached to no device, for the app to re-attach
  after signing in again (`POST /approval-keys/attach`). `200 {ok:true}`.

A password change or reset, the lockdown after invalid approvals and
`POST /2fa/enable {sign_out_others:true}` also delete client rows; those
keys are detached the same way, never revoked. An account with no active
key revokes exactly as described above.

`POST /devices/:id/rename` (Bearer, client devices only — agents get 403)
renames a device, body `{name}`, 200 `{ok:true, device:{device_id, name,
tag_char, locked, avatar?}}` (the device's current meta, as `device_meta` carries it).
The name is sanitised (control characters flattened, whitespace collapsed,
trimmed) and then capped at 40 characters — over the cap is rejected with
400 `{error:'bad_request'}`, never truncated, as is an empty or non-string
name. Not-owned and nonexistent ids are indistinguishable (404), same as
revoke. Any device kind but an integration (409
`{error:'integration_device'}`; `PATCH /integrations/:id` renames one) may
be renamed, including the caller's own, and
duplicate names are allowed within one account (pairing only warns about
them). One exception: an agent device may not take a box name (a name the
wake command could take, see "Wake-before-spawn") that another account's
agent device already has. That rename is refused with 409
`{error:'name_taken'}`, because the wake command is given only the name and
could not tell the two accounts' boxes apart. A success fans
a `device_meta` frame out to the user's client sockets; a client that was
offline for it re-reads the name from `/snapshot`'s `agents` list (agent
boxes) or from `GET /devices` (any kind, client devices included) — see
`device_meta` under "WebSocket" above.

`POST /devices/:id/tag` (Bearer, client devices only — agents get 403) sets
the device's roster tag character, body `{tag_char}`, 200 `{ok:true,
device:{device_id, name, tag_char, locked, avatar?}}`. The tag is the one-character label
clients show beside a box; when it is null clients derive a letter from the
device name — journal-held so the same character shows on every one of the
user's devices. Input goes through the device-name sieve and then only the
FIRST grapheme is kept (a compound emoji counts as one grapheme and survives
whole). A "grapheme" is further bounded: a cluster of more than 16 code
points (a Zalgo combining stack, a ZWJ chain) or one that consists only of
format/space characters (RLO, ZWSP, soft hyphen — a non-null tag that would
render as nothing) also sieves to null. `null`, empty, whitespace-only, and
those sieved-out inputs all clear back to automatic (stored NULL); an absent
key or non-string non-null value is 400 `{error:'bad_request'}`.
Owner-scoping, 404 merging, and the `device_meta` fan-out all match rename
exactly; rename's own 200 body carries the standing `tag_char` and
`locked` too. For either route, the response includes `avatar` on agent
devices. The recovery split matches names: a client-kind device's tag is only in
`GET /devices` — `/snapshot`'s `agents` list carries tags for agent boxes.

A rename takes effect on the renamed device's own **live** WebSocket too, not
just from its next connection: every event that names the producing device —
journal `sender` strings (`agent:box-2`) and the `from_name` in an
agent-chat/agent-spawn consent card — carries the new name from the next op
onwards. Already-journaled events keep the name they were written with;
`sender` is history, not a live reference.

## Agent pairing (device authorization)

`gh auth login`-style enrollment for headless boxes.
The box calls `pair/start` and displays the `pair_code` (`XXXX-XXXX`,
Crockford base32 minus vowels); the human approves that code in an
authenticated client app with `pair/approve`, naming the agent; the box
polls `pair/claim` with its secret `poll_token` (32 random bytes hex,
never displayed) and receives the agent token exactly once, straight into
its token file — no human ever sees it. Nothing durable exists until
claim: approve only flips the in-memory pair's state, and the `devices`
row is created by the claim response itself. The approve→claim regret
window (≤ TTL) is accepted in v1; once claimed, the agent appears in
`GET /devices` and is revocable instantly. Once the account has an approval
key, `pair/approve` also carries `approval` over
`{op:'pair_bridge', code, name}`, and `link/approve` over
`{op:'link_device', code}`, codes exactly as sent (see *Approval keys
(step-up)* → *Account actions*).

## Device link (QR sign-in)

The reverse of agent pairing: here the *signed-in* side starts. A signed-in
client ("starter") calls `link/start` and renders the `link_code` as a QR
(`matron://link?v=1&server=<url-encoded base URL>&code=XXXX-XXXX`) plus the
code as text. The new device ("claimant") scans or types the code and calls
`link/claim` with its device name, then polls `link/poll` with its secret
`claim_token` (32 random bytes hex). The starter polls `link/status`, sees
`claimed` with the claimant's name and IP, and the user taps Approve
(`link/approve`) or Deny (`link/deny`). Scanning alone never signs anything
in: only the approve tap — from the starter device itself, holding a live
bearer — releases an identity.

Like pairing, no `devices` row exists before the final step: approve only
flips the in-memory session's state, and the `kind='client'` row is minted
at the claimant's next `link/poll`, exactly once (the session is deleted
before the token is returned). Sessions live 120s (extended to ≥60s
remaining on claim so a last-second scan still leaves time for the tap),
are in-memory only, and die with a restart or with the starter's token —
`link/approve` requires a live starter bearer at tap time, so a revoked or
signed-out starter can never complete a link.

### Pre-approved link codes (provisioning)

`POST /link/preapprove {username}` mints a link session that is born
approved: the claimant runs the ordinary `link/claim` → `link/poll` flow
and the FIRST poll returns the device token — no approve tap (at
provisioning time there is no other device to tap on). The granting
authority is root on the box: the endpoint answers only loopback sockets
carrying no `X-Forwarded-*`/`Forwarded`/`CF-Connecting-IP` header (external
traffic always arrives via the reverse proxy, which adds one), and 404s
for everyone else.

That header check alone is defeated by a headerless reverse proxy (a
default-config nginx `proxy_pass` with no `proxy_set_header` lines forwards
none of them), so the endpoint additionally requires the header
`x-preapprove-key` to match a 64-hex-char secret the journal auto-mints on
first boot at `<dirname(db path)>/preapprove.key` (mode 0600, compared with
`crypto.timingSafeEqual`) — no operator provisioning step, nothing to
configure. Missing or wrong key gets the same 404 as every other guard
failure. `matron-admin link-code` reads that file itself (it must run on
the journal host, as the journal's service user or root) and sends the
header automatically.

Codes live 10 minutes, are one-shot, and count toward the same in-memory
cap as normal link sessions. `matron-admin link-code <username>
--server-url <url>` wraps this and prints the
`matron://link?v=1&server=…&code=XXXX-XXXX` QR on the terminal.

## Link rendezvous (relay)

The reverse direction, for signed-out devices that can't scan. Served by
the push relay (`push.matron.chat`), NOT the journal — a brand-new install
has no configuration, and the shared relay is the one address every Matron
app knows. The relay never carries a token: only `{server, code}`, the
same two values the shipped QR displays on screen. The confirm-tap on the
signed-in phone remains the only credential-granting gate.

- `POST /link/rendezvous` (empty body) → `201 {rid, secret, expires_in}`.
  `rid`: 26 chars of the pairing alphabet (~128 bits), shown in the QR as
  `matron://rlink?v=1&rid=<rid>`. `secret`: 256-bit hex poll gate, never
  in the QR. TTL 3 minutes, in-memory only, `maxPending` 256. Per-IP
  token bucket (burst 10, refill 1/30 s) plus a global ceiling (burst
  100, refill 1/100 ms) that also bounds offers and polls.
- `POST /link/rendezvous/:rid/offer {server, code}` — the scanning
  phone's move, after calling `link/start` on its own journal. First
  offer wins → 204; later offers 409; unknown/expired rid 404. `server`
  must be https (http allowed to localhost-ish dev hosts only), ≤ 200
  chars; `code` is normalized to `XXXX-XXXX`. Validation reasons are
  machine strings that never echo caller values.
- `GET /link/rendezvous/:rid?secret=<hex>` — the creator's 2 s poll.
  204 waiting; `200 {server, code}` once offered (NOT one-shot — the
  entry survives to TTL so a dropped response is retryable; it releases
  no credential); 403 on secret mismatch (constant-time); 404 after TTL.

A relay restart forgets pending rendezvous; the signed-out device
regenerates its QR, mirroring link-session behavior.

## Agent RPC (client->agent request/response)

Structured app->bridge calls — how the app asks a
bridge for its recent folders or to start a session in a folder, without
typing text commands into the control conversation.

- Client op: `agent_request {request_id, agent_device_id, method, params?}`
  (client connections only). `request_id`: <=128 chars, echoed verbatim on
  every correlated frame. The bridge defines the `method`/`params` vocabulary.
  Whole frame <=16 KiB
  (`MATRON_RPC_MAX_BYTES`). Unknown/foreign/client-kind targets are
  indistinguishable `not_found`; an agent with no live registered socket is
  `agent_unreachable` immediately (no queueing). Failed delivery can trigger a
  wake when configured. Box memory reads (`local_memories`, `local_memory_get`)
  return `agent_unreachable` without triggering a wake. A connection may send
  `agent_request` only once registered for live delivery itself — mid-replay
  requests draw `not_ready` (nothing forwarded; re-send verbatim after
  replay). `cursor: null` hellos register synchronously and never see it.
- Delivery to the agent: `{kind:'rpc', request:{request_id, from_device_id,
  approval_key_id, method, params}}` — to exactly ONE socket, the device's most recently
  registered live connection (single-consumer: reconnect overlap must not
  double-execute a non-idempotent `start`). `from_device_id` is stamped
  server-side, and so is `approval_key_id`: the approval key attached to
  the calling client device, or `null` (see *Approval keys (step-up)* →
  *Locked boxes*). A value the client sends is never used.
- **Approval keys.** A `start` to a **protected** box, from an account with
  an approval key, must carry `params.approval`, an `account` statement over
  `{op:'start', box, workdir, prompt_sha256, params_sha256?}`; a refusal is the error frame
  with `code` `approval_required` or `approval_invalid` (`detail` the
  reason), and `params` reach the box unchanged, `approval` included. The
  locked-mode methods `unlock`, `lock` and `clear_lockdown` are ordinary
  RPCs here: forwarded unchanged, their statements checked only by the
  bridge. See *Approval keys (step-up)* → *Protected boxes* and *Locked
  boxes*.
- Agent op: `agent_response {request_id, to_device_id, ok, result?, error?}`
  (agent connections only). For a reply to a client-relayed request,
  `to_device_id` must be a client device of the same user, and the reply
  must answer a request that this client sent to this box with this
  `request_id` and that is still waiting (else `not_found`). The journal
  remembers each forwarded request in memory for 10 minutes
  (`RPC_PENDING_TTL_MS`, at most 256 waiting per box, oldest dropped
  first), forgets one that never reached the box, and relays only the
  first answer to each; a later one with the same id is `not_found`;
  a reply to a **journal-originated** request instead carries
  `to_device_id: 0` and is settled internally rather than relayed — see
  "Journal-originated requests" below. `ok:false` requires `error.code`.
  Delivered as `{kind:'rpc', response:{request_id, agent_device_id, ok,
  result?|error?}}` to ALL live sockets of that device (responses are
  side-effect-free; clients dedupe by `request_id`).
- The relay keeps no state beyond that list of waiting requests, and nothing is journaled: no seq, no unread/push
  effects, no retention surface. Timeouts are the client's job; at-most-once
  delivery, re-asking is the retry.
- v1 method vocabulary (bridge-owned, normative in the spec):
  `recent_folders {} -> {folders:[{path, last_used}], activity?, limits?}` and
  `start {workdir?, browser?, prompt?, room_id?, from_name?, model?} -> {convo_id, model?, model_reason?}`
  (`model`/`model_reason` only when no model was asked for and the target
  fell back from its default — see "Fable-limit fallback" above)
  (errors `bad_workdir` — workdir does not resolve to a directory on the
  target box; `spawn_failed` — the target threw while starting the session;
  `bad_request` — `room_id` was sent without `prompt`, or `room_id` on its
  own is otherwise invalid; `unsupported_mode` — the target bridge has no
  spawn wiring (e.g. session id unknown at spawn, or spawn-room support
  absent); unknown methods `unknown_method`).
  `prompt`/`room_id`/`from_name`/`model` are the parameters the
  journal-originated `start` call behind spawn approval sends (see
  "Agent-spawned sessions" above); a client-relayed `start` sends
  `workdir`/`browser` instead.
  `activity`/`limits` on the `recent_folders` reply are the optional capacity
  blocks (see "Agent-spawned sessions" → "spawn_targets" above). Cross-channel
  ordering between the `start` response and its `convo_upsert` is not
  guaranteed.

**Journal-originated requests.** The journal itself can be the RPC caller —
not just the relay between a client and an agent. Spawn approval's `start`
call, spawn-target discovery's `recent_folders` call (see "Agent-spawned
sessions" above) and the Coordinator's `session_control` relay (see
"Session control" under "Coordinator") are all issued by the journal
directly, over the same
single-consumer delivery path a client-relayed `agent_request` uses. These
requests carry `from_device_id: 0` — a reserved value no real device row can
ever have (SQLite `AUTOINCREMENT` starts at 1) — signalling that the journal,
not a peer agent, is the caller. The agent answers with an ordinary
`agent_response`, addressed with `to_device_id: 0`; the journal's RPC broker
recognises that reserved id and settles the pending request internally
instead of relaying it onward to a (nonexistent) client device — this is why
the "`to_device_id` must be a client device of the same user" rule above does
not apply to these replies. The broker still checks that the responder is who
the request actually went to: only a reply from the same `userId`/`deviceId`
pair the journal addressed the request to may settle it; a reply from any
other device for the same `request_id` falls through to the ordinary
client-forward path instead, where `to_device_id: 0` is not a client device
and the reply lands `not_found`.

## Push notifications (APNs)

Direct HTTP/2 APNs (ES256 provider JWT, `node:http2` — no sygnal, no extra
dependencies). Disabled unless all four are set:

    MATRON_APNS_KEY_FILE=/path/to/AuthKey_XXXX.p8
    MATRON_APNS_KEY_ID=...
    MATRON_APNS_TEAM_ID=...
    MATRON_APNS_TOPIC=chat.matron.x

Missing any of them logs one warn line at boot and the push pipeline is an
inert no-op — everything else on the server works as normal.

An alert payload carries the conversation as `aps.thread-id`. It also carries
a top-level `seq`, the event the alert shows, so a tapped notification can
report that one message as seen (read state, op `seen`). The push relay
(`MATRON_PUSH_GATEWAY_URL`) forwards only content-free fields and a sealed
`box` (below), and omits `seq`; a device that opens the box finds the `seq`
inside it. A client must treat a missing `seq` as "no tap receipt".

### Held pushes

Some alerts wait before they go out, so that an ask settled within seconds
never buzzes a phone:

- **Items that need the user.** An agent's `created`, `commented` or
  `reopened` marker that leaves an item awaiting the user is held for
  `MATRON_PUSH_HOLD_MS` (default 60000; `0` sends at once). When the hold
  ends, the push goes out only if the item is still `open` and still
  awaiting the user, and the whole decision is made again then: the
  notification settings, the devices, and what each device has already
  received. A phone whose app caught up during the hold gets nothing.
- **Consent cards.** In Coordinator mode, a spawn or chat card the
  Coordinator may decide is held for the same time, but never less than
  30 s, and goes out only if the ask is still waiting.
- **Consent cards held for the Coordinator.** With
  `MATRON_CONSENT_CARD_HOLD_MS` set (default `0`, off), a card's push waits
  until its tracker mirror is due (see "Consent card hold"), when that is
  later than the consent hold above, in every notification mode.

### Consent card hold

With `MATRON_CONSENT_CARD_HOLD_MS` set to more than `0`, an ask the
Coordinator may decide (a spawn, a chat invite or join, a file transfer)
does not file its tracker mirror at once. The card is journaled in its
conversation as always, and the user can answer it there; only the mirror
item, which puts the ask in front of the user, waits. When the hold runs
out and the ask is still waiting, the mirror is filed exactly as it would
have been at once. An ask answered during the hold (by the Coordinator, or
by the user on the card) never gets a mirror. While a mirror is held,
`GET /consent/pending` carries no `item_num` for the ask, and a transfer's
create answers `item_id: null`.

The mirror is filed at once, as without a hold, for an ask the Coordinator
can never approve: no Coordinator, its box offline, its approval switch
off, the account panic-locked, a user-only, protected or private box taking
part (private only for an ordinary Coordinator), an integration in the
ask's lineage, and for a file also a secret-scan flag, a file the
Coordinator sent, or one from work the Coordinator relayed while its file
approvals are off. The deeper checks of `POST /consent/answer` (the own-ask
cause trace, the verifier, the caps) are not predicted: such an ask is held
and, if the Coordinator cannot answer it, reaches the user when the hold
ends.

Holds are rows in `consent_holds` and survive a restart. Each sweep tick
files the mirror of every hold that is due, or whose ask the Coordinator can
no longer decide (its box went offline, the switch went off), and drops the
hold of every ask that stopped waiting. A hold ends only once its mirror
exists; a filing that fails is tried again at every tick 10 times, then
every 10th tick for as long as the ask waits. A filed hold keeps its row,
marked `filed_at`, while its ask still waits (24 h at most), so that after a
restart the push of a held card is still resumed however soon its mirror was
filed. A chat card's push is dropped once its row was renewed for a later
ask: that ask's own card pushes for it. A Coordinator
set on a child conversation cannot answer asks, so it holds nothing. The
card's push goes out when the hold is due, or within 15 s of the hold ending
early.

Silent background wakes are never held. A hold lives in memory; at startup
the journal re-arms the holds a restart cut short (asks and item markers
young enough to have been mid-hold), for whatever time each has left.

### Sealed notification content

A device may register a public key with its push token (`POST
/push/register`, `push_key`). Every alert push to that device then carries
what the notification says in a top-level `box`: content the journal has
encrypted to that key. The app's notification extension holds the private
key, opens the box on the device, and shows the text. A device with no key is
pushed as before.

**The seal** is HPKE (RFC 9180), base mode, one message per context:
DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305, `info` =
`matron-push-v1`, empty AAD. `box` is `enc || ciphertext || tag` (the 32-byte
encapsulated key first) as unpadded base64url, at most 2112 characters. A
fresh ephemeral key is used for every box (`src/push-box.js`).

**The plaintext** is UTF-8 JSON, padded with trailing spaces to a multiple of
256 bytes and at most 1536:

    { "v": 1,
      "title": "...", "subtitle": "...", "body": "...",
      "convo_id": "...", "seq": 123,
      "kind": "attention" | "done" | "activity",
      "item": { "id": "...", "num": 12, "kind": "question",
                "actions": ["Ship", "Wait"], "reply_to": "..." } }

`subtitle` and `item` are optional. For a tracker item that needs the user
(a question, a notice, a comment or reopen that hands it to them) the title is
the item's title, the subtitle its kind and conversation ("Question · Docs"),
and the body the text that came with it: the item's body when it was created,
otherwise the comment. `item.actions` are the buttons on offer now: the
comment's own, with `reply_to` naming that comment, or else the item's while
none has been tapped. A client answers one exactly as a tap in the app does
(`POST /items/:id/comments` with `action`, and `reply_to` when present). For
everything else the title is the conversation's and the body the event's
snippet. Text is cut to 120 / 80 / 240 characters and to one line. A client
must ignore keys it does not know and treat a `v` it does not know as
unopenable.

**What stays outside the box.** The visible `aps.alert` is one of three fixed
strings chosen by category ("Your agent needs you", "Your agent finished its
turn", "New activity from your agent"), with `mutable-content: 1` so the
extension runs. That is what shows if the box cannot be opened (no key on the
device, a key that has since changed, an old app). Also outside: the badge
count, `aps.thread-id` (the conversation id), the category, the priority, and
`apns-collapse-id`. An item's notification collapses on the item's id rather
than the conversation's, so two questions from one conversation both stay on
screen, and a follow-up on one item replaces the notification it follows.

**Who can read what.**

| Party | Sees | Does not see |
|---|---|---|
| The journal | Everything: it is the user's own server and already holds the content. It also holds each device's public key. | The private key. |
| The push relay | The device token and environment, the category, the badge, the conversation id and the collapse id (opaque ids), the priority, the time and rate of pushes, the length of the box in 256-byte steps, and the address of the journal that sent it. | Any title, body, item text, button label or conversation name. It holds no key that opens a box, and never sees a device's public key. |
| Apple (APNs) | What the relay sees, plus the fixed fallback text. From a journal that talks to APNs directly, also the event's `seq` (a counter), which that path sends beside the box. | The same content the relay cannot see: the box crosses APNs still sealed. |
| The device, locked | The opened text is shown according to the system's own "Show Previews" setting for the app; with previews set to "When Unlocked" a locked device shows only that there is a notification. Buttons that answer an item ask for the device to be unlocked first. | |
| The device, unlocked | The opened text, which the system then keeps in its notification list like any other notification's. | |

Things the seal does not do, by design:

- **It does not hide that a push happened**, when, to which device, or which
  conversation and category it belongs to. Those are what the relay and Apple
  need to deliver and group it.
- **It does not sign.** HPKE base mode authenticates nobody. A party that
  knows a device's public key *and* can push to its token could show that
  device a notification of its own making. The public key is sent only to the
  user's journal, over the authenticated API, so the relay and Apple do not
  have it. A forged box could show text; it could not read anything, and a
  button tapped on it reaches only the user's own journal, which acts on its
  own items only.
- **It does not protect against the journal.** The journal is the sender.
- **No forward secrecy for the device key.** The key lives in the device's
  keychain (this device only, readable after first unlock so a notification
  can be opened while the device is locked). Someone who extracts it and has
  recorded past boxes can open them. Signing out, or re-registering, replaces
  the key.

A device with a key is never sent its content in the clear: if a box cannot
be made for it (a key the seal rejects, content that will not fit), the push
goes out with the fixed text alone.

**Relay version skew.** A relay that predates `box` refuses it with 400
`unknown_field`, or with 413 when the box takes the request past its older
body limit. The journal's relay client then sends the same push again
without the box, so the notification arrives with the fixed text, and leaves
boxes off for an hour before trying one again. A relay that predates the
`badge` category refuses it with 400 `bad_category`; the number then goes as a
background wake, for an hour before the category is tried again.

**Background wakes.** A new event also sends a silent background push
(`content-available`, priority 5, no alert) to each of the user's push devices
that has no live socket and hasn't reached that event, at most once per device
every 20 minutes. It lets the app catch up while it isn't on screen. Any event
type can trigger it, and the notification settings don't apply, since it
carries no content. So where this document says an event never pushes, that
means no alert. Subagent child conversations send none. Badge updates (below)
are not held to this interval.

A `read_marker` also sends a background push, so the user's other devices can
catch up on the read; like every push it carries the badge. It goes to each of
them whether connected or not, and isn't limited to one per interval, but it
restarts that device's interval. A device with a `for_you` sync scope is the
exception: it gets one only when none has been sent within the interval.

**Badge updates.** The badge is the number of open items awaiting the user.
An alert about a new item carries it, but an item that stops awaiting the user
(answered, closed, or handed back to an agent) alerts nobody. So when an item
event changes that number, the user's other devices get a quiet push with the
new one:

- **iPhone and iPad:** an alert push that holds only the number
  (`{"aps": {"badge": 3}}`, priority 5, collapse id `badge`, category `badge`).
  The system applies it without showing anything, also when the app has been
  swiped away. iOS limits background pushes to a few an hour and does not
  promise to apply a badge from one, so those are not used here.
- **Mac:** the background push above, from which the app sets its Dock badge.
- **An Apple device with no `platform`** (it signed in before clients named
  one): both.
- **Android:** a `badge` message over FCM.

How it is sent:

- Changes are gathered for 5 seconds, so answering several items in a row
  sends one push.
- A higher number also waits out the hold on item pushes (a minute by
  default), because the item's own alert usually carries it. A device another
  push has already given the number gets nothing, and nor does anyone when the
  number is back where it started. A push the provider refused does not count,
  and a refused quiet one is tried again up to three times, a minute apart.
- The device that made the change gets nothing while it is connected. A phone
  that answered from a notification, with its app closed, is told.
- The notification settings and the 20-minute interval do not apply. A
  background push sent for this restarts the interval.
- A restart drops an update still being gathered. The next change sends the
  number as it is then.

After a journal event fans out to a user's connections, the push pipeline
considers each of that user's *client* devices with a registered token
(agent devices are never pushed to):

- skipped when that device is connected and actively `viewing` the event's
  conversation (any conversation in a connection's viewed set counts), or when its acked cursor already covers the event's `seq`,
  or when the user's notification settings or the device's level leave the
  event out — `wake` background pushes are never filtered.
- `prompt` / `permission_request` push immediately at priority 10
  (category `attention`).
- `session_status` pushes on the turn-finished TRANSITION, not the new
  state alone: previous state `running` moving to `waiting` or `done`
  pushes immediately at priority 10 (category `done`, body "Session
  finished"). Every other transition is silent — in particular
  `waiting` -> `done` (tearing down an already-idle session) and a
  brand-new conversation's first state.
- `convo_meta` never pushes at all — a title rename is journal-sync
  material, not a notification (connected devices learn it from the
  journal frame).
- `summary` never pushes at all — TOC summaries are derived metadata
  (not new activity), journal-sync material for browsing, never push
  (fans out and replays to all devices, but silent notification-wise).
- routine content (`text`, `tool_output`, `diff`, ...) pushes at priority 5,
  coalesced per (device, conversation): a leading push when idle, then at
  most one trailing push per 10s window while events keep arriving
  (in-memory only — a restart loses a pending trailing push).
- `read_marker` rows trigger a silent background push
  (`content-available: 1`, no alert) to the user's *other* devices so they
  catch up on the read — never back to the device whose read_marker it was.
- for a device with no `push_key`: alert title is the conversation title
  (falling back to its id), body is the event's snippet. For a device with
  one, see *Sealed notification content* above. Either way the badge is the
  number of open items awaiting the user (what the apps show on For you), in
  every notification mode; unread conversations do not count.
- a 410 response, or a 400 `BadDeviceToken`, prunes that device's
  `apns_token`/`apns_env` (dead token, logged once with its `apns_env`); the
  device itself is kept and pushes resume when the app registers a token
  again. Only the token and environment that failed are cleared, so a late
  answer never drops a registration made since (a new token, or the same
  token with a corrected environment). Every other failure (429, 5xx, other 400s
  including `DeviceTokenNotForTopic`, the relay's own validation errors,
  transport) keeps the token. A `BadDeviceToken` is often a sandbox/prod
  `apns_env` mismatch, but since the environment is registered with the
  token, retrying the same pair never succeeds either.

Per-device `apns_env` (`'sandbox'|'prod'`) exists because Xcode dev builds
register sandbox tokens, which prod APNs answers with 400 `BadDeviceToken` —
environment has to travel with the token, never be assumed from the topic.

## Retention (payload offload)

A scheduled job (runs at boot, then every 6h) offloads `tool_output` event
payloads older than `MATRON_RETENTION_DAYS` (default 30) from the hot
`events` table to blob files, leaving `{type:'tool_output', snippet,
blob_ref}` in the row — journal replay carries that shape from then on, and
clients fetch the full body via `GET /media/<blob_ref>` on demand. `journal`
rows themselves are never deleted; only payloads move. Idempotent — a row
already offloaded (or one whose payload already has the offloaded shape) is
never reprocessed.

Unset `MATRON_RETENTION_DAYS` means ENABLED at the 30-day default.
`MATRON_RETENTION_DAYS=0`, or any value that isn't a non-negative integer,
disables retention instead (one warn log line at boot). Manual run:
`matron-admin offload [--days N]` (default 30).

Live-streamed tool output (`tool_output` payloads with `live_log: true`,
uploaded by bridges at command completion) is purged entirely after
`MATRON_TOOL_LOG_TTL_HOURS` (default 24; 0/invalid disables): the blob file
and its `blobs` row are deleted and the payload is rewritten to the tombstone
`{message_ref, command, exit_code, denied, truncated, live_log: true,
expired: true, blob_ref: null}` — the snippet is removed; what a command ran
and whether it succeeded survive forever, what it printed does not. If the
purged event is still the newest message-type event (text, tool_output,
diff, prompt, permission_request, file, image, spawn_outcome) in its
conversation, the
conversation-list preview is rewritten to `$ <command>`. Offload skips
`expired` payloads. Manual run:
`matron-admin expire-logs [--hours N]`.

Client rules (binding on all client implementations):

- Render `expired: true` as an "output expired" affordance — show command and
  exit code, no snippet area, no fetch button.
- Any client-side persistence of `tool_output` payloads must enforce the same
  TTL locally: drop a cached snippet once `ts + 24h` passes, without waiting
  for a server re-sync — otherwise the server purge is defeated by device
  caches. In-memory display of a currently-open conversation is exempt.
- The TTL is not communicated in-protocol; clients assume the 24h default.

### Per-device content expiry

Some agent devices handle third-party content that should not be kept for
ever, and quote it in what they write. `MATRON_DEVICE_RETENTION` (or
startServer's `deviceRetention` option) is a comma-separated list of
`<deviceId>:<days>`, e.g. `4:30,9:7`: for each device, the content of the
conversations it has a hand in is expired once it is older than that many
days. Unset or empty is off. An entry that is not two positive integers,
or a device named twice, disables the whole setting with one warn line at
boot; the active rules are logged once at boot. The pass
(`runExpireDeviceContent`, `src/retention.js`) runs on the retention
schedule (at boot, then every 6 h), first of the retention passes.

**Which conversations.** For device D:

- D's own sessions and the rooms D owns: `conversations.agent_device_id =
  D` (the column records a session's managing device and a room's owner
  alike);
- every room D is or was a member of: a `convo_agents` row for D in any
  state (a renewed row overwrites the state it had, so a device that
  joined, left and was re-invited may read `refused` though it spoke
  there);
- D's sessions recorded in `room_owner_convos`, unless another device has
  since taken the session over;
- the sub-chats (`parent_convo_id`) under any of these.

A room between two people has a twin in the guest's log; the owner device
is recorded on both rooms and a guest device has a membership row on both,
so either rule reaches both copies. No other conversation is touched.
Rules name device ids: a box that is re-paired gets a new id (and takes
its sessions over), and revoking a device deletes its membership rows, so
review the setting when a device changes.

**Which events.** In those conversations, every event older than the
cutoff (`ts < now - days × 24 h`) of type `text`, `tool_output`, `diff`,
`prompt`, `prompt_reply`, `permission_request`, `file`, `image`,
`spawn_outcome`, `edit` or `summary` that is not already a content
tombstone. Earlier tombstones that still carry words (an attachment's
caption or transcript, a tool log's command) are included. Markers
(`item`, `milestone`, `mission`, …), `convo_meta`, `session_status` and
`read_marker` are not; tracker content lives in the tracker.

**The tombstone.** The payload is rewritten in place (the event row, its
`seq`, `ts`, `sender` and `type` stay):

- strings under these keys are kept, because they are ids or enums that
  clients route by and never prose: `type`, `kind`, `fallback_for`,
  `mode`, `request`, `outcome`, `error_code`, `action`, `state`,
  `consent`, `message_ref`, `request_id`, `spawn_id`, `room_id`,
  `prompt_id`, `item_id`, `batch_id`, `convo_id`, `from_convo_id`,
  `to_convo_id`, `target_convo_id`, `child_convo_id`, `content_type`,
  `tool_name`, `tool`;
- every other string becomes `''` (so `body`, `text`, `diff`, `snippet`,
  `command`, `question`, `description`, `caption`, `name`, `transcript`,
  `justification`, `task`, … — and any key not listed above);
- arrays become `[]` and objects `{}`;
- numbers, booleans and `null` are kept (sizes, exit codes, counts, seqs,
  flags);
- `blob_ref: null`, `expired: true` and `content_expired: true` are set.

Keys are emptied rather than removed so a decoder that requires one still
finds a value of the right type. `expired: true` is what clients already
render for an expired attachment, tool log or diff; `content_expired: true`
says the whole payload's content is gone and should be rendered as an
expired message. A payload that is not a JSON object becomes `{blob_ref:
null, expired: true, content_expired: true}`. Example, a `text` event:
`{body: '', blob_ref: null, expired: true, content_expired: true}`.

**Everything else that held the words.**

- The event's `search_messages` row is deleted (with the FTS5 `'delete'`
  command to `search_fts` and `search_fts_plain` first), in the same
  transaction as the rewrite.
- The blob the event named (`events.blob_ref`: an offloaded tool log, an
  attachment) is deleted, row and file, when, after the rewrite, no event
  still names it, no item comment's attachments name it, and the event's
  own user owns it. Otherwise the blob stays and only this event lets go
  of it. The file is unlinked after commit.
- If the conversation's latest message-type event was tombstoned, its
  preview (`snippet`) is recomputed from the tombstone and its rolling
  `summary` is blanked. Titles are not changed.

Work is batched per conversation (500 events a transaction), so a first
run over a long history never holds the write lock for long; the pass is
idempotent (`content_expired` marks a row done). Like the other passes it
covers the journal's own store and search only: a client that already
synced an event keeps its local copy until it re-syncs, and a bridge's
echo of a room message into another session's conversation (and that
session's own transcript) carries no room id, so it is not reached.

### Transfer retention

Agent-to-agent file transfers have their own always-on sweep, with no env
knob — see "Agent-to-agent file transfers" → "Retention" above. In short:
a collected copy is deleted an hour after receipt, and an uncollected one
is marked `expired` and deleted a week after it was created.

### Android push (FCM)

Android devices are pushed through Firebase Cloud Messaging's HTTP v1 API.
Disabled unless the journal has a service-account key:

    MATRON_FCM_SERVICE_ACCOUNT_FILE=/path/to/service-account.json
    MATRON_FCM_PROJECT_ID=...   # optional; defaults to the file's project_id
    MATRON_FCM_DISABLED=1       # optional kill switch

An unreadable or malformed key file fails startup. The journal signs an RS256
JWT with the key, exchanges it at the key file's `token_uri` for an access
token, caches the token until five minutes before it expires, and sends
`POST /v1/projects/<project>/messages:send`. A transport failure is retried
once; a 401 is retried once with a freshly minted token. When the token
endpoint refuses the key, sends fail fast for a minute before it is tried
again.

Every message is data-only (no `notification` block), so the app builds the
notification itself. All values are strings:

| key | when | value |
|---|---|---|
| `type` | always | `alert`, `read` or `badge` |
| `convo_id` | `alert`, `read` | the conversation |
| `badge` | always | open items awaiting the user at send time |
| `seq` | `alert` | the event the alert shows |
| `kind` | `alert` | `attention`, `done` or `activity` |
| `item_id` | `alert` about an item | the item |
| `box` | `alert`, device registered a key | sealed content (below) |
| `title`, `body` | `alert`, device registered no key | the text in the clear |

An `alert` follows the same rules as an APNs alert: notification settings,
the device's own level, holds, coalescing, the viewing and read-state
filters. It goes at `HIGH` priority with a TTL of 1 hour for `activity` and
1 day otherwise. A device that registered a key never gets content in the
clear: if the box cannot be made, the alert carries neither `box` nor text,
and the app shows fixed text for its `kind`.

A `read` message goes at `NORMAL` priority to every other Android device of
the user when a conversation is read elsewhere (a `read_marker`), so the app
can take that conversation's notifications off the shade and update its
badge. It shows nothing and ignores the notification settings.

A `badge` message (`NORMAL` priority, TTL 1 day, collapsed so only the newest
is kept) carries nothing but the badge; see *Badge updates* above. An app must
ignore a `type` it does not know.

An answer of 404, or the error code `UNREGISTERED`, prunes the token; every
other failure keeps it. `/metrics` counts FCM under `push.fcm`.

## Web Push

Browser notifications require HTTPS and a Push API subscription for each
browser. Web Push uses the same notification settings, viewing and read-state
filters as APNs. It sends visible notifications only, without silent wakes or
read-marker pushes. A device with both registrations receives both transports.

Both endpoints require a client device's bearer token; agent devices receive
403. `GET /push/web/vapid-key` returns `{ "public_key": "<base64url>" }`, the
uncompressed P-256 application server key to use when subscribing.

`POST /push/web/register` accepts:

```json
{
  "endpoint": "https://push.example.com/send/browser",
  "keys": { "p256dh": "<base64url P-256 point>", "auth": "<base64url 16-byte secret>" }
}
```

Success returns `{ "ok": true }`. Repeating a registration preserves its creation
time; a changed subscription replaces it. An endpoint is held by one device at
a time. `{ "endpoint": null }` unregisters, even when sending is disabled.
Invalid endpoints or keys return 400 `{ "error": "bad_request" }`. Endpoints
must use public HTTPS on port 443 without credentials. Private and reserved
addresses are blocked at registration and after DNS resolution when sending;
redirects are never followed.

When the sender is off, key discovery and registration return 404
`{ "error": "web_push_disabled" }`. Generate a deployment key with
`node tools/webpush-vapid-keygen.js <out.pem>`; the tool refuses to overwrite a
file, writes the private key with mode 0600, and prints only its public key.
Keep the private key outside source control. Set both
`MATRON_WEBPUSH_VAPID_KEY_FILE` (PEM P-256 private key) and
`MATRON_WEBPUSH_SUBJECT` (a `mailto:` or `https:` contact URL). With neither,
Web Push is off; an incomplete pair or invalid key fails startup.
`MATRON_WEBPUSH_DISABLED=1` or `true` disables it regardless of configuration.
Endpoints are limited to `fcm.googleapis.com`,
`updates.push.services.mozilla.com`, `*.push.apple.com`, and
`*.notify.windows.com`. Set `MATRON_WEBPUSH_EXTRA_HOSTS` to a comma-separated
list of extra exact hosts or `*.suffix` entries to extend this list. Entries
are trimmed and lowercased; empty entries are ignored. A wildcard matches
subdomains only, not the suffix itself. Invalid entries fail startup.
Public IP literals require an exact entry in the extra hosts; private and
reserved addresses remain blocked.

The decrypted RFC 8291 `aes128gcm` payload is bounded JSON, optionally followed
by whitespace padding:

```json
{
  "v": 1,
  "title": "Conversation title",
  "body": "Your agent needs you",
  "convo_id": "conversation-one",
  "seq": 42,
  "kind": "attention",
  "badge": 3
}
```

`badge` is always present: the number of open items awaiting the user when the
push was sent, for the icon of an installed web app (`setAppBadge`, or
`clearAppBadge` at 0). It only ever comes with a notification. There is no
quiet badge push as on APNs and FCM, because browsers require every push to
show something: Safari drops a subscription that does not, and Chrome shows a
notice of its own. So when an item is settled elsewhere, the icon keeps the old
number until the next notification or until the app is opened.

`kind` is `attention`, `done`, or `activity`. Optional `subtitle` and `item`
fields follow the sealed notification content schema (`item` has `id`, `num`,
`kind`, `actions`, and optional `reply_to`). Web Push encryption protects the
content directly; no additional HPKE box wraps it. If content cannot fit, the
sender uses fixed notification text with the version, conversation, sequence,
kind and badge fields. Urgency is high for attention and done, normal for activity;
TTL is 24 hours or one hour respectively. A hashed conversation or item topic
collapses related notifications.

A push service's 404 or 410 response prunes the subscription only if that device
still holds the failed endpoint. Other failures preserve it for later sends.
`GET /metrics` includes global `push.web` counters: `sent`, `failed`, `pruned`,
and `by_reason`. These remain zero when Web Push is off and do not include
APNs sends.

### Turn token telemetry

Agent-only `{op:"usage_tokens", convo_id, turn_id, agent:"claude"|"codex", account?, ts, models:[{model,inputTokens,outputTokens,cacheReadInputTokens,cacheCreationInputTokens,costUSD?}]}`.
The timestamp is turn-end epoch milliseconds; token fields are nonnegative integers, mutually exclusive (Codex cached input is subtracted from input); optional cost is USD. Models are unique within the frame. The journal uses the authenticated device, the supplied account (if known, otherwise its last known account), and UTC day. Resending the same device/conversation/agent/turn/model is ignored. Retention is 90 days; frames are queued like other bridge durable traffic.
`GET /usage/tokens` returns `{by_model_7d:[{model,tokens,cost_usd}],by_machine_7d:[{machine,tokens,cost_usd}],by_day_machine_model:[{day,machine,model,tokens,cost_usd}]}` for today and six prior UTC days; unknown cost contributes zero. Ordinary agents cannot see private devices' rows.

The response also has `days` and `by_day_account_machine_model:[{day,account,agent,machine,model,tokens,input_tokens,output_tokens,cache_read,cache_create}]`: per-type token sums for the last `days` UTC days, including today. `?days=N` (1–90, default 7) widens only these detailed rows; the `_7d` rollups keep their seven-day window. `account` is null where the bridge reported none. Rows older than 90 days are pruned.
All three arrays contain per-turn telemetry only. Clients merge any snapshot locally.
