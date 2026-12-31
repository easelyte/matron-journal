// Documents in a people chat between two journals (src/people-chat-docs.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { enqueue } from '../src/federation-outbox.js'
import { post } from './people-chat-world.js'
import { begin, changes, docList, edits, editsShared, makes, posts, putIn, reads, scene, sharedDoc, shares, show, typesShared, until, withDocs } from './people-chat-session-world.js'

const last = (p) => p.texts().at(-1)
const TITLE = 'Launch plan f6978b'
const world = async (t, opts = {}) => {
  const c = await scene(t, 'two journals', { ...withDocs, ...opts })
  await begin(c.priya)
  return c
}
const versionOf = (p) => p.s.db.prepare('SELECT version FROM chat_docs WHERE user_id=?').pluck().get(p.id)
const states = async (p) => (await docList(p)).docs.map((d) => d.state)
// A network that loses the operations in `lost`.
const lossy = (lost) => (client) => ({ ...client, postEnvelope: (url, envelope, ...rest) => lost.has(envelope.op) ? Promise.reject(new Error('unreachable')) : client.postEnvelope(url, envelope, ...rest) })
const again = (p) => p.s.db.prepare("UPDATE fed_outbox SET next_at=0 WHERE state='queued'").run()

test('a document is in both halves, both agents change it, and each reader gets a line', async (t) => {
  const c = await world(t)
  const { priya, sam } = c
  sam.phone = await sam.connect(sam.token)
  await begin(sam)
  const docId = await makes(priya, { title: TITLE })
  const unread = sam.unread()
  const r = await posts(priya, { text: 'Here it is.', docs: [docId] })
  assert.equal(r.json.docs[0].role, 'edit')
  await c.flush()
  const [{ id }] = last(sam).payload.docs
  assert.deepEqual([last(sam).payload.body, last(sam).payload.to, last(sam).payload.notice, sam.unread(), c.toSam().length], ['Here it is.', 'own', undefined, unread + 1, 0])
  const [entry] = (await docList(sam)).docs
  const [{ id: shareId }] = shares(priya)
  assert.deepEqual({ ...entry, updated_at: 0 }, { id, share_id: shareId, yours: false, state: 'open', role: 'edit', title: TITLE, version: 1, updated_at: 0, last_by: 'peer_agent' })
  await until(() => versionOf(sam) === 1)
  // The message told him, so the share files no card of its own.
  await until(() => sam.s.db.prepare('SELECT 1 FROM doc_share_inbox WHERE title=? AND announce=0').get(TITLE))
  assert.equal(sam.s.db.prepare('SELECT count(*) FROM doc_share_arrivals').pluck().get(), 0)

  // Her agent changes it, twice.
  await edits(priya, docId, 1, 'one')
  await edits(priya, docId, 2, 'two')
  await c.flush()
  const [line] = await until(() => changes(sam).length && changes(sam))
  assert.deepEqual([line.body, line.silent, line.doc.id, line.doc.by, changes(sam).length], ['Priya changed a document.', true, id, 'peer_agent', 1])
  assert.deepEqual([changes(priya), sam.unread(), c.toSam().length], [[], unread + 1, 0])

  // His agent and he change it: the line is hers.
  const doc = await sharedDoc(sam, shareId)
  assert.equal(doc.markdown, 'two')
  assert.equal((await editsShared(sam, shareId, doc.base, 'three')).status, 200)
  const stale = await editsShared(sam, shareId, doc.base, 'four')
  assert.deepEqual([stale.status, stale.json.error], [409, 'stale_version'])
  assert.equal((await edits(priya, docId, 3, 'five')).json.current_version, 4)
  assert.equal((await typesShared(sam, shareId, () => 'six')).status, 200)
  assert.deepEqual(changes(priya).map((l) => [l.body, l.doc.by, l.doc.version]), [['Sam changed a document.', 'peer_agent', 4]])
  await c.flush()
  await until(() => versionOf(sam) === 5)
  assert.equal(changes(sam).length, 1)
  assert.deepEqual([(await docList(priya)).docs[0].last_by, (await docList(sam)).docs[0].last_by], ['peer', 'me'])
  const [seen] = (await reads(sam)).json.docs
  assert.deepEqual([seen.can_edit, seen.yours, seen.title], [true, false, TITLE])

  // Her document's name is in his database only as the share he received.
  for (const { name } of sam.s.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name<>'doc_share_inbox' AND sql NOT LIKE 'CREATE VIRTUAL%'").all()) {
    assert.ok(!JSON.stringify(sam.s.db.prepare(`SELECT * FROM "${name}"`).all()).includes(TITLE), name)
  }
})

