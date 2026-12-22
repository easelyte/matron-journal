import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db.js'
import { createSearchReader } from '../src/search-reader.js'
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
