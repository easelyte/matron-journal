import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { answerContact, getContactRaw, requestContact } from '../src/contacts.js'
import { answerGrant, shareMission } from '../src/grants.js'
import { createItem } from '../src/items.js'
import { upsertConversation } from '../src/journal.js'
import { createMission } from '../src/missions.js'
import { getProject } from '../src/projects.js'
import { makeWsClient, startTestServer } from './helpers.js'

async function setup(t) {
  const wakes = []
  const s = await startTestServer({ waker: { enabled: true, wake: (name) => wakes.push(name) } })
  t.after(() => s.close())
  const user = await createUser(s.db, 'owner', 'pw')
  const agent = createAgent(s.db, user.id, 'box')
  const phone = createClientDevice(s.db, user.id, 'phone')
  const desktop = createClientDevice(s.db, user.id, 'desktop')
  const convo = 'work'
  upsertConversation(s.db, { id: convo, ownerUserId: user.id, agentDeviceId: agent.deviceId })
  const mission = (fields = {}) => createMission(s.db, {
    userId: user.id, deviceId: agent.deviceId, createdBy: 'agent', convoId: convo, title: 'Mission', ...fields,
  }).mission
  const main = mission()
  const item = (fields = {}, on = main) => {
    const { item } = createItem(s.db, {
      userId: user.id, kind: 'task', title: 'Suggested task', labels: ['suggested'], awaiting: 'user',
      originConvoId: convo, originDeviceId: agent.deviceId, createdBy: 'agent', ...fields,
    })
    if (on.id !== item.mission_id) s.db.prepare('UPDATE items SET mission_id=? WHERE id=?').run(on.id, item.id)
    return item
  }
  const http = (path, opts = {}) => s.http(path, { token: phone.token, ...opts })
  const mutate = (id, mutation_key, { action = 'start', missionId = main.id, token = phone.token } = {}) =>
    http(`/items/${id}/suggestion`, { method: 'POST', token, body: { action, mission_id: missionId, mutation_key } })
  const list = (project = main.project_id, query = '', opts) => http(`/projects/${project}/suggestions${query}`, opts)
  return { s, user, agent, phone, desktop, convo, main, mission, item, http, mutate, list, wakes }
}

