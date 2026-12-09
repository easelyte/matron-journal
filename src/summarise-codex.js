// POST /summarise through the Codex CLI instead of the Anthropic API, for a
// journal host that has a Codex (ChatGPT) login rather than an API key.
// Opt-in: only MATRON_SUMMARY_PROVIDER=codex runs anything here. Unset (or
// `anthropic`), makeProviderSummariser is src/summarise.js's
// makeConfiguredSummariser, unchanged.
//
// Each call is one `codex exec`, wrapped by src/summarise.js's makeSummariser
// as its upstream: the same caps, hourly budget, concurrency cap, metrics and
// log lines as the Anthropic path. The run is contained, because the prompt
// is conversation text and can carry injected instructions:
//   - every Codex tool that runs a command, reads a file or reaches the
//     network is off, web search too, and the sandbox is read-only;
//   - user config and execpolicy rules are ignored, nothing is persisted;
//   - it runs in a fresh empty temp dir that is also its HOME, with only
//     PATH and CODEX_HOME (for the login) from the journal's environment;
//   - it is killed with its whole process group at the timeout.
// Nothing from the prompt or the completion is logged, and Codex's stderr is
// discarded unread.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { SummariseError, SUMMARY_TIMEOUT_MS, makeConfiguredSummariser } from './summarise.js'

export const DEFAULT_CODEX_BIN = 'codex'
// The `model` reported when MATRON_SUMMARY_CODEX_MODEL is unset: Codex picks.
export const CODEX_MODEL_LABEL = 'codex'
const KILL_GRACE_MS = 3000
const LOGIN_CHECK_TIMEOUT_MS = 15000
const MAX_STDOUT_BYTES = 1024 * 1024

// A summary needs no tools.
export const DISABLED_FEATURES = Object.freeze([
  'shell_tool', 'unified_exec', 'view_image', 'code_mode_host', 'apps', 'plugins',
  'browser_use', 'browser_use_external', 'computer_use', 'image_generation',
  'multi_agent', 'hooks',
])

export function codexArgs(model = null) {
  return [
    'exec', '--json', '--skip-git-repo-check', '--ephemeral',
    '--ignore-user-config', '--ignore-rules',
    '-s', 'read-only',
    '-c', 'approval_policy="never"',
    '-c', 'web_search="disabled"',
    '-c', 'model_reasoning_effort="low"',
    ...DISABLED_FEATURES.flatMap((f) => ['--disable', f]),
    ...(model ? ['-m', model] : []),
    '-',
  ]
}

// Where Codex keeps its login: MATRON_SUMMARY_CODEX_HOME, else CODEX_HOME,
// else ~/.codex of the journal's user. Null when there is no home to use.
export function resolveCodexHome(env = process.env) {
  if (env.MATRON_SUMMARY_CODEX_HOME) return env.MATRON_SUMMARY_CODEX_HOME
  if (env.CODEX_HOME) return env.CODEX_HOME
  let home = env.HOME
  if (!home) { try { home = os.homedir() } catch { home = '' } }
  return home ? path.join(home, '.codex') : null
}

// At boot: is the binary there and logged in? `codex login status` exits 0
// only when it is. Its output is not read.
export function codexReady({ bin, codexHome, PATH = process.env.PATH, log = console }) {
  if (!codexHome) {
    log.error('summarise: MATRON_SUMMARY_PROVIDER=codex but no Codex home could be resolved — POST /summarise answers 503')
    return false
  }
  // A private, empty HOME, as each run gets, removed afterwards.
  let home
  try { home = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-summarise-login-')) } catch (e) {
    log.error(`summarise: MATRON_SUMMARY_PROVIDER=codex but no temp dir for the login check (${e?.code ?? e?.message}) — POST /summarise answers 503`)
    return false
  }
  let r
  try {
    r = spawnSync(bin, ['login', 'status'], {
      env: { PATH: PATH ?? '', HOME: home, CODEX_HOME: codexHome },
      stdio: 'ignore', timeout: LOGIN_CHECK_TIMEOUT_MS,
    })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
  let why = null
  if (r.error?.code === 'ENOENT') why = `codex binary not found (${bin})`
  else if (r.error) why = `codex login status failed (${r.error.code ?? r.error.message})`
  else if (r.status !== 0) why = `codex is not logged in (codex login status exited ${r.status ?? r.signal})`
  if (why) log.error(`summarise: MATRON_SUMMARY_PROVIDER=codex but ${why} — POST /summarise answers 503`)
  return !why
}

// Codex's --json events: the last agent message is the completion, and
// turn.completed carries the token counts (cached input is part of
// input_tokens there, apart here as in the Anthropic usage).
export function parseCodexEvents(stdout, model) {
  let text = ''
  let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  for (const line of stdout.split('\n')) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev?.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
      text = ev.item.text
    } else if (ev?.type === 'turn.completed' && ev.usage) {
      const u = ev.usage
      const cached = u.cached_input_tokens | 0
      usage = {
        inputTokens: Math.max(0, (u.input_tokens | 0) - cached),
        outputTokens: u.output_tokens | 0,
        cacheReadTokens: cached,
        cacheWriteTokens: u.cache_write_input_tokens | 0,
      }
    }
  }
  text = text.trim()
  if (!text) throw Object.assign(new SummariseError('empty'), { usage })
  return { text, model, usage }
}

