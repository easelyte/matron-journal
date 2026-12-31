import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { pinDevicePrivate } from '../src/db.js'
import { upsertConversation } from '../src/journal.js'
import { createProject } from '../src/projects.js'
import { addComment } from '../src/items.js'
import { canReadBlob } from '../src/visibility.js'
import { PICTURE_SQL } from '../src/shared-projects.js'

// "Shared with you" on Projects: what GET /missions?scope=shared (and the
// shared detail) add for a grantee — the owner's project, the grantee's
// own Needs-you count and the access level — while closed shares stay
// listed. Over real HTTP: alice owns, bob receives.
const post = (body) => ({ method: 'POST', body })

async function world(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const aliceBox = createAgent(s.db, alice.id, 'alice-box')
  const alicePriv = createAgent(s.db, alice.id, 'alice-private')
  pinDevicePrivate(s.db, alicePriv.deviceId, true)
  const bobBox = createAgent(s.db, bob.id, 'bob-box')
  upsertConversation(s.db, { id: 'work', ownerUserId: alice.id, title: 'Work', agentDeviceId: aliceBox.deviceId })
  upsertConversation(s.db, { id: 'work2', ownerUserId: alice.id, title: 'Work 2', agentDeviceId: aliceBox.deviceId })
  upsertConversation(s.db, { id: 'work3', ownerUserId: alice.id, title: 'Work 3', agentDeviceId: aliceBox.deviceId })
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'Secret', agentDeviceId: alicePriv.deviceId })
  upsertConversation(s.db, { id: 'bobwork', ownerUserId: bob.id, title: 'Bob', agentDeviceId: bobBox.deviceId })
  const login = async (name) => (await s.http('/login', { method: 'POST', body: { username: name, password: 'pw', device_name: `${name}-phone` } })).json.token
  const http = (token) => (p, opts = {}) => s.http(p, { token, ...opts })
  const w = {
    s, alice, bob, aliceBox, alicePriv,
    aliceAgent: http(aliceBox.token), bobAgent: http(bobBox.token),
    alicePhone: http(await login('alice')), bobPhone: http(await login('bob')),
  }
  const r = await w.alicePhone('/contacts', post({ user: 'bob' }))
  assert.equal(r.status, 201)
  const theirs = (await w.bobPhone('/contacts')).json.contacts[0]
  assert.equal((await w.bobPhone(`/contacts/${theirs.id}/answer`, post({ decision: 'approve' }))).status, 200)
  return w
}

const project = (w, title, extra = {}) =>
  createProject(w.s.db, { userId: w.alice.id, deviceId: w.aliceBox.deviceId, createdBy: 'agent', title, ...extra }).project

async function mission(w, { convo = 'work', title, project: p = null }) {
  const r = await w.aliceAgent('/missions', post({ convo_id: convo, title, ...(p ? { project: p.id } : {}) }))
  assert.equal(r.status, 201)
  return r.json.mission
}

async function share(w, m, level) {
  const g = await w.alicePhone(`/missions/${m.id}/shares`, post({ contact: 'bob', level }))
  assert.equal(g.status, 201)
  assert.equal((await w.bobPhone(`/grants/${g.json.grant.id}/answer`, post({ decision: 'approve' }))).status, 200)
  return g.json.grant.id
}

const shared = async (w) => (await w.bobPhone('/missions?scope=shared')).json.missions
const byTitle = (rows, title) => rows.find((m) => m.title === title)

