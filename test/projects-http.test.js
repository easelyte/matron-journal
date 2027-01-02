import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { pinDevicePrivate } from '../src/db.js'
import { saveGithubIdentity } from '../src/github-accounts.js'
import { createProject, closeProject, mergeProject } from '../src/projects.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'

async function fleet(t) {
  const s = await startTestServer({})
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const pat = await createUser(s.db, 'pat', 'pw')
  const agent = createAgent(s.db, alice.id, 'box-2')
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  for (const id of ['c1', 'c2', 'c3']) upsertConversation(s.db, { id, ownerUserId: alice.id, title: id, agentDeviceId: agent.deviceId })
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  const tok = async (name) => (await s.http('/login', { method: 'POST', body: { username: name, password: 'pw', device_name: 'mac' } })).json.token
  return { s, alice, pat, agent, priv, client: await tok('alice'), patClient: await tok('pat') }
}
const seedProject = (s, alice, deviceId, extra = {}) => createProject(s.db, { userId: alice.id, deviceId, createdBy: 'agent', title: 'Promo launch', ...extra }).project
const startMission = (s, token, body, headers = {}) => s.http('/missions', { method: 'POST', token, body: { title: 'M', convo_id: 'c1', ...body }, headers })

test('POST /missions {project}: files the new mission; unknown/hidden 404, closed 409 project_closed, bad type 400; ignored on existing and on an idem_key replay', async (t) => {
  const { s, alice, agent, priv } = await fleet(t)
  const p = seedProject(s, alice, agent.deviceId)
  const r = await startMission(s, agent.token, { project: `#${p.num}` })
  assert.equal(r.status, 201); assert.equal(r.json.mission.project_id, p.id); assert.equal(r.json.mission.project_num, p.num)
  // D5: the `existing: true` short-circuit ignores `project` outright — a
  // bogus reference here must NOT 404 (it would if the peek were removed).
  const again = await startMission(s, agent.token, { project: '#999', title: 'other' })
  assert.equal(again.status, 200); assert.equal(again.json.existing, true); assert.equal(again.json.mission.project_id, p.id)
  assert.equal((await startMission(s, agent.token, { convo_id: 'c2', project: '#999' })).status, 404)
  const hidden = seedProject(s, alice, priv.deviceId, { title: 'Hidden' })
  assert.equal((await startMission(s, agent.token, { convo_id: 'c2', project: hidden.id })).status, 404)
  const closed = seedProject(s, alice, agent.deviceId, { title: 'Done' })
  closeProject(s.db, { userId: alice.id, projectId: closed.id, by: 'user', summary: 'x' })
  const refused = await startMission(s, agent.token, { convo_id: 'c2', project: closed.num })
  assert.equal(refused.status, 409); assert.equal(refused.json.blocked_by, 'project_closed')
  assert.equal((await startMission(s, agent.token, { convo_id: 'c2', project: { id: p.id } })).status, 400)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM missions WHERE origin_convo_id='c2'").get().n, 0, 'nothing created on a refusal')
  // D5: an idem_key replay is the OTHER short-circuit createsNewMission must
  // catch — the second request names a closed project, and still gets back
  // the original mission with its original (unrelated) project untouched.
  const first = await startMission(s, agent.token, { convo_id: 'c3', project: p.id }, { 'idempotency-key': 'ik1' })
  assert.equal(first.status, 201); assert.equal(first.json.mission.project_id, p.id)
  const replay = await startMission(s, agent.token, { convo_id: 'c3', project: closed.id }, { 'idempotency-key': 'ik1' })
  assert.equal(replay.status, 200); assert.equal(replay.json.mission.id, first.json.mission.id); assert.equal(replay.json.mission.project_id, p.id)
})

