import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { setDeviceFeatures } from '../src/db.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { setNoticesEnabled } from '../src/settings.js'
import { insertIntegration } from '../src/integrations.js'
import { WITHHELD_TEXT } from '../src/integration-text.js'
import { userTimeZone, weekStartOf, formatWeekKey } from '../src/timeline.js'
import { writeWeekEntries } from '../src/week-stories.js'
import { CANARY, hasCanary, fileIntegrationItem, moveItem } from './integration-fixtures.js'

// Every read route that returns item text, called as each kind of reader
// over one integration item carrying a canary in every field it wrote. The
// whole response body is scanned, so a route needs no per-field knowledge.

const HOUR = 3600000
const SOURCE = { type: 'integration', slug: 'ci', display_name: 'CI' }

async function world(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const bobBox = createAgent(s.db, bob.id, 'bob-box')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
  setCoordinatorConvoId(s.db, alice.id, 'coord')
  // Items awaiting the user are then raised by the unseen list too.
  setNoticesEnabled(s.db, alice.id, false)
  const login = async (name) => (await s.http('/login', { method: 'POST', body: { username: name, password: 'pw', device_name: `${name}-phone` } })).json
  const phone = await login('alice')
  const bobPhone = (await login('bob')).token
  const integ = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  const mission = (await s.http('/missions', { method: 'POST', token: box.token, body: { convo_id: 'coord', title: 'Launch', attach: false } })).json.mission
  // Filed two hours ago (the unseen list waits half an hour), the first one
  // tapped by the user and put on the mission.
  const filed = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id, ago: 2 * HOUR })
  const quiet = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id, ago: 2 * HOUR, tap: false })
  s.db.prepare('UPDATE items SET mission_id=? WHERE id=?').run(mission.id, filed.item.id)
  // A third one answered by the tap and closed: a decision on the project.
  const decided = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id, ago: 2 * HOUR })
  s.db.prepare("UPDATE items SET mission_id=?, state='closed', resolution='answered', awaiting=NULL, closed_at=? WHERE id=?").run(mission.id, Date.now() - HOUR, decided.item.id)
  const frame = (on) => setDeviceFeatures(s.db, box.deviceId, on ? ['integration_framing'] : null)
  const move = () => { for (const it of [filed, quiet, decided]) moveItem(s.db, it.item.id, 'coord', box.deviceId) }
  return { s, alice, bob, box, bobBox, phone: phone.token, bobPhone, integ, mission, filed, quiet, decided, frame, move }
}

// Every read of alice's that returns item text, by route name.
async function reads(w, token, { agent = false } = {}) {
  const { s, filed, mission } = w
  const get = (p) => s.http(p, { token })
  const raw = agent ? '?raw=1' : ''
  const tz = userTimeZone(s.db, w.alice.id)
  const week = formatWeekKey(weekStartOf(Date.now(), tz), tz)
  const out = {
    list: await get('/items'),
    list_open: await get('/items?state=open&kind=question'),
    item: await get(`/items/${filed.item.id}`),
    item_by_num: await get(`/items/${filed.item.num}`),
    mission: await get(`/missions/${mission.id}`),
    projects: await get('/projects'),
    project: await get(`/projects/${mission.project_id}`),
    timeline_project: await get(`/timeline/projects/${mission.project_id}${raw}`),
    timeline_week: await get(`/timeline/weeks/${week}${raw}`),
    decisions: await get(`/projects/${mission.project_id}/feed?kind=decisions`),
    search_all: await get(`/search/all?q=${CANARY}`),
    lookup: await get(`/lookup?user=alice&num=${filed.item.num}`),
  }
  if (agent) out.unseen = await get('/unseen?convo_id=coord&importance=all')
  return out
}

const withCanary = (r) => Object.entries(r).filter(([, res]) => hasCanary(res.json)).map(([k]) => k).sort()

