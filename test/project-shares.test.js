import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { insertBlob, openDb, pinDevicePrivate } from '../src/db.js'
import { makeRoomFederation } from '../src/federation-rooms.js'
import { addComment, listSharedItems } from '../src/items.js'
import { grantedMissionSql } from '../src/visibility.js'
import { upsertConversation } from '../src/journal.js'
import { createMission } from '../src/missions.js'
import { getPersonRoom, parkPersonRoom, shareSession } from '../src/person-rooms.js'
import { makeWsClient, startTestServer } from './helpers.js'

const post = (body) => ({ method: 'POST', body })
const patch = (body) => ({ method: 'PATCH', body })
const del = { method: 'DELETE' }
const approve = post({ decision: 'approve' })
const cards = (socket) => socket.journal().filter((f) => f.type === 'permission_request' && f.payload.kind === 'mission_share')

async function world(t, { enabled = true } = {}) {
  const prior = process.env.MATRON_PROJECT_SHARE
  if (enabled) process.env.MATRON_PROJECT_SHARE = '1'
  else delete process.env.MATRON_PROJECT_SHARE
  t.after(() => {
    if (prior === undefined) delete process.env.MATRON_PROJECT_SHARE
    else process.env.MATRON_PROJECT_SHARE = prior
  })
  const server = await startTestServer()
  const { db } = server
  t.after(() => server.close())
  const alice = await createUser(db, 'alice', 'sample-password')
  const bob = await createUser(db, 'bob', 'sample-password')
  const box = createAgent(db, alice.id, 'box-a')
  const spare = createAgent(db, alice.id, 'box-b')
  const bobBox = createAgent(db, bob.id, 'box-c')
  const alicePhone = createClientDevice(db, alice.id, 'phone')
  const bobPhone = createClientDevice(db, bob.id, 'phone')
  const as = ({ token }) => (url, opts) => server.http(url, { token, ...opts })
  const owner = as(alicePhone)
  const peer = as(bobPhone)
  const agent = as(box)
  const peerAgent = as(bobBox)
  const connect = async (device, hello) => {
    const socket = await makeWsClient(server.base, { token: device.token, cursor: null, hello })
    t.after(() => socket.close())
    return { socket, hello: await socket.waitFor((f) => f.op === 'hello_ok') }
  }
  const ownerLive = await connect(alicePhone)
  const peerLive = await connect(bobPhone)
  const chat = (id, device = box, user = alice) =>
    upsertConversation(db, { id, ownerUserId: user.id, title: `Chat title ${id}`, agentDeviceId: device.deviceId, agentKind: 'claude' })
  chat('work')
  chat('coord')
  chat('peer-work', bobBox, bob)
  assert.equal((await owner('/coordinator', { method: 'PUT', body: { convo_id: 'coord' } })).status, 200)
  const invited = await owner('/contacts', post({ user: 'bob' }))
  const [reciprocal] = (await peer('/contacts')).json.contacts
  assert.equal((await peer(`/contacts/${reciprocal.id}/answer`, approve)).status, 200)
  const project = async (title = 'Orchard') => {
    const r = await owner('/projects', post({ title, body: 'Owner project goal', status: 'Owner project status' }))
    assert.equal(r.status, 201)
    return r.json.project
  }
  const mission = async (p, { title = 'Plant trees', convo = 'work', attach = false } = {}) => {
    const r = await owner('/missions', post({ convo_id: convo, title, project: p.id, attach }))
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json.mission
  }
  const share = async (subject, level, kind = 'projects') => {
    const r = await owner(`/${kind}/${subject.id}/shares`, post({ contact: 'bob', level }))
    assert.equal(r.status, 201, JSON.stringify(r.json))
    const { id } = r.json.grant
    assert.equal((await peer(`/grants/${id}/answer`, approve)).status, 200)
    return id
  }
  const frame = (event, m) => peerLive.socket.waitFor((f) => f.kind === 'shared' && f.event === event && f.mission_id === m.id)
  return { server, db, alice, bob, box, spare, bobBox, owner, peer, agent, peerAgent, as, chat, connect, ownerLive, peerLive,
    contact: invited.json.contact.id, reciprocal: reciprocal.id, project, mission, share, frame }
}

async function taskAndFile(t, w, m, suffix, at = Date.now(), convo = 'work') {
  const file = await mkdtemp(join(tmpdir(), 'matron-share-'))
  t.after(() => rm(file, { recursive: true, force: true }))
  const path = join(file, 'picture.png')
  await writeFile(path, 'sample')
  const id = `blob-${suffix}`
  const r = await w.owner('/items', post({ convo_id: convo, kind: 'task', title: `Task ${suffix}` }))
  assert.equal(r.status, 201, JSON.stringify(r.json))
  const item = r.json.item
  assert.equal(item.mission_id, m.id)
  insertBlob(w.db, { id, ownerUserId: w.alice.id, contentType: 'image/png', size: 6, sha256: 'sample', diskPath: path })
  addComment(w.db, { userId: w.alice.id, itemId: item.id, author: 'user', deviceId: 0, body: 'Sample comment',
    attachments: [{ blob_ref: id, mime: 'image/png', name: `${suffix}.png`, size: 6 }], now: at })
  return { item, id }
}

async function access(w, mission, content, status, level) {
  const detail = await w.peer(`/missions/${mission.id}`)
  assert.equal(detail.status, status)
  assert.equal((await w.peerAgent(`/lookup?user=alice&num=${mission.num}`)).status, status)
  assert.equal((await w.peer('/missions?scope=shared')).json.missions.some((m) => m.id === mission.id), status === 200)
  if (content) {
    const task = await w.peer(`/items/${content.item.id}`)
    assert.equal(task.status, status)
    assert.equal((await w.peerAgent(`/lookup?user=alice&num=${content.item.num}`)).status, status)
    assert.equal((await w.peer(`/media/${content.id}`)).status, status)
    if (status === 200) assert.ok(task.json.comments.some((c) => c.body === 'Sample comment'))
  }
  if (level) assert.equal(detail.json.mission.access, level)
  return detail.json
}