test('PATCH /missions/:id {project}: moves and detaches with a project_changed marker on the origin; a closed mission may be refiled but not edited; a colleague never sees project_id', async (t) => {
  const { s, alice, pat, agent, client, patClient } = await fleet(t)
  const p = seedProject(s, alice, agent.deviceId); const q = seedProject(s, alice, agent.deviceId, { title: 'Other' })
  const m = (await startMission(s, agent.token, {})).json.mission
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const patch = (body, token = agent.token) => s.http(`/missions/${m.id}`, { method: 'PATCH', token, body })
  const filed = await patch({ project: p.id })
  assert.equal(filed.status, 200); assert.equal(filed.json.mission.project_num, p.num)
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.action === 'updated')
  assert.equal(marker.convo_id, 'c1'); assert.equal(marker.payload.project_changed, true)
  ws.close()
  // Every mission has a project: it can move, never be unfiled.
  const unfile = await patch({ project: null })
  assert.equal(unfile.status, 409); assert.equal(unfile.json.blocked_by, 'project_required')
  assert.equal(s.db.prepare('SELECT project_id FROM missions WHERE id=?').get(m.id).project_id, p.id)
  await s.http(`/missions/${m.id}/close`, { method: 'POST', token: client, body: { summary: 'done' } })
  const refiled = await patch({ project: `#${q.num}` })
  assert.equal(refiled.status, 200); assert.equal(refiled.json.mission.project_id, q.id)
  assert.equal((await patch({ title: 'x' })).status, 409)
  assert.equal((await patch({ project: q.id, title: 'x' })).status, 409, 'a closed mission refiles with project alone')
  assert.equal((await patch({})).status, 400)
  // A merged project is closed on its own row (§4.2 "writes address the row
  // itself"); naming it directly is the same refusal as any other closed one.
  const src = seedProject(s, alice, agent.deviceId, { title: 'Src' })
  mergeProject(s.db, { userId: alice.id, projectId: src.id, intoId: q.id, by: 'user' })
  const mergedRef = await patch({ project: src.id })
  assert.equal(mergedRef.status, 409); assert.equal(mergedRef.json.blocked_by, 'project_closed')
  // A colleague reading the shared mission never learns which project it is in.
  for (const [u, gid] of [[alice, 1], [pat, 2]]) {
    saveGithubIdentity(s.db, { userId: u.id, host: 'github.com', identity: { github_id: gid, login: u.name, scopes: ['github.com/matronhq'] }, token: `t${gid}`, now: 1 })
  }
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, repo: 'github.com/matronhq/x' })
  const shared = await s.http('/missions?scope=shared', { token: patClient })
  assert.equal(shared.json.missions.length, 1)
  assert.equal(shared.json.missions[0].project_id, null); assert.equal(shared.json.missions[0].project_num, null)
})

const newProject = (s, token, body = {}, headers = {}) => s.http('/projects', { method: 'POST', token, body: { title: 'Promo launch', ...body }, headers })

test('project health and due are PATCH-only, keep user values, and emit no marker', async (t) => {
  const { s, agent, client, priv } = await fleet(t)
  const created = await newProject(s, agent.token, { health: 'off', due: '2026-04-30', convo_id: 'c1' })
  assert.equal(created.status, 201)
  const p = created.json.project
  const url = `/projects/${p.id}`
  const write = (token, body) => s.http(url, { method: 'PATCH', token, body })
  const values = (row) => {
    for (const key of ['health_device_id', 'due_device_id', 'health_hidden', 'due_hidden']) assert.ok(!(key in row), key)
    return [row.health, row.health_by, row.due, row.due_by]
  }
  const empty = [null, null, null, null]
  assert.deepEqual(values(p), empty)
  for (const body of [{ health: 1 }, { due: '2026-02-30' }, { due: '2026-4-30' }]) {
    assert.equal((await write(agent.token, body)).status, 400)
  }
  const eventCount = () => s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n
  const before = eventCount()
  assert.deepEqual(values((await write(priv.token, { health: 'off', due: '2026-04-30' })).json.project), ['off', 'agent', '2026-04-30', 'agent'])
  const read = async (token) => (await s.http(url, { token })).json.project
  assert.deepEqual(values(await read(client)), ['off', 'agent', '2026-04-30', 'agent'])
  assert.deepEqual(values(await read(agent.token)), empty)
  const list = (await s.http('/projects', { token: agent.token })).json.projects
  assert.deepEqual(values(list.find((row) => row.id === p.id)), empty)
  assert.deepEqual(values((await write(agent.token, { health: 'risk', due: '2028-02-29' })).json.project), ['risk', 'agent', '2028-02-29', 'agent'])

  const person = await write(client, { health: 'on', due: '2026-05-01' })
  assert.equal(person.status, 200)
  assert.deepEqual(values(person.json.project), ['on', 'user', '2026-05-01', 'user'])
  s.db.prepare('UPDATE projects SET updated_at=1 WHERE id=?').run(p.id)
  const skipped = await write(agent.token, { health: null, due: '2026-05-02' })
  assert.equal(skipped.status, 200)
  assert.deepEqual(skipped.json.kept_by_user, ['health', 'due'])
  assert.equal(skipped.json.project.updated_at, 1)
  const mixed = await write(agent.token, { due: null, title: 'Garden' })
  assert.equal(mixed.status, 200)
  assert.deepEqual(mixed.json.kept_by_user, ['due'])
  assert.deepEqual(values(mixed.json.project), values(person.json.project))
  assert.equal(mixed.json.project.title, 'Garden')
  assert.ok(mixed.json.project.updated_at > 1)
  assert.deepEqual(values((await write(client, { health: null, due: null })).json.project), empty)
  assert.deepEqual(values((await write(agent.token, { health: 'off', due: '2026-05-02' })).json.project), ['off', 'agent', '2026-05-02', 'agent'])
  assert.equal(eventCount(), before)
  assert.equal((await s.http(`${url}/close`, { method: 'POST', token: client, body: { summary: 'Done' } })).status, 200)
  for (const body of [{ health: null }, { due: '2026-05-01' }]) {
    const closed = await write(agent.token, body)
    assert.equal(closed.status, 409)
    assert.equal(closed.json.blocked_by, 'closed')
  }
})

