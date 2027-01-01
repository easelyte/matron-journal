import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { answerContact, getContactRaw, requestContact } from '../src/contacts.js'
import { setApnsRegistration } from '../src/db.js'
import { upsertConversation } from '../src/journal.js'
import { createMission } from '../src/missions.js'
import { notifyBadge, setConvoNotify } from '../src/notify.js'
import { ensurePeopleConvo } from '../src/people-convo.js'
import { createProject } from '../src/projects.js'
import { makeWsClient, startTestServer } from './helpers.js'

const absent = { status: 404, json: { error: 'not_found' } }
const cards = '/docs/share-cards'
const inbox = '/docs/shared-with-me'
const mine = '/docs?scope=mine'
const key = () => randomUUID()

// Sam has a box and shares with Priya. Both use the web app.
async function setup(t, options = {}) {
  const pushes = []
  const s = await startTestServer({ docShare: true, docEdit: true,
    apnsClient: { send: async (request) => { pushes.push(request); return { status: 200 } } }, ...options })
  t.after(() => s.close())
  const person = async (name) => {
    const user = await createUser(s.db, name, 'sample-password')
    const device = createClientDevice(s.db, user.id, name + '-web', 'web')
    return { id: user.id, device, call: (path, method = 'GET', body = null, token = device.token) => s.http(path, { method, body, token }) }
  }
  const sam = await person('sam')
  const priya = await person('priya')
  const befriend = (a, b, name, back) => {
    requestContact(s.db, { userId: a.id, peerName: name, by: 'user' })
    answerContact(s.db, { userId: b.id, contactId: getContactRaw(s.db, b.id, back).id, decision: 'approve' })
  }
  befriend(sam, priya, 'priya', 'sam')
  setApnsRegistration(s.db, priya.device.deviceId, { apnsToken: 'sample-token', apnsEnv: 'prod' })
  const box = createAgent(s.db, sam.id, 'Desk')
  upsertConversation(s.db, { id: 'plans', ownerUserId: sam.id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const asBox = (path, method, body) => sam.call(path, method, body, box.token)
  const write = async (title = 'Launch plan') => (await asBox('/conversations/plans/docs', 'POST', { title, markdown: 'Draft', mutation_key: key() })).json.doc.id
  const start = async (body = {}) => (await sam.call('/docs', 'POST', { mutation_key: key(), ...body })).json.doc
  const share = async (docId, { role = 'edit', version = 1 } = {}) => {
    const r = await sam.call(`/docs/${docId}/share`, 'POST', { contact_id: getContactRaw(s.db, sam.id, 'priya').id, base_version: version, mutation_key: key(), role })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json.share_id
  }
  const alerts = () => pushes.filter((push) => push.pushType === 'alert' && push.category !== 'badge')
  const arrivals = async () => (await priya.call(cards)).json.cards.filter((card) => card.kind === 'shared')
  const items = async () => (await priya.call('/items?docs_share=1&state=open')).json.items
  return { s, sam, priya, box, asBox, write, start, share, alerts, arrivals, items, person, befriend }
}

test('the own list has every document with its last editor, share and chat', async (t) => {
  const { s, sam, priya, box, asBox, write, start, share } = await setup(t)
  const written = await write()
  const { id: started } = await start({ title: 'Ideas' })
  const id = await share(written)
  const edit = async (markdown) => {
    const { base } = (await priya.call(`${inbox}/${id}`)).json
    return priya.call(`${inbox}/${id}`, 'PUT', { base, markdown, mutation_key: key() })
  }
  const row = async (docId) => (await sam.call(mine)).json.docs.find((doc) => doc.doc_id === docId)
  const { updated_at, ...first } = await row(written)
  assert.ok(updated_at > 0)
  assert.deepEqual(first, { doc_id: written, title: 'Launch plan', version: 1, last_by: 'your_agent', by_name: 'Desk', convo_id: 'plans', chat_title: null, mission: null, project: null,
    share: { share_id: id, contact_id: getContactRaw(s.db, sam.id, 'priya').id, recipient_label: 'priya', role: 'edit' } })
  const own = await row(started)
  assert.deepEqual([own.last_by, own.by_name, own.convo_id, own.share], ['you', 'You', null, null])

  assert.equal((await asBox('/conversations/plans/docs?scope=mine')).json.docs.length, 1, 'only the chat\'s own')
  s.db.prepare('UPDATE docs SET updated_at=updated_at-1000').run()
  assert.equal((await edit('Hers')).status, 200)
  const { docs, next_cursor } = (await sam.call(mine)).json
  assert.deepEqual([docs.map((doc) => doc.doc_id), next_cursor], [[written, started], null])
  assert.deepEqual([docs[0].last_by, docs[0].by_name], ['recipient', 'priya'])
  s.db.prepare("UPDATE docs SET updated_by='recipient_agent' WHERE id=?").run(written)
  assert.deepEqual([(await row(written)).last_by, (await row(written)).by_name], ['recipient_agent', "priya's agent"])

  // The chat is gone, then the share.
  s.db.prepare("UPDATE docs SET origin_convo_id='no-longer-there' WHERE id=?").run(written)
  assert.equal((await row(written)).convo_id, null)
  s.db.prepare("UPDATE docs SET origin_convo_id='plans' WHERE id=?").run(written)
  assert.equal((await sam.call(`/docs/${written}/share/${id}`, 'DELETE')).status, 204)
  assert.equal((await row(written)).share, null)

  assert.deepEqual((await priya.call(mine)).json, { docs: [], next_cursor: null })
  assert.deepEqual(await sam.call(mine, 'GET', null, box.token), absent)
  assert.equal((await sam.call('/docs')).json.error, 'invalid_document')
  assert.equal((await sam.call('/docs?scope=all')).json.error, 'invalid_document')
  assert.deepEqual((await sam.call('/docs?scope=mine&convo=plans')).json.docs.map((doc) => doc.id), [written])
})

test('the own list names the mission and project, and the other person never sees them', async (t) => {
  const { s, sam, priya, box, asBox, write, start, share } = await setup(t)
  const project = createProject(s.db, { userId: sam.id, title: 'Summer party', deviceId: sam.device.deviceId, createdBy: 'user' }).project
  const add = (title, name = null, projectId = null) => {
    const { mission } = createMission(s.db, { userId: sam.id, title, name, projectId, convoId: 'plans', deviceId: box.deviceId, createdBy: 'agent', attach: false })
    s.db.prepare("UPDATE conversations SET mission_id=? WHERE id='plans'").run(mission.id)
    return mission
  }
  const catering = add('Find someone who can cook for forty', 'Catering', project.id)
  const inChat = await write('Menu')
  const inMission = (await asBox('/conversations/plans/docs', 'POST', { title: 'Budget', markdown: 'Draft', scope: 'mission', mutation_key: key() })).json.doc.id
  const { id: alone } = await start({ title: 'Ideas' })
  const places = async () => Object.fromEntries((await sam.call(mine)).json.docs.map((doc) => [doc.doc_id, [doc.mission, doc.project]]))
  const first = [{ num: catering.num, title: 'Catering' }, { num: project.num, title: 'Summer party' }]
  assert.deepEqual(await places(), { [inChat]: first, [inMission]: first, [alone]: [null, null] })

  // The chat moves on. Its document goes along, the mission's own stays.
  const music = add('Book a band')
  s.db.prepare('UPDATE missions SET project_id=NULL WHERE id=?').run(music.id)
  const second = [{ num: music.num, title: 'Book a band' }, null]
  assert.deepEqual(await places(), { [inChat]: second, [inMission]: first, [alone]: [null, null] })

  const id = await share(inMission)
  const { shares } = (await priya.call(inbox)).json
  assert.deepEqual([shares.length, shares[0].mission, shares[0].project], [1, null, null])
  for (const path of [inbox, `${inbox}/${id}`, cards]) assert.doesNotMatch(JSON.stringify((await priya.call(path)).json), /Catering|cook for forty|Summer party/)
})

test('the own and received lists page by newest change', async (t) => {
  const { s, sam, priya, start, share } = await setup(t)
  const ids = []
  for (let n = 0; n < 53; n++) {
    const { id } = await start({ title: 'Note ' + n })
    ids.push(id)
    await share(id)
    // Several changed at the same moment.
    s.db.prepare('UPDATE docs SET updated_at=? WHERE id=?').run(1000 + Math.floor(n / 3), id)
  }
  for (const [who, path, rows] of [[sam, mine + '&', 'docs'], [priya, inbox + '?', 'shares']]) {
    const first = (await who.call(path)).json
    const second = (await who.call(`${path}cursor=${encodeURIComponent(first.next_cursor)}`)).json
    assert.deepEqual([first[rows].length, second[rows].length, second.next_cursor], [50, 3, null])
    const all = [...first[rows], ...second[rows]]
    assert.equal(new Set(all.map((row) => row.title)).size, 53)
    assert.deepEqual(all.map((row) => row.updated_at), all.map((row) => row.updated_at).sort((a, b) => b - a))
    for (const cursor of ['x', randomUUID(), Buffer.from('[{},1]').toString('base64url'), Buffer.from('[1,2]').toString('base64url')]) {
      assert.deepEqual(await who.call(`${path}cursor=${cursor}`), { status: 400, json: { error: 'bad_request' } })
    }
  }
})

test('a document started by its owner works without a chat', async (t) => {
  const { s, sam, priya, box, asBox, start, share } = await setup(t)
  const socket = await makeWsClient(s.base, { token: sam.device.token, hello: { features: ['docs', 'docs_list_v1'] } })
  t.after(() => socket.close())
  assert.equal((await socket.waitFor((f) => f.op === 'hello_ok')).features.docs_list_v1, true)
  const body = { mutation_key: 'start' }
  const made = await sam.call('/docs', 'POST', body)
  assert.equal(made.status, 201)
  const { id, updated_at, ...doc } = made.json.doc
  assert.ok(updated_at > 0)
  assert.deepEqual(doc, { title: 'Untitled', home: { kind: 'none', id: '' }, version: 1, updated_by: 'user', bytes: 0 })
  assert.deepEqual(await sam.call('/docs', 'POST', body), made)
  assert.equal((await sam.call('/docs', 'POST', { ...body, title: 'Other' })).json.error, 'mutation_key_reused')
  const frame = await socket.waitFor((f) => f.kind === 'docs' && f.op === 'changed')
  assert.deepEqual([frame.doc_id, frame.home], [id, { kind: 'none', id: '' }])

  const put = (fields) => sam.call(`/docs/${id}`, 'PUT', { mutation_key: key(), ...fields })
  assert.equal((await put({ base_version: 1, title: ' Party list ' })).json.doc.title, 'Party list')
  assert.equal((await put({ base_version: 2, markdown: 'Cake' })).json.doc.version, 3)
  assert.equal((await put({ base_version: 3 })).status, 400)
  assert.equal((await put({ base_version: 3, title: 'x'.repeat(121) })).json.error, 'title_too_long')
  const read = (await sam.call(`/docs/${id}`)).json
  assert.deepEqual([read.title, read.markdown, read.home.kind], ['Party list', 'Cake', 'none'])
  const { versions } = (await sam.call(`/docs/${id}/versions`)).json
  assert.deepEqual(versions.map((v) => [v.version, v.title, v.by_name]), [[3, 'Party list', 'You'], [2, 'Party list', 'You'], [1, 'Untitled', 'You']])
  assert.equal((await sam.call(`/docs/${id}/versions/1/restore`, 'POST', { base_version: 3, mutation_key: key() })).json.doc.title, 'Untitled')
  assert.equal((await sam.call(`/docs/${id}/versions/3/restore`, 'POST', { base_version: 4, mutation_key: key() })).status, 200)

  const shareId = await share(id, { version: 5 })
  const theirs = (await priya.call(`${inbox}/${shareId}`)).json
  assert.equal((await priya.call(`${inbox}/${shareId}`, 'PUT', { base: theirs.base, markdown: 'Cake and tea', mutation_key: key() })).status, 200)
  assert.equal((await priya.call(`${inbox}/${shareId}/threads`, 'POST', { share_id: shareId, mutation_key: key(), base_version: 6, text: 'Which tea?',
    anchor: { quote: 'tea', occurrence: 1, occurrences: 1 } })).status, 201)
  assert.equal((await sam.call(cards)).json.cards[0].title, 'priya commented on Party list')

  // No agent reaches it, and more than a chat's worth fits.
  assert.deepEqual((await asBox('/conversations/plans/docs')).json.docs, [])
  assert.deepEqual(await asBox(`/conversations/plans/docs/${id}`), absent)
  for (let n = 0; n < 21; n++) assert.ok(await start())
  assert.equal((await sam.call(`/docs/${id}`, 'DELETE', { base_version: 6, mutation_key: key() })).status, 204)

  const phone = createClientDevice(s.db, sam.id, 'phone', 'ios')
  assert.deepEqual(await sam.call('/docs', 'POST', { mutation_key: key() }, phone.token), absent)
  assert.deepEqual(await sam.call('/docs', 'POST', { mutation_key: key() }, box.token), absent)
})

test('starting a document needs sharing and editing switched on', async (t) => {
  const { sam } = await setup(t, { docEdit: false })
  assert.deepEqual(await sam.call('/docs', 'POST', { mutation_key: key() }), absent)
  assert.equal((await sam.call(mine)).status, 200)
})

test('a shared document files one card that opening closes', async (t) => {
  const { s, sam, priya, asBox, write, share, alerts, arrivals, items } = await setup(t)
  const box = createAgent(s.db, priya.id, 'Priya desk')
  upsertConversation(s.db, { id: 'hers', ownerUserId: priya.id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const agent = await makeWsClient(s.base, { token: box.token, hello: { features: ['docs', 'docs_edit_v1'] } })
  const app = await makeWsClient(s.base, { token: priya.device.token, hello: { features: ['docs_share_v1'] } })
  t.after(() => { agent.close(); app.close() })
  await agent.waitFor((f) => f.op === 'hello_ok')
  await app.waitFor((f) => f.kind === 'docs_share' && f.op === 'refresh')
  const docId = await write()
  const id = await share(docId)

  const [card, ...more] = await arrivals()
  assert.deepEqual(more, [])
  const { id: itemId, ...rest } = card
  assert.deepEqual(rest, { share_id: id, kind: 'shared', role: 'edit', owner_label: 'sam', doc_title: 'Launch plan',
    title: 'sam shared “Launch plan” with you', alert_revision: 1, seen_revision: 0, unread: true })
  assert.deepEqual((await priya.call(`${cards}/${itemId}`)).json, card)
  const [item] = await items()
  // An app that predates notices is told it is a task.
  assert.equal(s.db.prepare('SELECT kind FROM items WHERE id=?').pluck().get(itemId), 'notice')
  assert.deepEqual([item.id, item.kind, item.consent, item.title, item.awaiting], [itemId, 'task', 'doc_share', 'sam shared a document with you', 'user'])
  const marker = await app.waitFor((f) => f.type === 'item')
  assert.deepEqual([marker.payload.item_id, marker.payload.action, marker.payload.share_card], [itemId, 'created', 'shared'])
  assert.equal(alerts().length, 1)
  assert.ok(!JSON.stringify(alerts()).includes('Launch plan'))
  assert.equal(notifyBadge(s.db, priya.id), 1)

  // Later edits, another role and a comment change nothing but its words.
  assert.equal((await asBox(`/conversations/plans/docs/${docId}`, 'PUT', { base_version: 1, title: 'Launch day', markdown: 'Draft two', mutation_key: key() })).status, 200)
  assert.equal((await sam.call(`/docs/${docId}/share/${id}`, 'PATCH', { role: 'comment' })).status, 200)
  const [changed] = await arrivals()
  assert.deepEqual([changed.id, changed.role, changed.doc_title, changed.alert_revision], [itemId, 'comment', 'Launch day', 1])
  assert.equal(alerts().length, 1)
  assert.equal((await sam.call(`/docs/${docId}/sharing/threads`, 'POST', { share_id: id, mutation_key: key(), base_version: 2, text: 'See this',
    anchor: { quote: 'Draft', occurrence: 1, occurrences: 1 } })).status, 201)
  assert.deepEqual((await priya.call(cards)).json.cards.map((c) => c.kind ?? 'comment').sort(), ['comment', 'shared'])

  // Her agent reading it is not her opening it.
  assert.equal((await priya.call(`/conversations/hers/shared-docs/${id}`, 'GET', null, box.token)).status, 200)
  assert.equal((await arrivals()).length, 1)
  assert.equal((await priya.call(`${inbox}/${id}`)).status, 200)
  assert.deepEqual(await arrivals(), [])
  assert.deepEqual((await items()).map((i) => i.title), ['New comment on a shared document'])
  assert.equal(notifyBadge(s.db, priya.id), 1)
  await app.waitFor((f) => f.type === 'item' && f.payload.item_id === itemId && f.payload.action === 'closed')
  assert.equal((await priya.call(`${inbox}/${id}`)).status, 200)
  assert.equal((await sam.call(`/docs/${docId}/share/${id}`, 'PATCH', { role: 'edit' })).status, 200)
  assert.deepEqual(await arrivals(), [])

  // Neither the agent's socket nor its item list has any of it.
  assert.deepEqual(agent.frames.filter((f) => f.type === 'item' || f.kind === 'docs_share'), [])
  assert.deepEqual((await priya.call('/items', 'GET', null, box.token)).json.items, [])
  assert.deepEqual(await priya.call(`${cards}/${itemId}`, 'GET', null, box.token), absent)

  // Ended and shared again is another share, with its own card.
  assert.equal((await sam.call(`/docs/${docId}/share/${id}`, 'DELETE')).status, 204)
  await share(docId, { version: 2 })
  assert.equal((await arrivals()).length, 1)
})

test('seen closes the card for good', async (t) => {
  const { priya, write, share, arrivals, items } = await setup(t)
  await share(await write())
  const [{ id }] = await arrivals()
  const seen = (alert_revision) => priya.call(`${cards}/${id}`, 'PATCH', { alert_revision })
  assert.equal((await seen(2)).status, 409)
  assert.equal((await seen('1')).status, 400)
  assert.equal((await seen(1)).status, 204)
  assert.equal((await seen(1)).status, 204)
  assert.deepEqual([await arrivals(), await items()], [[], []])
  assert.equal((await priya.call(`${cards}/${id}`)).json.unread, false)
})

for (const how of ['stopped', 'blocked', 'deleted']) test(`a share ${how} while the card is open closes it`, async (t) => {
  const { s, sam, priya, write, share, arrivals, items } = await setup(t)
  const docId = await write()
  const id = await share(docId)
  const [{ id: itemId }] = await arrivals()
  if (how === 'stopped') assert.equal((await sam.call(`/docs/${docId}/share/${id}`, 'DELETE')).status, 204)
  else if (how === 'blocked') assert.equal((await priya.call(`/contacts/${getContactRaw(s.db, priya.id, 'sam').id}/block`, 'POST', {})).status, 200)
  else assert.equal((await sam.call(`/docs/${docId}`, 'DELETE', { base_version: 1, mutation_key: key() })).status, 204)
  assert.deepEqual([await arrivals(), await items(), notifyBadge(s.db, priya.id)], [[], [], 0])
  assert.deepEqual(await priya.call(`${cards}/${itemId}`), absent)
  assert.deepEqual(await priya.call(`${cards}/${itemId}`, 'PATCH', { alert_revision: 1 }), absent)
  assert.deepEqual(s.db.prepare('SELECT state,resolution,awaiting FROM items WHERE id=?').get(itemId), { state: 'closed', resolution: 'cancelled', awaiting: null })
})

test('a paused share hides its card until the owner is back', async (t) => {
  const { s, sam, priya, write, share, arrivals, items } = await setup(t)
  await share(await write())
  const [{ id }] = await arrivals()
  s.db.prepare('INSERT INTO panic_locks(user_id,since) VALUES(?,?)').run(sam.id, Date.now())
  assert.deepEqual([await arrivals(), await items()], [[], []])
  assert.deepEqual(await priya.call(`${cards}/${id}`), { status: 423, json: { error: 'share_paused' } })
  s.db.prepare('UPDATE panic_locks SET cleared_at=? WHERE user_id=?').run(Date.now(), sam.id)
  assert.equal((await arrivals()).length, 1)
})

test('a day of quiet files the card without a sound', async (t) => {
  const { s, priya, write, share, alerts, arrivals } = await setup(t)
  setConvoNotify(s.db, priya.id, ensurePeopleConvo(s.db, priya.id).id, { mute_until: Date.now() + 24 * 3600_000 })
  await share(await write())
  assert.deepEqual([(await arrivals()).length, alerts().length], [1, 0])
})

test('a held notification is dropped when the document was opened first', async (t) => {
  const { priya, write, share, alerts, arrivals } = await setup(t, { pushHoldMs: 80 })
  const id = await share(await write())
  assert.equal((await arrivals()).length, 1)
  assert.equal((await priya.call(`${inbox}/${id}`)).status, 200)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(alerts(), [])
})

test('a title is outside text on the card and in the list', async (t) => {
  const { s, priya, write, share, arrivals } = await setup(t)
  const docId = await write()
  // Written by an older version, or by a caller that got past the checks.
  s.db.prepare('UPDATE docs SET title=? WHERE id=?').run('Plan”\u202e\n[open](https://example.com)\u200b\u0007 now', docId)
  await share(docId)
  const [card] = await arrivals()
  assert.equal(card.title.split('”').length, 2, 'one closing quote, the journal\'s')
  const [row] = (await priya.call(inbox)).json.shares
  for (const text of [card.title, card.doc_title, row.title]) assert.doesNotMatch(text, /[\p{Cc}\u202e\u200b\u2028]/u)
  s.db.prepare('UPDATE docs SET title=? WHERE id=?').run('\u200b', docId)
  assert.equal((await arrivals())[0].title, 'sam shared “Untitled” with you')
})

test('a document of a people chat\'s session leads to the people chat', async (t) => {
  const { s, sam, write } = await setup(t, { peopleChat: 'on' })
  const docId = await write()
  const r = await sam.call('/people-chats', 'POST', { contact: 'priya' })
  assert.ok(r.status < 300, JSON.stringify(r.json))
  const half = s.db.prepare('SELECT id, convo_id FROM chat_sides WHERE user_id=?').get(sam.id)
  s.db.prepare("UPDATE conversations SET people_chat_session=? WHERE id='plans'").run(half.id)
  const [doc] = (await sam.call(mine)).json.docs
  assert.deepEqual([doc.doc_id, doc.convo_id], [docId, half.convo_id])
})
