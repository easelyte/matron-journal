// Consent card hold: give the Coordinator a few minutes to decide a card
// before the user is shown it.
//
// Every parked ask (a spawn, a chat invite or join, a file transfer) gets a
// card in its conversation and a mirror item in the user's tracker, where
// it lands in For you. When the Coordinator can decide the ask, most are
// answered within a few minutes, but the item is already in front of the
// user, who ends up racing the Coordinator to tap it. With
// MATRON_CONSENT_CARD_HOLD_MS set, an ask the Coordinator may decide files
// its mirror only once the hold has run out, and only if the ask is still
// waiting then. The card itself is journaled at once as before, so the user
// can still open the conversation and answer it there; the push about it
// waits as long (src/push.js).
//
// An ask the Coordinator can never approve is filed at once, as before:
// the Coordinator is not set, offline or switched off; the account is
// panic-locked; a user-only, protected or private box takes part; an
// integration is in the ask's lineage; or, for a file, the secret scan
// flagged it, the Coordinator sent it, or the Coordinator relayed the work
// while its file approvals are off. These mirror the refusals of
// POST /consent/answer (src/consent-http.js); asks that may or may not pass
// the deeper checks there (the own-ask cause trace, the verifier, the caps)
// are held, and at worst reach the user when the hold ends.
//
// A hold is a row in consent_holds holding what the filing needs, so it
// survives a restart. releaseConsentHolds runs at every sweep tick
// (src/ws.js): it files the mirror of every hold whose time is up or whose
// ask the Coordinator can no longer decide (it went offline, the switch was
// turned off), and drops the hold of every ask that stopped waiting. A hold
// whose mirror was filed keeps its row, marked filed_at, while its ask still
// waits (FILED_HOLD_KEEP_MS at most): after a restart the push pipeline
// reads it to know the card was held (its push may still be due), rather
// than guessing that from timing.
// Nothing here throws: the consent flow must never fail because of it.
import { getConsentEnabled, deviceState, isUserOnlySpawn, isUserOnlyChat, isUserOnlyTransfer, spawnAskInvolvesPrivate, chatAskInvolvesPrivate, transferAskInvolvesPrivate, getTransferConsentEnabled, getOwnBoxTransfersEnabled } from './consent.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { panicLock } from './panic.js'
import { isPrivateDevice } from './db.js'
import { integrationAskRefusal, resolveRelayedAsk } from './cause-hops.js'
import { parseCauses } from './ask-causes.js'
import { getTransfer } from './transfers.js'
import { ownBoxTransfer } from './consent-own-ask.js'
import { fileSpawnConsentItem, fileChatConsentItem } from './consent-items.js'
import { fileTransferConsentItem } from './transfer-consent.js'

// Off unless the operator sets it.
export const CONSENT_CARD_HOLD_MS_DEFAULT = 0

// The Coordinator as the answer route sees it: its conversation, its box,
// and whether that box is private. Null when there is none to decide.
function coordinatorOf({ db, hub, waker }, userId) {
  if (!getConsentEnabled(db, userId) || panicLock(db, userId)) return null
  const convoId = getCoordinatorConvoId(db, userId)
  if (!convoId) return null
  // The answer route takes the Coordinator's answers only from a top-level
  // conversation (src/consent-http.js coordinatorCaller): a child one can
  // decide nothing.
  const convo = db.prepare('SELECT agent_device_id, parent_convo_id FROM conversations WHERE id=? AND owner_user_id=?').get(convoId, userId)
  if (!convo || convo.parent_convo_id != null) return null
  const deviceId = convo.agent_device_id
  if (!Number.isInteger(deviceId)) return null
  if (deviceState({ db, hub, waker }, userId, deviceId) === 'offline') return null
  return { convoId, deviceId, private: isPrivateDevice(db, deviceId) }
}