test('a feed-owned integration item: clients read it tagged; no agent reads it at all, framing or not', async (t) => {
  const w = await world(t)
  const client = await reads(w, w.phone)
  for (const [k, res] of Object.entries(client)) assert.equal(res.status, 200, k)
  assert.deepEqual(withCanary(client), Object.keys(client).sort(), 'the client reads every route with the text')
  assert.deepEqual(client.item.json.item.source, SOURCE)
  assert.equal('filed_by_device_id' in client.item.json.item, false)
  const [comment, tap] = client.item.json.comments
  assert.deepEqual(comment.source, SOURCE); assert.deepEqual(tap.source, SOURCE)
  assert.equal('source_device_id' in comment, false)
  assert.deepEqual(client.list.json.items.find((i) => i.id === w.filed.item.id).source, SOURCE)
  assert.deepEqual(client.mission.json.items[0].source, SOURCE)
  assert.deepEqual(client.lookup.json.source, SOURCE)
  assert.ok(client.search_all.json.results.some((r) => r.id === w.filed.item.id && r.source?.slug === 'ci'))
  for (const on of [false, true]) {
    w.frame(on)
    const agent = await reads(w, w.box.token, { agent: true })
    assert.deepEqual(withCanary(agent), [], `framing ${on}: no route carries the text`)
    // The direct lookups of the item answer as if it did not exist; every
    // collection read answers normally, without it.
    const lookups = ['item', 'item_by_num', 'lookup']
    for (const [k, res] of Object.entries(agent)) assert.equal(res.status, lookups.includes(k) ? 404 : 200, `framing ${on}: ${k}`)
    assert.equal(agent.list.json.items.some((i) => i.id === w.filed.item.id), false)
    assert.equal(agent.mission.json.items.length, 0)
    assert.equal(agent.project.json.needs_you.length, 0)
    assert.equal(agent.timeline_project.json.needs_you.length, 0)
    assert.equal(agent.decisions.json.rows.length, 0)
    assert.equal(agent.unseen.json.entries.some((e) => e.item_id === w.quiet.item.id), false)
    // Not a write target either.
    assert.equal((await w.s.http(`/items/${w.filed.item.id}/comments`, { method: 'POST', token: w.box.token, body: { body: 'hi' } })).status, 404)
  }
})

test('moved to the Coordinator: its framing agent reads it tagged, an agent without the feature reads placeholders', async (t) => {
  const w = await world(t)
  w.move()
  w.frame(true)
  const framed = await reads(w, w.box.token, { agent: true })
  for (const [k, res] of Object.entries(framed)) assert.equal(res.status, 200, k)
  assert.deepEqual(withCanary(framed), Object.keys(framed).sort(), 'every route carries the text to a framing agent')
  assert.deepEqual(framed.item.json.item.source, SOURCE)
  assert.ok(framed.item.json.comments.every((c) => c.source?.slug === 'ci'))
  assert.deepEqual(framed.unseen.json.entries.find((e) => e.item_id === w.quiet.item.id).source, SOURCE)
  w.frame(false)
  const old = await reads(w, w.box.token, { agent: true })
  for (const [k, res] of Object.entries(old)) assert.equal(res.status, 200, k)
  assert.deepEqual(withCanary(old), [], 'no route carries the text to an agent without the feature')
  assert.equal(old.item.json.item.title, WITHHELD_TEXT)
  assert.deepEqual(old.item.json.item.source, SOURCE)
  assert.equal(old.item.json.comments[0].body, WITHHELD_TEXT)
  assert.equal(old.mission.json.items[0].title, WITHHELD_TEXT)
  assert.equal(old.lookup.json.title, WITHHELD_TEXT)
  assert.equal(old.decisions.json.rows[0].answer, WITHHELD_TEXT)
  assert.ok(old.unseen.json.entries.some((e) => e.item_id === w.quiet.item.id && e.source?.slug === 'ci'))
  // Write replies echo the item through the same choke point.
  const patched = await w.s.http(`/items/${w.filed.item.id}`, { method: 'PATCH', token: w.box.token, body: { awaiting: 'user' } })
  assert.equal(patched.status, 200); assert.equal(hasCanary(patched.json), false); assert.deepEqual(patched.json.item.source, SOURCE)
  const commented = await w.s.http(`/items/${w.filed.item.id}/comments`, { method: 'POST', token: w.box.token, body: { body: 'on it' } })
  assert.equal(commented.status, 201); assert.equal(hasCanary(commented.json), false)
  assert.equal('source' in commented.json.comment, false, 'the agent\'s own comment is untagged')
  const ranked = await w.s.http(`/items/${w.filed.item.id}/rank`, { method: 'POST', token: w.box.token, body: { position: 'top' } })
  assert.equal(ranked.status, 200); assert.equal(hasCanary(ranked.json), false)
})

