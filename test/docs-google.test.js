import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { parseFragment } from 'parse5'
import { renderGoogleHtml } from '../src/docs-google-html.js'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { makeWsClient, startTestServer } from './helpers.js'
import { failure, makeFakeGoogleHelper, samplePdf, sha, studio, studioAccount } from './support/fake-google-helper.js'

const drawingBefore = 'Poster draft\n\n```svg\n<svg viewBox="0 0 24 12"><rect width="24" height="12" fill="#f60"/></svg>\n```'
const drawingUnchanged = drawingBefore.replace('Poster draft', 'Poster review')
const drawingChanged = drawingUnchanged.replace('#f60', '#06f')

const request_id = () => randomUUID()
const invite = { email: 'maya@bloom.example', role: 'commenter' }
const access = { people: [invite], anyone: null, notify: true, message: null }
const stampReview = (db, revision = 7) => db.prepare(
  "UPDATE google_files SET review_revision=?,shown_revision=? WHERE state='active'").run(revision, revision)
const fileRow = (db, docId) => db.prepare(`SELECT f.* FROM google_files f JOIN google_doc_state d
  ON d.current_file_id=f.id WHERE d.doc_id=?`).get(docId)
const responseOp = async call => {
  const response = await call
  assert.equal(response.status, 202, JSON.stringify(response.json))
  return response.json.op
}

async function setup(t, { enabled = true, connect = true, markdown = '# Spring proposal\n\nPhotos and posters.', helperConfig = {} } = {}) {
  const helper = await makeFakeGoogleHelper()
  let at = Date.now()
  const s = await startTestServer({ googleShare: enabled, googleHelper: { ...helper.config, now: () => at, ...helperConfig },
    webOrigins: ['https://journal.studio.example'] })
  t.after(async () => { await s.close(); await helper.close() })
  const maya = await createUser(s.db, 'maya', 'sample-password')
  const other = await createUser(s.db, 'studio', 'sample-password')
  const owner = createClientDevice(s.db, maya.id, 'phone')
  const stranger = createClientDevice(s.db, other.id, 'phone')
  const agent = createAgent(s.db, maya.id, 'desk')
  const call = (path, method = 'GET', body = null, device = owner) => s.http(path, { method, token: device.token, body })
  upsertConversation(s.db, { id: 'studio-chat', ownerUserId: maya.id, agentDeviceId: agent.deviceId, agentKind: 'claude' })
  const agentPath = '/conversations/studio-chat/docs'
  const createDoc = async (source = markdown) => (await call(agentPath, 'POST', {
    title: 'Spring proposal', markdown: source, mutation_key: request_id(),
  }, agent)).json.doc
  const doc = await createDoc()
  const path = `/docs/${doc.id}/google`
  const edit = (source, base_version = 1, title) => call(agentPath + '/' + doc.id, 'PUT',
    { markdown: source, base_version, mutation_key: request_id(), ...(title && { title }) }, agent)
  const createBody = (overrides = {}) => ({ request_id: request_id(), version: 1, account_id: studioAccount.id,
    format: 'doc', ...access, ...overrides })
  const share = (overrides = {}, p = path) => call(p, 'POST', createBody(overrides))
  const connectTap = async (body = {}) => {
    const reply = await fetch(s.base + '/google/accounts/connect', { method: 'POST',
      headers: { authorization: 'Bearer ' + owner.token, 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: request_id(), ...body }) })
    assert.equal(reply.status, 202)
    const cookie = reply.headers.get('set-cookie')
    assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/)
    return { op: (await reply.json()).op, cookie: cookie.split(';')[0] }
  }
  const callback = (state, cookie, device) => fetch(
    `${s.base}/google/callback?state=${encodeURIComponent(state)}&code=sample-code`, {
      redirect: 'manual', headers: { cookie, ...(device && { authorization: 'Bearer ' + device.token }) },
    })
  const oauth = async () => {
    const connect = await connectTap()
    const task = await helper.run(connect.op.op_id)
    assert.equal(task.result.status, 204, JSON.stringify(task.result.json))
    const result = await callback(task.state, connect.cookie)
    assert.equal(result.status, 303)
    return task
  }
  const connected = connect && enabled ? await oauth() : null
  return { s, helper, call, doc, path, owner, agent, stranger, createBody, share, edit, createDoc, connectTap,
    callback, connected, clock: ms => { at += ms }, now: () => at }
}

async function published(h, overrides) {
  const op = await responseOp(h.share(overrides))
  const run = await h.helper.run(op.op_id)
  assert.equal(run.result.status, 204, JSON.stringify(run.result.json))
  return run
}

