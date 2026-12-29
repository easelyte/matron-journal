# Google Docs sharing: contract between the Matron journal and the Google helper (v1 draft)

## Contract

This section is the v1 wire contract. The helper is a separate system user and holds Google tokens. The bridge never connects to it. Only a signed-in owner device can record a Google operation. The helper runs it through the journal claim protocol. The journal validates and freezes the exact sanitized payload bytes and hashes those bytes; the helper verifies and uploads them. The helper isolates tokens and enforces the recorded-op boundary and quotas. No device signature is required in v1.

### Transport and common types

Unix socket, owner/group restricted, verify peer UID, one LF-terminated UTF-8 JSON request and response per connection, 8 KiB request and 8 MiB response maximum. Private HTTP accepts result bodies up to 16 MiB. Write wake-up is exactly `{"op_id":"op_1"}` → `{"accepted":true}` (acceptance of the wake-up only). The helper authenticates on a private journal HTTP listener with its own Bearer credential, valid only for the routes below. Unknown members on requests are invalid. No token, OAuth verifier or raw provider error crosses to the web or bridge.

Examples define the wire fields and types. Unavailable nullable fields use `null`; empty arrays use `[]`.

```json
{"op_id":"op_1","request_id":"req_1","after_op_id":null,"owner_id":"owner_1","device_id":"device_1","doc_id":"doc_1","doc_version":4,"account_id":"acct_1","file_id":"g_1","format":"doc","title":"Spring launch proposal","sha256":"64 lowercase hex characters","signature":null,"kind":"send_version","args":{},"created_at":1000,"expires_at":601000,"state":"queued"}
```

The envelope always has these keys. Doc fields are null on account operations; `file_id` is null until create/new copy returns it; `title,sha256` are null except for create/new/send. For connect, `account_id` is null for a new account and filled for an explicit reconnect. `format` is `doc` for file operations and null for account operations. `args` below replaces the empty object. Only the journal can assign the envelope. Its `state` is one of `queued`, `claimed`, `succeeded`, `partial`, `failed`, or `expired`. `awaiting_oauth` and `reconciling` are result states. The operation envelope remains `claimed` in either case. After an owner resolves an uncertain operation, the terminal envelope additionally contains `"resolved_by":"owner"`.

```
GET  /google/ops/:op_id          -> 200 envelope
GET  /google/ops/:op_id/content  -> 200 exact bytes (create/new: text/html; send: application/json)
POST /google/ops/:op_id/claim   <- {"sha256":"..."} or {"sha256":null}
                                -> 200 {"claim_id":"claim_1","state":"claimed"}
GET  /google/ops/:op_id/result  -> 200 latest result envelope, or 404 before first result
POST /google/ops/:op_id/result  <- result envelope below
                                -> 204
```

Claim gives one durable claim ID per op to the authenticated helper. A repeat with the same hash returns the same claim ID, including after the deadline. Claim each chain in order; a successful terminal result wakes its successor. A premature dependent claim returns 409. On failure, fail unclaimed successors with `dependency_failed`. During reconciliation, each parked successor still expires at its own ten-minute deadline with `dependency_failed`. Content may be fetched before claim to verify the hash. Result requires the claim ID. Same terminal result replays 204, a different terminal result is 409. Unknown op/content is 404, missing helper auth 401, wrong principal 403, bad body/hash 400, invalid state 409, expired unclaimed op 410. Use no-store. Agreement PDF goes in the result body. Web never receives this private envelope or raw bytes except the separately authorized PDF download.

**JSON types used below**.

```json
{"person":{"email":"maya@bloom.example","role":"commenter"},"grant":{"id":"perm_1","type":"user","email":"maya@bloom.example","role":"commenter","discoverable":false,"inherited":false},"stamp":{"modified_at":1000,"drive_version":"17","revision_id":"rev_1","access_tag":"opaque digest","feedback_tag":"opaque digest"}}
```

`role` for an outgoing person is `reader|commenter|writer`; `anyone` is null or one of those roles. A grant reports the provider role, including owner or inherited roles, with type `user|group|domain|anyone`, nullable email, and booleans. `access_tag` covers the sorted full permissions list; `feedback_tag` covers all visible comment, reply and suggestion IDs, content, status and timestamps. `stamp` is an exact observed tuple; `revision_id` may be null if unavailable. Fresh checks use fresh provider revision IDs under the same Google identity. Decide whether an observation changed from body hashes, feedback tags and access tags. Drive version, modification time and a rotated revision ID cue a fresh read. Use the fresh Docs revision for the write guard.