test('a comment or another role gives no line', async (t) => {
  const c = await world(t)
  const { priya, sam } = c
  const docId = await makes(priya)
  await posts(priya, { text: 'Here.', docs: [docId] })
  await c.flush()
  await until(() => versionOf(sam) === 1)
  const [{ id: shareId }] = shares(priya)
  const said = await priya.http(`/docs/${docId}/sharing/threads`, post({ share_id: shareId, mutation_key: randomUUID(), base_version: 1, text: 'Here?', anchor: { quote: 'one', occurrence: 1, occurrences: 1 } }))
  assert.equal(said.status, 201, JSON.stringify(said.json))
  await priya.http(`/docs/${docId}/share/${shareId}`, { method: 'PATCH', body: { role: 'comment' } })
  await c.flush()
  await c.flush()
  assert.deepEqual([changes(sam), changes(priya)], [[], []])
  await edits(priya, docId, 1, 'changed')
  await c.flush()
  await until(() => changes(sam).length === 1)
})

test('the message can come before the offer', async (t) => {
  const lost = new Set(['doc.offer'])
  const c = await world(t, { wrapClient: lossy(lost) })
  const { priya, sam } = c
  const docId = await makes(priya)
  await posts(priya, { text: 'Here.', docs: [docId] })
  await c.flush()
  assert.equal(last(sam).payload.docs.length, 1)
  assert.deepEqual(await states(sam), ['unreachable'])
  lost.clear()
  again(priya)
  await c.flush()
  assert.deepEqual(await states(sam), ['open'])
  await until(() => versionOf(sam) === 1)
})

test('a share of somebody else is not shown as hers', async (t) => {
  const lost = new Set()
  const c = await world(t, { wrapClient: lossy(lost) })
  const { priya, sam } = c
  await c.flush()
  lost.add('chat.message')
  await posts(priya, { text: 'Here.', docs: [await makes(priya)] })
  await c.flush()
  sam.s.db.prepare("UPDATE doc_share_inbox SET contact_id='someone'").run()
  lost.clear()
  again(priya)
  await c.flush()
  assert.equal(last(sam).payload.body, 'Here.')
  assert.equal(last(sam).payload.docs, undefined)
  assert.equal(sam.s.db.prepare('SELECT count(*) FROM chat_docs').pluck().get(), 0)
})

for (const [what, samServer, role] of [['shows no documents in a chat', { peopleChatSession: 'off' }, 'edit'], ['can not edit documents', { docEdit: false }, 'comment']]) {
  test(`a journal that ${what} gets it in words`, async (t) => {
    const c = await world(t, { samServer })
    const { priya, sam } = c
    const r = await posts(priya, { text: 'Here it is.', to: 'other_person', docs: [await makes(priya)] })
    assert.equal(r.json.docs[0].role, role)
    await c.flush()
    assert.equal(last(sam).payload.body, '@Sam Here it is.\nI shared a document with you. It\'s under “Shared with you”.')
    assert.equal(last(sam).payload.docs, undefined)
    assert.equal((await sam.http('/docs/shared-with-me')).json.shares.length, 1)
    assert.equal((await putIn(priya, await makes(priya, { title: 'Budget' }))).status, 201)
    await c.flush()
    assert.equal(last(sam).payload.body, 'I shared a document with you. It\'s under “Shared with you”.')
  })
}

test('a journal that takes no documents, or does not answer, stops the post', async (t) => {
  let down = false
  const c = await world(t, { samServer: { docShare: false }, wrapClient: (client) => ({ ...client, fetchWellKnown: (...a) => down ? Promise.reject(new Error('unreachable')) : client.fetchWellKnown(...a) }) })
  const { priya } = c
  const docId = await makes(priya)
  const { json: { seq } } = await posts(priya, { text: 'For you.', private: true, docs: [docId] })
  const before = priya.texts().length
  const answers = async () => [await posts(priya, { text: 'x', docs: [docId] }), await putIn(priya, docId), await show(priya, seq)].map((r) => [r.status, r.json.error, r.json.doc_id])
  assert.deepEqual(await answers(), Array(3).fill([409, 'peer_unsupported', docId]))
  down = true
  assert.deepEqual(await answers(), Array(3).fill([503, 'peer_unreachable', docId]))
  assert.deepEqual([priya.texts().length, shares(priya).length], [before, 0])
})

