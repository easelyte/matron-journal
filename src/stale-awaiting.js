// Stale "awaiting agent" sweep: an item the user answered hands the ball to
// the agent that owns it (addComment). When that agent can no longer be
// reached (its conversation is gone or archived, its box was removed, or
// its box has been offline for a while and this journal cannot wake it) the
// item sits "awaiting agent" for ever and drops out of the user's For you
// list. Every
// STALE_AWAITING_INTERVAL_MS, this finds such items. When the owner is gone
// for good and the user's Coordinator can be reached, the Coordinator takes
// the item over and hears the user's words on it
// (src/coordinator-takeover.js). Otherwise the item goes back to the user
// with a line saying why.
//
// An item qualifies when all of these hold:
//   - open, awaiting 'agent', not a decision, not a consent mirror, not
//     filed by another person's agent (a contributor: their session is not
//     ours to see), no hand-over in flight;
//   - not an integration's item waiting for a live owner (pending_owner,
//     src/integration-owner.js): its owner is the integration's feed, or a
//     Coordinator whose bridge does not frame integration text, which looks
//     unreachable but is waiting on purpose, the user's reply held for the
//     Coordinator. A flag the journal sets, never one an integration
//     could set itself;
//   - the user has said something on it (a reply, a tap, or filing it): an
//     agent's own backlog task awaits its agent by design and is left alone;
//   - its last activity is at least STALE_AWAITING_AFTER_MS old but within
//     maxAgeMs (default STALE_AWAITING_MAX_AGE_MS, 14 days): older items are
//     left alone, so a first deploy does not dig up a long backlog;
//   - nothing has happened on it for STALE_AWAITING_AFTER_MS: no comment,
//     status change or edit by anyone;
//   - none of its labels is a hold label (MATRON_STALE_AWAITING_HOLD_LABELS,
//     none by default; see parseHoldLabels);
//   - its owner can no longer be reached: the conversation is missing or
//     archived, it is a run that has finished for good (a Codex child run
//     with an outcome), its box is no longer one of the user's devices
//     (revoked or signed out), or its agent box has no live connection,
//     its bridge has not reported for STALE_AWAITING_OFFLINE_MS and this
//     journal cannot wake it.
// A session on a connected box keeps its item whatever its state: running,
// idle or idle-reaped, its bridge resumes it when there is something to do,
// and an agent may rightly be waiting on something outside the tracker. A
// session stalled on a usage limit is paused, not gone, and keeps it too.
//
// A box that is offline but that this journal can wake (MATRON_WAKE_CMD set,
// the box's name one the wake command takes, and no wake refused since the
// box was last seen) is only asleep: the next message for it wakes it. The sweep never wakes a
// box itself, so an idle box that sleeps and wakes in cycles costs nothing.
// A box it cannot wake, but whose bridge reported less than
// STALE_AWAITING_OFFLINE_MS ago (a laptop shut for the night, a server
// switched off overnight), is expected back by itself and keeps its items
// too, except one so close to the age limit that the sweep might never look
// at it again after the wait (STALE_AWAITING_SPARE_MS): that one goes back
// now.
import { appendAndBroadcast } from './journal.js'
import { isWakeableAgent, WAKE_REFUSAL_TTL_MS } from './wake.js'
import { getItem, insertComment } from './items.js'
import { itemMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { notifyGrantees } from './sharing-events.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { takeOver, TAKEOVER_REASONS } from './coordinator-takeover.js'
import { deliverReleased } from './integration-owner.js'
import { timed } from './stall-log.js'

export const STALE_AWAITING_INTERVAL_MS = 15 * 60000
export const STALE_AWAITING_AFTER_MS = 12 * 3600000
// Items last active longer ago than this are never handed back.
// MATRON_STALE_AWAITING_MAX_AGE_DAYS overrides it.
export const STALE_AWAITING_MAX_AGE_MS = 14 * 86400000
// An offline box this journal cannot wake counts as unreachable only once its
// bridge has not reported for this long (box_status, a heartbeat every few
// minutes while it is connected). MATRON_STALE_AWAITING_OFFLINE_HOURS
// overrides it; 0 means at once.
export const STALE_AWAITING_OFFLINE_MS = 24 * 3600000
// An item is kept for a box expected back only if the wait ends at least this
// long before the item's age limit, and an item this close to the limit is not
// held up by the cap below: one sweep in its last day is enough. A day, not a
// sweep or two, so a journal that is down for a while still gets that sweep.
export const STALE_AWAITING_SPARE_MS = 24 * 3600000
// At most this many items go back to one user per pass, newest first, so a
// backlog comes back a few at a time. Items within STALE_AWAITING_SPARE_MS of
// the age limit go back on top of these.
export const STALE_AWAITING_PER_USER_CAP = 5
// After a journal restart the bridges take a moment to reconnect; until then
// every box looks offline. The first pass waits this long.
export const STALE_AWAITING_INITIAL_DELAY_MS = 10 * 60000
export const STALE_AWAITING_NOTE = "Waiting on an agent that can't be reached, so this is back with you."
const JOURNAL = 'journal'

const LAST_USER_INPUT = `COALESCE((SELECT MAX(created_at) FROM item_comments u WHERE u.item_id = i.id AND u.author='user'),
    CASE WHEN i.created_by='user' THEN i.created_at END)`
const LAST_ACTIVITY = `MAX(i.updated_at, i.created_at, COALESCE((SELECT MAX(created_at) FROM item_comments a WHERE a.item_id = i.id), 0))`

// The kind of the device row of `deviceSql`, the owner's box: null when the
// row is gone (revoked or signed out).
const BOX_KIND = (deviceSql, userSql) => `(SELECT d.kind FROM devices d WHERE d.id = ${deviceSql} AND d.user_id = ${userSql})`
const STALL = (convoSql) => `(SELECT json_extract(s.status, '$.stall.kind') FROM conversation_status s WHERE s.convo_id = ${convoSql})`

// Candidates by the item's own history; the owner check is done per row.
export function staleCandidates(db, now = Date.now(), afterMs = STALE_AWAITING_AFTER_MS, maxAgeMs = STALE_AWAITING_MAX_AGE_MS) {
  const cutoff = now - afterMs
  return db.prepare(`
    SELECT ${LAST_ACTIVITY} AS last_activity, i.id, i.user_id, i.labels, i.origin_device_id, i.origin_convo_id,
      c.id AS convo_id, c.session_state, c.session_outcome, c.agent_device_id,
      ${BOX_KIND('COALESCE(c.agent_device_id, i.origin_device_id)', 'i.user_id')} AS owner_box_kind,
      ${STALL('c.id')} AS stall
    FROM items i
    LEFT JOIN conversations c ON c.id = i.origin_convo_id AND c.owner_user_id = i.user_id
    WHERE i.state='open' AND i.awaiting='agent' AND i.kind <> 'decision' AND i.consent IS NULL
      AND i.contributor_user_id IS NULL AND i.contributor_grant_id IS NULL
      AND i.pending_owner = 0
      AND NOT EXISTS (SELECT 1 FROM item_handovers h WHERE h.item_id = i.id AND h.state IN ('awaiting_user','offered'))
      AND ${LAST_USER_INPUT} IS NOT NULL
      AND ${LAST_ACTIVITY} <= ? AND ${LAST_ACTIVITY} >= ?
    ORDER BY last_activity DESC, i.num DESC`).all(cutoff, now - maxAgeMs)
}

const online = (hub, userId, deviceId) =>
  deviceId != null && hub.connsOf(userId).some((c) => c.deviceId === deviceId && c.ws.readyState === 1)

// Hold labels: labels that mark an item its agent is keeping on purpose, so
// the sweep leaves it alone. Set with MATRON_STALE_AWAITING_HOLD_LABELS, a
// comma-separated list; none by default. Each entry is matched without
// regard to case:
//   parked            the label exactly;
//   waiting-on-*      any label starting with "waiting-on-";
//   revisit:<date>    any label starting with "revisit:", holding while the
//                     date after it is still ahead. A bare YYYY-MM-DD holds
//                     to the end of that day (UTC) and must be a real
//                     day (2026-02-30 does not parse); anything else goes
//                     through Date.parse, and a date that does not parse
//                     holds (the agent meant to keep the item).
const DATE_SUFFIX = '<date>'
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

export function parseHoldLabels(raw) {
  if (raw == null) return []
  return String(raw).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean).map((e) => {
    if (e.endsWith(DATE_SUFFIX) && e.length > DATE_SUFFIX.length) return { kind: 'date', prefix: e.slice(0, -DATE_SUFFIX.length) }
    if (e.endsWith('*') && e.length > 1) return { kind: 'prefix', prefix: e.slice(0, -1) }
    return { kind: 'exact', value: e }
  })
}

