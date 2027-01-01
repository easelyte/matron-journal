import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { answerContact, getContactRaw, requestContact } from '../src/contacts.js'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { DELETED_KEEP_MS, DELETED_MAX, sweepDeletedDocs } from '../src/docs-deleted-store.js'
import { setIntegrationsEnabled } from '../src/integration-api.js'
import { createIntegration, ADMIN_CLI } from '../src/integration-manage.js'
import { upsertConversation } from '../src/journal.js'
import { createMission } from '../src/missions.js'
import { createProject } from '../src/projects.js'
import { makeWsClient, startTestServer } from './helpers.js'

const absent = { status: 404, json: { error: 'not_found' } }
const DAY = 86400 * 1000
const key = () => randomUUID()

// Alice has a box and shares with bob.
async function setup(t, options = {}) {
  const s = await startTestServer({ docShare: true, docEdit: true, ...options })
  t.after(() => s.close())
  const person = async (name) => {
    const user = await createUser(s.db, name, 'sample-password')
    const device = createClientDevice(s.db, user.id, name + '-web', 'web')
    return { id: user.id, device, call: (path, method = 'GET', body = null, token = device.token) => s.http(path, { method, body, token }) }
  }
  const alice = await person('alice')
  const bob = await person('bob')
  requestContact(s.db, { userId: alice.id, peerName: 'bob', by: 'user' })
  answerContact(s.db, { userId: bob.id, contactId: getContactRaw(s.db, bob.id, 'alice').id, decision: 'approve' })
  const box = createAgent(s.db, alice.id, 'box-a')
  const chat = (id, fields = {}) => upsertConversation(s.db, { id, ownerUserId: alice.id, agentDeviceId: box.deviceId, agentKind: 'claude', title: 'Plans', ...fields })
  chat('plans')
  const asBox = (path, method, body, who = box) => alice.call(path, method, body, who.token)
  const write = async (fields = {}) => {
    const r = await asBox('/conversations/plans/docs', 'POST', { title: 'Launch plan', markdown: 'First', mutation_key: key(), ...fields })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json.doc
  }
  const edit = (id, version, markdown) => asBox(`/conversations/plans/docs/${id}`, 'PUT', { base_version: version, markdown, mutation_key: key() })
  const remove = (id, version = 1, mutation_key = key()) => alice.call(`/docs/${id}`, 'DELETE', { base_version: version, mutation_key })
  const gone = async (fields) => {
    const doc = await write(fields)
    assert.equal((await remove(doc.id)).status, 204)
    return doc
  }
  const list = async (who = alice) => (await who.call('/docs/deleted')).json.docs
  const restore = (id, mutation_key = key(), who = alice) => who.call(`/docs/deleted/${id}/restore`, 'POST', { mutation_key })
  const age = (id, ms) => s.db.prepare('UPDATE docs_deleted SET deleted_at=? WHERE id=?').run(Date.now() - ms, id)
  const mission = (fields = {}) => {
    const { mission: made } = createMission(s.db, { userId: alice.id, title: 'Open the shop', convoId: 'plans', deviceId: box.deviceId, createdBy: 'agent', attach: false, ...fields })
    s.db.prepare("UPDATE conversations SET mission_id=? WHERE id='plans'").run(made.id)
    return made
  }
  return { s, alice, bob, box, chat, asBox, write, edit, remove, gone, list, restore, age, mission }
}

