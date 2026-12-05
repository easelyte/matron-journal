import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { setDeviceFeatures } from '../src/db.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { setNoticesEnabled } from '../src/settings.js'
import { insertIntegration } from '../src/integrations.js'
import { createItem } from '../src/items.js'
import { WITHHELD_LABEL } from '../src/integration-text.js'
import { userTimeZone, weekStartOf, formatWeekKey } from '../src/timeline.js'
import { writeWeekEntries } from '../src/week-stories.js'
import { fileIntegrationItem, moveItem } from './integration-fixtures.js'

// More reads of integration items by agents: search snippets, list pages,
// a blocked mission close, week pictures and the week's ranking.

const HOUR = 3600000
const DAY = 24 * HOUR

// The same world as integration-reads.test.js.
async function world(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const bobBox = createAgent(s.db, bob.id, 'bob-box')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
  setCoordinatorConvoId(s.db, alice.id, 'coord')
  setNoticesEnabled(s.db, alice.id, false)
  const login = async (name) => (await s.http('/login', { method: 'POST', body: { username: name, password: 'pw', device_name: `${name}-phone` } })).json
  const phone = await login('alice')
  const bobPhone = (await login('bob')).token
  const integ = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  const mission = (await s.http('/missions', { method: 'POST', token: box.token, body: { convo_id: 'coord', title: 'Launch', attach: false } })).json.mission
  const filed = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id, ago: 2 * HOUR })
  const quiet = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id, ago: 2 * HOUR, tap: false })
  s.db.prepare('UPDATE items SET mission_id=? WHERE id=?').run(mission.id, filed.item.id)
  const decided = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id, ago: 2 * HOUR })
  s.db.prepare("UPDATE items SET mission_id=?, state='closed', resolution='answered', awaiting=NULL, closed_at=? WHERE id=?").run(mission.id, Date.now() - HOUR, decided.item.id)
  const frame = (on) => setDeviceFeatures(s.db, box.deviceId, on ? ['integration_framing'] : null)
  const move = () => { for (const it of [filed, quiet, decided]) moveItem(s.db, it.item.id, 'coord', box.deviceId) }
  return { s, alice, bob, box, bobBox, phone: phone.token, bobPhone, integ, mission, filed, quiet, decided, frame, move }
}

// The agent's own task in the Coordinator, through the route.
async function agentTask(w, title) {
  const r = await w.s.http('/items', { method: 'POST', token: w.box.token, body: { kind: 'task', title, convo_id: 'coord' } })
  assert.equal(r.status, 201)
  return r.json.item
}

test('search: a no-words tap on a moved integration question is found by its label, which no agent without framing reads', async (t) => {
  const w = await world(t)
  const { s, alice, integ, phone, box } = w
  // A label only the item's buttons and the tap carry: no item doc holds
  // it, so the hit comes through the tap comment.
  const label = 'zqlabelonly'
  const { item } = createItem(s.db, {
    userId: alice.id, kind: 'question', title: 'Deploy now?', body: '', actions: [label, 'No'], awaiting: 'user',
    originConvoId: integ.feedConvoId, originDeviceId: integ.deviceId, createdBy: 'agent',
  })
  assert.equal((await s.http(`/items/${item.id}/comments`, { method: 'POST', token: phone, body: { action: label } })).status, 201)
  // A tap with words of its own: those stay the user's.
  assert.equal((await s.http(`/items/${item.id}/comments`, { method: 'POST', token: phone, body: { action: 'No', body: 'zqownwords not today' } })).status, 201)
  moveItem(s.db, item.id, 'coord', box.deviceId)
  const search = async (token, q) => {
    const r = await s.http(`/search/all?q=${q}`, { token })
    assert.equal(r.status, 200)
    return r.json.results.find((x) => x.id === item.id)
  }
  w.frame(false)
  const hit = await search(box.token, label)
  assert.ok(hit, 'the agent still finds the item')
  assert.equal(JSON.stringify(hit).toLowerCase().includes(label), false, 'no label reaches the old bridge')
  assert.equal(hit.snippet, WITHHELD_LABEL)
  assert.equal(hit.source?.slug, 'ci')
  // Unstamped (stored before the tap path named the source): the same.
  s.db.prepare("UPDATE item_comments SET source_device_id=NULL WHERE item_id=? AND author='user'").run(item.id)
  assert.equal(JSON.stringify(await search(box.token, label)).toLowerCase().includes(label), false)
  const own = await search(box.token, 'zqownwords')
  assert.ok(own?.snippet?.includes('zqownwords'), 'the user\'s own words in a tap stay readable')
  // The app and a framing agent read the label.
  assert.ok((await search(phone, label)).snippet.includes(label))
  s.db.prepare("UPDATE item_comments SET source_device_id=? WHERE item_id=? AND author='user'").run(integ.deviceId, item.id)
  w.frame(true)
  assert.ok((await search(box.token, label)).snippet.includes(label))
})