async function prepareSend(h, file, choices = {}) {
  const body = { file_id: file, version: 2, review_revision: 7, replies: [], note: null, ...choices }
  const preview = await h.call(h.path + '/outward-preview', 'POST', { ...body, reply: null })
  assert.equal(preview.status, 200, JSON.stringify(preview.json))
  return { body: { ...body, request_id: request_id(), preview_sha256: preview.json.preview_sha256 }, preview: preview.json }
}

const fixtureText = name => readFile(new URL(`./fixtures/google-share/${name}`, import.meta.url), 'utf8')
const fixtureJson = async name => JSON.parse(await fixtureText(name))

const ordered = value => JSON.stringify(value, (_, member) => member && typeof member === 'object' && !Array.isArray(member) ?
  Object.fromEntries(Object.keys(member).sort().map(key => [key, member[key]])) : member, 2) + '\n'
async function fixture(name, task, helper) {
  const { op, claimId, payload } = task
  const { json: result } = await helper.httpCall(op.op_id, '/result')
  const normalize = value => JSON.parse(JSON.stringify(value, (key, v) => {
    if (v === op.op_id) return 'op_1'
    if (key === 'request_id') return 'req_1'
    if (key === 'after_op_id' && v) return 'op_previous'
    if (key === 'doc_id' && v) return 'doc_1'
    if (key === 'owner_id') return 'owner_1'
    if (key === 'device_id') return 'device_1'
    if (v === claimId) return 'claim_1'
    if (key === 'created_at') return 1000
    if (key === 'expires_at') return 601000
    if (key === 'return_id') return 'return_1'
    if (key === 'authorize_url') return 'https://accounts.google.com/o/oauth2/v2/auth?state=sample-state'
    return v
  }))
  const current = ['awaiting_oauth', 'reconciling'].includes(result.state) ? (await helper.get(op.op_id)).json : op
  const document = { envelope: normalize(current), result: normalize(result), ...(payload ? { content: payload.toString() } : {}) }
  assert.equal(ordered(document), await fixtureText(name + '.json'))
}

test('owner authorization, idempotent taps, busy slot, and private frozen bytes', async t => {
  const h = await setup(t, { markdown: '# Spring proposal\n\n<!-- matron:internal -->omit this<!-- /matron:internal -->\n' +
    'See [viewer](https://journal.studio.example/l/sample) and /sample/private.txt.\n\n<!-- omit this too -->' })
  const socket = await makeWsClient(h.s.base, { token: h.owner.token, hello: { features: ['google_docs_share_v1'] } })
  t.after(() => socket.close())
  assert.equal((await socket.waitFor(f => f.op === 'hello_ok')).features.google_docs_share_v1, true)
  await socket.waitFor(f => f.kind === 'docs_google' && f.op === 'refresh')
  const body = h.createBody()
  assert.equal((await h.call(h.path, 'POST', body, h.agent)).status, 403)
  assert.equal((await h.call(h.path, 'POST', body, h.stranger)).status, 404)
  const op = await responseOp(h.call(h.path, 'POST', body))
  assert.equal((await responseOp(h.call(h.path, 'POST', body))).op_id, op.op_id)
  assert.equal((await h.call(h.path, 'POST', { ...body, notify: false })).json.error, 'request_id_reused')
  assert.equal((await h.share()).json.error, 'busy')
  assert.equal((await h.call('/google/ops/' + op.op_id, 'GET', null, h.stranger)).status, 404)
  assert.equal((await h.call(`/google/ops/${op.op_id}/content`)).status, 404)
  assert.equal((await h.helper.httpCall(op.op_id, '', undefined, null)).status, 401)
  assert.equal((await h.helper.httpCall(op.op_id, '', undefined, h.owner.token)).status, 403)
  await h.helper.wakeFor(op.op_id)
  const wireOp = (await h.helper.get(op.op_id)).json
  const bytes = (await h.helper.httpCall(op.op_id, '/content')).bytes
  assert.match(bytes.toString(), /viewer/)
  assert.doesNotMatch(bytes.toString(), /omit|\/sample\/private|journal\.studio|matron:internal/)
  assert.equal(wireOp.sha256, sha(bytes))
  assert.equal((await h.helper.claim(wireOp, '0'.repeat(64))).status, 400)
  h.s.db.prepare("UPDATE google_ops SET payload_bytes=? WHERE op_id=?").run(Buffer.from('altered'), op.op_id)
  assert.equal((await h.helper.claim(wireOp)).status, 400)
  h.s.db.prepare("UPDATE google_ops SET payload_bytes=? WHERE op_id=?").run(bytes, op.op_id)
  await h.edit('Updated private draft.')
  assert.deepEqual((await h.helper.httpCall(op.op_id, '/content')).bytes, bytes)
  assert.equal((await h.helper.claim(wireOp)).status, 409)
  assert.equal((await h.call('/google/ops/' + op.op_id)).json.op.error.code, 'changed_since')
  const next = await responseOp(h.share({ version: 2 }))
  h.clock(600_001)
  assert.equal((await h.helper.claim((await h.helper.get(next.op_id)).json)).status, 410)
})