test('a deleted document is listed and comes back with its versions, without its share and comments', async (t) => {
  const { s, alice, bob, write, edit, remove, list, restore } = await setup(t)
  const doc = await write()
  assert.equal((await edit(doc.id, 1, 'Second')).status, 200)
  const versions = (await alice.call(`/docs/${doc.id}/versions`)).json
  const before = (await alice.call(`/docs/${doc.id}`)).json
  const contact_id = getContactRaw(s.db, alice.id, 'bob').id
  const share = (await alice.call(`/docs/${doc.id}/share`, 'POST', { contact_id, base_version: 2, mutation_key: key(), role: 'edit' })).json.share_id
  const theirs = `/docs/shared-with-me/${share}`
  assert.equal((await bob.call(`${theirs}/threads`, 'POST', { share_id: share, mutation_key: key(), base_version: 2, text: 'Which one?',
    anchor: { quote: 'Second', occurrence: 1, occurrences: 1 } })).status, 201)
  assert.deepEqual((await alice.call(`/docs/${doc.id}/deletion`)).json, { google: 'none', people: [{ name: 'bob' }], comments: 1, open_suggestions: 0 })

  assert.equal((await remove(doc.id, 2)).status, 204)
  assert.deepEqual(await alice.call(`/docs/${doc.id}`), absent)
  assert.deepEqual(await alice.call(`/docs/${doc.id}/deletion`), absent)
  assert.deepEqual(await bob.call(theirs), absent)
  assert.deepEqual((await alice.call('/docs?scope=mine')).json.docs, [])
  const [row, ...rest] = await list()
  assert.ok(Math.abs(row.deleted_at - Date.now()) < 60_000)
  assert.deepEqual([row, rest], [{ id: doc.id, title: 'Launch plan', deleted_at: row.deleted_at, expires_at: row.deleted_at + 30 * DAY,
    updated_at: before.updated_at, home_kind: 'chat', home_id: 'plans', convo_id: 'plans', chat_title: 'Plans', mission: null, project: null }, []])

  const back = await restore(doc.id)
  const { markdown, ...summary } = before
  assert.deepEqual(back, { status: 200, json: { doc: summary } })
  assert.deepEqual((await alice.call(`/docs/${doc.id}`)).json, before)
  assert.deepEqual((await alice.call(`/docs/${doc.id}/versions`)).json, versions)
  assert.equal((await alice.call(`/docs/${doc.id}/versions/1`)).json.markdown, 'First')
  assert.deepEqual(await list(), [])
  assert.deepEqual(await bob.call(theirs), absent)
  const sharing = (await alice.call(`/docs/${doc.id}/sharing`)).json
  assert.deepEqual([sharing.share, sharing.threads, sharing.archives], [null, [], []])
  assert.deepEqual((await alice.call(`/docs/${doc.id}/deletion`)).json, { google: 'none', people: [], comments: 0, open_suggestions: 0 })
  assert.equal((await edit(doc.id, 2, 'Third')).json.doc.version, 3, 'its chat can change it again')
  assert.equal((await alice.call(`/docs/${doc.id}/share`, 'POST', { contact_id, base_version: 3, mutation_key: key() })).status, 201)
})

test('nothing is shown or restored after thirty days, and the periodic clean-up deletes it', async (t) => {
  const { s, alice, gone, list, restore, age } = await setup(t)
  const [old, kept] = [await gone(), await gone()]
  age(old.id, DELETED_KEEP_MS + 1)
  age(kept.id, DELETED_KEEP_MS - 60_000)
  assert.equal(DELETED_KEEP_MS, 30 * DAY)
  assert.deepEqual((await list()).map((row) => row.id), [kept.id])
  assert.deepEqual(await restore(old.id), absent)
  assert.deepEqual(sweepDeletedDocs(s.db), [alice.id])
  assert.deepEqual(s.db.prepare('SELECT id FROM docs_deleted').pluck().all(), [kept.id])
  assert.deepEqual(sweepDeletedDocs(s.db), [])
})

test('the server cleans up by itself and tells the app', async (t) => {
  const { s, alice, gone, age } = await setup(t, { retentionIntervalMs: 50 })
  const socket = await makeWsClient(s.base, { token: alice.device.token, hello: { features: ['docs_deleted_v1'] } })
  t.after(() => socket.close())
  await socket.waitFor((f) => f.op === 'hello_ok')
  const doc = await gone()
  const count = () => socket.frames.filter((f) => f.kind === 'docs_deleted').length
  await socket.waitFor(() => count() === 1)
  age(doc.id, DELETED_KEEP_MS + 1)
  await socket.waitFor(() => count() === 2)
  assert.equal(s.db.prepare('SELECT count(*) FROM docs_deleted').pluck().get(), 0)
})