test('/items pages for an agent skip feed-owned items in SQL: limit=1 never answers an empty page while visible items remain', async (t) => {
  const w = await world(t)
  const { s } = w
  const a = await agentTask(w, 'first')
  const b = await agentTask(w, 'second')
  // The feed's items rank first.
  s.db.prepare('UPDATE items SET rank = rank - 1000000 WHERE id IN (?, ?, ?)').run(w.filed.item.id, w.quiet.item.id, w.decided.item.id)
  const pageAll = async (token, base) => {
    const seen = []
    let cursor = null
    for (let n = 0; n < 10; n++) {
      const r = await s.http(`${base}${cursor ? `&cursor=${cursor}` : ''}`, { token })
      assert.equal(r.status, 200)
      if (!r.json.next_cursor) { seen.push(...r.json.items.map((i) => i.id)); break }
      assert.equal(r.json.items.length, 1, 'a page with a next cursor is never empty')
      seen.push(...r.json.items.map((i) => i.id))
      cursor = r.json.next_cursor
    }
    return seen
  }
  const first = await s.http('/items?limit=1', { token: w.box.token })
  assert.deepEqual(first.json.items.map((i) => i.id), [a.id])
  assert.deepEqual(await pageAll(w.box.token, '/items?limit=1'), [a.id, b.id])
  assert.deepEqual((await pageAll(w.box.token, '/items?limit=1&sort=updated')).sort(), [a.id, b.id].sort())
  // The app pages through every item, the feed's first.
  const app = await pageAll(w.phone, '/items?limit=1')
  assert.equal(app.length, 5)
  assert.equal(app[0], [w.filed, w.quiet, w.decided].map((x) => x.item).sort((x, y) => x.num - y.num)[0].id)
})

test('/items?scope=shared for a grantee\'s agent skips feed-owned items before the page', async (t) => {
  const w = await world(t)
  const { s, alice } = w
  const asked = await s.http('/contacts', { method: 'POST', token: w.phone, body: { user: 'bob' } })
  const theirs = (await s.http('/contacts', { token: w.bobPhone })).json.contacts[0]
  await s.http(`/contacts/${theirs.id}/answer`, { method: 'POST', token: w.bobPhone, body: { decision: 'approve' } })
  const now = Date.now()
  s.db.prepare(`INSERT INTO grants(id, owner_user_id, subject_kind, subject_id, contact_id, level, state, created_at, updated_at)
    VALUES('gr_test', ?, 'mission', ?, ?, 'read', 'active', ?, ?)`).run(alice.id, w.mission.id, asked.json.contact.id, now, now)
  const mine = await agentTask(w, 'visible')
  s.db.prepare('UPDATE items SET mission_id=? WHERE id=?').run(w.mission.id, mine.id)
  // The feed-owned item on the granted mission is the newest.
  s.db.prepare('UPDATE items SET updated_at=? WHERE id=?').run(now + HOUR, w.filed.item.id)
  const agent = await s.http('/items?scope=shared&limit=1', { token: w.bobBox.token })
  assert.equal(agent.status, 200)
  assert.deepEqual(agent.json.items.map((i) => i.id), [mine.id])
  const app = await s.http('/items?scope=shared&limit=1', { token: w.bobPhone })
  assert.deepEqual(app.json.items.map((i) => i.id), [w.filed.item.id])
})

test('closing a mission an open feed-owned item blocks: the agent\'s 409 counts the hidden item and says why', async (t) => {
  const w = await world(t)
  const close = (token) => w.s.http(`/missions/${w.mission.id}/close`, { method: 'POST', token, body: { summary: 'Done.', convo_id: 'coord' } })
  for (const on of [false, true]) {
    w.frame(on)
    const r = await close(w.box.token)
    assert.equal(r.status, 409)
    assert.deepEqual(r.json.items, [])
    assert.equal(r.json.hidden_items, 1, `framing ${on}`)
    assert.equal(typeof r.json.detail, 'string')
    assert.ok(r.json.detail.length > 0)
  }
  // Once moved, the agent sees the item itself and nothing is hidden.
  w.move()
  w.frame(false)
  const moved = await close(w.box.token)
  assert.equal(moved.status, 409)
  assert.equal(moved.json.items.length, 1)
  assert.equal('hidden_items' in moved.json, false)
  // The app is not blocked.
  assert.equal((await close(w.phone)).status, 200)
})