test('POST/GET/PATCH /projects: any agent creates (idempotent), lists with rollups, sets status; 400/404 on junk; a private-origin project is invisible to an ordinary agent', async (t) => {
  const { s, agent, priv, client } = await fleet(t)
  const r = await newProject(s, agent.token, { body: 'Launch week', convo_id: 'c1' }, { 'idempotency-key': 'p1' })
  assert.equal(r.status, 201)
  const p = r.json.project
  assert.match(p.id, /^pj_/); assert.equal(p.origin_convo_id, 'c1')
  assert.deepEqual(p.missions, { running: 0, waiting: 0, idle: 0, quiet: 0, closed: 0 })
  assert.equal((await newProject(s, agent.token, {}, { 'idempotency-key': 'p1' })).status, 200)
  assert.equal((await newProject(s, agent.token, { title: '' })).status, 400)
  assert.equal((await newProject(s, agent.token, { convo_id: 'nope' })).status, 404)
  const nullConvo = await newProject(s, agent.token, { title: 'No convo', convo_id: null })
  assert.equal(nullConvo.status, 201, 'convo_id: null is the same as leaving it out'); assert.equal(nullConvo.json.project.origin_convo_id, null)
  assert.equal((await newProject(s, client, { title: 'From the app' })).status, 201)
  await startMission(s, agent.token, { project: p.id })
  const list = await s.http('/projects?state=open', { token: client })
  assert.equal(list.status, 200)
  const row = list.json.projects.find((x) => x.id === p.id)
  assert.equal(row.missions.running, 1); assert.equal(typeof row.last_activity_at, 'number')
  assert.equal((await s.http('/projects?state=bogus', { token: client })).status, 400)
  const st = await s.http(`/projects/${p.num}`, { method: 'PATCH', token: agent.token, body: { status: 'Launch Wed', convo_id: 'c1' } })
  assert.equal(st.status, 200); assert.equal(st.json.project.status, 'Launch Wed'); assert.equal(st.json.project.status_convo_id, 'c1')
  assert.equal((await s.http(`/projects/${p.num}`, { method: 'PATCH', token: agent.token, body: { status: 'x'.repeat(601) } })).status, 400)
  assert.equal((await s.http(`/projects/${p.num}`, { method: 'PATCH', token: agent.token, body: {} })).status, 400)
  const hidden = (await newProject(s, priv.token, { title: 'Secret', convo_id: 'secret' })).json.project
  assert.equal((await s.http(`/projects/${hidden.num}`, { token: agent.token })).status, 404)
  assert.equal((await s.http('/projects', { token: agent.token })).json.projects.some((x) => x.id === hidden.id), false)
  assert.equal((await s.http(`/projects/${hidden.num}`, { token: client })).status, 200)
  const detail = await s.http(`/projects/${p.id}`, { token: client })
  assert.deepEqual(Object.keys(detail.json).sort(), ['decisions', 'files', 'milestones', 'missions', 'needs_you', 'project', 'recent_milestones', 'sessions_by_box'])
  assert.deepEqual(detail.json.sessions_by_box, { 'box-2': 1 })
})