// When a revisit date stops holding, or NaN when it does not parse. A bare
// YYYY-MM-DD must name a real day: Date.parse rolls 2026-02-30 over to
// 2 March, so the parsed day is checked against the one written.
function holdEnd(d) {
  if (!DATE_ONLY.test(d)) return Date.parse(d)
  const start = Date.parse(`${d}T00:00:00Z`)
  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== d) return NaN
  return start + 86400000
}

// True when one of the item's labels matches a hold label.
export function heldByLabels(labels, holds, now = Date.now()) {
  if (!holds || holds.length === 0) return false
  let list = labels
  if (typeof list === 'string') { try { list = JSON.parse(list) } catch { list = [] } }
  if (!Array.isArray(list)) return false
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const l = raw.trim().toLowerCase()
    for (const h of holds) {
      if (h.kind === 'exact' && l === h.value) return true
      if (h.kind === 'prefix' && l.startsWith(h.prefix)) return true
      if (h.kind === 'date' && l.startsWith(h.prefix)) {
        const d = l.slice(h.prefix.length).trim()
        const at = holdEnd(d)
        if (!Number.isFinite(at) || at > now) return true
      }
    }
  }
  return false
}

// Why the owner counts as unreachable, or null when it can still pick the
// item up. 'gone', 'archived', 'finished' and 'box_gone' are for good
// (coordinator-takeover.js TAKEOVER_REASONS); 'offline' may pass, and the
// caller still asks whether the box is only asleep (wakeable) or expected
// back (expectedBackUntil).
export function notRunningReason(hub, row) {
  if (row.convo_id == null) return 'gone'
  if (row.session_state === 'archived') return 'archived'
  // A run that ended with an outcome (a finished Codex child run) is
  // terminal: its bridge never gives it another turn.
  if (row.session_state === 'done' && row.session_outcome != null) return 'finished'
  // The box's device row is gone (revoked or signed out): nothing can
  // connect as it or wake it, and a stall it reported will never clear.
  // `owner_box_kind` is null exactly then (undefined: not asked).
  if (row.owner_box_kind === null) return 'box_gone'
  // Stalled on a usage limit: its bridge carries on by itself once the
  // limit resets (stall-wake.js), so it is paused, not gone.
  if (row.stall != null) return null
  // On a connected box any session, idle or reaped, can be resumed.
  if (!online(hub, row.user_id, row.agent_device_id ?? row.origin_device_id)) return 'offline'
  return null
}

