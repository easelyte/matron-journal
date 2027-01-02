import { googleHeaders, isGooglePath, makeGoogleHttp } from './docs-google-http.js'
import { googleShareCovers } from './docs-google-schema.js'
import { matchDocsSharePath, makeDocsShareHandler } from './docs-share-http.js'
import { chatMessages } from './people-chat-agents.js'
import { handleChatSessionRoute, handleChatWorkRoute, handlePeopleChatsRoute } from './people-chats-http.js'
import { peopleChatCovers, decoratePeopleChats, peopleChatRowExtras, isPeopleChatAnySystem } from './people-chats.js'
import { peopleChatUnread } from './people-chat-unread.js'
import { makeAgentCommentLimiter } from './agent-comment-limiter.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { checkPassword, makeRateLimiter, makeKeyedQueue, authToken, clientIdleExpired, preparePasswordChange, applyPasswordChange, revokeOwnedDevice, keysRevokedWithDevice, signOutOwnedDevice, renameOwnedDevice, setOwnedDeviceTag, createAgent, createClientDevice, authorizeAgentWrite } from './auth.js'
import { fanDeviceName, snapshot, messagesBefore, messagesAround, messagesAroundIndexed, toEventShape, isClientOnlyEvent, MESSAGE_TYPES_SQL, byLastMessageThenId } from './journal.js'
import { insertBlob, getBlob, getKeptPreview, setApnsRegistration, setWebPushSubscription, clearWebPushSubscription, setFcmRegistration, clearFcmRegistration, listDevices, userBlobBytes, isPrivateDevice, deviceStatuses, setDeviceProtected, deviceLocked, parsePlatform } from './db.js'
import { receiveBlob } from './media.js'
import { PREVIEW_CONTENT_TYPE, previewPath } from './media-preview.js'
import { readBlobTranscript, isTranscribableType, transcriptWaitS } from './blob-transcripts.js'
import { imageSizeFromFile } from './image-size.js'
import { buildMetrics } from './metrics.js'
import { listAwaiting } from './participants.js'
import { sanitizePeerText, PEER_NAME_CAP } from './peer-text.js'
import { indexableBody } from './search.js'
import { createSearchReader } from './search-reader.js'
import { visibilityEpoch } from './visibility-epoch.js'
import { searchAll } from './search-all.js'
import { canReadConvo, canReadBlob } from './visibility.js'
import { parseCitation, verifySaid } from './said.js'
import { serveHelp } from './help.js'
import { wakeIfOffline, isWakeableAgent, nameClashesForWake } from './wake.js'
import { handleItemsRoute } from './items-http.js'
import { restampConsentItems } from './consent-subject.js'
import { handleMissionsRoute } from './missions-http.js'
import { handleDocsRoute } from './docs-http.js'
import { ORIGIN_SIEVE } from './missions.js'
import { handleSharingRoute } from './sharing-http.js'
import { handleFederationRoute } from './federation-http.js'
import { handlePersonRoomRoute } from './person-rooms-http.js'
import { sessionsSharedWith } from './person-rooms.js'
import { remoteSessionsFor } from './federation-rooms.js'
import { handleProjectsRoute } from './projects-http.js'
import { handleTimelineRoute } from './timeline-http.js'
import { handleGithubRoute, handleGithubCallback } from './github-http.js'
import { handleLookupRoute } from './lookup-http.js'
import { handleUsersRoute } from './users-http.js'
import { handlePasswordResetRoute, handleAccountEmailRoute } from './password-reset-http.js'
import { handleTwoFactorLogin, handleTwoFactorRoute, twoFactorRequiredNow } from './two-factor-http.js'
import { handleApprovalKeysRoute, announceKey, confirmPasswordAndTotp, callerSignedIn, announceRestamped as announceRestampedItems } from './approval-keys-http.js'
import { guardedAccountAction, hasActiveKey, refuse, boundedSubject } from './approval-keys.js'
import { isTwoFactorEnabled, makeTwoFactorTickets } from './two-factor.js'
import { PLAIN_BOX } from './token-box.js'
import { githubAccountView } from './github-accounts.js'
import { handleCoordinatorRoute } from './coordinator-http.js'
import { handleNotifyRoute } from './notify-http.js'
import { handleDefaultsRoute } from './defaults-http.js'
import { handleBoxDefaultsRoute } from './box-defaults-http.js'
import { handleBoxIntegrationsRoute } from './box-integrations.js'
import { handleBoxIntegrationSettingsRoute } from './box-integration-settings.js'
import { handleBoxAvatarRoute } from './box-avatar-http.js'
import { handleUsageHistoryRoute } from './usage-history-http.js'
import { boxDefaultsByDevice } from './box-defaults.js'
import { handlePinsRoute } from './pins-http.js'
import { handleLabelsRoute } from './labels-http.js'
import { labelChanges, labelVersion } from './labels.js'
import { handleArchiveRoute } from './archive-http.js'
import { handleUnreadMarksRoute } from './unread-marks-http.js'
import { listPins, pinLabels } from './pins.js'
import { noteClientZone } from './settings.js'
import { handleSettingsRoute } from './settings-http.js'
import { handleMemoriesRoute } from './memories-http.js'
import { handleBriefingsRoute } from './briefings-http.js'
import { handleRoutinesRoute } from './routines-http.js'
import { handleSeenRoute } from './seen-http.js'
import { handleConsentRoute } from './consent-http.js'
import { handleTransferRoute } from './transfers-http.js'
import { handleTtsRoute } from './tts-http.js'
import { answerChatAsk, answerSpawnAsk } from './consent-answer.js'
import { coordinatorFor } from './coordinator.js'
import { coordinatorAnswers, coordinatorRequests, REQUEST_PAGE_MAX } from './coordinator-requests.js'
import { json, jsonText, readBody, AFTER_BODY, RECHECK, recheckCaller } from './http-body.js'
import { parsePushKey } from './push-box.js'
import { convoStatuses } from './convo-status.js'
import { makeAlertsHandler } from './alerts-http.js'
import { makeInboundHandler } from './inbound-http.js'
import { isInboundFileBlob } from './inbound-files.js'
import { isInboundSystem } from './inbound.js'
import { isIntegrationSystem } from './integrations.js'
import { makeIntegrationHandler, refuseIntegrationToken } from './integration-http.js'
import { handleIntegrationsManageRoute } from './integration-manage-http.js'
import { revokeAllIntegrations, deliverIntegrationFan } from './integration-manage.js'
import { readerOf, shapeEvents } from './integration-text.js'
import { handleSummariseRoute } from './summarise-http.js'
import { securityLogFor, withRequestScope, handleSecurityFeed, deviceTarget, keyTarget, requestSourceIp } from './security-log.js'
import { panicLock, lockedBody, refuseLockedClient, clientAuthDead, closeDeviceSockets } from './panic.js'
import { handlePanic, handlePanicUnlock } from './panic-lock.js'

// A device name on its way to a client: same sieve and cap the live consent
// card's `from_name` gets. NULL stays null rather than collapsing to '' —
// "this device is gone" and "this device is named the empty string" are
// different facts, and the apps render the id instead for the former.
const deviceName = (raw) => (raw == null ? null : sanitizePeerText(raw, PEER_NAME_CAP))

// User-facing device-name cap. Deliberately tighter than PEER_NAME_CAP (80,
// the sanitiser's bound for peer-written text): a device name is a chip
// label in the apps, and 40 chars is already more than a chip can show.
const DEVICE_NAME_MAX = 40

// A roster tag is ONE grapheme by contract — the letter beside the box name.
// Same control-char sieve names go through, then the first grapheme so a
// compound emoji survives whole. Nothing left over means "clear" (null).
// Two extra sieves guard the contract: a grapheme cluster is not one code
// point, so a Zalgo combining stack or a ZWJ chain can ride in as "one
// character" up to the sanitiser's 80-unit cap — 16 code points clears every
// real emoji sequence (family-of-4 with skin tones is 11, a subdivision flag
// is 7) and drops the rest. And a cluster made only of format/space
// characters (RLO, LRI, ZWSP, soft hyphen) is a non-null tag that renders as
// nothing — worse than null, because null is what tells clients to derive
// the automatic letter. Both sieve to null, the documented "clear" outcome.
const graphemes = new Intl.Segmenter()
const TAG_CODEPOINT_MAX = 16
const tagChar = (raw) => {
  const clean = deviceName(raw)
  if (!clean) return null
  let first = null
  for (const g of graphemes.segment(clean)) { first = g.segment; break }
  if (!first || [...first].length > TAG_CODEPOINT_MAX) return null
  // Visibility test only — the ZWJ inside a legitimate 👩‍💻 stays in the
  // returned value; a cluster that strips to nothing is invisible.
  if (!first.replace(/[\p{Cf}\p{Cc}\p{Zs}]/gu, '')) return null
  return first
}

const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer /, '') || null