test('close and merge: user or Coordinator only (403 not_coordinator otherwise); open missions block the Coordinator; merge moves missions with markers and redirects reads and /lookup', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const a = (await newProject(s, agent.token, { title: 'A' })).json.project
  const b = (await newProject(s, agent.token, { title: 'B' })).json.project
  const m = (await startMission(s, agent.token, { project: a.id })).json.mission
  const close = (id, token, extra = {}) => s.http(`/projects/${id}/close`, { method: 'POST', token, body: { summary: 'done', ...extra } })
  const merge = (id, token, extra = {}) => s.http(`/projects/${id}/merge`, { method: 'POST', token, body: { into: b.id, ...extra } })
  for (const extra of [{}, { convo_id: 'c1' }]) {
    const r = await close(a.id, agent.token, extra)
    assert.equal(r.status, 403); assert.deepEqual(r.json, { error: 'forbidden', detail: 'not_coordinator' })
    assert.equal((await merge(a.id, agent.token, extra)).status, 403)
  }
  setCoordinatorConvoId(s.db, alice.id, 'c2')
  const blocked = await close(a.id, agent.token, { convo_id: 'c2' })
  assert.equal(blocked.status, 409); assert.equal(blocked.json.blocked_by, 'open_missions')
  assert.deepEqual(blocked.json.missions, [{ num: m.num, title: 'M' }])
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const merged = await merge(a.id, agent.token, { convo_id: 'c2' })
  assert.equal(merged.status, 200)
  assert.equal(merged.json.project.id, b.id); assert.equal(merged.json.merged.merged_into, b.id)
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.action === 'updated' && f.payload.project_changed)
  assert.equal(marker.payload.num, m.num); assert.equal(marker.convo_id, 'c1')
  ws.close()
  assert.equal((await s.http(`/missions/${m.id}`, { token: client })).json.mission.project_id, b.id)
  const redirected = await s.http(`/projects/${a.num}`, { token: client })
  assert.equal(redirected.status, 200); assert.equal(redirected.json.project.id, b.id)
  assert.deepEqual(redirected.json.merged_from, { id: a.id, num: a.num })
  const look = await s.http(`/lookup?user=alice&num=${a.num}`, { token: client })
  assert.deepEqual(look.json, { kind: 'project', id: b.id, num: b.num, title: b.title, merged_from: a.id, owner: { user_id: alice.id, name: 'alice' } })
  assert.deepEqual((await s.http(`/lookup?user=alice&num=${b.num}`, { token: client })).json, { kind: 'project', id: b.id, num: b.num, title: b.title, owner: { user_id: alice.id, name: 'alice' } })
  assert.equal((await s.http(`/projects/${a.id}`, { method: 'PATCH', token: client, body: { title: 'x' } })).status, 409, 'writes address the merged row')
  assert.equal((await merge(b.id, client, { into: b.id })).status, 400)
  const c = (await newProject(s, client, { title: 'C' })).json.project
  assert.equal((await merge(c.id, client, { into: a.id })).status, 409)
  assert.equal((await merge(c.id, client, { into: '#999' })).status, 404)
  const forced = await close(b.id, client)
  assert.equal(forced.status, 200); assert.equal(forced.json.project.closed_over_open_missions, 1)
  assert.equal((await close(b.id, client)).status, 409)
})

test('close and merge sieve both ends first: a project the filtered Coordinator cannot see is 404 as :id or as into', async (t) => {
  const { s, alice, agent, priv } = await fleet(t)
  setCoordinatorConvoId(s.db, alice.id, 'c2')
  const pub = (await newProject(s, agent.token, { title: 'Pub' })).json.project
  const hidden = (await newProject(s, priv.token, { title: 'Hidden', convo_id: 'secret' })).json.project
  const coord = { convo_id: 'c2' }
  const close = (id) => s.http(`/projects/${id}/close`, { method: 'POST', token: agent.token, body: { summary: 'done', ...coord } })
  const merge = (id, into) => s.http(`/projects/${id}/merge`, { method: 'POST', token: agent.token, body: { into, ...coord } })
  assert.deepEqual((await close(hidden.id)).json, { error: 'not_found' })
  assert.equal((await merge(hidden.id, pub.id)).status, 404)
  assert.equal((await merge(pub.id, hidden.num)).status, 404)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM projects WHERE state='closed'").get().n, 0, 'nothing written on a refusal')
})

