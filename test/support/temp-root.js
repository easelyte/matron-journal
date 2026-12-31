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

// A short name: Unix socket paths, which some tests make in here, have a
// limit of about 100 characters.
export const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mjt-'))

// os.tmpdir() reads these on every call: TMPDIR on Linux and macOS, the other
// two on Windows.
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = tempRoot

function removeTempRoot() {
  // Best effort: a failed clean-up must not turn a passing test file red.
  try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 }) } catch { /* left for the system's own clean-up */ }
}

process.on('exit', removeTempRoot)

// A signal ends the process without an 'exit' event. The test runner sends
// SIGTERM to a file that runs past its time limit, and Ctrl-C sends SIGINT.
// Clean up, then let the signal do what it would have done.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => {
    removeTempRoot()
    process.kill(process.pid, signal)
  })
}
