import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { answerContact, getContactRaw, requestContact } from '../src/contacts.js'
import { openDb, pinDevicePrivate, setDeviceFeatures } from '../src/db.js'
import { readDocs } from '../src/docs.js'
import { snapshotPages } from '../src/federation-replica.js'
import { answerGrant, shareMission } from '../src/grants.js'
import { append, upsertConversation } from '../src/journal.js'
import { createMission } from '../src/missions.js'
import { claimApprove, createSpawnRequest, markStarted } from '../src/spawns.js'
import { makeWsClient, startTestServer } from './helpers.js'

const notFound = { status: 404, json: { error: 'not_found' } }
const draft = { title: 'Release notes', markdown: '# Draft\r\n\r\nChanges go here.', mutation_key: 'create' }

async function setup(t, options) {
  const s = await startTestServer(options)
  t.after(() => s.close())
  const owner = await createUser(s.db, 'alice', 'sample-password')
  const other = await createUser(s.db, 'bob', 'sample-password')
  const agent = createAgent(s.db, owner.id, 'box-a')
  const peer = createAgent(s.db, owner.id, 'box-b')
  const client = createClientDevice(s.db, owner.id, 'phone')
  const stranger = createClientDevice(s.db, other.id, 'phone')
  const chat = (id, fields = {}) => upsertConversation(s.db, {
    id, ownerUserId: owner.id, agentDeviceId: agent.deviceId, agentKind: 'claude', ...fields,
  })
  chat('chat-a')
  chat('chat-b', { agentDeviceId: peer.deviceId })
  const mission = (convoId = 'chat-a') => createMission(s.db, {
    userId: owner.id, deviceId: agent.deviceId, createdBy: 'user', convoId, title: 'Sample mission',
  }).mission
  const http = (path, method, body, who = client) => s.http(path, { method, token: who.token, body })
  const agentDocs = (convo = 'chat-a') => `/conversations/${convo}/docs`
  return { s, owner, other, agent, peer, client, stranger, chat, mission, http, agentDocs }
}

test('docs revisions, private conditional reads and retries', async (t) => {
  const { s, http, agent, client, agentDocs } = await setup(t)
  const create = await http(agentDocs(), 'POST', draft, agent)
  assert.equal(create.status, 201)
  const { doc } = create.json
  assert.match(doc.id, /^doc_/)
  assert.deepEqual(doc.home, { kind: 'chat', id: 'chat-a' })
  assert.equal(doc.version, 1)
  assert.equal(doc.bytes, Buffer.byteLength(draft.markdown.replaceAll('\r\n', '\n')))
  assert.deepEqual(await http(agentDocs(), 'POST', draft, agent), create)
  const path = `/docs/${doc.id}`
  const read = await fetch(s.base + path, { headers: { authorization: `Bearer ${client.token}` } })
  assert.match(read.headers.get('cache-control'), /private/)
  const etag = read.headers.get('etag')
  assert.ok(etag)
  assert.deepEqual(await read.json(), { ...doc, markdown: draft.markdown.replaceAll('\r\n', '\n') })
  assert.deepEqual(await s.http(path, { token: client.token, headers: { 'if-none-match': etag } }), { status: 304, json: null })
  assert.equal((await s.http(path, { token: client.token, headers: { 'if-none-match': `"sample", W/${etag}` } })).status, 304)
  assert.equal((await s.http(path, { token: client.token, headers: { 'if-none-match': '*' } })).status, 304)
  assert.equal((await s.http(path, { token: client.token, headers: { 'if-none-match': '"sample,*,tag"' } })).status, 200)
  assert.equal((await s.http(path, { token: client.token, headers: { 'if-none-match': `prefix${etag}` } })).status, 200)
  assert.equal((await s.http(path, { token: client.token, headers: { 'if-none-match': `"sample,tag", W/${etag}` } })).status, 304)
  assert.deepEqual(await http('/docs?convo=chat-a'), { status: 200, json: { docs: [doc] } })

  const target = `${agentDocs()}/${doc.id}`
  const edit = { base_version: 1, markdown: 'Updated notes.', mutation_key: 'edit' }
  const remove = { base_version: 1, mutation_key: 'delete' }
  const edited = await http(target, 'PUT', edit, agent)
  assert.equal(edited.status, 200)
  assert.equal(edited.json.doc.version, 2)
  assert.equal((await s.http(path, { token: client.token, headers: { 'if-none-match': etag } })).status, 200)
  assert.deepEqual(await http(path, 'DELETE', remove), {
    status: 409, json: { error: 'stale_version', current_version: 2 },
  })
  assert.deepEqual(await http(agentDocs(), 'POST', draft, agent), create)
  assert.deepEqual(await http(target, 'PUT', edit, agent), edited)
  assert.deepEqual(await http(target, 'PUT', { ...edit, markdown: 'Different notes.' }, agent), {
    status: 409, json: { error: 'mutation_key_reused' },
  })
  assert.deepEqual(await http(target, 'PUT', { ...edit, base_version: 2, mutation_key: 'noop' }, agent), edited)
  const current = { ...remove, base_version: 2 }
  assert.equal((await http(path, 'DELETE', current)).status, 204)
  assert.equal((await http(path, 'DELETE', current)).status, 204)
  assert.deepEqual(await s.http(path, { token: client.token, headers: { 'if-none-match': etag } }), notFound)
  assert.deepEqual(await http(agentDocs(), 'POST', draft, agent), notFound)
  assert.deepEqual(await http(target, 'PUT', edit, agent), notFound)
  assert.deepEqual((await http('/docs?convo=chat-a')).json, { docs: [] })
})