test('merge: a project holding a private-origin mission is 409 private_missions for the Coordinator and nothing moves; the user\'s own client merges it whole', async (t) => {
  const { s, alice, agent, priv, client } = await fleet(t)
  setCoordinatorConvoId(s.db, alice.id, 'c2')
  const pub = (await newProject(s, agent.token, { title: 'Pub' })).json.project
  const pub2 = (await newProject(s, agent.token, { title: 'Pub2' })).json.project
  const open = (await startMission(s, agent.token, { title: 'Public work', project: pub.id })).json.mission
  const secret = (await s.http('/missions', { method: 'POST', token: priv.token, body: { title: 'Private work', convo_id: 'secret', project: pub.id } })).json.mission
  const merge = (token, body = {}) => s.http(`/projects/${pub.id}/merge`, { method: 'POST', token, body: { into: pub2.id, ...body } })
  const projectOf = (id) => s.db.prepare('SELECT project_id FROM missions WHERE id=?').get(id).project_id
  const before = s.db.prepare('SELECT state, merged_into, updated_at FROM projects WHERE id=?').get(pub.id)

  const refused = await merge(agent.token, { convo_id: 'c2' })
  assert.equal(refused.status, 409)
  // The hidden mission blocks without being named.
  assert.deepEqual(refused.json, { error: 'conflict', blocked_by: 'private_missions' })
  assert.equal(projectOf(open.id), pub.id); assert.equal(projectOf(secret.id), pub.id)
  assert.deepEqual(s.db.prepare('SELECT state, merged_into, updated_at FROM projects WHERE id=?').get(pub.id), before, 'the source is untouched')
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM projects WHERE state='closed'").get().n, 0)

  // A Coordinator on the private device is under the same sieve.
  setCoordinatorConvoId(s.db, alice.id, 'secret')
  const fromPrivate = await merge(priv.token, { convo_id: 'secret' })
  assert.equal(fromPrivate.status, 409); assert.deepEqual(fromPrivate.json, { error: 'conflict', blocked_by: 'private_missions' })
  assert.equal(projectOf(secret.id), pub.id)

  const byUser = await merge(client)
  assert.equal(byUser.status, 200); assert.equal(byUser.json.merged.merged_into, pub2.id)
  assert.equal(projectOf(open.id), pub2.id); assert.equal(projectOf(secret.id), pub2.id)
})

test('a merge chain A into B then B into C: /lookup #A and GET /projects/A both land on C with merged_from', async (t) => {
  const { s, alice, client } = await fleet(t)
  const mk = async (title) => (await newProject(s, client, { title })).json.project
  const pa = await mk('A'); const pb = await mk('B'); const pc = await mk('C')
  const merge = (src, into) => s.http(`/projects/${src.id}/merge`, { method: 'POST', token: client, body: { into: into.id } })
  assert.equal((await merge(pa, pb)).status, 200)
  assert.equal((await merge(pb, pc)).status, 200)
  const look = await s.http(`/lookup?user=alice&num=${pa.num}`, { token: client })
  assert.deepEqual(look.json, { kind: 'project', id: pc.id, num: pc.num, title: pc.title, merged_from: pa.id, owner: { user_id: alice.id, name: 'alice' } })
  const read = await s.http(`/projects/${pa.id}`, { token: client })
  assert.equal(read.status, 200); assert.equal(read.json.project.id, pc.id)
  assert.deepEqual(read.json.merged_from, { id: pa.id, num: pa.num })
})

