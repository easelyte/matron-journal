// Every HTTP route the journal serves, by hand (spec: integration
// identities §4.1 "Test", §5.5 "Fixture test over every agent-readable
// route"). The journal has no route table to read, so this is the list the
// integration gate and the read tests work from, and
// integration-routes-drift.test.js keeps it equal to the routes the router
// actually matches: a route added to the router without a line here fails
// that test until someone classifies it.
//
// Each entry: method, path pattern (`:name` is one path segment, a trailing
// `*` is anything under that prefix) and a class:
//   gated        reached with a device token only (after authToken in
//                http.js). An integration token gets
//                403 integration_route_forbidden on it, or 404 when marked integrationNotFound.
//   pre-auth     answered before device auth, with its own credential or
//                none (sign-in, pairing, link codes, password reset,
//                two-factor sign-in, the GitHub callback, static files,
//                federation's signed paths, inbound sources, the security
//                event feed, the panic routes, the Alertmanager webhook,
//                well-known files). The integration gate never sees these.
//   allowlisted  the integration routes (§6). `planned: true` until they
//                exist: the drift check tolerates their absence.
// Flags:
//   returnsItemText  can return item, comment or event text to an agent;
//                    integration-routes-canary.test.js calls each one.
//   itemWrite        changes an existing item or its thread. An agent's
//                    call on an item an integration's feed still owns
//                    answers 404 and changes nothing (client-only writes
//                    answer 403 before looking up the item);
//                    integration-routes-canary.test.js calls each one.
//   note             why a route is classed or flagged as it is, where that
//                    is not obvious.

const gated = (method, path, extra = {}) => ({ method, path, class: 'gated', ...extra })
const preAuth = (method, path, extra = {}) => ({ method, path, class: 'pre-auth', ...extra })
const allowlisted = (method, path, extra = {}) => ({ method, path, class: 'allowlisted', ...extra })
const TEXT = { returnsItemText: true }
const WRITE = { ...TEXT, itemWrite: true }

