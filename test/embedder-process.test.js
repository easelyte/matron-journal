// src/embedder-process.js: the text embedding model in its own process.
import './support/temp-root.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { startEmbedder } from '../src/embedder-process.js'

// Stands in for src/embedder.js in the embedding process. Its vectors are
// [process id, how many texts that process has embedded, was it a query].
// The first word of a text says what goes wrong with it. A model directory
// with one of the names below, or holding a file with one, goes wrong while
// the model loads.
const FAKE = `
import { appendFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'
const spin = (ms) => { const end = Date.now() + ms; while (Date.now() < end) { /* busy */ } }
export async function loadEmbedder({ modelDir, allowDownload }) {
  appendFileSync(join(modelDir, 'starts'), process.pid + '\\n')
  const is = (what) => basename(modelDir) === what || existsSync(join(modelDir, what))
  if (is('gone')) return null
  if (is('crash')) process.kill(process.pid, 'SIGKILL')
  if (is('never')) await new Promise((r) => setTimeout(r, 60_000))
  let n = 0
  const one = (text, query) => {
    const [what, ms] = text.split(' ')
    if (what === 'crash') process.kill(process.pid, 'SIGKILL')
    if (what === 'error') throw new Error('bad text')
    if (what === 'busy') spin(Number(ms))
    return Float32Array.from([process.pid, ++n, query])
  }
  return {
    model: JSON.stringify({ allowDownload, env: Object.keys(process.env) }),
    dim: 3,
    embedDocs: async (texts) => texts.map((t) => one(t, 0)),
    embedQuery: async (text) => one(text, 1),
  }
}
`