test('review gate records refusals and only gives the successor a claim after success', async t => {
  const h = await setup(t)
  const { data: { file_id: id } } = await published(h)
  assert.equal((await h.edit('Private draft v2.')).status, 200)
  const unseen = { file_id: id, version: 2, review_revision: 0, replies: [], note: 'Posters are included.', request_id: request_id(),
    preview_sha256: '0'.repeat(64) }
  const refusal = await h.call(h.path + '/send', 'POST', unseen)
  assert.equal(refusal.status, 409)
  assert.equal(refusal.json.error, 'changed_since')
  assert.equal(refusal.json.op.state, 'failed')
  assert.deepEqual(await h.call(h.path + '/send', 'POST', unseen), refusal)
  stampReview(h.s.db)
  const { body, preview } = await prepareSend(h, id, { note: 'Posters are included. /sample/private.txt' })
  const changed = await h.call(h.path + '/send', 'POST', { ...body, note: 'Changed note.' })
  assert.equal(changed.json.error, 'changed_since')
  const tap = await h.call(h.path + '/send', 'POST', body)
  assert.equal(tap.status, 202, JSON.stringify(tap.json))
  const [send, note] = tap.json.ops
  const message = (await h.helper.get(note.op_id)).json
  assert.equal(message.args.reply.text, preview.messages[0].text)
  assert.equal((await h.helper.claim(message)).status, 409)
  assert.equal((await h.helper.run(send.op_id, { fail: 'changed_since' })).result.status, 204)
  assert.equal((await h.call('/google/ops/' + note.op_id)).json.op.error.code, 'dependency_failed')
  assert.deepEqual((await h.call(h.path + '/send', 'POST', body)).json.ops.map(op => op.op_id), [send.op_id, note.op_id])
})

test('wire fixtures round-trip all operation kinds including same-link send, agreement, and history', async t => {
  const h = await setup(t)
  await fixture('connect-account', h.connected, h.helper)
  const first = await published(h)
  await fixture('create-and-share', first, h.helper)
  const id = first.data.file_id
  const body = { ...h.createBody(), mode: 'new', previous_file_id: id }
  assert.equal((await h.call(h.path + '/copy', 'POST', body)).json.error, 'stop_first')
  const run = async (name, call) => {
    const op = await responseOp(call)
    const result = await h.helper.run(op.op_id)
    assert.equal(result.result.status, 204, JSON.stringify(result.result.json))
    await fixture(name, result, h.helper)
    return result
  }
  await run('set-access', h.call(h.path + '/access', 'PUT', { ...access, file_id: id, request_id: request_id() }))
  await h.edit('# Spring proposal\n\nPhotos, posters and displays.', 1, 'Spring proposal v2')
  stampReview(h.s.db)
  const { body: sendBody } = await prepareSend(h, id, { note: 'Displays are included.' })
  const tap = await h.call(h.path + '/send', 'POST', sendBody)
  assert.equal(tap.status, 202, JSON.stringify(tap.json))
  const [send, note] = tap.json.ops
  const sending = await h.helper.run(send.op_id)
  assert.equal(sending.result.status, 204)
  assert.equal(sending.file.title, 'Spring proposal')
  await fixture('send-version', sending, h.helper)
  const replying = await h.helper.run(note.op_id)
  assert.equal(replying.result.status, 204)
  await fixture('reply', replying, h.helper)
  stampReview(h.s.db, 8)
  const agree = await run('agree', h.call(h.path + '/agree', 'POST', {
    request_id: request_id(), file_id: id, version: 2, review_revision: 8, view_only: true,
  }))
  const history = (await h.call(h.path + '/history')).json.versions
  assert.equal(history[0].version, 2)
  assert.equal(history[0].sent[0].file_id, id)
  const pdfPath = history[0].agreed[0].pdf_url
  const pdf = await fetch(h.s.base + pdfPath, { headers: { authorization: 'Bearer ' + h.owner.token } })
  assert.equal(pdf.headers.get('content-type'), 'application/pdf')
  assert.equal(pdf.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), samplePdf)
  assert.equal((await h.call(pdfPath, 'GET', null, h.stranger)).status, 404)
  assert.equal((await h.call(`/docs/${h.doc.id}`, 'DELETE', { mutation_key: request_id(), base_version: 2 })).json.error, 'stop_first')
  await run('stop', h.call(h.path, 'DELETE', { file_id: id, request_id: request_id() }))
  assert.equal((await h.call(h.path)).json.file.agreed_version, 2)
  assert.equal((await h.call(pdfPath)).status, 200)
  const draft = { file_id: id, base_version: 2, mutation_key: request_id() }
  assert.deepEqual((await h.call(h.path + '/new-draft', 'POST', draft)).json, { new_round: true })
  assert.deepEqual((await h.call(h.path + '/new-draft', 'POST', draft)).json, { new_round: true })
  const copy = await run('new-copy', h.call(h.path + '/copy', 'POST', { ...body, version: 2, request_id: request_id() }))
  assert.notEqual(copy.data.file_id, agree.op.file_id)
  await run('disconnect-account', h.call('/google/accounts/' + studioAccount.id, 'DELETE', { request_id: request_id() }))
  assert.deepEqual((await h.call('/google/accounts')).json.accounts, [])
})

