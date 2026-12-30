import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { startStallProfile, summariseSamples, samplesOf } from '../src/stall-profile.js'
import { startStallLog } from '../src/stall-log.js'

const here = new URL('.', import.meta.url).href

// Held on the event loop by many short calls, none of them slow alone.
function shortCall() { const end = performance.now() + 5; let n = 0; while (performance.now() < end) n += Math.sqrt(n + 1); return n }
function burstOfShortCalls(ms) { const from = performance.now(); while (performance.now() - from < ms) shortCall(); return [from, performance.now()] }
function otherWork(ms) { const from = performance.now(); let n = 0; while (performance.now() - from < ms) n += Math.sqrt(n + 1); return [from, performance.now(), n] }

// V8 may inline a function into its caller, whose name its time then goes to,
// so a share is asserted, not the absence of a name.
const burstShare = (line) => [...line.matchAll(/(\d+)% [^;]*:burstOfShortCalls/g)].reduce((n, m) => n + Number(m[1]), 0)

test('names the function behind a pause made of many short calls', (t) => {
  const p = startStallProfile({ root: here })
  t.after(() => p.stop())
  const [from, to] = burstOfShortCalls(300)
  const line = p.between(from, to)
  assert.ok(burstShare(line) >= 80, line)
})

test('two pauses in a row are each reported with their own work', (t) => {
  const p = startStallProfile({ root: here })
  t.after(() => p.stop())
  const [a0, a1] = burstOfShortCalls(300)
  const [b0, b1] = otherWork(300)
  // The first pause is only read once the second is already over.
  const first = p.between(a0, a1)
  assert.ok(burstShare(first) >= 80, first)
  const second = p.between(b0, b1)
  assert.notEqual(second, '')
  assert.equal(burstShare(second), 0, second)
})

test('two profiles in one process do not end each other', (t) => {
  const a = startStallProfile({ root: here })
  const b = startStallProfile({ root: here })
  t.after(() => { a.stop(); b.stop() })
  const [from, to] = burstOfShortCalls(200)
  assert.match(a.between(from, to), /burstOfShortCalls/)
  assert.match(b.between(from, to), /burstOfShortCalls/)
})

test('trim drops what was recorded so far', (t) => {
  const p = startStallProfile({ root: here, windowMs: 0 })
  t.after(() => p.stop())
  const [from, to] = burstOfShortCalls(100)
  p.trim()
  assert.equal(p.between(from, to), '')
})

const frame = (functionName, url = '', lineNumber = 0) => ({ functionName, url, lineNumber, columnNumber: 0, scriptId: '0' })
// One node per frame, outermost first, each sample 10 ms after the last.
function profileOf(stacks) {
  const nodes = [{ id: 1, callFrame: frame('(root)'), children: [] }]
  const samples = []
  for (const stack of stacks) {
    let parent = nodes[0]
    for (const f of stack) {
      const node = { id: nodes.length + 1, callFrame: f, children: [] }
      parent.children.push(node.id)
      nodes.push(node)
      parent = node
    }
    samples.push(parent.id)
  }
  return { nodes, samples, startTime: 1_000_000, endTime: 0, timeDeltas: samples.map(() => 10_000) }
}
const labels = (stacks) => samplesOf(profileOf(stacks), { root: 'file:///srv/app/src/' }).map((s) => s.label)
const own = (name, file, line) => frame(name, `file:///srv/app/src/${file}`, line)

test('a sample is named by its last three own functions, without the stall log wrappers', () => {
  assert.deepEqual(labels([[
    frame('emit', 'node:events'), own('', 'stall-log.js', 130), own('', 'http.js', 160), own('handleItems', 'items-http.js'),
    own('listItems', 'items.js'), own('rowOf', 'items.js'), frame('all'),
  ]]), ['items-http.js:handleItems > items.js:listItems > items.js:rowOf'])
})

test('a function with no name is given by its line', () => {
  assert.deepEqual(labels([[own('', 'http.js', 160)]]), ['http.js:161'])
})

test('work outside our own code is named by its package or module', () => {
  assert.deepEqual(labels([
    [frame('run', 'file:///srv/app/node_modules/@scope/pkg/dist/x.js')],
    [frame('run', '/srv/app/node_modules/plain/index.js')],
    [frame('parserOnIncoming', 'node:_http_server')],
    [frame('(garbage collector)')],
    [frame('write')],
    [frame('_run', 'file:///srv/app/node_modules/model-runner/dist/run.js'), frame('run')],
    [frame('evil', 'file:///home/someone/secret/thing.js')],
  ]), ['@scope/pkg', 'plain', 'node:_http_server', '(garbage collector)', '(native)', 'model-runner', '(other code)'])
})

test('a function name that is not a plain identifier is not logged', () => {
  assert.deepEqual(labels([[own('alice said "hi"', 'http.js', 4)]]), ['http.js:5'])
})

test('time between socket events, which V8 calls idle, is named as the event loop', () => {
  assert.deepEqual(labels([[frame('(idle)')]]), ['(event loop)'])
})

test('sample times are placed on the caller\'s clock', () => {
  const s = samplesOf(profileOf([[frame('a')], [frame('b')]]), { root: 'file:///srv/app/src/', offsetUs: 500_000 })
  assert.deepEqual(s.map((x) => x.at), [510, 520])
})

test('the summary lists the biggest shares first and groups the rest', () => {
  const samples = (n, label) => Array.from({ length: n }, () => ({ label }))
  assert.equal(
    summariseSamples([...samples(1, 'e'), ...samples(5, 'b'), ...samples(10, 'a'), ...samples(2, 'c'), ...samples(2, 'd')], { top: 3 }),
    '50% a; 25% b; 10% c; 15% other',
  )
  assert.equal(summariseSamples([]), '')
})

test('with MATRON_STALL_PROFILE=1 a real pause is logged with what ran in it', async (t) => {
  for (const [name, value] of [['MATRON_STALL_LOG', '1'], ['MATRON_STALL_PROFILE', '1']]) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  }
  const lines = []
  const h = startStallLog({ thresholdMs: 200, tickMs: 20, log: (l) => lines.push(l) })
  t.after(() => h.stop())
  await new Promise((r) => setTimeout(r, 60))
  burstOfShortCalls(400)
  await new Promise((r) => setTimeout(r, 100))
  assert.match(lines[0], /^stall: event loop blocked \d+ms/)
  assert.match(lines[1], /^stall: profile \d+% [^;]+(; \d+% [^;]+)*$/)
})
