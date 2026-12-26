// GET /missions (the caller's own list) over a database file, where the list
// is built in the journal's list read process (src/search-reader.js READS).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer } from './helpers.js'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { createMission, listMissions } from '../src/missions.js'
import { createSearchReader } from '../src/search-reader.js'
import { readerOf } from '../src/integration-text.js'

const tmpDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'missions-reader-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'j.db')
}

// Two boxes, one private; a mission from each.
async function seed(db) {
  const alice = await createUser(db, 'alice', 'pw')
  const open = createAgent(db, alice.id, 'open-box')
  const priv = createAgent(db, alice.id, 'private-box')
  pinDevicePrivate(db, priv.deviceId, true)
  upsertConversation(db, { id: 'c-open', ownerUserId: alice.id, title: 'Open', agentDeviceId: open.deviceId })
  upsertConversation(db, { id: 'c-priv', ownerUserId: alice.id, title: 'Secret', agentDeviceId: priv.deviceId })
  createMission(db, { userId: alice.id, deviceId: open.deviceId, createdBy: 'agent', convoId: 'c-open', title: 'Landing page' })
  createMission(db, { userId: alice.id, deviceId: priv.deviceId, createdBy: 'agent', convoId: 'c-priv', title: 'Hidden work' })
  return { alice, open, priv }
}

test('the list read process builds the same missions list as a direct call, for every caller', async (t) => {
  const file = tmpDb(t)
  const db = openDb(file)
  const { alice, open, priv } = await seed(db)
  const noMain = { prepare() { throw new Error('the list ran on the main connection') } }
  const reader = createSearchReader({ db: noMain, dbPath: file, label: 'list read' })
  t.after(async () => { await reader.close(); db.close() })
  const callers = [
    [{ kind: 'client', userId: alice.id, deviceId: null }, false],
    [{ kind: 'agent', userId: alice.id, deviceId: open.deviceId }, true],
    [{ kind: 'agent', userId: alice.id, deviceId: priv.deviceId }, false],
  ]
  for (const [who, excludePrivateOwned] of callers) {
    for (const [state, since] of [[null, null], ['open', null], ['closed', null], [null, Date.now() + 60000]]) {
      const want = listMissions(db, alice.id, { state, since, excludePrivateOwned, reader: readerOf(db, who) })
      const got = await reader.missions(alice.id, { state, since, excludePrivateOwned, who })
      assert.deepEqual(got, JSON.parse(JSON.stringify(want)), `${who.kind} ${who.deviceId} ${state} ${since}`)
    }
  }
  assert.deepEqual((await reader.missions(alice.id, { excludePrivateOwned: true, who: callers[1][0] })).map((m) => m.title), ['Landing page'])
})

test('GET /missions answers from the list read process and hides a private-origin mission from an ordinary agent', async (t) => {
  const s = await startTestServer({ dbPath: tmpDb(t) })
  t.after(() => s.close())
  const { open, priv } = await seed(s.db)
  const titles = async (token, q = '') => (await s.http(`/missions${q}`, { token })).json.missions.map((m) => m.title).sort()
  assert.deepEqual(await titles(open.token), ['Landing page'])
  assert.deepEqual(await titles(priv.token), ['Hidden work', 'Landing page'])
  assert.deepEqual(await titles(priv.token, '?state=closed'), [])
  assert.equal((await s.http('/missions?state=bogus', { token: open.token })).status, 400)
  assert.equal((await s.http('/missions?since=-1', { token: open.token })).status, 400)
})

test('GET /missions: a device turning private or a framing change while the list is out means asking again; a revoked agent gets 401', async (t) => {
  let during = async () => {}
  let seen = null
  const s = await startTestServer({ listReader: { missions: async (userId, opts) => { seen = opts.as; await during(); return [] }, close: async () => {} } })
  t.after(() => s.close())
  const w = await seed(s.db)
  const setFeatures = (f) => s.db.prepare('UPDATE devices SET features=? WHERE id=?').run(f == null ? null : JSON.stringify(f), w.open.deviceId)
  setFeatures(['integration_framing'])
  assert.equal((await s.http('/missions', { token: w.open.token })).status, 200)
  assert.equal(seen, 'framing_agent')
  during = async () => setFeatures(null)
  assert.deepEqual((await s.http('/missions', { token: w.open.token })).json, { error: 'visibility_changed' })
  during = async () => { pinDevicePrivate(s.db, w.open.deviceId, true) }
  assert.equal((await s.http('/missions', { token: w.priv.token })).status, 409)
  during = async () => { s.db.prepare('DELETE FROM devices WHERE id=?').run(w.open.deviceId) }
  assert.equal((await s.http('/missions', { token: w.open.token })).status, 401)
})
