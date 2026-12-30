// What the user hasn't seen is listed in the journal's list read process
// (src/search-reader.js READS), for GET /unseen and for the unseen nudge.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer } from './helpers.js'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { append, upsertConversation } from '../src/journal.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { createItem } from '../src/items.js'
import { createSearchReader } from '../src/search-reader.js'
import { listUnseen } from '../src/seen.js'
import { readerOf } from '../src/integration-text.js'
import { inNudgeHours, runUnseenNudge, startUnseenNudge } from '../src/unseen-nudge.js'

const tmpDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unseen-reader-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'j.db')
}

// A Coordinator, a finished conversation and a question for the user.
async function seed(db) {
  const alice = await createUser(db, 'alice', 'pw')
  const kit = createAgent(db, alice.id, 'kit')
  const priv = createAgent(db, alice.id, 'priv-box')
  pinDevicePrivate(db, priv.deviceId, true)
  upsertConversation(db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: kit.deviceId })
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: kit.deviceId })
  upsertConversation(db, { id: 'c2', ownerUserId: alice.id, title: 'C2', agentDeviceId: kit.deviceId })
  upsertConversation(db, { id: 'pc', ownerUserId: alice.id, title: 'Private', agentDeviceId: priv.deviceId })
  setCoordinatorConvoId(db, alice.id, 'coord')
  const { seq } = append(db, { userId: alice.id, convoId: 'c1', sender: 'agent:kit', type: 'text', payload: { body: 'all done', from: 'assistant' } })
  append(db, { userId: alice.id, convoId: 'pc', sender: 'agent:priv-box', type: 'text', payload: { body: 'secret', from: 'assistant' } })
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, sessionState: 'done' })
  createItem(db, { userId: alice.id, kind: 'question', title: 'Which one?', awaiting: 'agent', originConvoId: 'c2', originDeviceId: kit.deviceId, createdBy: 'agent' })
  return { alice, kit, priv, ref: `msg:c1:${seq}` }
}
const daytime = () => {
  let now = Date.now() + 3 * 3600000
  while (!inNudgeHours(now)) now += 3600000
  return now
}
const hubFor = (deviceId) => {
  const frames = []
  return { frames, hub: { connsOf: () => [{ deviceId, ws: { readyState: 1 } }], sendToDevice: (u, d, f) => frames.push(f) } }
}

test('the list read process lists the same unseen entries as a direct call', async (t) => {
  const file = tmpDb(t)
  const db = openDb(file)
  const { alice, kit } = await seed(db)
  const noMain = { prepare() { throw new Error('listed on the main connection') } }
  const reader = createSearchReader({ db: noMain, dbPath: file, label: 'list read' })
  t.after(async () => { await reader.close(); db.close() })
  const who = { kind: 'agent', userId: alice.id, deviceId: kit.deviceId }
  const now = Date.now() + 3 * 3600000
  for (const opts of [{ now }, { now, importance: 'all', excludePrivateOwned: true }, { now, importance: 'all', convoId: 'c1', sender: 'agent:kit' }]) {
    const want = listUnseen(db, alice.id, { ...opts, reader: readerOf(db, who) })
    assert.ok(want.entries.length > 0)
    assert.deepEqual(await reader.unseen(alice.id, { ...opts, who, as: readerOf(db, who).kind }), want)
  }
})

test('GET /unseen is answered by the list read process', async (t) => {
  const asked = []
  const s = await startTestServer({ unseenNudge: false, listReader: { unseen: async (userId, opts) => { asked.push([userId, opts]); return { entries: [], truncated: true } }, close: async () => {} } })
  t.after(() => s.close())
  const { alice, kit } = await seed(s.db)
  const r = await s.http('/unseen?convo_id=coord&limit=7&older_than_ms=0', { token: kit.token })
  assert.deepEqual([r.status, r.json], [200, { entries: [], truncated: true }])
  assert.equal(asked[0][0], alice.id)
  assert.deepEqual([asked[0][1].limit, asked[0][1].olderThanMs, asked[0][1].excludePrivateOwned, asked[0][1].as], [7, 0, true, 'agent'])
  await s.http('/unseen?convo_id=c1&mine=1', { token: kit.token })
  assert.deepEqual([asked[1][1].convoId, asked[1][1].sender], ['c1', 'agent:kit'])
})