test('a shared document that can not be read now is tried again', async (t) => {
  const lost = new Set()
  const c = await world(t, { wrapClient: lossy(lost) })
  const { priya, sam } = c
  const docId = await makes(priya)
  await posts(priya, { text: 'Here.', docs: [docId] })
  await c.flush()
  await until(() => versionOf(sam) === 1)
  lost.add('doc.read')
  await edits(priya, docId, 1, 'changed')
  await c.flush()
  const list = await docList(sam)
  assert.deepEqual([list.docs[0].state, list.docs[0].title, list.incomplete], ['unreachable', undefined, true])
  assert.deepEqual(changes(sam), [])
  // What a bridge asks before each step needs no other journal.
  sam.phone = await sam.connect(sam.token)
  await begin(sam)
  const own = async (p) => { const { own_docs_only: only, docs } = (await reads(p, '?docs=own')).json; return [only, docs.map((d) => d.state)] }
  assert.deepEqual([await own(sam), await own(priya)], [[true, []], [true, ['open']]])
  lost.clear()
  const { sweepDocReads } = await import('../src/people-chat-docs.js')
  sweepDocReads({ db: sam.s.db, hub: sam.s.hub })
  await until(() => changes(sam).length === 1)
})

test('the end of the chat ends the shares made in it, on both journals', async (t) => {
  const c = await world(t)
  const { priya, sam } = c
  await posts(priya, { text: 'Here.', docs: [await makes(priya)] })
  await c.flush()
  assert.deepEqual(await states(sam), ['open'])
  await sam.http(`/people-chats/${sam.half().id}`, { method: 'DELETE' })
  await c.flush()
  assert.equal(shares(priya)[0].end_reason, 'chat_ended')
  await until(() => sam.s.db.prepare('SELECT ended_at FROM doc_share_inbox').pluck().get())
  assert.deepEqual([await states(sam), await states(priya)], [['ended'], ['mine_only']])
})

test('a role + raised goes back at the end of the chat, on both journals', async (t) => {
  const c = await world(t)
  const { priya, sam } = c
  const doc = await makes(priya)
  const contact = priya.s.db.prepare('SELECT id FROM contacts WHERE user_id=?').pluck().get(priya.id)
  assert.equal((await priya.http(`/docs/${doc}/share`, post({ contact_id: contact, base_version: 1, role: 'comment', mutation_key: 'w' }))).status, 201)
  await c.flush()
  assert.equal((await posts(priya, { text: 'See.', docs: [doc] })).json.docs[0].role, 'comment')
  await c.flush()
  assert.equal((await docList(sam)).docs[0].role, 'comment')
  assert.equal((await putIn(priya, doc)).json.doc.role, 'edit')
  await c.flush()
  const [{ id }] = shares(priya)
  assert.equal((await typesShared(sam, id, (m) => m + ' and')).status, 200)
  const { base } = (await sam.http('/docs/shared-with-me/' + id)).json
  await priya.http('/people-chats/' + priya.half().id, { method: 'DELETE' })
  await c.flush()
  assert.deepEqual(shares(priya).map((s) => [s.role, s.ended_at]), [['comment', null]])
  assert.equal((await sam.http('/docs/shared-with-me/' + id, { method: 'PUT', body: { base, markdown: 'more', mutation_key: 'late' } })).status, 403)
})

test('what another journal names can not take the person’s own documents away', async (t) => {
  const c = await world(t)
  const { priya, sam } = c
  const { db } = sam.s
  let n = 5000
  const claims = async (docs) => {
    const room = db.prepare("SELECT id, ref FROM fed_rooms WHERE user_id=? AND kind='chat'").get(sam.id)
    enqueue(db, { userId: sam.id, from: 'Sam@south.test', to: 'Priya@north.test', op: 'chat.message', subject: 'chat:' + room.ref, meta: { id: room.id, asked: 1 },
      body: { chat: room.ref, n: ++n, sent_at: Date.now(), body: 'hey ' + n, via: 'user', to: 'peer', docs } })
    await c.flush()
    assert.equal(last(priya).payload.body, 'hey ' + n)
  }
  const doc = await makes(priya)
  const contact = priya.s.db.prepare('SELECT id FROM contacts WHERE user_id=?').pluck().get(priya.id)
  await priya.http(`/docs/${doc}/share`, post({ contact_id: contact, base_version: 1, role: 'edit', mutation_key: 'w' }))
  await c.flush()
  await claims([shares(priya)[0].id])
  assert.equal(last(priya).payload.docs, undefined)
  assert.equal((await posts(priya, { text: 'Mine.', docs: [doc] })).status, 200)
  await edits(priya, doc, 1, 'changed by me')
  assert.deepEqual(changes(priya), [])

  for (let i = 0; i < 6; i++) await claims(Array.from({ length: 10 }, () => randomUUID()))
  assert.equal((await docList(priya)).docs.filter((d) => d.yours).length, 1)
  assert.equal((await reads(priya)).json.docs.filter((d) => d.yours).length, 1)
})
