import './support/temp-root.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db.js'
import { createSearchReader } from '../src/search-reader.js'
import { searchAll } from '../src/search-all.js'
import { readerOf } from '../src/integration-text.js'
import { insertIntegration } from '../src/integrations.js'
import { createItem, addComment } from '../src/items.js'
import { createMission, createMilestone } from '../src/missions.js'
import { upsertMemory } from '../src/memories.js'
import { seed } from './search-fixtures.js'
import { searchMessages, searchChats, searchRecent } from '../src/search.js'

function seeded(file) {
  const db = openDb(file)
  db.prepare("INSERT INTO users(id, name, password_hash, created_at) VALUES(1, 'sam', 'x', 1)").run()
  db.prepare("INSERT INTO conversations(id, owner_user_id, title, session_state, created_at) VALUES('c1', 1, 'Garden', 'done', 1)").run()
  const add = db.prepare("INSERT INTO search_messages(user_id, convo_id, seq, ts, sender, body) VALUES(1, 'c1', ?, ?, 'agent:x', ?)")
  add.run(1, 1, 'plant the red tulips')
  add.run(2, 2, 'water the tulips daily')
  return { db, add }
}
const tmpDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-reader-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'j.db')
}

test('the search process answers every mode as the direct call does, without touching the main connection', async (t) => {
  const file = tmpDb(t)
  const { db } = seeded(file)
  const opts = { query: 'tulips', limit: 10 }
  const want = [searchMessages(db, 1, opts), searchChats(db, 1, opts), searchRecent(db, 1, opts)]
  assert.equal(want[0].hits.length, 2)
  const noMain = { prepare() { throw new Error('search ran on the main connection') } }
  const reader = createSearchReader({ db: noMain, dbPath: file })
  t.after(async () => { await reader.close(); db.close() })
  const got = await Promise.all([reader.messages(1, opts), reader.chats(1, opts), reader.recent(1, opts)])
  assert.deepEqual(got, want)
  assert.deepEqual(await reader.messages(1, { query: ' ' }), { badQuery: true })
  assert.deepEqual((await reader.messages(2, opts)).hits, [])
})

test('a message committed before the search is found by it', async (t) => {
  const file = tmpDb(t)
  const { db, add } = seeded(file)
  const reader = createSearchReader({ db, dbPath: file })
  t.after(async () => { await reader.close(); db.close() })
  assert.equal((await reader.messages(1, { query: 'hyacinth' })).hits.length, 0)
  add.run(3, 3, 'a hyacinth bulb')
  assert.equal((await reader.messages(1, { query: 'hyacinth' })).hits.length, 1)
})

test('a search process that cannot run fails its searches, and the next search starts a new one', async (t) => {
  const file = tmpDb(t)
  const reader = createSearchReader({ db: null, dbPath: file })
  t.after(() => reader.close())
  t.mock.method(console, 'error', () => {})
  await assert.rejects(reader.messages(1, { query: 'tulips' }))
  const { db } = seeded(file)
  t.after(() => db.close())
  assert.equal((await reader.messages(1, { query: 'tulips' })).hits.length, 2)
})

test('a search process killed mid-life is replaced', { skip: process.platform !== 'linux' }, async (t) => {
  const file = tmpDb(t)
  const { db } = seeded(file)
  const reader = createSearchReader({ db, dbPath: file })
  t.after(async () => { await reader.close(); db.close() })
  t.mock.method(console, 'error', () => {})
  await reader.messages(1, { query: 'tulips' })
  const pid = Number(fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).find((p) => {
    try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(file) } catch { return false }
  }))
  const doomed = assert.rejects(reader.messages(1, { query: 'tulips' }), /search_unavailable/)
  process.kill(pid, 'SIGKILL')
  // Either it answered first or it was killed first; both leave a working reader.
  await doomed.catch(() => {})
  await new Promise((r) => setTimeout(r, 100))
  assert.equal((await reader.messages(1, { query: 'tulips' })).hits.length, 2)
})

test('close fails what is waiting and refuses new searches', async (t) => {
  const file = tmpDb(t)
  const { db } = seeded(file)
  t.after(() => db.close())
  const reader = createSearchReader({ db, dbPath: file })
  const waiting = assert.rejects(reader.messages(1, { query: 'tulips' }), /search_unavailable/)
  await reader.close()
  await waiting
  await assert.rejects(reader.messages(1, { query: 'tulips' }), /search_unavailable/)
})