test('reconciliation holds the slot, repeat claim survives the deadline, parked replies expire and terminal results replay', async t => {
  const h = await setup(t)
  const { data: { file_id: id } } = await published(h)
  await h.edit('Version two.')
  stampReview(h.s.db)
  const { body } = await prepareSend(h, id, { note: 'A note.' })
  const tap = await h.call(h.path + '/send', 'POST', body)
  assert.equal(tap.status, 202, JSON.stringify(tap.json))
  const [send, reply] = tap.json.ops
  const task = await h.helper.run(send.op_id, { lose: true })
  assert.equal(task.result.status, 204)
  await fixture('reconciling-send', task, h.helper)
  const stopBody = { file_id: id, request_id: request_id() }
  assert.equal((await h.call(h.path + '/access', 'PUT', { ...stopBody, ...access })).json.error, 'busy')
  h.clock(600_001)
  assert.equal((await h.helper.claim(task.op)).json.claim_id, task.claimId)
  assert.equal((await h.helper.claim((await h.helper.get(reply.op_id)).json)).status, 410)
  assert.equal((await h.call('/google/ops/' + reply.op_id)).json.op.error.code, 'dependency_failed')
  assert.equal((await h.helper.submit(task.op, task.claimId, 'succeeded', task.data)).status, 204)
  assert.equal((await h.helper.submit(task.op, task.claimId, 'succeeded', task.data)).status, 204)
  assert.equal((await h.helper.submit(task.op, task.claimId, 'failed', null, failure('failed'))).status, 409)
})

test('unverified creates restart explicitly, never adopt stray files, and known partial creates keep the link', async t => {
  const h = await setup(t)
  const op = await responseOp(h.share())
  const lost = await h.helper.run(op.op_id, { lose: true })
  assert.equal(lost.result.status, 204)
  await fixture('reconciling-create', lost, h.helper)
  const route = '/google/ops/' + op.op_id + '/resolve'
  for (const outcome of ['went_through', 'did_not']) {
    assert.equal((await h.call(route, 'POST', { request_id: request_id(), outcome })).status, 400)
  }
  const body = { request_id: request_id(), outcome: 'start_again' }
  const resolved = await h.call(route, 'POST', body)
  assert.equal(resolved.status, 200)
  assert.equal(resolved.json.op.state, 'failed')
  assert.deepEqual(await h.call(route, 'POST', body), resolved)
  assert.equal((await h.helper.get(op.op_id)).json.resolved_by, 'owner')
  assert.equal((await h.helper.submit(lost.op, lost.claimId, 'succeeded', lost.data)).status, 409)
  for (let i = 0; i < 80 && h.helper.wakeups.filter(w => w.op_id === op.op_id).length < 2; i++) await wait(25)
  let listed
  for (let i = 0; i < 10; i++) {
    listed = (await h.call('/google/accounts')).json.unused_files
    if (listed.length) break
    await wait(25)
  }
  assert.deepEqual(listed, [{ link: lost.file.link }])
  assert.deepEqual(lost.file.grants, [])
  const raw = await h.helper.readSocket({ read: 'accounts', owner_id: lost.op.owner_id })
  raw.data.unused_files[0].op_id = 'op_1'
  assert.deepEqual(raw, (await fixtureJson('accounts-unused-file.json')).response)
  const invited = { email: 'alex@bloom.example', role: 'reader' }
  const next = await responseOp(h.share({ people: [invited, invite] }))
  const partial = await h.helper.run(next.op_id, { partial: true, beforeResult: async (data, { op, claimId }) => {
    const known = await h.helper.submit(op, claimId, 'reconciling', { ...data, access: null }, failure('outcome_unknown'))
    assert.equal(known.status, 400)
  } })
  assert.equal(partial.result.status, 204, JSON.stringify(partial.result.json))
  await fixture('partial-create', partial, h.helper)
  assert.notEqual(partial.data.file_id, lost.file.file_id)
  assert.deepEqual((await h.call(h.path)).json.file.people, [invited])
  assert.equal((await h.call(h.path)).json.file.link, partial.file.link)
  assert.equal((await h.call('/google/ops/' + next.op_id + '/resolve', 'POST',
    { request_id: request_id(), outcome: 'start_again' })).status, 409)
  assert.equal((await h.call('/google/ops/' + next.op_id)).json.op.result.not_added[0].email, invite.email)

  const previous = partial.data.file_id
  const stop = await responseOp(h.call(h.path, 'DELETE', { file_id: previous, request_id: request_id() }))
  assert.equal((await h.helper.run(stop.op_id)).result.status, 204)
  const copy = () => h.call(h.path + '/copy', 'POST', { ...h.createBody(), mode: 'new', previous_file_id: previous })
  const copyOp = await responseOp(copy())
  const uncertainCopy = await h.helper.run(copyOp.op_id, { lose: true })
  assert.equal(uncertainCopy.result.status, 204)
  const copyResolve = outcome => h.call('/google/ops/' + copyOp.op_id + '/resolve', 'POST', { request_id: request_id(), outcome })
  assert.equal((await copyResolve('did_not')).status, 400)
  assert.equal((await copyResolve('went_through')).status, 400)
  assert.equal((await copyResolve('start_again')).json.op.state, 'failed')
  assert.equal((await h.call(h.path)).json.file.file_id, previous)
  const nextCopy = await responseOp(copy())
  assert.equal((await h.helper.run(nextCopy.op_id)).result.status, 204)
})

