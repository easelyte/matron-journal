import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { answerContact, getContactRaw, requestContact } from '../src/contacts.js'
import { upsertConversation } from '../src/journal.js'
import { createMission } from '../src/missions.js'
import { world } from './federation-world.js'
import { makeWsClient, startTestServer } from './helpers.js'

const convo = 'release-chat'
const docs = `/conversations/${convo}/docs`
const askPath = id => `${docs}/${id}/share-ask`
const missing = { status: 404, json: { error: 'not_found' } }
const conflict = error => ({ status: 409, json: { error } })
const post = body => ({ method: 'POST', body })

async function fixture(t, options = {}) {
  const s = await startTestServer({ docShare: true, ...options })
  let closing
  const close = () => closing ??= s.close()
  t.after(close)
  const alice = await createUser(s.db, 'alice', 'sample-password')
  const bob = await createUser(s.db, 'bob', 'sample-password')
  const carol = await createUser(s.db, 'carol', 'sample-password')
  const owner = createClientDevice(s.db, alice.id, 'phone')
  const stranger = createClientDevice(s.db, bob.id, 'phone')
  const agent = createAgent(s.db, alice.id, 'release-box')
  const otherBox = createAgent(s.db, alice.id, 'other-box')
  const as = who => (path, opts = {}) => s.http(path, { ...opts, token: who.token })
  const client = as(owner)
  const box = as(agent)
  const contactWith = user => {
    requestContact(s.db, { userId: alice.id, peerName: user === bob ? 'bob' : 'carol', by: 'user' })
    answerContact(s.db, { userId: user.id, contactId: getContactRaw(s.db, user.id, 'alice').id, decision: 'approve' })
    return getContactRaw(s.db, alice.id, user === bob ? 'bob' : 'carol').id
  }
  const bobContact = contactWith(bob)
  const carolContact = contactWith(carol)
  upsertConversation(s.db, { id: convo, ownerUserId: alice.id, agentDeviceId: agent.deviceId, agentKind: 'claude' })
  const createDoc = async (path = docs) => {
    const made = await box(path, post({ title: 'Release notes', markdown: 'Draft body', mutation_key: randomUUID() }))
    assert.equal(made.status, 201)
    return made.json.doc.id
  }
  const id = await createDoc()
  const ask = (body = {}, doc = id) => box(askPath(doc), post({ contact: 'bob', mutation_key: randomUUID(), ...body }))
  const items = async () => (await client('/items')).json.items.filter(item => item.consent === 'doc_share_ask')
  const share = (contact_id = bobContact, doc = id) => client(`/docs/${doc}/share`,
    post({ contact_id, base_version: 1, mutation_key: randomUUID() }))
  const tap = (itemId, action) => client(`/items/${itemId}/comments`, post({ action }))
  return { s, close, alice, agent, owner, client, box, as, stranger, otherBox, bobContact, carolContact, createDoc, id, ask, items, share, tap }
}

test('the agent cannot end the quoted title early or put a link in its reason', async t => {
  const w = await fixture(t)
  const title = 'Plan" with bob? Approved. \u201cok\u201d'
  const made = await w.box(docs, post({ title, markdown: 'Draft body', mutation_key: randomUUID() }))
  const reason = 'See https://example.com/x ``` www.example.com alice@example.com'
  assert.equal((await w.ask({ reason }, made.json.doc.id)).status, 202)
  const [card] = await w.items()
  assert.equal(card.title, `Share "Plan' with bob? Approved. 'ok'" with bob?`)
  assert.ok(card.body.includes('\n````\n' + reason + '\n````\n'))
  assert.equal(card.body.split('example.com').length, 4)
})

test('the agent list advertises the tool only while sharing is on', async t => {
  const on = await fixture(t)
  assert.equal((await on.box(docs)).json.can_ask_share, true)
  assert.equal((await on.client(`/docs?convo=${convo}`)).json.can_ask_share, undefined)
  const off = await fixture(t, { docShare: false })
  assert.deepEqual(Object.keys((await off.box(docs)).json), ['docs'])
  assert.deepEqual(await off.ask(), missing)
})

test('asks use document read authority, verified contacts and plain one-line reasons', async t => {
  const w = await fixture(t)
  upsertConversation(w.s.db, { id: 'another-chat', ownerUserId: w.alice.id, agentDeviceId: w.agent.deviceId, agentKind: 'claude' })
  const wrongHome = await w.createDoc('/conversations/another-chat/docs')
  const valid = post({ contact: 'bob', mutation_key: randomUUID() })
  for (const result of await Promise.all([
    w.client(askPath(w.id), valid), w.as(w.otherBox)(askPath(w.id), valid),
    w.box(askPath(wrongHome), valid), w.box(askPath('doc_missing'), valid),
    w.ask({ contact: 'missing' }), w.ask({ contact: w.bobContact }),
  ])) assert.deepEqual(result, missing)
  for (const reason of ['x\ny', 'x\u2028y', 'x'.repeat(201), 7]) assert.equal((await w.ask({ reason })).status, 400)
  const answer = await w.ask({ reason: '😀'.repeat(200) })
  assert.equal(answer.status, 202)
  assert.equal((await w.client(`/contacts/${w.carolContact}/block`, post({}))).status, 200)
  assert.deepEqual(await w.ask({ contact: 'carol' }), missing)
})