export const ROUTES = [
  // ---- pre-auth --------------------------------------------------------
  // Static web app (static-http.js), mounted before Bearer auth.
  preAuth('GET', '/', { note: 'redirects to /app/' }),
  preAuth('GET', '/app'),
  preAuth('GET', '/app/*', { note: 'the web app; index.html for client routes' }),
  preAuth('GET', '/u/*', { note: 'web app fallback for tracker links; a JSON Accept falls through to GET /u/:user/:num' }),
  preAuth('GET', '/assets/*'),
  preAuth('GET', '/*', { note: 'any other file under the web directory' }),
  preAuth('HEAD', '/*'),
  // Well-known files and the contact page (well-known.js, federation-identity.js, contact-page.js).
  preAuth('GET', '/.well-known/apple-app-site-association'),
  preAuth('HEAD', '/.well-known/apple-app-site-association'),
  preAuth('GET', '/.well-known/assetlinks.json'),
  preAuth('HEAD', '/.well-known/assetlinks.json'),
  preAuth('GET', '/.well-known/matron-journal'),
  preAuth('HEAD', '/.well-known/matron-journal'),
  preAuth('GET', '/contact'),
  preAuth('HEAD', '/contact'),
  // Federation: signed envelopes, not device tokens (federation-inbound.js, federation-media.js).
  preAuth('POST', '/federation/v1'),
  preAuth('GET', '/federation/v1/media'),
  // Sign-in, two-factor sign-in, password reset, pairing and link codes.
  preAuth('POST', '/login'),
  preAuth('POST', '/login/2fa'),
  preAuth('POST', '/login/2fa/setup'),
  preAuth('POST', '/login/2fa/enable'),
  preAuth('GET', '/password/forgot'),
  preAuth('POST', '/password/forgot'),
  preAuth('POST', '/password/reset'),
  preAuth('POST', '/pair/start'),
  preAuth('POST', '/pair/claim'),
  preAuth('POST', '/link/claim'),
  preAuth('POST', '/link/poll'),
  preAuth('POST', '/link/preapprove', { note: 'loopback and a local key only' }),
  // GitHub's browser callback (github-http.js handleGithubCallback).
  preAuth('GET', '/github/callback'),
  preAuth('POST', '/github/callback/confirm'),
  preAuth('GET', '/google/callback', { note: 'secure callback cookie bound to the initiating device' }),
  // Own credentials, checked ahead of device auth.
  preAuth('POST', '/alerts/alertmanager', { note: 'its own secret in Authorization; an integration token there is a wrong secret (401)' }),
  preAuth('POST', '/inbound/mcp', { note: 'inbound source key' }),
  preAuth('POST', '/inbound/files'),
  preAuth('POST', '/inbound/replies'),
  preAuth('POST', '/inbound/reports'),
  preAuth('PUT', '/inbound/uploads/:secret'),
  preAuth('POST', '/inbound/uploads/:secret'),
  preAuth('GET', '/security-events', { note: 'the security feed token' }),
  preAuth('GET', '/panic', { note: 'the panic token' }),
  preAuth('POST', '/panic'),

  // ---- allowlisted (§6) --------------------------------------------------
  allowlisted('POST', '/integration/v1/messages'),
  allowlisted('POST', '/integration/v1/items'),
  allowlisted('POST', '/integration/v1/items/:id/comments'),
  allowlisted('POST', '/integration/v1/items/:id/close'),
  allowlisted('POST', '/integration/v1/items/:id/reopen'),
  allowlisted('GET', '/integration/v1/whoami'),

  // ---- gated: http.js ------------------------------------------------------
  gated('POST', '/panic/unlock', { note: 'a frozen device clears the lock: device auth' }),
  gated('GET', '/said/:citation'),
  gated('GET', '/me'),
  gated('GET', '/help'),
  gated('GET', '/snapshot', { ...TEXT, note: 'conversation snippets (omitted for agents)' }),
  gated('GET', '/metrics'),
  gated('GET', '/push/web/vapid-key'),
  gated('POST', '/push/web/register'),
  gated('POST', '/push/fcm/register'),
  gated('POST', '/push/register'),
  gated('POST', '/password'),
  gated('GET', '/devices'),
  gated('POST', '/devices/:id/revoke'),
  gated('POST', '/devices/:id/protected'),
  gated('POST', '/devices/:id/rename'),
  gated('POST', '/devices/:id/tag'),
  gated('GET', '/roster', { ...TEXT, note: 'conversation list (snippets omitted for agents)' }),
  gated('GET', '/agent-chat/pending'),
  gated('POST', '/agent-chat/answer'),
  gated('POST', '/agent-spawn/answer'),
  gated('GET', '/search', { ...TEXT, note: 'message search: event text' }),
  gated('GET', '/search/all', TEXT),
  gated('POST', '/pair/approve'),
  gated('POST', '/pair/preview'),
  gated('POST', '/link/start'),
  gated('POST', '/link/status'),
  gated('POST', '/link/approve'),
  gated('POST', '/link/deny'),
  gated('GET', '/convo/:id/messages', { ...TEXT, note: 'history: event text' }),
  gated('GET', '/convo/:id/requests', { note: 'Coordinator requests: client only' }),
  gated('GET', '/convo/:id/requests/:seq/answers', { note: 'Coordinator answers: client only' }),
  gated('POST', '/media'),
  gated('GET', '/media/:id'),
  gated('GET', '/media/:id/preview'),
  gated('GET', '/media/:id/transcript'),
  gated('POST', '/media/:id/transcript'),

  // ---- gated: items (items-http.js, item-handover-http.js) -----------------
  gated('GET', '/items', TEXT),
  gated('POST', '/items', { ...TEXT, note: 'echoes the created item' }),
  gated('GET', '/items/:id', TEXT),
  gated('PATCH', '/items/:id', WRITE),
  gated('POST', '/items/:id/comments', { ...WRITE, note: 'echoes the item; taps on mirrors answer with it too' }),
  gated('PATCH', '/items/:id/comments/:commentId', { ...WRITE, note: 'a voice note\'s transcript, from the origin bridge' }),
  gated('POST', '/items/:id/close', WRITE),
  gated('POST', '/items/:id/reopen', WRITE),
  gated('POST', '/items/:id/rank', WRITE),
  gated('POST', '/items/:id/suggestion', { itemWrite: true, note: 'owner clients only; returns state and labels' }),
  gated('POST', '/items/:id/handover', { ...WRITE, note: 'the offer' }),
  gated('POST', '/items/:id/handover/:handoverId', { ...WRITE, note: 'accept, decline, withdraw' }),

  // ---- gated: federation outbox (federation-http.js) -----------------------
  gated('GET', '/federation/outbox'),
  gated('POST', '/federation/outbox/resend'),
  gated('POST', '/federation/outbox/discard'),

  // ---- gated: sharing (sharing-http.js, federation-contacts-http.js) -------
  gated('GET', '/grants'),
  gated('GET', '/grants/:id'),
  gated('DELETE', '/grants/:id'),
  gated('POST', '/grants/:id/answer'),
  gated('GET', '/missions/:id/shares'),
  gated('POST', '/missions/:id/shares'),
  gated('PATCH', '/missions/:id/shares/:grant'),
  gated('DELETE', '/missions/:id/shares/:grant'),
  gated('GET', '/projects/:id/shares'),
  gated('POST', '/projects/:id/shares'),
  gated('PATCH', '/projects/:id/shares/:grant'),
  gated('DELETE', '/projects/:id/shares/:grant'),
  gated('GET', '/contacts'),
  gated('POST', '/contacts'),
  gated('GET', '/contacts/users'),
  gated('GET', '/contacts/:id'),
  gated('DELETE', '/contacts/:id'),
  gated('GET', '/contacts/:id/activity'),
  gated('POST', '/contacts/:id/answer'),
  gated('POST', '/contacts/:id/block'),
  gated('POST', '/contacts/:id/unblock'),
  gated('GET', '/contacts/invites'),
  gated('POST', '/contacts/invites'),
  gated('POST', '/contacts/invites/open'),
  gated('POST', '/contacts/invites/accept'),
  gated('DELETE', '/contacts/invites/:id'),
  gated('POST', '/contacts/invites/asks/:id/answer'),

  // ---- gated: person rooms and session shares (person-rooms-http.js) -------
  gated('GET', '/session-shares'),
  gated('POST', '/session-shares'),
  gated('DELETE', '/session-shares/:id'),
  gated('POST', '/session-shares/:id/answer'),
  gated('GET', '/person-rooms'),
  gated('GET', '/person-rooms/:id'),
  gated('DELETE', '/person-rooms/:id'),
  gated('POST', '/person-rooms/:id/answer'),

  // ---- gated: docs (docs-http.js) -----------------------------------------
  gated('GET', '/docs', { integrationNotFound: true }),
  gated('POST', '/docs', { integrationNotFound: true }),
  gated('GET', '/docs/deleted', { integrationNotFound: true }),
  gated('POST', '/docs/deleted/:id/restore', { integrationNotFound: true }),
  gated('GET', '/docs/:id/deletion', { integrationNotFound: true }),
  gated('GET', '/docs/:id', { integrationNotFound: true }),
  gated('PUT', '/docs/:id', { integrationNotFound: true }),
  gated('DELETE', '/docs/:id', { integrationNotFound: true }),
  gated('GET', '/docs/:id/versions', { integrationNotFound: true }),
  gated('GET', '/docs/:id/versions/:version', { integrationNotFound: true }),
  gated('POST', '/docs/:id/versions/:version/restore', { integrationNotFound: true }),
  gated('GET', '/conversations/:id/docs', { integrationNotFound: true }),
  gated('POST', '/conversations/:id/docs', { integrationNotFound: true }),
  gated('GET', '/conversations/:id/docs/:doc_id', { integrationNotFound: true }),
  gated('PUT', '/conversations/:id/docs/:doc_id', { integrationNotFound: true }),
  gated('POST', '/conversations/:id/docs/:doc_id/share-ask', { integrationNotFound: true }),
  // The bridge's ?check=1 discovery uses the same gated list path.
  gated('GET', '/conversations/:id/shared-docs', { integrationNotFound: true }),
  gated('GET', '/conversations/:id/shared-docs/:share', { integrationNotFound: true }),
  gated('PUT', '/conversations/:id/shared-docs/:share', { integrationNotFound: true }),

  // ---- gated: local document sharing (docs-share-http.js) -----------------
  gated('GET', '/docs/shared-with-me', { integrationNotFound: true }),
  gated('GET', '/docs/shared-with-me/:share', { integrationNotFound: true }),
  gated('PUT', '/docs/shared-with-me/:share', { integrationNotFound: true }),
  gated('POST', '/docs/shared-with-me/:share/threads', { integrationNotFound: true }),
  gated('PATCH', '/docs/shared-with-me/:share/threads/:thread', { integrationNotFound: true }),
  gated('POST', '/docs/shared-with-me/:share/threads/:thread/comments', { integrationNotFound: true }),
  gated('DELETE', '/docs/shared-with-me/:share/threads/:thread/comments/:comment', { integrationNotFound: true }),
  gated('GET', '/docs/share-cards', { integrationNotFound: true }),
  gated('GET', '/docs/share-cards/:card', { integrationNotFound: true }),
  gated('PATCH', '/docs/share-cards/:card', { integrationNotFound: true }),
  gated('POST', '/docs/:id/share', { integrationNotFound: true }),
  gated('PATCH', '/docs/:id/share/:share', { integrationNotFound: true }),
  gated('DELETE', '/docs/:id/share/:share', { integrationNotFound: true }),
  gated('GET', '/docs/:id/sharing', { integrationNotFound: true }),
  gated('POST', '/docs/:id/sharing/threads', { integrationNotFound: true }),
  gated('PATCH', '/docs/:id/sharing/threads/:thread', { integrationNotFound: true }),
  gated('POST', '/docs/:id/sharing/threads/:thread/comments', { integrationNotFound: true }),
  gated('DELETE', '/docs/:id/sharing/threads/:thread/comments/:comment', { integrationNotFound: true }),

  // ---- gated: Google Docs sharing (docs-google-http.js) --------------------
  gated('GET', '/google/accounts', { integrationNotFound: true }),
  gated('POST', '/google/accounts/connect', { integrationNotFound: true }),
  gated('DELETE', '/google/accounts/:id', { integrationNotFound: true }),
  gated('GET', '/google/ops/:id', { integrationNotFound: true }),
  gated('POST', '/google/ops/:id/resolve', { integrationNotFound: true }),
  gated('GET', '/docs/:id/google', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google', { integrationNotFound: true }),
  gated('DELETE', '/docs/:id/google', { integrationNotFound: true }),
  gated('PUT', '/docs/:id/google/access', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/copy', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/outward-preview', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/send', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/reply', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/agree', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/new-draft', { integrationNotFound: true }),
  gated('GET', '/docs/:id/google/history', { integrationNotFound: true }),
  gated('GET', '/docs/:id/google/history/:file_id/pdf', { integrationNotFound: true }),
  gated('GET', '/docs/google-feedback-cards', { integrationNotFound: true }),
  gated('GET', '/docs/:id/google/feedback', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/feedback/seen', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/feedback/:point/use', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/feedback/:point/leave', { integrationNotFound: true }),
  gated('POST', '/docs/:id/google/feedback/review', { integrationNotFound: true }),
  gated('PUT', '/docs/:id/google/drafts/:draft', { integrationNotFound: true }),
  gated('POST', '/conversations/:id/docs/:doc_id/google/share-ask', { integrationNotFound: true }),
  gated('GET', '/conversations/:id/docs/:doc_id/google/feedback', { integrationNotFound: true }),
  gated('POST', '/conversations/:id/docs/:doc_id/google/review/:review', { integrationNotFound: true }),

  // ---- gated: missions and milestones (missions-http.js) -------------------
  gated('GET', '/conversations/:id/missions'),
  gated('GET', '/milestones'),
  gated('POST', '/milestones'),
  gated('POST', '/missions/create'),
  gated('GET', '/missions'),
  gated('POST', '/missions'),
  gated('GET', '/missions/:id', TEXT),
  gated('GET', '/missions/:id/files', { ...TEXT, note: 'file names and captions' }),
  gated('PATCH', '/missions/:id', TEXT),
  gated('POST', '/missions/:id/join'),
  gated('POST', '/missions/:id/leave'),
  gated('POST', '/missions/:id/close', { ...TEXT, note: 'a 409 lists the open items\' titles' }),

  // ---- gated: projects (projects-http.js) ----------------------------------
  gated('GET', '/projects', { ...TEXT, note: 'card fields: waiting_on title' }),
  gated('POST', '/projects'),
  gated('GET', '/projects/:id', { ...TEXT, note: 'needs_you titles' }),
  gated('PATCH', '/projects/:id'),
  gated('POST', '/projects/:id/close'),
  gated('POST', '/projects/:id/merge'),
  gated('POST', '/projects/:id/missions'),
  gated('PATCH', '/projects/:id/missions/:mission'),
  gated('GET', '/projects/:id/feed', { ...TEXT, note: 'decisions: title and answer; files' }),
  gated('GET', '/projects/:id/suggestions', { ...TEXT, note: 'owner clients only; suggestion titles and snippets' }),

  // ---- gated: timeline (timeline-http.js) ----------------------------------
  gated('GET', '/timeline/weeks', TEXT),
  gated('GET', '/timeline/weeks/:week', TEXT),
  gated('GET', '/timeline/weeks/:week/projects', TEXT),
  gated('POST', '/timeline/weeks/:week/entries'),
  gated('GET', '/timeline/quiet', TEXT),
  gated('GET', '/timeline/long', TEXT),
  gated('GET', '/timeline/finished', TEXT),
  gated('GET', '/timeline/projects', TEXT),
  gated('GET', '/timeline/projects/:id', TEXT),
  gated('GET', '/timeline/projects/:id/history', TEXT),

  // ---- gated: memories, routines, briefings, unseen -----------------------
  gated('GET', '/memories'),
  gated('POST', '/memories/recall', { note: 'memories only (kinds: memory)' }),
  gated('GET', '/memories/:name'),
  gated('PUT', '/memories/:name'),
  gated('DELETE', '/memories/:name'),
  gated('GET', '/routines'),
  gated('POST', '/routines'),
  gated('GET', '/routines/:key'),
  gated('PATCH', '/routines/:key'),
  gated('DELETE', '/routines/:key'),
  gated('POST', '/routines/:key/run'),
  gated('GET', '/briefings'),
  gated('POST', '/briefings'),
  gated('GET', '/briefings/latest'),
  gated('POST', '/briefings/refresh'),
  gated('GET', '/unseen', { ...TEXT, note: 'item titles and the latest agent comment' }),
  gated('POST', '/unseen/flags'),

  // ---- gated: GitHub linking, lookup, summarise ---------------------------
  gated('POST', '/github/link'),
  gated('DELETE', '/github/link'),
  gated('POST', '/github/link/:id/poll'),
  gated('POST', '/github/refresh'),
  gated('GET', '/lookup', TEXT),
  gated('GET', '/u/:user/:num', { ...TEXT, note: 'with Accept: application/json; otherwise the web app' }),
  gated('POST', '/summarise', { note: 'summarises text the agent sends' }),

  // ---- gated: users and account (users-http.js, password-reset-http.js, two-factor-http.js, approval-keys-http.js)
  gated('GET', '/users'),
  gated('POST', '/users'),
  gated('PATCH', '/users/:id'),
  gated('POST', '/users/:id/password'),
  gated('PUT', '/users/:id/email'),
  gated('DELETE', '/users/:id/github-link'),
  gated('DELETE', '/users/:id/two-factor'),
  gated('POST', '/users/:id/link-code'),
  gated('GET', '/account/email'),
  gated('PUT', '/account/email'),
  gated('GET', '/2fa'),
  gated('POST', '/2fa/setup'),
  gated('POST', '/2fa/enable'),
  gated('POST', '/2fa/disable'),
  gated('POST', '/2fa/recovery-codes'),
  gated('PUT', '/2fa/policy'),
  gated('GET', '/approval-keys'),
  gated('POST', '/approval-keys'),
  gated('POST', '/approvals/nonce'),
  gated('POST', '/approval-keys/requests'),
  gated('POST', '/approval-keys/requests/:id/approve'),
  gated('POST', '/approval-keys/attach'),
  gated('POST', '/approval-keys/attach-requests/:id/approve'),
  gated('POST', '/approval-keys/:keyId/confirm'),
  gated('POST', '/approval-keys/:keyId/revoke'),

  // ---- gated: speech, coordinator, settings and the like -----------------
  gated('POST', '/tts'),
  gated('GET', '/tts/voices'),
  gated('GET', '/coordinator'),
  gated('PUT', '/coordinator'),
  gated('GET', '/notify'),
  gated('PUT', '/notify'),
  gated('GET', '/defaults'),
  gated('PUT', '/defaults'),
  gated('GET', '/devices/:id/defaults'),
  gated('PUT', '/devices/:id/defaults'),
  gated('PUT', '/devices/:id/avatar'),
  gated('GET', '/usage/history'),
  gated('GET', '/usage/tokens'),
  gated('GET', '/pins'),
  gated('PUT', '/pins'),
  gated('PUT', '/pins/:convoId'),
  gated('DELETE', '/pins/:convoId'),
  gated('POST', '/pins/:convoId/move'),
  gated('POST', '/pins/:convoId/dismiss'),
  gated('GET', '/labels'),
  gated('PUT', '/labels/:convoId'),
  gated('GET', '/archive'),
  gated('POST', '/archive'),
  gated('GET', '/unread-marks'),
  gated('POST', '/unread-marks'),
  gated('GET', '/settings'),
  gated('PATCH', '/settings'),
  gated('PUT', '/settings'),
  gated('GET', '/consent/pending'),
  gated('POST', '/consent/answer'),

  // ---- gated: managing integrations (integration-manage-http.js) ---------
  // Client tokens only; none returns item text.
  gated('GET', '/integrations'),
  gated('POST', '/integrations'),
  gated('GET', '/integrations/:id'),
  gated('PATCH', '/integrations/:id'),
  gated('DELETE', '/integrations/:id', { note: 'revoke' }),
  gated('POST', '/integrations/:id/rotate'),
  gated('POST', '/integrations/:id/confirm'),
  gated('POST', '/integrations/:id/remove'),
  gated('GET', '/integrations/:id/writes'),
  gated('GET', '/integrations/:id/admin-log'),

  // ---- gated: what each box is connected to (box-integrations.js) -------
  gated('GET', '/box-integrations', { note: 'apps only: any agent gets 403' }),
  gated('PUT', '/box-integrations/:id/services/:serviceId', { note: 'apps only: any agent gets 403' }),

  // ---- gated: people chats (people-chats-http.js) -------------------------
  // Client tokens only: an agent gets 403 on each.
  gated('GET', '/people-chats'),
  gated('POST', '/people-chats'),
  gated('GET', '/people-chats/:id'),
  gated('DELETE', '/people-chats/:id', { note: 'End chat' }),
  gated('POST', '/people-chats/:id/answer'),
  gated('POST', '/people-chats/:id/retry'),
  gated('PATCH', '/people-chats/:id/agent'),
  gated('POST', '/people-chats/:id/show'),
  gated('GET', '/people-chats/:id/docs'),
  gated('POST', '/people-chats/:id/docs'),
  gated('GET', '/people-chats/:id/docs/choices'),
  gated('POST', '/people-chats/:id/asks'),
  gated('POST', '/conversations/:convo/chat-posts'),
  gated('GET', '/conversations/:convo/chat'),
  gated('GET', '/conversations/:convo/chat/messages'),
  gated('GET', '/people-chats/:id/link'),
  gated('PUT', '/people-chats/:id/link'),
  gated('DELETE', '/people-chats/:id/link'),
  gated('PUT', '/people-chats/:id/work-chat'),
  gated('POST', '/people-chats/:id/work/:wid/show'),
  // An agent's, for the session in a work chat; a client gets 403.
  gated('GET', '/chat-work'),
  gated('POST', '/chat-work/:wid/answer'),

  // ---- gated: agent file transfers (transfers-http.js) --------------------
  gated('GET', '/transfers'),
  gated('POST', '/transfers'),
  gated('GET', '/transfers/:id'),
  gated('DELETE', '/transfers/:id'),
  gated('PUT', '/transfers/:id/chunks/:n'),
  gated('POST', '/transfers/:id/complete'),
  gated('GET', '/transfers/:id/content'),
  gated('POST', '/transfers/:id/received'),
  gated('POST', '/transfers/:id/failed'),
]

// Paths a route regex admits that no handler answers: the items regex
// takes an optional id after every sub-route, and only comments and
// handover use it. The drift check expects exactly these to be unlisted.
export const UNROUTED_REGEX_PATHS = [
  '/items/:p/close/:p',
  '/items/:p/reopen/:p',
  '/items/:p/rank/:p',
  '/items/:p/suggestion/:p',
]

// The WebSocket (/ws, ws.js). An integration token in hello is refused and
// the socket closed (J2). What reaches an agent over it that can carry
// item, comment or event text, and the one op by which an agent writes to
// an item (itemWrite):
export const WS_OPS = [
  { op: 'hello', returnsItemText: true, note: 'replays the journal after the cursor (eventsAfter / scopedEventsAfter)' },
  { op: 'journal (live)', returnsItemText: true, note: 'live frames: hub.broadcastJournal, one frame per agent fan-out' },
  { op: 'unseen nudge', returnsItemText: true, note: 'hub.sendToDevice from the unseen nudge to the Coordinator' },
  { op: 'publish', itemWrite: true, note: 'a queued_release cancel withdraws the user\'s item reply the card held (withdrawn-comments.js)' },
]