for (const level of ['read', 'contribute']) {
  test(`J1.1–3 ${level}: live project membership, privacy, and closing`, async (t) => {
    const w = await world(t)
    const p = await w.project()
    const other = await w.project('Other')
    const m = await w.mission(other, { attach: true })
    const content = await taskAndFile(t, w, m, 'plant')
    const grant = await w.share(p, level)
    await access(w, m, content, 404)
    assert.equal((await w.owner(`/missions/${m.id}`, patch({ project: p.id }))).status, 200)
    assert.equal((await w.frame('mission_added', m)).grant_id, grant)
    assert.deepEqual((await access(w, m, content, 200, level)).mission.grant, { id: grant, level, subject_kind: 'project' })
    assert.deepEqual((await w.owner('/projects')).json.projects.find(({ id }) => id === p.id).shared_with, [{ name: 'bob', level, user_id: w.bob.id, contact_id: w.contact }])
    const expected = level === 'read' ? 403 : 201
    assert.equal((await w.peerAgent(`/items/${content.item.id}/comments`, post({ body: 'A reply', convo_id: 'peer-work' }))).status, expected)
    assert.equal((await w.peerAgent('/milestones', post({ mission: m.id, kind: 'progress', title: 'Progress', convo_id: 'peer-work' }))).status, expected)
    assert.equal((await w.peerAgent('/missions', post({ project: p.id, title: 'New work', convo_id: 'peer-work' }))).status, 404)
    assert.equal((await w.peer(`/missions/${m.id}`, patch({ title: 'Changed' }))).status, 403)
    assert.equal((await w.peer(`/missions/${m.id}`, patch({ status: 'Progress' }))).status, level === 'read' ? 403 : 200)
    assert.equal((await w.peerAgent('/items', post({ mission: m.id, kind: 'task', title: 'A new task', convo_id: 'peer-work' }))).status, expected)
    for (const [action, body] of [['close', { resolution: 'done' }], ['reopen', {}]]) {
      assert.equal((await w.peer(`/items/${content.item.id}/${action}`, post(body))).status, level === 'read' ? 403 : 200)
    }

    const later = await w.mission(p, { title: 'Later' })
    await w.frame('mission_added', later)
    await access(w, later, null, 200, level)
    assert.equal((await w.owner(`/missions/${m.id}`, patch({ project: other.id }))).status, 200)
    await w.frame('mission_removed', m)
    await access(w, m, content, 404)
    assert.equal((await w.owner(`/missions/${m.id}`, patch({ project: p.id }))).status, 200)

    const closed = await w.owner(`/missions/${later.id}/close`, post({ summary: 'Finished' }))
    assert.equal(closed.status, 200)
    assert.equal((await w.owner(`/projects/${p.id}/close`, post({ summary: 'Finished project' }))).status, 200)
    assert.equal((await access(w, later, null, 200, level)).mission.state, 'closed')
    assert.equal((await access(w, m, content, 200, level)).mission.state, 'open')

    assert.equal((await w.peer(`/grants/${grant}`, del)).status, 200)
    await access(w, m, content, 404)
    assert.equal((await w.peerAgent(`/items/${content.item.id}/comments`, post({ body: 'Late comment' }))).status, 404)
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM grants').get().n, 1)
  })
}

test('J1.2, 7: kept-out work, private boxes, health, due, project prose, chats and documents stay private', async (t) => {
  const w = await world(t)
  const p = await w.project()
  assert.equal((await w.owner(`/projects/${p.id}`, patch({ status: 'Owner project status' }))).status, 200)
  const visible = await w.mission(p, { attach: true })
  const publicFile = await taskAndFile(t, w, visible, 'public', 1000)
  assert.equal((await w.owner(`/missions/${visible.id}`, patch({ health: 'risk', due: '2027-01-01' }))).status, 200)
  const doc = await w.agent('/conversations/work/docs', post({ scope: 'mission', title: 'Hidden document', markdown: 'Hidden draft', mutation_key: 'create' }))
  assert.equal(doc.status, 201)
  w.chat('quiet', w.spare)
  const first = await w.connect(w.spare, { private: true })
  const privateMission = await w.mission(p, { convo: 'quiet', title: 'Hidden mission', attach: true })
  const privateFile = await taskAndFile(t, w, privateMission, 'private', 2000, 'quiet')
  const privateProject = (await w.as(w.spare)('/projects', post({ title: 'Hidden project', convo_id: 'quiet' }))).json.project
  const refused = await w.owner(`/projects/${privateProject.id}/shares`, post({ contact: 'bob', level: 'read' }))
  assert.equal(refused.json.blocked_by, 'private_mission')
  const gid = await w.share(p, 'read')
  await w.frame('mission_added', visible)
  assert.equal(w.peerLive.socket.frames.some((f) => f.mission_id === privateMission.id), false)
  assert.deepEqual((await w.owner(`/projects/${p.id}/shares`)).json.preview,
    { missions: 1, finished: 0, kept_out: 1, milestones: 0, items: 1, comments: 1, attachments: 1, tasks: 1, files: 1, can_share: true, blocked_owner_ids: [w.contact] })
  assert.equal('kept_out' in (await w.agent(`/projects/${p.id}/shares`)).json.preview, false)
  assert.equal((await w.peer(`/projects/${p.id}/shares`)).status, 404)
  const peerOffer = await w.peerLive.socket.waitFor((f) => f.payload?.grant_id === gid && f.type === 'permission_request')
  assert.equal(peerOffer.payload.preview.missions, 1)
  assert.equal('kept_out' in peerOffer.payload.preview, false)
  await access(w, privateMission, privateFile, 404)
  first.socket.close()
  const ordinary = await w.connect(w.spare, { private: false })
  await access(w, privateMission, privateFile, 404)
  assert.equal((await w.owner(`/projects/${privateProject.id}/shares`, post({ contact: 'bob', level: 'read' }))).json.blocked_by, 'private_mission')
  const detail = await access(w, visible, publicFile, 200, 'read')
  assert.deepEqual(detail.mission.owner_project.media.blob_id, publicFile.id)
  assert.deepEqual(detail.conversations, [])
  assert.equal('kept_out' in detail.mission, false)
  assert.equal('steps' in detail.mission, false)
  assert.equal(detail.mission.health, null)
  assert.equal(detail.mission.due, null)
  assert.doesNotMatch(JSON.stringify(detail), /Owner project|Hidden mission|Hidden document|Chat title/)
  assert.equal((await w.peer(`/projects/${p.id}`)).status, 404)
  assert.equal((await w.peer(`/docs/${doc.json.doc.id}`)).status, 404)
  assert.equal((await w.peer('/convo/work/messages')).status, 404)

  assert.equal((await w.agent(`/missions/${visible.id}`, patch({ kept_out: true }))).status, 200)
  await w.frame('mission_removed', visible)
  await access(w, visible, publicFile, 404)
  assert.equal((await w.agent(`/missions/${visible.id}`, patch({ kept_out: false }))).status, 403)
  assert.equal((await w.owner(`/missions/${visible.id}`, patch({ kept_out: false }))).status, 200)
  await access(w, visible, publicFile, 200)
  const later = await w.mission(p, { convo: 'quiet' })
  await w.frame('mission_added', later)
  ordinary.socket.close()
  const againPrivate = await w.connect(w.spare, { private: true })
  await w.frame('mission_removed', later)
  assert.equal((await w.owner(`/missions/${later.id}`, patch({ kept_out: false }))).json.blocked_by, 'private_mission')
  againPrivate.socket.close()
  await w.connect(w.spare, { private: false })
  await access(w, later, null, 404)
  await w.share(privateMission, 'read', 'missions')
  await access(w, privateMission, privateFile, 200, 'read')
})