// The parked ask a hold names, as the answer route would read it, or null
// once it is no longer waiting.
function waitingAsk(db, kind, key) {
  if (kind === 'spawn') return db.prepare("SELECT * FROM agent_spawn_requests WHERE id=? AND state='awaiting_user'").get(key.spawnId) ?? null
  if (kind === 'chat') {
    return db.prepare("SELECT * FROM convo_agents WHERE convo_id=? AND agent_device_id=? AND state='awaiting_user'").get(key.roomId, key.agentDeviceId) ?? null
  }
  const row = getTransfer(db, key.transferId)
  return row && row.consent === 'awaiting_user' && row.phase === 'open' ? row : null
}

// May the Coordinator decide this ask? `row` is the waiting ask (waitingAsk).
// False whenever POST /consent/answer would refuse its approval outright.
export function coordinatorMayDecide(ctx, userId, kind, key, row) {
  try {
    const { db } = ctx
    if (!row) return false
    const coord = coordinatorOf(ctx, userId)
    if (!coord) return false
    if (kind === 'spawn') {
      if (isUserOnlySpawn(db, userId, row)) return false
      if (!coord.private && spawnAskInvolvesPrivate(db, row)) return false
      return !integrationAskRefusal(db, { userId, causes: row.causes, createdAt: row.created_at, convoId: row.from_convo_id, askerDeviceId: row.from_device_id })
    }
    if (kind === 'chat') {
      if (isUserOnlyChat(db, userId, key.roomId, key.agentDeviceId)) return false
      if (!coord.private && chatAskInvolvesPrivate(db, userId, key.roomId, key.agentDeviceId)) return false
      return !integrationAskRefusal(db, { userId, causes: row.causes, createdAt: row.created_at, convoId: row.initiator_convo_id, askerDeviceId: row.initiator_device_id })
    }
    if (row.scan_verdict === 'flagged') return false
    if (isUserOnlyTransfer(db, userId, row)) return false
    if (!coord.private && transferAskInvolvesPrivate(db, userId, row)) return false
    if (integrationAskRefusal(db, { userId, causes: row.causes, createdAt: row.created_at, convoId: row.from_convo_id, askerDeviceId: row.sender_device_id })) return false
    if (getOwnBoxTransfersEnabled(db, userId) && ownBoxTransfer(db, userId, row)) return true
    if (row.from_convo_id === coord.convoId) return false
    if (!getTransferConsentEnabled(db, userId)) {
      const who = { kind: 'agent', userId, deviceId: coord.deviceId }
      if (resolveRelayedAsk(db, { who, userId, causes: parseCauses(row.causes), createdAt: row.created_at, fromConvoId: row.from_convo_id }).relayed) return false
    }
    return true
  } catch (err) {
    console.error('consent hold: could not tell whether the Coordinator may decide; filing at once', err)
    return false
  }
}

// The hold's key in its table, and how to find its ask again.
function holdKey(kind, key) {
  if (kind === 'spawn') return key.spawnId
  if (kind === 'chat') return `${key.roomId}/${key.agentDeviceId}/${key.createdAt}`
  return key.transferId
}

function fileNow(ctx, kind, args) {
  const { db, hub } = ctx
  if (kind === 'spawn') return fileSpawnConsentItem({ db, hub }, args)
  if (kind === 'chat') return fileChatConsentItem({ db, hub }, args)
  const row = getTransfer(db, args.transferId)
  return row ? fileTransferConsentItem({ db, hub }, row) : null
}

// What the filing needs, and how to find the ask again.
function keyOf(db, kind, args) {
  if (kind === 'spawn') return { spawnId: args.spawnId }
  if (kind === 'transfer') return { transferId: args.transferId }
  const createdAt = db.prepare("SELECT created_at FROM convo_agents WHERE convo_id=? AND agent_device_id=? AND state='awaiting_user'").get(args.roomId, args.agentDeviceId)?.created_at
  return { roomId: args.roomId, agentDeviceId: args.agentDeviceId, createdAt }
}

