#!/usr/bin/env node
// A stand-in `codex` for test/summarise-codex.test.js. What it does comes
// from the file `mode` in $CODEX_HOME (the only variable, with PATH and HOME,
// that the journal passes on); each run records its argv, cwd, environment
// and stdin to $CODEX_HOME/seen.json.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const home = process.env.CODEX_HOME
// Run by anything but the tests (a bare `node --test` picks up every
// .cjs under test/, this file included, with a stdin that never ends):
// nothing to do, so go at once rather than wait on that stdin for ever.
if (!home) process.exit(0)
const read = (name) => { try { return fs.readFileSync(path.join(home, name), 'utf8').trim() } catch { return '' } }

// Nothing this fake starts lives for ever. A process a test fails to kill
// (an escaped grandchild whose pid was never written, a test cut short)
// would otherwise run on and hold any pipe it inherited, keeping the whole
// `npm test` open. So the fake and each process it spawns end on their own
// after `lifetime-ms` (from the same dir; 15 s by default, far past any
// test's timings).
const LIFETIME_MS = Number(read('lifetime-ms')) || 15000
const linger = () => setTimeout(() => process.exit(0), LIFETIME_MS)
const LINGER_SRC = `setTimeout(() => process.exit(0), ${LIFETIME_MS})`

if (process.argv[2] === 'login') {
  fs.writeFileSync(path.join(home, 'login-home.txt'), String(process.env.HOME))
  process.exit(read('logged-out') ? 1 : 0)
}

let input = ''
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(home, 'seen.json'), JSON.stringify({
    argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, input,
    cwdEntries: fs.readdirSync(process.cwd()),
  }))
  const say = (ev) => process.stdout.write(JSON.stringify(ev) + '\n')
  const mode = read('mode') || 'ok'
  if (mode === 'ok') {
    say({ type: 'thread.started', thread_id: 't1' })
    process.stdout.write('not json\n')
    say({ type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'thinking' } })
    say({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'draft' } })
    say({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: '  Fix the login bug\n' } })
    say({ type: 'turn.completed', usage: { input_tokens: 900, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 7 } })
    process.stderr.write('stderr noise\n')
  } else if (mode === 'empty') {
    say({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '   ' } })
    say({ type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 1 } })
  } else if (mode === 'fail') {
    process.stderr.write(input)
    process.exit(3)
  } else if (mode === 'hang') {
    // A grandchild in the same process group, which a timeout must kill too.
    const g = spawn(process.execPath, ['-e', LINGER_SRC], { stdio: 'ignore' })
    fs.writeFileSync(path.join(home, 'grandchild.pid'), String(g.pid))
    linger()
  } else if (mode === 'escape') {
    // A grandchild in a session of its own (out of the group, so the kill
    // misses it) that keeps stdout open, so 'close' never comes.
    const g = spawn(process.execPath, ['-e', LINGER_SRC], { stdio: ['ignore', 'inherit', 'ignore'], detached: true })
    // One line per run: the test kills each of them, as nothing else will.
    fs.appendFileSync(path.join(home, 'escaped.pids'), `${g.pid}\n`)
    linger()
  } else if (mode === 'leftover' || mode === 'leftover-fail') {
    // Exits on its own and leaves a grandchild behind in its group.
    const g = spawn(process.execPath, ['-e', LINGER_SRC], { stdio: 'ignore' })
    fs.writeFileSync(path.join(home, 'grandchild.pid'), String(g.pid))
    say({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Done' } })
    say({ type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 } })
    process.exit(mode === 'leftover' ? 0 : 4)
  } else if (mode === 'stubborn') {
    // A grandchild that ignores SIGTERM and holds no stdout: it outlives the
    // launcher, which goes on SIGTERM, so only the SIGKILL reaches it.
    const pidFile = path.join(home, 'grandchild.pid')
    spawn(process.execPath, ['-e', `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${LINGER_SRC}`], { stdio: 'ignore' })
    linger()
  }
})