function runCodex(bin, args, { cwd, env, input, timeoutMs, killGraceMs = KILL_GRACE_MS }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      // Its own process group, so a kill reaches everything it started.
      child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })
    } catch {
      reject(new SummariseError('spawn'))
      return
    }
    const chunks = []
    let bytes = 0
    let failed = null
    let killTimer = null
    let settled = false
    const settle = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      killTimer = null
      if (err) reject(err)
      else resolve(value)
    }
    const killTree = (sig) => {
      try { process.kill(-child.pid, sig) } catch { try { child.kill(sig) } catch { /* gone */ } }
    }
    // Is anything left in the child's process group? (EPERM: yes, not ours.)
    const groupAlive = () => {
      try { process.kill(-child.pid, 0); return true } catch (e) { return e?.code === 'EPERM' }
    }
    const stop = (reason) => {
      if (failed || settled) return
      failed = reason
      killTree('SIGTERM')
      // The request (and its concurrency slot) is held until the group is
      // gone or this fires. A child that left the group and still holds
      // stdout would keep 'close' from ever coming, so let go of it here.
      killTimer = setTimeout(() => {
        killTimer = null
        killTree('SIGKILL')
        child.stdout.destroy()
        settle(new SummariseError(failed))
      }, killGraceMs)
    }
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    child.on('error', (err) => {
      settle(new SummariseError(err?.code === 'ENOENT' ? 'not_found' : 'spawn'))
    })
    child.stdin.on('error', () => stop('stdin'))
    child.stdout.on('data', (c) => {
      if (failed) return
      bytes += c.length
      if (bytes > MAX_STDOUT_BYTES) stop('too_large')
      else chunks.push(c)
    })
    child.on('close', (code, signal) => {
      if (failed) {
        // At once if SIGTERM was enough, else when the SIGKILL fires.
        if (!(killTimer && groupAlive())) settle(new SummariseError(failed))
        return
      }
      // A run that ended on its own leaves nothing behind in its group.
      if (groupAlive()) killTree('SIGKILL')
      if (code !== 0) settle(new SummariseError(`exit_${code ?? signal}`))
      else settle(null, Buffer.concat(chunks).toString('utf8'))
    })
    child.stdin.end(input)
  })
}

// The upstream call for makeSummariser: ({system, prompt}) -> {text, model,
// usage}, throwing SummariseError. Codex reads one string, so `system` goes
// first, as the bridges' non-Claude providers did.
export function makeCodexCall({ bin = DEFAULT_CODEX_BIN, model = null, codexHome, timeoutMs = SUMMARY_TIMEOUT_MS, killGraceMs, PATH = process.env.PATH } = {}) {
  const args = codexArgs(model)
  const label = model || CODEX_MODEL_LABEL
  const call = async ({ system, prompt }) => {
    let dir
    try { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-summarise-')) } catch { throw new SummariseError('spawn') }
    try {
      const out = await runCodex(bin, args, {
        cwd: dir,
        env: { PATH: PATH ?? '', HOME: dir, CODEX_HOME: codexHome },
        input: system ? `${system}\n\n${prompt}` : prompt,
        timeoutMs,
        killGraceMs,
      })
      return parseCodexEvents(out, label)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  return Object.assign(call, { model: label })
}

// The summariser this journal runs, by MATRON_SUMMARY_PROVIDER: `anthropic`
// (the default) or `codex`. Anything else, or Codex missing or logged out,
// is said at boot and leaves the route at 503.
export function makeProviderSummariser({ env = process.env, log = console } = {}) {
  // Case and surrounding space don't matter; blank is the default.
  const provider = (env.MATRON_SUMMARY_PROVIDER || '').trim().toLowerCase() || 'anthropic'
  if (provider === 'anthropic') return makeConfiguredSummariser({ env, log })
  if (provider !== 'codex') {
    log.error(`summarise: MATRON_SUMMARY_PROVIDER=${provider} is not anthropic or codex — POST /summarise answers 503`)
    return null
  }
  // A path like ./codex is resolved here, as each run starts in a temp dir;
  // a bare name is still looked up on PATH.
  const rawBin = env.MATRON_SUMMARY_CODEX_BIN || DEFAULT_CODEX_BIN
  const bin = rawBin.includes('/') ? path.resolve(rawBin) : rawBin
  const codexHome = resolveCodexHome(env)
  if (!codexReady({ bin, codexHome, PATH: env.PATH, log })) return null
  const upstream = makeCodexCall({ bin, model: env.MATRON_SUMMARY_CODEX_MODEL || null, codexHome, PATH: env.PATH })
  return makeConfiguredSummariser({ env, log, upstream })
}