test('GET /projects/:id/feed: pages decisions, files and milestones; 400 on a bad kind, cursor or limit; 404 hidden; follows a merge; GET /projects rows carry the card fields', async (t) => {
  const { s, alice, agent, priv, client } = await fleet(t)
  const p = seedProject(s, alice, agent.deviceId)
  const m = (await startMission(s, agent.token, { project: p.id })).json.mission
  for (let i = 0; i < 3; i++) {
    await s.http('/milestones', { method: 'POST', token: agent.token, body: { convo_id: 'c1', kind: 'progress', title: `step ${i}` } })
  }
  const feed = (ref, query, token = client) => s.http(`/projects/${ref}/feed?${query}`, { token })
  const first = await feed(p.id, 'kind=milestones&limit=2')
  assert.equal(first.status, 200)
  assert.equal(first.json.kind, 'milestones'); assert.equal(first.json.total, 3)
  assert.deepEqual(first.json.rows.map((r) => r.title), ['step 2', 'step 1'])
  assert.equal(first.json.rows[0].mission_num, m.num)
  const second = await feed(p.num, `kind=milestones&limit=2&before=${encodeURIComponent(first.json.next_before)}`)
  assert.deepEqual(second.json.rows.map((r) => r.title), ['step 0']); assert.equal(second.json.next_before, null)
  assert.equal((await feed(p.id, 'kind=decisions')).json.total, 0)
  assert.equal((await feed(p.id, 'kind=files')).status, 200)
  for (const bad of ['', 'kind=bogus', 'kind=files&before=x', 'kind=files&limit=0', 'kind=files&limit=101', 'kind=files&limit=2.5']) {
    assert.equal((await feed(p.id, bad)).status, 400, bad)
  }
  assert.equal((await s.http(`/projects/${p.id}/feed?kind=files`, { method: 'POST', token: client, body: {} })).status, 404)
  const hidden = createProject(s.db, { userId: alice.id, deviceId: priv.deviceId, createdBy: 'agent', title: 'Hidden' }).project
  assert.equal((await feed(hidden.id, 'kind=files', agent.token)).status, 404)
  assert.equal((await feed(hidden.id, 'kind=files')).status, 200)
  const into = seedProject(s, alice, agent.deviceId, { title: 'Into' })
  mergeProject(s.db, { userId: alice.id, projectId: p.id, intoId: into.id, by: 'user' })
  const redirected = await feed(p.id, 'kind=milestones')
  assert.equal(redirected.status, 200); assert.equal(redirected.json.total, 3, 'the merge target now holds the mission')
  const list = await s.http('/projects', { token: client })
  const row = list.json.projects.find((x) => x.id === into.id)
  assert.equal(row.latest.title, 'step 2'); assert.equal(row.waiting_on, null); assert.equal(row.sessions_now, 1)
})

// The Coordinator's moves and merges are sieved like an ordinary agent's
// even when its own device is private: it never moves private work.
async function privateCoordinator(t) {
  const f = await fleet(t)
  const { s, alice, agent, priv } = f
  upsertConversation(s.db, { id: 'secret2', ownerUserId: alice.id, title: 'S2', agentDeviceId: priv.deviceId })
  setCoordinatorConvoId(s.db, alice.id, 'secret')
  const pub = (await newProject(s, agent.token, { title: 'Pub' })).json.project
  const pub2 = (await newProject(s, agent.token, { title: 'Pub2' })).json.project
  const hidden = (await newProject(s, priv.token, { title: 'Hidden', convo_id: 'secret2' })).json.project
  const hidden2 = (await newProject(s, priv.token, { title: 'Hidden2', convo_id: 'secret2' })).json.project
  const projectOf = (id) => s.db.prepare('SELECT project_id FROM missions WHERE id=?').get(id).project_id
  return { ...f, pub, pub2, hidden, hidden2, projectOf }
}