test('an in-memory database is searched directly', async (t) => {
  const { db } = seeded(':memory:')
  t.after(() => db.close())
  const reader = createSearchReader({ db, dbPath: ':memory:' })
  assert.equal((await reader.messages(1, { query: 'tulips' })).hits.length, 2)
  await reader.close()
})

test('a caller that leaves the queue is never searched for, and a full queue refuses at once', async (t) => {
  const file = tmpDb(t)
  const { db } = seeded(file)
  const reader = createSearchReader({ db, dbPath: file, queueMax: 3, queueMaxPerUser: 2 })
  t.after(async () => { await reader.close(); db.close() })
  const q = { query: 'tulips' }
  const leave = new AbortController()
  // The first runs; the next two wait.
  const first = reader.messages(1, q)
  const left = assert.rejects(reader.messages(1, q, { signal: leave.signal }), { name: 'AbortError' })
  const third = reader.messages(1, q)
  await assert.rejects(reader.messages(1, q), { statusCode: 503, message: 'search_busy' })
  const other = reader.messages(2, q)
  await assert.rejects(reader.messages(3, q), { message: 'search_busy' })
  leave.abort()
  await left
  assert.deepEqual((await Promise.all([first, third, other])).map((r) => r.hits.length), [2, 2, 0])
})

test('tracker ranking in the reader matches direct search across tiers and reader kinds', async (t) => {
  const file = tmpDb(t)
  const db = seed(file)
  const searchReader = createSearchReader({ dbPath: file })
  t.after(async () => { await searchReader.close(); db.close() })
  const { mission } = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'lantern export' })
  createMilestone(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', kind: 'progress', title: 'keel inspection', appendMarker: () => ({ seq: 1 }) })
  const item = (title, originConvoId = 'c1', originDeviceId = 1) => createItem(db, {
    userId: 1, kind: 'task', createdBy: 'agent', title, originConvoId, originDeviceId,
  }).item
  const commentItem = item('cargo manifest')
  addComment(db, { userId: 1, deviceId: 1, itemId: commentItem.id, author: 'user', body: 'export the lantern' })
  item('exporting lanterns')
  item('lantern cover instructions')
  const nearest = item('packing notes')
  const consent = item('lantern export consent')
  db.prepare("UPDATE items SET consent = '{}' WHERE id = ?").run(consent.id)
  const { memory } = upsertMemory(db, { userId: 1, name: 'private-note', description: 'lantern export', body: '', by: 'agent' })
  db.prepare('UPDATE memories SET origin_private=1 WHERE id=?').run(memory.id)

  const integration = insertIntegration(db, { userId: 1, displayName: 'Alerts' })
  const feedItem = item('lantern lantern lantern export export export', integration.feedConvoId, integration.deviceId)
  const movedItem = item('lantern export receiving', integration.feedConvoId, integration.deviceId)
  db.prepare("UPDATE items SET origin_convo_id='c1', origin_device_id=1 WHERE id=?").run(movedItem.id)
  const docId = db.prepare('SELECT id FROM search_docs WHERE ref_id=?').pluck().get(nearest.id)
  const similar = { embedder: { embedQuery: async () => [] }, store: { similarDocs: async () => [{ doc_id: docId, score: 0.95 }] } }

  const tracker = t.mock.method(searchReader, 'tracker')
  const who = { kind: 'agent', userId: 1, deviceId: 1 }
  for (const as of ['client', 'agent', 'framing_agent', 'org_peer', 'handover_copy', 'federation']) {
    const reader = readerOf(db, who, { as })
    const agent = as === 'agent' || as === 'framing_agent'
    const check = async (query, opts) => {
      const params = { query, ...opts, who, reader }
      const direct = await searchAll(db, 1, params)
      const before = tracker.mock.callCount()
      const child = await searchAll(db, 1, { ...params, searchReader })
      assert.ok(tracker.mock.callCount() > before)
      assert.equal(tracker.mock.calls[before].arguments[1].as, as)
      assert.deepEqual(child, direct, `${as}: ${query}`)
      return child.results
    }
    const filters = { excludePrivateOwned: agent, excludeConsent: agent }
    const mixed = await check('lantern export', filters)
    assert.equal(mixed.filter((h) => h.id === mission.id).length, 1)
    assert.ok(mixed.some((h) => h.id === commentItem.id && h.why === 'words' && h.field === 'comment'))
    assert.ok(mixed.some((h) => h.why === 'stemmed'))
    assert.equal(mixed.some((h) => h.id === consent.id), !agent)
    assert.equal(mixed.some((h) => h.id === memory.id), !agent)
    assert.equal(mixed.some((h) => h.id === feedItem.id), ['client', 'federation'].includes(as))
    const moved = mixed.find((h) => h.id === movedItem.id)
    assert.equal(!!moved, !['org_peer', 'handover_copy'].includes(as))
    if (moved) assert.equal(moved.snippet.includes('lantern'), ['client', 'framing_agent'].includes(as))
    const thin = await check('lantern export', { ...filters, kinds: ['item'], limit: 1 })
    assert.equal(thin.length, 1)
    assert.equal(thin[0].why, 'exact')
    const loose = await check('lantern export', { ...filters, kinds: ['item'], similar, limit: 12 })
    assert.ok(loose.some((h) => h.id === nearest.id && h.why === 'similar' && h.score === 0.95))
    if (agent || ['org_peer', 'handover_copy'].includes(as)) assert.ok(loose.some((h) => h.why === 'some_words'))
    assert.deepEqual((await check(`#${mission.num}`, filters)).map((h) => [h.id, h.why]), [[mission.id, 'number']])
    assert.deepEqual((await check('keel inspection', { kinds: ['mission'] })).map((h) => [h.id, h.field]), [[mission.id, 'milestone']])
  }
})