test('an owner keeps the newest two hundred', async (t) => {
  const { s, alice, bob, gone, list } = await setup(t)
  const add = s.db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<200)
    INSERT INTO docs_deleted SELECT ?||n, ?, 'chat', '', '', 'Sample', '', 0, 1, 0, '', 0, 'user', NULL, 0, ?+n FROM seq`)
  add.run('a-', alice.id, Date.now() - 10_000)
  add.run('b-', bob.id, Date.now() - 20_000)
  s.db.exec("INSERT INTO docs_deleted_versions VALUES('a-1',1,'Sample','',0,0,'',0,'user',NULL,0)")
  const { id } = await gone()
  const ids = (await list()).map((row) => row.id)
  assert.deepEqual([ids.length, ids[0], ids[1], ids.at(-1)], [DELETED_MAX, id, 'a-200', 'a-2'])
  assert.equal(s.db.prepare('SELECT count(*) FROM docs_deleted_versions').pluck().get(), 0)
  assert.equal((await list(bob)).length, 200)
})

test('only the owner\'s apps see, restore or ask', async (t) => {
  const { s, alice, bob, box, write, gone, list, restore } = await setup(t)
  const live = await write()
  const doc = await gone()
  setIntegrationsEnabled(s.db, true)
  const { token } = createIntegration({ db: s.db }, alice.id, { slug: 'ci', display_name: 'CI' }, ADMIN_CLI)
  assert.ok(token)
  for (const who of [box.token, token]) {
    assert.equal((await alice.call('/docs/deleted', 'GET', null, who)).status, 404)
    assert.equal((await alice.call(`/docs/deleted/${doc.id}/restore`, 'POST', { mutation_key: key() }, who)).status, 404)
    assert.equal((await alice.call(`/docs/${live.id}/deletion`, 'GET', null, who)).status, 404)
  }
  assert.deepEqual(await list(bob), [])
  assert.deepEqual(await restore(doc.id, key(), bob), absent)
  assert.deepEqual(await bob.call(`/docs/${live.id}/deletion`), absent)
  assert.equal((await s.http('/docs/deleted')).status, 401)
  for (const [path, method] of [['/docs/deleted', 'POST'], ['/docs/deleted', 'PUT'], ['/docs/deleted', 'DELETE'],
    [`/docs/deleted/${doc.id}/restore`, 'GET'], [`/docs/${live.id}/deletion`, 'POST'], ['/docs/deleted/%xx/restore', 'POST']]) {
    assert.deepEqual(await alice.call(path, method, method === 'GET' ? null : { mutation_key: key(), base_version: 1 }), absent, path)
  }
  assert.equal((await list()).length, 1)
})

test('what a private box wrote, or a private chat started, stays hidden from other boxes after a restore', async (t) => {
  const { s, alice, box, chat, asBox, mission, write, remove, restore, list } = await setup(t)
  const other = createAgent(s.db, alice.id, 'box-b')
  const { id: missionId } = mission()
  chat('other', { agentDeviceId: other.deviceId })
  s.db.prepare("UPDATE conversations SET mission_id=? WHERE id='other'").run(missionId)
  const seen = async (id) => (await asBox(`/conversations/other/docs/${id}`, 'GET', null, other)).status
  // One begun in the private chat, one only changed there.
  const begun = await write({ scope: 'mission' })
  assert.equal((await asBox(`/conversations/other/docs/${begun.id}`, 'PUT', { base_version: 1, markdown: 'Theirs', mutation_key: key() }, other)).status, 200)
  const edited = (await asBox('/conversations/other/docs', 'POST', { title: 'Notes', markdown: 'One', scope: 'mission', mutation_key: key() }, other)).json.doc
  assert.equal((await asBox(`/conversations/plans/docs/${edited.id}`, 'PUT', { base_version: 1, markdown: 'Two', mutation_key: key() })).status, 200)
  assert.deepEqual([await seen(begun.id), await seen(edited.id)], [200, 200])
  assert.equal((await remove(begun.id, 2)).status, 204)
  assert.equal((await remove(edited.id, 2)).status, 204)
  // It turns private while they are in the list.
  s.db.prepare("UPDATE missions SET origin_device_id=?, origin_convo_id='other' WHERE id=?").run(other.deviceId, missionId)
  pinDevicePrivate(s.db, box.deviceId, true)
  assert.equal((await list()).length, 2, 'the owner still sees both')
  for (const id of [begun.id, edited.id]) {
    assert.equal((await restore(id)).status, 200)
    assert.equal(await seen(id), 404)
    assert.equal((await alice.call(`/docs/${id}`)).status, 200)
  }
  assert.deepEqual((await asBox('/conversations/other/docs', 'GET', null, other)).json.docs, [])
  pinDevicePrivate(s.db, box.deviceId, false)
  assert.deepEqual([await seen(begun.id), await seen(edited.id)], [200, 200])
})

test('a home that is gone or closed leaves the restored document without one', async (t) => {
  const { s, alice, asBox, mission, gone, list, restore } = await setup(t)
  const { id: closing } = mission()
  const inClosed = await gone({ scope: 'mission' })
  const { id: leaving } = mission({ title: 'Paint the wall' })
  const inGone = await gone({ scope: 'mission' })
  const { id: staying } = mission({ title: 'Plant the garden' })
  const inOpen = await gone({ scope: 'mission' })
  const inChat = await gone()
  s.db.prepare("UPDATE missions SET state='closed' WHERE id=?").run(closing)
  s.db.pragma('foreign_keys=OFF')
  s.db.prepare('DELETE FROM missions WHERE id=?').run(leaving)
  s.db.pragma('foreign_keys=ON')
  const home = async (id) => (await restore(id)).json.doc.home
  const none = { kind: 'none', id: '' }
  assert.deepEqual([await home(inClosed.id), await home(inGone.id), await home(inOpen.id)], [none, none, { kind: 'mission', id: staying }])
  assert.equal((await asBox(`/conversations/plans/docs/${inClosed.id}`)).status, 404)

  s.db.prepare("UPDATE conversations SET id='moved' WHERE id='plans'").run()
  const [row] = await list()
  assert.deepEqual([row.id, row.home_id, row.convo_id, row.chat_title], [inChat.id, 'plans', null, null])
  assert.deepEqual(await home(inChat.id), none)
  assert.equal((await alice.call(`/docs/${inChat.id}`)).json.markdown, 'First')
})

test('a closed mission from a private chat stays the home, so the document still can\'t be shared', async (t) => {
  const { s, alice, chat, mission, gone, restore } = await setup(t)
  const hidden = createAgent(s.db, alice.id, 'box-b')
  chat('hidden', { agentDeviceId: hidden.deviceId })
  const made = mission({ convoId: 'hidden', deviceId: hidden.deviceId })
  const doc = await gone({ scope: 'mission' })
  pinDevicePrivate(s.db, hidden.deviceId, true)
  s.db.prepare("UPDATE missions SET state='closed' WHERE id=?").run(made.id)
  assert.deepEqual((await restore(doc.id)).json.doc.home, { kind: 'mission', id: made.id })
  const share = () => alice.call(`/docs/${doc.id}/share`, 'POST', { contact_id: getContactRaw(s.db, alice.id, 'bob').id, base_version: 1, mutation_key: key() })
  assert.deepEqual(await share(), absent)
  pinDevicePrivate(s.db, hidden.deviceId, false)
  assert.equal((await share()).status, 201)
})

test('a restore into another home makes an earlier conditional read stale', async (t) => {
  const { s, alice, mission, write, remove, restore } = await setup(t)
  const { id: missionId } = mission()
  const { id } = await write({ scope: 'mission' })
  const read = (tag) => fetch(`${s.base}/docs/${id}`, { headers: { authorization: `Bearer ${alice.device.token}`, ...(tag ? { 'if-none-match': tag } : {}) } })
  const tag = (await read()).headers.get('etag')
  assert.equal((await read(tag)).status, 304)
  assert.equal((await remove(id)).status, 204)
  s.db.prepare("UPDATE missions SET state='closed' WHERE id=?").run(missionId)
  assert.equal((await restore(id)).status, 200)
  const after = await read(tag)
  assert.equal(after.status, 200)
  assert.deepEqual((await after.json()).home, { kind: 'none', id: '' })
  assert.equal((await read(after.headers.get('etag'))).status, 304)
})

test('full homes and a full account refuse a restore and keep the document', async (t) => {
  const { s, alice, write, gone, list, restore } = await setup(t)
  const doc = await gone()
  for (let n = 0; n < 20; n++) await write()
  const mutation = key()
  assert.deepEqual(await restore(doc.id, mutation), { status: 413, json: { error: 'home_doc_limit', limit: 20 } })
  s.db.prepare("UPDATE docs SET home_id='' WHERE id=(SELECT id FROM docs LIMIT 1)").run()
  s.db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<980)
    INSERT INTO docs(id,user_id,home_kind,home_id,origin_convo_id,title,markdown,bytes,version,updated_at,updated_convo_id,updated_device_id)
    SELECT 'sample-'||n, ?, 'chat', '', '', 'Sample', '', 0, 1, 0, '', 0 FROM seq`).run(alice.id)
  assert.deepEqual(await restore(doc.id, mutation), { status: 413, json: { error: 'owner_doc_limit', limit: 1000 } })
  assert.equal((await list()).length, 1)
  s.db.prepare("DELETE FROM docs WHERE id='sample-1'").run()
  assert.equal((await restore(doc.id, mutation)).status, 200)
})