test('J1.3, 4 and 8: overlap uses the highest level, each stop order preserves the other share, and rooms detach on access loss', async (t) => {
  const w = await world(t)
  const p = await w.project()
  const m = await w.mission(p)
  let single = await w.share(m, 'read', 'missions')
  let whole = await w.share(p, 'contribute')
  await access(w, m, null, 200, 'contribute')
  const duplicate = await w.agent(`/missions/${m.id}/shares`, post({ contact: 'bob', level: 'contribute', convo_id: 'work' }))
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.json.grant.id, whole)

  const other = await w.project('Other')
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ project: other.id }))).status, 200)
  assert.equal((await access(w, m, null, 200, 'read')).mission.owner_project.id, other.id)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ project: p.id }))).status, 200)
  await access(w, m, null, 200, 'contribute')

  w.chat('room')
  shareSession(w.db, { userId: w.bob.id, convoId: 'peer-work', contact: 'alice', by: 'user' })
  const room = parkPersonRoom(w.db, {
    ownerUserId: w.alice.id, roomId: 'room', ownerDeviceId: w.box.deviceId, ownerSender: 'agent:box-a',
    targetDeviceId: w.bobBox.deviceId, targetConvoId: 'peer-work', missionRef: m.id,
  })
  assert.equal(room.mission_id, m.id)
  assert.equal((await w.owner(`/projects/${p.id}/shares/${whole}`, del)).status, 200)
  await access(w, m, null, 200, 'read')
  assert.equal(getPersonRoom(w.db, room.id).mission_id, m.id)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ project: other.id }))).status, 200)
  await w.peerLive.socket.waitFor((f) => f.kind === 'shared' && f.event === 'mission_changed' && f.mission_id === m.id && f.what === 'mission')
  assert.equal((await access(w, m, null, 200, 'read')).mission.owner_project.id, other.id)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ project: p.id }))).status, 200)
  assert.equal((await w.owner(`/missions/${m.id}/shares/${single}`, del)).status, 200)
  await access(w, m, null, 404)
  assert.equal(w.db.prepare('SELECT mission_id FROM person_rooms WHERE id=?').get(room.id).mission_id, null)

  single = await w.share(m, 'contribute', 'missions')
  whole = await w.share(p, 'read')
  await access(w, m, null, 200, 'contribute')
  w.chat('second-room')
  const tied = parkPersonRoom(w.db, {
    ownerUserId: w.alice.id, roomId: 'second-room', ownerDeviceId: w.box.deviceId, ownerSender: 'agent:box-a',
    targetDeviceId: w.bobBox.deviceId, targetConvoId: 'peer-work', missionRef: m.id,
  })
  assert.equal((await w.owner(`/missions/${m.id}/shares/${single}`, del)).status, 200)
  await access(w, m, null, 200, 'read')
  assert.equal(getPersonRoom(w.db, tied.id).mission_id, m.id)
  assert.equal((await w.owner(`/projects/${p.id}/shares/${whole}`, del)).status, 200)
  assert.equal(w.db.prepare('SELECT mission_id FROM person_rooms WHERE id=?').get(tied.id).mission_id, null)
  await access(w, m, null, 404)
})

test('J1.3: merge away ends the share, merge in needs owner confirmation, and blocking ends access', async (t) => {
  const w = await world(t)
  const p = await w.project()
  const into = await w.project('Destination')
  const m = await w.mission(p, { attach: true })
  const content = await taskAndFile(t, w, m, 'tree')
  const gid = await w.share(p, 'contribute')
  assert.equal((await w.owner(`/projects/${p.id}/merge`, post({ into: into.id }))).status, 200)
  await w.frame('mission_removed', m)
  assert.equal((await w.owner(`/grants/${gid}`)).json.grant.state, 'revoked')
  await access(w, m, content, 404)
  assert.equal((await w.peerAgent('/items', post({ mission: m.id, kind: 'task', title: 'Late task', convo_id: 'peer-work' }))).status, 404)

  const toShare = await w.project('Shared destination')
  await w.share(toShare, 'contribute')
  for (const enabled of [true, false]) {
    if (!enabled) delete process.env.MATRON_PROJECT_SHARE
    for (const [call, body] of [[w.agent, { convo_id: 'coord', confirm_shared: true }], [w.owner, {}]]) {
      const refused = await call(`/projects/${into.id}/merge`, post({ into: toShare.id, ...body }))
      assert.equal(refused.status, 409)
      assert.equal(refused.json.blocked_by, 'shared_project')
    }
    assert.equal((await w.owner(`/missions/${m.id}`)).json.mission.project_id, into.id)
  }
  assert.equal((await w.owner(`/projects/${into.id}/merge`, post({ into: toShare.id, confirm_shared: true }))).status, 200)
  await access(w, m, content, 200, 'contribute')

  // End access after request authorization, inside the write transaction.
  const transaction = w.db.transaction.bind(w.db)
  w.db.transaction = (fn) => {
    w.db.transaction = transaction
    return transaction(() => {
      w.db.prepare('INSERT INTO project_share_exclusions VALUES (?)').run(m.id)
      return fn()
    })
  }
  assert.equal((await w.peerAgent(`/items/${content.item.id}/comments`, post({ body: 'Too late' }))).status, 404)
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM item_comments WHERE body='Too late'").get().n, 0)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ kept_out: false }))).status, 200)
  assert.equal((await w.owner(`/contacts/${w.contact}/block`, post({}))).status, 200)
  await access(w, m, content, 404)
})

test('J1.6: one card each over 30 missions, even when trusted, and the old app can answer it', async (t) => {
  const w = await world(t)
  const p = await w.project()
  assert.equal(w.ownerLive.hello.features.project_share_v1, true)
  const trust = makeRoomFederation({ db: w.db, federation: { host: 'example.com' } })
  let trustChecks = 0
  t.mock.method(trust, 'trustedPerson', () => { trustChecks += 1; return true })
  const ask = await w.agent(`/projects/${p.id}/shares`, post({ contact: 'bob', level: 'contribute', convo_id: 'work' }))
  assert.equal(ask.status, 202)
  const gid = ask.json.grant.id
  await w.ownerLive.socket.waitFor((f) => f.type === 'permission_request' && f.payload.grant_id === gid)
  assert.equal(trustChecks, 0)
  assert.equal((await w.agent(`/grants/${gid}/answer`, approve)).status, 403)
  const [own] = (await w.owner('/items?label=consent&state=open')).json.items
  assert.equal((await w.owner(`/items/${own.id}/comments`, post({ action: 'Approve' }))).status, 200)
  const card = await w.peerLive.socket.waitFor((f) => f.type === 'permission_request' && f.payload.grant_id === gid)
  assert.equal(card.payload.kind, 'mission_share')
  assert.equal(card.payload.subject.kind, 'project')
  assert.equal(card.payload.mission.title, 'Whole project: Orchard, now and later')
  assert.equal((await w.peerAgent(`/grants/${gid}/answer`, approve)).status, 403)
  const [incoming] = (await w.peer('/items?label=consent&state=open')).json.items
  assert.equal((await w.peer(`/items/${incoming.id}/comments`, post({ action: 'Accept' }))).status, 200)
  let last
  for (let i = 1; i <= 30; i++) last = await w.mission(p, { title: `Mission ${i}` })
  await w.frame('mission_added', last)
  assert.equal(cards(w.ownerLive.socket).length, 1)
  assert.equal(cards(w.peerLive.socket).length, 1)
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM grants').get().n, 1)
  assert.equal((await w.peer('/missions?scope=shared')).json.missions.length, 30)
})

