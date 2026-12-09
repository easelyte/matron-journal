import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createUser, createAgent } from '../src/auth.js'
import { makeSummariser, SummariseError, DEFAULT_SUMMARY_MODEL } from '../src/summarise.js'
import { makeProviderSummariser, makeCodexCall, DISABLED_FEATURES } from '../src/summarise-codex.js'
import { startTestServer } from './helpers.js'

// POST /summarise through the Codex CLI (src/summarise-codex.js), against a
// fake `codex` (test/fixtures/fake-codex.cjs) whose behaviour is set by a
// file in its CODEX_HOME.

const FAKE = fileURLToPath(new URL('./fixtures/fake-codex.cjs', import.meta.url))
const SECRET_PROMPT = 'conversation text that must never be echoed'
const who = { deviceId: 7, userId: 1 }

const quiet = () => {
  const lines = []
  return { lines, log: (l) => lines.push(l), error: (l) => lines.push(l) }
}

// A Codex home for the fake, in `mode`.
function codexHome(t, mode = 'ok') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'summarise-codex-home-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'mode'), mode)
  return dir
}
const seen = (home) => JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8'))
const codexEnv = (home, over = {}) => ({
  MATRON_SUMMARY_PROVIDER: 'codex', MATRON_SUMMARY_CODEX_BIN: FAKE, MATRON_SUMMARY_CODEX_HOME: home,
  PATH: process.env.PATH, ...over,
})

// A summariser over the fake, for the failure cases.
function direct(t, mode, opts = {}, summariserOpts = {}) {
  const home = codexHome(t, mode)
  const out = quiet()
  const s = makeSummariser({ upstream: makeCodexCall({ bin: FAKE, codexHome: home, ...opts }), log: out, ...summariserOpts })
  return { home, out, s }
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

test('codex provider: the completion, model and usage come back; the run is contained', async (t) => {
  const home = codexHome(t)
  const out = quiet()
  const s = makeProviderSummariser({ env: codexEnv(home, { MATRON_SUMMARY_CODEX_MODEL: 'gpt-test', MATRON_SUMMARY_ANTHROPIC_KEY: 'sk-unused' }), log: out })
  assert.ok(s, 'logged in and found: on')
  assert.equal(s.model, 'gpt-test')
  const r = await s.summarise(who, { system: 'Title this conversation.', prompt: SECRET_PROMPT })
  assert.deepEqual(r, {
    status: 'ok', text: 'Fix the login bug', model: 'gpt-test',
    usage: { inputTokens: 300, outputTokens: 7, cacheReadTokens: 600, cacheWriteTokens: 0 },
  })
  const run = seen(home)
  assert.equal(run.input, `Title this conversation.\n\n${SECRET_PROMPT}`)
  // No tools, read-only, nothing from the user's config or rules, nothing kept.
  for (const f of DISABLED_FEATURES) assert.ok(run.argv.join(' ').includes(`--disable ${f}`), f)
  for (const flag of ['exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']) assert.ok(run.argv.includes(flag), flag)
  assert.equal(run.argv[run.argv.indexOf('-s') + 1], 'read-only')
  assert.ok(run.argv.includes('web_search="disabled"'))
  assert.ok(run.argv.includes('approval_policy="never"'))
  assert.equal(run.argv[run.argv.indexOf('-m') + 1], 'gpt-test')
  assert.equal(run.argv.at(-1), '-', 'the prompt goes on stdin, not argv')
  // A fresh empty dir that is also HOME, gone afterwards; only PATH, HOME
  // and CODEX_HOME from the journal's environment.
  assert.deepEqual(Object.keys(run.env).sort(), ['CODEX_HOME', 'HOME', 'PATH'])
  assert.equal(run.env.CODEX_HOME, home)
  assert.equal(run.env.HOME, run.cwd)
  assert.deepEqual(run.cwdEntries, [])
  assert.equal(fs.existsSync(run.env.HOME), false)
  const logged = out.lines.join('\n')
  assert.ok(logged.includes('device=7 ok in=300 out=7 cache_read=600 cache_write=0'))
  assert.ok(!logged.includes(SECRET_PROMPT) && !logged.includes('Fix the login bug') && !logged.includes('stderr noise'))
})

test('codex provider: POST /summarise answers the same contract', async (t) => {
  const home = codexHome(t)
  const summariser = makeProviderSummariser({ env: codexEnv(home), log: quiet() })
  const s = await startTestServer({ summariser })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const r = await s.http('/summarise', { method: 'POST', token: box.token, body: { prompt: SECRET_PROMPT } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json, {
    text: 'Fix the login bug', model: 'codex',
    usage: { inputTokens: 300, outputTokens: 7, cacheReadTokens: 600, cacheWriteTokens: 0 },
  })
  assert.equal(seen(home).input, SECRET_PROMPT)
  assert.ok(!seen(home).argv.includes('-m'), 'no model set: Codex picks')
})

test('codex provider: a timeout kills the whole process tree and is upstream_failed', async (t) => {
  const { home, out, s } = direct(t, 'hang', { timeoutMs: 500 })
  const t0 = Date.now()
  assert.deepEqual(await s.summarise(who, { prompt: SECRET_PROMPT }), { status: 'upstream_failed' })
  assert.ok(Date.now() - t0 < 4000, 'SIGTERM is enough for the fake; no grace wait')
  const pid = Number(fs.readFileSync(path.join(home, 'grandchild.pid'), 'utf8'))
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(alive(pid), false, 'the grandchild went with it')
  assert.ok(out.lines.some((l) => l.includes('upstream failed: timeout')))
  assert.equal(fs.existsSync(seen(home).cwd), false)
})

test('codex provider: a child that ignores SIGTERM still gets the SIGKILL after the launcher closes', async (t) => {
  const { home, s } = direct(t, 'stubborn', { timeoutMs: 800, killGraceMs: 1000 }, { concurrency: 1 })
  const first = s.summarise(who, { prompt: 'p' })
  // Past the timeout, inside the grace: the launcher is gone, the child is not.
  await new Promise((r) => setTimeout(r, 1300))
  const pid = Number(fs.readFileSync(path.join(home, 'grandchild.pid'), 'utf8'))
  assert.equal(alive(pid), true, 'the stubborn child outlived SIGTERM')
  assert.equal((await s.summarise(who, { prompt: 'p' })).status, 'busy', 'the first request still holds its slot')
  assert.deepEqual(await first, { status: 'upstream_failed' })
  for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25))
  assert.equal(alive(pid), false, 'the SIGKILL was not cancelled by the launcher closing')
})

