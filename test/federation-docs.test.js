import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { format } from 'node:util'
import { createAgent, createUser } from '../src/auth.js'
import { answerContact, getContactRaw, requestContact } from '../src/contacts.js'
import { pinDevicePrivate, setApnsRegistration } from '../src/db.js'
import { makeFederationClient } from '../src/federation-client.js'
import { newOpId, signEnvelope } from '../src/federation-envelope.js'
import { upsertConversation } from '../src/journal.js'
import { world, post } from './federation-world.js'
import { makeWsClient } from './helpers.js'

const inbox = '/docs/shared-with-me'
const cards = '/docs/share-cards'
const title = 'Private title f6978b'
const markdown = 'Private source 86d4bc'
const ownerText = 'Owner comment 822fb6'
const guestText = 'Guest comment 4fc21a'
const absent = { status: 404, json: { error: 'not_found' } }

async function setup(t, { off, wrapClient, disk, ownerDisk, reverse = false, apnsClients, federationLimits, docEdit = false } = {}) {
  const w = await world(t, { wrapClient, apnsClients, federationLimits, serverOptions: {
    'a.example': { docShare: off !== 'a', docEdit, ...(ownerDisk ? { dbPath: ownerDisk } : {}) },
    'b.example': { docShare: off !== 'b', docEdit, ...(disk ? { dbPath: disk } : {}) },
  } })
  const [owner, guest] = reverse ? ['bob', 'alice'] : ['alice', 'bob']
  const [a, b] = reverse ? [w.b, w.a] : [w.a, w.b]
  const [own, read] = [w.phones[owner], w.phones[guest]]
  const box = createAgent(a.db, w.users[owner].id, 'doc-box')
  const boxCall = (path, opts = {}) => a.http(path, { ...opts, token: box.token })
  const convo = 'remote-doc-source'
  upsertConversation(a.db, { id: convo, ownerUserId: w.users[owner].id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const docs = `/conversations/${convo}/docs`
  const made = await boxCall(docs, post({ title, markdown, mutation_key: randomUUID() }))
  assert.equal(made.status, 201)
  const { id } = made.json.doc
  const contact = getContactRaw(a.db, w.users[owner].id, `${guest}@${b.federation.host}`)
  const sharePath = `/docs/${id}/share`
  const ownerPath = `/docs/${id}/sharing`
  const offer = (mutation_key = randomUUID()) => own(sharePath, post({ contact_id: contact.id, base_version: 1, mutation_key }))
  const edit = () => boxCall(`${docs}/${id}`, { method: 'PUT', body: { markdown: markdown + ' revised', base_version: 1, mutation_key: randomUUID() } })
  const start = async () => {
    const r = await offer()
    assert.equal(r.status, 201, JSON.stringify(r.json))
    await w.settle()
    return r.json.share_id
  }
  const stop = share => own(`${sharePath}/${share}`, { method: 'DELETE' })
  return { ...w, a, b, owner, guest, own, read, box, boxCall, contact, offer, start, stop, edit, sharePath, ownerPath, docId: id }
}

const comment = (share_id, text) => ({
  share_id, mutation_key: randomUUID(), base_version: 1, text,
  anchor: { quote: markdown, occurrence: 1, occurrences: 1 },
})

for (const reverse of [false, true]) test(`remote document flow ${reverse ? 'Bob to Alice' : 'Alice to Bob'}`, async t => {
  const w = await setup(t, { reverse })
  const sock = await makeWsClient(w.b.base, { token: w.tokens[w.guest], hello: { features: ['docs_share_v1'] } })
  t.after(() => sock.close())
  const id = await w.start()
  const path = `${inbox}/${id}`
  await sock.waitFor(f => f.kind === 'docs_share' && f.op === 'changed' && f.share_id === id)
  assert.equal((await w.read(inbox)).json.shares[0].title, title)
  assert.equal((await w.read(path)).json.markdown, markdown)
  const created = await w.read(path + '/threads', post({ ...comment(id, guestText), author: 'owner' }))
  assert.equal(created.status, 201)
  const { thread_id: thread, comment_id: entry } = created.json
  assert.equal((await w.own(w.ownerPath)).json.threads[0].comments[0].author, 'recipient')
  assert.equal((await w.own(cards)).json.cards[0].title, `${w.guest} commented on ${title}`)
  const ownComment = await w.own(`${w.ownerPath}/threads/${thread}/comments`, post({ share_id: id, text: ownerText, mutation_key: randomUUID() }))
  assert.equal(ownComment.status, 201)
  await w.settle()
  const card = (await w.read(cards)).json.cards[0]
  assert.equal(card.title, `${w.owner}@${w.a.federation.host} commented on ${title}`)
  assert.equal(card.thread_id, thread)
  assert.equal((await w.read(`${cards}/${card.id}`, { method: 'PATCH', body: { alert_revision: card.alert_revision } })).status, 204)
  assert.equal((await w.read(`${cards}/${card.id}`)).json.unread, false)
  assert.equal((await w.read(path + '/threads/' + thread, { method: 'PATCH', body: { share_id: id, state: 'resolved' } })).status, 200)
  assert.equal((await w.read(`${path}/threads/${thread}/comments/${entry}`, { method: 'DELETE', body: { share_id: id } })).status, 200)
  assert.equal((await w.edit()).status, 200)
  await w.settle()
  assert.equal((await w.read(path)).json.markdown, markdown + ' revised')
  assert.equal((await w.stop(id)).status, 204)
  await w.settle()
  await sock.waitFor(f => f.kind === 'docs_share' && f.op === 'ended' && f.share_id === id)
  assert.deepEqual(await w.read(path), absent)
  assert.deepEqual((await w.read(inbox)).json.shares, [])
  assert.deepEqual((await w.read(cards)).json.cards, [])
  assert.equal((await w.own(w.ownerPath)).json.threads[0].comments[1].text, ownerText)
})

test('old and switched-off journals receive no offers', async t => {
  const w = await setup(t, { off: 'b' })
  assert.deepEqual(await w.offer(), { status: 409, json: { error: 'peer_unsupported', message: "Their journal can't share documents yet" } })
  assert.equal(w.a.db.prepare("SELECT count(*) n FROM fed_outbox WHERE op LIKE 'doc.%'").get().n, 0)
  assert.deepEqual(await w.read(inbox), absent)
})

test('remote document grants remain comment-only with local editing enabled', async t => {
  const w = await setup(t, { docEdit: true })
  const unsupported = { status: 409, json: { error: 'peer_unsupported', message: "Their journal can't edit shared documents yet" } }
  assert.deepEqual(await w.own(w.sharePath, post({
    contact_id: w.contact.id, base_version: 1, role: 'edit', mutation_key: randomUUID(),
  })), unsupported)
  const id = await w.start()
  assert.deepEqual(await w.own(`${w.sharePath}/${id}`, { method: 'PATCH', body: { role: 'edit' } }), unsupported)
  const path = `${inbox}/${id}`
  const { json: view } = await w.read(path)
  assert.equal(view.role, 'comment')
  assert.equal(view.editable, false)
  assert.equal(view.base, undefined)
  assert.deepEqual(await w.read(path, { method: 'PUT', body: {} }),
    { status: 403, json: { error: 'edit_not_allowed' } })
})

async function database(t, name) {
  const dir = await mkdtemp(join(tmpdir(), 'matron-fed-docs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, name + '.db')
}

test('lost and replayed replies, stop during direct reads and writes, and recipient storage', async t => {
  const disk = await database(t, 'guest')
  const logs = []
  const pushes = []
  for (const level of ['log', 'info', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(format(...args)))
  let intercept
  const w = await setup(t, { disk, apnsClients: { 'b.example': { send: async push => { pushes.push(push); return { status: 200 } } } },
    wrapClient: client => ({
    ...client,
    async postEnvelope(...args) {
      const result = await client.postEnvelope(...args)
      return intercept?.(args[1], result) ?? result
    },
  }) })
  const phone = w.b.db.prepare("SELECT id FROM devices WHERE kind='client' AND user_id=?").pluck().get(w.users.bob.id)
  setApnsRegistration(w.b.db, phone, { apnsToken: 'test-token', apnsEnv: 'prod' })
  const id = await w.start()
  const path = `${inbox}/${id}`
  const body = comment(id, guestText)
  let envelope
  intercept = (op, result) => {
    if (op.op !== 'doc.write') return result
    envelope = op
    throw new Error('answer lost')
  }
  assert.equal((await w.read(path + '/threads', post(body))).status, 503)
  intercept = null
  assert.equal((await w.read(path + '/threads', post(body))).status, 201)
  assert.equal((await w.a.http('/federation/v1', post(envelope))).status, 200)
  assert.equal((await w.own(w.ownerPath)).json.threads.length, 1)
  await w.own(w.ownerPath + '/threads', post(comment(id, ownerText)))
  await w.settle()
  assert.equal((await w.read(path)).status, 200)
  assert.equal((await w.read(cards)).json.cards[0].title, `alice@a.example commented on ${title}`)
  assert.ok(pushes.some(push => push.pushType === 'alert'))
  assert.equal(w.a.db.prepare("SELECT count(*) n FROM fed_receipts WHERE response LIKE '%markdown%'").get().n, 0)
  let release
  const paused = new Promise(resolve => { release = resolve })
  let arrived
  const both = new Promise(resolve => { arrived = resolve })
  let n = 0
  intercept = async (op, result) => {
    if (['doc.read', 'doc.write'].includes(op.op)) {
      if (++n === 2) arrived()
      await paused
    }
    return result
  }
  const reading = w.read(path)
  const writing = w.read(path + '/threads', post(comment(id, guestText)))
  try {
    await both
    assert.equal((await w.stop(id)).status, 204)
    await w.settle()
  } finally { release() }
  assert.deepEqual(await reading, absent)
  assert.deepEqual(await writing, absent)
  assert.equal((await w.a.http('/federation/v1', post(envelope))).status, 404)
  assert.equal(w.b.db.pragma('wal_checkpoint(TRUNCATE)')[0].busy, 0)
  const stored = [await readFile(disk), await readFile(disk + '-wal'), JSON.stringify(w.b.db.prepare('SELECT * FROM fed_outbox').all()),
    JSON.stringify(w.b.db.prepare('SELECT * FROM fed_receipts').all()), logs.join('\n'), JSON.stringify(pushes)]
  for (const data of stored) for (const secret of [title, markdown, ownerText, guestText]) assert.equal(data.includes(secret), false)
})

function notice(w, op, body, id = newOpId()) {
  const envelope = signEnvelope({ from: 'alice@a.example', to: 'bob@b.example', op, body, id }, w.a.federation.key.privateKey)
  return w.b.http('/federation/v1', post(envelope))
}

test('an end before an offer wins over late and replayed notices', async t => {
  const w = await setup(t)
  const share_id = randomUUID()
  const id = newOpId()
  const end = { share_id, revision: 3 }
  const offer = { share_id, revision: 1, created_at: Date.now() }
  assert.equal((await notice(w, 'doc.end', end, id)).status, 200)
  assert.equal((await notice(w, 'doc.offer', offer)).json.result.ended, true)
  assert.equal((await notice(w, 'doc.changed', { share_id, revision: 4, alert_revision: 4 })).json.result.ended, true)
  assert.equal((await notice(w, 'doc.end', end, id)).status, 200)
  assert.equal((await notice(w, 'doc.end', { ...end, revision: 5 }, id)).status, 409)
  assert.deepEqual((await w.read(inbox)).json.shares, [])
  assert.deepEqual((await w.read(cards)).json.cards, [])
  assert.deepEqual(await w.read(`${inbox}/${share_id}`), absent)
})

test('a lost offer acknowledgement retries the same envelope body and creates one inbox entry', async t => {
  const attempts = []
  const w = await setup(t, { wrapClient: client => ({
    ...client,
    async postEnvelope(...args) {
      const result = await client.postEnvelope(...args)
      const envelope = args[1]
      if (envelope.op === 'doc.offer') {
        attempts.push({ id: envelope.id, body: envelope.body })
        if (attempts.length === 1) throw new Error('answer lost')
      }
      return result
    },
  }) })
  const id = await w.start()
  w.a.db.prepare("UPDATE fed_outbox SET next_at=0 WHERE op='doc.offer' AND state='queued'").run()
  await w.settle()
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[0], attempts[1])
  assert.deepEqual((await w.read(inbox)).json.shares.map(share => share.share_id), [id])
})

for (const side of ['owner', 'recipient']) test(`blocking on the ${side} journal ends the grant on both`, async t => {
  const w = await setup(t)
  const id = await w.start()
  const contact = side === 'owner' ? w.contact : getContactRaw(w.b.db, w.users.bob.id, 'alice@a.example')
  const block = side === 'owner' ? w.own : w.read
  assert.equal((await block(`/contacts/${contact.id}/block`, post({}))).status, 200)
  assert.deepEqual(await w.read(`${inbox}/${id}`), absent)
  await w.settle()
  assert.equal((await w.own(w.ownerPath)).json.archives[0].share_id, id)
  assert.deepEqual(await w.read(`${inbox}/${id}`), absent)
})

for (const reason of ['private', 'deleted']) test(`${reason} documents clear the recipient on refused read before end delivery`, async t => {
  const w = await setup(t)
  const id = await w.start()
  if (reason === 'private') pinDevicePrivate(w.a.db, w.box.deviceId, true)
  else assert.equal((await w.own(`/docs/${w.docId}`, {
    method: 'DELETE', body: { base_version: 1, mutation_key: randomUUID() },
  })).status, 204)
  assert.deepEqual(await w.read(`${inbox}/${id}`), absent)
  assert.ok(w.b.db.prepare('SELECT ended_at FROM doc_share_inbox WHERE id=?').pluck().get(id))
  await w.settle()
  assert.deepEqual((await w.read(inbox)).json.shares, [])
})

test('temporary outage and owner pause preserve inbox access for retry', async t => {
  const ownerDisk = await database(t, 'owner')
  const w = await setup(t, { ownerDisk })
  const id = await w.start()
  const path = `${inbox}/${id}`
  await w.stopJournal('a.example')
  const down = await w.read(path)
  assert.equal(down.status, 503)
  assert.match(down.json.message, /can't be reached right now/)
  assert.equal(w.b.db.prepare('SELECT ended_at FROM doc_share_inbox WHERE id=?').pluck().get(id), null)
  const a = await w.restartJournal('a.example')
  assert.equal((await w.read(path)).json.title, title)
  a.db.prepare('INSERT INTO panic_locks(user_id,since) VALUES(?,?)').run(w.users.alice.id, Date.now())
  await w.settle()
  assert.deepEqual(await w.read(path), { status: 423, json: { error: 'share_paused' } })
  assert.equal((await w.read(path + '/threads', post(comment(id, guestText)))).status, 423)
  a.db.prepare('UPDATE panic_locks SET cleared_at=? WHERE user_id=?').run(Date.now(), w.users.alice.id)
  await w.settle()
  assert.equal((await w.read(path)).json.markdown, markdown)
})

test('terminal cleanup crosses to a switched-off journal', async t => {
  const disk = await database(t, 'guest')
  const w = await setup(t, { disk })
  const id = await w.start()
  const b = await w.restartJournal('b.example', { docShare: false })
  const socket = await makeWsClient(b.base, { token: w.tokens.bob, hello: { features: ['docs_share_v1'] } })
  t.after(() => socket.close())
  assert.equal((await socket.waitFor(f => f.op === 'hello_ok')).features?.docs_share_v1, undefined)
  assert.deepEqual(await w.read(`${inbox}/${id}`), absent)
  assert.equal((await w.stop(id)).status, 204)
  await w.settle()
  await socket.waitFor(f => f.kind === 'docs_share' && f.op === 'ended' && f.share_id === id)
  assert.ok(b.db.prepare('SELECT ended_at FROM doc_share_inbox WHERE id=?').pluck().get(id))
})

test('a changed key ends access and a fresh invitation never revives a grant', async t => {
  const disk = await database(t, 'guest')
  const w = await setup(t, { disk })
  const id = await w.start()
  const path = `${inbox}/${id}`
  const oldPub = w.b.federation.key.pub
  w.b.db.prepare("DELETE FROM journal_settings WHERE key='federation_key'").run()
  const b = await w.restartJournal('b.example')
  assert.notEqual(b.federation.key.pub, oldPub)
  const { link } = (await w.read('/contacts/invites', post({}))).json
  assert.equal((await w.own('/contacts/invites/accept', post({ link }))).status, 202)
  await w.settle()
  assert.equal((await w.own(w.ownerPath)).json.archives[0].share_id, id)
  assert.deepEqual(await w.read(path), absent)
  const renewed = await w.start()
  assert.notEqual(renewed, id)
  assert.deepEqual(await w.read(path), absent)
  assert.equal((await w.read(`${inbox}/${renewed}`)).json.markdown, markdown)
})

test('a well-known key mismatch blocks an offer until contact renewal', async t => {
  const disk = await database(t, 'guest')
  const w = await setup(t, { disk })
  const id = await w.start()
  w.b.db.prepare("DELETE FROM journal_settings WHERE key='federation_key'").run()
  await w.restartJournal('b.example')
  assert.equal((await w.offer()).status, 503)
  assert.equal((await w.own(w.ownerPath)).json.share.share_id, id)
  assert.deepEqual(await w.read(`${inbox}/${id}`), absent)
})

test('accepting an invite from a fresh journal at the same address ends the old share', async t => {
  const w = await setup(t)
  const id = await w.start()
  const b = await w.restartJournal('b.example')
  await createUser(b.db, 'bob', 'pw')
  const { json: { token } } = await b.http('/login', post({ username: 'bob', password: 'pw' }))
  const { json: { link } } = await w.own('/contacts/invites', post({}))
  assert.equal((await b.http('/contacts/invites/accept', { ...post({ link }), token })).status, 202)
  await w.settle()
  assert.equal((await w.own(w.ownerPath)).json.archives[0].share_id, id)
  assert.deepEqual(await b.http(`${inbox}/${id}`, { token }), absent)
})

test('agent tokens are refused on every document-sharing route and cannot call the relay', async t => {
  const w = await setup(t)
  const id = await w.start()
  const path = `${inbox}/${id}`
  const agent = createAgent(w.b.db, w.users.bob.id, 'guest-box')
  const guestBox = (path, opts = {}) => w.b.http(path, { ...opts, token: agent.token })
  const first = await w.read(path + '/threads', post(comment(id, guestText)))
  const { thread_id: thread, comment_id: entry } = first.json
  await w.own(`${w.ownerPath}/threads/${thread}/comments`, post({ share_id: id, text: ownerText, mutation_key: randomUUID() }))
  await w.settle()
  const checkThreads = async (call, root) => {
    assert.deepEqual(await call(root), absent)
    assert.deepEqual(await call(root + '/threads', post(comment(id, ownerText))), absent)
    const target = `${root}/threads/${thread}`
    assert.deepEqual(await call(target, { method: 'PATCH', body: { share_id: id, state: 'resolved' } }), absent)
    assert.deepEqual(await call(target + '/comments', post({ share_id: id, text: ownerText, mutation_key: randomUUID() })), absent)
    assert.deepEqual(await call(`${target}/comments/${entry}`, { method: 'DELETE', body: { share_id: id } }), absent)
  }
  await checkThreads(w.boxCall, w.ownerPath)
  await checkThreads(guestBox, path)
  assert.deepEqual(await w.boxCall(w.sharePath, post({ contact_id: w.contact.id, base_version: 1, mutation_key: randomUUID() })), absent)
  assert.deepEqual(await w.boxCall(`${w.sharePath}/${id}`, { method: 'DELETE' }), absent)
  assert.deepEqual(await guestBox(inbox), absent)
  for (const [call, phone] of [[w.boxCall, w.own], [guestBox, w.read]]) {
    const card = (await phone(cards)).json.cards[0]
    assert.deepEqual(await call(cards), absent)
    assert.deepEqual(await call(`${cards}/${card.id}`), absent)
    assert.deepEqual(await call(`${cards}/${card.id}`, { method: 'PATCH', body: { alert_revision: card.alert_revision } }), absent)
  }
  assert.equal((await guestBox('/federation/v1', post({ op: 'doc.read', body: { share_id: id } }))).status, 400)
})

async function localSharedCard(w) {
  const carol = await createUser(w.b.db, 'carol', 'pw')
  const { json: { token } } = await w.b.http('/login', post({ username: 'carol', password: 'pw' }))
  const own = (path, opts = {}) => w.b.http(path, { ...opts, token })
  const box = createAgent(w.b.db, carol.id, 'local-box')
  upsertConversation(w.b.db, { id: 'local-source', ownerUserId: carol.id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  requestContact(w.b.db, { userId: carol.id, peerName: 'bob', by: 'user' })
  answerContact(w.b.db, { userId: w.users.bob.id, contactId: getContactRaw(w.b.db, w.users.bob.id, 'carol').id, decision: 'approve' })
  const made = await w.b.http('/conversations/local-source/docs', {
    ...post({ title: 'Local review', markdown, mutation_key: randomUUID() }), token: box.token,
  })
  const { id } = made.json.doc
  const created = await own(`/docs/${id}/share`, post({
    contact_id: getContactRaw(w.b.db, carol.id, 'bob').id, base_version: 1, mutation_key: randomUUID(),
  }))
  const share = created.json.share_id
  assert.equal((await own(`/docs/${id}/sharing/threads`, post(comment(share, ownerText)))).status, 201)
  return { carol, share }
}

function interceptClient(intercept) {
  return client => ({
    ...client,
    postEnvelope(...args) { return intercept(args[1], () => client.postEnvelope(...args), args[3]) },
  })
}

test('review: stalled peers leave both lists usable and reads for the same peer overlap', async t => {
  let stall
  const starts = []
  const w = await setup(t, { wrapClient: interceptClient((op, next, options) => {
    if (stall && op.op === 'doc.read') {
      starts.push(op.body.share_id)
      if (op.body.share_id === stall) return new Promise((_, reject) => {
        const { signal } = options
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    return next()
  }) })
  const local = await localSharedCard(w)
  const id = await w.start()
  const made = await w.boxCall('/conversations/remote-doc-source/docs', post({ title: 'Another review', markdown, mutation_key: randomUUID() }))
  const second = await w.own(`/docs/${made.json.doc.id}/share`, post({
    contact_id: w.contact.id, base_version: 1, mutation_key: randomUUID(),
  }))
  for (const [path, share] of [[w.ownerPath, id], [`/docs/${made.json.doc.id}/sharing`, second.json.share_id]]) {
    assert.equal((await w.own(path + '/threads', post(comment(share, ownerText)))).status, 201)
  }
  await w.settle()
  stall = id
  for (const [url, key] of [[inbox, 'shares'], [cards, 'cards']]) {
    const result = await Promise.race([w.read(url), new Promise(resolve => {
      const timer = setTimeout(() => resolve({ status: 'timed out' }), 3500)
      timer.unref()
    })])
    assert.equal(result.status, 200)
    assert.equal(result.json.incomplete, true)
    assert.deepEqual(result.json[key].map(row => row.share_id).sort(), [local.share, second.json.share_id].sort())
  }
  assert.ok(starts.includes(id) && starts.includes(second.json.share_id))
})

test('review: direct reads and writes have a separate peer rate bucket', async t => {
  const w = await setup(t, { federationLimits: { peerBurst: 4, peerPerSec: 0 } })
  const id = await w.start()
  for (let n = 0; n < 4; n++) assert.equal((await w.read(`${inbox}/${id}`)).status, 200)
  assert.equal((await w.read(`${inbox}/${id}/threads`, post(comment(id, guestText)))).status, 503)
  const envelope = signEnvelope({
    from: 'bob@b.example', to: 'alice@a.example', op: 'ping', id: newOpId(), body: {},
  }, w.b.federation.key.privateKey)
  assert.equal((await w.a.http('/federation/v1', post(envelope))).status, 200)
})

test('review: the recipient uses its contact label and copies only validated fields', async t => {
  let change = body => { body.owner_label = 'invented'; body.extra = 'hidden' }
  const w = await setup(t, { wrapClient: interceptClient(async (op, next) => {
    const reply = await next()
    if (reply.body?.result?.body && ['doc.read', 'doc.write'].includes(op.op)) change(reply.body.result.body, reply.body.result, op)
    return reply
  }) })
  const id = await w.start()
  const path = `${inbox}/${id}`
  await w.own(w.ownerPath + '/threads', post(comment(id, ownerText)))
  await w.settle()
  for (const value of [(await w.read(inbox)).json.shares[0], (await w.read(path)).json]) {
    assert.equal(value.owner_label, 'alice@a.example')
    assert.equal(value.extra, undefined)
  }
  assert.equal((await w.read(cards)).json.cards[0].title, `alice@a.example commented on ${title}`)
  change = (body, result) => { result.status = 302 }
  assert.equal((await w.read(path)).status, 503)
  assert.equal((await w.read(path + '/threads', post(comment(id, guestText)))).status, 503)
  change = body => { body.title = { private: true } }
  assert.equal((await w.read(path)).status, 503)
  change = body => { body.title = 'x'.repeat(121) }
  assert.equal((await w.read(path)).status, 503)
  change = body => { body.threads[0].comments[0].text = 'x'.repeat(2001) }
  assert.equal((await w.read(path)).status, 503)
  change = body => { body.threads[0].comments[0].extra = 'hidden' }
  assert.equal((await w.read(path)).json.threads[0].comments[0].extra, undefined)
})

test('review: share notices kick delivery and dead changes and ends are discarded', async t => {
  let decline = false
  const offered = Promise.withResolvers()
  const changed = Promise.withResolvers()
  const ended = Promise.withResolvers()
  const w = await setup(t, { wrapClient: interceptClient(async (op, next) => {
    if (op.op === 'doc.offer') {
      const reply = await next()
      offered.resolve()
      return reply
    }
    if (decline && ['doc.changed', 'doc.end'].includes(op.op)) {
      const attempt = op.op === 'doc.changed' ? changed : ended
      attempt.resolve()
      return { signed: true, status: 410, body: { error: 'refused' } }
    }
    return next()
  }) })
  const { json: { share_id: id } } = await w.offer()
  const soon = async promise => {
    let timer
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('not kicked'), 1800) })
    try { assert.equal(await Promise.race([promise.then(() => 'delivered'), timeout]), 'delivered') }
    finally { clearTimeout(timer) }
  }
  await soon(offered.promise)
  decline = true
  await w.edit()
  await soon(changed.promise)
  await w.a.federationOutbox.tick()
  assert.equal(w.a.db.prepare("SELECT state FROM fed_outbox WHERE op='doc.changed'").pluck().get(), 'cancelled')
  assert.equal((await w.stop(id)).status, 204)
  await soon(ended.promise)
  await w.a.federationOutbox.tick()
  assert.equal(w.a.db.prepare("SELECT state FROM fed_outbox WHERE op='doc.end'").pluck().get(), 'cancelled')
})

test('review: signed reads and an odd discovery key leave the contact and grants active', async t => {
  let testReads = false
  let invalidSignature = false
  let probes = 0
  const w = await setup(t, { wrapClient: client => ({
    ...client,
    async fetchWellKnown(host, opts) {
      const identity = await client.fetchWellKnown(host, opts)
      if (!testReads || host !== 'a.example') return identity
      probes++
      return { ...identity, pub: 'unexpected-key' }
    },
    async postEnvelope(...args) {
      const reply = await client.postEnvelope(...args)
      return invalidSignature && args[1].op === 'doc.read' ? { ...reply, signed: false } : reply
    },
  }) })
  const id = await w.start()
  testReads = true
  const path = `${inbox}/${id}`
  assert.equal((await w.read(path)).status, 200)
  assert.equal(probes, 0)
  invalidSignature = true
  assert.equal((await w.read(path)).status, 503)
  assert.equal(probes, 0)
  assert.equal((await w.read(path + '/threads', post(comment(id, guestText)))).status, 503)
  assert.equal(probes, 1)
  assert.equal(w.b.db.prepare("SELECT state FROM fed_peers WHERE host='a.example'").pluck().get(), 'active')
  invalidSignature = false
  assert.equal((await w.read(path)).status, 200)
})

test('review: incoming notices cannot reuse an outgoing share ID', async t => {
  const w = await setup(t)
  const share_id = await w.start()
  for (const [op, body] of [
    ['doc.offer', { share_id, revision: 1, created_at: Date.now() }],
    ['doc.end', { share_id, revision: 2 }],
  ]) {
    const answer = await w.a.http('/federation/v1', post(signEnvelope({
      from: 'bob@b.example', to: 'alice@a.example', id: newOpId(), op, body,
    }, w.b.federation.key.privateKey)))
    assert.equal(answer.status, 409)
  }
  assert.equal((await w.own(w.ownerPath)).json.share.share_id, share_id)
})

test('review: paused local and remote single cards return 423 and seen works offline', async t => {
  const w = await setup(t)
  const local = await localSharedCard(w)
  const id = await w.start()
  await w.own(w.ownerPath + '/threads', post(comment(id, ownerText)))
  await w.settle()
  const { json: { cards: visible } } = await w.read(cards)
  const lock = (journal, uid) => journal.db.prepare('INSERT INTO panic_locks(user_id,since) VALUES(?,?)').run(uid, Date.now())
  lock(w.a, w.users.alice.id)
  lock(w.b, local.carol.id)
  for (const card of visible) assert.deepEqual(await w.read(`${cards}/${card.id}`), {
    status: 423, json: { error: 'share_paused' },
  })
  await w.stopJournal('a.example')
  for (const card of visible) {
    const url = `${cards}/${card.id}`
    const seen = alert_revision => w.read(url, { method: 'PATCH', body: { alert_revision } })
    assert.equal((await seen(card.alert_revision + 1)).status, 409)
    assert.equal((await seen(card.alert_revision)).status, 204)
    assert.equal((await seen(card.alert_revision)).status, 204)
  }
})

test('review: an offer refused during delivery still tells the owner', async t => {
  let checks = 0
  let offering = false
  let crossed = false
  const w = await setup(t, { wrapClient: client => ({
    ...client,
    async fetchWellKnown(host, opts) {
      const identity = await client.fetchWellKnown(host, opts)
      if (offering && host === 'b.example' && ++checks > 1) return { ...identity, features: [] }
      return identity
    },
    postEnvelope(...args) {
      if (args[1].op === 'doc.offer') crossed = true
      return client.postEnvelope(...args)
    },
  }) })
  offering = true
  const { status, json } = await w.offer()
  assert.equal(status, 201)
  await w.settle()
  assert.equal(crossed, false)
  assert.equal((await w.own(w.ownerPath)).json.archives[0].share_id, json.share_id)
  assert.ok(w.a.db.prepare("SELECT 1 FROM items WHERE title LIKE 'Couldn''t deliver to %'").get())
})

test('recheck: concurrent list pages share a peer limit and drop expired queued reads', async t => {
  const lookups = []
  let posts = 0
  const stalled = makeFederationClient({
    lookup(host, opts, callback) { lookups.push(callback) },
  })
  const w = await setup(t, { wrapClient: client => ({
    ...client,
    postEnvelope(...args) {
      if (args[1].op !== 'doc.read') return client.postEnvelope(...args)
      posts++
      return stalled.postEnvelope(...args)
    },
  }) })
  const add = w.b.db.prepare('INSERT INTO doc_share_inbox(id,contact_id,user_id,revision) VALUES(?,?,?,1)')
  const contact = getContactRaw(w.b.db, w.users.bob.id, 'alice@a.example')
  for (let n = 0; n < 20; n++) add.run(randomUUID(), contact.id, w.users.bob.id)
  try {
    const pages = await Promise.all([w.read(inbox), w.read(inbox)])
    for (const result of pages) assert.deepEqual(result, {
      status: 200, json: { shares: [], next_cursor: null, incomplete: true },
    })
    assert.equal(posts, 6)
    assert.equal(lookups.length, 1)
  } finally {
    for (const respond of lookups) respond(new Error('lookup timed out'))
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(posts, 6)
})

test('recheck: summary and card replies have a smaller limit than full reads', async t => {
  const limits = new Map()
  const w = await setup(t, { wrapClient: client => ({
    ...client,
    postEnvelope(...args) {
      const mode = args[1].body.mode
      if (mode) limits.set(mode, args[3].maxBytes)
      return client.postEnvelope(...args)
    },
  }) })
  const id = await w.start()
  await w.own(w.ownerPath + '/threads', post(comment(id, ownerText)))
  await w.settle()
  assert.equal((await w.read(inbox)).json.shares.length, 1)
  assert.equal((await w.read(cards)).json.cards.length, 1)
  assert.equal((await w.read(`${inbox}/${id}`)).status, 200)
  assert.deepEqual(Object.fromEntries(limits), { summary: 16 * 1024, card: 16 * 1024, full: 512 * 1024 })

  w.a.db.prepare('UPDATE docs SET title=? WHERE id=?').run('x'.repeat(16 * 1024), w.docId)
  for (const mode of ['summary', 'card']) {
    const envelope = signEnvelope({
      from: 'bob@b.example', to: 'alice@a.example', op: 'doc.read', id: newOpId(), body: { share_id: id, mode },
    }, w.b.federation.key.privateKey)
    assert.deepEqual(await w.a.http('/federation/v1', post(envelope)), {
      status: 413, json: { error: 'answer_too_large' },
    })
  }
})

test('recheck: a signed not-contact refusal on change ends the share silently', async t => {
  const w = await setup(t)
  const id = await w.start()
  w.b.db.prepare("UPDATE contacts SET state='blocked' WHERE user_id=?").run(w.users.bob.id)
  assert.equal((await w.edit()).status, 200)
  await w.settle()
  const view = (await w.own(w.ownerPath)).json
  assert.equal(view.share, null)
  assert.equal(view.archives[0].share_id, id)
  const change = w.a.db.prepare("SELECT state,last_status,last_error FROM fed_outbox WHERE op='doc.changed'").get()
  assert.deepEqual(change, { state: 'cancelled', last_status: 403, last_error: 'not_contact' })
  assert.equal(w.a.db.prepare("SELECT 1 FROM items WHERE title LIKE 'Couldn''t deliver to %'").get(), undefined)
})

test('recheck: a failed document read does not wait for discovery', async t => {
  let failing = false
  let lookups = 0
  const w = await setup(t, { wrapClient: client => ({
    ...client,
    fetchWellKnown(...args) {
      if (failing) lookups++
      return client.fetchWellKnown(...args)
    },
    postEnvelope(...args) {
      if (failing && args[1].op === 'doc.read') throw new Error('timeout')
      return client.postEnvelope(...args)
    },
  }) })
  const id = await w.start()
  failing = true
  assert.equal((await w.read(`${inbox}/${id}`)).status, 503)
  assert.equal(lookups, 0)
})

test('recheck: a full document of compact link definitions fits after filtering', async t => {
  const w = await setup(t)
  const updated = await w.boxCall(`/conversations/remote-doc-source/docs/${w.docId}`, {
    method: 'PUT', body: { markdown: '[a]:x\n'.repeat(8192), base_version: 1, mutation_key: randomUUID() },
  })
  assert.equal(updated.status, 200)
  const made = await w.own(w.sharePath, post({ contact_id: w.contact.id, base_version: 2, mutation_key: randomUUID() }))
  assert.equal(made.status, 201)
  await w.settle()
  const view = await w.read(`${inbox}/${made.json.share_id}`)
  assert.equal(view.status, 200)
  assert.ok(view.json.markdown.includes('‹private address›'))
})