test('docs authority follows recorded device, eligible chats and the current mission', async (t) => {
  const { s, owner, other, agent, peer, client, stranger, chat, mission, http, agentDocs } = await setup(t)
  const m = mission()
  s.db.prepare('UPDATE conversations SET mission_id=? WHERE id=?').run(m.id, 'chat-b')
  const body = { ...draft, scope: 'mission' }
  const created = await http(agentDocs(), 'POST', body, agent)
  assert.equal(created.status, 201)
  const { doc } = created.json
  const path = `/docs/${doc.id}`
  assert.deepEqual(doc.home, { kind: 'mission', id: m.id })
  assert.deepEqual((await http(`/docs?mission=${m.id}`)).json, { docs: [doc] })
  assert.deepEqual((await http('/docs?convo=chat-a')).json, { docs: [doc] })
  assert.deepEqual((await http(agentDocs('chat-b'), 'GET', null, peer)).json, { docs: [doc] })
  for (const [url, method, input, who] of [
    [path, 'GET', null, stranger],
    [path, 'GET', null, agent],
    [path, 'DELETE', { base_version: 1, mutation_key: 'delete' }, stranger],
    [`/docs?mission=${m.id}`, 'GET', null, stranger],
    [agentDocs(), 'POST', body, client],
    [agentDocs(), 'POST', body, peer],
    [`${agentDocs()}/${doc.id}`, 'GET', null, peer],
  ]) assert.deepEqual(await http(url, method, input, who), notFound)

  pinDevicePrivate(s.db, agent.deviceId, true)
  assert.equal((await http(path)).status, 200)
  assert.deepEqual((await http(agentDocs('chat-b'), 'GET', null, peer)).json, { docs: [] })
  assert.deepEqual(await http(`${agentDocs('chat-b')}/${doc.id}`, 'GET', null, peer), notFound)
  pinDevicePrivate(s.db, agent.deviceId, false)

  s.db.prepare('UPDATE conversations SET mission_id=NULL WHERE id=?').run('chat-a')
  assert.deepEqual(await http(agentDocs(), 'POST', body, agent), notFound)
  const next = mission()
  assert.notEqual(next.id, m.id)
  assert.deepEqual(await http(agentDocs(), 'POST', body, agent), notFound)
  s.db.prepare("UPDATE missions SET state='closed' WHERE id=?").run(next.id)
  assert.deepEqual(await http(agentDocs(), 'POST', { ...body, mutation_key: 'closed' }, agent), notFound)

  chat('child', { parentConvoId: 'chat-a' })
  chat('chat-a:sub:sample')
  chat('control')
  chat('channel', { kind: 'channel' })
  chat('inbound')
  chat('unmanaged', { agentDeviceId: null })
  const freshRoom = '00000000-0000-4000-8000-000000000001'
  chat(freshRoom, { agentKind: null })
  chat('agent-room')
  chat('person-room')
  chat('federated-room')
  s.db.prepare(`INSERT INTO person_rooms(id,owner_user_id,owner_room_id,owner_device_id,guest_user_id,state,created_at,updated_at)
    VALUES('sample-room',?,'person-room',?,?,'left',0,0)`).run(owner.id, agent.deviceId, other.id)
  s.db.prepare(`INSERT INTO fed_rooms(id,user_id,role,contact_id,peer_host,peer_name,ref,room_id,state,created_at,updated_at)
    VALUES('sample-link',?,'owner','sample-contact','example.com','bob','sample-ref','federated-room','left',0,0)`).run(owner.id)
  s.db.prepare("UPDATE conversations SET system='inbound' WHERE id='inbound'").run()
  s.db.prepare('INSERT INTO user_settings(user_id,coordinator_convo_id,updated_at) VALUES(?,?,?)').run(owner.id, 'control', 0)
  s.db.prepare("INSERT INTO convo_agents(convo_id,agent_device_id,initiator_device_id,state,created_at) VALUES(?,?,?,'joined',0)")
    .run('agent-room', peer.deviceId, agent.deviceId)
  for (const id of ['child', 'chat-a:sub:sample', 'control', 'channel', 'inbound', 'agent-room', 'person-room', 'federated-room', freshRoom]) {
    assert.deepEqual(await http(agentDocs(id), 'POST', draft, agent), notFound, id)
    assert.deepEqual(await http(`/docs?convo=${id}`), { status: 200, json: { docs: [] } }, id)
  }
  assert.deepEqual(await http('/docs?convo=missing'), notFound)
  assert.deepEqual(await http(agentDocs('unmanaged'), 'POST', draft, agent), notFound)
  assert.deepEqual(await http(agentDocs('agent-room'), 'POST', draft, peer), notFound)
})