test('Start commits once across devices, keeps new labels, and delivers a normal owner turn', async (t) => {
  const w = await setup(t)
  const item = w.item()
  assert.equal((await w.list()).json.items[0].id, item.id)
  const labels = await w.http(`/items/${item.id}`, { method: 'PATCH', token: w.desktop.token, body: { labels: ['suggested', 'new-label'] } })
  assert.equal(labels.status, 200)

  const [first, second] = await Promise.all([
    w.mutate(item.id, 'same-attempt'),
    w.mutate(item.num, 'same-attempt', { token: w.desktop.token }),
  ])
  assert.equal(first.status, 200)
  assert.deepEqual(second, first)
  assert.deepEqual(first.json.item.labels, ['new-label'])
  assert.equal(first.json.item.awaiting, 'agent')
  const freshKey = await w.mutate(item.id, 'fresh-attempt', { token: w.desktop.token })
  assert.equal(freshKey.status, 409)
  assert.deepEqual(freshKey.json.item, first.json.item)
  assert.deepEqual(w.wakes, ['box'])

  // Reconnect after the answer, before any refreshed list. A stale page may
  // retry, but the reply, durable marker and queued turn are already stored.
  const page = await makeWsClient(w.s.base, { token: w.phone.token, cursor: 0 })
  t.after(() => page.close())
  const marker = await page.waitFor((f) => f.type === 'item' && f.payload.action === 'commented')
  assert.equal(marker.convo_id, w.convo)
  assert.equal(marker.payload.by, 'user')
  assert.equal(marker.payload.comment.body, 'Start this.')
  assert.equal(marker.payload.comment.id, first.json.comment_id)
  assert.deepEqual(await w.mutate(item.id, 'same-attempt'), first)
  assert.deepEqual((await w.list()).json, { items: [] })
  const detail = await w.http(`/items/${item.id}`)
  assert.deepEqual(detail.json.comments.map(({ id, body, author }) => ({ id, body, author })), [
    { id: first.json.comment_id, body: 'Start this.', author: 'user' },
  ])
  const turn = w.s.db.prepare('SELECT turn_request_comment_id AS id FROM items WHERE id=?').get(item.id)
  assert.equal(turn.id, first.json.comment_id)
  assert.equal(w.s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='item' AND json_extract(payload, '$.action')='commented'").get().n, 1)
  assert.deepEqual(w.wakes, ['box'])

  const another = w.item()
  const competing = await Promise.all([
    w.mutate(another.id, 'phone-attempt'),
    w.mutate(another.id, 'desktop-attempt', { token: w.desktop.token }),
  ])
  assert.deepEqual(competing.map(({ status }) => status).sort(), [200, 409])
  const anotherDetail = await w.http(`/items/${another.id}`)
  assert.deepEqual(anotherDetail.json.comments.map(({ body }) => body), ['Start this.'])
})

test('Dismiss and stale actions check current item and mission state', async (t) => {
  const w = await setup(t)
  const moved = w.item()
  const other = w.mission({ attach: false })
  assert.equal((await w.http(`/items/${moved.id}`, { method: 'PATCH', body: { mission: other.id } })).status, 200)
  const staleMove = await w.mutate(moved.id, 'stale-move')
  assert.equal(staleMove.status, 409)
  assert.equal(staleMove.json.item.mission_id, other.id)
  assert.equal((await w.http(`/items/${moved.id}`, { method: 'PATCH', body: { mission: w.main.id } })).status, 200)
  assert.deepEqual(await w.mutate(moved.id, 'stale-move'), staleMove)

  const item = w.item()
  const [dismissed, replay] = await Promise.all([
    w.mutate(item.id, 'dismiss', { action: 'dismiss' }),
    w.mutate(item.id, 'dismiss', { action: 'dismiss', token: w.desktop.token }),
  ])
  assert.equal(dismissed.status, 200)
  assert.deepEqual(replay, dismissed)
  assert.equal(dismissed.json.item.resolution, 'cancelled')
  assert.equal((await w.mutate(item.id, 'already-dismissed', { action: 'dismiss' })).status, 409)
  const staleStart = await w.mutate(item.id, 'stale-start')
  assert.equal(staleStart.status, 409)
  assert.equal(staleStart.json.item.state, 'closed')
  const detail = await w.http(`/items/${item.id}`)
  assert.deepEqual(detail.json.comments.map(({ kind }) => kind), ['status'])

  const started = w.item()
  assert.equal((await w.mutate(started.id, 'start')).status, 200)
  assert.equal((await w.mutate(started.id, 'stale-dismiss', { action: 'dismiss' })).status, 409)

  const closedMissionItem = w.item({}, other)
  assert.equal((await w.http(`/missions/${other.id}/close`, { method: 'POST', body: { summary: 'Finished' } })).status, 200)
  const staleMission = await w.mutate(closedMissionItem.id, 'closed-mission', { missionId: other.id })
  assert.equal(staleMission.status, 409)
  assert.equal(staleMission.json.item.state, 'open')
  assert.equal(staleMission.json.item.mission_state, 'closed')
  assert.deepEqual((await w.list(other.project_id)).json, { items: [] })
})

test('project list filters before limiting, orders by creation, and follows a merge', async (t) => {
  const w = await setup(t)
  const other = w.mission({ attach: false })
  const secondMission = w.mission({ attach: false, projectId: w.main.project_id })
  const older = w.item({ now: 1 })
  const second = w.item({ now: 2 })
  const newest = w.item({ now: 3, body: '\n  First line\r\nSecond line' }, secondMission)
  const tie = w.item({ now: 3 })
  w.item({ now: 4, kind: 'question' })
  w.item({ now: 5, labels: ['unsuggested', '"suggested"'] })
  const closed = w.item({ now: 6 })
  await w.mutate(closed.id, 'close', { action: 'dismiss' })
  w.item({ now: 7 }, other)
  w.s.db.prepare('UPDATE items SET updated_at=? WHERE id=?').run(Date.now(), older.id)

  const expected = [tie, newest, second].map(({ id }) => id)
  const firstPage = await w.list()
  assert.equal(firstPage.status, 200)
  assert.deepEqual(firstPage.json.items.map(({ id }) => id), expected)
  assert.deepEqual(firstPage.json.items[1], {
    id: newest.id, num: newest.num, mission_id: secondMission.id, title: newest.title, body: 'First line',
  })
  assert.equal((await w.list(w.main.project_id, '?limit=0')).status, 400)
  const projectNum = getProject(w.s.db, w.user.id, w.main.project_id).num
  assert.deepEqual((await w.list(projectNum, '?limit=1')).json.items.map(({ id }) => id), expected.slice(0, 1))

  const merged = await w.http(`/projects/${other.project_id}/merge`, { method: 'POST', body: { into: w.main.project_id } })
  assert.equal(merged.status, 200)
  assert.deepEqual(await w.list(other.project_id), await w.list())
})

test('agent devices, strangers and shared mission readers cannot act on owner suggestions', async (t) => {
  const w = await setup(t)
  const otherUser = await createUser(w.s.db, 'reader', 'pw')
  const reader = createClientDevice(w.s.db, otherUser.id, 'reader-phone')
  const item = w.item()
  const opts = { token: reader.token }
  assert.equal((await w.mutate(item.id, 'stranger', opts)).status, 404)
  assert.equal((await w.list(w.main.project_id, '', opts)).status, 404)
  assert.equal((await w.mutate(item.id, 'agent', { token: w.agent.token })).status, 403)
  assert.equal((await w.list(w.main.project_id, '', { token: w.agent.token })).status, 403)
  assert.equal((await w.mutate(item.id, '')).status, 400)

  requestContact(w.s.db, { userId: w.user.id, peerName: otherUser.name, by: 'user' })
  const request = getContactRaw(w.s.db, otherUser.id, w.user.name)
  answerContact(w.s.db, { userId: otherUser.id, contactId: request.id, decision: 'approve' })
  const contact = getContactRaw(w.s.db, w.user.id, otherUser.name)
  const { grant } = shareMission(w.s.db, { ownerUserId: w.user.id, missionId: w.main.id, contact: contact.id, level: 'read', by: 'user' })
  answerGrant(w.s.db, { userId: otherUser.id, grantId: grant.id, decision: 'approve' })
  assert.equal((await w.http(`/items/${item.id}`, opts)).status, 200)
  assert.deepEqual(await w.mutate(item.id, 'shared-reader', opts), { status: 403, json: { error: 'forbidden' } })
  assert.equal((await w.list(w.main.project_id, '', opts)).status, 404)
  assert.deepEqual((await w.list()).json.items.map(({ id }) => id), [item.id])
})
