import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { startStallLog, timed, logSlowRequests } from '../src/stall-log.js'

beforeEach((t) => {
  for (const name of ['MATRON_STALL_LOG', 'MATRON_STALL_PROFILE']) {
    const previous = process.env[name]
    delete process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
})

function fakeTimers() {
  let tick = null
  return {
    setIntervalImpl: (fn) => { tick = fn; return { unref() {} } },
    clearIntervalImpl: () => { tick = null },
    fire: () => tick && tick(),
    active: () => tick !== null,
  }
}

test('logs a stall with wall time and cpu, labelled blocked when cpu is low', () => {
  const lines = []
  const t = fakeTimers()
  let clock = 0
  let cpuUs = 0
  const h = startStallLog({
    thresholdMs: 500, tickMs: 100, log: (l) => lines.push(l),
    now: () => clock, cpu: () => ({ user: cpuUs, system: 0 }),
    setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl,
    observeGc: () => () => {}, heapMb: () => 300,
  })
  clock = 100; cpuUs = 1000; t.fire()
  assert.deepEqual(lines, [], 'an on-time tick logs nothing')
  clock = 12100; cpuUs = 5000; t.fire() // arrives 11.9 s late, 4 ms of cpu
  assert.deepEqual(lines, [], 'the line waits one tick for GC entries')
  clock = 12200; t.fire()
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^stall: event loop blocked 11900ms \(cpu 4ms, mostly blocked in a syscall or descheduled; gc 0ms, heap 300MB\)$/)
  clock = 13200; cpuUs = 5000 + 900_000; t.fire() // 900 ms late and busy
  h.stop() // stop flushes the pending line
  assert.match(lines[1], /^stall: event loop blocked 900ms \(cpu 900ms, busy; gc 0ms, heap 300MB\)$/)
  assert.equal(t.active(), false)
})

test('counts only GC pauses that started inside the stall, including ones reported late', () => {
  const lines = []
  const t = fakeTimers()
  let clock = 0
  let onGc = null
  let disconnected = false
  const h = startStallLog({
    thresholdMs: 500, tickMs: 100, log: (l) => lines.push(l),
    now: () => clock, cpu: () => ({ user: clock * 1000, system: 0 }),
    setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl,
    observeGc: (fn) => { onGc = fn; return () => { disconnected = true } }, heapMb: () => 812,
  })
  onGc({ startTime: 50, duration: 30 }) // before the stall window
  clock = 100; t.fire()
  clock = 1300; t.fire() // 1100 ms late, window 100..1300
  onGc({ startTime: 400, duration: 700.4 }) // delivered after the tick that saw the stall
  onGc({ startTime: 1250, duration: 20 })
  onGc({ startTime: 1300, duration: 5 }) // starts at the window end: not counted
  clock = 1400; t.fire()
  assert.deepEqual(lines, ['stall: event loop blocked 1100ms (cpu 1200ms, busy; gc 720ms, heap 812MB)'])
  h.stop()
  assert.equal(disconnected, true)
})

test('a stall longer than the GC keep window still counts its GC pauses', () => {
  const lines = []
  const t = fakeTimers()
  let clock = 100
  let onGc = null
  const h = startStallLog({
    thresholdMs: 500, tickMs: 100, log: (l) => lines.push(l),
    now: () => clock, cpu: () => ({ user: 0, system: 0 }),
    setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl,
    observeGc: (fn) => { onGc = fn; return () => {} }, heapMb: () => 1,
  })
  onGc({ startTime: 200, duration: 20 })
  clock = 130_100; t.fire() // a 130 s stall, window 100..130100
  clock = 130_200; t.fire()
  assert.deepEqual(lines, ['stall: event loop blocked 129900ms (cpu 0ms, mostly blocked in a syscall or descheduled; gc 20ms, heap 1MB)'])
  h.stop()
})

test('stop hands over buffered GC entries before writing the pending line', () => {
  const lines = []
  const t = fakeTimers()
  let clock = 0
  let onGc = null
  const h = startStallLog({
    thresholdMs: 500, tickMs: 100, log: (l) => lines.push(l),
    now: () => clock, cpu: () => ({ user: 0, system: 0 }),
    setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl,
    observeGc: (fn) => { onGc = fn; return () => onGc({ startTime: 300, duration: 400 }) }, heapMb: () => 1,
  })
  clock = 900; t.fire() // stall pending, its GC entry not delivered yet
  h.stop()
  assert.deepEqual(lines, ['stall: event loop blocked 800ms (cpu 0ms, mostly blocked in a syscall or descheduled; gc 400ms, heap 1MB)'])
})

test('a failing heap read still logs the stall', () => {
  const lines = []
  const t = fakeTimers()
  let clock = 0
  const h = startStallLog({
    thresholdMs: 500, tickMs: 100, log: (l) => lines.push(l),
    now: () => clock, cpu: () => ({ user: 0, system: 0 }),
    setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl,
    observeGc: () => () => {}, heapMb: () => { throw new Error('nope') },
  })
  clock = 700; t.fire(); h.stop()
  assert.deepEqual(lines, ['stall: event loop blocked 600ms (cpu 0ms, mostly blocked in a syscall or descheduled; gc 0ms)'])
})

// A profile that records how it is called. `between` answers for a window.
function fakeProfile(between = (from, to) => `100% work ${from}-${to}`) {
  const calls = []
  return {
    calls,
    between: (from, to) => { calls.push('between'); return between(from, to) },
    trim: () => { calls.push('trim') },
    stop: () => { calls.push('stop') },
  }
}

