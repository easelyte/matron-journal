import net from 'node:net'
import { once } from 'node:events'
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

export const sha = bytes => createHash('sha256').update(bytes).digest('hex')
export const studio = { id: 'studio', company: 'Studio' }
export const studioAccount = { id: 'acct_studio', email: 'hello@studio.example', company: 'Studio', state: 'connected', app_id: 'studio' }
export const samplePdf = Buffer.from('%PDF-1.4\n%%EOF\n')
export const failure = code => ({ code, retry_after_ms: null, email: null })
export const baseStamp = { modified_at: 1000, drive_version: '1', revision_id: 'rev_1', access_tag: 'access_1', feedback_tag: 'feedback_1' }

function grants(args) {
  const people = args.people.map(({ email, role }, i) => ({
    id: 'perm_' + i, type: 'user', email, role, discoverable: false, inherited: false,
  }))
  return args.anyone ? [...people, { id: 'anyone', type: 'anyone', email: null,
    role: args.anyone, discoverable: false, inherited: false }] : people
}
const stamp = (file, key) => {
  const version = Number(file.stamp.drive_version) + 1
  file.stamp = { ...file.stamp, modified_at: file.stamp.modified_at + 1,
    drive_version: String(version), revision_id: 'rev_' + version }
  if (key) file.stamp[key + '_tag'] = key + '_' + version
}
const access = f => ({ stamp: f.deleted ? null : f.stamp, access: f.grants.map(g => ({ ...g })), managed_ids: [...f.managed], not_added: [] })
const exported = html => html.replace(/data:image\/png;base64,([A-Za-z0-9+/=]+)/g, (_, data) => sha(Buffer.from(data, 'base64')))
const status = f => f.deleted ? {
  exists: false, stamp: null, access: [], comment_count: 0, suggestion_count: null, suggestions: 'unavailable',
} : {
  exists: true, stamp: f.stamp, access: access(f).access, suggestions: 'available', suggestion_count: 0,
  comment_count: f.comments.filter(comment => comment.parent_id === null && comment.state === 'open' && !comment.deleted).length,
}
const snapshot = f => ({ provenance: 'outside_text', stamp: f.stamp, title: f.title, markdown: f.markdown,
  body_sha256: sha(f.markdown), structure_sha256: sha('structure:' + f.markdown), complete: true })
const pdf = revision_id => ({ base64: samplePdf.toString('base64'), sha256: sha(samplePdf), bytes: samplePdf.length, revision_id })