test('feature off hides discovery, blocks new access, and leaves app stop, leave and lowering available', async (t) => {
  const w = await world(t, { enabled: false })
  const p = await w.project()
  assert.equal(w.ownerLive.hello.features?.project_share_v1, undefined)
  const path = `/projects/${p.id}/shares`
  assert.equal((await w.owner(path, post({ contact: 'bob', level: 'read' }))).json.blocked_by, 'level_unavailable')
  assert.equal((await w.owner(path)).json.preview, undefined)
  assert.equal((await w.owner('/projects')).json.projects[0].shared_with, undefined)
  process.env.MATRON_PROJECT_SHARE = '1'
  const m = await w.mission(p)
  const gid = await w.share(p, 'read')
  const row = `${path}/${gid}`
  const raising = await w.owner(row, patch({ level: 'contribute' }))
  assert.equal(raising.status, 201)
  await access(w, m, null, 200, 'read')
  assert.equal((await w.peer(`/grants/${gid}/answer`, approve)).status, 200)
  for (const [call, url, opts] of [
    [w.agent, row, patch({ level: 'read' })], [w.agent, row, del], [w.agent, `/grants/${gid}`, del],
    [w.peerAgent, `/grants/${gid}`, del],
  ]) assert.equal((await call(url, opts)).status, 403)
  assert.equal((await w.peer(row, del)).status, 404)
  const other = await w.project('Other')
  const otherMission = await w.mission(other)
  const left = await w.share(other, 'read')
  const pending = await w.project('Pending')
  const offer = await w.owner(`/projects/${pending.id}/shares`, post({ contact: 'bob', level: 'read' }))
  assert.equal(offer.status, 201)
  delete process.env.MATRON_PROJECT_SHARE
  await access(w, otherMission, null, 200, 'read')
  await access(w, m, null, 200, 'contribute')
  assert.equal((await w.peer(`/grants/${offer.json.grant.id}/answer`, approve)).json.blocked_by, 'level_unavailable')
  assert.equal((await w.peer(`/grants/${offer.json.grant.id}/answer`, post({ decision: 'decline' }))).status, 200)
  assert.equal((await w.owner(row, patch({ level: 'read' }))).status, 200)
  await access(w, m, null, 200, 'read')
  assert.deepEqual((await w.owner('/projects')).json.projects.find(({ id }) => id === p.id).shared_with, [{ name: 'bob', level: 'read', user_id: w.bob.id, contact_id: w.contact }])
  assert.deepEqual((await w.owner(`/projects/${p.id}`)).json.project.shared_with, [{ name: 'bob', level: 'read', user_id: w.bob.id, contact_id: w.contact }])
  assert.equal((await w.agent(`/missions/${m.id}`, patch({ kept_out: true }))).status, 200)
  assert.equal((await w.owner(`/missions/${m.id}`)).json.mission.kept_out, true)
  await access(w, m, null, 404)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ kept_out: false }))).json.mission.kept_out, false)
  await access(w, m, null, 200, 'read')
  assert.equal((await w.owner(row, patch({ level: 'contribute' }))).json.blocked_by, 'level_unavailable')
  assert.equal((await w.owner(row, del)).status, 200)
  assert.equal((await w.peer(`/grants/${left}`, del)).status, 200)
  await access(w, m, null, 404)
  await access(w, otherMission, null, 404)
})

test('handing a shared project to a third contact leaves the original shared and gives the former owner access to the copies', async (t) => {
  const w = await world(t)
  const p = await w.project()
  const original = await w.mission(p)
  await w.share(p, 'read')
  const path = `/projects/${p.id}/shares`
  assert.equal((await w.owner(path, post({ contact: 'bob', level: 'owner', brief: 'Next season' }))).json.blocked_by, 'shared_project')

  const carol = await createUser(w.db, 'carol', 'sample-password')
  const recipient = w.as(createClientDevice(w.db, carol.id, 'phone'))
  assert.equal((await w.owner('/contacts', post({ user: 'carol' }))).status, 201)
  const [reciprocal] = (await recipient('/contacts')).json.contacts
  assert.equal((await recipient(`/contacts/${reciprocal.id}/answer`, approve)).status, 200)
  const offer = await w.owner(path, post({ contact: 'carol', level: 'owner', brief: 'Next season' }))
  assert.equal(offer.status, 201)
  const accepted = await recipient(`/grants/${offer.json.grant.id}/answer`, approve)
  assert.equal(accepted.status, 200)
  assert.equal((await access(w, original, null, 200, 'read')).mission.state, 'closed')
  const copy = await recipient(`/projects/${accepted.json.grant.copy_id}`)
  assert.equal(copy.status, 200)
  const [mission] = copy.json.missions
  assert.equal((await w.peer(`/missions/${mission.id}`)).status, 404)
  const formerOwner = await w.owner(`/missions/${mission.id}`)
  assert.equal(formerOwner.json.mission.grant.subject_kind, 'mission')
})

test('migration backfills private origin for missions and projects created by an older journal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'matron-share-migration-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'journal.db')
  const legacy = openDb(file)
  let mission
  let ordinary
  let box
  try {
    const owner = await createUser(legacy, 'alice', 'sample-password')
    box = createAgent(legacy, owner.id, 'box-a')
    upsertConversation(legacy, { id: 'legacy', ownerUserId: owner.id, agentDeviceId: box.deviceId })
    mission = createMission(legacy, { userId: owner.id, deviceId: box.deviceId, createdBy: 'agent', convoId: 'legacy', title: 'Legacy mission' }).mission
    const other = createAgent(legacy, owner.id, 'box-b')
    upsertConversation(legacy, { id: 'ordinary', ownerUserId: owner.id, agentDeviceId: other.deviceId })
    ordinary = createMission(legacy, { userId: owner.id, deviceId: other.deviceId, createdBy: 'agent', convoId: 'ordinary', title: 'Ordinary mission' }).mission
    legacy.exec(`DROP TRIGGER missions_keep_out_private;
      DROP TRIGGER devices_keep_out_missions;
      DROP TRIGGER projects_keep_private_origin;
      DROP TRIGGER conversations_keep_out_missions;
      DROP TABLE project_share_exclusions;
      DROP TABLE project_share_private_origins;`)
    pinDevicePrivate(legacy, box.deviceId, true)
  } finally {
    legacy.close()
  }
  const upgraded = openDb(file)
  try {
    pinDevicePrivate(upgraded, box.deviceId, false)
    for (const [row, keptOut] of [[mission, true], [ordinary, false]]) {
      assert.equal(Boolean(upgraded.prepare('SELECT 1 FROM project_share_exclusions WHERE mission_id=?').get(row.id)), keptOut)
      assert.equal(Boolean(upgraded.prepare('SELECT 1 FROM project_share_private_origins WHERE project_id=?').get(row.project_id)), keptOut)
    }
  } finally {
    upgraded.close()
  }
})