// A projects list needs only a user; every call reads the same rows.
const oneProject = (db, id, title) => db.prepare("INSERT INTO projects(id, user_id, num, title, state, origin_device_id, created_by, created_at, updated_at) VALUES(?, 1, ?, ?, 'open', 1, 'user', 1, 1)").run(id, Number(id.slice(1)), title)
const client = { state: null, excludePrivateOwned: false, who: { kind: 'client', userId: 1, deviceId: null }, as: 'client' }

test('a list asked for again while the same one waits is read once, for both', async (t) => {
  const file = tmpDb(t)
  const { db } = seeded(file)
  oneProject(db, 'p1', 'Garden')
  // Room for one waiting read: a second one would be refused.
  const reader = createSearchReader({ db, dbPath: file, queueMax: 1 })
  t.after(async () => { await reader.close(); db.close() })
  const running = reader.projects(1, client)
  const a = reader.projects(1, client)
  // Committed before the next two ask, so both must see it.
  oneProject(db, 'p2', 'Orchard')
  const b = reader.projects(1, client)
  const c = reader.projects(1, { ...client })
  await running
  const got = await Promise.all([a, b, c])
  assert.deepEqual(got.map((r) => r.length), [2, 2, 2])
})

test('a list is not shared with the read already running, another user, or a caller who sees something else', async (t) => {
  const file = tmpDb(t)
  const { db } = seeded(file)
  const reader = createSearchReader({ db, dbPath: file, queueMax: 1 })
  t.after(async () => { await reader.close(); db.close() })
  const running = reader.projects(1, client)
  const waiting = reader.projects(1, client)
  await assert.rejects(reader.projects(2, client), { message: 'search_busy' })
  await assert.rejects(reader.projects(1, { ...client, excludePrivateOwned: true }), { message: 'search_busy' })
  await assert.rejects(reader.missions(1, client), { message: 'search_busy' })
  await Promise.all([running, waiting])
})

test('a shared list is still read while one of its callers waits, and dropped with the last', async (t) => {
  const file = tmpDb(t)
  const { db } = seeded(file)
  const reader = createSearchReader({ db, dbPath: file, queueMax: 1 })
  t.after(async () => { await reader.close(); db.close() })
  const running = reader.projects(1, client)
  const leave = [new AbortController(), new AbortController()]
  const left = leave.map((l) => assert.rejects(reader.projects(1, client, { signal: l.signal }), { name: 'AbortError' }))
  leave[0].abort()
  await left[0]
  await assert.rejects(reader.missions(1, client), { message: 'search_busy' })
  leave[1].abort()
  await left[1]
  const next = reader.missions(1, client)
  await Promise.all([running, next])
})