test('GET /unseen: a Coordinator replaced while the list is out is refused it', async (t) => {
  let during = () => {}
  const s = await startTestServer({ unseenNudge: false, listReader: { unseen: async () => { during(); return { entries: [], truncated: false } }, close: async () => {} } })
  t.after(() => s.close())
  const { alice, kit } = await seed(s.db)
  during = () => setCoordinatorConvoId(s.db, alice.id, 'c2')
  const r = await s.http('/unseen?convo_id=coord', { token: kit.token })
  assert.deepEqual([r.status, r.json.detail], [403, 'not_coordinator'])
})

test('the nudge lists through the read process and sends what it found', async (t) => {
  const file = tmpDb(t)
  const db = openDb(file)
  const { alice, kit, ref } = await seed(db)
  const reader = createSearchReader({ db: null, dbPath: file, label: 'list read' })
  t.after(async () => { await reader.close(); db.close() })
  const { hub, frames } = hubFor(kit.deviceId)
  assert.equal(typeof reader.unseen, 'function')
  assert.equal(await runUnseenNudge({ db, hub, list: reader.unseen }, daytime()), 1)
  assert.ok(frames[0].entries.some((e) => e.ref === ref))
  assert.ok(db.prepare('SELECT 1 FROM unseen_nudged WHERE user_id=? AND ref=?').get(alice.id, ref))
})

test('the nudge sends nothing when its Coordinator went away, moved or lost sight of an entry while the list was out', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const { alice, kit, priv } = await seed(db)
  const { hub, frames } = hubFor(kit.deviceId)
  const now = daytime()
  const listThen = (during) => async (userId, opts) => {
    const out = listUnseen(db, userId, { ...opts, reader: readerOf(db, opts.who) })
    during()
    return out
  }
  let online = true
  hub.connsOf = () => (online ? [{ deviceId: kit.deviceId, ws: { readyState: 1 } }] : [])
  assert.equal(await runUnseenNudge({ db, hub, list: listThen(() => { online = false }) }, now), 0)
  online = true
  assert.equal(await runUnseenNudge({ db, hub, list: listThen(() => setCoordinatorConvoId(db, alice.id, 'pc')) }, now), 0)
  setCoordinatorConvoId(db, alice.id, 'coord')
  pinDevicePrivate(db, kit.deviceId, true)
  assert.equal(await runUnseenNudge({ db, hub, list: listThen(() => pinDevicePrivate(db, kit.deviceId, false)) }, now), 0)
  assert.equal(frames.length, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM unseen_nudged').get().n, 0)
  // Nothing was recorded, so the next pass raises it.
  assert.equal(await runUnseenNudge({ db, hub, list: listThen(() => {}) }, now), 1)
  assert.ok(priv.deviceId)
})

test('a sweep stopped while its list is out touches nothing more, and one still out is not doubled', async (t) => {
  const db = openDb(':memory:')
  t.after(() => { if (db.open) db.close() })
  const { kit } = await seed(db)
  const { hub, frames } = hubFor(kit.deviceId)
  let answer
  let asked = 0
  const list = () => { asked++; return new Promise((r) => { answer = r }) }
  const errors = t.mock.method(console, 'error', () => {})
  const sweep = startUnseenNudge({ db, hub, list, intervalMs: 5, now: daytime })
  for (const end = Date.now() + 2000; asked === 0 && Date.now() < end;) await new Promise((r) => setTimeout(r, 5))
  await new Promise((r) => setTimeout(r, 40))
  sweep.stop()
  assert.equal(asked, 1)
  db.close()
  answer({ entries: [{ ref: 'msg:c1:1' }], truncated: false })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(frames.length, 0)
  assert.equal(errors.mock.callCount(), 0)
})