test('a contact on a granted mission: their app reads the text tagged, their agent reads placeholders', async (t) => {
  const w = await world(t)
  w.move()
  const { s, alice, bob } = w
  const asked = await s.http('/contacts', { method: 'POST', token: w.phone, body: { user: 'bob' } })
  const theirs = (await s.http('/contacts', { token: w.bobPhone })).json.contacts[0]
  await s.http(`/contacts/${theirs.id}/answer`, { method: 'POST', token: w.bobPhone, body: { decision: 'approve' } })
  const now = Date.now()
  s.db.prepare(`INSERT INTO grants(id, owner_user_id, subject_kind, subject_id, contact_id, level, state, created_at, updated_at)
    VALUES('gr_test', ?, 'mission', ?, ?, 'read', 'active', ?, ?)`).run(alice.id, w.mission.id, asked.json.contact.id, now, now)
  setDeviceFeatures(s.db, w.bobBox.deviceId, ['integration_framing'])
  for (const [token, isAgent] of [[w.bobPhone, false], [w.bobBox.token, true]]) {
    const get = (p) => s.http(p, { token })
    const r = {
      item: await get(`/items/${w.filed.item.id}`),
      shared: await get('/items?scope=shared'),
      mission: await get(`/missions/${w.mission.id}`),
    }
    for (const [k, res] of Object.entries(r)) assert.equal(res.status, 200, `${k} (${isAgent ? 'agent' : 'app'})`)
    assert.deepEqual(withCanary(r), isAgent ? [] : ['item', 'mission', 'shared'])
    assert.deepEqual(r.item.json.item.source, SOURCE)
    assert.ok(r.shared.json.items.some((i) => i.id === w.filed.item.id && i.source?.slug === 'ci'))
    if (isAgent) assert.equal(r.mission.json.items[0].title, WITHHELD_TEXT)
  }
  assert.equal(bob.id !== alice.id, true)
})

test('feeds and their events reach no agent search, unseen or snapshot; clients still find them', async (t) => {
  const w = await world(t)
  w.frame(true)
  append(w.s.db, { userId: w.alice.id, convoId: w.integ.feedConvoId, sender: 'integration:CI', type: 'text', payload: { body: `${CANARY} build failed` } })
  const client = await w.s.http(`/search?q=${CANARY}`, { token: w.phone })
  assert.ok(hasCanary(client.json), 'a client finds the feed message')
  const agentReads = {
    search: await w.s.http(`/search?q=${CANARY}`, { token: w.box.token }),
    chats: await w.s.http(`/search?q=${CANARY}&mode=chats`, { token: w.box.token }),
    recent: await w.s.http(`/search?q=${CANARY}&mode=recent`, { token: w.box.token }),
    search_all: await w.s.http(`/search/all?q=${CANARY}`, { token: w.box.token }),
    unseen: await w.s.http('/unseen?convo_id=coord&importance=all&older_than_ms=0', { token: w.box.token }),
    snapshot: await w.s.http('/snapshot', { token: w.box.token }),
  }
  for (const [k, res] of Object.entries(agentReads)) {
    assert.equal(res.status, 200, k)
    assert.equal(hasCanary(res.json), false, k)
    assert.equal(JSON.stringify(res.json).includes(w.integ.feedConvoId), false, `${k} does not name the feed`)
  }
  const seq = w.s.db.prepare('SELECT seq FROM events WHERE convo_id=? ORDER BY seq DESC LIMIT 1').get(w.integ.feedConvoId).seq
  const around = await w.s.http(`/convo/${w.integ.feedConvoId}/messages?around_seq=${seq}`, { token: w.box.token })
  assert.equal(around.status, 404)
})

test('an agent\'s own item reads exactly as before: no source, no internal columns', async (t) => {
  const w = await world(t)
  const r = await w.s.http('/items', { method: 'POST', token: w.box.token, body: { kind: 'question', title: 'Which?', convo_id: 'coord', actions: ['A', 'B'] } })
  assert.equal(r.status, 201)
  assert.equal('source' in r.json.item, false)
  await w.s.http(`/items/${r.json.item.id}/comments`, { method: 'POST', token: w.phone, body: { action: 'A' } })
  for (const token of [w.phone, w.box.token]) {
    const got = await w.s.http(`/items/${r.json.item.id}`, { token })
    assert.equal(got.status, 200)
    for (const k of ['source', 'filed_by_device_id', 'pending_owner', 'owner_convo_id']) assert.equal(k in got.json.item, false, k)
    for (const c of got.json.comments) for (const k of ['source', 'source_device_id']) assert.equal(k in c, false, k)
    const listed = (await w.s.http('/items', { token })).json.items.find((i) => i.id === r.json.item.id)
    assert.equal('source' in listed, false)
  }
})

