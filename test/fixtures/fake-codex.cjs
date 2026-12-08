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
const read = (name) => { try { return fs.readFileSync(path.join(home, name), 'utf8').trim() } catch { return '' } }

if (process.argv[2] === 'login') process.exit(read('logged-out') ? 1 : 0)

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
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    fs.writeFileSync(path.join(home, 'grandchild.pid'), String(g.pid))
    setInterval(() => {}, 1000)
  } else if (mode === 'stubborn') {
    // A grandchild that ignores SIGTERM and holds no stdout: it outlives the
    // launcher, which goes on SIGTERM, so only the SIGKILL reaches it.
    const pidFile = path.join(home, 'grandchild.pid')
    spawn(process.execPath, ['-e', `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`], { stdio: 'ignore' })
    setInterval(() => {}, 1000)
  }
})