test('J1.8: list 100 shared missions among 5,000 within the journal budget', async (t) => {
  const w = await world(t)
  const p = await w.project()
  const other = await w.project('Other')
  w.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 5000)
    INSERT INTO missions(id, user_id, num, state, title, body, origin_convo_id, origin_device_id, created_by, created_at, updated_at, project_id)
    SELECT 'ms_fixture_' || i, @owner, 1000+i, 'open', 'Mission ' || i, CASE WHEN i <= 100 THEN @body ELSE '' END, 'work', @device, 'user', i, i,
        CASE WHEN i <= 100 THEN @shared ELSE @other END FROM n`)
    .run({ owner: w.alice.id, body: 'A sample journal description. '.repeat(1000), device: w.box.deviceId, shared: p.id, other: other.id })
  await w.share(p, 'read')
  const before = performance.now()
  const result = await w.peer('/missions?scope=shared')
  const ms = performance.now() - before
  const bytes = Buffer.byteLength(JSON.stringify(result.json))
  assert.equal(result.status, 200)
  assert.equal(result.json.missions.length, 100)
  assert.equal(result.json.missions[0].body, '')
  assert.match((await w.peer(`/missions/${result.json.missions[0].id}`)).json.mission.body, /^A sample journal description/)
  assert.ok(bytes < 500_000, `${bytes} bytes`)
  assert.ok(ms < 300, `${ms.toFixed(1)} ms`)
  t.diagnostic(`${ms.toFixed(1)} ms, ${bytes} bytes`)
})

test('private conversation takeover removes a mission and keeps it out after a public hello', async (t) => {
  const w = await world(t)
  const p = await w.project()
  w.chat('planting')
  const m = await w.mission(p, { convo: 'planting' })
  const grant = await w.share(p, 'read')
  await access(w, m, null, 200, 'read')
  const { socket } = await w.connect(w.spare, { private: true })
  socket.send({ op: 'convo_upsert', convo_id: 'planting', session_state: 'running' })
  assert.equal((await w.frame('mission_removed', m)).grant_id, grant)
  await access(w, m, null, 404)
  assert.equal((await w.owner(`/missions/${m.id}`)).json.mission.kept_out, true)
  socket.close()
  await w.connect(w.spare, { private: false })
  await access(w, m, null, 404)

  // The persistence rule also applies to upserts outside the socket handler.
  w.chat('harvest')
  const direct = await w.mission(p, { convo: 'harvest' })
  pinDevicePrivate(w.db, w.spare.deviceId, true)
  w.chat('harvest', w.spare)
  pinDevicePrivate(w.db, w.spare.deviceId, false)
  await access(w, direct, null, 404)
})

for (const kind of ['projects', 'missions']) {
  test(`a waiting transcript read loses access when its ${kind} share ends`, async (t) => {
    const w = await world(t)
    const p = await w.project()
    const m = await w.mission(p, { attach: true })
    const { id } = await taskAndFile(t, w, m, 'transcript')
    const subject = kind === 'projects' ? p : m
    const grant = await w.share(subject, 'read', kind)
    const entered = Promise.withResolvers()
    const transcript = Promise.withResolvers()
    t.mock.method(w.server.blobTranscripts, 'wait', () => {
      entered.resolve()
      return transcript.promise
    })
    const path = `/media/${id}/transcript?wait=30`
    const held = w.peer(path)
    try {
      await Promise.race([entered.promise, held.then(() => assert.fail('transcript read returned without waiting'))])
      assert.equal((await w.owner(`/${kind}/${subject.id}/shares/${grant}`, del)).status, 200)
      assert.equal((await w.peer(path)).status, 404)
    } finally {
      transcript.resolve({ status: 'done', transcript: 'Sample words' })
    }
    assert.deepEqual(await held, { status: 404, json: { error: 'not_found' } })
  })
}

test('merging into a project with an unanswered offer requires owner confirmation', async (t) => {
  const w = await world(t)
  for (const awaitingOwner of [true, false]) {
    const p = await w.project('Destination')
    const source = await w.project('Source')
    const m = await w.mission(source)
    const path = `/projects/${source.id}/merge`
    const offer = await (awaitingOwner ? w.agent : w.owner)(`/projects/${p.id}/shares`, post({ contact: 'bob', level: 'read', convo_id: 'work' }))
    assert.equal(offer.status, awaitingOwner ? 202 : 201)
    assert.equal((await w.owner(path, post({ into: p.id }))).json.blocked_by, 'shared_project')
    assert.equal((await w.agent(path, post({ into: p.id, convo_id: 'coord', confirm_shared: true }))).json.blocked_by, 'shared_project')
    assert.equal((await w.owner(path, post({ into: p.id, confirm_shared: true }))).status, 200)
    await access(w, m, null, 404)
    const answer = `/grants/${offer.json.grant.id}/answer`
    if (awaitingOwner) assert.equal((await w.owner(answer, approve)).status, 200)
    assert.equal((await w.peer(answer, approve)).status, 200)
    await access(w, m, null, 200, 'read')
  }
})

test('an owner can offer an individual share for a mission covered by a project grant', async (t) => {
  const w = await world(t)
  const p = await w.project()
  const m = await w.mission(p)
  const whole = await w.share(p, 'contribute')
  const solo = await w.share(m, 'read', 'missions')
  assert.notEqual(solo, whole)
  assert.equal((await w.owner(`/projects/${p.id}/shares/${whole}`, del)).status, 200)
  const detail = await access(w, m, null, 200, 'read')
  assert.equal(detail.mission.grant.id, solo)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ kept_out: true }))).status, 200)
  assert.equal('kept_out' in (await access(w, m, null, 200, 'read')).mission, false)
  assert.equal('share_origin_private' in (await w.owner(`/projects/${p.id}`)).json.project, false)
})

test('project hand-over refuses kept-out open missions and gives the count to the owner app', async (t) => {
  const w = await world(t)
  const p = await w.project()
  const m = await w.mission(p)
  const closed = await w.mission(p, { title: 'Finished' })
  const path = `/projects/${p.id}/shares`
  const offer = post({ contact: 'bob', level: 'owner', brief: 'Next season', convo_id: 'work' })
  assert.equal((await w.owner(`/missions/${closed.id}/close`, post({ summary: 'Finished' }))).status, 200)
  assert.equal((await w.owner(`/missions/${closed.id}`, patch({ kept_out: true }))).status, 200)
  const waiting = await w.agent(path, offer)
  assert.equal(waiting.status, 202)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ kept_out: true }))).status, 200)
  const conflict = { status: 409, json: { error: 'conflict', blocked_by: 'kept_out_missions', kept_out: 1 } }
  assert.deepEqual(await w.owner(`/grants/${waiting.json.grant.id}/answer`, approve), conflict)
  assert.deepEqual(await w.owner(path, offer), conflict)
  assert.equal((await w.agent(path, offer)).json.kept_out, undefined)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ kept_out: false }))).status, 200)
  const sent = await w.owner(path, offer)
  assert.equal(sent.status, 201)
  assert.equal((await w.owner(`/missions/${m.id}`, patch({ kept_out: true }))).status, 200)
  assert.deepEqual(await w.peer(`/grants/${sent.json.grant.id}/answer`, approve),
    { status: 409, json: { error: 'conflict', blocked_by: 'handover_changed' } })
  assert.equal((await w.owner(`/missions/${m.id}`)).json.mission.state, 'open')
})

test('single shares use subject indexes for a large task list and a pinned hello stays fast', async (t) => {
  const w = await world(t, { enabled: false })
  const p = await w.project()
  w.chat('bulk', w.spare)
  w.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 5000)
    INSERT INTO missions(id, user_id, num, state, title, body, origin_convo_id, origin_device_id, created_by, created_at, updated_at, project_id)
    SELECT 'ms_bulk_' || i, @owner, 100000+i, 'open', 'Mission', '', 'bulk', @device, 'user', i, i, @project FROM n`)
    .run({ owner: w.alice.id, device: w.spare.deviceId, project: p.id })
  w.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 40000)
    INSERT INTO items(id, user_id, num, kind, state, awaiting, rank, title, body, origin_convo_id, origin_device_id, created_by, created_at, updated_at, mission_id)
    SELECT 'it_bulk_' || i, @owner, 200000+i, 'task', 'open', 'agent', i, 'Task', '', 'bulk', @device, 'user', i, i, 'ms_bulk_' || (1 + (i-1)%5000) FROM n`)
    .run({ owner: w.alice.id, device: w.spare.deviceId })
  w.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 60)
    INSERT INTO grants(id, owner_user_id, subject_kind, subject_id, contact_id, level, state, requested_by, created_at, updated_at, sent_at)
    SELECT 'gr_bulk_' || i, @owner, 'mission', 'ms_bulk_' || i, @contact, 'read', 'active', 'user', i, i, i FROM n`)
    .run({ owner: w.alice.id, contact: w.contact })
  const plan = w.db.prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM missions m WHERE ${grantedMissionSql('m')}`).all({ viewer: w.bob.id })
  assert.equal(plan.filter(({ detail }) => detail.includes('idx_grants_subject (subject_kind=? AND subject_id=?')).length, 2)
  const start = performance.now()
  assert.equal(listSharedItems(w.db, w.bob.id, { limit: 100 }).items.length, 100)
  const listMs = performance.now() - start
  assert.ok(listMs < 350, `shared task list took ${listMs.toFixed(1)} ms`)
  pinDevicePrivate(w.db, w.spare.deviceId, true)
  const helloStart = performance.now()
  await w.connect(w.spare)
  const helloMs = performance.now() - helloStart
  assert.ok(helloMs < 350, `pinned hello took ${helloMs.toFixed(1)} ms`)
  t.diagnostic(`shared tasks ${listMs.toFixed(1)} ms, pinned hello ${helloMs.toFixed(1)} ms`)
})

for (const kind of ['create', 'move', 'project create', 'project move']) {
  test(`filing (${kind}) checks recipients when the mission is written`, async (t) => {
    const w = await world(t)
    const p = await w.project()
    const original = kind.endsWith('move') ? await w.mission(await w.project()) : null
    const projectRoute = kind.startsWith('project')
    const path = projectRoute ? `/projects/${p.num}/missions${original ? `/${original.num}` : ''}`
      : original ? `/missions/${original.id}` : '/missions'
    const send = (call, shared_seen) => {
      const filing = { shared_seen, ...(projectRoute ? {} : { project: p.id }) }
      return call(path, original ? patch(filing) : post({ ...filing, convo_id: 'work', title: 'New work', attach: false }))
    }
    const offer = await w.owner(`/projects/${p.id}/shares`, post({ contact: w.contact, level: 'read' }))
    const seen = (await w.owner(`/projects/${p.id}`)).json.project.shared_with
    assert.deepEqual(seen, [])
    assert.equal((await w.peer(`/grants/${offer.json.grant.id}/answer`, approve)).status, 200)
    delete process.env.MATRON_PROJECT_SHARE
    const refused = await send(w.owner, [])
    assert.equal(refused.status, 409)
    const shared_with = (await w.owner(`/projects/${p.id}`)).json.project.shared_with
    assert.deepEqual(refused.json, { error: 'shared_project', shared_with })
    assert.deepEqual(shared_with, [{ name: 'bob', level: 'read', user_id: w.bob.id, contact_id: w.contact }])
    assert.equal((await w.owner(`/projects/${p.id}`)).json.missions.length, 0)
    if (original) assert.equal((await w.owner(`/missions/${original.id}`)).json.mission.project_id, original.project_id)
    const accepted = await send(w.owner, [original ? w.contact : w.bob.id])
    assert.equal(accepted.status, original ? 200 : 201)
    await access(w, accepted.json.mission, null, 200, 'read')

    if (original) {
      assert.equal((await send(w.owner, [])).status, 200)
    } else {
      assert.equal((await send(w.agent, [])).status, 201)
      assert.equal((await send(w.owner, undefined)).status, 201)
    }
  })
}

test('filing ignores recipients who can already see the mission and missions that stay private', async (t) => {
  const w = await world(t)
  const p = await w.project()
  const src = await w.project('Source')
  await w.share(p, 'read')
  const visible = await w.mission(src)
  await w.share(visible, 'read', 'missions')
  assert.equal((await w.owner(`/missions/${visible.id}`, patch({ project: p.id, shared_seen: [] }))).status, 200)

  const kept = await w.mission(src)
  assert.equal((await w.owner(`/missions/${kept.id}`, patch({ project: p.id, kept_out: true, shared_seen: [] }))).status, 200)
  await access(w, kept, null, 404)
  pinDevicePrivate(w.db, w.spare.deviceId, true)
  w.chat('quiet-filing', w.spare)
  const created = await w.owner('/missions', post({ project: p.id, convo_id: 'quiet-filing', title: 'Quiet work', shared_seen: [] }))
  assert.equal(created.status, 201)
  await access(w, created.json.mission, null, 404)
})

test('merge checks newly exposed missions against the recipients the owner saw', async (t) => {
  const w = await world(t)
  const carol = await createUser(w.db, 'carol', 'sample-password')
  const third = w.as(createClientDevice(w.db, carol.id, 'phone'))
  const contact = (await w.owner('/contacts', post({ user: 'carol' }))).json.contact.id
  const [reciprocal] = (await third('/contacts')).json.contacts
  assert.equal((await third(`/contacts/${reciprocal.id}/answer`, approve)).status, 200)
  const src = await w.project('Source')
  const dst = await w.project('Destination')
  const m = await w.mission(src)
  const sourceGrant = await w.share(src, 'read')
  await w.share(dst, 'read')
  const offer = await w.owner(`/projects/${dst.id}/shares`, post({ contact, level: 'read' }))
  assert.equal(offer.status, 201)
  const seen = (await w.owner(`/projects/${dst.id}`)).json.project.shared_with.map((row) => row.contact_id)
  assert.deepEqual(seen, [w.contact])
  assert.equal((await third(`/grants/${offer.json.grant.id}/answer`, approve)).status, 200)
  delete process.env.MATRON_PROJECT_SHARE
  const merge = (body) => w.owner(`/projects/${src.id}/merge`, post({ into: dst.id, ...body }))
  assert.equal((await merge({ confirm_shared: true, shared_seen: ['carol'] })).status, 400)
  assert.deepEqual((await merge({ shared_seen: [...seen, contact] })).json, { error: 'conflict', blocked_by: 'shared_project' })
  const refused = await merge({ confirm_shared: true, shared_seen: seen })
  assert.equal(refused.status, 409)
  const shared_with = (await w.owner(`/projects/${dst.id}`)).json.project.shared_with
  assert.deepEqual(refused.json, { error: 'shared_project', shared_with })
  assert.equal((await w.owner(`/projects/${src.id}`)).json.project.state, 'open')
  assert.equal((await w.owner(`/grants/${sourceGrant}`)).json.grant.state, 'active')
  assert.equal((await w.owner(`/missions/${m.id}`)).json.mission.project_id, src.id)
  assert.equal((await third(`/missions/${m.id}`)).status, 404)
  // Bob already had access through the source. Only Carol needs to be listed.
  assert.equal((await merge({ confirm_shared: true, shared_seen: [carol.id] })).status, 200)
  assert.equal((await third(`/missions/${m.id}`)).status, 200)
})

test('merge checks access per mission and skips work that stays kept out', async (t) => {
  const w = await world(t)
  const src = await w.project('Source')
  const dst = await w.project('Destination')
  const visible = await w.mission(src)
  const kept = await w.mission(src)
  await w.share(dst, 'read')
  await w.share(visible, 'read', 'missions')
  assert.equal((await w.owner(`/missions/${kept.id}`, patch({ kept_out: true }))).status, 200)
  assert.equal((await w.owner(`/projects/${src.id}/merge`, post({ into: dst.id, confirm_shared: true, shared_seen: [] }))).status, 200)
  await access(w, visible, null, 200, 'read')
  await access(w, kept, null, 404)
})

for (const withProject of [false, true]) {
  test(`including a kept-out mission checks recipients ${withProject ? 'with' : 'without'} a project field`, async (t) => {
    const w = await world(t)
    const p = await w.project()
    const m = await w.mission(p)
    await w.share(p, 'read')
    const path = `/missions/${m.id}`
    assert.equal((await w.owner(path, patch({ kept_out: true }))).status, 200)
    const body = { kept_out: false, ...(withProject ? { project: p.id } : {}) }
    const refused = await w.owner(path, patch({ ...body, shared_seen: [] }))
    const shared_with = (await w.owner(`/projects/${p.id}`)).json.project.shared_with
    assert.equal(refused.status, 409)
    assert.deepEqual(refused.json, { error: 'shared_project', shared_with })
    assert.equal((await w.owner(path)).json.mission.kept_out, true)
    await access(w, m, null, 404)
    assert.equal((await w.owner(path, patch({ ...body, shared_seen: [w.contact] }))).json.mission.kept_out, false)
    await access(w, m, null, 200, 'read')
    assert.equal((await w.owner(path, patch({ ...body, shared_seen: [] }))).status, 200)
  })
}

for (const kind of ['missions', 'projects']) {
  test(`an answer (${kind}) cannot accept or decline a replacement offer at another level`, async (t) => {
    const w = await world(t)
    const p = await w.project()
    const subject = kind === 'projects' ? p : await w.mission(p)
    const path = `/${kind}/${subject.id}/shares`
    const offer = async (level) => {
      const r = await w.owner(path, post({ contact: w.contact, level }))
      assert.equal(r.status, 201)
      return r.json.grant.id
    }
    const id = await offer('read')
    const old = (await w.peer(`/grants/${id}`)).json.grant
    assert.equal((await w.owner(`/grants/${id}`, del)).status, 200)
    assert.equal(await offer('contribute'), id)
    for (const decision of ['approve', 'decline']) {
      const r = await w.peer(`/grants/${id}/answer`, post({ decision, level: old.level }))
      assert.equal(r.status, 409)
      assert.deepEqual(r.json, { error: 'offer_changed', level: 'contribute' })
      assert.equal((await w.peer(`/grants/${id}`)).json.grant.state, 'pending')
    }
    assert.equal((await w.peer(`/grants/${id}/answer`, post({ decision: 'approve', level: 'contribute' }))).json.grant.state, 'active')
    assert.equal((await w.owner(`${path}/${id}`, patch({ level: 'read' }))).status, 200)
    assert.equal((await w.owner(`${path}/${id}`, patch({ level: 'contribute' }))).status, 201)
    const raise = await w.peer(`/grants/${id}/answer`, post({ decision: 'approve', level: 'read' }))
    assert.equal(raise.status, 409)
    assert.deepEqual(raise.json, { error: 'offer_changed', level: 'contribute' })
    assert.equal((await w.peer(`/grants/${id}/answer`, post({ decision: 'approve', level: 'contribute' }))).json.grant.level, 'contribute')
  })
}

test('an incoming grant omits the project when its origin moves to a private box', async (t) => {
  const w = await world(t)
  w.chat('project-origin')
  const p = (await w.owner('/projects', post({ title: 'A project title', convo_id: 'project-origin' }))).json.project
  const m = await w.mission(p)
  const id = await w.share(p, 'read')
  assert.deepEqual((await w.peer(`/grants/${id}`)).json.grant.project, { id: p.id, num: p.num, title: p.title })
  await access(w, m, null, 200, 'read')
  pinDevicePrivate(w.db, w.spare.deviceId, true)
  w.chat('project-origin', w.spare)
  await access(w, m, null, 404)
  assert.equal((await w.peerAgent(`/lookup?user=alice&num=${p.num}`)).status, 404)
  assert.equal((await w.agent(`/lookup?user=alice&num=${p.num}`)).status, 404)
  for (const grant of [
    (await w.peer(`/grants/${id}`)).json.grant,
    (await w.peer('/grants?direction=in')).json.grants.find((g) => g.id === id),
  ]) {
    assert.equal(grant.state, 'active')
    assert.equal(grant.project, null)
    assert.equal(grant.subject_id, null)
  }
  assert.equal((await w.owner(`/grants/${id}`)).json.grant.project.title, p.title)
})

for (const [action, event, hideOrigin] of [
  ['stop', 'grant.revoked', true],
  ['lower', 'grant.lowered', true],
  ['leave', 'grant.revoked', true],
  ['decline', 'grant.declined', true],
  ['merge', 'grant.revoked', true],
  ['remove contact', 'grant.revoked', true],
  ['merge', 'grant.revoked', false],
  ['decline hand-over', 'grant.handover_declined', true],
  ['accept hand-over', 'grant.handover_ended', true],
]) {
  test(`${action} keeps an ${hideOrigin ? 'origin-hidden' : 'otherwise public merged'} project's identity out of recipient events`, async (t) => {
    const w = await world(t)
    w.chat('project-origin')
    const p = (await w.owner('/projects', post({ title: 'Old orchard', convo_id: 'project-origin' }))).json.project
    await w.mission(p)
    const dst = action === 'merge' ? await w.project('Destination') : null
    const path = `/projects/${p.id}/shares`
    const handover = action.endsWith('hand-over')
    const offer = await w.owner(path, post({ contact: w.contact, ...(handover ? { level: 'owner', brief: 'Plant fruit trees' } : { level: 'contribute' }) }))
    assert.equal(offer.status, 201)
    const { id } = offer.json.grant
    const grantPath = `/grants/${id}`
    const answerPath = `${grantPath}/answer`
    if (!action.startsWith('decline') && !handover) assert.equal((await w.peer(answerPath, approve)).status, 200)
    if (hideOrigin) {
      pinDevicePrivate(w.db, w.spare.deviceId, true)
      w.chat('project-origin', w.spare)
    }
    const title = 'Renamed orchard'
    assert.equal((await w.owner(`/projects/${p.id}`, patch({ title }))).status, 200)
    const cursor = w.db.prepare('SELECT MAX(seq) AS seq FROM events WHERE user_id=?')
    const ownerSeq = cursor.get(w.alice.id).seq
    const peerSeq = cursor.get(w.bob.id).seq
    const tap = async (choice) => {
      const { grantee_item_id } = w.db.prepare('SELECT grantee_item_id FROM grants WHERE id=?').get(id)
      const result = await w.peer(`/items/${grantee_item_id}/comments`, post({ action: choice }))
      assert.equal(result.status, 200)
      assert.equal(result.json.item.title, 'a project')
      assert.doesNotMatch(JSON.stringify(result.json), /Old orchard|Renamed orchard/)
      return result
    }
    const send = {
      stop: () => w.owner(`${path}/${id}`, del),
      lower: () => w.owner(`${path}/${id}`, patch({ level: 'read' })),
      leave: () => w.peer(grantPath, del),
      decline: () => w.peer(answerPath, post({ decision: 'decline' })),
      merge: () => w.owner(`/projects/${p.id}/merge`, post({ into: dst.id })),
      'remove contact': () => w.owner(`/contacts/${w.contact}`, del),
      'decline hand-over': async () => {
        await tap('Pick a box')
        return tap('Decline')
      },
      'accept hand-over': () => w.peer(answerPath, approve),
    }
    assert.equal((await send[action]()).status, action === 'accept hand-over' ? 409 : 200)

    const live = await w.peerLive.socket.waitFor((frame) => frame.seq > peerSeq && frame.type === 'people' && frame.payload.event === event)
    const since = (user, seq) => w.db.prepare('SELECT type, payload FROM events WHERE user_id=? AND seq>? ORDER BY seq')
      .all(user.id, seq).map((row) => ({ type: row.type, payload: JSON.parse(row.payload) }))
    const recipientEvents = since(w.bob, peerSeq)
    const recipient = recipientEvents.find((row) => row.type === 'people' && row.payload.event === event)?.payload
    assert.deepEqual(live.payload, recipient)
    assert.match(recipient.summary, /\ba project\b/)
    assert.equal(recipient.grant_id, id)
    assert.equal(Object.hasOwn(recipient, 'subject_id'), false)
    assert.equal(Object.hasOwn(recipient, 'project'), false)
    assert.doesNotMatch(JSON.stringify(recipientEvents), /Old orchard|Renamed orchard/)
    assert.ok(!JSON.stringify(recipientEvents).includes(p.id))
    for (const { payload } of recipientEvents.filter((row) => row.type === 'item')) assert.equal(payload.title, 'a project')
    const owner = since(w.alice, ownerSeq).find((row) => row.type === 'people' && row.payload.event === event)?.payload
    assert.match(owner.summary, /Renamed orchard/)
    assert.deepEqual(owner.project, { id: p.id, num: p.num, title })
    assert.equal(owner.subject_id, p.id)
  })
}