test('a shared row names the owner\'s project: id, number and title, never its status', async (t) => {
  const w = await world(t)
  const p = project(w, 'Mobile app')
  const fields = { health: 'risk', due: '2026-04-30' }
  assert.equal((await w.alicePhone(`/projects/${p.id}`, {
    method: 'PATCH', body: { status: 'Onboarding is being redesigned. Push opt-in is up.', ...fields },
  })).status, 200)
  const a = await mission(w, { title: 'Onboarding', project: p })
  const loose = await mission(w, { convo: 'work2', title: 'Loose' })
  for (const m of [a, loose]) {
    assert.equal((await w.alicePhone(`/missions/${m.id}`, {
      method: 'PATCH', body: { ...fields, plan: [{ title: 'Run a trial' }] },
    })).status, 200)
  }
  await share(w, a, 'contribute')
  await share(w, loose, 'read')
  // A new mission is filed in a project of its own; this one is taken out.
  w.s.db.prepare('UPDATE missions SET project_id=NULL WHERE id=?').run(loose.id)

  const rows = await shared(w)
  const row = byTitle(rows, 'Onboarding')
  assert.deepEqual(row.owner_project, { id: p.id, num: p.num, title: 'Mobile app', media: null })
  assert.ok(!JSON.stringify(rows).includes('Push opt-in'), 'the project status stays home')
  // The owner's own filing fields stay as before: never the grantee's project.
  assert.equal(row.project_id, null)
  assert.equal(row.project_num, null)
  assert.equal(byTitle(rows, 'Loose').owner_project, null, 'a mission in no project')
  // The shared detail carries the same summary.
  const detail = (await w.bobPhone(`/missions/${a.id}`)).json.mission
  assert.deepEqual(detail.owner_project, row.owner_project)
  const looseDetail = (await w.bobPhone(`/missions/${loose.id}`)).json.mission
  assert.equal(detail.plan, null)
  assert.equal(looseDetail.plan, null)
  assert.ok(rows.every((m) => !('plan' in m)))
  assert.equal((await w.bobPhone(`/missions/${a.id}/files`)).status, 403)
  assert.equal((await w.bobPhone(`/missions/${loose.id}/files`)).status, 403)
  for (const m of [row, byTitle(rows, 'Loose'), detail, looseDetail]) {
    for (const key of ['health', 'health_by', 'due', 'due_by']) assert.equal(m[key], null, key)
    for (const key of ['health_device_id', 'due_device_id', 'plan_device_id']) assert.ok(!(key in m), key)
  }
})

test('the owner\'s project is withheld when it was born on a private box', async (t) => {
  const w = await world(t)
  const hidden = project(w, 'Hidden')
  const quiet = project(w, 'Quiet')
  w.s.db.prepare("UPDATE projects SET status='Secret plan.', status_by='agent', status_device_id=?, status_updated_at=1 WHERE id=?")
    .run(w.alicePriv.deviceId, quiet.id)
  const a = await mission(w, { title: 'In hidden', project: hidden })
  const b = await mission(w, { convo: 'work2', title: 'In quiet', project: quiet })
  await share(w, a, 'read')
  await share(w, b, 'read')
  // Born on what is now a private box.
  w.s.db.prepare('UPDATE projects SET origin_device_id=? WHERE id=?').run(w.alicePriv.deviceId, hidden.id)
  const rows = await shared(w)
  assert.equal(byTitle(rows, 'In hidden').owner_project, null)
  assert.deepEqual(byTitle(rows, 'In quiet').owner_project, { id: quiet.id, num: quiet.num, title: 'Quiet', media: null })
  assert.ok(!JSON.stringify(rows).includes('Secret plan'))
})

test('the project\'s picture crosses only when the grantee may already read it', async (t) => {
  const w = await world(t)
  const p = project(w, 'Mobile app')
  const a = await mission(w, { title: 'Shared one', project: p })
  const b = await mission(w, { convo: 'work2', title: 'Not shared', project: p })
  await share(w, a, 'read')
  const blob = (id) => w.s.db.prepare("INSERT INTO blobs(id, owner_user_id, content_type, size, sha256, disk_path, created_at) VALUES(?,?,'image/png',4,'s','p',0)").run(id, w.alice.id)
  const attach = async (m, convo, id, at) => {
    const it = (await w.aliceAgent('/items', post({ convo_id: convo, kind: 'task', title: `Shot ${id}` }))).json.item
    w.s.db.prepare('UPDATE items SET mission_id=? WHERE id=?').run(m.id, it.id)
    blob(id)
    addComment(w.s.db, { userId: w.alice.id, itemId: it.id, author: 'agent', deviceId: w.aliceBox.deviceId, attachments: [{ blob_ref: id, mime: 'image/png', name: `${id}.png`, size: 4 }], now: at })
  }
  // Only a picture on the mission bob cannot read: none.
  await attach(b, 'work2', 'blob-private', 1_000)
  assert.equal(byTitle(await shared(w), 'Shared one').owner_project.media, null)
  // The newest picture bob may read, even when a newer one is not his.
  await attach(a, 'work', 'blob-shared', 2_000)
  await attach(b, 'work2', 'blob-private2', 3_000)
  assert.deepEqual(byTitle(await shared(w), 'Shared one').owner_project.media, { blob_id: 'blob-shared', content_type: 'image/png', name: 'blob-shared.png' })
  assert.ok(!JSON.stringify(await shared(w)).includes('blob-private'))
  // A picture on an owner-only item of the shared mission is not bob's either.
  const own = (await w.aliceAgent('/items', post({ convo_id: 'work', kind: 'task', title: 'Own shot', private: true }))).json.item
  w.s.db.prepare('UPDATE items SET mission_id=? WHERE id=?').run(a.id, own.id)
  blob('blob-own')
  addComment(w.s.db, { userId: w.alice.id, itemId: own.id, author: 'agent', deviceId: w.aliceBox.deviceId, attachments: [{ blob_ref: 'blob-own', mime: 'image/png', name: 'blob-own.png', size: 4 }], now: 4_000 })
  const media = byTitle(await shared(w), 'Shared one').owner_project.media
  assert.equal(media.blob_id, 'blob-shared')
  assert.ok(canReadBlob(w.s.db, w.bob.id, media.blob_id), 'one bob can already open')
})