test('owners retain control of docs when a chat or mission changes eligibility', async (t) => {
  const { s, owner, other, agent, peer, stranger, chat, mission, http, agentDocs } = await setup(t)
  const m = mission()
  const created = await http(agentDocs(), 'POST', { ...draft, scope: 'mission' }, agent)
  assert.equal(created.status, 201)
  const missionDoc = created.json.doc
  s.db.prepare("UPDATE missions SET state='closed' WHERE id=?").run(m.id)
  assert.deepEqual(await http(agentDocs(), 'GET', null, agent), { status: 200, json: { docs: [] } })
  assert.deepEqual(await http(`/docs?mission=${m.id}`), { status: 200, json: { docs: [missionDoc] } })

  const remove = (doc) => ({ base_version: doc.version, mutation_key: `delete-${doc.id}` })
  const ownerRead = async (doc) => {
    const path = `/docs/${doc.id}`
    assert.deepEqual(await http(path), { status: 200, json: { ...doc, markdown: draft.markdown.replaceAll('\r\n', '\n') } })
    assert.deepEqual(await http(path, 'GET', null, stranger), notFound)
    assert.deepEqual(await http(path, 'DELETE', remove(doc), stranger), notFound)
  }
  const ownerDelete = async (doc) => {
    const path = `/docs/${doc.id}`
    assert.equal((await http(path, 'DELETE', remove(doc))).status, 204)
    assert.equal((await http(path, 'DELETE', remove(doc))).status, 204)
    assert.deepEqual(await http(path), notFound)
    assert.equal(s.db.prepare('SELECT count(*) FROM docs WHERE id=?').pluck().get(doc.id), 0)
  }
  await ownerRead(missionDoc)

  for (const [id, change] of [
    ['control', (id) => s.db.prepare('INSERT INTO user_settings(user_id,coordinator_convo_id,updated_at) VALUES(?,?,0)').run(owner.id, id)],
    ['person-room', (id) => s.db.prepare(`INSERT INTO person_rooms(id,owner_user_id,owner_room_id,owner_device_id,guest_user_id,state,created_at,updated_at)
      VALUES('sample-room',?,?,?,?,'left',0,0)`).run(owner.id, id, agent.deviceId, other.id)],
    ['child', (id) => s.db.prepare("UPDATE conversations SET parent_convo_id='chat-b' WHERE id=?").run(id)],
    ['shared', (id) => s.db.prepare(`INSERT INTO convo_agents(convo_id,agent_device_id,initiator_device_id,state,created_at)
      VALUES(?,?,?,'joined',0)`).run(id, peer.deviceId, agent.deviceId)],
    ['removed', (id) => s.db.prepare('DELETE FROM conversations WHERE id=?').run(id)],
  ]) {
    chat(id)
    const created = await http(agentDocs(id), 'POST', { ...draft, mutation_key: `create-${id}` }, agent)
    assert.equal(created.status, 201)
    const { doc } = created.json
    change(id)
    const list = `/docs?convo=${id}`
    assert.deepEqual(await http(list), { status: 200, json: { docs: [doc] } }, id)
    assert.deepEqual(await http(list, 'GET', null, stranger), notFound, id)
    await ownerRead(doc)
    assert.deepEqual(await http(agentDocs(id), 'GET', null, agent), notFound, id)
    assert.deepEqual(await http(agentDocs(id), 'POST', draft, agent), notFound, id)
    await ownerDelete(doc)
    assert.deepEqual(await http(list), id === 'removed' ? notFound : { status: 200, json: { docs: [] } }, id)
  }
  await ownerDelete(missionDoc)
  assert.deepEqual(await http(`/docs?mission=${m.id}`), { status: 200, json: { docs: [] } })
})

test('a detached spawn is a Docs chat for its managing agent and owner', async (t) => {
  const { s, owner, agent, peer, chat, http, agentDocs } = await setup(t)
  const spawn = (childConvoId, roomId = null) => {
    chat(childConvoId, { agentDeviceId: peer.deviceId })
    if (roomId) chat(roomId)
    createSpawnRequest(s.db, {
      id: childConvoId, userId: owner.id, fromDeviceId: agent.deviceId, fromConvoId: 'chat-a',
      targetDeviceId: peer.deviceId, workdir: '/tmp', task: 'Draft a note', link: roomId != null,
    })
    assert.equal(claimApprove(s.db, childConvoId), true)
    assert.equal(markStarted(s.db, childConvoId, { roomId, childConvoId }), true)
    assert.equal(s.db.prepare('SELECT parent_convo_id FROM conversations WHERE id=?').pluck().get(childConvoId), null)
  }
  spawn('detached-session')
  spawn('linked-session', 'spawn-channel')
  const path = agentDocs('detached-session')
  const empty = await http(path, 'GET', null, peer)
  const created = await http(path, 'POST', draft, peer)
  assert.deepEqual([empty.status, created.status], [200, 201])
  assert.deepEqual(empty.json, { docs: [] })
  const { doc } = created.json
  assert.deepEqual(await http(path, 'GET', null, peer), { status: 200, json: { docs: [doc] } })
  assert.deepEqual(await http(path, 'GET', null, agent), notFound)
  const agentPath = `${path}/${doc.id}`
  assert.equal((await http(agentPath, 'GET', null, peer)).status, 200)
  const edited = await http(agentPath, 'PUT', { base_version: 1, title: 'Revised', mutation_key: 'edit' }, peer)
  assert.equal(edited.status, 200)
  assert.deepEqual(await http('/docs?convo=detached-session'), { status: 200, json: { docs: [edited.json.doc] } })
  const docPath = `/docs/${doc.id}`
  assert.equal((await http(docPath)).status, 200)
  assert.equal((await http(docPath, 'DELETE', { base_version: 2, mutation_key: 'delete' })).status, 204)
  assert.deepEqual(await http(agentDocs('spawn-channel'), 'POST', draft, agent), notFound)
})