// Hand one item back. Re-checked inside the write, so an agent that answered
// between the query and here keeps its answer. Returns {item, comment} or null.
export function handBack(db, { userId, itemId, reason, now = Date.now() }) {
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM items WHERE id=? AND user_id=? AND state='open' AND awaiting='agent'").get(itemId, userId)
    if (!row) return null
    db.prepare("UPDATE items SET awaiting='user', updated_at=? WHERE id=?").run(now, itemId)
    const comment = insertComment(db, {
      itemId, userId, author: 'agent', deviceId: 0, kind: 'status', body: STALE_AWAITING_NOTE, attachments: [],
      meta: { from: { state: 'open', resolution: null, awaiting: 'agent' }, to: { state: 'open', resolution: null, awaiting: 'user' }, stale_owner: reason },
      idemKey: null, now,
    })
    return { item: getItem(db, userId, itemId), comment }
  })()
}

// Can this journal wake the owner's box? Same rule as every other wake.
// A refused wake counts here until the box is next seen, not only for the
// usual WAKE_REFUSAL_TTL_MS: refusals are recorded only when something tries
// a wake, so a dead box would otherwise look asleep again a day later.
// Inside WAKE_REFUSAL_TTL_MS it counts even if the box has been seen since,
// because the wakes themselves still honour it then and would not start it.
function wakeable(db, waker, userId, deviceId, now) {
  if (!waker || !waker.enabled) return false
  const dev = agentBox(db, userId, deviceId)
  if (!dev || wakeRefused(dev, now)) return false
  return isWakeableAgent(db, userId, { ...dev, wake_refused_at: null }, now)
}

function agentBox(db, userId, deviceId) {
  if (!Number.isInteger(deviceId)) return null
  const dev = db.prepare('SELECT name, kind, wake_refused_at, last_seen_at FROM devices WHERE id=? AND user_id=?').get(deviceId, userId)
  return dev?.kind === 'agent' ? dev : null
}

function wakeRefused(dev, now) {
  const refused = dev.wake_refused_at
  return refused != null && (now - refused < WAKE_REFUSAL_TTL_MS || dev.last_seen_at == null || dev.last_seen_at < refused)
}