function profiledLog(profile) {
  const lines = []
  const t = fakeTimers()
  const c = { clock: 0 }
  const h = startStallLog({
    thresholdMs: 500, tickMs: 100, log: (l) => lines.push(l), profile,
    now: () => c.clock, cpu: () => ({ user: 0, system: 0 }),
    setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl,
    observeGc: () => () => {}, heapMb: () => 1,
  })
  return { lines, h, at: (ms) => { c.clock = ms; t.fire() } }
}

test('with a profile, the stall line is followed by what ran once the tick was due', () => {
  const s = profiledLog(fakeProfile())
  s.at(100); s.at(1000); s.at(1100)
  assert.equal(s.lines.length, 2)
  assert.match(s.lines[0], /^stall: event loop blocked 800ms /)
  assert.equal(s.lines[1], 'stall: profile 100% work 200-1000')
  s.h.stop()
})

test('the profile is trimmed only while no stall is waiting to be read', () => {
  const p = fakeProfile()
  const s = profiledLog(p)
  s.at(100)
  assert.deepEqual(p.calls, ['trim'])
  s.at(1000) // a stall is now pending
  assert.deepEqual(p.calls, ['trim'])
  s.at(1100)
  assert.deepEqual(p.calls, ['trim', 'between', 'trim'])
  s.h.stop()
  assert.equal(p.calls.at(-1), 'stop')
})

test('stop reads a pending stall before it stops the profile', () => {
  const p = fakeProfile()
  const s = profiledLog(p)
  s.at(900)
  s.h.stop()
  assert.deepEqual(p.calls, ['between', 'stop'])
  assert.equal(s.lines.length, 2)
})

test('an empty or failing profile leaves only the stall line', () => {
  for (const between of [() => '', () => { throw new Error('nope') }]) {
    const s = profiledLog(fakeProfile(between))
    s.at(900); s.at(1000); s.h.stop()
    assert.equal(s.lines.length, 1)
    assert.match(s.lines[0], /^stall: event loop blocked 800ms /)
  }
})

test('timed logs only calls at or over the threshold and returns the result', () => {
  const lines = []
  let clock = 0
  const slow = timed('x', () => { clock += 500; return 7 }, { thresholdMs: 500, log: (l) => lines.push(l), now: () => clock })
  assert.equal(slow, 7)
  assert.deepEqual(lines, ['stall: x took 500ms'])
  timed('y', () => { clock += 10 }, { thresholdMs: 500, log: (l) => lines.push(l), now: () => clock })
  assert.equal(lines.length, 1)
})

test('timed logs and rethrows when the call throws', () => {
  const lines = []
  let clock = 0
  assert.throws(() => timed('z', () => { clock += 800; throw new Error('boom') }, { thresholdMs: 500, log: (l) => lines.push(l), now: () => clock }), /boom/)
  assert.deepEqual(lines, ['stall: z took 800ms'])
})

test('logSlowRequests logs a slow request once, by path without the query', () => {
  const lines = []
  let clock = 0
  const handlers = {}
  const res = { statusCode: 200, once: (e, f) => { handlers[e] = f } }
  const wrapped = logSlowRequests((req, r) => { clock += 900; r.statusCode = 200 }, { thresholdMs: 500, log: (l) => lines.push(l), now: () => clock })
  wrapped({ method: 'GET', url: '/items?token=secret' }, res)
  handlers.finish(); handlers.close()
  assert.deepEqual(lines, ['slow request: GET /items took 900ms (status 200)'])
})

test('logSlowRequests stays quiet for a fast request', () => {
  const lines = []
  let clock = 0
  const handlers = {}
  const res = { statusCode: 200, once: (e, f) => { handlers[e] = f } }
  logSlowRequests((req, r) => { clock += 5 }, { thresholdMs: 500, log: (l) => lines.push(l), now: () => clock })({ method: 'GET', url: '/x' }, res)
  handlers.finish()
  assert.deepEqual(lines, [])
})

test('MATRON_STALL_LOG=0 disables the monitor, request wrapper and all maintenance timings', () => {
  process.env.MATRON_STALL_LOG = '0'
  const unexpected = () => assert.fail('disabled diagnostics must not sample, log or schedule')
  const opts = { now: unexpected, cpu: unexpected, log: unexpected,
    setIntervalImpl: unexpected, clearIntervalImpl: unexpected }
  startStallLog(opts).stop()

  let calls = 0
  for (const label of ['wal_checkpoint(PASSIVE)', 'retention run', 'auto-archive sweep', 'tts sweep']) {
    assert.equal(timed(label, () => { calls++; return 7 }, opts), 7)
  }
  assert.equal(calls, 4, 'maintenance still runs when diagnostics are disabled')
  const error = new Error('maintenance failed')
  assert.throws(() => timed('retention run', () => { throw error }, opts), (err) => err === error)

  const handler = () => 42
  assert.equal(logSlowRequests(handler, opts), handler, 'no response listeners are added')
})

test('timed reads a label function after the call, and measures only the part before an await', async () => {
  const lines = []
  let clock = 0
  const opts = { thresholdMs: 500, log: (l) => lines.push(l), now: () => clock }
  let op = null
  const done = timed(() => `ws ${op}`, async () => { op = 'hello'; clock += 600; await null; clock += 9000 }, opts)
  assert.deepEqual(lines, ['stall: ws hello took 600ms'])
  await done
  assert.equal(lines.length, 1)
})