test('tracker ranking in the reader matches direct search across tiers and reader kinds', async (t) => {
  const file = tmpDb(t)
  const db = seed(file)
  const searchReader = createSearchReader({ dbPath: file })
  t.after(async () => { await searchReader.close(); db.close() })
  const { mission } = createMission(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', title: 'lantern export' })
  createMilestone(db, { userId: 1, deviceId: 1, createdBy: 'agent', convoId: 'c1', kind: 'progress', title: 'keel inspection', appendMarker: () => ({ seq: 1 }) })
  const item = (title, originConvoId = 'c1', originDeviceId = 1) => createItem(db, {
    userId: 1, kind: 'task', createdBy: 'agent', title, originConvoId, originDeviceId,
  }).item
  const commentItem = item('cargo manifest')
  addComment(db, { userId: 1, deviceId: 1, itemId: commentItem.id, author: 'user', body: 'export the lantern' })
  item('exporting lanterns')
  item('lantern cover instructions')
  const nearest = item('packing notes')
  const consent = item('lantern export consent')
  db.prepare("UPDATE items SET consent = '{}' WHERE id = ?").run(consent.id)
  const { memory } = upsertMemory(db, { userId: 1, name: 'private-note', description: 'lantern export', body: '', by: 'agent' })
  db.prepare('UPDATE memories SET origin_private=1 WHERE id=?').run(memory.id)

  const integration = insertIntegration(db, { userId: 1, displayName: 'Alerts' })
  const feedItem = item('lantern lantern lantern export export export', integration.feedConvoId, integration.deviceId)
  const movedItem = item('lantern export receiving', integration.feedConvoId, integration.deviceId)
  db.prepare("UPDATE items SET origin_convo_id='c1', origin_device_id=1 WHERE id=?").run(movedItem.id)
  const docId = db.prepare('SELECT id FROM search_docs WHERE ref_id=?').pluck().get(nearest.id)
  const similar = { embedder: { embedQuery: async () => [] }, store: { similarDocs: async () => [{ doc_id: docId, score: 0.95 }] } }

  const tracker = t.mock.method(searchReader, 'tracker')
  const who = { kind: 'agent', userId: 1, deviceId: 1 }
  for (const as of ['client', 'agent', 'framing_agent', 'org_peer', 'handover_copy', 'federation']) {
    const reader = readerOf(db, who, { as })
    const agent = as === 'agent' || as === 'framing_agent'
    const check = async (query, opts) => {
      const params = { query, ...opts, who, reader }
      const direct = await searchAll(db, 1, params)
      const before = tracker.mock.callCount()
      const child = await searchAll(db, 1, { ...params, searchReader })
      assert.ok(tracker.mock.callCount() > before)
      assert.equal(tracker.mock.calls[before].arguments[1].as, as)
      assert.deepEqual(child, direct, `${as}: ${query}`)
      return child.results
    }
    const filters = { excludePrivateOwned: agent, excludeConsent: agent }
    const mixed = await check('lantern export', filters)
    assert.equal(mixed.filter((h) => h.id === mission.id).length, 1)
    assert.ok(mixed.some((h) => h.id === commentItem.id && h.why === 'words' && h.field === 'comment'))
    assert.ok(mixed.some((h) => h.why === 'stemmed'))
    assert.equal(mixed.some((h) => h.id === consent.id), !agent)
    assert.equal(mixed.some((h) => h.id === memory.id), !agent)
    assert.equal(mixed.some((h) => h.id === feedItem.id), ['client', 'federation'].includes(as))
    const moved = mixed.find((h) => h.id === movedItem.id)
    assert.equal(!!moved, !['org_peer', 'handover_copy'].includes(as))
    if (moved) assert.equal(moved.snippet.includes('lantern'), ['client', 'framing_agent'].includes(as))
    const thin = await check('lantern export', { ...filters, kinds: ['item'], limit: 1 })
    assert.equal(thin.length, 1)
    assert.equal(thin[0].why, 'exact')
    const loose = await check('lantern export', { ...filters, kinds: ['item'], similar, limit: 12 })
    assert.ok(loose.some((h) => h.id === nearest.id && h.why === 'similar' && h.score === 0.95))
    if (agent || ['org_peer', 'handover_copy'].includes(as)) assert.ok(loose.some((h) => h.why === 'some_words'))
    assert.deepEqual((await check(`#${mission.num}`, filters)).map((h) => [h.id, h.why]), [[mission.id, 'number']])
    assert.deepEqual((await check('keel inspection', { kinds: ['mission'] })).map((h) => [h.id, h.field]), [[mission.id, 'milestone']])
  }
})
