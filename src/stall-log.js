// Event-loop stall log. The journal does synchronous SQLite on one thread, so
// any blocking call (an fsync in a WAL checkpoint, a cold read of a large
// table under disk pressure) stalls every request. This names the stalls: a timer
// ticks every `tickMs`; when a tick arrives more than `thresholdMs` late it
// logs one line with the wall time lost and the process CPU used across it.
// cpu ~ wall means the thread was busy in JS/SQLite; cpu << wall means it was
// blocked in a syscall (fsync, disk read) or the host descheduled it.
//
// Each stall line also says how much of the lost time V8 spent in garbage
// collection (from `gc` performance entries that started inside the stall)
// and the heap size, because a busy stall with no slow call beside it is
// otherwise unexplained. GC entries are delivered to the observer a moment
// after the pause, so the line is written on the tick after the stall.
//
// `timed(label, fn)` wraps a synchronous call and logs when it alone took
// longer than `thresholdMs`, so a stall can be matched to the call behind it.
// For an async fn it measures the part that ran before its first await, which
// is the part that held the thread. `label` may be a function, read when the
// call returns, for a name only known once it has run.
// With MATRON_STALL_PROFILE=1 a second line says which functions the stall was
// spent in (`stall: profile 45% …`, src/stall-profile.js).
// Diagnostics are on by default. MATRON_STALL_LOG=0 disables the monitor,
// request wrapper and maintenance timings; the underlying work still runs.

import { performance, PerformanceObserver } from 'node:perf_hooks'
import v8 from 'node:v8'
import { startStallProfile } from './stall-profile.js'

const defaultNow = () => performance.now()

export const STALL_THRESHOLD_MS = 500
export const STALL_TICK_MS = 100

// Calls onEntry({ startTime, duration }) for each GC pause; returns a
// disconnect that first hands over any entries still buffered, so a stall
// flushed on stop still counts them.
function observeGcDefault(onEntry) {
  let obs
  try {
    obs = new PerformanceObserver((list) => { for (const e of list.getEntries()) onEntry(e) })
    obs.observe({ entryTypes: ['gc'] })
  } catch {
    return () => {}
  }
  return () => {
    try { for (const e of obs.takeRecords()) onEntry(e) } catch {}
    obs.disconnect()
  }
}

const heapMbDefault = () => Math.round(v8.getHeapStatistics().used_heap_size / 1048576)

// Diagnostics must never stop the journal from starting.
function profileFromEnv() {
  if (process.env.MATRON_STALL_PROFILE !== '1') return null
  try {
    return startStallProfile()
  } catch (err) {
    console.error('stall profile: could not start', err)
    return null
  }
}

// Keep GC entries for this long, enough to cover the longest stall plus one tick.
const GC_KEEP_MS = 120_000

export function startStallLog({
  thresholdMs = STALL_THRESHOLD_MS,
  tickMs = STALL_TICK_MS,
  log = (line) => console.warn(line),
  now = defaultNow,
  cpu = () => process.cpuUsage(),
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  observeGc = observeGcDefault,
  heapMb = heapMbDefault,
  profile,
} = {}) {
  if (process.env.MATRON_STALL_LOG === '0') return { stop() {} }
  if (profile === undefined) profile = profileFromEnv()
  let gcs = []
  const disconnectGc = observeGc((e) => { gcs.push({ start: e.startTime, ms: e.duration }) })
  const gcMsBetween = (from, to) => {
    let ms = 0
    for (const g of gcs) if (g.start >= from && g.start < to) ms += g.ms
    return Math.round(ms)
  }
  let pending = null
  const flush = () => {
    if (!pending) return
    const { lateMs, cpuMs, from, to } = pending
    pending = null
    let heap = ''
    try { heap = `, heap ${heapMb()}MB` } catch {}
    log(`stall: event loop blocked ${Math.round(lateMs)}ms (cpu ${cpuMs}ms, ${cpuMs < lateMs / 2 ? 'mostly blocked in a syscall or descheduled' : 'busy'}; gc ${gcMsBetween(from, to)}ms${heap})`)
    // Only from when the tick was due: work that ended before then did not
    // hold it up, and with a timer due the loop does not wait.
    let ran = ''
    try { ran = profile?.between(from + tickMs, to) } catch {}
    if (ran) log(`stall: profile ${ran}`)
  }
  let last = now()
  let lastCpu = cpu()
  const timer = setIntervalImpl(() => {
    flush()
    const t = now()
    const c = cpu()
    const lateMs = t - last - tickMs
    if (lateMs >= thresholdMs) {
      const cpuMs = Math.round((c.user - lastCpu.user + c.system - lastCpu.system) / 1000)
      pending = { lateMs, cpuMs, from: last, to: t }
    } else {
      try { profile?.trim() } catch {}
    }
    // Never prune entries a pending stall still needs, however long it was.
    const keepFrom = pending ? Math.min(t - GC_KEEP_MS, pending.from) : t - GC_KEEP_MS
    if (gcs.length && gcs[0].start < keepFrom) gcs = gcs.filter((g) => g.start >= keepFrom)
    last = t
    lastCpu = c
  }, tickMs)
  if (typeof timer?.unref === 'function') timer.unref()
  return {
    stop: () => {
      clearIntervalImpl(timer)
      disconnectGc()
      flush()
      try { profile?.stop() } catch {}
    },
  }
}

export function timed(label, fn, { thresholdMs = STALL_THRESHOLD_MS, log = (line) => console.warn(line), now = defaultNow } = {}) {
  if (process.env.MATRON_STALL_LOG === '0') return fn()
  const start = now()
  try {
    return fn()
  } finally {
    const ms = now() - start
    if (ms >= thresholdMs) log(`stall: ${typeof label === 'function' ? label() : label} took ${Math.round(ms)}ms`)
  }
}

// Logs a request that took `thresholdMs` or longer, by method and path (no
// query string). The event loop is single-threaded, so a request that was
// slow because the loop was blocked shows up here too, next to the stall
// line; a request that is itself the blocker ends right at the stall. Uses its
// own "slow request:" prefix because a media download or upload over a slow
// link is legitimately slow and is not an event-loop stall.
export function logSlowRequests(handler, { thresholdMs = STALL_THRESHOLD_MS, log = (line) => console.warn(line), now = defaultNow } = {}) {
  if (process.env.MATRON_STALL_LOG === '0') return handler
  return (req, res) => {
    const start = now()
    let done = false
    const finish = () => {
      if (done) return
      done = true
      const ms = now() - start
      if (ms >= thresholdMs) log(`slow request: ${req.method} ${String(req.url || '').split('?')[0]} took ${Math.round(ms)}ms (status ${res.statusCode})`)
    }
    res.once('finish', finish)
    res.once('close', finish)
    return handler(req, res)
  }
}