test('access reads the grant\'s level on every shared row', async (t) => {
  const w = await world(t)
  const a = await mission(w, { title: 'Edit me' })
  const b = await mission(w, { convo: 'work2', title: 'Read me' })
  await share(w, a, 'contribute')
  await share(w, b, 'read')
  const rows = await shared(w)
  assert.equal(byTitle(rows, 'Edit me').access, 'contribute')
  assert.equal(byTitle(rows, 'Read me').access, 'read')
  assert.equal((await w.bobPhone(`/missions/${a.id}`)).json.mission.access, 'contribute')
})

test('for_you counts the contributor\'s own items the owner\'s side has answered last', async (t) => {
  const w = await world(t)
  const a = await mission(w, { title: 'Catering' })
  await share(w, a, 'contribute')
  const filed = await w.bobAgent('/items', post({ mission: a.id, kind: 'question', title: 'Vegetarian option?', convo_id: 'bobwork' }))
  assert.equal(filed.status, 201)
  const it = filed.json.item
  // alice's own waiting question is hers, not bob's.
  await w.aliceAgent('/items', post({ convo_id: 'work', kind: 'question', title: 'Which caterer?' }))
  assert.equal(byTitle(await shared(w), 'Catering').for_you, 0, 'filed and not yet answered')
  assert.equal(byTitle(await shared(w), 'Catering').needs_you, 0, 'needs_you is unchanged')

  assert.equal((await w.aliceAgent(`/items/${it.id}/comments`, post({ body: 'Yes, one.' }))).status, 201)
  assert.equal(byTitle(await shared(w), 'Catering').for_you, 1, 'the owner\'s side answered: bob\'s turn')
  assert.equal((await w.bobPhone(`/missions/${a.id}`)).json.mission.for_you, 1)

  assert.equal((await w.bobAgent(`/items/${it.id}/comments`, post({ body: 'Thanks, noted.', convo_id: 'bobwork' }))).status, 201)
  assert.equal(byTitle(await shared(w), 'Catering').for_you, 0, 'bob answered back')

  await w.alicePhone(`/items/${it.id}/comments`, post({ body: 'And dessert?' }))
  assert.equal(byTitle(await shared(w), 'Catering').for_you, 1)
  await w.alicePhone(`/items/${it.id}/close`, post({ resolution: 'answered' }))
  assert.equal(byTitle(await shared(w), 'Catering').for_you, 0, 'a closed item waits on nobody')
})

test('a read grantee\'s for_you is always 0, even for an item filed while contributing', async (t) => {
  const w = await world(t)
  const a = await mission(w, { title: 'Catering' })
  const gid = await share(w, a, 'contribute')
  const it = (await w.bobAgent('/items', post({ mission: a.id, kind: 'question', title: 'Vegetarian?', convo_id: 'bobwork' }))).json.item
  await w.aliceAgent(`/items/${it.id}/comments`, post({ body: 'Yes.' }))
  assert.equal(byTitle(await shared(w), 'Catering').for_you, 1)
  w.s.db.prepare("UPDATE grants SET level='read' WHERE id=?").run(gid)
  const row = byTitle(await shared(w), 'Catering')
  assert.equal(row.access, 'read')
  assert.equal(row.for_you, 0)
})