test('agreement rejects a bad PDF atomically and Stop recovers a known deletion or a missing Matron draft', async t => {
  const h = await setup(t)
  const first = await published(h)
  const id = first.data.file_id
  stampReview(h.s.db)
  const agree = await responseOp(h.call(h.path + '/agree', 'POST', {
    request_id: request_id(), file_id: id, version: 1, review_revision: 7, view_only: false,
  }))
  const task = await h.helper.run(agree.op_id, { beforeResult: d => { d.pdf.sha256 = '0'.repeat(64) } })
  assert.equal(task.result.status, 400)
  assert.equal(fileRow(h.s.db, h.doc.id).state, 'active')
  assert.equal(h.s.db.prepare('SELECT count(*) FROM google_agreed_pdfs').pluck().get(), 0)
  task.data.pdf.sha256 = sha(samplePdf)
  assert.equal((await h.helper.submit(task.op, task.claimId, 'succeeded', task.data)).status, 204)
  first.file.deleted = true
  const stop = await responseOp(h.call(h.path, 'DELETE', { file_id: id, request_id: request_id() }))
  const stopped = await h.helper.run(stop.op_id)
  assert.equal(stopped.result.status, 204)
  await fixture('stop-deleted', stopped, h.helper)
  const other = await h.createDoc('Another draft.')
  const otherPath = `/docs/${other.id}/google`
  const otherOp = await responseOp(h.share({}, otherPath))
  const otherFile = await h.helper.run(otherOp.op_id)
  assert.equal(otherFile.result.status, 204)
  h.s.db.prepare('DELETE FROM docs WHERE id=?').run(other.id)
  assert.equal((await h.call(otherPath)).json.version, null)
  const recovery = await responseOp(h.call(otherPath, 'DELETE', { file_id: otherFile.data.file_id, request_id: request_id() }))
  assert.equal((await h.helper.run(recovery.op_id)).result.status, 204)
})

test('OAuth binds the callback to the device and owner, refuses replay and expiry, and stores no code', async t => {
  const h = await setup(t, { connect: false })
  h.helper.apps.push({ id: 'bloom', company: 'Bloom' })
  const omitted = await h.call('/google/accounts/connect', 'POST', { request_id: request_id() })
  assert.equal(omitted.status, 400)
  const tap = await h.connectTap({ app_id: studio.id })
  const first = await h.helper.run(tap.op.op_id, { expiry: h.now() + 100 })
  assert.equal(first.result.status, 204)
  await fixture('awaiting-oauth', first, h.helper)
  assert.equal((await h.callback(first.state, tap.cookie, h.stranger)).status, 400)
  assert.equal((await h.callback('wrong-state', tap.cookie)).status, 400)
  const accepted = await h.callback(first.state, tap.cookie)
  assert.equal(accepted.status, 303)
  assert.equal(accepted.headers.get('referrer-policy'), 'no-referrer')
  assert.doesNotMatch(accepted.headers.get('location'), /sample-code/)
  assert.equal((await h.callback(first.state, tap.cookie)).status, 400)
  assert.equal(h.helper.callbacks.length, 1)
  assert.doesNotMatch(JSON.stringify(h.s.db.prepare('SELECT * FROM google_ops').all()), /sample-code/)
  const again = await h.connectTap({ app_id: studio.id, account_id: studioAccount.id })
  const expired = await h.helper.run(again.op.op_id, { expiry: h.now() + 100 })
  assert.equal(expired.result.status, 204)
  h.clock(101)
  assert.equal((await h.callback(expired.state, again.cookie)).status, 400)
  assert.equal(h.helper.callbacks.length, 1)
})

