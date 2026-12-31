import http from 'node:http'
import { spawn } from 'node:child_process'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { json, readBody } from './http-body.js'
import { envelope, makeGoogleOps } from './docs-google-ops.js'
import { DAY, fields, missing, optional, hex, refuse, requireInput } from './docs-google-wire.js'

const REQUEST_BYTES = 8192
const RESPONSE_BYTES = 8 * 1024 * 1024
const RESULT_BYTES = 16 * 1024 * 1024
// A result with 500 grants, the most it may hold, has under 8,000.
const RESULT_PARTS = 20_000

// Node's Unix socket API does not expose SO_PEERCRED.
const exchange = `
import os, socket, stat, struct, sys
path, uid, limit, seconds = sys.argv[1:]
before = os.lstat(path)
if not stat.S_ISSOCK(before.st_mode) or before.st_uid != int(uid) or before.st_mode & 7:
    sys.exit(1)
with socket.socket(socket.AF_UNIX) as conn:
    conn.settimeout(int(seconds))
    conn.connect(path)
    _, peer, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if peer != int(uid):
        sys.exit(1)
    conn.sendall(sys.stdin.buffer.read())
    with conn.makefile("rb") as stream:
        limit = int(limit)
        line = stream.readline(limit + 1)
        if not line.endswith(b"\\n") or len(line) > limit:
            sys.exit(1)
        sys.stdout.buffer.write(line)
`

export const exchangeSeconds = message => ['status', 'feedback'].includes(message.read) ? 30 : 5

function socketExchange(path, uid, message, signal) {
  const request = JSON.stringify(message) + '\n'
  if (Buffer.byteLength(request) > REQUEST_BYTES) return Promise.resolve(null)
  const seconds = exchangeSeconds(message)
  return new Promise(resolve => {
    const child = spawn('python3', ['-I', '-c', exchange, path, String(uid), String(RESPONSE_BYTES), String(seconds)], {
      stdio: ['pipe', 'pipe', 'ignore'], timeout: seconds * 1000, signal,
    })
    const chunks = []
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stdin.on('error', () => {})
    child.on('error', () => resolve(null))
    child.on('close', status => {
      if (status !== 0) return resolve(null)
      try { resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))) }
      catch { resolve(null) }
    })
    child.stdin.end(request)
  })
}