test('only capable owner clients receive docs invalidations', async (t) => {
  const { s, http, agent, client, stranger, agentDocs } = await setup(t)
  const connect = async (device, hello, docs = false) => {
    const ws = await makeWsClient(s.base, { token: device.token, cursor: null, hello })
    t.after(() => ws.close())
    const features = (await ws.waitFor((f) => f.op === 'hello_ok')).features
    assert.deepEqual(features, docs ? { integrations_v1: true, docs: true } : { integrations_v1: true })
    return ws
  }
  const capable = await connect(client, { features: ['docs'], sync: 'for_you' }, true)
  const old = await connect(client, {})
  const malformed = await connect(client, { features: ['docs', 1] })
  const oldBridge = await connect(agent, {})
  const bridge = await connect(agent, { features: ['docs'] }, true)
  const foreign = await connect(stranger, { features: ['docs'] }, true)
  const { doc } = (await http(agentDocs(), 'POST', draft, agent)).json
  const changed = { kind: 'docs', op: 'changed', doc_id: doc.id, version: 1, home: doc.home }
  assert.deepEqual(await capable.waitFor((f) => f.kind === 'docs'), changed)
  assert.equal((await http(agentDocs(), 'POST', draft, agent)).status, 201)
  assert.equal((await http(`${agentDocs()}/${doc.id}`, 'PUT', {
    base_version: 1, markdown: draft.markdown, mutation_key: 'noop',
  }, agent)).status, 200)
  assert.equal((await http(`/docs/${doc.id}`, 'DELETE', { base_version: 1, mutation_key: 'delete' })).status, 204)
  assert.deepEqual(await capable.waitFor((f) => f.kind === 'docs' && f.deleted), { ...changed, deleted: true })
  assert.equal(capable.frames.filter((f) => f.kind === 'docs').length, 2)
  for (const ws of [old, malformed, oldBridge, bridge, foreign]) assert.ok(ws.frames.every((f) => f.kind !== 'docs'))
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0)
})

test('a Docs client gets one refresh after a change commits during hello replay', async (t) => {
  const { s, owner, agent, client, http, agentDocs } = await setup(t)
  const connect = async (cursor, hello = {}) => {
    const ws = await makeWsClient(s.base, { token: client.token, cursor, hello })
    t.after(() => ws.close())
    return ws
  }
  const hello = { features: ['docs'] }
  const live = await connect(null, hello)
  await live.waitFor((f) => f.op === 'hello_ok', 5000)
  s.db.transaction(() => {
    for (let i = 0; i < 1000; i++) {
      append(s.db, { userId: owner.id, convoId: 'chat-a', sender: 'journal', type: 'text', payload: { body: `Event ${i}` } })
    }
  })()

  // Hold the replay at its first backpressure wait until the HTTP write commits.
  const bufferedAmount = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'bufferedAmount').get
  let paused = true
  t.mock.getter(WebSocket.prototype, 'bufferedAmount', function () {
    return paused ? Infinity : bufferedAmount.call(this)
  })
  const replay = await connect(0, hello)
  let doc
  try {
    await replay.waitFor((f) => f.kind === 'journal' && f.seq === 500, 5000)
    assert.equal(s.hub.connsOf(owner.id).length, 1)
    const created = await http(agentDocs(), 'POST', draft, agent)
    assert.equal(created.status, 201)
    doc = created.json.doc
    assert.deepEqual(await live.waitFor((f) => f.kind === 'docs', 5000), {
      kind: 'docs', op: 'changed', doc_id: doc.id, version: 1, home: doc.home,
    })
    assert.equal(s.hub.connsOf(owner.id).length, 1)
  } finally {
    paused = false
  }

  const legacy = await connect(0)
  for (const ws of [replay, legacy]) await ws.waitFor((f) => f.kind === 'pins', 5000)
  assert.equal(s.hub.connsOf(owner.id).length, 3)
  assert.equal(replay.journal().length, 1000)
  const docs = (ws) => ws.frames.filter((f) => f.kind === 'docs')
  assert.deepEqual(docs(replay), [{ kind: 'docs', op: 'refresh' }])
  assert.deepEqual(docs(legacy), [])
  assert.deepEqual(docs(live).map((f) => f.op), ['changed'])
  assert.deepEqual(await http('/docs?convo=chat-a'), { status: 200, json: { docs: [doc] } })
})

test('docs validation and caps refuse without consuming a mutation key', async (t) => {
  const { http, agent, agentDocs } = await setup(t)
  for (const body of [
    { ...draft, title: ' ' }, { ...draft, markdown: 4 }, { ...draft, markdown: '\0' },
    { ...draft, mutation_key: '' }, { ...draft, scope: 'project' }, { ...draft, home: 'chat-b' },
  ]) {
    const r = await http(agentDocs(), 'POST', body, agent)
    assert.equal(r.status, 400)
    assert.equal(typeof r.json.reason, 'string')
  }
  for (const [body, limit] of [
    [{ ...draft, title: '😀'.repeat(121) }, 120],
    [{ ...draft, markdown: '€'.repeat(16385) }, 48 * 1024],
  ]) {
    const r = await http(agentDocs(), 'POST', body, agent)
    assert.equal(r.status, 413)
    assert.equal(r.json.limit, limit)
  }
  assert.deepEqual((await http(agentDocs(), 'GET', null, agent)).json, { docs: [] })
  const body = { ...draft, title: '😀'.repeat(120), markdown: '# Notes\n\n<script>sample</script>\n\n![Sample](https://example.com/image.png)' }
  const first = await http(agentDocs(), 'POST', body, agent)
  assert.equal(first.status, 201)
  assert.equal((await http(`/docs/${first.json.doc.id}`)).json.markdown, body.markdown)
  for (let i = 1; i < 20; i++) {
    assert.equal((await http(agentDocs(), 'POST', { ...draft, mutation_key: `create-${i}` }, agent)).status, 201)
  }
  assert.deepEqual(await http(agentDocs(), 'POST', body, agent), first)
  const capped = await http(agentDocs(), 'POST', { ...draft, mutation_key: 'next' }, agent)
  assert.equal(capped.status, 413)
  assert.equal(capped.json.limit, 20)
  await http(`/docs/${first.json.doc.id}`, 'DELETE', { base_version: 1, mutation_key: 'delete' })
  assert.equal((await http(agentDocs(), 'POST', { ...draft, mutation_key: 'next' }, agent)).status, 201)
})

