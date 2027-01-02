// GET /projects over a database file, where the list is built in the
// journal's list read process (src/search-reader.js READS) while the
// journal goes on taking writes.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer } from './helpers.js'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { createProject, listProjects } from '../src/projects.js'
import { createMission } from '../src/missions.js'
import { createSearchReader } from '../src/search-reader.js'
import { readerOf } from '../src/integration-text.js'

const tmpDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-reader-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'j.db')
}

// Two boxes, one private; a project and mission from each.
async function seed(db) {
  const alice = await createUser(db, 'alice', 'pw')
  const open = createAgent(db, alice.id, 'open-box')
  const priv = createAgent(db, alice.id, 'private-box')
  pinDevicePrivate(db, priv.deviceId, true)
  upsertConversation(db, { id: 'c-open', ownerUserId: alice.id, title: 'Open', agentDeviceId: open.deviceId })
  upsertConversation(db, { id: 'c-priv', ownerUserId: alice.id, title: 'Secret', agentDeviceId: priv.deviceId })
  const pub = createProject(db, { userId: alice.id, deviceId: open.deviceId, createdBy: 'agent', title: 'Promo launch', convoId: 'c-open' }).project
  const hidden = createProject(db, { userId: alice.id, deviceId: priv.deviceId, createdBy: 'agent', title: 'Secret plan', convoId: 'c-priv' }).project
  createMission(db, { userId: alice.id, deviceId: open.deviceId, createdBy: 'agent', convoId: 'c-open', title: 'Landing page', projectId: pub.id })
  createMission(db, { userId: alice.id, deviceId: priv.deviceId, createdBy: 'agent', convoId: 'c-priv', title: 'Hidden work', projectId: hidden.id })
  return { alice, open, priv, pub, hidden }
}

test('the list read process builds the same projects list as a direct call, for every caller', async (t) => {
  const file = tmpDb(t)
  const db = openDb(file)
  const { alice, open, priv, pub } = await seed(db)
  // Only this one changed after the time asked from below.
  db.prepare('UPDATE projects SET updated_at = updated_at + 2000 WHERE id=?').run(pub.id)
  const noMain = { prepare() { throw new Error('the list ran on the main connection') } }
  const reader = createSearchReader({ db: noMain, dbPath: file, label: 'list read' })
  t.after(async () => { await reader.close(); db.close() })
  const callers = [
    [{ kind: 'client', userId: alice.id, deviceId: null }, false],
    [{ kind: 'agent', userId: alice.id, deviceId: open.deviceId }, true],
    [{ kind: 'agent', userId: alice.id, deviceId: priv.deviceId }, false],
  ]
  for (const [who, excludePrivateOwned] of callers) {
    for (const [state, since] of [[null, null], ['open', null], ['closed', null], [null, pub.updated_at + 1000]]) {
      const want = listProjects(db, alice.id, { state, since, excludePrivateOwned, reader: readerOf(db, who) })
      const got = await reader.projects(alice.id, { state, since, excludePrivateOwned, who })
      assert.deepEqual(got, JSON.parse(JSON.stringify(want)), `${who.kind} ${who.deviceId} ${state} ${since}`)
      if (since != null) assert.deepEqual(got.map((p) => p.id), [pub.id])
    }
  }
  assert.equal((await reader.projects(alice.id, { excludePrivateOwned: true, who: callers[1][0] })).some((p) => p.title === 'Secret plan'), false)
})