// Hold a freshly parked ask's mirror for the Coordinator, when it may
// decide the ask. Called after the ask is parked and BEFORE its card is
// journaled, so the card's push already finds the hold (src/push.js).
// `args` is what the kind's filing takes: fileSpawnConsentItem's or
// fileChatConsentItem's own argument, or { userId, transferId }.
// → true when held (the caller then files nothing), false when the caller
// must file the mirror now, as before.
export function holdConsentCard(ctx, kind, args, { holdMs = 0, now = Date.now() } = {}) {
  if (!(holdMs > 0)) return false
  const { db } = ctx
  try {
    const key = keyOf(db, kind, args)
    if (!coordinatorMayDecide(ctx, args.userId, kind, key, waitingAsk(db, kind, key))) return false
    return db.prepare('INSERT OR IGNORE INTO consent_holds(kind, ask_key, user_id, due_at, args, created_at) VALUES(?,?,?,?,?,?)')
      .run(kind, holdKey(kind, key), args.userId, now + holdMs, JSON.stringify({ key, args }), now).changes === 1
  } catch (err) {
    console.error('consent hold: could not hold the card; filing at once', err)
    return false
  }
}

// Hold the mirror, or file it now. For a file transfer, which has no card
// of its own to order against. → { held: true } or { item } (item null on
// a filing failure, as before).
export function fileOrHoldConsentItem(ctx, kind, args, opts = {}) {
  if (holdConsentCard(ctx, kind, args, opts)) return { held: true }
  return { item: fileNow(ctx, kind, args) }
}

// Is this ask's card being held? For the push pipeline (src/push.js), which
// holds the card's push until the same time. → the due time, or null.
export function consentHoldDue(db, kind, key) {
  try {
    const k = kind === 'chat'
      ? (() => {
          const createdAt = db.prepare("SELECT created_at FROM convo_agents WHERE convo_id=? AND agent_device_id=? AND state='awaiting_user'").get(key.roomId, key.agentDeviceId)?.created_at
          return createdAt == null ? null : holdKey('chat', { ...key, createdAt })
        })()
      : holdKey(kind, key)
    if (k == null) return null
    return db.prepare('SELECT due_at FROM consent_holds WHERE kind=? AND ask_key=? AND filed_at IS NULL').get(kind, k)?.due_at ?? null
  } catch (err) {
    console.error('consent hold: lookup failed', err)
    return null
  }
}

// When the card's held mirror was filed, if it was held and filed within
// FILED_HOLD_KEEP_MS. For the push pipeline after a restart. → ms, or null.
export function consentHoldFiledAt(db, kind, key) {
  try {
    const k = kind === 'chat'
      ? (() => {
          const createdAt = db.prepare("SELECT created_at FROM convo_agents WHERE convo_id=? AND agent_device_id=? AND state='awaiting_user'").get(key.roomId, key.agentDeviceId)?.created_at
          return createdAt == null ? null : holdKey('chat', { ...key, createdAt })
        })()
      : holdKey(kind, key)
    if (k == null) return null
    return db.prepare('SELECT filed_at FROM consent_holds WHERE kind=? AND ask_key=? AND filed_at IS NOT NULL').get(kind, k)?.filed_at ?? null
  } catch (err) {
    console.error('consent hold: lookup failed', err)
    return null
  }
}

// Has the ask a mirror already? (A filing that committed before a restart
// cut the hold's removal short, or one another path made.)
function askHasMirror(db, kind, key) {
  if (kind === 'spawn') return !!db.prepare('SELECT item_id FROM agent_spawn_requests WHERE id=?').get(key.spawnId)?.item_id
  // A renewed chat row keeps the item_id of the ask before it, whose mirror
  // was closed when that ask was answered or expired: only an open mirror
  // is this ask's.
  if (kind === 'chat') {
    return !!db.prepare(`SELECT 1 FROM convo_agents ca JOIN items i ON i.id = ca.item_id
      WHERE ca.convo_id=? AND ca.agent_device_id=? AND i.state='open'`).get(key.roomId, key.agentDeviceId)
  }
  return !!getTransfer(db, key.transferId)?.item_id
}