test('edit and delete serialize at the same base version', async (t) => {
  const { http, agent, agentDocs } = await setup(t)
  for (const deleteFirst of [true, false]) {
    const { doc } = (await http(agentDocs(), 'POST', { ...draft, mutation_key: `create-${deleteFirst}` }, agent)).json
    const edit = () => http(`${agentDocs()}/${doc.id}`, 'PUT', {
      base_version: 1, markdown: 'Edited draft', mutation_key: `edit-${deleteFirst}`,
    }, agent)
    const remove = () => http(`/docs/${doc.id}`, 'DELETE', { base_version: 1, mutation_key: `delete-${deleteFirst}` })
    const requests = deleteFirst ? [remove, edit] : [edit, remove]
    const results = await Promise.all(requests.map((send) => send()))
    const [edited, deleted] = deleteFirst ? results.reverse() : results
    assert.ok(
      (edited.status === 404 && deleted.status === 204) ||
      (edited.status === 200 && deleted.status === 409),
      JSON.stringify(results),
    )
  }
})

test('concurrent retries converge and competing edits advance only one version', async (t) => {
  const { s, http, agent, agentDocs } = await setup(t)
  const create = () => http(agentDocs(), 'POST', draft, agent)
  const [a, b] = await Promise.all([create(), create()])
  assert.equal(a.status, 201)
  assert.deepEqual(b, a)
  const { doc } = a.json
  const path = `${agentDocs()}/${doc.id}`
  const edit = (body) => http(path, 'PUT', body, agent)
  const revision = { base_version: 1, markdown: 'Version two', mutation_key: 'edit' }
  const edits = await Promise.all([edit(revision), edit(revision)])
  assert.deepEqual(edits.map((r) => r.status), [200, 200])
  assert.deepEqual(edits[0], edits[1])
  const competing = await Promise.all(['One', 'Two'].map((title) =>
    edit({ base_version: 2, title, mutation_key: title })))
  assert.deepEqual(competing.map((r) => r.status).sort(), [200, 409])
  assert.deepEqual(competing.find((r) => r.status === 409).json, { error: 'stale_version', current_version: 3 })
  assert.deepEqual(s.db.prepare('SELECT version FROM doc_versions WHERE doc_id=? ORDER BY version').pluck().all(doc.id), [1, 2])
})

test('raw body limit and nested values are refused before accepting a boundary-size document', async (t) => {
  const { s, http, agent, agentDocs } = await setup(t)
  const post = (body) => fetch(s.base + agentDocs(), {
    method: 'POST',
    headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/json' },
    body,
  })
  const nested = await post(`{"title":"Draft","mutation_key":"create","markdown":${'['.repeat(5000)}0${']'.repeat(5000)}}`)
  assert.equal(nested.status, 400)
  assert.equal((await nested.json()).error, 'invalid_document')
  const oversized = await post(JSON.stringify({ ...draft, markdown: '€'.repeat(340000) }))
  assert.equal(oversized.status, 413)
  assert.deepEqual(await oversized.json(), { error: 'request_too_large', limit: 1e6 })
  const accepted = await http(agentDocs(), 'POST', { ...draft, markdown: '€'.repeat(16 * 1024) }, agent)
  assert.equal(accepted.status, 201)
  assert.equal(accepted.json.doc.bytes, 48 * 1024)
})

test('a title-only edit preserves Markdown and a repeated title is a no-op', async (t) => {
  const { http, agent, agentDocs } = await setup(t)
  const { doc } = (await http(agentDocs(), 'POST', draft, agent)).json
  const path = `${agentDocs()}/${doc.id}`
  const rename = { base_version: 1, title: 'Revised title', mutation_key: 'rename' }
  const edited = await http(path, 'PUT', rename, agent)
  assert.equal(edited.status, 200)
  assert.equal(edited.json.doc.title, rename.title)
  assert.equal(edited.json.doc.version, 2)
  assert.equal(edited.json.doc.bytes, doc.bytes)
  assert.equal((await http(`/docs/${doc.id}`)).json.markdown, draft.markdown.replaceAll('\r\n', '\n'))
  assert.deepEqual(await http(path, 'PUT', rename, agent), edited)
  assert.deepEqual(await http(path, 'PUT', { ...rename, base_version: 2, mutation_key: 'same-title' }, agent), edited)
  assert.equal((await http(path, 'PUT', { base_version: 2, mutation_key: 'empty-edit' }, agent)).status, 400)
})