test('a restore can be retried with its key, and keys from before the delete do nothing', async (t) => {
  const { alice, asBox, write, remove, list, restore } = await setup(t)
  const create = { title: 'Notes', markdown: 'First', mutation_key: 'create' }
  const { id } = await write(create)
  const edit = () => asBox(`/conversations/plans/docs/${id}`, 'PUT', { base_version: 1, markdown: 'Second', mutation_key: 'edit' })
  assert.equal((await edit()).status, 200)
  assert.equal((await remove(id, 2, 'delete')).status, 204)
  const back = await restore(id, 'restore')
  assert.equal(back.status, 200)
  assert.deepEqual(await restore(id, 'restore'), back)
  assert.deepEqual(await restore(id), absent)
  assert.deepEqual(await restore('doc_unknown', 'restore'), absent)
  assert.equal((await remove(id, 2, 'restore')).json.error, 'mutation_key_reused')
  assert.deepEqual(await asBox('/conversations/plans/docs', 'POST', create), absent)
  assert.deepEqual(await edit(), absent)
  assert.equal((await remove(id, 2, 'delete')).status, 204)
  assert.equal((await alice.call(`/docs/${id}`)).status, 200, 'a late repeat of the first delete takes nothing away')

  assert.equal((await remove(id, 2, 'again')).status, 204)
  assert.deepEqual(await restore(id, 'restore'), absent)
  assert.equal((await restore(id, 'again')).json.error, 'mutation_key_reused')
  for (const body of [{}, { mutation_key: '' }, { mutation_key: 'x', base_version: 2 }]) {
    assert.equal((await alice.call(`/docs/deleted/${id}/restore`, 'POST', body)).json.error, 'invalid_document')
  }
  assert.equal((await list()).length, 1)
  assert.equal((await restore(id)).status, 200)
})