### Write intents and result data

The following are literal `args` and `data` shapes. Except for dependent replies, `expected` is a full stamp. `expected_access` is the full last-seen grant list. `Seen` is the journal’s acknowledgement of a complete displayed batch. The aliases expand to JSON objects. Notification `message` is plain text or null.

| `kind` | `args` | Successful `data` |
|---|---|---|
| `create_and_share` | `{"people":[{"email":"maya@bloom.example","role":"commenter"}],"anyone":null,"notify":true,"message":null}` | `File` |
| `new_copy` | `{"previous_file_id":"g_1","people":[],"anyone":null,"notify":true,"message":null}` | `File`. Previous Google file is untouched; journal permits this only after agreement or confirmed stop. |
| `set_access` | `{"expected":Stamp,"expected_access":[Grant],"managed_ids":["perm_1"],"people":[],"anyone":null,"notify":true,"message":null}` | `Access` |
| `send_version` | `{"expected":Stamp,"expected_access":[Grant],"seen":Seen,"baseline_sha256":"..."}` | `{"published":true,"snapshot":Snapshot}` |
| `reply` | `{"expected":Stamp,"reply":{"id":"draft_1","thread_id":"comment_1","text":"Yes, posters are included."}}` | `{"posted":Posted,"stamp":Stamp}` |
| `agree` | `{"expected":Stamp,"expected_access":[Grant],"seen":Seen,"expected_body_sha256":"...","expected_structure_sha256":"...","managed_ids":["perm_1"],"view_only":true}` | `{"pdf":{"base64":"...","sha256":"...","bytes":1234,"revision_id":"rev_1"},"access":Access,"view_only_complete":true}` |
| `stop` | `{"managed_ids":["perm_1"]}` | `{"access":Access,"external_people":0}` |
| `connect_account` | `{"app_id":"studio","return_id":"return_1"}` | `{"account":{"id":"acct_1","email":"hello@studio.example","company":"Studio","state":"connected","app_id":"studio"}}` |
| `disconnect_account` | `{}` | `{"account":{"id":"acct_1","email":"hello@studio.example","company":"Studio","state":"disconnected","app_id":"studio"}}` |

```
Access   = {"stamp":Stamp,"access":[Grant],"managed_ids":["perm_1"],"not_added":[{"email":"maya@bloom.example","code":"recipient_refused"}]}
Seen     = {"review_revision":7,"shown_revision":7,"stamp":Stamp}
Snapshot = {"provenance":"outside_text","stamp":Stamp,"title":"Spring launch proposal","markdown":"# Spring launch proposal","body_sha256":"...","structure_sha256":"...","complete":true}
File     = {"file_id":"g_1","link":"https://docs.google.com/document/d/g_1/edit","access":Access,"snapshot":Snapshot}
Posted   = {"id":"draft_1","thread_id":"comment_1","google_id":"reply_1"}
```

A snapshot body hash is SHA-256 of the UTF-8 Markdown export with LF, captured consistently with the stamp. The Google file name is set on creation and stays fixed. Replace image data in the Markdown export with its lowercase SHA-256 hash before hashing, measuring or storing the Markdown. The structure hash is SHA-256 over UTF-8 canonical JSON of the `documents.get` structure with `includeTabsContent=true`, including body, headers, footers, footnotes, lists, styles and inline objects. Sort object keys recursively, preserve array order and omit IDs Google may rotate. `baseline_sha256` identifies that last-send snapshot. The send payload is UTF-8 JSON `{"before":{"title":"…","html":"…"},"after":{"title":"…","html":"…"}}`; both HTML strings are journal-generated sanitized renderings. Refuse HTML that loads remote resources. Images must be embedded. The helper applies only the pinned publication plan derived from those renderings, explicit Doc structure and the guarded current snapshot. Create files privately and capture the baseline before granting access. Return the actual grants. Creation sets `writersCanShare=false`. Link grants have discovery disabled. Apply access by listing first and changing only Matron-managed grants or the explicit anyone grant. Existing out-of-band grants stay visible and protected from ordinary access changes. An explicit grant with an unmanaged conflicting permission fails with `access_removed`. Stop removes Matron-added grants and direct anyone access, leaves the Google file and out-of-band recipients, and reports unique remaining external people. If group/domain/inherited access remains, show “Other access set in Google is still on”. A verified deleted file can be stopped on the explicit stop tap. Only that successful stop result has `Access.stamp:null`. It also has `access:[]`, `managed_ids:[]`, `not_added:[]`, and `external_people:0`.

