// Gives this test process one temp folder of its own, and deletes it when the
// process ends. Everything a test (or the server it starts, or a child process
// that inherits its environment) makes under `os.tmpdir()` lands inside, so a
// test that forgets to clean up leaves nothing behind.
//
// `node --test` runs each test file in its own process, so importing this for
// its side effect is enough. test/helpers.js does; a test file that makes temp
// files without going through a helper imports it directly.
// test/temp-root.test.js fails when one is missed.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isMainThread } from 'node:worker_threads'

const PREFIX = 'mjt-'
const STALE_MS = 24 * 60 * 60 * 1000

function remove(dir) {
  // Best effort: a failed clean-up must not turn a passing test file red.
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* left for the next run */ }
}

// A process killed by a signal (Ctrl-C, or the runner ending a file that runs
// past its time limit) can't clean up. A signal handler that did would keep
// the runner from ending a file stuck in synchronous code, so a later run
// deletes what is more than a day old instead.
function removeStale(parent) {
  let names = []
  try { names = fs.readdirSync(parent) } catch { /* nothing to sweep */ }
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue
    const dir = path.join(parent, name)
    try {
      if (Date.now() - fs.lstatSync(dir).mtimeMs > STALE_MS) remove(dir)
    } catch { /* another run removed it first */ }
  }
}

// A worker thread already gets the main thread's folder from its environment.
if (isMainThread) {
  const parent = os.tmpdir()
  removeStale(parent)
  // A short name: Unix socket paths, which some tests make in here, have a
  // limit of about 100 characters.
  const root = fs.mkdtempSync(path.join(parent, PREFIX))
  // os.tmpdir() reads these on every call: TMPDIR on Linux and macOS, the
  // other two on Windows.
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = root
  process.on('exit', () => remove(root))
}