test('a share its owner closed stays listed, state closed with its closing time', async (t) => {
  const w = await world(t)
  const p = project(w, 'Infra')
  const a = await mission(w, { title: 'Log retention', project: p })
  const b = await mission(w, { convo: 'work2', title: 'Staging move', project: p })
  await share(w, a, 'read')
  await share(w, b, 'contribute')
  assert.equal((await w.alicePhone(`/missions/${a.id}/close`, post({ summary: 'Policy agreed.' }))).status, 200)
  const rows = await shared(w)
  const closed = byTitle(rows, 'Log retention')
  assert.equal(closed.state, 'closed')
  assert.equal(typeof closed.closed_at, 'number')
  assert.equal(closed.owner_project.id, p.id, 'still under its project')
  assert.equal(closed.access, 'read')
  assert.equal(byTitle(rows, 'Staging move').state, 'open')
  // A revoked share is gone, not finished.
  const g = (await w.alicePhone('/grants?direction=out')).json.grants.find((x) => x.mission?.id === b.id)
  assert.equal((await w.alicePhone(`/grants/${g.id}`, { method: 'DELETE' })).status, 200)
  assert.equal(byTitle(await shared(w), 'Staging move'), undefined)
})

test('an org-visible row reads as read access, with no project and nothing for you', async (t) => {
  const w = await world(t)
  // The org rule: both are members of the repo's org, and the mission's
  // conversation is on that repo.
  const db = w.s.db
  db.prepare("UPDATE conversations SET repo_scope='acme' WHERE id='work3'").run()
  for (const u of [w.alice, w.bob]) {
    db.prepare("INSERT INTO github_accounts(user_id, github_id, login, token, state, linked_at) VALUES(?,?,?,'t','ok',1)").run(u.id, 1000 + u.id, u.name)
    db.prepare("INSERT INTO github_orgs(user_id, scope) VALUES(?, 'acme')").run(u.id)
  }
  const p = project(w, 'Site')
  const m = await mission(w, { convo: 'work3', title: 'Org mission', project: p })
  assert.equal((await w.alicePhone(`/missions/${m.id}`, {
    method: 'PATCH', body: { health: 'on', due: '2026-05-01', plan: [{ title: 'Run a trial' }] },
  })).status, 200)
  const rows = await shared(w)
  const row = byTitle(rows, 'Org mission')
  assert.ok(row, 'listed through the org rule')
  assert.equal(row.shared_via, undefined)
  assert.equal(row.access, 'read')
  assert.equal(row.for_you, 0)
  assert.equal(row.owner_project, null, 'projects are not shared through the org rule')
  const detail = (await w.bobPhone(`/missions/${m.id}`)).json.mission
  assert.ok(!('plan' in row))
  assert.equal(detail.plan, null)
  assert.equal((await w.bobPhone(`/missions/${m.id}/files`)).status, 403)
  for (const sharedRow of [row, detail]) {
    for (const key of ['health', 'health_by', 'due', 'due_by']) assert.equal(sharedRow[key], null, key)
    for (const key of ['health_device_id', 'due_device_id', 'plan_device_id']) assert.ok(!(key in sharedRow), key)
  }
})

test('a project status that names a mission not shared never reaches the grantee', async (t) => {
  const w = await world(t)
  const p = project(w, 'Launch')
  const a = await mission(w, { title: 'Venue', project: p })
  await mission(w, { convo: 'work2', title: 'Quiet acquisition', project: p })
  await w.alicePhone(`/projects/${p.id}`, { method: 'PATCH', body: { status: 'Quiet acquisition closes Friday. Venue is booked.' } })
  await share(w, a, 'read')
  const seen = JSON.stringify([await shared(w), (await w.bobPhone(`/missions/${a.id}`)).json])
  assert.ok(!seen.includes('Quiet acquisition'))
  assert.ok(!seen.includes('closes Friday'))
  assert.equal(byTitle(await shared(w), 'Venue').owner_project.title, 'Launch')
})