test('a private agent reading a stored week story: no picture held only by a feed-owned item detached from its mission', async (t) => {
  const w = await world(t)
  const { s, alice, mission } = w
  const priv = createAgent(s.db, alice.id, 'box-p')
  s.db.prepare('UPDATE devices SET private = 1 WHERE id = ?').run(priv.deviceId)
  const blob = (id) => s.db.prepare("INSERT INTO blobs(id, owner_user_id, content_type, size, sha256, disk_path, created_at) VALUES(?,?,'image/png',4,'s','p',0)").run(id, alice.id)
  blob('bl_shot'); blob('bl_free'); blob('bl_both')
  const att = (id) => ({ blob_ref: id, name: `${id}.png`, mime: 'image/png', size: 4 })
  // bl_shot and bl_both on the integration's comment; bl_both also on the
  // agent's own item, which is on no mission either.
  s.db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify([att('bl_shot'), att('bl_both')]), w.filed.comment.id)
  const own = await agentTask(w, 'own')
  const c = await s.http(`/items/${own.id}/comments`, { method: 'POST', token: w.phone, body: { body: 'see' } })
  s.db.prepare('UPDATE item_comments SET attachments=? WHERE id=?').run(JSON.stringify([att('bl_both')]), c.json.comment.id)
  // An app takes the feed's item off the mission.
  s.db.prepare('UPDATE items SET mission_id=NULL WHERE id=?').run(w.filed.item.id)
  const tz = userTimeZone(s.db, alice.id)
  const week = formatWeekKey(weekStartOf(Date.now(), tz), tz)
  const story = async (blobId, token) => {
    const wrote = writeWeekEntries(s.db, alice.id, week, { final: false, notes: [], entries: [{ project: mission.project_id, sentence: 'S.', next: null, media_blob_id: blobId }] }, { excludePrivateOwned: false })
    assert.equal(wrote.ok, true)
    const r = await s.http(`/timeline/weeks/${week}`, { token })
    assert.equal(r.status, 200)
    return r.json.stories[0].media
  }
  assert.equal((await story('bl_shot', w.phone))?.blob_id, 'bl_shot', 'the app sees the feed\'s picture')
  assert.equal(await story('bl_shot', priv.token), null, 'the private agent does not')
  assert.equal((await story('bl_both', priv.token))?.blob_id, 'bl_both', 'a picture an item it may see also holds still resolves')
  assert.equal((await story('bl_free', priv.token))?.blob_id, 'bl_free', 'an unattached upload still resolves')
  w.move()
  assert.equal((await story('bl_shot', priv.token))?.blob_id, 'bl_shot', 'moved: the private agent sees it')
})

test('the week ranking: a project whose only move this week is a feed-owned item is not ranked for an agent', async (t) => {
  const w = await world(t)
  const { s, alice, box } = w
  // A second project whose mission and milestones are all from long ago.
  const old = (await s.http('/missions', { method: 'POST', token: box.token, body: { convo_id: 'coord', title: 'Archive', attach: false } })).json.mission
  const item = fileIntegrationItem(s.db, { userId: alice.id, integ: w.integ, clientDeviceId: null, ago: 0, tap: false })
  const at = item.item.created_at
  const long = at - 40 * DAY
  s.db.prepare('UPDATE missions SET created_at=?, updated_at=? WHERE id=?').run(long, long, old.id)
  s.db.prepare('UPDATE milestones SET created_at=? WHERE mission_id=?').run(long, old.id)
  // Its comment is from long ago too: only the item's creation is this week.
  s.db.prepare('UPDATE item_comments SET created_at=? WHERE item_id=?').run(long, item.item.id)
  s.db.prepare('UPDATE items SET mission_id=? WHERE id=?').run(old.id, item.item.id)
  const tz = userTimeZone(s.db, alice.id)
  const week = formatWeekKey(weekStartOf(at, tz), tz)
  const pid = old.project_id
  const get = async (p, token) => { const r = await s.http(p, { token }); assert.equal(r.status, 200, p); return r.json }
  const appWeek = await get(`/timeline/weeks/${week}`, w.phone)
  assert.ok(JSON.stringify(appWeek).includes(pid), 'the app ranks the project')
  for (const on of [false, true]) {
    w.frame(on)
    const raw = await get(`/timeline/weeks/${week}?raw=1`, box.token)
    assert.equal(raw.projects.some((p) => p.project.id === pid), false, `framing ${on}: raw`)
    const index = await get(`/timeline/weeks/${week}?raw=1&index=1`, box.token)
    assert.equal((index.projects ?? []).some((p) => p.id === pid), false, `framing ${on}: index`)
    const detail = await get(`/timeline/weeks/${week}`, box.token)
    assert.equal(JSON.stringify(detail).includes(pid), false, `framing ${on}: detail`)
  }
  // The other project still moves for the agent (its mission is this week's).
  const raw = await get(`/timeline/weeks/${week}?raw=1`, box.token)
  assert.ok(raw.projects.some((p) => p.project.id === w.mission.project_id))
})
