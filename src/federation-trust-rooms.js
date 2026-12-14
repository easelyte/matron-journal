// MATRON_FEDERATION_TRUST_ROOMS: an operator's allow list of contacts on
// other journals whose rooms open without the two approval taps (the owner's
// Send, the guest's Accept). Each comma-separated entry is
//
//   <local user name>:<remote user>@<remote journal host>
//
// e.g. `alice:bob@b.example`. Names are matched exactly; hosts are lowercased
// (and may carry a port). A malformed entry is ignored, with a log line.

const NAME = /^[^\s:@,]{1,64}$/
const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/

export const TRUST_ROOMS_HOURLY_CAP = 20
export const TRUST_ROOMS_WINDOW_MS = 60 * 60 * 1000

// → [{user, peerUser, peerHost}] (no duplicates)
export function parseTrustRooms(raw, log = console) {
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
      log.error?.(`federation: ignoring a malformed MATRON_FEDERATION_TRUST_ROOMS entry (want <local user>:<remote user>@<remote host>): ${JSON.stringify(entry.slice(0, 80))}`)
      continue
    }
    if (!out.some((e) => e.user === user && e.peerUser === peerUser && e.peerHost === peerHost)) out.push({ user, peerUser, peerHost })
  }
  return out
}

export function isTrustedRoomContact(trust, user, peerUser, peerHost) {
  return trust.some((e) => e.user === user && e.peerUser === peerUser && e.peerHost === String(peerHost).toLowerCase())
}
