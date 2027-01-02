// The timeline reads that go through everything the user has (GET /timeline/...),
// over a database file, where they run in the journal's list read process
// (src/search-reader.js READS).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer } from './helpers.js'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { createMission } from '../src/missions.js'
import { createItem } from '../src/items.js'
import { createSearchReader } from '../src/search-reader.js'
import { readerOf } from '../src/integration-text.js'
import { TIMELINE_READS } from '../src/timeline-reads.js'
import { formatWeekKey, weekStartOf, userTimeZone } from '../src/timeline.js'

const tmpDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-reader-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'j.db')
}

// Two boxes, one private; a mission (each in its own project) from each, one
// more from the open box that went quiet in the autumn, and an item.
async function seed(db) {
  const alice = await createUser(db, 'alice', 'pw')
  const phone = createClientDevice(db, alice.id, 'phone')
  const open = createAgent(db, alice.id, 'open-box')
  const priv = createAgent(db, alice.id, 'private-box')
  pinDevicePrivate(db, priv.deviceId, true)
  upsertConversation(db, { id: 'c-open', ownerUserId: alice.id, title: 'Open', agentDeviceId: open.deviceId })
  upsertConversation(db, { id: 'c-old', ownerUserId: alice.id, title: 'Old', agentDeviceId: open.deviceId })
  upsertConversation(db, { id: 'c-priv', ownerUserId: alice.id, title: 'Secret', agentDeviceId: priv.deviceId })
  const mission = (device, convoId, title) => createMission(db, { userId: alice.id, deviceId: device.deviceId, createdBy: 'agent', convoId, title }).mission
  mission(open, 'c-open', 'Landing page')
  mission(priv, 'c-priv', 'Hidden work')
  const old = mission(open, 'c-old', 'Old work')
  const long = Date.now() - 60 * 864e5
  db.prepare('UPDATE missions SET created_at=? WHERE id=?').run(long, old.id)
  db.prepare('UPDATE projects SET created_at=? WHERE id=(SELECT project_id FROM missions WHERE id=?)').run(long, old.id)
  db.prepare('UPDATE items SET created_at=? WHERE mission_id=?').run(long + 8 * 864e5, old.id)
  const made = createItem(db, { userId: alice.id, kind: 'task', title: 'Write the page', createdBy: 'agent', originConvoId: 'c-open', originDeviceId: open.deviceId })
  const item = made.item ?? made
  const tz = userTimeZone(db, alice.id)
  return { alice, phone, open, priv, item, week: formatWeekKey(weekStartOf(Date.now(), tz), tz) }
}

test('the list read process answers every timeline read as a direct call does, for every caller', async (t) => {
  const file = tmpDb(t)
  const db = openDb(file)
  const { alice, open, priv, week } = await seed(db)
  const noMain = { prepare() { throw new Error('the read ran on the main connection') } }
  const reader = createSearchReader({ db: noMain, dbPath: file, label: 'list read' })
  t.after(async () => { await reader.close(); db.close() })
  const callers = [
    [{ kind: 'client', userId: alice.id, deviceId: null }, false],
    [{ kind: 'agent', userId: alice.id, deviceId: open.deviceId }, true],
    [{ kind: 'agent', userId: alice.id, deviceId: priv.deviceId }, false],
  ]
  const args = {
    weeks: [{ before: null, limit: 12 }, { before: week, limit: 2 }],
    week: [{ week }, { week: 'bogus' }],
    weekProjects: [{ week, offset: 0, limit: 24 }, { week: 'bogus', offset: 0, limit: 24 }],
    weekRaw: [{ week, offset: 0, limit: 12 }],
    weekIndex: [{ week }],
    quiet: [{}],
    long: [{}],
    finished: [{ before: null, limit: 30 }],
    projects: [{ before: null, limit: 50 }, { before: null, limit: 1 }],
  }
  assert.deepEqual(Object.keys(args).sort(), Object.keys(TIMELINE_READS).sort())
  // `now` is pinned, so a read that reports it gives the same answer twice.
  const now = Date.now()
  for (const [who, excludePrivateOwned] of callers) {
    for (const [read, all] of Object.entries(args)) {
      for (const a of all) {
        const want = TIMELINE_READS[read](db, alice.id, { ...a, now, excludePrivateOwned, reader: readerOf(db, who) })
        const got = await reader.timeline(alice.id, { ...a, read, now, excludePrivateOwned, who })
        assert.deepEqual(got, JSON.parse(JSON.stringify(want)), `${read} ${who.kind} ${who.deviceId}`)
      }
    }
  }
  const titles = async (who, excludePrivateOwned) => (await reader.timeline(alice.id, { read: 'projects', before: null, limit: 50, excludePrivateOwned, who })).rows.map((r) => r.project.title).sort()
  assert.deepEqual(await titles(...callers[0]), ['Hidden work', 'Landing page', 'Old work'])
  assert.deepEqual(await titles(...callers[1]), ['Landing page', 'Old work'])
})