test('switch off exposes neither owner routes, helper listener, nor negotiated feature', async t => {
  const h = await setup(t, { enabled: false })
  assert.equal((await h.call('/google/accounts')).status, 404)
  assert.equal((await h.call(h.path, 'POST', h.createBody(), h.agent)).status, 404)
  assert.equal((await h.call('/google/callback')).status, 404)
  await assert.rejects(h.helper.get('op_1'), /fetch failed/)
  const conn = await makeWsClient(h.s.base, { token: h.owner.token, hello: { features: ['google_docs_share_v1'] } })
  t.after(() => conn.close())
  const hello = await conn.waitFor(f => f.op === 'hello_ok')
  assert.equal(hello.features?.google_docs_share_v1, undefined)
  assert.deepEqual(h.helper.wakeups, [])
})

test('standalone reply binds draft, account and words and rejects oversized messages and mentions', async t => {
  const h = await setup(t)
  const { data: { file_id: id }, file } = await published(h)
  const stored = fileRow(h.s.db, h.doc.id)
  h.s.db.prepare(`INSERT INTO google_feedback(id,google_file_id,kind,google_id,source_key,source_revision,author_label,
    text,occurred_at,first_seen_at,state,origin,thread_id) VALUES(?,?,'comment','comment_1','comment_1','1','Maya',
    'Are posters included?',1000,1000,'new','client','comment_1')`).run('point_1', stored.id)
  const preview = (value) => h.call(h.path + '/outward-preview', 'POST', { file_id: id, version: null,
    review_revision: 0, replies: [], note: null, reply: { point_id: 'point_1', text: value } })
  const words = 'Yes. /sample/private.txt'
  const original = await preview(words)
  assert.equal(original.status, 200)
  const body = { request_id: request_id(), file_id: id, point_id: 'point_1', text: words,
    preview_sha256: original.json.preview_sha256 }
  assert.equal((await h.call(h.path + '/reply', 'POST', { ...body, text: 'Different words.' })).json.error, 'changed_since')
  for (const prefix of ['@', '+']) {
    assert.equal((await preview(prefix + invite.email)).json.error, 'unsupported_content')
    assert.equal((await h.call(h.path + '/reply', 'POST', { ...body, text: prefix + invite.email })).json.error, 'unsupported_content')
  }
  assert.equal((await preview('🌱'.repeat(513))).status, 413)
  assert.equal((await h.call(h.path + '/reply', 'POST', { ...body, text: '🌱'.repeat(513) })).status, 413)
  await h.edit('Updated draft.')
  assert.equal((await h.call(h.path + '/reply', 'POST', body)).json.error, 'changed_since')
  body.preview_sha256 = (await preview(words)).json.preview_sha256
  h.helper.accounts.get(studioAccount.id).account.company = 'Studio Design'
  await h.call('/google/accounts')
  assert.equal((await h.call(h.path + '/reply', 'POST', body)).json.error, 'changed_since')
  const latest = (await preview(words)).json
  body.preview_sha256 = latest.preview_sha256
  const tap = await responseOp(h.call(h.path + '/reply', 'POST', body))
  const reply = await h.helper.run(tap.op_id)
  assert.equal(reply.result.status, 204)
  await fixture('standalone-reply', reply, h.helper)
  assert.equal(file.replies[0].text, latest.messages[0].text)
})

test('owner can resolve a parked write and Stop and Disconnect can pass a parked chain', async t => {
  const h = await setup(t)
  const { data: { file_id: id } } = await published(h)
  await h.edit('Version two.')
  stampReview(h.s.db)
  const { body } = await prepareSend(h, id, { note: 'One note.' })
  const tap = await h.call(h.path + '/send', 'POST', body)
  assert.equal(tap.status, 202)
  const [send, note] = tap.json.ops
  const parked = await h.helper.run(send.op_id, { lose: true })
  assert.equal(parked.result.status, 204)
  const stop = await responseOp(h.call(h.path, 'DELETE', { file_id: id, request_id: request_id() }))
  const other = await h.createDoc('Another draft.')
  const parallel = await responseOp(h.share({}, `/docs/${other.id}/google`))
  assert.equal((await h.helper.run(parallel.op_id)).result.status, 204)
  assert.equal((await h.helper.run(stop.op_id)).result.status, 204)
  const disconnect = await responseOp(h.call('/google/accounts/' + studioAccount.id, 'DELETE', { request_id: request_id() }))
  assert.equal((await h.helper.run(disconnect.op_id)).result.status, 204)
  const resolve = await h.call('/google/ops/' + send.op_id + '/resolve', 'POST', { request_id: request_id(), outcome: 'went_through' })
  assert.equal(resolve.status, 200, JSON.stringify(resolve.json))
  assert.equal(resolve.json.op.state, 'partial')
  assert.equal(resolve.json.op.result, null)
  assert.equal(fileRow(h.s.db, h.doc.id).shown_revision, null)
  assert.equal((await h.call('/google/ops/' + note.op_id)).json.op.error.code, 'dependency_failed')
  assert.equal((await h.helper.submit(parked.op, parked.claimId, 'succeeded', parked.data)).status, 409)
})