test('a feed-owned item\'s attachments and counts reach no agent; clients, and agents once it moves, see both', async (t) => {
  const w = await world(t)
  const { s, mission } = w
  // A picture on the integration's comment, in the files roll-up.
  const shot = [{ blob_ref: 'bl_shot', name: 'shot.png', mime: 'image/png', size: 10 }]
  s.db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(shot), w.filed.comment.id)
  const tz = userTimeZone(s.db, w.alice.id)
  const week = formatWeekKey(weekStartOf(Date.now(), tz), tz)
  const pid = mission.project_id
  const read = async (token, agent) => {
    const get = async (p) => { const r = await s.http(p, { token }); assert.equal(r.status, 200, p); return r.json }
    return {
      files: await get(`/projects/${pid}/feed?kind=files`),
      missionFiles: await get(`/missions/${mission.id}/files`),
      project: await get(`/projects/${pid}`),
      projects: await get('/projects'),
      missions: await get('/missions'),
      mission: await get(`/missions/${mission.id}`),
      timeline: await get(`/timeline/projects/${pid}${agent ? '?raw=1' : ''}`),
      ...(agent ? {
        raw: await get(`/timeline/weeks/${week}?raw=1`),
        index: await get(`/timeline/weeks/${week}?raw=1&index=1`),
      } : {}),
    }
  }
  const counts = (r) => {
    const inList = (list) => list.find((m) => m.id === mission.id)
    const project = r.projects.projects.find((p) => p.id === pid)
    return {
      files: r.files.total, missionFiles: r.missionFiles.total, detailFiles: r.project.files.total, timelineFiles: r.timeline.counts.files,
      missionsNeedsYou: inList(r.missions.missions).needs_you, missionsOpen: inList(r.missions.missions).open_items,
      missionNeedsYou: r.mission.mission.needs_you,
      projectsNeedsYou: project.needs_you, projectsOpen: project.open_items,
      detailNeedsYou: r.project.project.needs_you, detailMissionNeedsYou: inList(r.project.missions).needs_you,
    }
  }
  const seen = { files: 1, missionFiles: 1, detailFiles: 1, timelineFiles: 1, missionsNeedsYou: 1, missionsOpen: 1, missionNeedsYou: 1, projectsNeedsYou: 1, projectsOpen: 1, detailNeedsYou: 1, detailMissionNeedsYou: 1 }
  const none = Object.fromEntries(Object.keys(seen).map((k) => [k, 0]))
  const client = await read(w.phone, false)
  assert.deepEqual(counts(client), seen)
  assert.equal(client.files.rows[0].name, 'shot.png')
  for (const on of [false, true]) {
    w.frame(on)
    const agent = await read(w.box.token, true)
    assert.deepEqual(counts(agent), none, `framing ${on}`)
    assert.equal(agent.mission.items.length, 0, 'the list the counts match')
    assert.equal(JSON.stringify(agent).includes('shot.png'), false, `framing ${on}: no route names the attachment`)
    assert.equal(agent.timeline.media, null)
    for (const row of agent.index.projects ?? []) assert.equal(row.media ?? 0, 0)
  }
  w.move()
  w.frame(false)
  assert.deepEqual(counts(await read(w.box.token, true)), seen, 'moved: the agent counts it like the app')
})

test('a tap through the route on an integration question: its copied label is withheld from an agent without framing, stamped or not', async (t) => {
  const w = await world(t)
  const { s, alice, box, integ, phone } = w
  const q = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: null, ago: HOUR, tap: false })
  const label = `${CANARY} yes`
  // A tap with no words: the route stores the label as its body too.
  const tapped = await s.http(`/items/${q.item.id}/comments`, { method: 'POST', token: phone, body: { action: label } })
  assert.equal(tapped.status, 201)
  const row = s.db.prepare("SELECT id, body, source_device_id FROM item_comments WHERE item_id=? AND author='user'").get(q.item.id)
  assert.equal(row.source_device_id, integ.deviceId, 'the tap route names the integration as the source')
  moveItem(s.db, q.item.id, 'coord', box.deviceId)
  const read = async () => (await s.http(`/items/${q.item.id}`, { token: box.token })).json
  let body = await read()
  assert.ok(body.item, 'the item has left its feed, so the Coordinator reads it')
  assert.equal(hasCanary(body), false, 'no label reaches the old bridge')
  let tap = body.comments.find((c) => c.id === row.id)
  assert.deepEqual(tap.source, SOURCE)
  // A tap stored before the route stamped it: the item's filer is the source.
  s.db.prepare('UPDATE item_comments SET source_device_id=NULL WHERE id=?').run(row.id)
  body = await read()
  assert.equal(hasCanary(body), false, 'an unstamped tap still withholds the label')
  tap = body.comments.find((c) => c.id === row.id)
  assert.deepEqual(tap.source, SOURCE)
  // The app gets the label.
  const app = (await s.http(`/items/${q.item.id}`, { token: phone })).json
  assert.ok(hasCanary(app.comments.find((c) => c.id === row.id)))
})

