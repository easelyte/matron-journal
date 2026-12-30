// What the event loop was doing during a stall. The stall log names a single
// call that took 500 ms or more; a stall made of many short calls in one turn
// of the loop has no such call. This keeps V8's sampling CPU profiler running
// and, for a stall, says which functions its samples fell in.
//
// Only function names, our own file names, package names and module names are
// ever read from a profile, never arguments, text or a path outside `root`.
//
// Starting the profiler walks every compiled function (about 50-100 ms here),
// but a second recording started while one is running is nearly free. So
// each recording is started before the last one ends, and the profiler never
// goes idle until stop().
//
// Off unless MATRON_STALL_PROFILE=1 (see startStallLog).

import inspector from 'node:inspector'
import { performance } from 'node:perf_hooks'

const SAMPLE_US = 10_000
// Samples are held in memory until the recording ends, so end it this often.
const WINDOW_MS = 60_000
const TOP = 10
const OWN_FRAMES = 3
const OWN_ROOT = new URL('.', import.meta.url).href

const PLAIN_NAME = /^[\w$.# ]{1,60}$/
const PLAIN_FILE = /^[\w./-]{1,80}$/

const isOwn = (frame, root) => frame.url.startsWith(root) && PLAIN_FILE.test(frame.url.slice(root.length))
const ownName = (frame, root) => {
  const name = frame.functionName && PLAIN_NAME.test(frame.functionName) ? frame.functionName : frame.lineNumber + 1
  return `${frame.url.slice(root.length)}:${name}`
}

// Native code has no file, so it is named by the script that called it.
function outsideName(stack) {
  const { functionName } = stack.at(-1)
  if (/^\((garbage collector|program)\)$/.test(functionName)) return functionName
  // V8 calls the loop idle between socket events too, not only while it waits.
  if (functionName === '(idle)') return '(event loop)'
  const url = stack.findLast((f) => f.url)?.url
  if (!url) return '(native)'
  if (/^node:[\w/]+$/.test(url)) return url
  const pkg = url.match(/.*\/node_modules\/((?:@[\w.-]+\/)?[\w.-]+)\//)
  return pkg ? pkg[1] : '(other code)'
}

// `stack` is outermost first. The last few of our own functions say what the
// work was and who asked for it; the stall log's wrappers are around
// everything, so they say nothing.
function labelOf(stack, root) {
  const own = stack.filter((f) => isOwn(f, root) && f.url !== `${root}stall-log.js`)
  if (own.length === 0) return outsideName(stack)
  return own.slice(-OWN_FRAMES).map((f) => ownName(f, root)).join(' > ')
}

// A V8 CPU profile -> [{ at, label }], `at` in milliseconds on the clock that
// is `offsetUs` behind the profile's own.
export function samplesOf(profile, { root = OWN_ROOT, offsetUs = 0 } = {}) {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]))
  const parents = new Map()
  for (const n of profile.nodes) for (const c of n.children ?? []) parents.set(c, n.id)
  const labels = new Map()
  const label = (id) => {
    if (!labels.has(id)) {
      const stack = []
      for (let i = id; i !== undefined; i = parents.get(i)) stack.unshift(nodes.get(i).callFrame)
      labels.set(id, labelOf(stack, root))
    }
    return labels.get(id)
  }
  let us = profile.startTime - offsetUs
  return profile.samples.map((id, i) => {
    us += profile.timeDeltas[i]
    return { at: us / 1000, label: label(id) }
  })
}

// '45% a; 20% b; 35% other', or '' for no samples.
export function summariseSamples(samples, { top = TOP } = {}) {
  if (samples.length === 0) return ''
  const counts = new Map()
  for (const { label } of samples) counts.set(label, (counts.get(label) ?? 0) + 1)
  const rows = [...counts].sort((a, b) => b[1] - a[1])
  const rest = rows.slice(top).reduce((n, [, count]) => n + count, 0)
  return [...rows.slice(0, top), ...(rest ? [['other', rest]] : [])]
    .map(([label, count]) => `${Math.round((100 * count) / samples.length)}% ${label}`)
    .join('; ')
}

// A recording is heard by every open session, so each has its own title.
let recordings = 0

export function startStallProfile({ root = OWN_ROOT, windowMs = WINDOW_MS } = {}) {
  const session = new inspector.Session()
  session.connect()
  const post = (method, params) => session.post(method, params, (err) => { if (err) throw err })
  let title = null
  let finished = null
  session.on('Profiler.consoleProfileFinished', ({ params }) => { if (params.title === title) finished = params.profile })
  post('Profiler.enable')
  post('Profiler.setSamplingInterval', { interval: SAMPLE_US })

  let startedAt = 0
  const begin = () => {
    const next = `stall-profile-${recordings += 1}`
    inspector.console.profile(next)
    startedAt = performance.now()
    return next
  }
  // Ends the running recording, with the next one already started.
  const turnOver = () => {
    const next = begin()
    finished = null
    inspector.console.profileEnd(title)
    title = next
    return finished
  }
  title = begin()

  let kept = []
  return {
    // What ran between two performance.now() times, as one line. Samples
    // after `to` are kept for the next stall, which may already be over.
    between(from, to) {
      const profile = turnOver()
      const offsetUs = Number(process.hrtime.bigint() / 1000n) - performance.now() * 1000
      if (profile) kept = kept.concat(samplesOf(profile, { root, offsetUs }))
      const inside = kept.filter((s) => s.at >= from && s.at < to)
      kept = kept.filter((s) => s.at >= to)
      return summariseSamples(inside)
    },
    // For a moment when no stall is waiting to be read.
    trim() {
      kept = []
      if (performance.now() - startedAt >= windowMs) turnOver()
    },
    stop() {
      inspector.console.profileEnd(title)
      session.disconnect()
    },
  }
}