test('flag on without private listener credentials stays off', async t => {
  const h = await setup(t, { connect: false, helperConfig: { tokenFile: null } })
  assert.equal((await h.call('/google/accounts')).status, 404)
  await assert.rejects(h.helper.get('op_1'), /fetch failed/)
})

test('rotated provider metadata leaves a seen batch valid and unchanged suggestions block agreement', async t => {
  const h = await setup(t)
  const { data: { file_id: id }, file } = await published(h)
  stampReview(h.s.db)
  const change = await responseOp(h.call(h.path + '/access', 'PUT', {
    ...access, request_id: request_id(), file_id: id,
  }))
  const updated = await h.helper.run(change.op_id, { beforeResult: result => {
    result.stamp = { ...result.stamp, access_tag: 'access_1' }
    file.stamp = result.stamp
  } })
  assert.equal(updated.result.status, 204)
  assert.equal(fileRow(h.s.db, h.doc.id).shown_revision, 7)
  const agree = () => h.call(h.path + '/agree', 'POST', {
    request_id: request_id(), file_id: id, version: 1, review_revision: 7, view_only: false,
  })
  h.s.db.prepare("UPDATE google_files SET suggestions_pending=1 WHERE file_id=?").run(id)
  assert.equal((await agree()).json.error, 'suggestions_pending')
  h.s.db.prepare("UPDATE google_files SET suggestions_pending=0 WHERE file_id=?").run(id)
  const op = await responseOp(agree())
  file.stamp = { ...file.stamp, drive_version: '14', modified_at: 3000, revision_id: 'rev_fresh' }
  const task = await h.helper.run(op.op_id)
  assert.equal(task.result.status, 204)
  assert.equal(task.data.pdf.revision_id, 'rev_fresh')
})

test('the frozen HTML fixture contains every allowed tag and only its wire attributes', async t => {
  const h = await setup(t, { markdown: await fixtureText('allowed-markdown.md') })
  const task = await published(h)
  const html = task.payload.toString()
  assert.equal(html, await fixtureText('allowed-markdown.html'))
  assert.match(html, /☐ Open/)
  assert.match(html, /☑ Done/)
  assert.match(html, /\[\^1\] stays typed/)
  assert.match(html, /&lt;aside/)
  assert.doesNotMatch(task.data.snapshot.markdown, /data:image/)
  const allowed = ('p h1 h2 h3 h4 h5 h6 ul ol li blockquote pre code hr table thead tbody tr th td ' +
    'strong em del a br img').split(' ')
  const seen = new Set()
  const walk = ({ childNodes }) => {
    for (const node of childNodes) {
      if (node.nodeName === '#text') continue
      assert.ok(allowed.includes(node.tagName), node.nodeName)
      seen.add(node.tagName)
      const attrs = Object.fromEntries(node.attrs.map(a => [a.name, a.value]))
      const { tagName } = node
      if (tagName === 'img') {
        assert.deepEqual(Object.keys(attrs).sort(), ['alt', 'height', 'src', 'width'])
        assert.equal(node.parentNode.tagName, 'p')
        assert.deepEqual(node.parentNode.childNodes, [node])
        assert.equal(attrs.alt, 'Drawing')
        assert.match(attrs.src, /^data:image\/png;base64,/)
        assert.match(attrs.width, /^[1-9]\d*$/)
        assert.match(attrs.height, /^[1-9]\d*$/)
      } else if (tagName === 'a') {
        assert.deepEqual(Object.keys(attrs), ['href'])
        assert.match(attrs.href, /^(https?:\/\/|mailto:)/)
      } else if (tagName === 'ol' && attrs.start) {
        assert.deepEqual(attrs, { start: '3' })
      } else if (['th', 'td'].includes(tagName)) {
        assert.deepEqual(Object.keys(attrs), ['align'])
        assert.ok(['left', 'center', 'right'].includes(attrs.align))
      } else {
        assert.deepEqual(attrs, {})
      }
      walk(node)
    }
  }
  walk(parseFragment(html))
  assert.deepEqual([...seen].sort(), allowed.sort())
  assert.match(await renderGoogleHtml('- [ ]\tTabs\n- [x]\n  Next line'), /<li>☐ Tabs<\/li>\s*<li>☑ \nNext line<\/li>/)
})