test('ordinary-agent list prepares a fixed number of SQL statements', async (t) => {
  const { s, owner, agent, http, agentDocs } = await setup(t)
  const who = { kind: 'agent', userId: owner.id, deviceId: agent.deviceId }
  const list = () => {
    let queries = 0
    const prepare = s.db.prepare
    s.db.prepare = function (...args) {
      queries++
      return prepare.apply(this, args)
    }
    try {
      const { body } = readDocs(s.db, who, { convoId: 'chat-a' })
      return { queries, docs: body.docs.length }
    } finally {
      s.db.prepare = prepare
    }
  }
  const empty = list()
  assert.equal(empty.docs, 0)
  for (let i = 0; i < 20; i++) {
    assert.equal((await http(agentDocs(), 'POST', { ...draft, mutation_key: `list-${i}` }, agent)).status, 201)
  }
  assert.deepEqual(list(), { queries: empty.queries, docs: 20 })
})

test('docs stay out of shared mission views, feeds, exports and search', async (t) => {
  const { s, owner, other, stranger, http, agentDocs, mission, agent } = await setup(t)
  const m = mission()
  requestContact(s.db, { userId: owner.id, peerName: other.name, by: 'user' })
  answerContact(s.db, { userId: other.id, contactId: getContactRaw(s.db, other.id, owner.name).id, decision: 'approve' })
  const { grant } = shareMission(s.db, {
    ownerUserId: owner.id, missionId: m.id, contact: other.name, level: 'read', by: 'user',
  })
  answerGrant(s.db, { userId: other.id, grantId: grant.id, decision: 'approve' })
  const share = await http('/session-shares', 'POST', { convo_id: 'chat-a', contact: other.name })
  assert.equal(share.status, 201)
  const views = () => Promise.all([
    http(`/missions/${m.id}`),
    http(`/missions/${m.id}`, 'GET', null, stranger),
    http(`/projects/${m.project_id}/feed?kind=milestones`),
    http('/snapshot'),
    http('/session-shares'),

    snapshotPages(s.db, grant, 'sample-snapshot'),
  ])
  const before = await views()
  for (const view of before.slice(0, 5)) assert.equal(view.status, 200)
  assert.ok(before[5]?.length)
  const words = 'velvet turnip'
  const created = await http(agentDocs(), 'POST', { ...draft, scope: 'mission', title: words, markdown: words }, agent)
  assert.equal(created.status, 201)
  assert.deepEqual(await views(), before)
  assert.deepEqual(await http(`/docs?mission=${m.id}`, 'GET', null, stranger), notFound)
  assert.deepEqual(await http(`/docs/${created.json.doc.id}`, 'GET', null, stranger), notFound)
  assert.deepEqual(await http('/docs?convo=chat-a', 'GET', null, stranger), notFound)
  assert.equal(s.db.prepare('SELECT count(*) FROM search_docs WHERE instr(body, ?) > 0').pluck().get(words), 0)
  const query = encodeURIComponent(words)
  const search = await http(`/search?q=${query}`)
  assert.equal(search.status, 200)
  assert.deepEqual(search.json.hits, [])
  const unified = await http(`/search/all?q=${query}`)
  assert.equal(unified.status, 200)
  assert.deepEqual(unified.json.results, [])
})

test('successful writes trim history by age, count and bytes, and delete clears it', async (t) => {
  const { s, http, agent, agentDocs } = await setup(t)
  const { doc } = (await http(agentDocs(), 'POST', draft, agent)).json
  const path = `${agentDocs()}/${doc.id}`
  const edit = (n, markdown) => http(path, 'PUT', { base_version: n, markdown, mutation_key: `edit-${n}` }, agent)
  const versions = () => s.db.prepare('SELECT version FROM doc_versions WHERE doc_id=? ORDER BY version').pluck().all(doc.id)
  s.db.prepare('UPDATE docs SET updated_at=0 WHERE id=?').run(doc.id)
  assert.equal((await edit(1, 'Revision 2')).status, 200)
  assert.deepEqual(versions(), [1], 'what was just replaced stays, however old it is')
  s.db.prepare('UPDATE docs SET updated_at=0 WHERE id=?').run(doc.id)
  assert.equal((await edit(2, 'Revision 3')).status, 200)
  assert.deepEqual(versions(), [2], 'the one replaced long ago goes')
  for (let n = 3; n <= 52; n++) assert.equal((await edit(n, `Revision ${n + 1}`)).status, 200)
  assert.equal(versions().length, 50)
  assert.equal(versions()[0], 3)
  for (let n = 53; n <= 76; n++) assert.equal((await edit(n, 'x'.repeat(48 * 1024 - 2) + n)).status, 200)
  assert.deepEqual(versions(), Array.from({ length: 21 }, (_, i) => 56 + i))
  assert.equal((await http(`/docs/${doc.id}`, 'DELETE', { base_version: 77, mutation_key: 'delete' })).status, 204)
  assert.deepEqual(versions(), [])
  assert.equal(s.db.prepare('SELECT count(summary) FROM doc_mutations WHERE doc_id=?').pluck().get(doc.id), 0)
})

