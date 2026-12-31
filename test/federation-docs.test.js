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
import { incomingView } from '../src/docs-share-http.js'
import { makeShareFilter } from '../src/docs-share-markdown.js'
import { makeFederationClient } from '../src/federation-client.js'
import { MAX_ENVELOPE_BYTES, newOpId, signEnvelope } from '../src/federation-envelope.js'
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

// The recipient's journal has read what a notice was about.
async function stored(db, id) {
  if (!db.open) return
  const behind = db.prepare('SELECT 1 FROM doc_share_inbox WHERE id=? AND ended_at IS NULL AND known_revision<revision')
  for (let n = 0; n < 200 && db.open && behind.get(id); n++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(db.open && behind.get(id), undefined)
}

function agentLists(w) {
  const box = createAgent(w.b.db, w.users[w.guest].id, 'box-lists')
  upsertConversation(w.b.db, { id: 'chat-lists', ownerUserId: w.users[w.guest].id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  return () => w.b.http('/conversations/chat-lists/shared-docs', { token: box.token })
}

async function setup(t, { off, wrapClient, disk, ownerDisk, reverse = false, apnsClients, federationLimits, docEdit = false, editOff, source = markdown } = {}) {
  const w = await world(t, { wrapClient, apnsClients, federationLimits, serverOptions: {
    'a.example': { docShare: off !== 'a', docEdit: docEdit && editOff !== 'a', ...(ownerDisk ? { dbPath: ownerDisk } : {}) },
    'b.example': { docShare: off !== 'b', docEdit: docEdit && editOff !== 'b', ...(disk ? { dbPath: disk } : {}) },
  } })
  const [owner, guest] = reverse ? ['bob', 'alice'] : ['alice', 'bob']
  const [a, b] = reverse ? [w.b, w.a] : [w.a, w.b]
  const [own, read] = [w.phones[owner], w.phones[guest]]
  const box = createAgent(a.db, w.users[owner].id, 'doc-box')
  const boxCall = (path, opts = {}) => a.http(path, { ...opts, token: box.token })
  const convo = 'remote-doc-source'
  upsertConversation(a.db, { id: convo, ownerUserId: w.users[owner].id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const docs = `/conversations/${convo}/docs`
  const made = await boxCall(docs, post({ title, markdown: source, mutation_key: randomUUID() }))
  assert.equal(made.status, 201)
  const { id } = made.json.doc
  const contact = getContactRaw(a.db, w.users[owner].id, `${guest}@${b.federation.host}`)
  const sharePath = `/docs/${id}/share`
  const ownerPath = `/docs/${id}/sharing`
  const offer = (mutation_key = randomUUID(), role) => own(sharePath, post({ contact_id: contact.id, base_version: 1, mutation_key, role }))
  const edit = () => boxCall(`${docs}/${id}`, { method: 'PUT', body: { markdown: markdown + ' revised', base_version: 1, mutation_key: randomUUID() } })
  const start = async role => {
    const r = await offer(undefined, role)
    assert.equal(r.status, 201, JSON.stringify(r.json))
    await w.settle()
    await stored(b.db, r.json.share_id)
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

const unsupportedEdit = { status: 409, json: { error: 'peer_unsupported', message: "Their journal can't edit shared documents yet" } }
const editDenied = { status: 403, json: { error: 'edit_not_allowed' } }
const pause = { status: 423, json: { error: 'share_paused' } }
const features = '/.well-known/matron-journal'
const grantRole = (w, id, role) => w.own(`${w.sharePath}/${id}`, { method: 'PATCH', body: { role } })
const save = (w, id, body) => w.read(`${inbox}/${id}`, { method: 'PUT', body })
const change = (base, markdown = 'Ready') => ({ base, markdown, mutation_key: randomUUID() })
const tooLong = limit => ({ status: 413, json: { error: 'markdown_too_large', limit,
  message: 'The document is too long. Hidden links count too.' } })

async function helloEdit(t, w, side, expected) {
  const box = side === 'owner' ? w.a : w.b
  const user = side === 'owner' ? w.owner : w.guest
  const socket = await makeWsClient(box.base, { token: w.tokens[user], hello: { features: ['docs_share_v1', 'docs_edit_v1', 'docs'] } })
  t.after(() => socket.close())
  assert.equal((await socket.waitFor(f => f.op === 'hello_ok')).features?.docs_edit_v1, expected)
  return socket
}

function signedDoc(w, id, op, body, { from = 'bob@b.example', key = w.b.federation.key.privateKey } = {}) {
  return signEnvelope({ from, to: 'alice@a.example', op, id: newOpId(), body: { share_id: id, ...body } }, key)
}

const relayPost = (w, envelope) => w.a.http('/federation/v1', post(envelope))

test('J3 new owner and old recipient allow comments only', async t => {
  const w = await setup(t, { docEdit: true, editOff: 'b' })
  assert.deepEqual((await w.a.http(features)).json.features, ['docs_share_v1', 'docs_edit_v1'])
  assert.deepEqual((await w.b.http(features)).json.features, ['docs_share_v1'])
  await helloEdit(t, w, 'recipient', undefined)
  assert.deepEqual(await w.offer(undefined, 'edit'), unsupportedEdit)
  const id = await w.start()
  assert.deepEqual(await grantRole(w, id, 'edit'), unsupportedEdit)
  const path = `${inbox}/${id}`
  assert.equal((await w.read(path)).json.role, undefined)
  assert.deepEqual(await save(w, id, change('old')), absent)
  assert.equal((await w.read(path + '/threads', post(comment(id, guestText)))).status, 201)
  await w.stopJournal('b.example')
  for (const result of [await w.offer(undefined, 'edit'), await grantRole(w, id, 'edit')]) {
    assert.equal(result.status, 503)
    assert.equal(result.json.error, 'peer_unreachable')
  }
})

test('J3 old owner sends legacy wire reads to a new recipient', async t => {
  const w = await setup(t, { docEdit: true, editOff: 'a', wrapClient: client => ({
    ...client,
    async postEnvelope(...args) {
      const answer = await client.postEnvelope(...args)
      if (args[1].op === 'doc.read') {
        const { role, last_by, editable, base } = answer.body.result.body
        assert.deepEqual({ role, last_by, editable, base }, { role: undefined, last_by: undefined, editable: undefined, base: undefined })
      }
      return answer
    },
  }) })
  const id = await w.start('edit')
  const path = `${inbox}/${id}`
  const { json: { shares } } = await w.read(inbox)
  assert.equal(shares.length, 1)
  assert.equal(shares[0].role, 'comment')
  const { json: view } = await w.read(path)
  assert.equal(view.role, 'comment')
  assert.equal(view.editable, false)
  assert.equal(view.base, undefined)
  assert.deepEqual(await save(w, id, change('old')), editDenied)
  assert.equal((await relayPost(w, signedDoc(w, id, 'doc.edit', { ...change('old'), by: 'user' }))).json.error, 'unknown_op')
  assert.deepEqual(await grantRole(w, id, 'edit'), absent)
  assert.equal((await w.read(path + '/threads', post(comment(id, guestText)))).status, 201)
})

test('J3 an owner turning editing off refuses saves but keeps comments', async t => {
  const ownerDisk = await database(t, 'owner')
  const w = await setup(t, { ownerDisk, docEdit: true })
  const id = await w.start('edit')
  const path = `${inbox}/${id}`
  const { json: view } = await w.read(path)
  const body = change(view.base)
  assert.equal((await save(w, id, body)).status, 200)
  const a = await w.restartJournal('a.example', { docEdit: false })
  assert.deepEqual((await a.http(features)).json.features, ['docs_share_v1'])
  assert.deepEqual(await save(w, id, body), editDenied)
  const after = await w.read(path)
  assert.equal(after.json.role, 'comment')
  assert.equal(after.json.editable, false)
  assert.equal(after.json.base, undefined)
  const note = { ...comment(id, guestText), base_version: 2, anchor: { quote: 'Ready', occurrence: 1, occurrences: 1 } }
  assert.equal((await w.read(path + '/threads', post(note))).status, 201)
})

test('J3 a downgraded recipient keeps commenting and cannot get a new edit grant', async t => {
  const disk = await database(t, 'guest')
  const w = await setup(t, { disk, docEdit: true })
  const id = await w.start('edit')
  const path = `${inbox}/${id}`
  const { json: before } = await w.read(path)
  const b = await w.restartJournal('b.example', { docEdit: false })
  assert.deepEqual((await b.http(features)).json.features, ['docs_share_v1'])
  const after = await w.read(path)
  for (const key of ['role', 'last_by', 'editable', 'base']) assert.equal(after.json[key], undefined)
  assert.deepEqual(await save(w, id, change(before.base)), absent)
  assert.equal((await w.read(path + '/threads', post(comment(id, guestText)))).status, 201)
  assert.equal((await grantRole(w, id, 'comment')).status, 200)
  assert.deepEqual(await grantRole(w, id, 'edit'), unsupportedEdit)
  assert.equal((await w.stop(id)).status, 204)
  assert.deepEqual(await w.offer(undefined, 'edit'), unsupportedEdit)
})

test('J3 a signed unknown operation is shown as editing unavailable', async t => {
  const w = await setup(t, { docEdit: true, editOff: 'a', wrapClient: client => ({
    ...client,
    async fetchWellKnown(...args) {
      const info = await client.fetchWellKnown(...args)
      if (args[0] === 'a.example') return { ...info, features: [...(info.features ?? []), 'docs_edit_v1'] }
      return info
    },
  }) })
  const id = await w.start()
  assert.deepEqual(await save(w, id, change('legacy')), editDenied)
})

test('J3 edit capability requires sharing and both switches', async t => {
  const w = await setup(t, { docEdit: true, off: 'b' })
  assert.equal((await w.b.http(features)).json.features, undefined)
  await helloEdit(t, w, 'recipient', undefined)
  assert.deepEqual(await w.offer(undefined, 'edit'), unsupportedEdit)
})

async function database(t, name) {
  const dir = await mkdtemp(join(tmpdir(), 'matron-fed-docs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, name + '.db')
}

test('J3 remote edit is attributed on the owner and invalidates both views', async t => {
  const hidden = 'See [plan](docs/plan)'
  const w = await setup(t, { docEdit: true, source: hidden + '\n\nDraft' })
  const ownerSocket = await helloEdit(t, w, 'owner', true)
  const guestSocket = await helloEdit(t, w, 'recipient', true)
  const id = await w.start()
  assert.deepEqual(await grantRole(w, id, 'edit'), { status: 200, json: { role: 'edit', revision: 2 } })
  await w.settle()
  const path = `${inbox}/${id}`
  const { json: before } = await w.read(path)
  assert.equal(before.role, 'edit')
  assert.equal(before.last_by, 'owner_agent')
  assert.equal(before.editable, true)
  assert.equal(before.markdown, 'See [plan]\n\nDraft')
  assert.equal((await w.read(inbox)).json.shares[0].role, 'edit')
  const body = change(before.base, 'See [plan]\n\nReady')
  assert.deepEqual(await save(w, id, { ...body, by: 'agent' }), { status: 400, json: { error: 'bad_request' } })
  assert.deepEqual(await save(w, id, body), { status: 200, json: { version: 2, revision: 3 } })
  await w.settle()
  await ownerSocket.waitFor(f => f.kind === 'docs' && f.op === 'changed' && f.doc_id === w.docId)
  await guestSocket.waitFor(f => f.kind === 'docs_share' && f.op === 'changed' && f.share_id === id && f.revision === 3)
  const { json: after } = await w.read(path)
  assert.equal(after.last_by, 'you')
  assert.notEqual(after.base, before.base)
  assert.equal((await w.own(`/docs/${w.docId}`)).json.markdown, hidden + '\n\nReady')
  const agentEdit = signedDoc(w, id, 'doc.edit', { ...change(after.base, 'See [plan]\n\nReview'), by: 'agent' })
  assert.deepEqual(await relayPost(w, agentEdit), {
    status: 200, json: { ok: true, result: { status: 200, body: { version: 3, revision: 4 } } },
  })
  assert.equal((await w.read(path)).json.last_by, 'your_agent')
  assert.deepEqual(w.a.db.prepare('SELECT updated_device_id,updated_convo_id,updated_by,updated_share_id FROM docs WHERE id=?').get(w.docId), {
    updated_device_id: 0, updated_convo_id: 'remote-doc-source', updated_by: 'recipient_agent', updated_share_id: id,
  })
  assert.equal((await w.own(`/docs/${w.docId}/versions/3`)).json.by_name, "bob's agent")
  assert.deepEqual((await w.own(cards)).json.cards, [])
  assert.deepEqual((await w.read(cards)).json.cards, [])
})

test('J3 forwards edit refusals with their status and safe details', async t => {
  const w = await setup(t, { docEdit: true, source: 'See [plan](docs/plan)\n\nDraft' })
  const id = await w.start('edit')
  const { json: { base } } = await w.read(`${inbox}/${id}`)
  assert.deepEqual(await save(w, id, change(base)), { status: 409, json: { error: 'locked_text', locked_lines: [1] } })
  assert.deepEqual(await save(w, id, change(base, 'See [plan]\n\n/a')), { status: 400, json: { error: 'private_address' } })
  assert.deepEqual(await save(w, id, change(base, 'See [plan]\n\nHidden\u202e')), { status: 400, json: { error: 'hidden_characters' } })
  assert.deepEqual(await save(w, id, change(base, 'Control\u0000')), { status: 400, json: {
    error: 'invalid_document', reason: 'markdown must be text without control characters other than tabs and line breaks',
  } })
  assert.deepEqual(await save(w, id, change('wrong base')), { status: 409, json: { error: 'stale_version', current_version: 1 } })
  assert.deepEqual(await save(w, id, change(base, 'x'.repeat(512 * 1024 + 1))), tooLong(512 * 1024))
  w.a.db.prepare('UPDATE docs SET markdown=? WHERE id=?').run('[a]:x\n'.repeat(2500), w.docId)
  const { json: large } = await w.read(`${inbox}/${id}`)
  assert.equal(large.editable, false)
  assert.deepEqual(await save(w, id, change(large.base, large.markdown)), { status: 409, json: { error: 'not_editable' } })
})

test('J3 edit shares the document rate bucket and forwards a signed throttle', async t => {
  const w = await setup(t, { docEdit: true, federationLimits: { peerBurst: 4, peerPerSec: 0 } })
  const id = await w.start('edit')
  const path = `${inbox}/${id}`
  const { json: { base } } = await w.read(path)
  assert.ok(base)
  assert.equal((await w.read(path)).status, 200)
  assert.equal((await save(w, id, change(base))).status, 200)
  assert.deepEqual(await save(w, id, change(base)), { status: 429, json: { error: 'rate_limited' } })
})

test('J3 reads, comments and incomplete lists report the document rate limit', async t => {
  const w = await setup(t, { docEdit: true, federationLimits: { peerBurst: 2, peerPerSec: 0 } })
  const id = await w.start('edit')
  const local = await localSharedCard(w)
  const path = `${inbox}/${id}`
  assert.equal((await w.read(path)).status, 200)
  const throttle = { error: 'rate_limited', message: 'Too many requests. Try again shortly.' }
  const results = [
    await w.read(path),
    await w.read(path + '/threads', post(comment(id, guestText))),
  ]
  assert.deepEqual(results, [
    { status: 429, json: throttle },
    { status: 429, json: throttle },
  ])
  const list = await agentLists(w)()
  assert.equal(list.status, 200)
  const { docs, ...page } = list.json
  assert.deepEqual(docs.map(doc => doc.doc_id), [local.share])
  assert.deepEqual(page, { next_cursor: null, incomplete: true, ...throttle })
  const { shares, ...own } = (await w.read(inbox)).json
  assert.deepEqual(shares.map(share => share.share_id).sort(), [local.share, id].sort())
  assert.deepEqual(own, { next_cursor: null })
})

test('J3 edit grant retries return the existing share while the recipient is offline', async t => {
  let offline = false
  let discoveries = 0
  const w = await setup(t, { docEdit: true, wrapClient: client => ({
    ...client,
    fetchWellKnown(...args) {
      if (offline) discoveries++
      return client.fetchWellKnown(...args)
    },
  }) })
  const key = randomUUID()
  const made = await w.offer(key, 'edit')
  assert.equal(made.status, 201)
  await w.settle()
  const { share_id: id, revision } = made.json
  await w.stopJournal('b.example')
  offline = true
  assert.deepEqual([await w.offer(key, 'edit'), await grantRole(w, id, 'edit')], [
    made, { status: 200, json: { role: 'edit', revision } },
  ])
  assert.equal(discoveries, 0)
})

test('J3 repeated full reads reuse editability for a long filtered version', async t => {
  const source = '## A\n- ./a\n\n## B\n- ./b\n' + 'a b\n'.repeat(1980)
  const w = await setup(t, { docEdit: true, source })
  const id = await w.start('edit')
  const share = w.a.db.prepare('SELECT * FROM doc_shares WHERE id=?').get(id)
  const doc = w.a.db.prepare('SELECT * FROM docs WHERE id=?').get(w.docId)
  const redact = makeShareFilter()
  const shown = redact(source, true)
  let comparisons = 0
  const filter = (text, markdown) => {
    if (markdown && text === shown) comparisons++
    return redact(text, markdown)
  }
  const read = doc => incomingView(w.a.db, share, doc, share.contact_id, filter, true)
  const first = read(doc)
  assert.equal(first.editable, true)
  const initialComparisons = comparisons
  assert.deepEqual(read(doc), first)
  assert.equal(comparisons, initialComparisons)
  const updated = read({ ...doc, version: 2 })
  assert.equal(updated.editable, true)
  assert.notEqual(updated.base, first.base)
  assert.equal(comparisons, initialComparisons + 1)
  assert.equal(read({ ...doc, version: 2, markdown: source + '\n'.repeat(30) }).editable, false)
})

test('J3 refuses oversized edits before posting a federation envelope', async t => {
  let sent = 0
  const w = await setup(t, { docEdit: true, wrapClient: client => ({
    ...client,
    postEnvelope(...args) {
      if (args[1].op === 'doc.edit') sent++
      return client.postEnvelope(...args)
    },
  }) })
  const id = await w.start('edit')
  const { json: { base } } = await w.read(`${inbox}/${id}`)
  const shownLimit = 512 * 1024
  for (const oversized of ['x'.repeat(MAX_ENVELOPE_BYTES - 300), '"'.repeat(shownLimit)]) {
    assert.deepEqual(await save(w, id, change(base, oversized)), tooLong(shownLimit))
  }
  assert.equal(sent, 0)
  assert.equal((await w.read(`${inbox}/${id}`)).json.version, 1)
})

test('J3 inbound edits use the standard federation envelope limit', async t => {
  const w = await setup(t, { docEdit: true })
  const id = await w.start('edit')
  const { json: { base } } = await w.read(`${inbox}/${id}`)
  const envelope = signedDoc(w, id, 'doc.edit', { ...change(base), by: 'user' })
  envelope.body.markdown = '"'.repeat(512 * 1024)
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) > MAX_ENVELOPE_BYTES)
  assert.deepEqual(await relayPost(w, envelope), { status: 413, json: { error: 'too_large' } })
})

test('J3 accepts a large filtered edit when the reconstructed document fits', async t => {
  const locked = '|/x'.repeat(16380) + '|'
  const w = await setup(t, { docEdit: true, source: locked + '\n\nDraft' })
  const id = await w.start('edit')
  const { json: view } = await w.read(`${inbox}/${id}`)
  assert.equal(view.editable, true)
  assert.ok(Buffer.byteLength(view.markdown) > 350 * 1024)
  assert.equal((await save(w, id, change(view.base, view.markdown.replace('Draft', 'Ready')))).status, 200)
  assert.equal(w.a.db.prepare('SELECT markdown FROM docs WHERE id=?').pluck().get(w.docId), locked + '\n\nReady')
})

test('J3 can relay a read of legacy Markdown containing U+FFFF', { todo: 'Legacy text needs a wire-safe view' }, async t => {
  const w = await setup(t, { docEdit: true })
  const legacy = 'Draft \uffff text'
  w.a.db.prepare('UPDATE docs SET markdown=?, bytes=? WHERE id=?').run(legacy, Buffer.byteLength(legacy), w.docId)
  const id = await w.start('edit')
  assert.equal((await w.read(`${inbox}/${id}`)).status, 200)
})

test('J3 rejects the wrong signed person, share, key and attribution', async t => {
  const w = await setup(t, { docEdit: true })
  const id = await w.start('edit')
  const { json: { base } } = await w.read(`${inbox}/${id}`)
  const body = { ...change(base), by: 'user' }
  await createUser(w.b.db, 'carol', 'pw')
  const { link } = (await w.own('/contacts/invites', post({}))).json
  const { token } = (await w.b.http('/login', post({ username: 'carol', password: 'pw' }))).json
  assert.equal((await w.b.http('/contacts/invites/accept', { ...post({ link }), token })).status, 202)
  await w.settle()
  assert.equal(getContactRaw(w.a.db, w.users.alice.id, 'carol@b.example').state, 'active')
  const wrongPerson = { from: 'carol@b.example' }
  const wrongKey = { key: w.a.federation.key.privateKey }
  for (const [op, fields] of [['doc.read', { mode: 'full' }], ['doc.edit', body]]) {
    assert.equal((await relayPost(w, signedDoc(w, id, op, fields, wrongPerson))).json.error, 'share_ended')
    assert.equal((await relayPost(w, signedDoc(w, randomUUID(), op, fields))).json.error, 'share_ended')
    assert.equal((await relayPost(w, signedDoc(w, id, op, fields, wrongKey))).json.error, 'bad_signature')
  }
  assert.equal((await relayPost(w, signedDoc(w, id, 'doc.edit', { ...body, by: 'owner' }))).json.error, 'malformed')
  assert.equal((await w.read(`${inbox}/${id}`)).json.version, 1)
})

test('J3 lost edit response retries once, and old receipts respect Can comment', async t => {
  let envelope
  let loseAnswer = true
  let unsignedAnswer = false
  const w = await setup(t, { docEdit: true, wrapClient: client => ({
    ...client,
    async postEnvelope(...args) {
      const result = await client.postEnvelope(...args)
      if (args[1].op === 'doc.edit' && loseAnswer) {
        envelope = args[1]
        loseAnswer = false
        throw new Error('answer lost')
      }
      return unsignedAnswer && args[1].op === 'doc.edit' ? { ...result, signed: false } : result
    },
  }) })
  const id = await w.start('edit')
  const path = `${inbox}/${id}`
  const { json: { base } } = await w.read(path)
  const body = change(base)
  assert.equal((await save(w, id, body)).json.error, 'peer_unreachable')
  assert.ok(envelope)
  unsignedAnswer = true
  assert.equal((await save(w, id, body)).json.error, 'peer_unreachable')
  unsignedAnswer = false
  assert.deepEqual(await save(w, id, body), { status: 200, json: { version: 2, revision: 2 } })
  const { json: current } = await w.read(path)
  assert.equal(current.version, 2)
  assert.deepEqual(await save(w, id, { ...body, markdown: 'Different' }), { status: 409, json: { error: 'mutation_key_reused' } })
  assert.deepEqual(await grantRole(w, id, 'comment'), { status: 200, json: { role: 'comment', revision: 3 } })
  const view = await w.read(path)
  assert.equal(view.json.role, 'comment')
  assert.equal(view.json.editable, false)
  assert.equal(view.json.base, undefined)
  assert.deepEqual(await save(w, id, change(current.base)), editDenied)
  assert.deepEqual(await save(w, id, body), editDenied)
  assert.deepEqual(await relayPost(w, envelope), editDenied)
})

test('J3 a failed owner transaction rolls back the edit and can be retried', async t => {
  const w = await setup(t, { docEdit: true })
  const id = await w.start('edit')
  const path = `${inbox}/${id}`
  const { json: before } = await w.read(path)
  const body = change(before.base)
  w.a.db.exec(`CREATE TEMP TRIGGER fail_edit_receipt BEFORE INSERT ON doc_share_edits
    BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END`)
  assert.equal((await save(w, id, body)).json.error, 'peer_unreachable')
  assert.deepEqual((await w.read(path)).json, before)
  assert.equal(w.a.db.prepare('SELECT count(*) FROM doc_versions WHERE doc_id=?').pluck().get(w.docId), 0)
  w.a.db.exec('DROP TRIGGER fail_edit_receipt')
  assert.deepEqual(await save(w, id, body), { status: 200, json: { version: 2, revision: 2 } })
})

for (const revoke of ['stop', 'block', 'remove', 'key change', 'panic']) {
  test(`J3 ${revoke} refuses the next read, edit and replay on the owner`, async t => {
    const w = await setup(t, { docEdit: true })
    const id = await w.start('edit')
    const { json: { base } } = await w.read(`${inbox}/${id}`)
    const body = change(base)
    const prior = signedDoc(w, id, 'doc.edit', { ...body, by: 'user' })
    assert.equal((await relayPost(w, prior)).status, 200)
    if (revoke === 'stop') assert.equal((await w.stop(id)).status, 204)
    if (revoke === 'block' || revoke === 'remove') {
      // Hold the notice back so this checks the owner rather than its inbox tombstone.
      w.a.db.prepare('UPDATE contacts SET state=? WHERE id=?').run(revoke === 'block' ? 'blocked' : 'removed', w.contact.id)
    }
    if (revoke === 'key change') {
      // The peer and contact have renewed their pin, but this grant used the old one.
      w.a.db.prepare('UPDATE doc_shares SET remote_key=? WHERE id=?').run(w.a.federation.key.pub, id)
    }
    if (revoke === 'panic') w.a.db.prepare('INSERT INTO panic_locks(user_id,since) VALUES(?,?)').run(w.users.alice.id, Date.now())
    const error = revoke === 'panic' ? pause : { status: 404, json: { error: revoke === 'block' || revoke === 'remove' ? 'not_contact' : 'share_ended' } }
    const replay = await relayPost(w, prior)
    if (error.json.error === 'not_contact') assert.deepEqual(replay, { status: 403, json: error.json })
    else assert.deepEqual(replay, error)
    const read = signedDoc(w, id, 'doc.read', { mode: 'full' })
    const edit = signedDoc(w, id, 'doc.edit', { ...change(base), by: 'user' })
    for (const envelope of [read, edit]) assert.deepEqual(await relayPost(w, envelope), replay)
    const expected = revoke === 'panic' ? pause : absent
    assert.deepEqual(await save(w, id, body), expected)
    assert.deepEqual(await w.read(`${inbox}/${id}`), expected)
    assert.equal(w.a.db.prepare('SELECT version FROM docs WHERE id=?').pluck().get(w.docId), 2)
  })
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
  const w = await setup(t, { disk, docEdit: true })
  const box = createAgent(w.b.db, w.users.bob.id, 'box-b')
  upsertConversation(w.b.db, { id: 'chat-b', ownerUserId: w.users.bob.id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const id = await w.start('edit')
  const path = `${inbox}/${id}`
  const { json: { base } } = await w.read(path)
  const oldPub = w.b.federation.key.pub
  w.b.db.prepare("DELETE FROM journal_settings WHERE key='federation_key'").run()
  const b = await w.restartJournal('b.example')
  assert.notEqual(b.federation.key.pub, oldPub)
  const shared = `/conversations/chat-b/shared-docs/${id}`
  assert.deepEqual(await b.http(shared, { token: box.token }), absent)
  assert.deepEqual(await b.http(shared, { token: box.token, method: 'PUT', body: change(base) }), absent)
  assert.deepEqual(await save(w, id, change(base)), absent)
  assert.deepEqual(await w.read(path), absent)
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
  for (const share of [id, second.json.share_id]) await stored(w.b.db, share)
  stall = id
  const all = [local.share, id, second.json.share_id]
  for (const [url, key, incomplete, expected] of [[inbox, 'shares', undefined, all],
    [cards, 'cards', true, [...all, local.share, second.json.share_id]]]) {
    const result = await Promise.race([w.read(url), new Promise(resolve => {
      const timer = setTimeout(() => resolve({ status: 'timed out' }), 3500)
      timer.unref()
    })])
    assert.equal(result.status, 200)
    assert.equal(result.json.incomplete, incomplete)
    assert.deepEqual(result.json[key].map(row => row.share_id).sort(), [...expected].sort())
  }
  assert.ok(starts.includes(id) && starts.includes(second.json.share_id))
})

test('review: direct reads and writes have a separate peer rate bucket', async t => {
  const w = await setup(t, { federationLimits: { peerBurst: 4, peerPerSec: 0 } })
  const id = await w.start()
  // The journal's own read when the share arrived was the first.
  for (let n = 0; n < 3; n++) assert.equal((await w.read(`${inbox}/${id}`)).status, 200)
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
  await w.settle()
  await stored(w.b.db, id)
  assert.equal(visible.length, 4)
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
  const w = await setup(t, { docEdit: true, wrapClient: client => ({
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
    const list = agentLists(w)
    const pages = await Promise.all([list(), list()])
    for (const result of pages) assert.deepEqual(result, {
      status: 200, json: { docs: [], next_cursor: null, incomplete: true },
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
  assert.equal((await w.read(cards)).json.cards.length, 2)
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

test('J4 remote reads omit comments and edits reach the owner with agent attribution', async t => {
  let intercept = async (_envelope, next) => next()
  const w = await setup(t, { docEdit: true, wrapClient: interceptClient((...args) => intercept(...args)) })
  let box = createAgent(w.b.db, w.users.bob.id, 'box-b')
  const spare = createAgent(w.b.db, w.users.bob.id, 'box-c')
  const chat = agent => upsertConversation(w.b.db, {
    id: 'chat-b', ownerUserId: w.users.bob.id, agentDeviceId: agent.deviceId, agentKind: 'claude',
  })
  chat(box)
  const list = '/conversations/chat-b/shared-docs'
  const id = await w.start('edit')
  const path = `${list}/${id}`
  const read = (url = path) => w.b.http(url, { token: box.token })
  const put = body => w.b.http(path, { method: 'PUT', body, token: box.token })
  assert.equal((await w.own(w.ownerPath + '/threads', post(comment(id, ownerText)))).status, 201)
  await w.settle()
  intercept = async (envelope, next) => {
    const answer = await next()
    if (envelope.op === 'doc.read') {
      assert.ok(['agent_summary', 'agent_full'].includes(envelope.body.mode))
      assert.equal(answer.body.result.body.threads, undefined)
      if (envelope.body.mode === 'agent_summary') {
        assert.equal(answer.body.result.body.base, undefined)
        assert.equal(answer.body.result.body.editable, undefined)
      }
    }
    return answer
  }
  const { json: { docs: [row] } } = await read(list)
  assert.deepEqual(row, { doc_id: id, title, owner: 'alice@a.example', version: 1,
    updated_at: row.updated_at, can_edit: true })
  const { json: { base, ...full } } = await read()
  assert.equal(typeof base, 'string')
  assert.deepEqual(full, { ...row, markdown })
  intercept = async (envelope, next) => {
    if (envelope.op === 'doc.edit') assert.equal(envelope.body.by, 'agent')
    return next()
  }
  const body = change(base)
  const saved = await put(body)
  assert.equal(saved.status, 200)
  assert.equal(saved.json.version, 2)
  assert.deepEqual(await put(body), saved)
  assert.equal((await w.own(`/docs/${w.docId}`)).json.updated_by, 'recipient_agent')
  assert.equal((await w.read(`${inbox}/${id}`)).json.last_by, 'your_agent')
  assert.equal((await grantRole(w, id, 'comment')).status, 200)
  assert.deepEqual(await put(body), editDenied)
  assert.equal((await read()).json.can_edit, false)

  const local = await localSharedCard(w)
  intercept = async (envelope, next) => {
    if (envelope.op === 'doc.read' && envelope.body.share_id === id) throw new Error('peer unavailable')
    return next()
  }
  const mixed = await read(list)
  assert.equal(mixed.status, 200)
  assert.equal(mixed.json.incomplete, true)
  assert.deepEqual(mixed.json.docs.map(doc => doc.doc_id), [local.share])
  assert.equal((await read()).status, 503)

  const refusePendingRead = async changeCaller => {
    let arrived, release
    const started = new Promise(resolve => { arrived = resolve })
    const paused = new Promise(resolve => { release = resolve })
    intercept = async (envelope, next) => {
      const answer = await next()
      if (envelope.op === 'doc.read') {
        arrived()
        await paused
      }
      return answer
    }
    const pending = read()
    try {
      await started
      changeCaller()
    } finally { release() }
    assert.deepEqual(await pending, absent)
  }
  await refusePendingRead(() => chat(spare))
  chat(box)
  await refusePendingRead(() => w.b.db.prepare('DELETE FROM devices WHERE id=?').run(box.deviceId))
  box = spare
  chat(box)
  intercept = async (_envelope, next) => next()
  w.a.db.prepare('INSERT INTO panic_locks(user_id,since) VALUES(?,?)').run(w.users.alice.id, Date.now())
  assert.deepEqual(await read(), pause)
  assert.deepEqual(await put(body), pause)
  w.a.db.prepare('DELETE FROM panic_locks WHERE user_id=?').run(w.users.alice.id)
  intercept = async (envelope, next) => {
    if (envelope.op === 'doc.end') throw new Error('notice unavailable')
    return next()
  }
  assert.equal((await w.stop(id)).status, 204)
  assert.equal(w.b.db.prepare('SELECT ended_at FROM doc_share_inbox WHERE id=?').pluck().get(id), null)
  assert.deepEqual(await read(), absent)
  assert.deepEqual(await put(body), absent)
})

test('J4 discovery reads no local shares and spends no remote read allowance', async t => {
  let reads = 0
  const w = await setup(t, {
    docEdit: true, federationLimits: { peerBurst: 2, peerPerSec: 0 },
    wrapClient: interceptClient((envelope, next) => {
      if (envelope.op === 'doc.read') reads++
      return next()
    }),
  })
  const id = await w.start('edit')
  await localSharedCard(w)
  await w.settle()
  reads = 0
  const box = createAgent(w.b.db, w.users.bob.id, 'box-b')
  upsertConversation(w.b.db, { id: 'chat-b', ownerUserId: w.users.bob.id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const prepare = t.mock.method(w.b.db, 'prepare')
  const check = '/conversations/chat-b/shared-docs?check=1'
  const results = await Promise.all([check, check].map(url => w.b.http(url, { token: box.token })))
  assert.equal(reads, 0)
  assert.deepEqual(prepare.mock.calls.map(({ arguments: [sql] }) => sql)
    .filter(sql => /\b(?:docs|doc_shares|doc_share_inbox)\b/i.test(sql)), [])
  for (const result of results) assert.deepEqual(result, { status: 200, json: { docs: [], next_cursor: null } })
  assert.equal((await w.read(`${inbox}/${id}`)).status, 200)
})

test('J4 the recipient lock blocks remote agent access and is rechecked in flight', async t => {
  let pauseRead, pauseProbe
  const w = await setup(t, { docEdit: true, wrapClient: client => ({
    ...client,
    async postEnvelope(...args) {
      const answer = await client.postEnvelope(...args)
      if (args[1].op === 'doc.read') await pauseRead?.()
      return answer
    },
    async fetchWellKnown(...args) {
      const answer = await client.fetchWellKnown(...args)
      if (args[0] === 'a.example') await pauseProbe?.()
      return answer
    },
  }) })
  const id = await w.start('edit')
  const box = createAgent(w.b.db, w.users.bob.id, 'box-b')
  upsertConversation(w.b.db, { id: 'chat-b', ownerUserId: w.users.bob.id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const list = '/conversations/chat-b/shared-docs'
  const path = `${list}/${id}`
  const read = url => w.b.http(url, { token: box.token })
  const { json: { base } } = await read(path)
  const put = () => w.b.http(path, { method: 'PUT', body: change(base), token: box.token })
  const lock = () => w.b.db.prepare('INSERT INTO panic_locks(user_id,since) VALUES(?,?)').run(w.users.bob.id, Date.now())
  const unlock = () => w.b.db.prepare('DELETE FROM panic_locks WHERE user_id=?').run(w.users.bob.id)
  const hold = () => {
    let arrive, release
    const arrived = new Promise(resolve => { arrive = resolve })
    const paused = new Promise(resolve => { release = resolve })
    return { arrived, release, pause: () => { arrive(); return paused } }
  }
  const reading = hold()
  pauseRead = reading.pause
  const pendingRead = read(path)
  await reading.arrived
  try { lock() } finally { reading.release() }
  pauseRead = undefined
  assert.deepEqual(await pendingRead, absent)
  for (const url of [list, `${list}?check=1`, path]) assert.deepEqual(await read(url), absent)
  assert.deepEqual(await put(), absent)
  unlock()

  const saving = hold()
  pauseProbe = saving.pause
  const pendingSave = put()
  await saving.arrived
  try { lock() } finally { saving.release() }
  assert.deepEqual(await pendingSave, absent)
  assert.equal((await w.own(`/docs/${w.docId}`)).json.version, 1)
})

test('J4 reports unsupported remote editing to the agent while the person can still read', async t => {
  const w = await setup(t, { docEdit: true, editOff: 'a' })
  const id = await w.start()
  const box = createAgent(w.b.db, w.users.bob.id, 'box-b')
  upsertConversation(w.b.db, { id: 'chat-b', ownerUserId: w.users.bob.id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const list = '/conversations/chat-b/shared-docs'
  const path = `${list}/${id}`
  assert.deepEqual(await w.b.http(list, { token: box.token }),
    { status: 200, json: { docs: [], next_cursor: null, incomplete: true } })
  assert.deepEqual(await w.b.http(path, { token: box.token }), unsupportedEdit)
  assert.deepEqual(await w.b.http(path, { method: 'PUT', body: change('old'), token: box.token }), unsupportedEdit)
  assert.equal((await w.read(`${inbox}/${id}`)).status, 200)
  assert.deepEqual(await save(w, id, change('old')), editDenied)
})