test('a document people can open in Google Docs can\'t be deleted, and a restored one starts anew there', async (t) => {
  const { s, alice, write, remove, list, restore } = await setup(t)
  const { id } = await write()
  const file = (name, state, managed) => s.db.prepare(`INSERT INTO google_files(id,owner_id,doc_id,account_id,file_id,link,format,people_json,
    managed_permission_ids_json,sent_version,sent_at,checked_access_json,state,created_at) VALUES(?,?,?,'acc',?,'','doc','[]',?,1,1,'[]',?,1)`)
    .run(name, alice.id, id, name, managed, state)
  file('file-a', 'active', '["p1"]')
  s.db.prepare("INSERT INTO google_doc_state(owner_id,doc_id,current_file_id) VALUES(?,?,'file-a')").run(alice.id, id)
  const point = (name, kind, state) => s.db.prepare(`INSERT INTO google_feedback(id,google_file_id,kind,source_key,source_revision,author_label,text,
    occurred_at,first_seen_at,state,origin) VALUES(?,'file-a',?,?,'1','Bob','',1,1,?,'google')`).run(name, kind, name, state)
  point('s1', 'suggestion', 'new')
  point('s2', 'suggestion', 'seen')
  point('s3', 'suggestion', 'left')
  point('c1', 'comment', 'new')
  assert.deepEqual((await alice.call(`/docs/${id}/deletion`)).json, { google: 'shared', people: [], comments: 0, open_suggestions: 2 })
  assert.deepEqual(await remove(id), { status: 409, json: { error: 'stop_first' } })
  assert.deepEqual(await list(), [])

  // Nobody has access any more, but the file was never marked as stopped.
  s.db.prepare("UPDATE google_files SET managed_permission_ids_json='[]'").run()
  assert.equal((await alice.call(`/docs/${id}/deletion`)).json.google, 'none')
  assert.equal((await remove(id)).status, 204)
  assert.equal((await restore(id)).status, 200)
  assert.equal(s.db.prepare('SELECT count(*) FROM google_doc_state').pluck().get(), 0)
  assert.equal(s.db.prepare('SELECT state FROM google_files').pluck().get(), 'stopped')
  file('file-b', 'active', '["p1"]')

  // Access that turned up after the delete can still be stopped.
  s.db.prepare("UPDATE google_files SET managed_permission_ids_json='[]'").run()
  s.db.prepare("INSERT INTO google_doc_state(owner_id,doc_id,current_file_id) VALUES(?,?,'file-b')").run(alice.id, id)
  assert.equal((await remove(id)).status, 204)
  s.db.prepare("UPDATE google_files SET managed_permission_ids_json='[\"p1\"]' WHERE id='file-b'").run()
  assert.equal((await restore(id)).status, 200)
  assert.deepEqual(s.db.prepare('SELECT current_file_id, deleted_at FROM google_doc_state').get(), { current_file_id: 'file-b', deleted_at: null })
  assert.equal((await alice.call(`/docs/${id}/deletion`)).json.google, 'shared')
})

