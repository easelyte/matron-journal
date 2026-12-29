import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { format } from 'node:util'
import { createAgent, createUser } from '../src/auth.js'
import { getContactRaw } from '../src/contacts.js'
import { pinDevicePrivate, setApnsRegistration } from '../src/db.js'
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

async function setup(t, { off, wrapClient, disk, ownerDisk, reverse = false, apnsClients } = {}) {
  const w = await world(t, { wrapClient, apnsClients, serverOptions: {
    'a.example': { docShare: off !== 'a', ...(ownerDisk ? { dbPath: ownerDisk } : {}) },
    'b.example': { docShare: off !== 'b', ...(disk ? { dbPath: disk } : {}) },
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
  assert.equal(card.title, `${w.owner} commented on ${title}`)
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
  assert.equal((await w.read(cards)).json.cards[0].title, `alice commented on ${title}`)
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

test('a well-known key mismatch ends existing grants and blocks a new offer', async t => {
  const disk = await database(t, 'guest')
  const w = await setup(t, { disk })
  const id = await w.start()
  w.b.db.prepare("DELETE FROM journal_settings WHERE key='federation_key'").run()
  await w.restartJournal('b.example')
  assert.deepEqual(await w.offer(), absent)
  assert.equal((await w.own(w.ownerPath)).json.archives[0].share_id, id)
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