test('codex provider: a child that left the group and holds stdout does not hold the request past the SIGKILL', async (t) => {
  const { home, s } = direct(t, 'escape', { timeoutMs: 300, killGraceMs: 300 }, { concurrency: 1 })
  const pidFile = path.join(home, 'escaped.pids')
  // Killed here, not in t.after: codexHome's own t.after removes home first.
  try {
    const t0 = Date.now()
    assert.deepEqual(await s.summarise(who, { prompt: 'p' }), { status: 'upstream_failed' })
    assert.ok(Date.now() - t0 < 3000, 'settled at the SIGKILL, not left hanging')
    assert.equal((await s.summarise(who, { prompt: 'p' })).status, 'upstream_failed', 'the slot was freed (not busy)')
    assert.equal(fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).length, 2)
  } finally {
    let pids = []
    try { pids = fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) } catch { /* none */ }
    for (const pid of pids) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  }
})

test('fake codex: a grandchild no test kills still ends on its own, so it cannot hold the run open', async (t) => {
  // Wide margins, so a slow machine fails neither check: the request
  // settles at about 1.3 s, the grandchild lives 6 s, and the wait for it
  // to go allows 15 s.
  const { home, s } = direct(t, 'escape', { timeoutMs: 1000, killGraceMs: 300 })
  fs.writeFileSync(path.join(home, 'lifetime-ms'), '6000')
  const pidFile = path.join(home, 'escaped.pids')
  let pid
  try {
    assert.deepEqual(await s.summarise(who, { prompt: 'p' }), { status: 'upstream_failed' })
    pid = Number(fs.readFileSync(pidFile, 'utf8').trim())
    // Out of the group, so the SIGKILL missed it; nothing here kills it.
    assert.equal(alive(pid), true)
    for (let i = 0; i < 300 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50))
    assert.equal(alive(pid), false, 'gone by itself after its lifetime')
  } finally {
    if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  }
})

test('fake codex: run bare, as a bare `node --test` runs it, it exits at once', async () => {
  // No CODEX_HOME, and a stdin that stays open, as the test runner gives it.
  const env = { ...process.env }
  delete env.CODEX_HOME
  const child = spawn(process.execPath, [FAKE], { env, stdio: ['pipe', 'ignore', 'ignore'] })
  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('still running after 10 s')), 10000)
      child.on('exit', (c) => { clearTimeout(timer); resolve(c) })
    })
    assert.equal(code, 0)
  } finally {
    child.stdin.destroy()
    if (child.exitCode === null) child.kill('SIGKILL')
  }
})

for (const [mode, status] of [['leftover', 'ok'], ['leftover-fail', 'upstream_failed']]) {
  test(`codex provider: a run that ends on its own (${status}) leaves nothing behind in its group`, async (t) => {
    const { home, s } = direct(t, mode)
    assert.equal((await s.summarise(who, { prompt: 'p' })).status, status)
    const pid = Number(fs.readFileSync(path.join(home, 'grandchild.pid'), 'utf8'))
    t.after(() => { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } })
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(alive(pid), false)
  })
}