test('project share preview reports eligibility and contacts blocked from becoming owner', async (t) => {
  const w = await world(t)
  const p = await w.project()
  const path = `/projects/${p.id}/shares`
  const preview = async (url = path) => (await w.owner(url)).json.preview
  assert.equal((await preview()).can_share, true)
  assert.deepEqual((await preview()).blocked_owner_ids, [])
  const id = await w.share(p, 'read')
  assert.deepEqual((await preview()).blocked_owner_ids, [w.contact])
  assert.equal((await w.owner(`/grants/${id}`, del)).status, 200)
  assert.deepEqual((await preview()).blocked_owner_ids, [])
  assert.equal((await w.owner(`/projects/${p.id}/close`, post({ summary: 'Finished' }))).status, 200)
  assert.equal((await preview()).can_share, false)
  assert.equal((await preview()).reason, 'closed')
  assert.equal((await w.owner(path, post({ contact: w.contact, level: 'read' }))).json.blocked_by, 'project_closed')
  pinDevicePrivate(w.db, w.spare.deviceId, true)
  w.chat('quiet-project', w.spare)
  const privateProject = (await w.owner('/projects', post({ title: 'Quiet project', convo_id: 'quiet-project' }))).json.project
  const hidden = await preview(`/projects/${privateProject.id}/shares`)
  assert.equal(hidden.can_share, false)
  assert.equal(hidden.reason, 'private_box')
})