test('drawing bytes stay identical across a prose edit and change when the drawing changes', async t => {
  const h = await setup(t, { markdown: drawingBefore })
  const created = await published(h)
  const image = html => /src="([^"]+)"/.exec(html)[1]
  assert.equal((await h.edit(drawingUnchanged)).status, 200)
  stampReview(h.s.db)
  const { body: firstBody } = await prepareSend(h, created.data.file_id)
  const firstTap = await h.call(h.path + '/send', 'POST', firstBody)
  assert.equal(firstTap.status, 202)
  const first = await h.helper.run(firstTap.json.ops[0].op_id)
  assert.equal(first.result.status, 204)
  const unchanged = JSON.parse(first.payload)
  assert.deepEqual(unchanged, await fixtureJson('send-drawing-unchanged.json'))
  assert.equal(image(unchanged.before.html), image(unchanged.after.html))
  assert.equal(image(unchanged.before.html), image(created.payload.toString()))

  assert.equal((await h.edit(drawingChanged, 2)).status, 200)
  stampReview(h.s.db, 8)
  const { body: secondBody } = await prepareSend(h, created.data.file_id, { version: 3, review_revision: 8 })
  const secondTap = await h.call(h.path + '/send', 'POST', secondBody)
  assert.equal(secondTap.status, 202)
  const second = await h.helper.run(secondTap.json.ops[0].op_id)
  assert.equal(second.result.status, 204)
  const changed = JSON.parse(second.payload)
  assert.deepEqual(changed, await fixtureJson('send-drawing-changed.json'))
  assert.equal(changed.before.html, unchanged.after.html)
  assert.notEqual(image(changed.before.html), image(changed.after.html))
})

test('unsafe SVG and Markdown image links refuse the share before a claim exists', async t => {
  const h = await setup(t, { markdown: '![Poster](./art.png)' })
  const cases = [
    '![Poster](https://studio.example/art.png)',
    '![Poster][cover]\n\n[cover]: /sample/art.png',
    '```svg\n<svg><script>void 0</script></svg>\n```',
    '```svg\n<svg><foreignObject><p>Outside SVG</p></foreignObject></svg>\n```',
    '```svg\n<svg><rect style="fill:url(https://studio.example/art)"/></svg>\n```',
    '```svg\n<svg><rect onclick="void 0"/></svg>\n```',
    '```svg\n<svg><defs><marker id="a" marker-start="url(#a)"><path d="M1 1L4 4"/></marker></defs></svg>\n```',
    '```svg\n<svg width="2000" height="2000"><rect/></svg>\n```',
    '```svg\n<!DOCTYPE svg [<!ENTITY art "Poster">]><svg><text>&art;</text></svg>\n```',
    '```svg\n<svg><circle></svg>\n```',
  ]
  for (const [index, source] of [null, ...cases].entries()) {
    if (source !== null) assert.equal((await h.edit(source, index)).status, 200)
    assert.deepEqual(await h.share({ version: index + 1 }), { status: 400, json: { error: 'unsupported_content' } })
  }
  assert.equal(h.s.db.prepare("SELECT count(*) FROM google_ops WHERE doc_id=?").pluck().get(h.doc.id), 0)
  const nested = await renderGoogleHtml('> ```svg\n> <svg><rect width="8" height="8" /></svg>\n> ```')
  assert.match(nested, /<blockquote>\s*<p><img[^>]*><\/p>\s*<\/blockquote>/)
  const gradient = await renderGoogleHtml('```svg\n<svg viewBox="0 0 8 8"><defs><linearGradient id="paint">' +
    '<stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs>' +
    '<rect width="8" height="8" style="fill:url(#paint)"/></svg>\n```')
  assert.match(gradient, /<p><img [^>]+width="8" height="8"><\/p>/)
})

test('status counts only open and undeleted comment threads', async t => {
  const h = await setup(t)
  const task = await published(h)
  task.file.comments.push(
    { parent_id: null, state: 'open', deleted: false },
    { parent_id: null, state: 'resolved', deleted: false },
    { parent_id: null, state: 'open', deleted: true },
    { parent_id: 'comment_1', state: 'open', deleted: false },
  )
  const { request, response, deleted } = await fixtureJson('status-comment-count.json')
  const actual = { ...request, owner_id: task.op.owner_id }
  assert.deepEqual(await h.helper.readSocket(actual), response)
  assert.equal((await h.helper.readSocket({ ...actual, owner_id: 'someone_else' })).ok, false)
  task.file.deleted = true
  assert.deepEqual(await h.helper.readSocket(actual), deleted)
})