test('codex provider: the boot login check runs with a private HOME, removed after', (t) => {
  const home = codexHome(t)
  assert.ok(makeProviderSummariser({ env: codexEnv(home), log: quiet() }))
  const loginHome = fs.readFileSync(path.join(home, 'login-home.txt'), 'utf8')
  assert.notEqual(loginHome, os.tmpdir())
  assert.ok(path.basename(loginHome).startsWith('matron-summarise-login-'))
  assert.equal(fs.existsSync(loginHome), false)
})

test('codex provider: MATRON_SUMMARY_PROVIDER ignores case and space; blank is the default', (t) => {
  const home = codexHome(t)
  assert.ok(makeProviderSummariser({ env: codexEnv(home, { MATRON_SUMMARY_PROVIDER: ' Codex ' }), log: quiet() }))
  const s = makeProviderSummariser({ env: { MATRON_SUMMARY_PROVIDER: '   ', MATRON_SUMMARY_ANTHROPIC_KEY: 'sk-x' }, log: quiet() })
  assert.equal(s.model, DEFAULT_SUMMARY_MODEL)
})

test('codex provider: a relative MATRON_SUMMARY_CODEX_BIN is resolved at boot, not in the run dir', async (t) => {
  const home = codexHome(t)
  const rel = './' + path.relative(process.cwd(), FAKE)
  const s = makeProviderSummariser({ env: codexEnv(home, { MATRON_SUMMARY_CODEX_BIN: rel }), log: quiet() })
  assert.ok(s)
  const r = await s.summarise(who, { prompt: 'p' })
  assert.equal(r.status, 'ok')
})

test('codex provider: a non-zero exit is upstream_failed, and its stderr is never logged', async (t) => {
  const { out, s } = direct(t, 'fail')
  assert.deepEqual(await s.summarise(who, { prompt: SECRET_PROMPT }), { status: 'upstream_failed' })
  assert.ok(out.lines.some((l) => l.includes('upstream failed: exit_3')))
  assert.ok(!out.lines.join('\n').includes(SECRET_PROMPT))
  assert.deepEqual(s.metrics(1).outcomes, { upstream_failed: 1 })
})

test('codex provider: no text is upstream_failed; the usage still counts', async (t) => {
  const { out, s } = direct(t, 'empty')
  assert.deepEqual(await s.summarise(who, { prompt: 'p' }), { status: 'upstream_failed' })
  assert.ok(out.lines.some((l) => l.includes('upstream failed: empty')))
  const m = s.metrics(1)
  assert.equal(m.input_tokens, 50)
  assert.equal(m.output_tokens, 1)
})

test('codex provider: a binary gone after boot is upstream_failed', async (t) => {
  const call = makeCodexCall({ bin: path.join(os.tmpdir(), 'no-such-codex-binary'), codexHome: codexHome(t) })
  await assert.rejects(call({ prompt: 'p' }), (err) => err instanceof SummariseError && err.reason === 'not_found')
})

test('codex provider: binary missing, not logged in or an unknown provider is said at boot and off (503)', async (t) => {
  const home = codexHome(t)
  const missing = quiet()
  assert.equal(makeProviderSummariser({ env: codexEnv(home, { MATRON_SUMMARY_CODEX_BIN: path.join(home, 'nope') }), log: missing }), null)
  assert.ok(missing.lines.some((l) => l.includes('codex binary not found') && l.includes('503')))

  fs.writeFileSync(path.join(home, 'logged-out'), '1')
  const loggedOut = quiet()
  assert.equal(makeProviderSummariser({ env: codexEnv(home), log: loggedOut }), null)
  assert.ok(loggedOut.lines.some((l) => l.includes('not logged in')))

  const unknown = quiet()
  assert.equal(makeProviderSummariser({ env: { MATRON_SUMMARY_PROVIDER: 'other', MATRON_SUMMARY_ANTHROPIC_KEY: 'sk-x' }, log: unknown }), null)
  assert.ok(unknown.lines.some((l) => l.includes('MATRON_SUMMARY_PROVIDER=other')))

  const s = await startTestServer({ summariser: makeProviderSummariser({ env: codexEnv(home), log: quiet() }) })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  assert.deepEqual(await s.http('/summarise', { method: 'POST', token: box.token, body: { prompt: 'p' } }),
    { status: 503, json: { error: 'summariser_unavailable' } })
})

test('no MATRON_SUMMARY_PROVIDER, or anthropic: the Anthropic summariser, as before', () => {
  assert.equal(makeProviderSummariser({ env: {}, log: quiet() }), null)
  for (const provider of [undefined, 'anthropic']) {
    const s = makeProviderSummariser({ env: { MATRON_SUMMARY_PROVIDER: provider, MATRON_SUMMARY_ANTHROPIC_KEY: 'sk-x', MATRON_SUMMARY_CODEX_BIN: '/nonexistent' }, log: quiet() })
    assert.equal(s.model, DEFAULT_SUMMARY_MODEL)
  }
})