function setup(t, name = 'model', opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embedder-process-'))
  const modelDir = path.join(dir, name)
  fs.mkdirSync(modelDir)
  const loader = path.join(dir, 'fake.mjs')
  fs.writeFileSync(loader, FAKE)
  const lines = []
  const proc = startEmbedder({ modelDir, allowDownload: false, loader, log: (l) => lines.push(l), ...opts })
  t.after(async () => { await proc.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const starts = () => fs.readFileSync(path.join(modelDir, 'starts'), 'utf8').trim().split('\n').map(Number)
  return { proc, lines, starts, modelDir, loader }
}
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (what, ms = 5000) => {
  for (const end = Date.now() + ms; !what();) {
    assert.ok(Date.now() < end, 'timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('texts are embedded in another process, and this one keeps running meanwhile', async (t) => {
  const { proc } = setup(t)
  const e = await proc.ready
  assert.equal(e.dim, 3)
  let last = performance.now(), longest = 0
  const tick = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now }, 5)
  t.after(() => clearInterval(tick))
  const vecs = await e.embedDocs(['busy 600', 'b'])
  assert.ok(longest < 400, `this process stopped for ${Math.round(longest)} ms`)
  assert.ok(vecs.every((v) => v instanceof Float32Array && v.length === 3))
  assert.notEqual(vecs[0][0], process.pid)
  assert.deepEqual(vecs.map((v) => [v[1], v[2]]), [[1, 0], [2, 0]])
  assert.deepEqual([...await e.embedQuery('q')].slice(1), [3, 1])
})

test('the embedding process is told whether it may download, and gets none of the journal\'s secrets', async (t) => {
  process.env.MATRON_TEST_SECRET = 'x'
  t.after(() => { delete process.env.MATRON_TEST_SECRET })
  const { proc } = setup(t)
  const { allowDownload, env } = JSON.parse((await proc.ready).model)
  assert.equal(allowDownload, false)
  assert.ok(env.includes('PATH'))
  assert.ok(!env.includes('MATRON_TEST_SECRET'))
})

test('a query goes ahead of the docs still waiting', async (t) => {
  const { proc } = setup(t)
  const e = await proc.ready
  const docs = e.embedDocs(['busy 200', 'b', 'c'])
  const query = await e.embedQuery('q')
  assert.equal(query[1], 2)
  assert.deepEqual((await docs).map((v) => v[1]), [1, 3, 4])
})

test('a text the model fails on fails alone', async (t) => {
  const { proc, starts } = setup(t)
  const e = await proc.ready
  await assert.rejects(e.embedDocs(['a', 'error']), /bad text/)
  assert.equal((await e.embedQuery('q'))[1], 2)
  assert.equal(starts().length, 1)
})

test('a crash fails the text it was on, and the next one gets a new process', async (t) => {
  const { proc, lines, starts } = setup(t)
  const e = await proc.ready
  const crashed = assert.rejects(e.embedDocs(['crash']), (err) => /SIGKILL/.test(err.message) && !err.unavailable)
  const waiting = e.embedQuery('q')
  await crashed
  assert.equal((await waiting)[1], 1)
  assert.equal(starts().length, 2)
  assert.deepEqual(lines, ['embedding process exited (SIGKILL)'])
})

test('a crash on the first text after a restart still counts against that text', async (t) => {
  const { proc, starts } = setup(t)
  const e = await proc.ready
  for (let i = 0; i < 4; i++) await assert.rejects(e.embedDocs(['crash']), (err) => /SIGKILL/.test(err.message) && !err.unavailable)
  assert.equal(starts().length, 4)
})

test('a text that never finishes is ended with its process', async (t) => {
  const { proc, starts } = setup(t, 'model', { hangMs: 400 })
  const e = await proc.ready
  await assert.rejects(e.embedDocs(['busy 60000']), /SIGKILL/)
  assert.equal((await e.embedDocs(['a']))[0][1], 1)
  assert.equal(starts().length, 2)
})

test('a query gives up after its wait, waiting or running, and leaves the process alone', async (t) => {
  const { proc, starts } = setup(t, 'model', { queryWaitMs: 100 })
  const e = await proc.ready
  const docs = e.embedDocs(['busy 500'])
  await assert.rejects(e.embedQuery('q'), /took too long/)
  await docs
  await assert.rejects(e.embedQuery('busy 400'), /took too long/)
  // The query given up while it waited was never run: doc 1, query 2, doc 3.
  assert.equal((await e.embedDocs(['a']))[0][1], 3)
  assert.equal(starts().length, 1)
})

test('a process that keeps crashing is left alone for a while, then tried again', async (t) => {
  let now = 1000
  const { proc, starts, lines } = setup(t, 'model', { maxCrashes: 3, restMs: 60_000, now: () => now })
  const e = await proc.ready
  for (let i = 0; i < 2; i++) await assert.rejects(e.embedDocs(['crash']), /SIGKILL/)
  // An answer in between starts the count again.
  await e.embedQuery('q')
  for (let i = 0; i < 3; i++) await assert.rejects(e.embedDocs(['crash']), /SIGKILL/)
  const before = starts().length
  await assert.rejects(e.embedQuery('q'), (err) => err.unavailable === true)
  await assert.rejects(e.embedDocs(['a']), (err) => err.unavailable === true)
  assert.equal(starts().length, before)
  assert.match(lines.at(-1), /3 times in a row.*60 s/)
  now += 60_001
  assert.equal((await e.embedQuery('q'))[1], 1)
})

test('a process that can\'t start again says the text never reached the model', async (t) => {
  const { proc, modelDir } = setup(t, 'model', { hangMs: 1000 })
  const e = await proc.ready
  const unavailable = (what) => (err) => err.unavailable === true && what.test(err.message)
  await assert.rejects(e.embedDocs(['crash']))
  const how = (name) => path.join(modelDir, name)
  for (const [name, what] of [['gone', /could not load its model/], ['crash', /exited \(SIGKILL\)/], ['never', /exited \(SIGKILL\)/]]) {
    fs.writeFileSync(how(name), '')
    await assert.rejects(e.embedDocs(['a']), unavailable(what), name)
    fs.rmSync(how(name))
  }
  assert.equal((await e.embedQuery('q'))[1], 1)
})

test('no model, or a process that dies loading it, is no embedder', async (t) => {
  assert.equal(await setup(t, 'gone').proc.ready, null)
  const { proc, lines, starts } = setup(t, 'crash')
  assert.equal(await proc.ready, null)
  assert.deepEqual(lines, ['semantic search off: the embedding process exited (SIGKILL) while loading its model'])
  assert.equal(starts().length, 1)
})

test('close ends the process while it loads', async (t) => {
  const { proc, starts, modelDir, lines } = setup(t, 'never')
  await until(() => fs.existsSync(path.join(modelDir, 'starts')))
  await proc.close()
  assert.equal(await proc.ready, null)
  assert.equal(alive(starts()[0]), false)
  assert.deepEqual(lines, [])
})

test('close ends the process mid-text and fails what is waiting', async (t) => {
  const { proc, starts, lines } = setup(t)
  const e = await proc.ready
  const calls = [e.embedDocs(['busy 60000']), e.embedQuery('q')]
  const failed = Promise.all(calls.map((c) => assert.rejects(c, (err) => err.unavailable === true)))
  await proc.close()
  await failed
  assert.equal(alive(starts()[0]), false)
  await assert.rejects(e.embedQuery('q'), (err) => err.unavailable === true)
  assert.equal(starts().length, 1)
  assert.deepEqual(lines, [])
})

test('an idle embedding process neither keeps the journal running nor outlives it', async (t) => {
  const { loader, modelDir } = setup(t)
  const script = path.join(path.dirname(loader), 'main.mjs')
  fs.writeFileSync(script, `
    import { startEmbedder } from ${JSON.stringify(new URL('../src/embedder-process.js', import.meta.url).href)}
    const e = await startEmbedder({ modelDir: ${JSON.stringify(modelDir)}, loader: ${JSON.stringify(loader)} }).ready
    process.stdout.write(String((await e.embedQuery('q'))[0]))
  `)
  const main = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] })
  let pid = ''
  main.stdout.on('data', (d) => { pid += d })
  const [code] = await once(main, 'exit')
  assert.equal(code, 0)
  await until(() => !alive(Number(pid)))
})
