// Client-issued agent RPC requests that are still waiting for the box's
// answer. The relay used to forward any agent_response to any client device
// of the user, so a box could push an unsolicited "reply" at a client that
// never asked. Now each forwarded agent_request is remembered as
// (user, box, client, request_id) and an agent_response is relayed only when
// it answers one of those, from that box, to that client. The bridge sends
// exactly one response per request, so a match is consumed.
//
// In memory only: the relay never journals RPC traffic and a restart drops
// in-flight requests anyway (clients own their timeouts and re-ask).
// Bounded twice: entries expire after ttlMs, and each box keeps at most
// maxPerBox waiting requests (the oldest is dropped first).

export const RPC_PENDING_TTL_MS = 10 * 60 * 1000
export const RPC_PENDING_MAX_PER_BOX = 256

const stores = new WeakMap()

// One store per hub, so every connection of one server shares it and a test
// that builds its own hub gets its own.
export function rpcPendingFor(hub) {
  let s = stores.get(hub)
  if (!s) { s = makeRpcPending(); stores.set(hub, s) }
  return s
}

export function makeRpcPending({ ttlMs = RPC_PENDING_TTL_MS, maxPerBox = RPC_PENDING_MAX_PER_BOX, now = Date.now } = {}) {
  const byBox = new Map() // `${userId}:${boxDeviceId}` -> Map(`${clientDeviceId}:${rid}` -> expiresAt)
  let lastSweep = 0
  const boxKey = (userId, boxDeviceId) => `${userId}:${boxDeviceId}`
  const reqKey = (clientDeviceId, rid) => `${clientDeviceId}:${rid}`

  function prune(key, m, t) {
    for (const [k, exp] of m) {
      if (exp > t) break // insertion order = expiry order (fixed TTL)
      m.delete(k)
    }
    if (m.size === 0) byBox.delete(key)
  }

  // Every box's expired entries, at most once a TTL: a box that stops
  // getting requests must not keep its old ones for the hub's lifetime.
  function sweep(t, force = false) {
    if (!force && t - lastSweep < ttlMs) return
    lastSweep = t
    for (const [key, m] of byBox) prune(key, m, t)
  }
  // And when no requests come at all: a timer set for the earliest expiry
  // (each box's first entry is its earliest), so nothing outlives its TTL
  // by more than a moment. It runs only while something is waiting, is
  // unref'd so it never holds the process open, and stops once the list is
  // empty.
  let timer = null
  let timerAt = Infinity
  function schedule() {
    let earliest = Infinity
    for (const m of byBox.values()) {
      const first = m.values().next().value
      if (first < earliest) earliest = first
    }
    if (earliest === Infinity) {
      if (timer) { clearTimeout(timer); timer = null; timerAt = Infinity }
      return
    }
    if (timer && timerAt <= earliest) return
    if (timer) clearTimeout(timer)
    timerAt = earliest
    timer = setTimeout(() => {
      timer = null
      timerAt = Infinity
      sweep(now(), true)
      schedule()
    }, Math.max(0, earliest - now()) + 1)
    timer.unref?.()
  }

  return {
    // Remember a request about to be sent. → undo(), which puts the list
    // back exactly as it was (the same id's earlier entry, and any entry
    // the cap pushed out), for a request that then could not be delivered.
    add(userId, boxDeviceId, clientDeviceId, rid) {
      const t = now()
      sweep(t)
      const key = boxKey(userId, boxDeviceId)
      let m = byBox.get(key)
      if (!m) { m = new Map(); byBox.set(key, m) }
      const k = reqKey(clientDeviceId, rid)
      const before = new Map(m)
      m.delete(k) // a re-send moves to the back with a fresh expiry
      m.set(k, t + ttlMs)
      prune(key, m, t)
      while (m.size > maxPerBox) m.delete(m.keys().next().value)
      if (m.size === 0) byBox.delete(key)
      schedule()
      return () => {
        if (before.size) byBox.set(key, before)
        else byBox.delete(key)
      }
    },
    // Whether this box may answer this client's request; consumes the entry.
    take(userId, boxDeviceId, clientDeviceId, rid) {
      const key = boxKey(userId, boxDeviceId)
      const m = byBox.get(key)
      if (!m) return false
      const k = reqKey(clientDeviceId, rid)
      const exp = m.get(k)
      m.delete(k)
      if (m.size === 0) byBox.delete(key)
      return exp !== undefined && exp > now()
    },
    size() {
      let n = 0
      for (const m of byBox.values()) n += m.size
      return n
    },
  }
}
