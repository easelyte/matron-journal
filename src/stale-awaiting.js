// Stale "awaiting agent" sweep: an item the user answered hands the ball to
// the agent that owns it (addComment). When that agent is not running (its
// conversation is done or gone, its box is offline, or it never woke for the
// reply) the item sits "awaiting agent" for ever and drops out of the user's
// For you list. Every STALE_AWAITING_INTERVAL_MS, this hands such items back
// to the user with a line saying why.
//
// An item qualifies when all of these hold:
//   - open, awaiting 'agent', not a decision, not a consent mirror, not
//     filed by another person's agent (a contributor: their session is not
//     ours to see), no hand-over in flight;
//   - the user has said something on it (a reply, a tap, or filing it): an
//     agent's own backlog task awaits its agent by design and is left alone;
//   - its last activity is at least STALE_AWAITING_AFTER_MS old but within
//     maxAgeMs (default STALE_AWAITING_MAX_AGE_MS, 14 days): older items are
//     left alone, so a first deploy does not dig up a long backlog;
//   - nothing has happened on it for STALE_AWAITING_AFTER_MS: no comment,
//     status change or edit by anyone;
//   - its owner conversation is not running: missing, done or archived; or
//     its agent box has no live connection; or it is waiting and has not
//     started a turn since the user's last word (the wake never reached it).
// A running session on a connected box, and a session stalled on a usage
// limit, are never touched, however long it has been quiet.
//
// A session that is only asleep keeps its item. An idle-reaped session on a
// connected box is resumed by its bridge when the reply reaches it as a
// turn, so it counts as not running only when no turn has started since the
// user's last word. A box that is offline but that this journal can wake
// (MATRON_WAKE_CMD set, and the box's name one the wake command takes) is
// woken first; its item goes back to the user only if, STALE_AWAITING_WAKE_GRACE_MS
// after that wake, the box is still offline or the session has still not
// taken a turn. Wake attempts are remembered in memory, so a journal restart
// starts the grace again.
import { appendAndBroadcast } from './journal.js'
import { wakeIfOffline, isWakeableAgent } from './wake.js'
import { getItem, insertComment } from './items.js'
import { itemMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { notifyGrantees } from './sharing-events.js'

export const STALE_AWAITING_INTERVAL_MS = 15 * 60000
export const STALE_AWAITING_AFTER_MS = 12 * 3600000
// Items last active longer ago than this are never handed back.
// MATRON_STALE_AWAITING_MAX_AGE_DAYS overrides it.
export const STALE_AWAITING_MAX_AGE_MS = 14 * 86400000
// At most this many items go back to one user per pass, newest first, so a
// backlog comes back a few at a time.
export const STALE_AWAITING_PER_USER_CAP = 5
// After a journal restart the bridges take a moment to reconnect; until then
// every box looks offline. The first pass waits this long.
export const STALE_AWAITING_INITIAL_DELAY_MS = 10 * 60000
// How long a woken box gets to reconnect and take the turn before its item
// goes back to the user.
export const STALE_AWAITING_WAKE_GRACE_MS = 60 * 60000
export const STALE_AWAITING_NOTE = "Waiting on an agent that isn't running, so this is back with you."
const JOURNAL = 'journal'

const LAST_USER_INPUT = `COALESCE((SELECT MAX(created_at) FROM item_comments u WHERE u.item_id = i.id AND u.author='user'),
    CASE WHEN i.created_by='user' THEN i.created_at END)`
const LAST_ACTIVITY = `MAX(i.updated_at, i.created_at, COALESCE((SELECT MAX(created_at) FROM item_comments a WHERE a.item_id = i.id), 0))`

// Candidates by the item's own history; the owner check is done per row.
export function staleCandidates(db, now = Date.now(), afterMs = STALE_AWAITING_AFTER_MS, maxAgeMs = STALE_AWAITING_MAX_AGE_MS) {
  const cutoff = now - afterMs
  return db.prepare(`
    SELECT ${LAST_ACTIVITY} AS last_activity, i.id, i.user_id, i.origin_device_id, i.turn_requested_at,
      ${LAST_USER_INPUT} AS last_user_input,
      c.id AS convo_id, c.session_state, c.agent_device_id, c.turn_started_at,
      (SELECT json_extract(s.status, '$.stall.kind') FROM conversation_status s WHERE s.convo_id = c.id) AS stall
    FROM items i
    LEFT JOIN conversations c ON c.id = i.origin_convo_id AND c.owner_user_id = i.user_id
    WHERE i.state='open' AND i.awaiting='agent' AND i.kind <> 'decision' AND i.consent IS NULL
      AND i.contributor_user_id IS NULL AND i.contributor_grant_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM item_handovers h WHERE h.item_id = i.id AND h.state IN ('awaiting_user','offered'))
      AND ${LAST_USER_INPUT} IS NOT NULL
      AND ${LAST_ACTIVITY} <= ? AND ${LAST_ACTIVITY} >= ?
    ORDER BY last_activity DESC, i.num DESC`).all(cutoff, now - maxAgeMs)
}

const online = (hub, userId, deviceId) =>
  deviceId != null && hub.connsOf(userId).some((c) => c.deviceId === deviceId && c.ws.readyState === 1)

// Why the owner counts as not running, or null when it may still be at work.
export function notRunningReason(hub, row) {
  if (row.convo_id == null) return 'gone'
  if (row.session_state === 'done' || row.session_state === 'archived') return row.session_state
  // Stalled on a usage limit: its bridge carries on by itself once the
  // limit resets (stall-wake.js), so it is paused, not gone.
  if (row.stall != null) return null
  if (!online(hub, row.user_id, row.agent_device_id ?? row.origin_device_id)) return 'offline'
  if (row.session_state === 'waiting') {
    const asked = row.turn_requested_at ?? row.last_user_input
    if (row.turn_started_at == null || row.turn_started_at < asked) return 'not_woken'
  }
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
function wakeable(db, waker, userId, deviceId, now) {
  if (!waker || !waker.enabled || !Number.isInteger(deviceId)) return false
  const dev = db.prepare('SELECT name, kind, wake_refused_at FROM devices WHERE id=? AND user_id=?').get(deviceId, userId)
  return !!dev && dev.kind === 'agent' && isWakeableAgent(db, userId, dev, now)
}

// One pass. Returns the number of items handed back. `wakes` maps item id to
// when this sweep woke its owner's box (kept across passes by the caller).
export function runStaleAwaiting({ db, hub, waker = null, wakes = new Map(), maxAgeMs = STALE_AWAITING_MAX_AGE_MS, perUserCap = STALE_AWAITING_PER_USER_CAP, log = console }, now = Date.now()) {
  let rows = []
  try { rows = staleCandidates(db, now, STALE_AWAITING_AFTER_MS, maxAgeMs) } catch (err) {
    try { log.error(`stale-awaiting: query failed: ${err?.message || err}`) } catch { /* never throw from a timer */ }
    return 0
  }
  // Forget wakes for items that are no longer candidates.
  const ids = new Set(rows.map((r) => r.id))
  for (const id of wakes.keys()) if (!ids.has(id)) wakes.delete(id)
  let moved = 0
  const perUser = new Map()
  for (const row of rows) {
    // One item's failure must not cost the others.
    try {
      if ((perUser.get(row.user_id) ?? 0) >= perUserCap) continue
      const reason = notRunningReason(hub, row)
      if (!reason) { wakes.delete(row.id); continue }
      // Asleep, not gone: wake the box and give it time before handing back.
      const deviceId = row.agent_device_id ?? row.origin_device_id
      // A box this sweep woke keeps the whole grace, also once it has
      // reconnected but not yet taken the turn (reason 'not_woken').
      const wokeAt = wakes.get(row.id)
      if (wokeAt != null && now - wokeAt < STALE_AWAITING_WAKE_GRACE_MS) continue
      // Only an offline box can be woken; a connected one that never took the
      // turn has nothing to wake.
      if (wokeAt == null && reason === 'offline' && wakeable(db, waker, row.user_id, deviceId, now)) {
        wakeIfOffline({ db, hub, waker }, row.user_id, deviceId)
        wakes.set(row.id, now)
        continue
      }
      wakes.delete(row.id)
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
  if (moved) log.log?.(`stale-awaiting: handed ${moved} item(s) back to the user`)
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

export function startStaleAwaitingSweep({ db, hub, waker = null, enabled = true, intervalMs = STALE_AWAITING_INTERVAL_MS, initialDelayMs = STALE_AWAITING_INITIAL_DELAY_MS, maxAgeMs = resolveMaxAgeMs(process.env.MATRON_STALE_AWAITING_MAX_AGE_DAYS), log = console } = {}) {
  const wakes = new Map()
  const run = (now) => runStaleAwaiting({ db, hub, waker, wakes, maxAgeMs, log }, now)
  if (!enabled) return { stop() {}, run }
  let interval = null
  const first = setTimeout(() => {
    run()
    interval = setInterval(() => run(), intervalMs)
    if (typeof interval.unref === 'function') interval.unref()
  }, initialDelayMs)
  if (typeof first.unref === 'function') first.unref()
  return { stop() { clearTimeout(first); if (interval) clearInterval(interval) }, run }
}