test('switch off: a waiting raise offers only Decline, and declining keeps the Viewer share', async (t) => {
  const w = await world(t)
  const p = await w.project()
  await w.mission(p)
  const gid = await w.share(p, 'read')
  assert.equal((await w.owner(`/projects/${p.id}/shares/${gid}`, patch({ level: 'contribute' }))).status, 201)
  const waiting = async () => (await w.peer('/items?label=consent&state=open')).json.items
  const [on] = await waiting()
  assert.deepEqual(on.actions, ['Accept', 'Decline'])
  assert.equal(on.title, 'alice wants to share the whole project “Orchard” with you (you can help)')
  delete process.env.MATRON_PROJECT_SHARE
  const [off] = await waiting()
  assert.deepEqual(off.actions, ['Decline'])
  assert.equal((await w.peer(`/items/${off.id}/comments`, post({ action: 'Decline' }))).status, 200)
  assert.deepEqual({ ...w.db.prepare('SELECT level, state, pending_level FROM grants WHERE id=?').get(gid) },
    { level: 'read', state: 'active', pending_level: null })
})

test('a raise offer says what changes, and Editor words name steps and the agent', async (t) => {
  const w = await world(t)
  const p = await w.project()
  await w.mission(p)
  const gid = await w.share(p, 'read')
  assert.equal((await w.owner(`/projects/${p.id}/shares/${gid}`, patch({ level: 'contribute' }))).status, 201)
  const card = await w.peerLive.socket.waitFor((f) => f.type === 'permission_request' && f.payload.grant_id === gid && f.payload.level === 'contribute')
  assert.equal(card.payload.raise, true)
  assert.equal(card.payload.from_level, 'read')
  const [item] = (await w.peer('/items?label=consent&state=open')).json.items
  assert.match(item.body, /You're a Viewer now\. This makes you an Editor\./)
  assert.match(item.body, /through your agent you can also add steps and tasks/)
  assert.doesNotMatch(item.body, /milestone/)
})

test('the app is told which boxes are private, and ordinary agents are not told of them', async (t) => {
  const w = await world(t)
  pinDevicePrivate(w.db, w.spare.deviceId, true)
  const roster = (await w.owner('/snapshot')).json.agents
  assert.equal(roster.find((a) => a.device_id === w.spare.deviceId).private, true)
  assert.equal('private' in roster.find((a) => a.device_id === w.box.deviceId), false)
  assert.equal((await w.agent('/snapshot')).json.agents.some((a) => a.device_id === w.spare.deviceId), false)
})