test('a grant of a mission holding a feed-owned item: the grantee\'s agent counts no open item and lists none; their app counts it', async (t) => {
  const w = await world(t)
  const { s, alice } = w
  const asked = await s.http('/contacts', { method: 'POST', token: w.phone, body: { user: 'bob' } })
  const theirs = (await s.http('/contacts', { token: w.bobPhone })).json.contacts[0]
  await s.http(`/contacts/${theirs.id}/answer`, { method: 'POST', token: w.bobPhone, body: { decision: 'approve' } })
  const now = Date.now()
  s.db.prepare(`INSERT INTO grants(id, owner_user_id, subject_kind, subject_id, contact_id, level, state, created_at, updated_at)
    VALUES('gr_test', ?, 'mission', ?, ?, 'read', 'active', ?, ?)`).run(alice.id, w.mission.id, asked.json.contact.id, now, now)
  for (const [token, isAgent] of [[w.bobPhone, false], [w.bobBox.token, true]]) {
    const detail = await s.http(`/missions/${w.mission.id}`, { token })
    const list = await s.http('/missions?scope=shared', { token })
    assert.equal(detail.status, 200); assert.equal(list.status, 200)
    const listed = list.json.missions.find((m) => m.id === w.mission.id)
    assert.equal(listed.shared_via, 'grant')
    const want = isAgent ? 0 : 1
    assert.equal(detail.json.mission.open_items, want, `detail count (${isAgent ? 'agent' : 'app'})`)
    assert.equal(detail.json.items.length, want, `detail list (${isAgent ? 'agent' : 'app'})`)
    assert.equal(listed.open_items, want, `list count (${isAgent ? 'agent' : 'app'})`)
  }
})

test('a private agent reading a stored week story: no picture that only a feed-owned item holds; an unattached upload still resolves', async (t) => {
  const w = await world(t)
  const { s, alice, mission } = w
  const priv = createAgent(s.db, alice.id, 'box-p')
  s.db.prepare('UPDATE devices SET private = 1 WHERE id = ?').run(priv.deviceId)
  const blob = (id) => s.db.prepare("INSERT INTO blobs(id, owner_user_id, content_type, size, sha256, disk_path, created_at) VALUES(?,?,'image/png',4,'s','p',0)").run(id, alice.id)
  blob('bl_shot'); blob('bl_free')
  // bl_shot sits only on the integration's comment; bl_free on nothing.
  const shot = [{ blob_ref: 'bl_shot', name: 'shot.png', mime: 'image/png', size: 4 }]
  s.db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify(shot), w.filed.comment.id)
  const tz = userTimeZone(s.db, alice.id)
  const week = formatWeekKey(weekStartOf(Date.now(), tz), tz)
  const story = async (blobId, token) => {
    const wrote = writeWeekEntries(s.db, alice.id, week, { final: false, notes: [], entries: [{ project: mission.project_id, sentence: 'S.', next: null, media_blob_id: blobId }] }, { excludePrivateOwned: false })
    assert.equal(wrote.ok, true)
    const r = await s.http(`/timeline/weeks/${week}`, { token })
    assert.equal(r.status, 200)
    assert.equal(r.json.stories.length, 1)
    return r.json.stories[0].media
  }
  assert.equal((await story('bl_shot', w.phone))?.blob_id, 'bl_shot', 'the app sees the feed\'s picture')
  assert.equal(await story('bl_shot', priv.token), null, 'the private agent does not')
  assert.equal((await story('bl_free', priv.token))?.blob_id, 'bl_free', 'an unattached upload still resolves')
  w.move()
  assert.equal((await story('bl_shot', priv.token))?.blob_id, 'bl_shot', 'moved: the private agent sees it')
})
