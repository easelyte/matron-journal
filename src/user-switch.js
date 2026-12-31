// A switch that is off, on for everybody, or on for some people: `off` (the
// default), `on`, or a comma-separated list of local user names. Imports
// nothing, so any module may read it.

export function parseUserSwitch(raw) {
  const v = typeof raw === 'string' ? raw.trim() : ''
  if (!v || v.toLowerCase() === 'off') return { mode: 'off', names: [] }
  if (v.toLowerCase() === 'on') return { mode: 'on', names: [] }
  return { mode: 'list', names: v.split(',').map((n) => n.trim()).filter(Boolean) }
}

// A name nobody has covers nobody.
export function userSwitchCovers(db, value, userId) {
  if (!value || value.mode === 'off' || userId == null) return false
  if (value.mode === 'on') return true
  const name = db.prepare('SELECT name FROM users WHERE id=?').get(userId)?.name
  return !!name && value.names.includes(name)
}