test('live frames go to the owner\'s apps that know the list', async (t) => {
  const { s, alice, bob, box, write, remove, restore } = await setup(t)
  const open = async (token, features) => {
    const socket = await makeWsClient(s.base, { token, hello: { features } })
    t.after(() => socket.close())
    return [socket, (await socket.waitFor((f) => f.op === 'hello_ok')).features]
  }
  const [app, has] = await open(alice.device.token, ['docs', 'docs_deleted_v1'])
  const [old, hasNot] = await open(alice.device.token, ['docs'])
  const [agent, agentHas] = await open(box.token, ['docs', 'docs_deleted_v1'])
  const [other] = await open(bob.device.token, ['docs', 'docs_deleted_v1'])
  assert.deepEqual([has.docs_deleted_v1, hasNot.docs_deleted_v1, agentHas.docs_deleted_v1], [true, undefined, undefined])
  const { id } = await write()
  assert.equal((await remove(id)).status, 204)
  assert.equal((await restore(id)).status, 200)
  const of = (socket) => socket.frames.filter((f) => f.kind === 'docs' || f.kind === 'docs_deleted')
  await app.waitFor(() => of(app).length === 5)
  await old.waitFor(() => of(old).length === 3)
  const change = { kind: 'docs', op: 'changed', doc_id: id, version: 1, home: { kind: 'chat', id: 'plans' } }
  const listed = { kind: 'docs_deleted', op: 'changed' }
  assert.deepEqual(of(app), [change, { ...change, deleted: true }, listed, change, listed])
  assert.deepEqual(of(old), [change, { ...change, deleted: true }, change])
  assert.deepEqual([of(agent), of(other)], [[], []])
})