### Frozen HTML

Create and new copy send this UTF-8 HTML directly. Send uses the same representation for both `before.html` and `after.html`.

- Block elements are `p`, `h1`–`h6`, `ul`, `ol`, `li`, `blockquote`, `pre > code`, `hr`, `table`, `thead`, `tbody`, `tr`, `th`, and `td`. List items can contain paragraphs, nested lists, code blocks and quotes. A quote can contain any block. An ordered list has `start` only when it starts at a number other than 1. Table cells may have `align` set to `left`, `center`, or `right`.
- Inline elements are `strong`, `em`, `del`, `code`, `a`, `br`, and `img`. A link has only `href` with an HTTP, HTTPS, or mailto destination. Any other link renders as its label.
- Task list text starts with `☐ ` or `☑ `. Footnote syntax such as `[^1]` stays literal, and raw HTML is escaped. The renderer adds no title or version line. The tags have no IDs, CSS classes, language classes or tooltips.
- A fenced `svg` drawing renders as `<p><img src="data:image/png;base64,…" alt="Drawing" width="40" height="20"></p>` with its actual integer pixel dimensions. It is the only content in its paragraph. The journal validates a single SVG root and uses Sharp to rasterize with bounded source size, pixels and time. The same SVG yields the same PNG bytes. External and local Markdown image links and drawings with scripts, external references, foreign objects, or unsupported SVG features return `unsupported_content` (“This draft has content Matron can’t copy safely.”).

**Send and preservation.** A complete seen receipt has equal review/shown revisions and a stamp matching the expected observation. The journal and helper each return `changed_since` when the receipt is incomplete or fresh feedback differs, including changed comments, replies, suggestions or body. Independently re-read in the helper immediately before writing. There is no override: show Review, record the newly seen batch, then require a fresh Send tap and operation ID.

Send uses one tested Docs batch with `requiredRevisionId`. Support inserting, deleting and changing paragraphs, headings and list items, and changing table cell text. Take edit positions only from the `SUGGESTIONS_INLINE` view. With open feedback, map blocks to current Docs UTF-16 ranges, apply minimal edits in descending index order, and keep unchanged styles and structures. Preserve open comments and suggestions with their original IDs, anchors, threads, replies and status. A full body rewrite in one guarded Docs batch is allowed when there are no open comments or suggestions. Return `unsafe_update` before writing for unsafe changes touching open feedback, more than one tab, or unsupported content. Check the resulting content and preserved feedback before confirming publication. Later arrivals are new feedback. If a Google write may have run and its result cannot be verified, reconcile without replaying it.

**Provider calls.** Try `documents.get` with `includeTabsContent=true`, `commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED`, and `suggestionsViewMode=SUGGESTIONS_INLINE` first for body, revision, comments and suggestions. Try Docs `batchUpdate` with `AddCommentReplyRequest` or `InsertCommentRequest` first for posting. Check these calls on a real app-created file. Use the corresponding Drive calls as the fallback. The helper chooses verified calls for each path and keeps the same wire shapes and separate reply operations.

**Replies and notes.** Each exact, owner-confirmed message is one `reply` op attributed to the connected Google account. For standalone replies, `after_op_id:null`, `expected` is the complete checked stamp and the thread must still be open. For a combined confirmation, run `send_version`, then one `reply` per displayed thread reply in order, then the optional note as its own `reply` with `thread_id:null` and the op ID as message ID. A note creates a top-level Google comment. `reply.args.expected` is null exactly when `after_op_id` is set and is a full stamp otherwise. For a dependent reply, the helper takes the expected stamp from its successful predecessor’s verified `snapshot.stamp` or `stamp`. Re-read before each post and stop the chain on any unexpected change. After each confirmed post, return the observation advanced by that post only. If a separate change raced the post, report partial with the confirmed `posted` and `stamp:null`; the user can review and expressly send any confirmed unsent messages. As with `set_access`, any pre-write observation mismatch returns `changed_since`.

**Agree order and recovery.** Require a complete seen receipt and the exact last-sent body and structure hashes. More than one tab returns `unsafe_update`. Pending suggestions block agreement. New suggestions return `changed_since`. An already seen pending suggestion returns `suggestions_pending` (“Accept or reject the suggestions in Google Docs first.”). The journal saves the verified PDF and marks the file agreed in one transaction. Run these steps under one claimed op.