test('owner-wide caps and the bounded retry window apply across homes and devices', async (t) => {
  const { s, owner, http, agent, peer, agentDocs } = await setup(t)
  const first = await http(agentDocs(), 'POST', draft, agent)
  assert.equal(first.status, 201)
  const another = await http(agentDocs('chat-b'), 'POST', draft, peer)
  assert.equal(another.status, 201, 'keys are scoped to a device')
  const seedDocs = s.db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<997)
    INSERT INTO docs(id, user_id, home_kind, home_id, origin_convo_id, title, markdown, bytes, version, updated_at, updated_convo_id, updated_device_id)
    SELECT 'sample-'||n, ?, 'chat', 'sample-chat-'||(n / 20), 'sample-chat-'||(n / 20), 'Sample', '', 0, 1, 0, 'sample-chat-'||(n / 20), ? FROM seq`)
  seedDocs.run(owner.id, agent.deviceId)
  assert.deepEqual(await http(agentDocs(), 'POST', draft, agent), first)
  assert.deepEqual(await http(agentDocs(), 'POST', { ...draft, mutation_key: 'new' }, agent), {
    status: 413, json: { error: 'owner_doc_limit', limit: 1000 },
  })
  s.db.prepare('DELETE FROM docs WHERE id=?').run('sample-0')
  const seedKeys = s.db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<5000)
    INSERT INTO doc_mutations(user_id, device_id, mutation_key, request_hash, doc_id, home_kind, home_id, status, created_at)
    SELECT ?, ?, 'sample-'||n, '', ?, 'chat', 'chat-a', 201, ? FROM seq`)
  seedKeys.run(owner.id, agent.deviceId, first.json.doc.id, Date.now() - 1000)
  s.db.prepare('UPDATE doc_mutations SET created_at=0 WHERE mutation_key=?').run(draft.mutation_key)
  assert.equal((await http(agentDocs(), 'POST', draft, agent)).status, 201, 'expired keys no longer match')
  assert.equal(s.db.prepare('SELECT count(*) FROM doc_mutations WHERE user_id=?').pluck().get(owner.id), 5000)
  assert.equal(s.db.prepare('SELECT count(*) FROM doc_mutations WHERE user_id=? AND created_at=0').pluck().get(owner.id), 0)
})

test('mission doc privacy follows the chat that authored the current revision', async (t) => {
  const { s, owner, agent, peer, chat, mission, http, agentDocs } = await setup(t)
  const m = mission()
  s.db.prepare('UPDATE conversations SET mission_id=? WHERE id=?').run(m.id, 'chat-b')
  const { doc } = (await http(agentDocs(), 'POST', { ...draft, scope: 'mission' }, agent)).json
  const edit = { base_version: 1, markdown: 'Reviewed release notes.', mutation_key: 'edit' }
  const peerPath = `${agentDocs('chat-b')}/${doc.id}`
  assert.equal((await http(peerPath, 'PUT', edit, peer)).status, 200)
  const privateAgent = createAgent(s.db, owner.id, 'box-c')
  pinDevicePrivate(s.db, privateAgent.deviceId, true)
  chat('chat-b', { agentDeviceId: privateAgent.deviceId })
  assert.deepEqual(await http(peerPath, 'PUT', edit, peer), notFound)
  assert.deepEqual(await http(`${agentDocs()}/${doc.id}`, 'GET', null, agent), notFound)
  assert.deepEqual((await http(agentDocs(), 'GET', null, agent)).json, { docs: [] })
  assert.deepEqual(await http(agentDocs(), 'POST', { ...draft, scope: 'mission' }, agent), notFound)
  assert.equal((await http(`/docs/${doc.id}`)).json.markdown, edit.markdown)
})