test('for_you ignores a reply the grantee\'s thread does not show (an agent on a private box)', async (t) => {
  const w = await world(t)
  const a = await mission(w, { title: 'Catering' })
  await share(w, a, 'contribute')
  const it = (await w.bobAgent('/items', post({ mission: a.id, kind: 'question', title: 'Vegetarian?', convo_id: 'bobwork' }))).json.item
  // alice's private box answers: bob's thread does not show it, so it is not his turn.
  addComment(w.s.db, { userId: w.alice.id, itemId: it.id, author: 'agent', deviceId: w.alicePriv.deviceId, body: 'Private note.', now: Date.now() + 1000 })
  assert.equal(byTitle(await shared(w), 'Catering').for_you, 0)
  // A visible reply after it does count.
  addComment(w.s.db, { userId: w.alice.id, itemId: it.id, author: 'agent', deviceId: w.aliceBox.deviceId, body: 'Yes.', now: Date.now() + 2000 })
  assert.equal(byTitle(await shared(w), 'Catering').for_you, 1)
})

test('a mission visible through the org rule and a share: listed once, with the share\'s access, project and count', async (t) => {
  const w = await world(t)
  const db = w.s.db
  db.prepare("UPDATE conversations SET repo_scope='acme' WHERE id='work3'").run()
  for (const u of [w.alice, w.bob]) {
    db.prepare("INSERT INTO github_accounts(user_id, github_id, login, token, state, linked_at) VALUES(?,?,?,'t','ok',1)").run(u.id, 1000 + u.id, u.name)
    db.prepare("INSERT INTO github_orgs(user_id, scope) VALUES(?, 'acme')").run(u.id)
  }
  const p = project(w, 'Site')
  const m = await mission(w, { convo: 'work3', title: 'Both ways', project: p })
  await share(w, m, 'contribute')
  const rows = (await shared(w)).filter((r) => r.id === m.id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].shared_via, undefined, 'listed through the org rule')
  assert.equal(rows[0].access, 'contribute')
  assert.equal(rows[0].owner_project.id, p.id)
  const it = (await w.bobAgent('/items', post({ mission: m.id, kind: 'question', title: 'Font?', convo_id: 'bobwork' }))).json.item
  await w.aliceAgent(`/items/${it.id}/comments`, post({ body: 'Inter.' }))
  assert.equal(byTitle(await shared(w), 'Both ways').for_you, 1)
})

test('a blocked contact: the share and its project are gone from the list and the detail', async (t) => {
  const w = await world(t)
  const p = project(w, 'Launch')
  const a = await mission(w, { title: 'Venue', project: p })
  await share(w, a, 'contribute')
  assert.equal((await shared(w)).length, 1)
  const theirs = (await w.bobPhone('/contacts')).json.contacts[0]
  assert.equal((await w.bobPhone(`/contacts/${theirs.id}/block`, post({}))).status, 200)
  assert.deepEqual(await shared(w), [])
  assert.equal((await w.bobPhone(`/missions/${a.id}`)).status, 404)
})

test('the picture is one query, reading missions, items and comments through their indexes', async (t) => {
  const w = await world(t)
  const plan = w.s.db.prepare(`EXPLAIN QUERY PLAN ${PICTURE_SQL()}`).all({ project: 'pj_x', owner: w.alice.id, viewer: w.bob.id })
  const text = plan.map((r) => r.detail).join('\n')
  assert.match(text, /SEARCH m USING INDEX idx_missions_project/)
  assert.match(text, /SEARCH i USING INDEX idx_items_mission/)
  assert.match(text, /SEARCH ic USING INDEX idx_item_comments_item/)
  assert.doesNotMatch(text, /SCAN (m|i|ic)\b/)
})

test('the owner\'s project carries its emoji and colour, left out while unset', async (t) => {
  const w = await world(t)
  const p = project(w, 'Mobile app')
  await share(w, await mission(w, { title: 'Onboarding', project: p }), 'read')
  assert.deepEqual(byTitle(await shared(w), 'Onboarding').owner_project, { id: p.id, num: p.num, title: 'Mobile app', media: null })
  assert.equal((await w.alicePhone(`/projects/${p.id}`, { method: 'PATCH', body: { emoji: '📱', colour: 'teal' } })).status, 200)
  assert.deepEqual(byTitle(await shared(w), 'Onboarding').owner_project, { id: p.id, num: p.num, title: 'Mobile app', emoji: '📱', colour: 'teal', media: null })
})