// Constant-time compare, same idiom as src/rendezvous.js's secretMatches:
// the length check leaks only the key's length, which is public (always 64
// hex chars minted by ensurePreapproveKey).
function preapproveKeyMatches(expected, given) {
  const a = Buffer.from(String(expected))
  const b = Buffer.from(String(given))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// For a reject that fires BEFORE anything has ever read the request body
// (rate-limited /login, unauthenticated everything-else) — the body (if
// any) is sitting there unconsumed. Draining it with `req.resume()` would
// work but reads an attacker-controlled, potentially unbounded body to
// completion before the socket could be reused (no size cap applies pre-auth
// here, unlike readBody's own 413 path). Simpler and safer: send the
// response, then destroy the connection once it's flushed — this also
// avoids leaving unread bytes on a keep-alive socket to desync the next
// request's parse, same concern as readBody's existing 413 handling below.
const rejectEarly = (req, res, status, obj) => {
  res.on('finish', () => req.destroy())
  // Never cacheable: a rejection (401, 429 and the rest) describes a moment,
  // not the resource, and a stored copy would be served back after the
  // credential or throttle window has changed.
  res.setHeader('Cache-Control', 'private, no-store')
  // The connection goes with the answer (above): say so, or a keep-alive
  // client puts it back in its pool and may send its next request down it
  // just as it closes, and that request fails with a reset.
  res.setHeader('Connection', 'close')
  return json(res, status, obj)
}

export function makeHttpHandler({ db, searchReader = null, listReader = null, rateLimiter, loginGuard, twoFactorLimiter, tickets, mediaDir, mediaMaxBytes, mediaUserQuotaBytes = Infinity, transferMaxBytes, transferUserQuotaBytes, transferMaxAwaitingPerSender, transferChunkBytes, hub, pushPipeline, webPushClient, fcmClient, dbPath, pairs, links, preapproveKey, broker, spawnStartTimeoutMs = 30000, spawnWakeWaitMs = 0, waker = null, consentDailyCap = null, consentTransferDailyCap = null, consentRoutineCap = null, ownSessionChats = false, ownSessionChatsRelayed = false, ownBoxSpawns = false, ownSessionChatDailyCap = null, verifier = null, itemTranscription = null, agentCommentLimiter = makeAgentCommentLimiter(), blobTranscripts = null, mediaPreviews = null, github = null, handleWellKnown = () => false, handleFederation = async () => false, federationOutbox = null, federationContacts = null, federationGrants = null, federationContribute = null, federationMedia = null, handleStatic = async () => false, tokenBox = null, sessionControlTimeoutMs = 30000, alertWebhook = null, routineFirer = null, semantic = { store: null, embedder: null }, summariser = null, mailer = null, resetLimiter = null, tts = null, journalHost = null, webOrigins = [], clientIdleMs, clientIdleClock = Date.now, securityLog = securityLogFor(db), securityFeed = null, panic = null, consentCardHoldMs = 0, docShare = false, docEdit = false, docShareNotices = null, docShareRelay = null, docShareAsks = null, googleShare = null, shareOrigins = [journalHost, ...webOrigins].filter(Boolean) }) {
  const googleHttp = makeGoogleHttp(db, googleShare, shareOrigins, () => ({ now: clientIdleClock(), clientIdleMs }), docShare && docEdit)
  const handleDocsShare = makeDocsShareHandler({ db, hub, pushPipeline, relay: docShareRelay }, docShare, shareOrigins, docShare && docEdit)
  searchReader ??= createSearchReader({ db, dbPath })
  listReader ??= createSearchReader({ db, dbPath, label: 'list read' })
  // A search waits (on another process, src/search-reader.js, or on the
  // embedder) while this one goes on taking writes, so who may read what is
  // checked again before its answer is sent. Taken before the search, called
  // after every wait: the caller must still be signed in, and for an agent no
  // device may have become private or stopped being it, and no conversation
  // moved to or from a private one. The results carry more than their own
  // conversation's visibility (a mission's number, an item's origin), so a
  // change means asking again, not picking through them.
  const searchGate = (req, who) => {
    if (who.kind !== 'agent') return () => recheckCaller(req)
    // Which devices are private, in any account (visibility-epoch.js says why),
    // and the count of changes, which also sees one that was undone.
    const ids = db.prepare('SELECT DISTINCT id FROM private_devices ORDER BY id').pluck()
    const now = () => `${visibilityEpoch(db)}:${ids.all().join()}`
    const before = now()
    return () => {
      if (!db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=?').get(who.deviceId, who.userId)) {
        throw Object.assign(new Error('unauthenticated'), { statusCode: 401, body: { error: 'unauthenticated' } })
      }
      if (now() !== before) {
        throw Object.assign(new Error('visibility_changed'), { statusCode: 409, body: { error: 'visibility_changed' } })
      }
    }
  }
  // A search is dropped from the queue if its caller hangs up (or
  // already has). However it ends, a caller refused by `allowed` hears that.
  const searchFor = async (res, allowed, read) => {
    const gone = new AbortController()
    const onClose = () => gone.abort()
    if (res.destroyed) onClose()
    res.once('close', onClose)
    try {
      return await read(gone.signal)
    } finally {
      res.off('close', onClose)
      allowed()
    }
  }
  const searchMessagesFor = (res, who, allowed, kind, opts) =>
    searchFor(res, allowed, (signal) => searchReader[kind](who.userId, opts, { signal }))
  // A tracker list built in the other read process (listReader, see
  // src/search-reader.js READS), under the same gate as a search: the
  // journal takes writes while it waits, so who may read what is checked
  // again before the answer goes out. That includes how integration text
  // reaches the caller (its reader kind): the journal decides it here, the
  // read process uses it, and a caller whose kind changed meanwhile (a bridge
  // dropping the framing feature) asks again. Dropped from the queue if the
  // caller hangs up first. Every client of a user gets the same list, so its
  // device id is left out and requests from several can share one read.
  const readList = async (req, res, who, kind, opts) => {
    const allowed = searchGate(req, who)
    const readerKind = () => readerOf(db, who).kind
    const as = readerKind()
    const gone = new AbortController()
    const onClose = () => gone.abort()
    if (res.destroyed) onClose()
    res.once('close', onClose)
    try {
      return await listReader[kind](who.userId, { ...opts, who: { kind: who.kind, userId: who.userId, deviceId: as === 'client' ? null : who.deviceId }, as }, { signal: gone.signal })
    } finally {
      res.off('close', onClose)
      allowed()
      if (readerKind() !== as) throw Object.assign(new Error('visibility_changed'), { statusCode: 409, body: { error: 'visibility_changed' } })
    }
  }
  // Two-factor sign-in (src/two-factor-http.js). The server passes its own;
  // the defaults keep a bare handler (tests) working the same way.
  const twoFactorBox = tokenBox || PLAIN_BOX
  const signInTickets = tickets || makeTwoFactorTickets()
  const codeLimiter = twoFactorLimiter || makeRateLimiter({ max: 10 })
  const passwordChecks = makeKeyedQueue()
  // Consent items restamped reach the user's apps as an `updated` marker
  // (approval-keys-http.js announceRestamped).
  const announceRestamped = (who, ids) => announceRestampedItems({ db, hub, pushPipeline, waker }, who, ids)
  // A panic-locked account (src/panic.js): its sign-in, link and pair
  // routes answer 423 before any password or code is looked at. → the lock,
  // or null.
  const lockOf = (userId) => panicLock(db, userId)
  const refuseLocked = (res, lock) => json(res, 423, lockedBody(lock))
  // Forgot/reset password: their own per-IP budget, a few asks per quarter hour.
  const passwordResetLimiter = resetLimiter || makeRateLimiter({ max: 5, windowMs: 15 * 60000 })
  // Alertmanager webhook (src/alerts-http.js): built once so its in-flight
  // bound is per process. Off (declines every request) without config.
  const handleAlerts = makeAlertsHandler({
    db, hub, broker, waker, rateLimiter, wakeWaitMs: spawnWakeWaitMs, timeoutMs: sessionControlTimeoutMs,
    token: alertWebhook?.token ?? null, username: alertWebhook?.username ?? null,
  })
  const handleInbound = makeInboundHandler({ db, hub, pushPipeline, rateLimiter, mediaDir, mediaMaxBytes, mediaUserQuotaBytes, journalHost })
  // The integration routes and the gate in front of them
  // (src/integration-http.js): built once, so the per-minute limit is per
  // process.
  const handleIntegration = makeIntegrationHandler({ db, hub, pushPipeline })
  // Every request runs in its own scope (src/security-log.js), so a security
  // event recorded anywhere under it carries the caller's address.
  return (req, res) => withRequestScope(req, () => handle(req, res))
  async function handle(req, res) {
    let googleRoute = false
    let sharedDocsDiscovery = false
    try {
      const url = new URL(req.url, 'http://x')
      googleRoute = isGooglePath(url.pathname)
      if (googleRoute) {
        googleHeaders(res)
        if (url.pathname === '/google/callback') {
          if (!googleHttp) return rejectEarly(req, res, 404, { error: 'not_found' })
          return await googleHttp.callback(req, res, url, bearer(req))
        }
        if (!googleHttp && !bearer(req)) return rejectEarly(req, res, 404, { error: 'not_found' })
      }
      if (handleWellKnown(req, res, url)) return
      if (await handleFederation(req, res, url)) return
      if (await handleStatic(req, res, url)) return
      if (req.method === 'POST' && url.pathname === '/login') {
        // Behind the cloudflared tunnel, req.socket.remoteAddress is always 127.0.0.1
        // (the tunnel is the only route in, so this header is trustworthy here).
        // Fall back to remoteAddress for direct/local connections (e.g. tests).
        const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown'
        if (!rateLimiter.allow(ip)) return rejectEarly(req, res, 429, { error: 'rate_limited' })
        // `platform`: where the client says it is signing in from (db.js
        // parsePlatform). Optional; anything unknown is stored as none.
        const { username, password, device_name, platform } = await readBody(req)
        // Structural validation BEFORE the login guard and user lookup: a
        // missing/non-string/empty username or password can never be valid
        // credentials, so rejecting here leaks nothing about which users
        // exist (anti-enumeration preserved) and keeps garbage out of the
        // guard's per-username state. Without this, undefined fields reach
        // login() and throw deep inside it (argon2/SQLite bind) → a 500
        // from the generic catch — on an endpoint whose own auth is the
        // only guard. Note readBody has already consumed the body, so a
        // plain json() reject is right here (rejectEarly is for pre-body
        // rejects only); the per-IP rate limiter above has already counted
        // this request, matching the existing convention for malformed
        // bodies (readBody's own 400s are counted the same way).
        // device_name is optional (login() defaults it), but when present it
        // must be a string or null — a non-primitive would otherwise 500 in
        // issueDevice's INSERT bind, and even with valid credentials a 500
        // there is wrong. Numbers previously bound fine (200); rejecting
        // them too is a deliberate tightening to one canonical shape.
        if (typeof username !== 'string' || !username ||
            typeof password !== 'string' || !password ||
            (device_name != null && typeof device_name !== 'string')) {
          return json(res, 400, { error: 'bad_request' })
        }
        // A panic-locked account: 423 before the password is checked (so
        // the route is no password oracle) and before the lockout, which
        // it never counts toward.
        const lockedUser = db.prepare('SELECT id FROM users WHERE name=?').get(username)
        const lock = lockedUser && lockOf(lockedUser.id)
        if (lock) return refuseLocked(res, lock)
        const gate = loginGuard.check(username)
        if (!gate.allowed) {
          const retryAfter = Math.ceil(gate.retryAfterMs / 1000)
          res.setHeader('Retry-After', retryAfter)
          return json(res, 429, { error: 'locked_out', retry_after: retryAfter })
        }
        const u = await checkPassword(db, { username, password })
        if (!u) { loginGuard.fail(username); return json(res, 403, { error: 'bad_credentials' }) }
        const deviceName = device_name || 'unnamed'
        // Locked while the password was being checked: still no device.
        const lockNow = lockOf(u.userId)
        if (lockNow) return refuseLocked(res, lockNow)
        // Two-factor (src/two-factor-http.js): a right password alone buys a
        // short-lived ticket, not a token. The lockout is not reset yet —
        // only a right code clears it, so wrong codes keep counting. 401,
        // not 200, so an app that predates the code step shows a failed
        // sign-in rather than looking for a token that is not there.
        const enrolled = isTwoFactorEnabled(db, u.userId)
        if (enrolled || twoFactorRequiredNow(db, twoFactorBox, u.userId)) {
          const purpose = enrolled ? 'verify' : 'enrol'
          const t = signInTickets.issue({ userId: u.userId, username, deviceName, purpose, platform: parsePlatform(platform) })
          if (!t) return json(res, 429, { error: 'rate_limited' })
          return json(res, 401, {
            error: enrolled ? 'two_factor_required' : 'two_factor_enrolment_required',
            two_factor_ticket: t.ticket, expires_in: t.expiresIn,
          })
        }
        loginGuard.ok(username)
        const d = createClientDevice(db, u.userId, deviceName, platform)
        securityLog.record(u.userId, 'client_signin', { deviceId: d.deviceId, target: deviceTarget(d.deviceId), decidedBy: 'user' })
        return json(res, 200, { token: d.token, device_id: d.deviceId, user_id: u.userId })
      }
      if (await handleTwoFactorLogin({ db, tokenBox: twoFactorBox, tickets: signInTickets, twoFactorLimiter: codeLimiter, loginGuard, securityLog }, req, res, url, { rejectEarly })) return
      if (await handlePasswordResetRoute({ db, hub, pushPipeline, mailer, resetLimiter: passwordResetLimiter, loginGuard, signInTickets, securityLog }, req, res, url, { rejectEarly })) return
      if (req.method === 'POST' && url.pathname === '/pair/start') {
        // Unauthenticated by design: this grants nothing — the pair becomes
        // an agent only if an authenticated client approves the code, and
        // it binds to whichever user approves. Shares /login's per-IP
        // limiter instance (spec: same budget class) so the whole
        // unauthenticated surface sits under one throttle.
        const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown'
        if (!rateLimiter.allow(ip)) return rejectEarly(req, res, 429, { error: 'rate_limited' })
        await readBody(req) // no fields today; still drains/validates the body
        // The requester IP rides along on the pending pair so /pair/preview
        // can show the approval screen who is asking.
        const p = pairs.start({ requesterIp: ip })
        // Pending-map cap: same envelope as the limiter — a caller can't
        // tell which throttle it hit, and shouldn't need to.
        if (!p) return json(res, 429, { error: 'rate_limited' })
        return json(res, 200, { pair_code: p.pairCode, poll_token: p.pollToken, expires_in: p.expiresIn })
      }
      if (req.method === 'POST' && url.pathname === '/pair/claim') {
        // Deliberately not rate-limited: the box polls this every few
        // seconds for up to the TTL, and each miss costs one Map.get on a
        // 256-bit key — guessing poll_tokens is not a realistic attack.
        const { poll_token } = await readBody(req)
        if (typeof poll_token !== 'string' || !poll_token) return json(res, 400, { error: 'bad_request' })
        const c = pairs.claim(poll_token)
        if (c.status === 'not_found') return json(res, 404, { error: 'not_found' })
        if (c.status === 'pending') return json(res, 200, { status: 'pending' })
        // Approved before the account was panic-locked: no new box for it.
        // The pair is spent either way.
        const pairLock = lockOf(c.userId)
        if (pairLock) return refuseLocked(res, pairLock)
        // Mint at claim (spec): the devices row first exists HERE. The pair
        // is already deleted; if createAgent somehow threw, the box retries
        // with a fresh code and no orphan row exists either way.
        const d = createAgent(db, c.userId, c.agentName, c.tagChar)
        // The device that approved the pair decided; this request is the box's.
        securityLog.record(c.userId, 'bridge_paired', { deviceId: c.approvedBy, target: deviceTarget(d.deviceId), decidedBy: 'user' })
        return json(res, 200, { status: 'approved', token: d.token, device_id: d.deviceId })
      }
      if (req.method === 'POST' && url.pathname === '/link/claim') {
        // Unauthenticated by design: claiming grants nothing — the session
        // signs a device in only after the starter approves on its own
        // screen. Shares /login's per-IP limiter instance so the whole
        // unauthenticated surface sits under one throttle.
        const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown'
        if (!rateLimiter.allow(ip)) return rejectEarly(req, res, 429, { error: 'rate_limited' })
        const { link_code, device_name, platform } = await readBody(req)
        const name = typeof device_name === 'string' ? device_name.trim() : ''
        if (typeof link_code !== 'string' || !link_code || !name || name.length > 64) {
          return json(res, 400, { error: 'bad_request' })
        }
        // A code of a panic-locked account (a starter's, or a pre-approved
        // one): 423, and the code is left as it was.
        const linkLock = lockOf(links.ownerOf(link_code))
        if (linkLock) return refuseLocked(res, linkLock)
        const c = links.claim(link_code, { deviceName: name, requesterIp: ip, platform: parsePlatform(platform) })
        // conflict (already claimed) is distinguishable from 404: telling
        // the second claimant the code was used leaks nothing useful and
        // produces the right UI message. Unknown/expired stay merged.
        if (c.status === 'not_found') return json(res, 404, { error: 'not_found' })
        if (c.status === 'conflict') return json(res, 409, { error: 'conflict' })
        return json(res, 200, { status: 'claimed', claim_token: c.claimToken, expires_in: c.expiresIn })
      }
      if (req.method === 'POST' && url.pathname === '/link/poll') {
        // Deliberately not rate-limited: the claimant polls every few
        // seconds for up to the TTL, and each miss costs one bounded scan
        // keyed on a 256-bit token — same stance as /pair/claim.
        const { claim_token } = await readBody(req)
        if (typeof claim_token !== 'string' || !claim_token) return json(res, 400, { error: 'bad_request' })
        const p = links.poll(claim_token)
        if (p.status === 'not_found') return json(res, 404, { error: 'not_found' })
        if (p.status === 'pending') return json(res, 200, { status: 'pending' })
        if (p.status === 'denied') return json(res, 200, { status: 'denied' })
        // Mint at poll (spec §1): the devices row first exists HERE, and the
        // session is already deleted (one-shot). username rides along because
        // the apps store the typed username as UserSession.userID and a link
        // claimant never types one.
        const user = db.prepare('SELECT name FROM users WHERE id=?').get(p.userId)
        if (!user) return json(res, 404, { error: 'not_found' }) // user row gone mid-flow; claimant rescans
        // Claimed or approved before the account was panic-locked: no device.
        const pollLock = lockOf(p.userId)
        if (pollLock) return refuseLocked(res, pollLock)
        // A link a device approved dies with that device: once the starter is
        // revoked or signed out (one device, or every client at a reset or a
        // sign-out of others), its approved session mints nothing. Device ids
        // are never reused, so the id still names the same device.
        if (p.approvedBy != null && !db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='client'").get(p.approvedBy, p.userId)) {
          return json(res, 404, { error: 'not_found' })
        }
        const d = createClientDevice(db, p.userId, p.deviceName, p.platform)
        // Who approved it: the starter device's tap, or whoever minted a
        // pre-approved code (no device: the host, or a web admin's own).
        securityLog.record(p.userId, 'device_linked', { deviceId: p.approvedBy ?? null, target: deviceTarget(d.deviceId), decidedBy: p.decidedBy ?? null })
        return json(res, 200, { status: 'approved', token: d.token, device_id: d.deviceId, user_id: p.userId, username: user.name })
      }
      if (req.method === 'POST' && url.pathname === '/link/preapprove') {
        // Root-on-the-box only (spec §3): accepted ONLY from a loopback
        // socket with no proxy-forwarding header. External traffic always
        // arrives via the reverse proxy, which adds X-Forwarded-*, X-Real-IP,
        // or cf-connecting-ip through the tunnel — so a forwarded request can
        // never look local. To the outside world this endpoint does not
        // exist: everything rejected is a plain 404.
        //
        // That guard alone is defeated by a headerless reverse proxy (a
        // default-config nginx `proxy_pass` with no `proxy_set_header`
        // lines adds none of the above) — traffic proxied straight through
        // to a loopback-bound journal would then pass unnoticed (Bugbot
        // finding, PR #29). x-preapprove-key is the independent second
        // factor: a 64-hex-char secret auto-minted next to the DB
        // (src/preapprove-key.js) that never leaves the box except via a
        // local file read, so a headerless proxy still can't forge it.
        // Missing/wrong key gets the exact same 404 as the other guard
        // failures — indistinguishable from the outside.
        const remote = req.socket.remoteAddress
        const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
        const forwarded = Object.keys(req.headers).some((h) => h.startsWith('x-forwarded-')) ||
          req.headers.forwarded !== undefined || req.headers['cf-connecting-ip'] !== undefined ||
          req.headers['x-real-ip'] !== undefined
        const suppliedKey = req.headers['x-preapprove-key']
        const keyOk = typeof suppliedKey === 'string' && suppliedKey.length > 0 &&
          preapproveKeyMatches(preapproveKey, suppliedKey)
        if (!loopback || forwarded || !keyOk) return rejectEarly(req, res, 404, { error: 'not_found' })
        const { username, ttl_seconds } = await readBody(req)
        if (typeof username !== 'string' || !username) return json(res, 400, { error: 'bad_request' })
        // Optional hand-off TTL (spec §3): bounded here so the store clamp
        // is belt-and-braces, not the operator's error report.
        if (ttl_seconds !== undefined &&
            (!Number.isInteger(ttl_seconds) || ttl_seconds < 60 || ttl_seconds > 86400)) {
          return json(res, 400, { error: 'bad_request' })
        }
        const user = db.prepare('SELECT id FROM users WHERE name=?').get(username)
        if (!user) return json(res, 404, { error: 'not_found' })
        const l = links.startPreapproved(user.id, { ...(ttl_seconds !== undefined ? { ttlMs: ttl_seconds * 1000 } : {}), by: 'admin_cli' })
        // Pending-map cap: same envelope as the limiter — a caller can't
        // tell which throttle it hit, and shouldn't need to.
        if (!l) return json(res, 429, { error: 'rate_limited' })
        return json(res, 200, { link_code: l.linkCode, expires_in: l.expiresIn })
      }
      if (await handleGithubCallback({ db, github, tokenBox: tokenBox || undefined }, req, res, url)) return
      // Its own shared-secret Bearer, not a device token — so ahead of `who`.
      // Disabled, it declines and the request meets the chain below exactly
      // as an unknown path would.
      if (await handleAlerts(req, res, url, { rejectEarly })) return
      // Inbound sources (src/inbound-http.js): each source's own key, which
      // is not a device token either. With no source it declines.
      if (await handleInbound(req, res, url, { rejectEarly })) return
      // The security event feed: its own read-only Bearer token, bound to one
      // account, never a device token, so ahead of `who` too. Off, 404.
      if (handleSecurityFeed({ db, feed: securityFeed, json, rateLimiter }, req, res, url, { rejectEarly })) return
      // The panic lock (src/panic.js): its own Bearer token, bound to one
      // account, that can only lock it and read whether it is locked. Off, 404.
      if (await handlePanic({ db, hub, panic, json, rateLimiter, securityLog, signInTickets, mediaDir, pairs, links }, req, res, url, { rejectEarly })) return
      const shareRoute = matchDocsSharePath(url.pathname)
      if (shareRoute) {
        sharedDocsDiscovery = shareRoute.convoId !== undefined && shareRoute.list &&
          req.method === 'GET' && url.searchParams.get('check') === '1'
        shareRoute.check = sharedDocsDiscovery
        res.setHeader('Cache-Control', 'private, no-store')
        res.setHeader('Vary', 'Authorization')
      }
      const authAt = Date.now()
      const who = bearer(req) && authToken(db, bearer(req), { now: clientIdleClock(), clientIdleMs })
      if (!who) {
        // An integration's token, revoked or unknown: charged to the per-IP
        // limiter, and a revoked one is told so (src/integration-http.js).
        if (bearer(req) && refuseIntegrationToken({ db, rateLimiter }, req, res, bearer(req), { rejectEarly })) return
        return rejectEarly(req, res, 401, { error: 'unauthenticated' })
      }
      // The integration gate: an integration token goes to the integration
      // routes and never past this line, so no handler below ever sees one.
      if (who.kind === 'integration') return await handleIntegration(req, res, url, who, {
        rejectEarly, shareRoute: shareRoute || googleRoute,
      })
      const googleCovered = !!googleShare && googleShareCovers(db, who.userId)
      if (googleRoute && !googleCovered) return rejectEarly(req, res, 404, { error: 'not_found' })
      // A client token of a panic-locked account still working (a race, or
      // a device made by a path the lock missed): 423 on every route, and
      // the device is signed out. A frozen device (one with an approval key
      // attached) is not signed out: 423 with `unlock: true` on every route
      // but the two it clears the lock with. Agent tokens keep working: a
      // bridge needs its socket and routes to hear the clear.
      if (who.kind === 'client') {
        const unlockRoute = req.method === 'POST' && (url.pathname === '/approvals/nonce' || url.pathname === '/panic/unlock')
        // → the refusal's body, or null to let the request on.
        const refusal = () => {
          const lock = lockOf(who.userId)
          if (!lock) return null
          const frozen = refuseLockedClient({ db, hub, securityLog }, who.userId, who.deviceId, lock)
          return frozen && unlockRoute ? null : lockedBody(lock, frozen)
        }
        const locked = refusal()
        if (locked) return rejectEarly(req, res, 423, locked)
        // Locked while the body was on its way: refused the same way once it
        // has arrived, before the route acts on it (src/http-body.js).
        // A lock ended meanwhile (whether it began before this request was
        // authenticated or after), or an unlock replaced this device's
        // token: the token is one that existed at a lock, and no such
        // token outlives it. The replaced token first, so it is 401 under
        // a later lock too and never reaches the unlock route.
        const unauthenticated = () => Object.assign(new Error('unauthenticated'), { statusCode: 401, body: { error: 'unauthenticated' } })
        const auth = { userId: who.userId, deviceId: who.deviceId, token: bearer(req), at: authAt }
        req[AFTER_BODY] = () => {
          if (clientAuthDead(db, auth)) throw unauthenticated()
          const late = refusal()
          if (late) throw Object.assign(new Error('account_locked'), { statusCode: 423, body: late })
        }
        // And for a route that waits on something else before it writes
        // (a password hash, an upload, another server): the same, and the
        // device still signed in (src/http-body.js recheckCaller).
        req[RECHECK] = () => {
          if (!db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=?').get(who.deviceId, who.userId)) throw unauthenticated()
          req[AFTER_BODY]()
        }
        // A frozen device may ask for the unlock and change nothing else.
        if (!unlockRoute) who.tz = noteClientZone(db, hub, who.userId, req.headers['x-matron-time-zone'])
      }
      // The signed clear of the lock by a frozen device (src/panic-lock.js).
      if (await handlePanicUnlock({ db, hub, json, securityLog, journalHost }, req, res, url, who)) return
      // Managing integrations (src/integration-manage-http.js): client tokens only.
      if (await handleIntegrationsManageRoute({ db, hub, pushPipeline, securityLog, journalHost }, req, res, url, who)) return
      // The tracker's own surface (src/items-http.js) — mounted first so
      // its /items* paths never collide with the chain below, and inside the
      // outer try/catch so readBody's 400/413 map like every other route's.
      if (await handleItemsRoute({ db, hub, pushPipeline, docShare, docShareAsks, googleReview: googleCovered ? googleShare.review : undefined, waker, itemTranscription, agentCommentLimiter, broker, spawnStartTimeoutMs, spawnWakeWaitMs, mediaDir, federationContacts, federationGrants, federationContribute, journalHost, securityLog }, req, res, url, who)) return
      if (await handleFederationRoute({ db, outbox: federationOutbox }, req, res, url, who)) return
      // Ahead of the missions routes: /missions/:id/shares is its own surface.
      if (await handlePeopleChatsRoute({ db, hub, pushPipeline, waker, broker, spawnStartTimeoutMs, federationContacts, federationGrants }, req, res, url, who)) return
      if (await handleChatWorkRoute({ db, hub, pushPipeline, waker, broker, spawnStartTimeoutMs }, req, res, url, who)) return
      if (await handleChatSessionRoute({ db, hub, pushPipeline, waker, broker, spawnStartTimeoutMs }, req, res, url, who)) return
      if (await handleSharingRoute({ db, hub, pushPipeline, waker, broker, spawnStartTimeoutMs, spawnWakeWaitMs, federationContacts, federationGrants }, req, res, url, who)) return
      if (await handlePersonRoomRoute({ db, hub, pushPipeline, waker, broker, spawnStartTimeoutMs, spawnWakeWaitMs }, req, res, url, who)) return
      if (googleRoute) return await googleHttp.handle(req, res, url, who, rejectEarly)
      if (shareRoute) return await handleDocsShare(req, res, url, who, rejectEarly, shareRoute)
      if (await handleDocsRoute({ db, hub, docShare, docEdit, docShareAsks, googleShare }, req, res, url, who, { rejectEarly })) return
      if (await handleMissionsRoute({ db, hub, pushPipeline, waker, federationContribute, readList: (kind, opts) => readList(req, res, who, kind, opts) }, req, res, url, who)) return
      if (await handleProjectsRoute({ db, hub, readList: (kind, opts) => readList(req, res, who, kind, opts) }, req, res, url, who)) return
      if (await handleTimelineRoute({ db, readList: (kind, opts) => readList(req, res, who, kind, opts) }, req, res, url, who)) return
      if (await handleMemoriesRoute({ db, hub, semantic, searchGate, searchFor, searchReader }, req, res, url, who)) return
      if (await handleRoutinesRoute({ db, hub, routineFirer }, req, res, url, who)) return
      if (await handleBriefingsRoute({ db, hub, routineFirer }, req, res, url, who)) return
      if (await handleSeenRoute({ db, readList: (kind, opts) => readList(req, res, who, kind, opts) }, req, res, url, who)) return
      if (await handleGithubRoute({ db, github, rateLimiter, tokenBox: tokenBox || undefined }, req, res, url, who)) return
      if (handleLookupRoute({ db }, req, res, url, who)) return
      // Titles and rolling summaries for the bridges (src/summarise-http.js):
      // agent tokens only, null summariser = 503.
      if (await handleSummariseRoute({ db, summariser }, req, res, url, who, { rejectEarly })) return
      const said = url.pathname.match(/^\/said\/([^/]+)$/)
      if (req.method === 'GET' && said) {
        // Did the account's own user write this? (src/said.js) A guarded
        // agent's check of a `<convo>:<seq>` citation, from any box.
        let cited
        try {
          cited = parseCitation(decodeURIComponent(said[1]))
        } catch (e) {
          if (e instanceof URIError) return json(res, 400, { error: 'bad_request' })
          throw e
        }
        if (!cited) return json(res, 400, { error: 'bad_request' })
        const out = verifySaid(db, who, cited)
        if (out.status !== 200) return json(res, 404, { error: 'not_found' })
        console.log(`journal: said check convo=${cited.convoId} seq=${cited.seq} device=${who.deviceId} verified=${out.body.verified}${out.body.verified ? '' : ` reason=${out.body.reason}`}`)
        return json(res, 200, out.body)
      }
      if (await handleUsersRoute({ db, links, journalHost, securityLog }, req, res, url, who)) return
      if (await handleAccountEmailRoute({ db, mailer, loginGuard, passwordChecks }, req, res, url, who)) return
      if (await handleTwoFactorRoute({ db, hub, pushPipeline, tokenBox: twoFactorBox, loginGuard, journalHost, securityLog }, req, res, url, who)) return
      // Approval keys (src/approval-keys-http.js). `journalHost` is the host of
      // the configured public URL, null while approval keys are off.
      if (await handleApprovalKeysRoute({ db, hub, pushPipeline, tokenBox: twoFactorBox, loginGuard, journalHost, webOrigins, passwordChecks, securityLog }, req, res, url, who)) return
      // Cloud speech for voice mode (src/tts-http.js): client devices only.
      if (await handleTtsRoute({ tts }, req, res, url, who)) return
      if (req.method === 'GET' && url.pathname === '/me') {
        const user = db.prepare('SELECT id, name, is_admin FROM users WHERE id=?').get(who.userId)
        return json(res, 200, {
          user: { id: user.id, name: user.name, is_admin: !!user.is_admin },
          two_factor: { enabled: isTwoFactorEnabled(db, who.userId), required: twoFactorRequiredNow(db, twoFactorBox, who.userId) },
          github: githubAccountView(db, who.userId),
          github_linking: { enabled: !!(github && github.enabled), web_flow: !!(github && github.webFlow), device_flow: !!(github && github.deviceFlow) },
        })
      }
      if (await handleCoordinatorRoute({ db, hub, waker, journalHost, securityLog }, req, res, url, who)) return
      if (await handleNotifyRoute({ db, hub }, req, res, url, who)) return
      if (await handleDefaultsRoute({ db, hub }, req, res, url, who)) return
      // Per-box defaults (src/box-defaults-http.js): GET/PUT /devices/:id/defaults,
      // open to agent tokens too, unlike the other /devices/:id routes.
      if (handleBoxIntegrationsRoute({ db }, req, res, url, who)) return
      if (await handleBoxIntegrationSettingsRoute({ db, hub }, req, res, url, who)) return
      if (await handleBoxDefaultsRoute({ db, hub }, req, res, url, who)) return
      if (await handleBoxAvatarRoute({ db, hub }, req, res, url, who)) return
      if (await handleUsageHistoryRoute({ db }, req, res, url, who)) return
      if (await handlePinsRoute({ db, hub }, req, res, url, who)) return
      if (await handleLabelsRoute({ db, hub }, req, res, url, who)) return
      if (await handleArchiveRoute({ db, hub }, req, res, url, who)) return
      if (await handleUnreadMarksRoute({ db, hub }, req, res, url, who)) return
      if (await handleSettingsRoute({ db, hub, pushPipeline, waker, broker, spawnStartTimeoutMs }, req, res, url, who)) return
      // Coordinator consent approval (src/consent-http.js): the same answer
      // path the two client routes below use, gated on the Coordinator.
      if (await handleConsentRoute({ db, hub, broker, waker, spawnStartTimeoutMs, spawnWakeWaitMs, consentDailyCap, consentTransferDailyCap, consentRoutineCap, ownSessionChats, ownSessionChatsRelayed, ownBoxSpawns, ownSessionChatDailyCap, verifier, mediaDir, securityLog }, req, res, url, who)) return
      // Agent-to-agent file transfers (src/transfers-http.js): agent tokens
      // only. Chunk bodies are streamed to disk there, never read here.
      if (await handleTransferRoute({ db, hub, waker, mediaDir, transferMaxBytes, transferUserQuotaBytes, transferMaxAwaitingPerSender, transferChunkBytes, consentCardHoldMs }, req, res, url, who, { rejectEarly })) return
      if (req.method === 'GET' && url.pathname === '/help') {
        // API discovery for agent callers (see src/help.js). Behind auth like
        // the rest of the device surface: it describes the API, and the
        // unauthenticated internet doesn't need a map of it.
        return serveHelp(res)
      }
      if (req.method === 'GET' && url.pathname === '/snapshot') {
        // Two independent rules layered on top of the client shape (spec:
        // agent visibility & privacy, task 8):
        //   - snippet omitted for EVERY agent caller, private or not — it can
        //     carry tool_output text (credentials), same reason /roster omits
        //     it. A managing agent losing its own convo's snippet is
        //     acceptable: no agent consumer of /snapshot exists.
        //   - private-owned conversations excluded for a FILTERED (ordinary)
        //     agent only — same one-caller-rule predicate as /roster and
        //     /search, so /snapshot can't be used as an end-run around them.
        const filtered = who.kind === 'agent' && !isPrivateDevice(db, who.deviceId)
        // A client's list is read in the other process, whole or only what
        // changed since the version it names (src/chat-list.js). An app can't
        // start without it, so when that process can't answer, the whole
        // list is read here. A people chat's state is worked out here (it
        // leans on what only this process has loaded) and handed over, so a
        // change to it counts as a change to its row.
        const extras = who.kind === 'client' ? peopleChatRowExtras(db, who.userId) : null
        const list = extras
          ? await readList(req, res, who, 'chatList', { since: url.searchParams.get('since'), extras }).catch((err) => {
            if (err?.statusCode !== 503) throw err
            return null
          })
          : null
        // The number on the app's Chats entry (src/people-chat-unread.js).
        const chatsUnread = who.kind === 'client' && peopleChatCovers(db, who.userId) ? peopleChatUnread(db, who.userId) : null
        const rest = {
          coordinator_convo_id: coordinatorFor(db, who.userId, { excludePrivateOwned: filtered }),
          // Pinned desk chats (src/pins.js): the apps' sidebar entries. A
          // client's own setting, like GET /pins; agents read labels on /roster.
          ...(who.kind === 'client' ? { pins: listPins(db, who.userId) } : {}),
          ...(chatsUnread == null ? {} : { people_chat_unread: chatsUnread }),
          // The user's own chat names (src/labels.js), left out while there are none.
          ...(who.kind === 'client' && labelVersion(db, who.userId) ? { labels: labelChanges(db, who.userId) } : {}),
        }
        if (list) {
          const { rows, agents, seq, ...version } = list
          return jsonText(res, 200, `{"conversations":${rows},${JSON.stringify({ agents, seq, ...rest, ...version }).slice(1)}`)
        }
        const snap = snapshot(db, who.userId, { omitSnippet: who.kind === 'agent', excludePrivateOwned: filtered, excludeSystem: who.kind === 'agent' })
        // A people chat's state, for the person's own apps (an agent's
        // snapshot never lists one: excludeSystem).
        if (who.kind === 'client') decoratePeopleChats(db, snap.conversations)
        return json(res, 200, {
          ...snap,
          ...rest,
        })
      }
      if (req.method === 'GET' && url.pathname === '/metrics') {
        // Any valid device (client or agent) — no admin-only concept in v1.
        // Scoping (no cross-user leakage) is enforced inside buildMetrics.
        // Privacy filter (spec: agent visibility & privacy): same
        // one-caller-rule predicate as /roster and /search — an ORDINARY
        // agent caller's device list omits private devices; a client or a
        // private agent caller sees the full list, unchanged.
        const filtered = who.kind === 'agent' && !isPrivateDevice(db, who.deviceId)
        return json(res, 200, buildMetrics(db, { hub, pushPipeline, dbPath, userId: who.userId, excludePrivateDevices: filtered, summariser }))
      }
      if (req.method === 'GET' && url.pathname === '/push/web/vapid-key') {
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        if (!webPushClient) return json(res, 404, { error: 'web_push_disabled' })
        return json(res, 200, { public_key: webPushClient.publicKey })
      }
      if (req.method === 'POST' && url.pathname === '/push/web/register') {
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        if (body?.endpoint === null) {
          clearWebPushSubscription(db, who.deviceId)
          return json(res, 200, { ok: true })
        }
        if (!webPushClient) return json(res, 404, { error: 'web_push_disabled' })
        const endpoint = body?.endpoint
        const p256dh = body?.keys?.p256dh
        const auth = body?.keys?.auth
        let stored
        try {
          // Stored as the parsed form, so two spellings of one host are one endpoint.
          const checked = webPushClient.checkEndpoint(endpoint)
          if (!checked.ok) throw new Error('endpoint')
          stored = checked.url.href
          if (typeof p256dh !== 'string' || !/^[A-Za-z0-9_-]+$/.test(p256dh)
            || typeof auth !== 'string' || !/^[A-Za-z0-9_-]+$/.test(auth)) throw new Error('keys')
          const point = Buffer.from(p256dh, 'base64url')
          if (point.length !== 65 || point[0] !== 4 || Buffer.from(auth, 'base64url').length !== 16) throw new Error('keys')
          const validator = crypto.createECDH('prime256v1')
          validator.generateKeys()
          validator.computeSecret(point)
        } catch { return json(res, 400, { error: 'bad_request' }) }
        setWebPushSubscription(db, who.deviceId, { endpoint: stored, p256dh, auth })
        return json(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/push/fcm/register') {
        // The Android app's Firebase Cloud Messaging token, with the public
        // key its notifications are sealed to. `{token: null}` unregisters,
        // even when sending is off.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        if (body?.token === null) {
          clearFcmRegistration(db, who.deviceId)
          return json(res, 200, { ok: true })
        }
        if (!fcmClient) return json(res, 404, { error: 'fcm_disabled' })
        const token = body?.token
        // FCM tokens are opaque; bound them and keep them to the characters
        // FCM uses, so nothing else is stored under the name.
        if (typeof token !== 'string' || token.length < 16 || token.length > 4096 || !/^[A-Za-z0-9_:.-]+$/.test(token)) {
          return json(res, 400, { error: 'bad_request' })
        }
        const pushKey = body.push_key == null ? null : parsePushKey(body.push_key)
        if (body.push_key != null && !pushKey) return json(res, 400, { error: 'bad_request' })
        setFcmRegistration(db, who.deviceId, { token, pushKey })
        return json(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/push/register') {
        // Only client devices carry push tokens — agents run on the dev box
        // itself and are never pushed to.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        const { apns_token, environment, push_key } = body
        if (apns_token === null) {
          setApnsRegistration(db, who.deviceId, { apnsToken: null, apnsEnv: null })
          return json(res, 200, { ok: true })
        }
        if (typeof apns_token !== 'string' || !apns_token) return json(res, 400, { error: 'bad_request' })
        if (environment !== 'sandbox' && environment !== 'prod') return json(res, 400, { error: 'bad_request' })
        // Optional: the device's public key for sealed notification content.
        // Absent or null registers without one.
        const pushKey = push_key == null ? null : parsePushKey(push_key)
        if (push_key != null && !pushKey) return json(res, 400, { error: 'bad_request' })
        setApnsRegistration(db, who.deviceId, { apnsToken: apns_token, apnsEnv: environment, pushKey })
        return json(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/password') {
        // Self-service change, client devices only — an agent (the bridge)
        // never holds/knows a user's password.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        const { old_password, new_password, sign_out_others } = body
        if (typeof old_password !== 'string' || !old_password) return json(res, 400, { error: 'bad_request' })
        if (sign_out_others !== undefined && typeof sign_out_others !== 'boolean') return json(res, 400, { error: 'bad_request' })
        if (typeof new_password !== 'string' || new_password.length < 8) return json(res, 400, { error: 'weak_password' })
        // Wrong current passwords count against the username's lockout like a
        // sign-in, so a stolen device token cannot grind the password here.
        // One check per user at a time: parallel guesses would otherwise all
        // pass the gate before the first failure is counted.
        const r = await passwordChecks.run(who.userId, async () => {
          const user = db.prepare('SELECT name FROM users WHERE id=?').get(who.userId)
          const gate = loginGuard.check(user.name)
          if (!gate.allowed) return { locked: Math.ceil(gate.retryAfterMs / 1000) }
          const prepared = await preparePasswordChange(db, who.userId, { oldPassword: old_password, newPassword: new_password })
          // An account action: once the account has an approval key the
          // change is signed too ({op:'change_password'}), on top of the
          // current password, which is checked first so a wrong one never
          // spends the nonce. A change that loses its compare-and-swap is
          // refused inside the transaction, so it does not spend it either.
          // A caller signed out during the hashing is today's 401 before any
          // signature is looked at.
          let out = null
          const g = prepared && guardedAccountAction({ db, journalHost }, who, body, { op: 'change_password' }, {
            check: () => {
              if (!db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=?').get(who.deviceId, who.userId)) {
                out = { ok: false, revoked: true }
                refuse(401, { error: 'unauthenticated' })
              }
              // Or its account locked during the hashing (a frozen device
              // is still signed in): 423, nothing changed.
              recheckCaller(req)
            },
            write: () => {
              out = applyPasswordChange(db, who.userId, prepared, { deviceId: who.deviceId, signOutOthers: sign_out_others === true })
              if (!out.ok) refuse(401, { error: 'bad_password' })
              // Signing out everywhere else revokes every integration too
              // (src/integration-manage.js revokeAllIntegrations).
              if (sign_out_others === true) {
                out.integrations = revokeAllIntegrations({ db, securityLog }, who.userId,
                  { actor: 'client', deviceId: who.deviceId, deviceName: who.name, ip: requestSourceIp(req) }, 'sign_out_everywhere')
              }
            },
          })
          // The guard refused (the write never ran): no count either way.
          if (prepared && !out) return { refused: g }
          out ??= { ok: false }
          if (out.ok) { loginGuard.ok(user.name); signInTickets.dropUser(who.userId) }
          else if (!out.revoked) loginGuard.fail(user.name)
          return out
        })
        if (r.locked) {
          res.setHeader('Retry-After', r.locked)
          return json(res, 429, { error: 'locked_out', retry_after: r.locked })
        }
        if (r.refused) return json(res, r.refused.status, r.refused.body)
        if (r.revoked) return json(res, 401, { error: 'unauthenticated' })
        if (!r.ok) return json(res, 401, { error: 'bad_password' })
        securityLog.record(who.userId, 'password_changed', { deviceId: who.deviceId, deviceName: who.name, decidedBy: 'user' })
        for (const id of r.signedOutIds ?? []) securityLog.record(who.userId, 'device_revoked', { deviceId: who.deviceId, deviceName: who.name, target: deviceTarget(id), decidedBy: 'user' })
        deliverIntegrationFan({ db, hub, pushPipeline }, r.integrations?.fan)
        return json(res, 200, { ok: true, signed_out: r.signedOut, ...(r.integrations ? { integrations_revoked: r.integrations.ids.length } : {}) })
      }
      if (req.method === 'GET' && url.pathname === '/devices') {
        // Management surface: client devices only, same gating as /password —
        // an agent has no business enumerating its user's other devices.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        // connected = has a live WS right now (hub scan, no persistence) —
        // the roster's "which agents can I start a session on" signal.
        const live = new Set(hub.connsOf(who.userId).filter((c) => c.ws.readyState === 1).map((c) => c.deviceId))
        // status = the box's last capacity report (box_status op), the
        // journal-resident answer to "what is this box's usage" for a client
        // that has never talked to it or while it is asleep. Omitted (never
        // null) for a device that has not reported.
        const statuses = deviceStatuses(db, who.userId)
        // defaults: each agent box's stored defaults for new sessions
        // (src/box-defaults.js), nulls when unset; absent on client devices.
        const boxDefaults = boxDefaultsByDevice(db, who.userId)
        const idleNow = clientIdleClock()
        // wakeable: the same rule as /roster's — an agent box that is not
        // connected, on a journal with a wake command, whose name the
        // command takes and has not refused. Omitted (never false) otherwise.
        const refusedAt = waker?.enabled
          ? new Map(db.prepare(`SELECT id, wake_refused_at FROM devices WHERE user_id=? AND kind='agent'`).all(who.userId).map((r) => [r.id, r.wake_refused_at]))
          : null
        const devices = listDevices(db, who.userId).map(({ avatar, ...d }) => ({
          ...d, ...(d.kind === 'agent' ? { avatar } : {}), idle_expired: clientIdleExpired(d, idleNow, clientIdleMs), is_self: d.device_id === who.deviceId, connected: live.has(d.device_id),
          ...(refusedAt?.has(d.device_id) && !live.has(d.device_id) && isWakeableAgent(db, who.userId, { name: d.name, wake_refused_at: refusedAt.get(d.device_id) }) ? { wakeable: true } : {}),
          ...(statuses.has(d.device_id) ? { status: statuses.get(d.device_id) } : {}),
          ...(boxDefaults.has(d.device_id) ? { defaults: boxDefaults.get(d.device_id) } : {}),
        }))
        return json(res, 200, { devices })
      }
      if (req.method === 'GET' && url.pathname === '/roster') {
        // Targeting surface for agent chat (spec: phase 2 roster) — unlike
        // /devices (management, client-gated) this is deliberately open to
        // agent tokens, and deliberately NARROWER: agent devices only
        // (an agent still has no business enumerating its user's client
        // devices), no cursor/lag, and only top-level
        // conversations (children are silenced sub-chats, never chat
        // targets). Same owner_user_id scoping as every other read.
        const live = new Set(hub.connsOf(who.userId).filter((c) => c.ws.readyState === 1).map((c) => c.deviceId))
        // Privacy filter (spec: agent visibility & privacy): applies only to
        // an ORDINARY agent caller. Clients always see everything; a private
        // agent is invisible, not blinded (one-directional, deliberately) —
        // which also resolves "can two private agents see each other" as yes.
        const filtered = who.kind === 'agent' && !isPrivateDevice(db, who.deviceId)
        const statuses = deviceStatuses(db, who.userId)
        const boxDefaults = boxDefaultsByDevice(db, who.userId)
        const agents = db.prepare(
          `SELECT id AS device_id, name, avatar, created_at, last_seen_at, wake_refused_at FROM devices
           WHERE user_id=? AND kind='agent'${filtered ? ' AND private=0' : ''} ORDER BY id`
        ).all(who.userId).map(({ wake_refused_at: wakeRefusedAt, ...d }) => ({
          ...d, connected: live.has(d.device_id),
          // A disconnected box is asleep, not gone, when this journal has a
          // wake command AND the box is one the command would take and has
          // not refused (same rule wakeIfOffline applies): any message,
          // invite or spawn aimed at it starts it again. Omitted (never
          // false) when connected or unwakeable, so older readers see the
          // shape they always did.
          ...(!live.has(d.device_id) && waker?.enabled && isWakeableAgent(db, who.userId, { name: d.name, wake_refused_at: wakeRefusedAt }) ? { wakeable: true } : {}),
          // Last capacity report (box_status), same shape as GET /devices.
          ...(statuses.has(d.device_id) ? { status: statuses.get(d.device_id) } : {}),
          // Stored defaults for new sessions, as GET /devices.
          defaults: boxDefaults.get(d.device_id),
        }))
        const rows = db.prepare(
          `SELECT id, title, session_state, last_seq, summary, agent_device_id, agent_kind, kind, created_at,
                  (SELECT m.num FROM missions m WHERE m.id = conversations.mission_id${filtered ? ` AND ${ORIGIN_SIEVE}` : ''}) AS mission_num,
                  (SELECT ts FROM events e WHERE e.convo_id = conversations.id
                   AND e.type IN (${MESSAGE_TYPES_SQL})
                   ORDER BY e.seq DESC LIMIT 1) AS last_ts
           FROM conversations WHERE owner_user_id=? AND parent_convo_id IS NULL AND system IS NULL
             AND NOT EXISTS(SELECT 1 FROM person_rooms pr WHERE pr.guest_room_id = conversations.id)${filtered
             ? ` AND (agent_device_id IS NULL OR NOT EXISTS(
                    SELECT 1 FROM private_devices d WHERE d.id=conversations.agent_device_id))`
             : ''}`
        ).all(who.userId)
        rows.sort(byLastMessageThenId)
        // mission_num: the session's CURRENT mission (null when none) —
        // the number its mission-named title (src/convo-title.js) stands
        // for. A filtered caller never learns a private-origin mission's
        // number (ORIGIN_SIEVE, as /snapshot's mission_id).
        // Persisted session header (spec 2026-09-29 coordinator session
        // control §1): model, context gauge, stall and meters from the
        // bridge's last status op. Omitted (never null) for a conversation
        // that has not reported. Rides the already-filtered rows, so privacy
        // needs no second check.
        const headers = convoStatuses(db, who.userId)
        // Pinned desk chats: the user's own name for a standing conversation
        // ("Help desk"), so an agent can find the desk by what the user
        // calls it. Omitted (never null) on unpinned rows.
        const pins = pinLabels(db, who.userId)
        const conversations = rows.map((c) => ({
          ...c,
          ...(headers.has(c.id) ? { status: headers.get(c.id) } : {}),
          ...(pins.has(c.id) ? { pin: pins.get(c.id) } : {}),
        }))
        // Other people's sessions (spec 2026-10-02 sharing, phase 2): only
        // the ones a contact has shared with this user by name, grouped by
        // person. Title and the two ids an invite needs; never a box name,
        // never their other sessions. A guest room (the twin of another
        // person's room) is left out above: it is not a session to target.
        const people = []
        for (const s of sessionsSharedWith(db, who.userId)) {
          let p = people.find((x) => x.person === s.person)
          if (!p) { p = { person: s.person, sessions: [] }; people.push(p) }
          p.sessions.push({ convo_id: s.convo_id, title: s.title, agent_device_id: s.agent_device_id, session_state: s.session_state, created_at: s.created_at })
        }
        // Sessions contacts on other journals share (src/federation-rooms.js):
        // the person is their address, and the id is this journal's for the
        // share. No device, no state: a talk request names the person and the
        // session, and their journal finds the agent.
        for (const s of remoteSessionsFor(db, who.userId)) {
          let p = people.find((x) => x.person === s.person)
          if (!p) { p = { person: s.person, sessions: [] }; people.push(p) }
          p.sessions.push({ convo_id: s.convo_id, title: s.title, agent_device_id: null, session_state: null, created_at: s.created_at, remote: true })
        }
        return json(res, 200, { agents, conversations, people })
      }
      if (req.method === 'GET' && url.pathname === '/agent-chat/pending') {
        // The consent-card surface for clients that missed the live card (or
        // want a durable inbox of asks) — client-gated like every other
        // decision-making endpoint here; an agent has no business reading
        // its own or another agent's pending asks over HTTP.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        // Device names go out through the same sieve the live card's
        // `from_name` does: they land in a card in the user's app, and a
        // newline in a device name is line forgery there just as it is in the
        // journal's own voice.
        const pending = listAwaiting(db, who.userId).map((r) => ({
          ...r,
          initiator_name: deviceName(r.initiator_name),
          agent_name: deviceName(r.agent_name),
        }))
        return json(res, 200, { pending })
      }
      if (req.method === 'POST' && url.pathname === '/agent-chat/answer') {
        // Client-gated: an agent must never answer a consent ask, including
        // one addressed to itself — the whole point of parking is that only
        // the human decides.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        const { room_id, target_device_id, decision } = body
        if (decision !== 'approve' && decision !== 'deny') return json(res, 400, { error: 'bad_request' })
        if (typeof room_id !== 'string' || !Number.isInteger(target_device_id)) return json(res, 400, { error: 'bad_request' })
        // `always_allow` was the standing-consent grant. It is gone, and a
        // body still carrying it is rejected rather than ignored: a caller
        // that believes it granted standing consent which does not exist is
        // worse off than one told plainly that the field is not accepted.
        if ('always_allow' in body) return json(res, 400, { error: 'bad_request' })
        // The answer itself lives in src/consent-answer.js, shared with the
        // Coordinator's route: a tap and a Coordinator decision do exactly
        // the same thing, with the deny masked as a peer refusal either way.
        // `approval`: the signed approval an invite to a protected box needs
        // once the account has a key (src/consent-subject.js).
        const r = answerChatAsk({ db, hub, waker, journalHost, securityLog }, { userId: who.userId, roomId: room_id, targetDeviceId: target_device_id, decision: decision === 'deny' ? 'decline' : 'approve', decidedBy: { kind: 'user', deviceId: who.deviceId }, approval: body.approval ?? null })
        return json(res, r.status, r.body)
      }
      if (req.method === 'POST' && url.pathname === '/agent-spawn/answer') {
        // Client-gated: an agent must never answer a consent ask, including
        // one addressed to itself — the whole point of parking is that only
        // the human decides. Same stance as /agent-chat/answer.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        const { request_id, decision } = body
        if (decision !== 'approve' && decision !== 'deny') return json(res, 400, { error: 'bad_request' })
        if (typeof request_id !== 'string' || !request_id) return json(res, 400, { error: 'bad_request' })
        // No standing consent exists for spawns and never has — but reject
        // the field rather than ignore it, exactly as /agent-chat/answer
        // does: a caller that believes it granted something must be told.
        if ('always_allow' in body) return json(res, 400, { error: 'bad_request' })
        // Shared with the Coordinator's route (src/consent-answer.js): the
        // claim, the off-cycle orchestration and the wake-before-spawn are
        // one code path whoever answered.
        // `approval`: the signed approval a spawn onto a protected box needs
        // once the account has a key (src/consent-subject.js).
        const r = answerSpawnAsk({ db, hub, broker, waker, spawnStartTimeoutMs, spawnWakeWaitMs, journalHost, securityLog }, { userId: who.userId, requestId: request_id, decision: decision === 'deny' ? 'decline' : 'approve', decidedBy: { kind: 'user', deviceId: who.deviceId }, approval: body.approval ?? null })
        return json(res, r.status, r.body)
      }
      if (req.method === 'GET' && url.pathname === '/search') {
        const allowed = searchGate(req, who)
        // User-scoped full-text search (spec: agent journal search). Open to
        // both device kinds: agents are the design's audience, clients may
        // ride it later; scoping is by the authenticated user either way.
        const q = url.searchParams.get('q')
        if (typeof q !== 'string' || !q.trim() || q.length > 256) return json(res, 400, { error: 'bad_request' })
        const rawLimit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 20
        if (!Number.isInteger(rawLimit) || rawLimit < 1) return json(res, 400, { error: 'bad_request' })
        const limit = Math.min(rawLimit, 50)
        // convo_id narrows results; an id the user can't see yields the same
        // empty set an unmatched query does (user scoping already guarantees
        // it) — no existence oracle, nothing extra to check.
        const convoId = url.searchParams.get('convo_id') || null
        // Privacy filter (spec: agent visibility & privacy): same
        // one-caller-rule predicate the roster uses — applies only to an
        // ORDINARY agent caller, never to clients or private agents.
        const filtered = who.kind === 'agent' && !isPrivateDevice(db, who.deviceId)
        // mode (spec: "Journal search", typed modes): `ranked` is the
        // original bm25 list agents use; `chats` and `recent` are the apps'
        // modes under the typed matching rule. exclude_subagents=1 drops
        // hits in subagent child conversations (they are typically
        // most of the index and almost never what a person is looking for).
        const mode = url.searchParams.get('mode') || 'ranked'
        if (!['ranked', 'chats', 'recent'].includes(mode)) return json(res, 400, { error: 'bad_request' })
        // exclude_subagents: ANY agent caller's unscoped ranked call
        // defaults to excluding subagent child conversations — private
        // agents included, since subagent chats are noise for any agent
        // hunting old work — unless it says otherwise. A call scoped to one
        // conversation by convo_id asked for that conversation, so the
        // default never applies there. The app modes (chats, recent) keep
        // their existing default (off unless the caller passes it).
        const excludeSubagents = url.searchParams.has('exclude_subagents')
          ? url.searchParams.get('exclude_subagents') === '1'
          : (mode === 'ranked' && who.kind === 'agent' && convoId == null)
        if (mode === 'chats') {
          const r = await searchMessagesFor(res, who, allowed, 'chats', { query: q, limit, excludeSubagents, excludePrivateOwned: filtered, excludeInbound: who.kind === 'agent' })
          if (r.badQuery) return json(res, 400, { error: 'bad_request' })
          return json(res, 200, { chats: r.chats })
        }
        if (mode === 'recent') {
          // A conversation's whole match list is what find-in-chat steps
          // through, so the clamp is wider when scoped to one.
          const recentLimit = convoId != null ? Math.min(rawLimit, 500) : limit
          const r = await searchMessagesFor(res, who, allowed, 'recent', { query: q, limit: recentLimit, convoId, excludeSubagents, excludePrivateOwned: filtered, excludeInbound: who.kind === 'agent' })
          if (r.badQuery) return json(res, 400, { error: 'bad_request' })
          return json(res, 200, { hits: r.hits })
        }
        const r = await searchMessagesFor(res, who, allowed, 'messages', { query: q, limit, convoId, excludePrivateOwned: filtered, excludeSubagents, excludeInbound: who.kind === 'agent' })
        if (r.badQuery) return json(res, 400, { error: 'bad_request' })
        return json(res, 200, { hits: r.hits })
      }
      if (req.method === 'GET' && url.pathname === '/search/all') {
        const allowed = searchGate(req, who)
        // Unified tracker search (spec 2026-10-12): missions, items, memories,
        // projects — tiered, each result says why it matched. Same q/limit
        // rules and the same ordinary-agent privacy filter as /search.
        const q = url.searchParams.get('q')
        if (typeof q !== 'string' || !q.trim() || q.length > 256) return json(res, 400, { error: 'bad_request' })
        const rawLimit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 20
        if (!Number.isInteger(rawLimit) || rawLimit < 1) return json(res, 400, { error: 'bad_request' })
        const limit = Math.min(rawLimit, 50)
        const kinds = url.searchParams.get('kinds')?.split(',').filter(Boolean) ?? null
        if (kinds && kinds.some((k) => !['mission', 'item', 'memory', 'project'].includes(k))) return json(res, 400, { error: 'bad_request' })
        // Same one-caller-rule predicate /search uses: an ORDINARY agent
        // caller only, never clients or private agents.
        const filtered = who.kind === 'agent' && !isPrivateDevice(db, who.deviceId)
        // excludeConsent (independent of the above): a
        // consent-mirror item is hidden from EVERY agent caller, private
        // ones included — the same rule items-http.js applies
        // (`excludeConsent: who.kind === 'agent'`), mirrored here so an
        // agent can never find a consent card's tracker mirror by text.
        const excludeConsent = who.kind === 'agent'
        // semantic=0 opts this request out of the similar tier entirely,
        // including the reported status: a caller that asked for it off
        // sees 'off', never 'ready'/'indexing' for a tier it didn't use —
        // simpler for clients than cross-referencing the request they made against the answer.
        // While the first index pass runs the tier is reported as
        // 'indexing' and answers stay lexical-only: a half-built index
        // would rank whatever happens to be embedded so far.
        const semanticRequested = url.searchParams.get('semantic') !== '0'
        const semanticStatus = semanticRequested && semantic.store ? semantic.store.status() : 'off'
        const reader = readerOf(db, who)
        // An inbound source's conversation is never an agent's to search
        // (src/inbound.js). A chat search that fails leaves `chats` out; the
        // tracker results stand.
        let chats = null
        const readChats = url.searchParams.get('chats') === '0' ? null : async () => {
          chats = await searchMessagesFor(res, who, allowed, 'chats', { query: q, limit: Math.min(limit, 10), excludeSubagents: true, excludePrivateOwned: filtered, excludeInbound: who.kind === 'agent' }).catch(() => null)
        }
        const r = await searchFor(res, allowed, (signal) => searchAll(db, who.userId, {
          query: q, limit, kinds, excludePrivateOwned: filtered, excludeConsent, reader, who, searchReader, signal, lastWait: readChats,
          similar: semanticStatus === 'ready' ? { store: semantic.store, embedder: semantic.embedder } : null,
        }))
        // The results are shaped for the reader the caller was (as in readList).
        if (readerOf(db, who).kind !== reader.kind) return json(res, 409, { error: 'visibility_changed' })
        if (r.badQuery) return json(res, 400, { error: 'bad_request' })
        // Still loading this user's vectors counts as 'indexing' too: to the
        // caller both mean word matches only for now, ask again later.
        const out = { results: r.results, semantic: r.similarPending ? 'indexing' : semanticStatus }
        if (chats && !chats.badQuery) out.chats = chats.chats
        return json(res, 200, out)
      }
      const dm = url.pathname.match(/^\/devices\/(\d+)\/revoke$/)
      if (req.method === 'POST' && dm) {
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        // Deleting the row IS the revocation (docs/protocol.md "Device
        // revocation"): HTTP 401s on the next call, WS closes next-frame or
        // via the ≤60s sweep. Not-owned and nonexistent are indistinguishable.
        const revokedId = Number(dm[1])
        // An integration is not revoked this way: deleting its device row
        // would take its feed and every ask it filed out of the user's
        // counts. DELETE /integrations/:id revokes one and keeps the row.
        // Not-owned and nonexistent still fall through to the 404s.
        if (db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='integration'").get(revokedId, who.userId)) return json(res, 409, { error: 'integration_device' })
        // Once the account has an approval key, a revoke must not be a way
        // back to an account without one. Signing YOURSELF out needs no
        // signature and leaves your keys enrolled, detached, for the app to
        // re-attach after signing in again (auth.js signOutOwnedDevice).
        // Revoking ANOTHER device (a client or a bridge) is an account
        // action, {op:'revoke_device', device}, and revokes its keys with
        // it. An account with no key: today's unsigned revoke.
        // Recorded once the revoke has committed; `who.name` is the calling
        // device's, which may be the one just signed out.
        // Its open sockets close now, as the revocation sweep would close
        // them within a minute: a revoked device stops receiving at once.
        const revoked = () => {
          securityLog.record(who.userId, 'device_revoked', { deviceId: who.deviceId, deviceName: who.name, target: deviceTarget(revokedId), decidedBy: 'user' })
          if (hub) closeDeviceSockets(hub, who.userId, [revokedId], null)
        }
        if (revokedId === who.deviceId && hasActiveKey(db, who.userId)) {
          if (!signOutOwnedDevice(db, who.userId, revokedId)) return json(res, 404, { error: 'not_found' })
          revoked()
          return json(res, 200, { ok: true })
        }
        let keys
        if (hasActiveKey(db, who.userId)) {
          const body = await readBody(req)
          // Or the password and a TOTP code, as for removing a key
          // (approval-keys-http.js confirmPasswordAndTotp: never a recovery
          // code, one attempt at a time, the same enrolment lock): so a
          // user whose only keyed phone is stolen can sign it out from a
          // device with no key.
          if (body.approval === undefined && (body.password !== undefined || body.code !== undefined)) {
            if (!db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=?').get(revokedId, who.userId)) return json(res, 404, { error: 'not_found' })
            const pwCtx = { db, hub, pushPipeline, tokenBox: twoFactorBox, loginGuard, journalHost, passwordChecks, securityLog }
            if (!(await confirmPasswordAndTotp(pwCtx, res, who, { password: body.password, code: body.code }))) return
            // Signed out, or the account locked, while the password was
            // being checked: nothing.
            recheckCaller(req)
            if (!callerSignedIn(db, who)) return json(res, 401, { error: 'unauthenticated' })
            keys = keysRevokedWithDevice(db, who.userId, revokedId)
            if (!revokeOwnedDevice(db, who.userId, revokedId)) return json(res, 404, { error: 'not_found' })
          } else {
            const g = guardedAccountAction({ db, journalHost }, who, body, { op: 'revoke_device', device: String(revokedId) }, {
              // Not owned and nonexistent are the same 404, before any
              // signature is looked at (anti-enumeration, as below).
              check: () => { if (!db.prepare('SELECT 1 FROM devices WHERE id=? AND user_id=?').get(revokedId, who.userId)) refuse(404, { error: 'not_found' }) },
              write: () => {
                const live = keysRevokedWithDevice(db, who.userId, revokedId)
                if (!revokeOwnedDevice(db, who.userId, revokedId)) refuse(404, { error: 'not_found' })
                return live
              },
            })
            if (!g.ok) return json(res, g.status, g.body)
            keys = g.value
          }
        } else {
          // Its approval keys are revoked with it (auth.js), each with a notice.
          keys = keysRevokedWithDevice(db, who.userId, revokedId)
          if (!revokeOwnedDevice(db, who.userId, revokedId)) return json(res, 404, { error: 'not_found' })
        }
        revoked()
        for (const key of keys) {
          securityLog.record(who.userId, 'approval_key_revoked', { deviceId: who.deviceId, deviceName: who.name, target: keyTarget(key.key_id), decidedBy: 'user' })
          announceKey({ db, hub, pushPipeline }, who.userId, key, { added: false, how: key.device_id === revokedId ? 'with the device it was on' : 'with your last phone or Mac approval key, which vouched for it' })
        }
        // Room membership goes with it, via the convo_agents cascade in
        // db.js — not a call here. This route used to do the cleanup itself,
        // which left `matron-admin device revoke` quietly not doing it.
        return json(res, 200, { ok: true })
      }
      const pd = url.pathname.match(/^\/devices\/(\d+)\/protected$/)
      if (req.method === 'POST' && pd) {
        // Mark one of the user's own boxes protected, or not
        // (src/consent-subject.js): its consent asks become the user's alone
        // and, once the account has an approval key, need a signature; its
        // sessions are out of the Coordinator's session control. Client
        // tokens only, an agent box only (anything else is 404, as for a
        // device that is not there). An account action: with an active key
        // the account statement {op:'protect_device', device, on} is
        // required (guardedAccountAction), checked in the write's transaction.
        // The user-only flag is left as it is.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        if (typeof body.on !== 'boolean') return json(res, 400, { error: 'bad_request' })
        const deviceId = Number(pd[1])
        if (!db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='agent'").get(deviceId, who.userId)) return json(res, 404, { error: 'not_found' })
        let changed = false
        const g = guardedAccountAction({ db, journalHost }, who, body, { op: 'protect_device', device: String(deviceId), on: String(body.on) }, {
          write: () => {
            changed = !!db.prepare('SELECT protected FROM devices WHERE id=?').get(deviceId)?.protected !== body.on
            // A write that changes nothing (the device is gone) is the 404,
            // never a success; refused, so a nonce the check spent is rolled
            // back. (The check above runs in the same synchronous step, so
            // this is a backstop.)
            if (!setDeviceProtected(db, deviceId, body.on)) refuse(404, { error: 'not_found' })
            // Open consent items aimed at the box now say whether they need
            // a signature, and over what.
            return restampConsentItems(db, who.userId)
          },
        })
        if (!g.ok) return json(res, g.status, g.body)
        if (changed) securityLog.record(who.userId, 'device_protection_changed', { deviceId: who.deviceId, deviceName: who.name, target: `${deviceTarget(deviceId)}:${body.on ? 'on' : 'off'}`, decidedBy: 'user' })
        announceRestamped(who, g.value)
        return json(res, 200, { ok: true, device_id: deviceId, protected: body.on })
      }
      const rn = url.pathname.match(/^\/devices\/(\d+)\/rename$/)
      if (req.method === 'POST' && rn) {
        // Client-gated like /devices and /password: an agent has no business
        // renaming its user's devices (or itself — the name is the user's
        // label for the box, not the box's self-description).
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const { name } = await readBody(req)
        if (typeof name !== 'string') return json(res, 400, { error: 'bad_request' })
        // Sanitise BEFORE measuring: the cap is on what we store, and the
        // sieve (control chars -> space, whitespace collapsed, trimmed) is
        // the same one every peer-written name goes through.
        const clean = deviceName(name)
        if (!clean || clean.length > DEVICE_NAME_MAX) return json(res, 400, { error: 'bad_request' })
        const renamedId = Number(rn[1])
        // An agent device's name is also the box name the wake command is
        // given. Two accounts with an agent device of the same box name would
        // each be able to start the other's box, so that name stays with the
        // account that has it (see wakeNameShared in src/wake.js).
        const renamedKind = db.prepare('SELECT kind FROM devices WHERE id=? AND user_id=?').get(renamedId, who.userId)?.kind
        // An integration's name is its display name, changed (and audited)
        // through PATCH /integrations/:id; after removal its device row
        // keeps the name as the label of what it wrote.
        if (renamedKind === 'integration') return json(res, 409, { error: 'integration_device' })
        if (renamedKind === 'agent' && nameClashesForWake(db, who.userId, clean)) return json(res, 409, { error: 'name_taken' })
        const renamedConvos = renamedKind === 'agent' ? db.prepare(
          'SELECT id FROM conversations WHERE owner_user_id=? AND agent_device_id=? AND agent_device_name IS NOT ?'
        ).all(who.userId, renamedId, clean) : []
        if (!renameOwnedDevice(db, who.userId, renamedId, clean)) return json(res, 404, { error: 'not_found' })
        // A consent ask aimed at a protected box names it in its subject
        // (src/consent-subject.js): open consent items follow the new name.
        announceRestamped(who, restampConsentItems(db, who.userId))
        // The frame and response both carry the device's current metadata.
        const { tag_char, avatar } = db.prepare('SELECT tag_char, avatar FROM devices WHERE id=?').get(renamedId)
        const device = { device_id: renamedId, name: clean, tag_char, locked: deviceLocked(db, renamedId), ...(renamedKind === 'agent' ? { avatar } : {}) }
        for (const c of hub.connsOf(who.userId)) {
          // A live socket carries the device name it authenticated with
          // (ws.js hello: `conn = { ws, ...who }`), and everything that
          // names the producing device reads it from there — journal
          // `sender` strings (`agent:box-2`), and the `from_name` baked into
          // an agent-chat/agent-spawn consent card. Leave it and a connected
          // bridge keeps minting the pre-rename name until it reconnects,
          // which for a long-lived box is days. Patch the connection, not
          // just the row.
          if (c.deviceId === renamedId) c.name = clean
          // Live roster patch for the user's other apps. Transient (not a
          // journal event): a device name is not conversation history, and a
          // client that was offline picks the new name up from its next
          // /snapshot `agents` list. Clients only — an agent keeps no roster.
          if (c.kind === 'client' && c.ws.readyState === 1) {
            c.ws.send(JSON.stringify({ kind: 'device_meta', ...device }))
          }
        }
        // The durable conversation copy follows the rename, even offline.
        for (const { id } of renamedConvos) {
          const convo = db.prepare('SELECT * FROM conversations WHERE id=?').get(id)
          if (convo?.agent_device_name === clean) fanDeviceName(db, hub, convo)
        }
        return json(res, 200, { ok: true, device })
      }
      const tg = url.pathname.match(/^\/devices\/(\d+)\/tag$/)
      if (req.method === 'POST' && tg) {
        // Rename's twin (spec: box tag characters): client-gated, owner-
        // scoped, and fanned out the same way. `tag_char: null` (or an
        // input that sieves to nothing) clears back to automatic; an absent
        // key is a 400, so "clear" is always said out loud.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const { tag_char } = await readBody(req)
        if (tag_char !== null && typeof tag_char !== 'string') return json(res, 400, { error: 'bad_request' })
        const cleanTag = tagChar(tag_char)
        const taggedId = Number(tg[1])
        if (!setOwnedDeviceTag(db, who.userId, taggedId, cleanTag)) return json(res, 404, { error: 'not_found' })
        // No live-socket name patch here — the tag never appears in journal
        // sender strings or consent cards, only in client rosters.
        const { kind, name, avatar } = db.prepare('SELECT kind, name, avatar FROM devices WHERE id=?').get(taggedId)
        const device = { device_id: taggedId, name: deviceName(name), tag_char: cleanTag, locked: deviceLocked(db, taggedId), ...(kind === 'agent' ? { avatar } : {}) }
        for (const c of hub.connsOf(who.userId)) {
          if (c.kind === 'client' && c.ws.readyState === 1) {
            c.ws.send(JSON.stringify({ kind: 'device_meta', ...device }))
          }
        }
        return json(res, 200, { ok: true, device })
      }
      if (req.method === 'POST' && url.pathname === '/pair/approve') {
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        const { pair_code, agent_name, tag_char } = body
        if (typeof pair_code !== 'string' || !pair_code ||
            typeof agent_name !== 'string' || !agent_name ||
            (tag_char != null && typeof tag_char !== 'string')) {
          return json(res, 400, { error: 'bad_request' })
        }
        // An account action: with an approval key, signed over the code and
        // the name as sent ({op:'pair_bridge', code, name}; a value over 200
        // characters as its hash). The in-memory approve is the transaction's
        // last step; a code it cannot approve is refused there, so the nonce
        // is not spent.
        // conflict (already approved) is distinguishable — the caller is
        // authenticated, so this leaks nothing exploitable and tells a
        // double-tapping user the truth. Unknown and expired stay merged
        // into 404, same anti-enumeration stance as everywhere else.
        const g = guardedAccountAction({ db, journalHost }, who, body, boundedSubject({ op: 'pair_bridge', code: pair_code, name: agent_name }), {
          write: () => {
            const r = pairs.approve(pair_code, { userId: who.userId, agentName: agent_name, tagChar: tagChar(tag_char), approvedBy: who.deviceId })
            if (r === 'conflict') refuse(409, { error: 'conflict' })
            if (r === 'not_found') refuse(404, { error: 'not_found' })
          },
        })
        if (!g.ok) return json(res, g.status, g.body)
        return json(res, 200, { status: 'approved' })
      }
      if (req.method === 'POST' && url.pathname === '/pair/preview') {
        // The approval screen calls this before /pair/approve to show who is
        // asking (the spec's security analysis requires the requesting IP on
        // the screen). Client devices only, same gating as approve.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const { pair_code } = await readBody(req)
        if (typeof pair_code !== 'string' || !pair_code) return json(res, 400, { error: 'bad_request' })
        // Unknown, expired, and already-approved all merge into 404 —
        // anti-enumeration as everywhere else, and an approved pair can't be
        // approved again so there is nothing useful left to preview. Code
        // enumeration through this endpoint would mean an authenticated
        // client grinding a 39-bit code space one HTTP round-trip at a time,
        // for a payoff of one IP address — not a realistic attack.
        const v = pairs.preview(pair_code)
        if (!v) return json(res, 404, { error: 'not_found' })
        return json(res, 200, { requester_ip: v.requesterIp, expires_in: v.expiresIn })
      }
      if (req.method === 'POST' && url.pathname === '/link/start') {
        // Show-QR side. Client devices only: an agent can't invite devices.
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        await readBody(req) // no fields today; still drains/validates the body
        const l = links.start(who.deviceId, who.userId)
        // Pending-map cap: same envelope as the limiter — a caller can't
        // tell which throttle it hit, and shouldn't need to.
        if (!l) return json(res, 429, { error: 'rate_limited' })
        return json(res, 200, { link_code: l.linkCode, expires_in: l.expiresIn })
      }
      if (req.method === 'POST' && url.pathname === '/link/status') {
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        await readBody(req)
        // Starter-device bound: keyed by who.deviceId, so another device of
        // the same user simply has no session here (404, not 403).
        const st = links.status(who.deviceId)
        if (!st) return json(res, 404, { error: 'not_found' })
        if (st.status === 'waiting') return json(res, 200, { status: 'waiting', expires_in: st.expiresIn })
        return json(res, 200, { status: 'claimed', device_name: st.deviceName, requester_ip: st.requesterIp, expires_in: st.expiresIn })
      }
      if (req.method === 'POST' && url.pathname === '/link/approve') {
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const body = await readBody(req)
        const { link_code } = body
        if (typeof link_code !== 'string' || !link_code) return json(res, 400, { error: 'bad_request' })
        // An account action: with an approval key, signed over the code as
        // sent ({op:'link_device', code}), as /pair/approve.
        // conflict = "nothing claimed yet, or already resolved" — the caller
        // is the authenticated starter, so the truth leaks nothing.
        const g = guardedAccountAction({ db, journalHost }, who, body, boundedSubject({ op: 'link_device', code: link_code }), {
          write: () => {
            const r = links.approve(who.deviceId, link_code)
            if (r === 'conflict') refuse(409, { error: 'conflict' })
            if (r === 'not_found') refuse(404, { error: 'not_found' })
          },
        })
        if (!g.ok) return json(res, g.status, g.body)
        return json(res, 200, { status: 'approved' })
      }
      if (req.method === 'POST' && url.pathname === '/link/deny') {
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        const { link_code } = await readBody(req)
        if (typeof link_code !== 'string' || !link_code) return json(res, 400, { error: 'bad_request' })
        const r = links.deny(who.deviceId, link_code)
        if (r === 'not_found') return json(res, 404, { error: 'not_found' })
        return json(res, 200, { status: 'denied' })
      }
      const requestRoute = url.pathname.match(/^\/convo\/([^/]+)\/requests(?:\/([^/]+)\/answers)?$/)
      if (req.method === 'GET' && requestRoute) {
        if (who.kind !== 'client') return json(res, 403, { error: 'forbidden' })
        let convoId
        try {
          convoId = decodeURIComponent(requestRoute[1])
        } catch (e) {
          if (e instanceof URIError) return json(res, 400, { error: 'bad_request' })
          throw e
        }
        const owner = convoId === coordinatorFor(db, who.userId) && db.prepare(`
          SELECT users.name FROM conversations JOIN users ON users.id=conversations.owner_user_id
          WHERE conversations.id=? AND users.id=?`).get(convoId, who.userId)
        if (!owner) return json(res, 404, { error: 'not_found' })

        const sender = `user:${owner.name}`
        const anchor = requestRoute[2]
        if (anchor !== undefined) {
          const seq = Number(anchor)
          if (!/^\d+$/.test(anchor) || !Number.isSafeInteger(seq) || seq < 1) return json(res, 400, { error: 'bad_request' })
          const answers = coordinatorAnswers(db, who.userId, convoId, sender, seq)
          if (answers === null) return json(res, 404, { error: 'not_found' })
          return json(res, 200, { answers })
        }
        const before = url.searchParams.get('before_seq')
        const beforeSeq = before === null ? null : Number(before)
        if (before !== null && (!/^\d+$/.test(before) || !Number.isSafeInteger(beforeSeq))) {
          return json(res, 400, { error: 'bad_request' })
        }
        const rawLimit = Number(url.searchParams.get('limit') ?? 50)
        if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) return json(res, 400, { error: 'bad_request' })
        const limit = Math.min(rawLimit, REQUEST_PAGE_MAX)
        return json(res, 200, { requests: coordinatorRequests(db, who.userId, convoId, sender, { beforeSeq, limit }) })
      }
      const m = url.pathname.match(/^\/convo\/([^/]+)\/messages$/)
      if (req.method === 'GET' && m) {
        let convoId
        try {
          convoId = decodeURIComponent(m[1])
        } catch (e) {
          if (e instanceof URIError) return json(res, 400, { error: 'bad_request' })
          throw e
        }
        let beforeSeq = null
        if (url.searchParams.has('before_seq')) {
          beforeSeq = Number(url.searchParams.get('before_seq'))
          if (!Number.isInteger(beforeSeq)) return json(res, 400, { error: 'bad_request' })
        }
        let aroundSeq = null
        if (url.searchParams.has('around_seq')) {
          aroundSeq = Number(url.searchParams.get('around_seq'))
          if (!Number.isInteger(aroundSeq)) return json(res, 400, { error: 'bad_request' })
        }
        // The two paging modes are mutually exclusive by design — a request
        // carrying both has a confused caller, and picking one silently
        // would hide the bug.
        if (aroundSeq != null && beforeSeq != null) return json(res, 400, { error: 'bad_request' })
        const rawLimit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 50
        if (!Number.isInteger(rawLimit) || rawLimit < 1) return json(res, 400, { error: 'bad_request' })
        const limit = Math.min(rawLimit, 200)
        // Shared conversations (spec 2026-09-23 tracker web/teams): a
        // colleague's conversation under the org rule is readable as a
        // context window only — the same prose-only, clamped, logged
        // regime as a foreign agent's search-hit read below, with the
        // owner's user id driving the query. canReadConvo runs the private
        // sieve inside the rule, so a refused read never reaches the log.
        const ownerRow = db.prepare('SELECT owner_user_id FROM conversations WHERE id=?').get(convoId)
        if (ownerRow && ownerRow.owner_user_id !== who.userId) {
          if (aroundSeq == null || !canReadConvo(db, who.userId, convoId)) return json(res, 404, { error: 'not_found' })
          const events = messagesAroundIndexed(db, ownerRow.owner_user_id, convoId, { aroundSeq, limit: Math.min(limit, 30) })
            .filter((e) => indexableBody(e.type, e.payload) != null)
          console.log(`journal: shared context read convo=${convoId} viewer=${who.userId} device=${who.deviceId} anchor=${aroundSeq}`)
          // A colleague reads as an org peer: no integration item's text.
          return json(res, 200, { events: shapeEvents(readerOf(db, who, { as: 'org_peer' }), events).map(toEventShape) })
        }
        // Two agent read regimes (locked decision, search spec fold-in):
        //  - before_seq (and default) paging keeps the Phase-2 gate: an agent
        //    reads full transcripts only for conversations it manages or has
        //    joined (authorizeAgentWrite) — 404 otherwise, same as ever.
        //  - around_seq on a conversation OUTSIDE that set is the search
        //    context surface: allowed (it is the feature /search exists to
        //    serve), but windowed over exactly what the index can see
        //    (search_messages: text + diff prose) rather than over every
        //    event with a post-hoc filter, so a limited window is never
        //    starved down to a few rows by interleaved tool_output. The
        //    limit is clamped to 30 (a search-hit-orientation read, not bulk
        //    extraction) and every read is logged server-side. tool_output —
        //    the credential surface — and every other type never appear,
        //    which also covers the client-only consent card (indexableBody
        //    is null for permission_request).
        const agentForeign = who.kind === 'agent' && !authorizeAgentWrite(db, who.userId, who.deviceId, convoId)
        if (agentForeign && beforeSeq == null && aroundSeq == null && url.searchParams.has('after_seq')) {
          const events = chatMessages(db, who, convoId, url.searchParams.get('after_seq'), limit)
          if (events) return json(res, 200, { events })
        }
        if (agentForeign && aroundSeq == null) {
          return json(res, 404, { error: 'not_found' })
        }
        try {
          let events
          if (agentForeign && aroundSeq != null) {
            // Privacy gate (spec: agent visibility & privacy): a conversation
            // owned by a private device does not exist for an ordinary
            // agent's context reads — same 404 as missing/unauthorized, and
            // it must fire before the audit log line below so a refused read
            // is never logged as a successful foreign read. A private caller
            // bypasses this, same one-directional rule as everywhere else.
            // An inbound source's conversation (src/inbound.js) is an outside
            // tool's text, and so is an integration's feed: no agent reads
            // either, a private one included.
            const system = db.prepare('SELECT system FROM conversations WHERE id=?').get(convoId)?.system
            if (isInboundSystem(system) || isIntegrationSystem(system) || isPeopleChatAnySystem(system)) {
              return json(res, 404, { error: 'not_found' })
            }
            const owner = db.prepare('SELECT agent_device_id FROM conversations WHERE id=?').get(convoId)?.agent_device_id
            if (owner != null && isPrivateDevice(db, owner) && !isPrivateDevice(db, who.deviceId)) {
              return json(res, 404, { error: 'not_found' })
            }
            // Window over the indexed (prose) set directly, not over every
            // event with a post-hoc filter — in a tool_output-heavy convo,
            // filtering after windowing can starve a small limit down to a
            // couple of rows before the caller ever sees them (final
            // review). The limit is also clamped: a foreign agent's context
            // read is meant to orient around one search hit, not extract a
            // conversation wholesale.
            const clampedLimit = Math.min(limit, 30)
            events = messagesAroundIndexed(db, who.userId, convoId, { aroundSeq, limit: clampedLimit })
            console.log(`journal: foreign-agent context read convo=${convoId} device=${who.deviceId} anchor=${aroundSeq}`)
          } else if (aroundSeq != null) {
            events = messagesAround(db, who.userId, convoId, { aroundSeq, limit })
          } else {
            events = messagesBefore(db, who.userId, convoId, { beforeSeq, limit })
          }
          if (agentForeign) {
            // Belt-and-braces against drift between the index and the rule:
            // messagesAroundIndexed already returns only indexable rows, so
            // this should be a no-op in practice.
            events = events.filter((e) => indexableBody(e.type, e.payload) != null)
          } else if (who.kind !== 'client') {
            // Client-only events (the agent-chat approval card) never reach an
            // agent device by any read path — this is the HTTP-pagination half
            // of the guarantee ws.js's fanOut and hello replay also enforce.
            events = events.filter((e) => !isClientOnlyEvent(e.type, e.payload, e.sender))
          }
          // Markers and fallback text of an integration's items, shaped for
          // this caller as its features are now (integration-text.js).
          return json(res, 200, { events: shapeEvents(readerOf(db, who), events).map(toEventShape) })
        } catch (e) {
          // Unauthorized and missing are indistinguishable: both 404, same
          // body as GET /media/:id's unknown-id response — never 403 (that
          // would confirm the convo id exists to a caller who can't read it).
          if (/not authorized/.test(e.message)) return json(res, 404, { error: 'not_found' })
          throw e
        }
      }
      if (req.method === 'POST' && url.pathname === '/media') {
        // Per-user disk quota (finding: media has no TTL, so unbounded uploads
        // fill the disk). Read the user's current footprint once, up front:
        // if it's already at/over quota, reject BEFORE streaming a body we'd
        // only delete (rejectEarly closes the socket since the body is unread).
        // The precise `used + size` check comes after receiveBlob knows the
        // size — a single upload can overshoot by at most mediaMaxBytes, which
        // is fine (the ceiling is a safety valve, not a byte-exact accountant),
        // and concurrent same-user uploads can each pass this snapshot read, a
        // bounded soft-overrun we accept rather than serializing uploads.
        const usedBytes = userBlobBytes(db, who.userId)
        if (usedBytes >= mediaUserQuotaBytes) return rejectEarly(req, res, 413, { error: 'quota_exceeded' })
        let received
        try {
          received = await receiveBlob(req, { root: mediaDir, maxBytes: mediaMaxBytes })
        } catch (e) {
          if (e.code === 'empty') return json(res, 400, { error: 'empty' })
          if (e.code === 'too_large') throw Object.assign(new Error('too large'), { statusCode: 413 })
          throw e
        }
        // Signed out, or the account locked, while the bytes arrived (this
        // body is not readBody's): nothing is kept.
        try { recheckCaller(req) } catch (e) { await fs.promises.unlink(received.diskPath).catch(() => {}); throw e }
        if (usedBytes + received.size > mediaUserQuotaBytes) {
          // Body is fully consumed by now (receiveBlob resolved), so a plain
          // json() reject is right — no keep-alive desync concern. Delete the
          // just-written blob file so a rejected upload leaves nothing behind.
          await fs.promises.unlink(received.diskPath).catch(() => {})
          return json(res, 413, { error: 'quota_exceeded' })
        }
        const contentType = req.headers['content-type'] || 'application/octet-stream'
        // An image's displayed size, read from its own header now while the
        // file is hot, so every attachment naming it can carry width/height
        // (apps reserve the box before the bytes load). Not an image: 0 × 0.
        const dims = contentType.startsWith('image/') ? imageSizeFromFile(received.diskPath) : null
        try {
          insertBlob(db, {
            id: received.id,
            ownerUserId: who.userId,
            contentType,
            size: received.size,
            sha256: received.sha256,
            diskPath: received.diskPath,
            width: dims?.width ?? 0,
            height: dims?.height ?? 0,
          })
        } catch (e) {
          // receiveBlob already renamed the tmp file into its final sharded
          // path before this runs — if the DB insert throws (e.g. a
          // transient SQLite error), that file would otherwise be orphaned
          // on disk with no row ever pointing at it. Best-effort cleanup
          // (nothing more useful to do if the unlink itself fails) before
          // falling through to the outer catch's generic 500.
          await fs.promises.unlink(received.diskPath).catch(() => {})
          throw e
        }
        // A user's voice note (or a video's audio track) goes straight off
        // to the cloud transcriber, so its words are usually ready before the
        // message naming it is sent. An agent's upload is never transcribed
        // at upload (it can still be asked for: POST /media/:id/transcript).
        // An image's small copy for drawing inline, made now in the
        // background so it is usually ready before anyone asks for it.
        mediaPreviews?.schedule({ id: received.id, content_type: contentType, size: received.size, width: dims?.width ?? 0, height: dims?.height ?? 0, disk_path: received.diskPath })
        const transcribing = who.kind !== 'agent' && !!blobTranscripts?.start(received.id, who.userId, contentType)
        return json(res, 200, { media_id: received.id, size: received.size, content_type: contentType, sha256: received.sha256, ...(dims ?? {}), ...(transcribing ? { transcript_status: 'pending' } : {}) })
      }
      const mt = url.pathname.match(/^\/media\/([^/]+)\/transcript$/)
      if (req.method === 'GET' && mt) {
        // The words of a voice note transcribed at upload (blob-transcripts.js):
        // {status: 'none'|'pending'|'done'|'failed', transcript?, segments?}
        // — segments ([{start_ms, text}]) only for a video's. ?wait=N
        // (seconds, at most 30) holds a pending answer until the job settles,
        // so a bridge asks once instead of polling. Same read rule and same
        // 404 for missing-or-not-yours as GET /media/:id.
        const blob = getBlob(db, mt[1])
        if (!blob) return json(res, 404, { error: 'not_found' })
        if (blob.owner_user_id !== who.userId && !canReadBlob(db, who.userId, blob.id)) return json(res, 404, { error: 'not_found' })
        const waitS = transcriptWaitS(url.searchParams.get('wait'))
        const gone = new AbortController()
        res.on('close', () => gone.abort())
        const out = blobTranscripts
          ? await blobTranscripts.wait(blob.id, waitS * 1000, gone.signal)
          : readBlobTranscript(db, blob.id)
        if (gone.signal.aborted && !res.writable) return
        recheckCaller(req)
        if (blob.owner_user_id !== who.userId && !canReadBlob(db, who.userId, blob.id)) return json(res, 404, { error: 'not_found' })
        return json(res, 200, out)
      }
      if (req.method === 'POST' && mt) {
        // Ask the journal to (re)transcribe a note: one never transcribed
        // here (the backlog was full at upload) or whose job failed is queued
        // again ({status:'pending'}); one already 'done' or 'pending' answers
        // as it stands and nothing re-runs. A full backlog answers 200
        // {status:'none', reason:'busy'}, which an older bridge reads as none.
        // A journal that cannot take it (no cloud transcriber, or a video
        // without timed segments) answers the row as it stands, as the GET
        // would. ?wait=N as on the GET. The owner's own blobs only — a
        // colleague who may read the words may not spend the owner's
        // transcription backlog — with the GET's 404 for everyone else.
        const blob = getBlob(db, mt[1])
        if (!blob || blob.owner_user_id !== who.userId) return json(res, 404, { error: 'not_found' })
        // Checked here too, so the 400 never depends on how the handler was wired.
        if (!isTranscribableType(blob.content_type)) return json(res, 400, { error: 'not_transcribable' })
        const asked = blobTranscripts ? blobTranscripts.retry(blob.id, who.userId) : 'unsupported'
        if (asked === 'not_found') return json(res, 404, { error: 'not_found' })
        if (asked === 'not_transcribable') return json(res, 400, { error: 'not_transcribable' })
        if (asked === 'busy') return json(res, 200, { status: 'none', reason: 'busy' })
        const waitS = asked === 'queued' || asked === 'pending' ? transcriptWaitS(url.searchParams.get('wait')) : 0
        const gone = new AbortController()
        res.on('close', () => gone.abort())
        const out = blobTranscripts
          ? await blobTranscripts.wait(blob.id, waitS * 1000, gone.signal)
          : readBlobTranscript(db, blob.id)
        if (gone.signal.aborted && !res.writable) return
        recheckCaller(req)
        return json(res, 200, out)
      }
      // GET /media/:id is the file; GET /media/:id/preview is a downscaled
      // copy of an image for drawing inline (src/media-preview.js), or the
      // file itself when the blob has no preview. Same read rule, same 404s.
      const mm = url.pathname.match(/^\/media\/([^/]+)(\/preview)?$/)
      if (req.method === 'GET' && mm) {
        const wantPreview = !!mm[2]
        // Missing and not-owned are made indistinguishable (404, never 403): a
        // media id is an unguessable random handle, so there is nothing an
        // owner learns from a 403 that a 404 doesn't already hide just as well,
        // and callers can't probe for the existence of someone else's blob.
        const blob = getBlob(db, mm[1])
        // A picture the media reaper deleted from an item thread keeps its
        // preview (kept_previews): the preview route still serves it, under
        // the same read rule; the file itself is gone.
        const kept = !blob && wantPreview ? getKeptPreview(db, mm[1]) : null
        if (kept) {
          if (who.kind === 'agent' && isInboundFileBlob(db, kept.id)) return json(res, 404, { error: 'not_found' })
          if (kept.owner_user_id !== who.userId) {
            if (!canReadBlob(db, who.userId, kept.id)) return json(res, 404, { error: 'not_found' })
            console.log(`journal: shared media read kept preview=${kept.id} viewer=${who.userId} device=${who.deviceId}`)
          }
          const at = previewPath(mediaDir, kept.id)
          const size = await fs.promises.stat(at).then((st) => st.size, () => null)
          if (!size) return json(res, 404, { error: 'not_found' })
          recheckCaller(req)
          if (kept.owner_user_id !== who.userId && !canReadBlob(db, who.userId, kept.id)) return json(res, 404, { error: 'not_found' })
          res.writeHead(200, {
            'content-type': PREVIEW_CONTENT_TYPE,
            'content-length': String(size),
            'cache-control': 'private, max-age=31536000, immutable',
            'x-matron-preview': 'downscaled',
            'x-content-type-options': 'nosniff',
            'content-disposition': 'attachment',
            'content-security-policy': 'sandbox',
          })
          await pipeline(fs.createReadStream(at), res).catch(() => {})
          return
        }
        // An attachment of a mission shared from another journal: its bytes
        // come from there on first read (src/federation-media.js). Its
        // preview is the file itself.
        if (!blob && federationMedia) {
          // Served whole from the owner's journal: no preview of it here.
          if (wantPreview) res.setHeader('x-matron-preview', 'original')
          if (await federationMedia.serve(req, res, who, mm[1])) return
          if (wantPreview && !res.headersSent) res.removeHeader('x-matron-preview')
        }
        if (!blob) return json(res, 404, { error: 'not_found' })
        // An inbound source's file (src/inbound-files.js) is for the user's
        // own apps, like the conversation it is shown in: never an agent.
        if (who.kind === 'agent' && isInboundFileBlob(db, blob.id)) return json(res, 404, { error: 'not_found' })
        if (blob.owner_user_id !== who.userId) {
          // Shared visibility (spec 2026-09-23 tracker web/teams): a
          // colleague reaches a blob only through a shared row that
          // references it; canReadBlob is the one copy of that rule.
          if (!canReadBlob(db, who.userId, blob.id)) return json(res, 404, { error: 'not_found' })
          console.log(`journal: shared media read blob=${blob.id} viewer=${who.userId} device=${who.deviceId}`)
        }
        // Stat the file before ever committing to a 200: the DB row can
        // outlive/disagree with the file on disk (deleted out from under
        // it, truncated by a disk issue, etc). Catching that here means a
        // clean 500 instead of writeHead(200) + a declared content-length
        // followed by the stream erroring mid-flight and resetting the
        // connection.
        let stat
        try {
          stat = await fs.promises.stat(blob.disk_path)
        } catch (e) {
          console.error(`media: blob ${blob.id} row exists but its disk_path is unreadable`, e)
          return json(res, 500, { error: 'internal' })
        }
        if (stat.size !== blob.size) {
          console.error(`media: blob ${blob.id} on-disk size (${stat.size}) does not match the DB row (${blob.size})`)
          return json(res, 500, { error: 'internal' })
        }
        let file = { path: blob.disk_path, size: blob.size, contentType: blob.content_type, preview: false }
        if (wantPreview && mediaPreviews) {
          const previewAt = await mediaPreviews.ensure(blob)
          if (!res.writable) return
          const previewSize = previewAt ? await fs.promises.stat(previewAt).then((st) => st.size, () => null) : null
          if (previewSize) file = { path: previewAt, size: previewSize, contentType: PREVIEW_CONTENT_TYPE, preview: true }
          // Signed out, or the account locked, while the preview was made.
          recheckCaller(req)
        }
        if (blob.owner_user_id !== who.userId && !canReadBlob(db, who.userId, blob.id)) return json(res, 404, { error: 'not_found' })
        res.writeHead(200, {
          'content-type': file.contentType,
          'content-length': String(file.size),
          'cache-control': 'private, max-age=31536000, immutable',
          // Whether this answer is the downscaled copy or the file itself.
          ...(wantPreview ? { 'x-matron-preview': file.preview ? 'downscaled' : 'original' } : {}),
          // The content-type is uploader-chosen and echoed verbatim, on the
          // same origin as the API. nosniff stops a browser from re-sniffing a
          // mislabeled blob into active content, and attachment forces a
          // download rather than inline rendering — so a blob can never execute
          // as script/HTML in this origin even though media is owner-scoped.
          // The sandbox CSP is the backstop: should anything ever render the
          // response anyway, the page runs with a unique opaque origin and
          // cannot reach this origin's storage or API.
          'x-content-type-options': 'nosniff',
          'content-disposition': 'attachment',
          'content-security-policy': 'sandbox',
        })
        // pipeline (not .pipe()) so a client abort mid-body destroys the read
        // stream promptly instead of leaking its fd (.pipe() never forwards a
        // destination close/error back to the source) — same fix as
        // static-http.js's file serving.
        await pipeline(fs.createReadStream(file.path), res).catch(() => {})
        return
      }
      return json(res, 404, { error: 'not_found' })
    } catch (e) {
      if (googleRoute) {
        if (!req.complete) res.setHeader('Connection', 'close')
        if ([400, 401, 403, 404, 409, 410, 413, 423, 429, 503].includes(e.statusCode)) {
          return json(res, e.statusCode, e.body ?? { error: e.statusCode === 413 ? 'too_large' : 'bad_request' })
        }
        console.error('google sharing: owner request failed')
        return json(res, 500, { error: 'internal' })
      }
      if (e.statusCode === 413) {
        // The request body was left partially unconsumed (readBody stopped
        // draining it once the size cap tripped), so this socket cannot be
        // safely reused for a subsequent keep-alive request — leftover body
        // bytes would desync the next request's parse, and Node will not
        // otherwise destroy the socket, leaking it indefinitely. Force close.
        res.setHeader('Connection', 'close')
        return json(res, 413, { error: 'too_large' })
      }
      if (e.statusCode === 400) return json(res, 400, { error: 'bad_request' })
      if (e.statusCode === 423) return json(res, 423, e.body)
      if ((e.statusCode === 401 || e.statusCode === 404) && e.body) return json(res, e.statusCode, e.body)
      // Too much is already waiting to go to that journal: a passing state,
      // not a server fault. Every route that queues for a peer answers 503.
      if (e.message === 'outbox_full') {
        res.setHeader('Retry-After', '300')
        return json(res, 503, { error: 'outbox_full' })
      }
      // The caller hung up while its search was queued: nobody to answer.
      if (e.name === 'AbortError' && res.destroyed) return
      // Search is behind or its process died (src/search-reader.js), or the
      // caller's own visibility changed while it waited: ask again.
      if ((e.statusCode === 503 || e.statusCode === 409) && e.body) {
        if (e.statusCode === 503) res.setHeader('Retry-After', '5')
        return json(res, e.statusCode, e.body)
      }
      // Never leak e.message to the client (could echo internals like a SQL
      // error) — log it server-side instead.
      console.error('http handler error:', e)
      return json(res, 500, { error: 'internal' })
    } finally {
      if (!sharedDocsDiscovery) {
        docShareNotices?.()
        docShareAsks?.reconcile()
      }
      if (googleShare && googleRoute) {
        try { googleShare.review.sweep() } catch { console.error('google sharing: review sweep failed') }
      }
    }
  }
}