// Until when the owner's offline box is expected back by itself (it is likely
// off for the night): `offlineMs` after its bridge's last report. Only a
// connected bridge writes device_status, and only it can pick work up;
// last_seen_at also moves with any call made with the box's token, so a box
// whose scripts outlive its bridge would be expected for ever. 0 for a box
// that never reported, or whose wake was refused (something tried to start
// it and could not).
function expectedBackUntil(db, userId, deviceId, now, offlineMs) {
  if (!(offlineMs > 0)) return 0
  const dev = agentBox(db, userId, deviceId)
  if (!dev || wakeRefused(dev, now)) return 0
  const report = db.prepare('SELECT reported_at FROM device_status WHERE device_id=?').get(deviceId)
  return report ? report.reported_at + offlineMs : 0
}

// The user's Coordinator as {convoId, deviceId} when the journal can reach
// it: by the same rule as any owner (notRunningReason, and an offline box
// must be wakeable), on one of the user's agent boxes. null otherwise.
export function reachableCoordinator(db, hub, waker, userId, now = Date.now()) {
  const convoId = getCoordinatorConvoId(db, userId)
  if (!convoId) return null
  const c = db.prepare(`SELECT c.id AS convo_id, c.system, c.session_state, c.session_outcome, c.agent_device_id,
      ${BOX_KIND('c.agent_device_id', 'c.owner_user_id')} AS owner_box_kind, ${STALL('c.id')} AS stall
    FROM conversations c WHERE c.id=? AND c.owner_user_id=?`).get(convoId, userId)
  if (!c || c.system != null || c.agent_device_id == null || c.owner_box_kind !== 'agent') return null
  const reason = notRunningReason(hub, { ...c, user_id: userId, origin_device_id: null })
  if (reason === 'offline' ? !wakeable(db, waker, userId, c.agent_device_id, now) : reason) return null
  return { convoId, deviceId: c.agent_device_id }
}

const userSender = (db, userId) => `user:${db.prepare('SELECT name FROM users WHERE id=?').get(userId)?.name ?? userId}`

// One pass. Returns the number of items moved: handed back to the user or
// taken over by the Coordinator.
export function runStaleAwaiting({ db, hub, waker = null, holdLabels = [], maxAgeMs = STALE_AWAITING_MAX_AGE_MS, offlineMs = STALE_AWAITING_OFFLINE_MS, perUserCap = STALE_AWAITING_PER_USER_CAP, log = console }, now = Date.now()) {
  let rows = []
  try { rows = staleCandidates(db, now, STALE_AWAITING_AFTER_MS, maxAgeMs) } catch (err) {
    try { log.error(`stale-awaiting: query failed: ${err?.message || err}`) } catch { /* never throw from a timer */ }
    return 0
  }
  let moved = 0
  let taken = 0
  const perUser = new Map()
  // The user's reachable Coordinator, looked up once a pass.
  const coordinators = new Map()
  const coordinatorOf = (userId) => {
    if (!coordinators.has(userId)) coordinators.set(userId, reachableCoordinator(db, hub, waker, userId, now))
    return coordinators.get(userId)
  }
  for (const row of rows) {
    // One item's failure must not cost the others.
    try {
      // Close to the age limit, waiting for a later pass could mean never,
      // so the cap does not hold such an item up. Newest first, these come
      // after all the others and take none of their places.
      const lastDay = row.last_activity + maxAgeMs - now <= STALE_AWAITING_SPARE_MS
      if (!lastDay && (perUser.get(row.user_id) ?? 0) >= perUserCap) continue
      if (heldByLabels(row.labels, holdLabels, now)) continue
      const reason = notRunningReason(hub, row)
      if (!reason) continue
      // Asleep, not gone: a box this journal can wake is reachable, and one
      // that reported recently is expected back. The second kind keeps an
      // item only if the wait ends well before the item's age limit.
      if (reason === 'offline') {
        const boxId = row.agent_device_id ?? row.origin_device_id
        if (wakeable(db, waker, row.user_id, boxId, now)) continue
        const until = expectedBackUntil(db, row.user_id, boxId, now, offlineMs)
        if (now < until && until + STALE_AWAITING_SPARE_MS <= row.last_activity + maxAgeMs) continue
      }
      // Gone for good: the Coordinator takes it over when it can be
      // reached. Committed before anything is broadcast.
      const target = TAKEOVER_REASONS.has(reason) ? coordinatorOf(row.user_id) : null
      const took = target && takeOver(db, { userId: row.user_id, itemId: row.id, fromConvoId: row.origin_convo_id, target, reason, sender: userSender(db, row.user_id), now })
      if (took) {
        moved += 1
        taken += 1
        perUser.set(row.user_id, (perUser.get(row.user_id) ?? 0) + 1)
        try { deliverReleased({ db, hub, waker }, { fan: took.fan, turns: took.turns }) } catch (err) {
          log.error(`stale-awaiting: delivery for ${row.id} failed (the move already committed): ${err?.message || err}`)
        }
        if (took.item.mission_id && !took.item.private) {
          try { notifyGrantees({ db, hub }, took.item.mission_id, 'item', took.item.id) } catch (err) { log.error('stale-awaiting: grantee notify failed', err) }
        }
        continue
      }
      const out = handBack(db, { userId: row.user_id, itemId: row.id, reason, now })
      if (!out) continue
      moved += 1
      perUser.set(row.user_id, (perUser.get(row.user_id) ?? 0) + 1)
      try {
        appendAndBroadcast(db, hub, {
          userId: row.user_id, convoId: out.item.origin_convo_id, sender: JOURNAL, type: ITEM_EVENT_TYPE,
          payload: itemMarkerPayload({ item: out.item, action: 'updated', by: 'agent', comment: out.comment }),
        })
      } catch (err) {
        log.error(`stale-awaiting: marker for ${row.id} failed (item write already committed): ${err?.message || err}`)
      }
      if (out.item.mission_id && !out.item.private) {
        try { notifyGrantees({ db, hub }, out.item.mission_id, 'item', out.item.id) } catch (err) { log.error('stale-awaiting: grantee notify failed', err) }
      }
    } catch (err) {
      try { log.error(`stale-awaiting: item ${row.id} failed: ${err?.message || err}`) } catch { /* never throw from a timer */ }
    }
  }
  if (moved - taken) log.log?.(`stale-awaiting: handed ${moved - taken} item(s) back to the user`)
  if (taken) log.log?.(`stale-awaiting: the Coordinator took over ${taken} item(s) whose owner is gone`)
  return moved
}