test('GET /projects answers from the list read process and hides a private-origin project from an ordinary agent', async (t) => {
  const s = await startTestServer({ dbPath: tmpDb(t) })
  t.after(() => s.close())
  const { open, priv, pub, hidden } = await seed(s.db)
  const titles = async (token) => (await s.http('/projects', { token })).json.projects.map((p) => p.title).sort()
  assert.deepEqual(await titles(open.token), ['Promo launch'])
  assert.deepEqual(await titles(priv.token), ['Promo launch', 'Secret plan'])
  const row = (await s.http('/projects?state=open', { token: open.token })).json.projects.find((p) => p.id === pub.id)
  assert.deepEqual(row.missions, { running: 1, waiting: 0, idle: 0, quiet: 0, closed: 0 })
  assert.equal((await s.http('/projects?state=bogus', { token: open.token })).status, 400)
  for (const since of ['-1', 'soon']) assert.equal((await s.http(`/projects?since=${since}`, { token: open.token })).status, 400, since)
  s.db.prepare('UPDATE projects SET updated_at=5000').run(); s.db.prepare('UPDATE missions SET updated_at=5000').run()
  s.db.prepare('UPDATE projects SET updated_at=7000 WHERE id=?').run(hidden.id)
  const since = async (ms) => {
    const { projects, partial } = (await s.http(`/projects?since=${ms}`, { token: priv.token })).json
    assert.equal(partial, true)
    return projects.map((p) => p.id)
  }
  assert.equal('partial' in (await s.http('/projects', { token: priv.token })).json, false)
  assert.deepEqual(await since(7000), [hidden.id])
  assert.deepEqual(await since(7001), [])
  assert.ok(hidden.id)
})

// A list reader that runs `during` before answering with every project, as if
// the journal had taken a write while the list was out.
const listReaderThat = (during, rows) => ({ projects: async () => { await during(); return rows() }, close: async () => {} })

test('a device that becomes private while the list is out means asking again; a revoked agent gets 401', async (t) => {
  let s = null
  let w = null
  let during = async () => {}
  s = await startTestServer({ listReader: listReaderThat(() => during(), () => []) })
  t.after(() => s.close())
  w = await seed(s.db)
  during = async () => { pinDevicePrivate(s.db, w.open.deviceId, true) }
  const r = await s.http('/projects', { token: w.priv.token })
  assert.deepEqual([r.status, r.json], [409, { error: 'visibility_changed' }])
  during = async () => { s.db.prepare('DELETE FROM devices WHERE id=?').run(w.open.deviceId) }
  assert.equal((await s.http('/projects', { token: w.open.token })).status, 401)
})

test('an agent whose integration framing changes while the list is out asks again; the read process uses the kind the journal gave it', async (t) => {
  let s = null
  let during = async () => {}
  let seen = null
  s = await startTestServer({ listReader: { projects: async (userId, opts) => { seen = opts.as; await during(); return [] }, close: async () => {} } })
  t.after(() => s.close())
  const w = await seed(s.db)
  const setFeatures = (f) => s.db.prepare('UPDATE devices SET features=? WHERE id=?').run(f == null ? null : JSON.stringify(f), w.open.deviceId)
  setFeatures(['integration_framing'])
  assert.equal((await s.http('/projects', { token: w.open.token })).status, 200)
  assert.equal(seen, 'framing_agent')
  during = async () => setFeatures(null)
  const r = await s.http('/projects', { token: w.open.token })
  assert.deepEqual([r.status, r.json], [409, { error: 'visibility_changed' }])
  assert.equal(seen, 'framing_agent')
  during = async () => {}
  assert.equal((await s.http('/projects', { token: w.open.token })).status, 200)
  assert.equal(seen, 'agent')
})

test('a user\'s apps ask the read process for the same thing, so it can answer them together; each agent asks for its own', async (t) => {
  const asked = []
  const s = await startTestServer({ listReader: { projects: async (userId, opts) => { asked.push(opts); return [] }, close: async () => {} } })
  t.after(() => s.close())
  const { open, priv } = await seed(s.db)
  const phone = createClientDevice(s.db, 1, 'phone')
  const mac = createClientDevice(s.db, 1, 'mac')
  for (const { token } of [phone, mac, open, priv]) assert.equal((await s.http('/projects', { token })).status, 200)
  assert.deepEqual(asked[0], asked[1])
  assert.equal(asked[0].as, 'client')
  assert.deepEqual(asked.slice(2).map((o) => o.who.deviceId), [open.deviceId, priv.deviceId])
})