| Step | Google calls and retry |
|---|---|
| 1. Check before changing access | Read the document, Markdown export, feedback and grants. Require the seen body, structure, feedback and access. |
| 2. Viewer access, if checked | List permissions. Persist original roles and intended changes for each changeable direct client/link grant shown in the confirmation. Set applicable commenter/writer grants to reader serially. Owners and unchangeable inherited grants stay visible and outside the change list. On retry, read first and retry only a provably unapplied change. On conflict or failure enter rollback. |
| 3. Check, export, check | Read again. Require the same body, structure and feedback and only the recorded access changes. With the box unticked, require unchanged access. Export with Drive `files.export` for `application/pdf`, hash the exact bytes with SHA-256, then read again. Require the same Docs revision before and after the export, including with the box unticked. Discard the export and roll back on a mismatch. Persist verified bytes, byte count and content revision before posting the result. Resume with a fresh check when no artifact is stored. With a verified artifact stored, retry the same result only. Return `view_only_complete:true` on success, including when unchecked. |
| Rollback | Restore each original role only where the grant still matches the helper-applied reader grant. Read before retrying and keep the claim while restoration is uncertain. Report a clean rollback as failed with null data. If restoration is known incomplete, return partial with actual access, `pdf:null`, `view_only_complete:false` and the applicable error. The file remains active. |

**OAuth.** Connect reports `{"op_id":"op_1","claim_id":"claim_1","state":"awaiting_oauth","data":{"authorize_url":"https://accounts.google.com/...","expires_at":601000},"error":null}`; the journal keeps the claim. The helper issues one-use state and PKCE bound to owner, op and company app, expiring in ten minutes. The signed-in same-owner callback sends `{"oauth_callback":{"op_id":"op_1","owner_id":"owner_1","state":"opaque","code":"opaque"}}` over the socket and receives `{"accepted":true}`. Accept only the registered callback path. Keep codes out of storage, logs and redirects. The callback page shows company and journal context, suppresses referrers and loads no third-party content. Use the configured company app selected by `app_id`. Request exactly `drive.file`. Verify the Drive identity against the configured company, refuse personal Gmail, and require the same principal on reconnect. Disconnect revokes and drops tokens without changing file access. Expiry returns `sign_in_expired`.

**Terminal results and retries.**

```json
{"op_id":"op_1","claim_id":"claim_1","state":"reconciling","data":{"published":true,"snapshot":null},"error":{"code":"outcome_unknown","retry_after_ms":null,"email":null}}
```

A result with missing verification uses `state:"reconciling"` with the same shape, `error.code:"outcome_unknown"`, and keeps journal state claimed. The helper can then submit the verified outcome under the same claim. Reserve one claimed write per file, one per Matron document for creation, and one per account for connect/disconnect. Stop and disconnect can run past a parked operation. Other writes stay blocked in the affected slot until reconciliation or explicit owner resolution. In the example, content is confirmed and the snapshot is pending. Terminal states are `succeeded|partial|failed`. Success has null error. Failure before side effects has null data. Partial data reports only confirmed stages and actual access where known; unavailable members are null. `published` is null if the write itself is uncertain, false if confirmed absent, true if content publication is confirmed; a new journal baseline requires a complete snapshot. Error codes: `outside_sharing_blocked, sign_in_expired, wrong_company, file_deleted, access_removed, recipient_refused, changed_since, busy, offline, rate_limited, too_large, unsupported_content, unsafe_update, suggestions_pending, feedback_too_large, dependency_failed, outcome_unknown, failed`. Map provider 404 with indistinguishable loss of access to `access_removed`; report `file_deleted` only with evidence. Error strings from Google never pass through.

The owner can end a reconciling operation through journal `POST /google/ops/:id/resolve` with `{"request_id":"req_2","outcome":"went_through"}` or `"did_not"`. The journal records partial for `went_through` or failed for `did_not`, both with null data and `outcome_unknown`. It never replays the operation and requires a fresh complete review before the next send. For `create_and_share` and `new_copy` the only outcome is `"start_again"`: the operation is recorded as failed, the document is free again, and the next tap creates a new file. Other outcomes return 400 for those kinds, and `start_again` returns 400 for the rest. If the helper later finds the first file by its op ID, it keeps the file private and lists it under `unused_files`. A create whose file ID is known but whose invites are uncertain is no unknown create: the helper reads the access list and returns partial. The helper gets the ordinary wake-up and reads the terminal envelope with `resolved_by:"owner"`, then drops the claim. A late helper result gets 409.