// The age limit from MATRON_STALE_AWAITING_MAX_AGE_DAYS (a positive number of
// days), else the default.
export function resolveMaxAgeMs(raw) {
  if (raw == null || raw === '') return STALE_AWAITING_MAX_AGE_MS
  const days = Number(raw)
  if (!Number.isFinite(days) || days <= 0) {
    console.error(`stale-awaiting: MATRON_STALE_AWAITING_MAX_AGE_DAYS=${JSON.stringify(raw)} is not a positive number; using 14`)
    return STALE_AWAITING_MAX_AGE_MS
  }
  return days * 86400000
}

// The time offline from MATRON_STALE_AWAITING_OFFLINE_HOURS (hours, 0 for at
// once), else the default.
export function resolveOfflineMs(raw) {
  if (raw == null || raw === '') return STALE_AWAITING_OFFLINE_MS
  const hours = Number(raw)
  if (!Number.isFinite(hours) || hours < 0) {
    console.error(`stale-awaiting: MATRON_STALE_AWAITING_OFFLINE_HOURS=${JSON.stringify(raw)} is not a number of hours; using 24`)
    return STALE_AWAITING_OFFLINE_MS
  }
  return hours * 3600000
}

export function startStaleAwaitingSweep({ db, hub, waker = null, enabled = true, intervalMs = STALE_AWAITING_INTERVAL_MS, initialDelayMs = STALE_AWAITING_INITIAL_DELAY_MS, maxAgeMs = resolveMaxAgeMs(process.env.MATRON_STALE_AWAITING_MAX_AGE_DAYS), offlineMs = resolveOfflineMs(process.env.MATRON_STALE_AWAITING_OFFLINE_HOURS), holdLabels = parseHoldLabels(process.env.MATRON_STALE_AWAITING_HOLD_LABELS), log = console } = {}) {
  const run = (now) => runStaleAwaiting({ db, hub, waker, holdLabels, maxAgeMs, offlineMs, log }, now)
  if (!enabled) return { stop() {}, run }
  let interval = null
  const first = setTimeout(() => {
    timed('stale awaiting sweep', run)
    interval = setInterval(() => timed('stale awaiting sweep', run), intervalMs)
    if (typeof interval.unref === 'function') interval.unref()
  }, initialDelayMs)
  if (typeof first.unref === 'function') first.unref()
  return { stop() { clearTimeout(first); if (interval) clearInterval(interval) }, run }
}