// A filing that keeps failing is tried at every sweep this many times, then
// only every HOLD_SLOW_RETRY_EVERY sweeps (about ten minutes) for as long as
// the ask waits: the hold is never given up while its mirror is missing.
// Meanwhile the card in its conversation, and the Coordinator, can still
// answer the ask.
export const HOLD_FILING_ATTEMPTS_MAX = 10
export const HOLD_SLOW_RETRY_EVERY = 10
// A filed hold's row (filed_at set) is kept while its ask still waits, since
// its push may be due as late as the push hold allows, and only matters
// while the ask waits; it goes once the ask stops waiting, and at the
// latest after FILED_HOLD_KEEP_MS.
export const FILED_HOLD_KEEP_MS = 24 * 60 * 60 * 1000

// One pass over the holds (every sweep tick). An ask that stopped waiting
// loses its hold with nothing filed: the Coordinator, or the user on the
// card, answered it. A hold whose time is up, or whose ask the Coordinator
// can no longer decide, files its mirror, and loses the hold only once the
// mirror exists: a failed filing is tried again at the next sweep.
// → { filed, dropped }.
export function releaseConsentHolds(ctx, { now = Date.now() } = {}) {
  const { db } = ctx
  let filed = 0
  let dropped = 0
  let rows = []
  try {
    db.prepare('DELETE FROM consent_holds WHERE filed_at IS NOT NULL AND filed_at < ?').run(now - FILED_HOLD_KEEP_MS)
    for (const h of db.prepare('SELECT kind, ask_key, args FROM consent_holds WHERE filed_at IS NOT NULL').all()) {
      let key = null
      try { key = JSON.parse(h.args).key } catch { key = null }
      const row = key ? waitingAsk(db, h.kind, key) : null
      if (!row || (h.kind === 'chat' && row.created_at !== key.createdAt)) db.prepare('DELETE FROM consent_holds WHERE kind=? AND ask_key=?').run(h.kind, h.ask_key)
    }
    rows = db.prepare('SELECT kind, ask_key, user_id, due_at, args, attempts FROM consent_holds WHERE filed_at IS NULL ORDER BY due_at').all()
  } catch (err) {
    console.error('consent hold: reading the holds failed', err)
    return { filed, dropped }
  }
  const del = db.prepare('DELETE FROM consent_holds WHERE kind=? AND ask_key=?')
  const done = db.prepare('UPDATE consent_holds SET filed_at=? WHERE kind=? AND ask_key=?')
  const failed = db.prepare('UPDATE consent_holds SET attempts=attempts+1 WHERE kind=? AND ask_key=?')
  for (const h of rows) {
    try {
      const { key, args } = JSON.parse(h.args)
      const row = waitingAsk(db, h.kind, key)
      // A renewed chat row (a fresh ask after a deny or an expiry) is a
      // different ask: the hold was for the old one.
      const same = row && (h.kind !== 'chat' || row.created_at === key.createdAt)
      if (!same) { del.run(h.kind, h.ask_key); dropped += 1; continue }
      if (h.due_at > now && coordinatorMayDecide(ctx, h.user_id, h.kind, key, row)) continue
      // Past the fast retries, try only every HOLD_SLOW_RETRY_EVERY sweeps.
      const slow = h.attempts >= HOLD_FILING_ATTEMPTS_MAX
      if (slow && (h.attempts - HOLD_FILING_ATTEMPTS_MAX) % HOLD_SLOW_RETRY_EVERY !== HOLD_SLOW_RETRY_EVERY - 1) {
        failed.run(h.kind, h.ask_key)
        continue
      }
      if (fileNow(ctx, h.kind, args) || askHasMirror(db, h.kind, key)) {
        done.run(now, h.kind, h.ask_key)
        filed += 1
      } else {
        failed.run(h.kind, h.ask_key)
        if (h.attempts + 1 === HOLD_FILING_ATTEMPTS_MAX) {
          console.error(`consent hold: filing the ${h.kind} card ${h.ask_key} failed ${HOLD_FILING_ATTEMPTS_MAX} times; trying every ${HOLD_SLOW_RETRY_EVERY} sweeps while the ask waits (it can still be answered in its conversation)`)
        }
      }
    } catch (err) {
      console.error('consent hold: releasing a hold failed', err)
    }
  }
  if (filed || dropped) console.log(`consent holds: filed ${filed} card(s) the Coordinator left, dropped ${dropped} answered in time`)
  return { filed, dropped }
}