test('PATCH /missions/:id {project} by a Coordinator on a private device: a private-origin mission or project is 404; public work still moves; the device\'s other agents are unchanged', async (t) => {
  const { s, agent, priv, pub, pub2, hidden, hidden2, projectOf } = await privateCoordinator(t)
  const secretMission = (await s.http('/missions', { method: 'POST', token: priv.token, body: { title: 'Private work', convo_id: 'secret2', project: hidden.id } })).json.mission
  const openMission = (await startMission(s, agent.token, { project: pub.id })).json.mission
  const patch = (id, body) => s.http(`/missions/${id}`, { method: 'PATCH', token: priv.token, body })
  const coord = { convo_id: 'secret' }

  const moved = await patch(secretMission.id, { project: pub.id, ...coord })
  assert.equal(moved.status, 404, 'a private-origin mission is not the Coordinator\'s to move')
  assert.deepEqual(moved.json, { error: 'not_found' })
  assert.equal(projectOf(secretMission.id), hidden.id)
  assert.equal((await patch(secretMission.id, { project: hidden2.id, ...coord })).status, 404, 'not even between private projects')
  assert.equal((await patch(openMission.id, { project: hidden.id, ...coord })).status, 404, 'nothing is moved into a private-origin project')
  assert.equal((await patch(openMission.id, { project: `#${hidden.num}`, ...coord })).status, 404)
  assert.equal(projectOf(openMission.id), pub.id)

  const ok = await patch(openMission.id, { project: pub2.id, ...coord })
  assert.equal(ok.status, 200); assert.equal(ok.json.mission.project_id, pub2.id)

  // The rule is about moves: the Coordinator still writes a status on a
  // mission its own device can read.
  assert.equal((await patch(secretMission.id, { status: 'Going well', ...coord })).status, 200)

  // The same device, not as the Coordinator: naming another of its
  // conversations, or none, it files its own private work as before.
  const own = await patch(secretMission.id, { project: hidden2.id, convo_id: 'secret2' })
  assert.equal(own.status, 200); assert.equal(own.json.mission.project_id, hidden2.id)
  assert.equal((await patch(secretMission.id, { project: hidden.id })).status, 200)
  assert.equal((await patch(openMission.id, { project: hidden.id, convo_id: 'secret2' })).status, 200)
  assert.equal(projectOf(openMission.id), hidden.id)
})

test('POST /projects/:id/merge by a Coordinator on a private device: a private-origin project is 404 on either side; public projects still merge; the user still merges anything', async (t) => {
  const { s, priv, client, pub, pub2, hidden, hidden2 } = await privateCoordinator(t)
  const merge = (id, into, body = { convo_id: 'secret' }, token = priv.token) => s.http(`/projects/${id}/merge`, { method: 'POST', token, body: { into, ...body } })
  const closedCount = () => s.db.prepare("SELECT COUNT(*) AS n FROM projects WHERE state='closed'").get().n

  const asSource = await merge(hidden.id, pub.id)
  assert.equal(asSource.status, 404); assert.deepEqual(asSource.json, { error: 'not_found' })
  assert.equal((await merge(pub.id, hidden.id)).status, 404)
  assert.equal((await merge(pub.id, hidden.num)).status, 404)
  assert.equal((await merge(hidden.id, hidden2.id)).status, 404)
  assert.equal(closedCount(), 0, 'nothing written on a refusal')

  // Not the Coordinator: as before, an agent never merges at all.
  const other = await merge(hidden.id, hidden2.id, { convo_id: 'secret2' })
  assert.equal(other.status, 403); assert.equal(other.json.detail, 'not_coordinator')
  assert.equal((await merge(hidden.id, hidden2.id, {})).status, 403)

  const ok = await merge(pub.id, pub2.id)
  assert.equal(ok.status, 200); assert.equal(ok.json.merged.merged_into, pub2.id)

  const byUser = await merge(hidden.id, hidden2.id, {}, client)
  assert.equal(byUser.status, 200); assert.equal(byUser.json.merged.merged_into, hidden2.id)
})