test('upgrading document history preserves authors and defaults existing revisions to owner text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'docs-upgrade-'))
  const path = join(dir, 'journal.db')
  let db = openDb(path)
  t.after(async () => {
    if (db.open) db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const alice = await createUser(db, 'alice', 'sample-password')
  for (const table of ['docs', 'doc_versions']) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN outside_text; ALTER TABLE ${table} DROP COLUMN updated_share_id`)
  }
  db.prepare(`INSERT INTO docs(id,user_id,home_kind,home_id,origin_convo_id,title,markdown,bytes,version,updated_at,
    updated_convo_id,updated_device_id,updated_by) VALUES('sample',?,'chat','chat-a','chat-a','Draft','New',3,2,2,'chat-a',0,'user')`)
    .run(alice.id)
  db.exec(`INSERT INTO doc_versions(doc_id,version,title,markdown,bytes,updated_at,updated_convo_id,updated_device_id,updated_by)
    VALUES('sample',1,'Draft','Old',3,1,'chat-a',0,'agent')`)
  db.close()
  db = openDb(path)
  assert.deepEqual(db.prepare('SELECT markdown,updated_by,updated_share_id,outside_text FROM docs').get(),
    { markdown: 'New', updated_by: 'user', updated_share_id: null, outside_text: 0 })
  assert.deepEqual(db.prepare('SELECT markdown,updated_by,updated_share_id,outside_text FROM doc_versions').get(),
    { markdown: 'Old', updated_by: 'agent', updated_share_id: null, outside_text: 0 })
})

test('version routes require both document switches and an owner client', async (t) => {
  for (const [docShare, docEdit] of [[true, false], [false, true], [true, true]]) {
    await t.test(`sharing ${docShare}, version routes ${docEdit}`, async (t) => {
      const { http, agent, agentDocs, stranger } = await setup(t, { docShare, docEdit })
      const { doc } = (await http(agentDocs(), 'POST', draft, agent)).json
      const path = `/docs/${doc.id}/versions`
      const restore = { base_version: 1, mutation_key: 'restore' }
      for (const who of [agent, stranger, ...(!docShare || !docEdit ? [undefined] : [])]) {
        assert.deepEqual(await http(path, 'GET', null, who), notFound)
        assert.deepEqual(await http(path + '/1', 'GET', null, who), notFound)
        assert.deepEqual(await http(path + '/1/restore', 'POST', restore, who), notFound)
      }
      if (docShare && docEdit) {
        for (const target of ['0', '01', '-1', '1e0', '%xx', '9007199254740992', '99']) {
          assert.deepEqual(await http(path + '/' + target), notFound)
        }
        assert.equal((await http(path)).status, 200)
      }
    })
  }
})

test('owner web edits are gated and use the document save contract', async (t) => {
  for (const [docShare, docEdit] of [[true, false], [false, true], [true, true]]) {
    await t.test(`sharing ${docShare}, editing ${docEdit}`, async (t) => {
      const { s, owner, client, agent, agentDocs, other, http } = await setup(t, { docShare, docEdit })
      const web = createClientDevice(s.db, owner.id, 'browser', 'web')
      const phone = createClientDevice(s.db, owner.id, 'phone', 'ios')
      const stranger = createClientDevice(s.db, other.id, 'browser', 'web')
      const { doc } = (await http(agentDocs(), 'POST', draft, agent)).json
      const path = `/docs/${doc.id}`
      const body = { base_version: 1, markdown: 'Updated\r\nnotes.', mutation_key: 'web-edit' }
      const put = (value, who = web) => http(path, 'PUT', value, who)
      for (const who of [agent, phone, stranger]) assert.deepEqual(await put(body, who), notFound)
      if (!docShare || !docEdit) {
        assert.deepEqual(await put(body), notFound)
        assert.equal((await http(path)).json.version, 1)
        return
      }

      for (const invalid of [{ ...body, markdown: undefined }, { ...body, title: ' ' }, { ...body, scope: 'chat' },
        { ...body, markdown: 'text\u0000' }, { ...body, base_version: 0 }, { ...body, mutation_key: '' }]) {
        assert.equal((await put(invalid)).json.error, 'invalid_document')
      }
      assert.deepEqual(await put({ ...body, markdown: 'é'.repeat(24 * 1024 + 1) }),
        { status: 413, json: { error: 'markdown_too_large', limit: 48 * 1024 } })
      const saved = await put(body)
      assert.equal(saved.status, 200)
      assert.deepEqual(saved.json.doc, { ...doc, version: 2, bytes: 14, updated_by: 'user',
        updated_at: saved.json.doc.updated_at })
      assert.deepEqual(await http(path), { status: 200, json: { ...saved.json.doc, markdown: 'Updated\nnotes.' } })
      assert.deepEqual(s.db.prepare('SELECT updated_device_id,updated_convo_id FROM docs WHERE id=?').get(doc.id),
        { updated_device_id: web.deviceId, updated_convo_id: 'chat-a' })
      assert.deepEqual(await put({ ...body, mutation_key: 'stale' }),
        { status: 409, json: { error: 'stale_version', current_version: 2 } })
      assert.deepEqual(await put({ ...body, markdown: 'Different text' }),
        { status: 409, json: { error: 'mutation_key_reused' } })
      assert.deepEqual(await put({ ...body, base_version: 2, mutation_key: 'same-text' }), saved)
      assert.equal((await put({ base_version: 2, markdown: '', mutation_key: 'clear' })).json.doc.version, 3)
      assert.deepEqual(await put(body), saved)
      assert.equal((await http(path)).json.markdown, '')
      // A browser that signed in before clients named their platform.
      assert.equal((await put({ base_version: 3, markdown: 'Older sign-in', mutation_key: 'unnamed' }, client)).json.doc.version, 4)
    })
  }
})

test('old bridges cannot access outside text with version routes switched off', async (t) => {
  const { s, http, agent, agentDocs } = await setup(t, { docShare: true, docEdit: false })
  const { doc } = (await http(agentDocs(), 'POST', draft, agent)).json
  const path = `${agentDocs()}/${doc.id}`
  const read = () => http(path, 'GET', null, agent)
  const list = () => http(agentDocs(), 'GET', null, agent)
  assert.equal((await read()).status, 200)
  s.db.prepare('UPDATE docs SET outside_text=1 WHERE id=?').run(doc.id)

  assert.deepEqual(await read(), notFound)
  assert.deepEqual(await list(), { status: 200, json: { docs: [], can_ask_share: true } })
  assert.deepEqual(await http(agentDocs(), 'POST', draft, agent), notFound)
  const edit = { base_version: 1, title: 'Revised', mutation_key: 'edit' }
  assert.deepEqual(await http(path, 'PUT', edit, agent), notFound)
  assert.equal((await http(`/docs/${doc.id}`)).json.outside_text, true)

  const ws = await makeWsClient(s.base, { token: agent.token, hello: { features: ['docs', 'docs_edit_v1'] } })
  t.after(() => ws.close())
  await ws.waitFor(f => f.op === 'hello_ok')
  assert.equal((await read()).json.outside_text, true)
  assert.equal((await list()).json.docs[0].outside_text, true)
  assert.equal((await http(path, 'PUT', edit, agent)).json.doc.outside_text, true)
  assert.equal((await read()).json.outside_text, true, 'owner edits preserve the marker')
  assert.equal(s.db.prepare('SELECT outside_text FROM doc_versions WHERE doc_id=? AND version=1').pluck().get(doc.id), 1)
  // Model a restored clean head after the bridge capability is withdrawn.
  s.db.prepare('UPDATE docs SET outside_text=0 WHERE id=?').run(doc.id)
  setDeviceFeatures(s.db, agent.deviceId, ['docs'])
  assert.equal((await read()).status, 200)
  assert.deepEqual(await http(path, 'PUT', edit, agent), notFound)
})
