// MATRON_FEDERATION_TRUST_ROOMS: an operator's allow list of contacts on
// other journals whose rooms open without the two approval taps (the owner's
// Send, the guest's Accept). Each comma-separated entry is
//
//   <local user name>:<remote user>@<remote journal host>
//
// e.g. `alice:bob@b.example`. Names are matched exactly; hosts are lowercased
// (and may carry a port). A malformed entry is ignored, with a log line.
//
// MATRON_TRUSTED_PEOPLE: the same entries, for a user who should hear only
// about her own work. A listed pair's rooms open as above, and also leave
// nothing for her to read: no card, no tracker item, and the audit lines are
// written silent. Her agents' mission shares (read or contribute) and
// session shares with that person go out without her Approve. Hand-overs,
// anything from a protected or user-only box, and a panic-locked account
// keep the normal card. The match is on the contact row the journal pinned
// to the other journal's key, never on a display name.

const NAME = /^[^\s:@,]{1,64}$/
const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/

export const TRUST_ROOMS_HOURLY_CAP = 20
export const TRUST_ROOMS_WINDOW_MS = 60 * 60 * 1000
// Shares (mission and session, together) a trusted person may receive
// from one user without her tap per window (MATRON_TRUSTED_PEOPLE); over it
// the normal card comes back.
export const TRUSTED_SHARES_HOURLY_CAP = 20

// → [{user, peerUser, peerHost}] (no duplicates)
export function parseTrustRooms(raw, log = console, envName = 'MATRON_FEDERATION_TRUST_ROOMS') {
  const out = []
  if (typeof raw !== 'string' || !raw.trim()) return out
  for (const part of raw.split(',')) {
    const entry = part.trim()
    if (!entry) continue
    const colon = entry.indexOf(':')
    const at = entry.lastIndexOf('@')
    const user = colon > 0 ? entry.slice(0, colon) : ''
    const peerUser = colon > 0 && at > colon ? entry.slice(colon + 1, at) : ''
    const peerHost = at > 0 ? entry.slice(at + 1).toLowerCase() : ''
    if (!NAME.test(user) || !NAME.test(peerUser) || !HOST.test(peerHost)) {
      log.error?.(`federation: ignoring a malformed ${envName} entry (want <local user>:<remote user>@<remote host>): ${JSON.stringify(entry.slice(0, 80))}`)
      continue
    }
    if (!out.some((e) => e.user === user && e.peerUser === peerUser && e.peerHost === peerHost)) out.push({ user, peerUser, peerHost })
  }
  return out
}

export function isTrustedRoomContact(trust, user, peerUser, peerHost) {
  if (!trust.length || peerHost == null) return false
  return trust.some((e) => e.user === user && e.peerUser === peerUser && e.peerHost === String(peerHost).toLowerCase())
}