export async function makeFakeGoogleHelper() {
  const dir = await mkdtemp(join(tmpdir(), 'matron-google-'))
  const tokenFile = join(dir, 'token'), socket = join(dir, 'helper.sock')
  const token = randomUUID() + randomUUID()
  const reservation = net.createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  await writeFile(tokenFile, token, { mode: 0o600 })
  const config = { host: '127.0.0.1', port, tokenFile, socket, uid: process.getuid() }
  const base = `http://${config.host}:${config.port}`
  const wakeups = [], callbacks = [], reads = [], files = new Map(), apps = [studio], accounts = new Map()
  const oauth = new Map(), unused = new Map()

  async function httpCall(id, action = '', body, credential = token) {
    const response = await fetch(base + (id ? '/google/ops/' + id + action : action), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(credential && { authorization: 'Bearer ' + credential }),
        ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const bytes = Buffer.from(await response.arrayBuffer())
    return { status: response.status, headers: response.headers, bytes,
      json: response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(bytes) : null }
  }
  const get = id => httpCall(id)
  const claim = (op, hash = op.sha256) => httpCall(op.op_id, '/claim', { sha256: hash })
  const submit = (op, claimId, state, data = null, error = null) =>
    httpCall(op.op_id, '/result', { op_id: op.op_id, claim_id: claimId, state, data, error })

  async function receive(message) {
    if (message.op_id) {
      wakeups.push(message)
      const op = (await get(message.op_id)).json
      if (op?.resolved_by === 'owner') {
        const orphan = [...files.values()].find(file => file.op_id === op.op_id && !file.registered)
        if (orphan) {
          orphan.grants = []
          orphan.managed = []
          unused.set(orphan.file_id, orphan)
        }
      }
      return { accepted: true }
    }
    if (message.read === 'accounts') {
      reads.push(message)
      return { ok: true, data: { apps, accounts: [...accounts.values()]
        .filter(row => row.owner === message.owner_id).map(row => row.account),
        unused_files: [...unused.values()].filter(file => file.owner === message.owner_id)
          .map(({ file_id, link, op_id }) => ({ file_id, link, op_id })) }, error: null }
    }
    if (message.read === 'status') {
      reads.push(message)
      const file = files.get(message.file_id)
      if (file?.registered && file.owner === message.owner_id && file.account_id === message.account_id) {
        return { ok: true, data: status(file), error: null }
      }
    }
    if (message.oauth_callback) {
      const { op_id, owner_id, state, code } = message.oauth_callback
      const request = oauth.get(state)
      if (!request || request.op.owner_id !== owner_id || request.op.op_id !== op_id || code !== 'sample-code') return { accepted: false }
      oauth.delete(state)
      callbacks.push({ op_id, owner_id })
      const data = { account: { ...studioAccount, app_id: request.op.args.app_id,
        company: apps.find(app => app.id === request.op.args.app_id).company } }
      const result = await submit(request.op, request.claimId, 'succeeded', data)
      if (result.status !== 204) return { accepted: false }
      accounts.set(data.account.id, { owner: owner_id, account: data.account })
      return { accepted: true }
    }
    return { ok: false, data: null, error: failure('offline') }
  }
  const server = net.createServer(connection => {
    let line = ''
    connection.on('error', () => {})
    connection.on('data', async chunk => {
      line += chunk
      if (!line.endsWith('\n')) return
      try { connection.end(JSON.stringify(await receive(JSON.parse(line))) + '\n') }
      catch { connection.destroy() }
    })
  }).listen(socket)
  await once(server, 'listening')
  await chmod(socket, 0o660)

  async function readSocket(message) {
    const connection = net.createConnection(socket)
    connection.setEncoding('utf8')
    let reply = ''
    connection.on('data', chunk => { reply += chunk })
    connection.on('connect', () => connection.write(JSON.stringify(message) + '\n'))
    await once(connection, 'end')
    return JSON.parse(reply)
  }

  async function wakeFor(id) {
    for (let i = 0; i < 200; i++) {
      if (wakeups.some(message => message.op_id === id)) return
      await wait(20)
    }
    throw new Error('helper wake-up missing')
  }
  async function begin(id) {
    await wakeFor(id)
    const { json: op, status } = await get(id)
    if (status !== 200) throw new Error('operation envelope missing')
    const payload = op.sha256 ? (await httpCall(id, '/content')).bytes : null
    if (payload && sha(payload) !== op.sha256) throw new Error('payload does not match hash')
    const { json, status: claimed } = await claim(op)
    if (claimed !== 200) throw new Error('claim failed: ' + JSON.stringify(json))
    return { op, payload, claimId: json.claim_id }
  }

  async function run(id, { fail, lose = false, change, expiry = Date.now() + 300_000, beforeResult, partial = false } = {}) {
    const task = await begin(id)
    const { op, payload, claimId } = task
    const args = op.args
    let file = files.get(op.file_id)
    if (change) change(file)
    const { expected } = args
    if (!fail && expected && (file.stamp.access_tag !== expected.access_tag ||
        file.stamp.feedback_tag !== expected.feedback_tag ||
        (args.baseline_sha256 && sha(file.markdown) !== args.baseline_sha256))) fail = 'changed_since'
    if (fail) return { ...task, result: await submit(op, claimId, 'failed', null, failure(fail)) }
    let data
    switch (op.kind) {
      case 'connect_account': {
        const state = randomUUID()
        oauth.set(state, { op, claimId })
        data = { authorize_url: `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`, expires_at: expiry }
        return { ...task, state, data, result: await submit(op, claimId, 'awaiting_oauth', data) }
      }
      case 'disconnect_account': {
        const row = accounts.get(op.account_id)
        row.account = { ...row.account, state: 'disconnected' }
        data = { account: row.account }
        break
      }
      case 'new_copy':
      case 'create_and_share': {
        const file_id = 'g_' + (files.size + 1)
        const confirmed = partial ? { ...args, people: args.people.slice(0, -1) } : args
        file = { file_id, link: `https://docs.google.com/document/d/${file_id}/edit`,
          owner: op.owner_id, account_id: op.account_id, op_id: op.op_id, title: op.title,
          markdown: exported(payload.toString()), stamp: { ...baseStamp },
          grants: lose ? [] : grants(confirmed), managed: [], replies: [], comments: [] }
        file.managed = file.grants.filter(g => g.type === 'user').map(g => g.id)
        files.set(file_id, file)
        data = { file_id, link: file.link, access: access(file), snapshot: snapshot(file) }
        if (partial) {
          const actual = new Set(data.access.access.map(g => g.email))
          data.access.not_added = args.people.filter(p => !actual.has(p.email))
            .map(({ email }) => ({ email, code: 'recipient_refused' }))
        }
        break
      }
      case 'set_access':
        file.grants = grants(args)
        file.managed = file.grants.filter(g => g.type === 'user').map(g => g.id)
        stamp(file, 'access')
        data = access(file)
        break
      case 'send_version':
        file.markdown = exported(JSON.parse(payload).after.html)
        stamp(file)
        data = { published: true, snapshot: snapshot(file) }
        break
      case 'reply': {
        if (op.after_op_id ? args.expected !== null : !args.expected) throw new Error('invalid reply guard')
        const { id, thread_id, text } = args.reply
        const google_id = 'reply_' + (file.replies.length + 1)
        file.replies.push({ id, thread_id, text, google_id })
        file.comments.push({ parent_id: thread_id, state: 'open', deleted: false })
        stamp(file, 'feedback')
        data = { posted: { id, thread_id, google_id }, stamp: file.stamp }
        break
      }
      case 'agree':
        if (args.view_only) {
          file.grants = file.grants.map(g => ({ ...g, role: 'reader' }))
          stamp(file, 'access')
        }
        data = { pdf: pdf(file.stamp.revision_id), access: access(file), view_only_complete: true }
        break
      case 'stop':
        file.grants = file.deleted ? [] : file.grants.filter(g => !args.managed_ids.includes(g.id) && g.type !== 'anyone')
        file.managed = []
        data = { access: access(file), external_people: file.grants.filter(g => g.type === 'user').length }
        break
    }
    if (lose) {
      const known = op.kind === 'send_version' ? { published: true, snapshot: null } : null
      return { ...task, data, file, result: await submit(op, claimId, 'reconciling', known, failure('outcome_unknown')) }
    }
    if (beforeResult) await beforeResult(data, task)
    const result = await submit(op, claimId, partial ? 'partial' : 'succeeded', data, partial ? failure('recipient_refused') : null)
    if (file && result.status === 204) file.registered = true
    return { ...task, data, file, result }
  }

  return { config, token, httpCall, readSocket, get, claim, submit, wakeFor, begin, run, wakeups, callbacks, reads, files, apps, accounts,
    close: async () => { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }) } }
}
