// The unseen nudge (spec 2026-09-30 read state §6): tell the user's
// Coordinator when something important has gone unseen for a while, so it
// can decide whether to raise it. Modelled on the consent nudge: one
// ephemeral frame to the Coordinator's bridge, never journaled.
//
// Rules, per user with a Coordinator:
//   - only from 07:00 to 22:00 at home, falling back to
//     MATRON_UNSEEN_NUDGE_TZ (default Europe/London);
//   - at most one nudge an hour;
//   - only for important entries unseen for 2 h or more, not yet raised
//     (unseen_flags) and not named by an earlier nudge (unseen_nudged) — an
//     entry is nudged about once, whatever the Coordinator then decides;
//   - only when the Coordinator's bridge is connected; otherwise the next
//     tick tries again (nothing is recorded).
// Also prunes raised-flags and nudge records older than 30 days.
import { DEFAULT_TZ, homeZoneOf } from './time-zone.js'
import { listUnseen, pruneFlags } from './seen.js'
import { coordinatorDevice } from './consent.js'
import { isPrivateDevice } from './db.js'
import { readerOf } from './integration-text.js'
import { timed } from './stall-log.js'

export const UNSEEN_NUDGE_INTERVAL_MS = 10 * 60000
export const UNSEEN_NUDGE_AFTER_MS = 2 * 3600000
const NUDGE_GAP_MS = 3600000
const FLAG_TTL_MS = 30 * 86400000
const HOURS = { from: 7, to: 22 }
const FRAME_ENTRIES = 5

export const DEFAULT_NUDGE_TZ = DEFAULT_TZ

// The zone the daytime hours are read in: an IANA name from
// MATRON_UNSEEN_NUDGE_TZ, or the default when unset or not a zone.
export function resolveNudgeTz(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return DEFAULT_NUDGE_TZ
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: raw.trim() })
    return raw.trim()
  } catch {
    console.error(`unseen-nudge: MATRON_UNSEEN_NUDGE_TZ=${JSON.stringify(raw)} is not a time zone; using ${DEFAULT_NUDGE_TZ}`)
    return DEFAULT_NUDGE_TZ
  }
}

const NUDGE_TZ = resolveNudgeTz(process.env.MATRON_UNSEEN_NUDGE_TZ)
const hourIn = (now, tz) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now))

export function inNudgeHours(now, tz = NUDGE_TZ) {
  const h = hourIn(now, tz)
  return h >= HOURS.from && h < HOURS.to
}

const online = (hub, userId, deviceId) =>
  hub.connsOf(userId).some((c) => c.deviceId === deviceId && c.ws.readyState === 1)

// One pass over every user. Returns the number of nudges sent.
export function runUnseenNudge({ db, hub }, now = Date.now()) {
  try {
    pruneFlags(db, FLAG_TTL_MS, now)
    db.prepare('DELETE FROM unseen_nudged WHERE nudged_at<?').run(now - FLAG_TTL_MS)
  } catch (err) { console.error('unseen-nudge: prune failed', err) }
  let sent = 0
  const users = db.prepare(`SELECT s.user_id, u.time_zone, u.time_zone_set_at
    FROM user_settings s JOIN users u ON u.id=s.user_id WHERE s.coordinator_convo_id IS NOT NULL`).all()
  const daytime = new Map()
  for (const user of users) {
    const userId = user.user_id
    try {
      const tz = homeZoneOf(user) ?? NUDGE_TZ
      if (!daytime.has(tz)) daytime.set(tz, inNudgeHours(now, tz))
      if (!daytime.get(tz)) continue
      const coord = coordinatorDevice(db, userId)
      if (!coord || !online(hub, userId, coord.deviceId)) continue
      const prev = db.prepare('SELECT last_at FROM unseen_nudges WHERE user_id=?').get(userId)
      if (prev && now - prev.last_at < NUDGE_GAP_MS) continue
      const { entries } = listUnseen(db, userId, {
        now, olderThanMs: UNSEEN_NUDGE_AFTER_MS, importance: 'important', limit: 200,
        excludePrivateOwned: !isPrivateDevice(db, coord.deviceId),
        reader: readerOf(db, { kind: 'agent', userId, deviceId: coord.deviceId }),
      })
      const nudged = new Set(db.prepare('SELECT ref FROM unseen_nudged WHERE user_id=?').all(userId).map((r) => r.ref))
      const fresh = entries.filter((e) => !nudged.has(e.ref))
      if (fresh.length === 0) continue
      hub.sendToDevice(userId, coord.deviceId, {
        kind: 'unseen', event: 'pending', convo_id: coord.convoId, count: fresh.length,
        entries: fresh.slice(0, FRAME_ENTRIES).map((e) => ({
          ref: e.ref, kind: e.kind, convo_id: e.convo_id, convo_title: e.convo_title,
          ...(e.item_num != null ? { item_num: e.item_num } : {}),
          ts: e.ts, reasons: e.reasons, snippet: e.snippet.slice(0, 160), ...(e.source ? { source: e.source } : {}),
        })),
      })
      // Every fresh entry counts as nudged, not only the few in the frame:
      // the frame's count told the Coordinator about all of them.
      const mark = db.prepare('INSERT OR IGNORE INTO unseen_nudged(user_id, ref, nudged_at) VALUES(?,?,?)')
      db.transaction(() => {
        for (const e of fresh) mark.run(userId, e.ref, now)
        db.prepare(
          `INSERT INTO unseen_nudges(user_id, last_at) VALUES(?,?)
           ON CONFLICT(user_id) DO UPDATE SET last_at=excluded.last_at`
        ).run(userId, now)
      })()
      sent += 1
    } catch (err) {
      // One user's failure must not cost the others their nudge.
      console.error(`unseen-nudge: user ${userId} failed`, err)
    }
  }
  return sent
}

export function startUnseenNudge({ db, hub, intervalMs = UNSEEN_NUDGE_INTERVAL_MS, enabled = true } = {}) {
  if (!enabled) return { stop() {}, run: (now) => runUnseenNudge({ db, hub }, now) }
  const interval = setInterval(() => timed('unseen nudge sweep', () => runUnseenNudge({ db, hub })), intervalMs)
  if (typeof interval.unref === 'function') interval.unref()
  return { stop() { clearInterval(interval) }, run: (now) => runUnseenNudge({ db, hub }, now) }
}