test('GET /timeline/... over a database file answers as before, and hides a private-origin project from an ordinary agent', async (t) => {
  const s = await startTestServer({ dbPath: tmpDb(t) })
  t.after(() => s.close())
  const { phone, open, priv, week } = await seed(s.db)
  const get = (route, token) => s.http(`/timeline/${route}`, { token })
  const titles = async (token, q = '') => (await get(`projects${q}`, token)).json.rows.map((r) => r.project.title).sort()
  assert.deepEqual(await titles(phone.token), ['Hidden work', 'Landing page', 'Old work'])
  assert.deepEqual(await titles(open.token), ['Landing page', 'Old work'])
  assert.deepEqual(await titles(priv.token), ['Hidden work', 'Landing page', 'Old work'])
  // The Coordinator's raw reads stay under the agent sieve on a private box.
  assert.deepEqual(await titles(priv.token, '?raw=1'), ['Landing page', 'Old work'])
  assert.deepEqual((await get('long', phone.token)).json.rows.map((r) => r.project.title), ['Old work'])
  for (const route of ['weeks', 'quiet', 'finished', `weeks/${week}`, `weeks/${week}/projects`]) {
    assert.equal((await get(route, phone.token)).status, 200, route)
  }
  for (const route of [`weeks/${week}?raw=1`, `weeks/${week}?raw=1&index=1`]) {
    assert.equal((await get(route, open.token)).status, 200, route)
    assert.equal((await get(route, phone.token)).status, 403, route)
  }
  for (const route of ['weeks/bogus', 'weeks/bogus/projects', 'weeks?limit=0', 'weeks?before=bogus', 'finished?before=x', 'projects?limit=101']) {
    assert.equal((await get(route, phone.token)).status, 400, route)
  }
})

test('the journal answers an item thread while timeline reads are still running', async (t) => {
  let finish
  const held = new Promise((resolve) => { finish = resolve })
  const asked = []
  const s = await startTestServer({ listReader: { timeline: async (userId, { read }) => { asked.push(read); await held; return { read } }, close: async () => {} } })
  t.after(() => s.close())
  const { phone, item, week } = await seed(s.db)
  const routes = ['weeks', `weeks/${week}`, `weeks/${week}/projects`, 'quiet', 'long', 'finished', 'projects']
  const waiting = routes.map((r) => s.http(`/timeline/${r}`, { token: phone.token }))
  const thread = await s.http(`/items/${item.id}`, { token: phone.token })
  assert.equal(thread.status, 200)
  finish()
  const done = await Promise.all(waiting)
  assert.deepEqual(done.map((r) => r.status), routes.map(() => 200))
  assert.deepEqual(asked.sort(), ['finished', 'long', 'projects', 'quiet', 'week', 'weekProjects', 'weeks'])
})

test('GET /timeline/...: a device turning private while the read is out means asking again; a revoked agent gets 401', async (t) => {
  let during = async () => {}
  const s = await startTestServer({ listReader: { timeline: async () => { await during(); return { total: 0, rows: [] } }, close: async () => {} } })
  t.after(() => s.close())
  const w = await seed(s.db)
  assert.equal((await s.http('/timeline/quiet', { token: w.open.token })).status, 200)
  during = async () => { pinDevicePrivate(s.db, w.open.deviceId, true) }
  const changed = await s.http('/timeline/quiet', { token: w.priv.token })
  assert.equal(changed.status, 409)
  assert.deepEqual(changed.json, { error: 'visibility_changed' })
  during = async () => { s.db.prepare('DELETE FROM devices WHERE id=?').run(w.open.deviceId) }
  assert.equal((await s.http('/timeline/quiet', { token: w.open.token })).status, 401)
})