// An owner `covers` leaves out is treated as with sharing off: only an
// operation already claimed can be finished, and nothing wakes the helper.
// With sharing off, the listener only runs while a claimed operation is still
// open. It lets the helper finish those: it answers their reads and takes
// their results. Anything about an operation that was never claimed is refused.
export async function startGoogleHelper({ db, enabled, config, notify, covers }) {
  const { host, port, tokenFile, socket, uid, now = Date.now } = config ?? {}
  const ops = makeGoogleOps(db, now)
  if (!enabled) {
    const open = db.prepare("SELECT 1 FROM google_ops WHERE state='claimed' LIMIT 1")
    if (open.get()) ops.sweep()
    if (!open.get()) return null
  }
  let token, peer
  try {
    if (!['127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !isAbsolute(socket) || !isAbsolute(tokenFile) || process.platform !== 'linux') throw new Error()
    const info = statSync(tokenFile)
    if (!info.isFile() || info.size > 4096 || info.mode & 0o007) throw new Error()
    token = readFileSync(tokenFile, 'utf8').trim()
    if (!/^[\w.~+/=-]{24,512}$/.test(token)) throw new Error()
    if (enabled) {
      peer = uid == null ? statSync(socket).uid : uid
      if (!Number.isSafeInteger(peer) || peer < 0) throw new Error()
    }
  } catch {
    console.warn('google sharing disabled: invalid helper configuration')
    return null
  }
  const credential = Buffer.from('Bearer ' + token)
  let stopped = false
  const closing = new AbortController()
  let ticking = false
  const retries = new Map()
  const available = () => {
    try {
      const info = lstatSync(socket)
      return !stopped && info.isSocket() && info.uid === peer && (info.mode & 7) === 0
    } catch { return false }
  }
  const send = message => stopped ? Promise.resolve(null) : socketExchange(socket, peer, message, closing.signal)
  const tick = async () => {
    if (stopped || ticking) return
    ticking = true
    try {
      ops.sweep()
      if (!enabled) return
      const current = now()
      const ready = db.prepare(`SELECT o.op_id,o.state,o.owner_id FROM google_ops o
        LEFT JOIN google_ops p ON p.op_id=o.after_op_id
        WHERE (o.state='queued' AND (o.after_op_id IS NULL OR p.state='succeeded'))
        OR (o.resolved_by='owner' AND o.finished_at>? AND o.resolution_notified IS NULL)
        ORDER BY o.rowid`).all(current - 7 * DAY).filter(row => covers(row.owner_id))
      const tracked = new Set(ready.map(row => row.op_id))
      for (const id of retries.keys()) if (!tracked.has(id)) retries.delete(id)
      const due = ready.filter(row => (retries.get(row.op_id)?.at ?? 0) <= current).slice(0, 12)
      await Promise.all(due.map(async row => {
        const id = row.op_id
        const attempt = (retries.get(id)?.attempt ?? 0) + 1
        const delay = [1000, 4000, 16000][Math.min(attempt - 1, 2)]
        retries.set(id, { attempt, at: current + delay + Math.floor(Math.random() * delay / 5) })
        const answer = await send({ op_id: id })
        if (!stopped && row.state !== 'queued' && fields(answer, ['accepted']) && answer.accepted === true) {
          ops.patch(id, { resolution_notified: now() })
        }
      }))
    } catch { if (!stopped) console.error('google sharing: operation sweep failed') }
    finally { ticking = false }
  }
  const wake = () => { void tick() }
  const server = http.createServer({ requestTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Vary', 'Authorization')
    try {
      const provided = req.headers.authorization
      if (!provided) refuse(401, 'unauthenticated')
      const bytes = Buffer.from(provided)
      if (bytes.length !== credential.length || !timingSafeEqual(bytes, credential)) refuse(403, 'forbidden')
      const path = req.url.match(/^\/google\/ops\/([\w-]+)(?:\/(content|claim|result))?$/)
      if (!path) missing()
      const [, id, action] = path
      ops.sweep()
      const op = ops.lookup(id)
      if (!op) missing()
      if (!covers(op.owner_id) && !op.claim_id) refuse(409, 'invalid_state')
      if (req.method === 'GET') {
        if (!action) return json(res, 200, envelope(op))
        if (action === 'result') {
          const result = ops.getResult(op)
          if (result) return json(res, 200, result)
        }
        if (action === 'content' && op.payload_bytes) {
          res.writeHead(200, { 'Content-Type': op.kind === 'send_version' ? 'application/json' : 'text/html; charset=utf-8' })
          return res.end(op.payload_bytes)
        }
        missing()
      }
      if (req.method !== 'POST' || !['claim', 'result'].includes(action)) missing()
      const body = await readBody(req, { maxBytes: action === 'claim' ? REQUEST_BYTES : RESULT_BYTES, maxParts: RESULT_PARTS })
      if (stopped) refuse(503, 'offline')
      if (action === 'claim') {
        requireInput(fields(body, ['sha256']) && optional(body.sha256, hex))
        const claimed = ops.claim(id, body.sha256)
        notify(op.owner_id, op.doc_id)
        return json(res, 200, claimed)
      }
      ops.result(id, body)
      res.writeHead(204).end()
      notify(op.owner_id, op.doc_id)
      wake()
    } catch (e) {
      if (!req.complete) res.setHeader('Connection', 'close')
      if (!e.statusCode) console.error('google sharing: private request failed')
      json(res, e.statusCode || 500, e.body || { error: e.statusCode === 413 ? 'request_too_large' : e.statusCode === 400 ? 'bad_request' : 'internal' })
    }
  })
  server.setTimeout(10_000, connection => connection.destroy())
  const listening = await new Promise(resolve => {
    server.once('error', () => resolve(false))
    server.listen(port, host, () => resolve(true))
  })
  if (!listening) {
    console.warn('google sharing disabled: helper listener unavailable')
    return null
  }
  const interval = setInterval(wake, 1000).unref()
  wake()
  return { ops, now, available, send, wake, notify, close: () => new Promise(resolve => {
    stopped = true
    closing.abort()
    clearInterval(interval)
    server.close(resolve)
    server.closeAllConnections()
  }) }
}