Persist claim, operation-to-file ID and stage checkpoints. Tag new files with the op ID in appProperties for recovery. On lost create response, find the file or park the claim; delayed search cannot justify another create. List before inviting and skip satisfied grants. A partial invite keeps the file and reports refused addresses. For posts, persist attempt and confirmed Google ID. Reconcile a lost response by thread, author, exact text and attempt window; ambiguous results stay parked. Retry result delivery verbatim. Delete the helper’s PDF and frozen content once the journal answers 204. Resume claims from verified stages. For safe reads and provably unapplied calls retry transport, 429 and transient 5xx at 1, 4 and 16 seconds with jitter, honoring Retry-After up to 60 seconds. Then report retryable failure or unknown. Re-wake an unclaimed op on the same schedule until expiry. A guarded mismatch requires a new tap.

**Daily caps and input limits.** Apply rolling 24-hour caps both per owner and per account: 20 new files, 100 new address invites, 20 new direct link grants, 50 sends, and 100 replies and notes combined. Count only addresses without existing grants against the invite cap, regardless of notification. Stop, access removal, disconnect and reads never count. Reserve by op ID before the relevant call. A call that may have reached Google counts until reconciled. Release reservations for calls known never to have reached Google. Replays never charge twice. Allow 20 named invite addresses per file, 2 MiB per frozen payload and 10 MiB per PDF. Outgoing invite messages, replies and notes are limited to 2,048 UTF-8 bytes. The journal checks at preview and at the tap. Refuse a literal `@` or `+` immediately followed by an email address in any outgoing message with `unsupported_content`, since Google may notify that address.

**Assumptions to verify on an app-created file with only `drive.file`.** Post a reply and check thread, words and account attribution. Read a client’s pending suggestions and compare IDs/spans to Google’s UI. Export and verify an exact-version PDF. Downgrade and restore named and link grants, checking effective access from a client account. Gate each path on its check.

The helper accepts only registered files created by this app and the recorded owner/account. Execute only claimed writes. Use the tested Google calls for that intent, serial permission changes and the configured OAuth app. Reject arbitrary Google IDs, destinations, credentials or scopes.

### Read-only socket messages

`{"read":"accounts","owner_id":"owner_1"}` uses the read envelope below, with this `data`:

```json
{"apps":[{"id":"studio","company":"Studio"}],"accounts":[{"id":"acct_1","email":"hello@studio.example","company":"Studio","state":"connected","app_id":"studio"}],"unused_files":[{"file_id":"g_9","link":"https://docs.google.com/document/d/g_9/edit","op_id":"op_9"}]}
```

`unused_files` lists files from creates the owner gave up on. The helper keeps them private and invites nobody. The journal returns `apps`, `accounts` and the unused files’ links on owner `GET /google/accounts`, omitting disconnected accounts, and accepts `app_id` on owner `POST /google/accounts/connect`. The app ID may be omitted only when one app is configured.

```json
{"read":"status","owner_id":"owner_1","account_id":"acct_1","file_id":"g_1"}
{"read":"feedback","owner_id":"owner_1","account_id":"acct_1","file_id":"g_1"}
```

One JSON object per line. Helper checks owner/account/file mapping before reading. Responses use `{"ok":true,"data":Data,"error":null}` or `{"ok":false,"data":null,"error":{"code":"offline","retry_after_ms":null,"email":null}}`. Read status data is `{"exists":true,"stamp":Stamp,"access":[Grant],"comment_count":2,"suggestion_count":0,"suggestions":"available"}`. `comment_count` counts open, undeleted comment threads. Resolved or deleted threads and replies do not count. Use `exists:false,stamp:null,access:[],comment_count:0,suggestion_count:null,suggestions:"unavailable"` for known deletion. `suggestions` is `available|unavailable`; unavailable count is null. Return unknown or incomplete reads as an error where their completeness is required.