test('both lists name the chat, the mission and the project', async (t) => {
  const { s, alice, bob, box, mission, write, remove, list } = await setup(t)
  const project = createProject(s.db, { userId: alice.id, title: 'Summer party', deviceId: box.deviceId, createdBy: 'user' }).project
  const made = mission({ projectId: project.id })
  const { id } = await write()
  const origin = { convo_id: 'plans', chat_title: 'Plans', mission: { num: made.num, title: 'Open the shop' }, project: { num: project.num, title: 'Summer party' } }
  const of = ({ convo_id, chat_title, mission: m, project: p }) => ({ convo_id, chat_title, mission: m, project: p })
  assert.deepEqual(of((await alice.call('/docs?scope=mine')).json.docs[0]), origin)
  const share = await alice.call(`/docs/${id}/share`, 'POST', { contact_id: getContactRaw(s.db, alice.id, 'bob').id, base_version: 1, mutation_key: key() })
  assert.equal(share.status, 201)
  assert.doesNotMatch(JSON.stringify((await bob.call('/docs/shared-with-me')).json), /Plans|Open the shop|Summer party/)
  assert.equal((await remove(id)).status, 204)
  assert.deepEqual(of((await list())[0]), origin)
})

test('the tables hold every part of a document and go with its owner', async (t) => {
  const { s, bob, alice, box, gone, write, edit, remove } = await setup(t)
  const columns = (table) => s.db.pragma(`table_info(${table})`).map(({ name }) => name).sort()
  const but = (names, ...out) => names.filter((name) => !out.includes(name))
  assert.deepEqual(but(columns('docs_deleted'), 'deleted_at'), but(columns('docs'), 'sitting', 'sitting_at', 'sitting_peak'))
  assert.deepEqual(columns('docs_deleted_versions'), columns('doc_versions'))

  await gone()
  const { id } = await write()
  await edit(id, 1, 'Second')
  await remove(id, 2)
  const count = (table) => s.db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()
  assert.deepEqual([count('docs_deleted'), count('docs_deleted_versions')], [2, 1])
  s.db.prepare('UPDATE docs_deleted SET user_id=? WHERE id<>?').run(bob.id, id)
  // There is no account removal in the journal. One done by hand needs no step for these.
  s.db.pragma('foreign_keys=OFF')
  for (const { name } of s.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
    for (const { table, from } of s.db.pragma(`foreign_key_list(${name})`)) {
      if (table === 'users' && name !== 'docs_deleted') s.db.prepare(`DELETE FROM "${name}" WHERE "${from}"=?`).run(alice.id)
    }
  }
  s.db.pragma('foreign_keys=ON')
  s.db.prepare('DELETE FROM users WHERE id=?').run(alice.id)
  assert.deepEqual([count('docs_deleted'), count('docs_deleted_versions')], [1, 0])
  assert.ok(box)
})

test('a database from before gets the tables and keeps its documents', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'docs-deleted-'))
  const path = join(dir, 'journal.db')
  let db = openDb(path)
  t.after(async () => {
    if (db.open) db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const alice = await createUser(db, 'alice', 'sample-password')
  db.exec('DROP TABLE docs_deleted_versions; DROP TABLE docs_deleted')
  db.prepare(`INSERT INTO docs(id,user_id,home_kind,home_id,origin_convo_id,title,markdown,bytes,version,updated_at,
    updated_convo_id,updated_device_id,updated_by) VALUES('sample',?,'chat','','','Draft','New',3,1,2,'',0,'user')`).run(alice.id)
  db.close()
  for (let n = 0; n < 2; n++) {
    db = openDb(path)
    assert.equal(db.prepare('SELECT markdown FROM docs').pluck().get(), 'New')
    assert.equal(db.prepare('SELECT count(*) FROM docs_deleted').pluck().get(), 0)
    db.close()
  }
  // What an older journal does to a document has no part in the new tables.
  db = openDb(path)
  db.prepare("DELETE FROM docs WHERE id='sample'").run()
  assert.equal(db.prepare('SELECT count(*) FROM docs_deleted').pluck().get(), 0)
})