test('a project\'s emoji and colour: set on create and PATCH, cleared, validated; a merge keeps the target\'s; the weekly page names them', async (t) => {
  const { s, agent, client } = await fleet(t)
  const plain = (await newProject(s, agent.token, { title: 'Plain' })).json.project
  assert.deepEqual([plain.emoji, plain.colour], ['', null])
  const made = await newProject(s, client, { title: 'Release notes', emoji: '📚', colour: 'yellow' })
  assert.equal(made.status, 201)
  const p = made.json.project
  assert.deepEqual([p.emoji, p.colour], ['📚', 'yellow'])
  const patch = (body, token = agent.token) => s.http(`/projects/${p.id}`, { method: 'PATCH', token, body })
  for (const bad of [{ colour: 'mauve' }, { colour: 3 }, { emoji: 'two words' }, { emoji: 'x'.repeat(17) }, { emoji: 3 }]) {
    assert.equal((await patch(bad)).status, 400, JSON.stringify(bad))
    assert.equal((await newProject(s, client, bad)).status, 400, JSON.stringify(bad))
  }
  for (const colour of ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink']) {
    assert.equal((await patch({ colour })).json.project.colour, colour)
  }
  const r = (await patch({ emoji: '🚀' }, client)).json.project
  assert.deepEqual([r.emoji, r.colour, r.title], ['🚀', 'pink', 'Release notes'], 'one edit leaves the rest alone')

  await startMission(s, agent.token, { project: p.id })
  const row = (await s.http('/projects', { token: client })).json.projects.find((x) => x.id === p.id)
  const detail = (await s.http(`/projects/${p.id}`, { token: client })).json.project
  for (const x of [row, detail]) assert.deepEqual([x.emoji, x.colour], ['🚀', 'pink'])
  const weeks = (await s.http('/timeline/projects', { token: client })).json
  assert.ok(JSON.stringify(weeks).includes(JSON.stringify({ id: p.id, num: p.num, title: 'Release notes', emoji: '🚀', colour: 'pink' })), JSON.stringify(weeks))

  const merged = await s.http(`/projects/${plain.id}/merge`, { method: 'POST', token: client, body: { into: p.id } })
  assert.deepEqual([merged.json.project.emoji, merged.json.project.colour], ['🚀', 'pink'])
  const target = (await newProject(s, client, { title: 'Bare target' })).json.project
  const into = await s.http(`/projects/${p.id}/merge`, { method: 'POST', token: client, body: { into: target.id } })
  assert.deepEqual([into.json.project.emoji, into.json.project.colour], ['', null], 'never the other project\'s')

  const q = (await newProject(s, client, { title: 'Q', emoji: '🚀', colour: 'red' })).json.project
  const cleared = await s.http(`/projects/${q.id}`, { method: 'PATCH', token: client, body: { emoji: '', colour: null } })
  assert.deepEqual([cleared.json.project.emoji, cleared.json.project.colour], ['', null])

  // null is "none" for the emoji too, on an edit and on a create; it reads back as ''.
  assert.equal((await s.http(`/projects/${q.id}`, { method: 'PATCH', token: client, body: { emoji: '🚀' } })).json.project.emoji, '🚀')
  const none = await s.http(`/projects/${q.id}`, { method: 'PATCH', token: client, body: { emoji: null } })
  assert.deepEqual([none.status, none.json.project.emoji], [200, ''])
  const bare = await newProject(s, client, { title: 'Bare', emoji: null, colour: null })
  assert.deepEqual([bare.status, bare.json.project.emoji, bare.json.project.colour], [201, '', null])
})

test('POST/PATCH /projects {lane}: a boolean, set by any agent or client, sent on every row; anything else is 400, and a mission takes none', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const made = await s.http('/projects', { method: 'POST', token: agent.token, body: { title: 'Weekly releases', lane: true } })
  assert.equal(made.status, 201); assert.equal(made.json.project.lane, true)
  const goal = seedProject(s, alice, agent.deviceId)
  const patch = (id, body, token = agent.token) => s.http(`/projects/${id}`, { method: 'PATCH', token, body })
  const marked = await patch(goal.num, { lane: true })
  assert.equal(marked.status, 200); assert.equal(marked.json.project.lane, true); assert.equal(marked.json.project.title, goal.title)
  const unmarked = await patch(goal.num, { lane: false }, client)
  assert.equal(unmarked.status, 200); assert.equal(unmarked.json.project.lane, false)
  const rows = (await s.http('/projects', { token: client })).json.projects
  assert.deepEqual(rows.map((p) => [p.title, p.lane]), [['Promo launch', false], ['Weekly releases', true]])
  for (const bad of [1, 0, 'true', null, {}]) {
    assert.equal((await patch(goal.num, { lane: bad })).status, 400, JSON.stringify(bad))
    assert.equal((await s.http('/projects', { method: 'POST', token: agent.token, body: { title: 'x', lane: bad } })).status, 400, JSON.stringify(bad))
  }
  const m = (await startMission(s, agent.token, { project: goal.id })).json.mission
  assert.equal((await s.http(`/missions/${m.id}`, { method: 'PATCH', token: agent.token, body: { lane: true } })).status, 400)
  closeProject(s.db, { userId: alice.id, projectId: goal.id, by: 'user', summary: 'x' })
  assert.equal((await patch(goal.num, { lane: true })).status, 409)
})