Feedback data is `{"snapshot":Snapshot,"access":[Grant],"suggestions":"available","points":[Point]}`. Read a complete Markdown, access, comment/reply and suggestion snapshot by rechecking observations around the reads. Retry a changing snapshot once, then return `changed_since`. Status supplies counts and observation tags; only complete feedback can support a seen receipt. Cap feedback at 500 combined comments/replies/suggestions, 8 KiB per point as UTF-8 JSON, 2 MiB UTF-8 total outside text including Markdown, and the socket’s 8 MiB JSON budget. On any overflow return `feedback_too_large` with null data. Keep prior review marked incomplete and show “There’s too much feedback to show here. Open the Google Doc to read it.” Block send/agree until a complete batch can be shown. Apply the same point limits after the journal derives edits. Mark every Markdown export, comment, reply, suggestion and derived edit as `provenance:"outside_text"`. Author labels, passages and words are literal text. Receiving them never runs an action or starts an agent turn. A new complete batch may refresh the strip and its single For you notice.

```
Point = {"provenance":"outside_text","kind":"comment","google_id":"comment_1","thread_id":"comment_1","parent_id":null,"author_label":"Maya","origin":"client","quote":"Launch · Photos + social posts","text":"Can the medium package include the window posters?","old_text":null,"new_text":null,"occurred_at":1000,"modified_at":1000,"state":"open","deleted":false,"google_url":null}
```

Replies have `parent_id` equal to the originating comment and their own ID. Resolved comments report `state:"resolved"`. Suggestions use `kind:"suggestion"`, null thread/parent, `state:"open"`, and old/new text or null for unsupported formatting. Only return a provider deep link verified for that exact file, otherwise null. Markdown-derived edits are journal work. Owner-authored points and known helper writes must be distinguishable from client feedback; use `origin:"unknown"` if attribution is unavailable.

## Assumptions to test first

| First real-file checks under a real Workspace app and only `drive.file` | Release rule if the check fails |
|---|---|
| **Preservation comes first.** On disposable files verify guarded rewrite without open feedback and targeted Docs batches before, inside and across a commented or suggested span. Inspect original thread IDs, anchors, replies, resolved state and pending suggestions in Google. | Where touching a span, layout or structure loses or moves feedback, allow only verified disjoint edits. Any unproven change uses the explicit new-copy flow. |
| **Assumption — replies.** With only `drive.file`, reply to a client’s thread on an app-created file and post an optional note. Confirm exact text, connected-account attribution, thread identity, and read-back ID after a simulated lost response. | Disable the affected outward message action and offer **Open in Google Docs**. Keep draft text private. |
| **Assumption — reading suggestions.** With only `drive.file`, list a Commenter’s pending additions and deletions. Compare inline and accepted-only reads, offsets and IDs to Google’s UI and Markdown export. | If pending changes cannot be identified, show “Check suggestions in Google Docs” and block unsafe same-link sends. |
| Concurrent edit, immediately before the guarded write and during PDF export; comment or access change between checks; verify reply/comment thread identity; lost content and reply acknowledgments. | Require guarded body writes, stable bracketed PDF checks and conservative unknown-result recovery. If verification or a safe write guard fails, disable the affected same-link operation; never assert exact agreement or send success on ambiguity. |
| HTML conversion with embedded PNG, headings, lists, tables, styling and near-48-KiB Markdown. Check stable export baseline, images and diff mapping. | Use a validated PNG embed path with no public asset upload. Block affected content if it cannot be faithfully converted. For lossy source mapping allow quoted review only, no direct Use it. |
| Recipient with no Google account, external-sharing restriction, notification on/off, Anyone link with no discovery, writer inability to reshare, stop preserving out-of-band grants. | Show the distinct invite and policy failures, retain the private file and never substitute public access. Disable any access mode whose boundaries the app cannot enforce. |
| appProperties search delay, lost create response, expired/revoked token, reconnect identity and company refusal. | Keep unknown creates parked for reconciliation, require same-principal reconnection, and keep real launch off if tenant binding or token revocation fails. |
| **Assumption — PDF export.** With only `drive.file`, export and hash a PDF of an app-created Doc. Check rendered content against the exact sent version. Race a client edit through the export with the checkbox off and confirm the PDF is discarded. | Disable Mark as agreed if a verified export is unavailable. |
| **Assumption — viewer changes.** With only `drive.file`, change invited commenters/writers and direct link grants to viewers. Confirm effective access in client sessions, owner ownership, behavior of inherited grants, and restoration of every changed role after a client edit. | Disable the checked agreement path if downgrade or rollback cannot be verified. Offer agreement with the checkbox off only when exact export works. |

