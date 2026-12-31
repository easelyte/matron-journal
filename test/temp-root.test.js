import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const TEMP_ROOT = path.join(TEST_DIR, 'support', 'temp-root.js')

// Runs a script that imports temp-root.js and leaves a folder behind, with a
// temp folder of its own, and reports how it ended and what is left there.
async function runLeaky(t, ending, { signal } = {}) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'outer-'))
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'script-')), 'leaky.mjs')
  fs.writeFileSync(script, `
    import ${JSON.stringify(pathToFileURL(TEMP_ROOT).href)}
    import fs from 'node:fs'
    import os from 'node:os'
    import path from 'node:path'
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-'))
    fs.writeFileSync(path.join(dir, 'test.db'), 'x')
    fs.writeSync(1, dir)
    ${ending}
  `)
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, TMPDIR: outer, TEMP: outer, TMP: outer },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  t.after(() => child.kill('SIGKILL'))
  let made = ''
  child.stdout.on('data', (d) => {
    made += d
    if (signal) child.kill(signal)
  })
  const [code, endedBy] = await new Promise((resolve) => child.on('close', (...a) => resolve(a)))
  assert.equal(path.dirname(path.dirname(made)), outer, 'the folder was made inside the temp root')
  return { code, endedBy, left: fs.readdirSync(outer) }
}

test('temp files are deleted when a test process ends normally', async (t) => {
  assert.deepEqual(await runLeaky(t, ''), { code: 0, endedBy: null, left: [] })
})

test('temp files are deleted when a test process fails', async (t) => {
  assert.deepEqual(await runLeaky(t, "throw new Error('failed')"), { code: 1, endedBy: null, left: [] })
})

test('temp files are deleted when a signal ends the test process', { skip: process.platform === 'win32' }, async (t) => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    assert.deepEqual(await runLeaky(t, 'setInterval(() => {}, 1000)', { signal }), { code: null, endedBy: signal, left: [] })
  }
})

// Follows relative imports from a test file, so a file that gets temp-root.js
// through a helper counts.
function reachable(file, seen = new Map()) {
  if (seen.has(file)) return seen
  const text = fs.readFileSync(file, 'utf8')
  seen.set(file, text)
  for (const [, target] of text.matchAll(/^(?:import|export)\b[^'"]*['"](\.[^'"]+)['"]/gm)) {
    const next = path.resolve(path.dirname(file), target)
    if (next.startsWith(TEST_DIR + path.sep) && fs.existsSync(next)) reachable(next, seen)
  }
  return seen
}

test('every test file that makes temp files does it inside the temp root', () => {
  const missing = []
  const fixed = []
  for (const name of fs.readdirSync(TEST_DIR, { recursive: true })) {
    if (!name.endsWith('.test.js')) continue
    const file = path.join(TEST_DIR, name)
    const seen = reachable(file)
    if (/mkdtemp(Sync)?\(\s*(path\.)?(join\()?\s*(fs\.realpathSync\()?['"`]\/tmp/.test(seen.get(file))) fixed.push(name)
    const makesTemp = [...seen].some(([f, text]) => f !== TEMP_ROOT && /\btmpdir\(|\bmkdtemp/.test(text))
    if (makesTemp && !seen.has(TEMP_ROOT)) missing.push(name)
  }
  assert.deepEqual(missing, [], "add: import './support/temp-root.js'")
  assert.deepEqual(fixed, [], 'use os.tmpdir(), not /tmp')
})