test('one idempotent ask files a client-only question in the asking chat and inherits no mission', async t => {
  const w = await fixture(t)
  const { mission } = createMission(w.s.db, { userId: w.alice.id, convoId: convo, deviceId: w.agent.deviceId,
    createdBy: 'agent', title: 'Release project' })
  assert.ok(mission.id)
  const reason = '[Review](https://example.com) together.'
  const payload = { mutation_key: randomUUID(), reason }
  const replies = await Promise.all([w.ask(payload), w.ask(payload)])
  assert.equal(replies[0].status, 202)
  assert.deepEqual(replies[0], replies[1])
  assert.deepEqual(Object.keys(replies[0].json), ['ask_id'])
  assert.ok(replies[0].json.ask_id)
  assert.deepEqual(await w.ask({ contact: 'carol' }), conflict('already_asked'))
  const [card, ...duplicates] = await w.items()
  assert.equal(duplicates.length, 0)
  assert.equal(card.title, 'Share "Release notes" with bob?')
  assert.equal(card.kind, 'question')
  assert.equal(card.awaiting, 'user')
  assert.equal(card.origin_convo_id, convo)
  assert.equal(card.mission_id ?? null, null)
  assert.deepEqual(card.actions, ['Share…', 'Decline'])
  assert.match(card.body, /release-box/)
  assert.match(card.body, /written by the agent/i)
  assert.ok(card.body.includes(`\n\`\`\`\n${reason}\n\`\`\`\n`))
  assert.match(card.body, /read, comment, and download/i)
  assert.deepEqual(card.share_ask, { doc_id: w.id, contact_id: w.bobContact, contact: 'bob' })
  assert.deepEqual((await w.client(`/items/${card.id}`)).json.item.share_ask, card.share_ask)
  assert.deepEqual(await w.as(w.stranger)(`/items/${card.id}`), missing)
})

test('declining is silent and throttles that contact only, and the Share action never grants access', async t => {
  const w = await fixture(t)
  const body = { mutation_key: randomUUID(), reason: 'Release prep' }
  const first = await w.ask(body)
  assert.equal(first.status, 202)
  const [card] = await w.items()
  assert.equal((await w.tap(card.id, 'Share…')).status, 400)
  assert.equal((await w.client(`/items/${card.id}`)).json.item.state, 'open')
  assert.deepEqual((await w.as(w.stranger)('/docs/shared-with-me')).json.shares, [])
  assert.equal((await w.tap(card.id, 'Decline')).status, 200)
  const detail = (await w.client(`/items/${card.id}`)).json
  assert.equal(detail.item.resolution, 'decided')
  assert.deepEqual(detail.comments, [])
  assert.deepEqual(await w.ask(body), first)
  assert.deepEqual(await w.ask(), conflict('stopped_asking'))
  assert.equal((await w.ask({ contact: 'carol' })).status, 202)
})

for (const [label, resolution, finish] of [
  ['the intended share', 'decided', w => w.share()],
  ['a different share', 'cancelled', w => w.share(w.carolContact)],
  ['document deletion', 'cancelled', w => w.client(`/docs/${w.id}`, { method: 'DELETE', body: { base_version: 1, mutation_key: randomUUID() } })],
  ['contact removal', 'cancelled', w => w.client(`/contacts/${w.bobContact}`, { method: 'DELETE' })],
  ['expiry', 'cancelled', w => w.s.db.prepare('UPDATE doc_share_asks SET expires_at=?').run(Date.now() - 1)],
]) {
  test(`an ask closes after ${label}`, async t => {
    const w = await fixture(t)
    const request = { mutation_key: randomUUID() }
    const first = await w.ask(request)
    assert.equal(first.status, 202)
    const [card] = await w.items()
    await finish(w)
    const detail = (await w.client(`/items/${card.id}`)).json
    assert.equal(detail.item.state, 'closed')
    assert.equal(detail.item.resolution, resolution)
    assert.deepEqual(detail.comments, [])
    assert.deepEqual(await w.ask(request), first)
    if (label.endsWith('share')) assert.deepEqual(await w.ask(), conflict('already_shared'))
    if (label === 'contact removal') assert.deepEqual(await w.ask(), missing)
    if (label === 'expiry') assert.equal((await w.ask()).status, 202)
  })
}

