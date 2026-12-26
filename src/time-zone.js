export const DEFAULT_TZ = 'Europe/London'

// Intl also accepts numeric offsets on some runtimes. Only named zones
// follow the user's clock through a seasonal change.
export function validTz(tz) {
  if (typeof tz !== 'string' || tz.length > 64 || !/[a-z]/i.test(tz) || /^[+-]/.test(tz)) return false
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true } catch { return false }
}

export function homeTimeZone(db, userId) {
  const row = db.prepare('SELECT time_zone, time_zone_set_at FROM users WHERE id=?').get(userId)
  // Older accounts could already have a non-default zone before we recorded a choice.
  if (!row || (row.time_zone_set_at == null && row.time_zone === DEFAULT_TZ)) return null
  return validTz(row.time_zone) ? row.time_zone : null
}

export const userTimeZone = (db, userId) => homeTimeZone(db, userId) ?? DEFAULT_TZ

export function setHomeTimeZone(db, userId, tz, now = Date.now()) {
  if (!validTz(tz)) return false
  return db.prepare('UPDATE users SET time_zone=?, time_zone_set_at=? WHERE id=?').run(tz, now, userId).changes === 1
}

export function noticeTime(db, userId, ms) {
  const timeZone = homeTimeZone(db, userId)
  if (!timeZone) return null
  return new Intl.DateTimeFormat('en-US', {
    timeZone, timeZoneName: 'short', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(ms)
}