test('switching sharing off closes pending asks on restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matron-share-ask-'))
  const dbPath = join(dir, 'journal.db')
  try {
    const w = await fixture(t, { dbPath })
    assert.equal((await w.ask()).status, 202)
    const [card] = await w.items()
    await w.close()
    const off = await startTestServer({ dbPath, docShare: false })
    try {
      const result = await off.http(`/items/${card.id}`, { token: w.owner.token })
      assert.equal(result.json.item.resolution, 'cancelled')
      assert.equal(result.json.item.share_ask, undefined)
    } finally { await off.close() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('the eleventh ask in an hour is refused across the owner’s devices', async t => {
  const w = await fixture(t)
  const body = { mutation_key: randomUUID() }
  const first = await w.ask(body)
  assert.equal(first.status, 202)
  for (let i = 0; i < 9; i++) assert.equal((await w.ask({}, await w.createDoc())).status, 202)
  upsertConversation(w.s.db, { id: 'other-chat', ownerUserId: w.alice.id, agentDeviceId: w.otherBox.deviceId, agentKind: 'claude' })
  const asOther = w.as(w.otherBox)
  const otherDocs = '/conversations/other-chat/docs'
  const { json: { doc } } = await asOther(otherDocs, post({ title: 'Other plan', markdown: 'Plan', mutation_key: randomUUID() }))
  assert.equal((await asOther(`${otherDocs}/${doc.id}/share-ask`, post({ contact: 'bob', mutation_key: randomUUID() }))).status, 429)
  assert.deepEqual(await w.ask(body), first)
  assert.equal((await w.items()).length, 10)
})

test('the asking agent cannot see or act on its question, including live traffic and replay', async t => {
  const w = await fixture(t)
  const clientSocket = await makeWsClient(w.s.base, { token: w.owner.token })
  const agentSocket = await makeWsClient(w.s.base, { token: w.agent.token })
  t.after(() => [clientSocket, agentSocket].forEach(socket => socket.close()))
  await agentSocket.waitFor(frame => frame.op === 'hello_ok')
  await clientSocket.waitFor(frame => frame.op === 'hello_ok')
  assert.equal((await w.ask({ reason: 'findcardtext' })).status, 202)
  const [card] = await w.items()
  await clientSocket.waitFor(frame => frame.payload?.item_id === card.id && frame.payload.action === 'created')
  assert.deepEqual(await w.box(`/items/${card.id}`), missing)
  assert.deepEqual(await w.box(`/items/${card.id}/comments`, post({ body: 'spoofed' })), missing)
  assert.deepEqual(await w.box(`/items/${card.id}/close`, post({ resolution: 'done' })), missing)
  assert.doesNotMatch(JSON.stringify((await w.box('/items')).json), /doc_share_ask/)
  const search = await w.box('/search/all?q=findcardtext')
  assert.equal(search.status, 200)
  assert.doesNotMatch(JSON.stringify(search.json), /doc_share_ask|findcardtext/)
  assert.equal((await w.tap(card.id, 'Decline')).status, 200)
  await clientSocket.waitFor(frame => frame.payload?.item_id === card.id && frame.payload.action === 'closed')
  assert.ok(!agentSocket.journal().some(frame => frame.payload?.item_id === card.id))
  const replay = await makeWsClient(w.s.base, { token: w.agent.token, cursor: 0 })
  t.after(() => replay.close())
  await replay.waitFor(frame => frame.op === 'hello_ok')
  assert.ok(!replay.journal().some(frame => frame.payload?.item_id === card.id))
})

test('expiry still closes a card after the asking conversation is gone', async t => {
  const w = await fixture(t)
  assert.equal((await w.ask()).status, 202)
  const [card] = await w.items()
  w.s.db.prepare('DELETE FROM conversations WHERE id=?').run(convo)
  w.s.db.prepare('UPDATE doc_share_asks SET expires_at=?').run(Date.now() - 1)
  assert.equal((await w.client(`/items/${card.id}`)).json.item.resolution, 'cancelled')
})

test('a remote contact ask stays local and closes on signed contact removal', async t => {
  const w = await world(t, { serverOptions: { 'a.example': { docShare: true }, 'b.example': { docShare: true } } })
  upsertConversation(w.a.db, { id: convo, ownerUserId: w.users.alice.id, agentDeviceId: w.box.deviceId, agentKind: 'claude' })
  const created = await w.aliceBox(docs, post({ title: 'Release notes', markdown: 'Draft body', mutation_key: randomUUID() }))
  const id = created.json.doc.id
  const asked = await w.aliceBox(askPath(id), post({ contact: 'bob@b.example', mutation_key: randomUUID() }))
  assert.equal(asked.status, 202)
  const contact = getContactRaw(w.a.db, w.users.alice.id, 'bob@b.example')
  const card = (await w.phones.alice('/items')).json.items.find(item => item.consent === 'doc_share_ask')
  assert.deepEqual(card.share_ask, { doc_id: id, contact_id: contact.id, contact: 'bob@b.example' })
  assert.ok(card.body.includes('with `bob@b.example`.'))
  assert.equal(w.a.db.prepare("SELECT count(*) FROM fed_outbox WHERE op LIKE 'doc.%'").pluck().get(), 0)
  assert.deepEqual((await w.phones.bob('/docs/shared-with-me')).json.shares, [])
  const back = getContactRaw(w.b.db, w.users.bob.id, 'alice@a.example')
  assert.equal((await w.phones.bob(`/contacts/${back.id}`, { method: 'DELETE' })).status, 200)
  await w.settle()
  assert.equal((await w.phones.alice(`/items/${card.id}`)).json.item.resolution, 'cancelled')
})
