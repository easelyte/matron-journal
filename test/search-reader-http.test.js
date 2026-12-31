// The search routes over a database file, where message search runs in
// another process (src/search-reader.js) and the journal's own state can
// change while a search waits.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { fakeEmbedder } from '../src/embedder.js'
import { append, upsertConversation } from '../src/journal.js'
import { createItem } from '../src/items.js'
import { createSearchReader } from '../src/search-reader.js'
import { upsertMemory, deleteMemory } from '../src/memories.js'
import { runVectorIndexer } from '../src/vector-index.js'

async function world(t, opts = {}) {
  const s = await startTestServer(opts)
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const agents = Object.fromEntries(['open', 'hidden'].map((n) => [n, createAgent(s.db, alice.id, n)]))
  for (const [n, a] of Object.entries(agents)) {
    upsertConversation(s.db, { id: n, ownerUserId: alice.id, title: n, agentDeviceId: a.deviceId })
    append(s.db, { userId: alice.id, convoId: n, sender: 'agent:x', type: 'text', payload: { body: `tulips in ${n}` } })
  }
  const setPrivate = (n, on) => s.db.prepare('UPDATE devices SET private=? WHERE id=?').run(on ? 1 : 0, agents[n].deviceId)
  return { s, agents, setPrivate }
}

const ROUTES = ['/search?q=tulips', '/search?q=tulips&mode=chats', '/search?q=tulips&mode=recent', '/search/all?q=tulips']
const convos = (r) => (r.json.hits ?? r.json.chats).map((h) => h.convo_id).sort()

// A reader that answers with both conversations after `during` has run, as if
// the journal had taken a write while the search was out.
const readerThat = (during) => {
  const rows = ['open', 'hidden'].map((id) => ({ convo_id: id }))
  const answer = (r) => async () => { await during(); return r }
  return { messages: answer({ hits: rows }), recent: answer({ hits: rows }), chats: answer({ chats: rows }), tracker: async () => ({ candidates: [] }), close: async () => {} }
}

test('every search route answers from the search process, and hides a private device', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-http-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { s, agents, setPrivate } = await world(t, { dbPath: path.join(dir, 'j.db') })
  setPrivate('hidden', true)
  for (const url of ROUTES) {
    assert.deepEqual(convos(await s.http(url, { token: agents.open.token })), ['open'], url)
    assert.deepEqual(convos(await s.http(url, { token: agents.hidden.token })), ['hidden', 'open'], url)
  }
})

test('an agent revoked while its search was out gets 401, not the results', async (t) => {
  let w = null
  const gone = () => w.s.db.prepare('DELETE FROM devices WHERE id=?').run(w.agents.open.deviceId)
  for (const url of ROUTES) {
    w = await world(t, { searchReader: readerThat(gone) })
    assert.equal((await w.s.http(url, { token: w.agents.open.token })).status, 401, url)
  }
})

test('a device that becomes private, or stops being it, while a search is out means asking again', async (t) => {
  let w = null
  let to = null
  w = await world(t, { searchReader: readerThat(() => w.setPrivate('hidden', to)) })
  for (const url of ROUTES) {
    // Either way round, for the device itself and for an ordinary agent.
    for (const [n, on] of [['hidden', false], ['hidden', true], ['open', true], ['open', false]]) {
      w.setPrivate('hidden', !on)
      to = on
      const r = await w.s.http(url, { token: w.agents[n].token })
      assert.deepEqual([r.status, r.json], [409, { error: 'visibility_changed' }], `${url} ${n} ${on}`)
    }
  }
})

test('a private device taking a conversation over, or a flag flipped and flipped back, means asking again too', async (t) => {
  let w = null
  let during = null
  w = await world(t, { searchReader: readerThat(() => during()) })
  w.setPrivate('hidden', true)
  const bob = await createUser(w.s.db, 'bob', 'pw')
  const bobs = createAgent(w.s.db, bob.id, 'bobs')
  const give = (n) => w.s.db.prepare("UPDATE conversations SET agent_device_id=? WHERE id='open'").run(w.agents[n].deviceId)
  const ask = (url) => w.s.http(url, { token: w.agents.open.token })
  for (const url of ROUTES) {
    during = () => give('hidden')
    assert.equal((await ask(url)).status, 409, `${url} takeover`)
    give('open')
    during = () => { w.setPrivate('hidden', false); w.setPrivate('hidden', true) }
    assert.equal((await ask(url)).status, 409, `${url} flipped back`)
    // Another account's device counts: it can run a room this account owns.
    during = () => { for (const on of [1, 0]) w.s.db.prepare('UPDATE devices SET private=? WHERE id=?').run(on, bobs.deviceId) }
    assert.equal((await ask(url)).status, 409, `${url} another account`)
    // Writes that change nobody's visibility don't.
    during = () => { w.setPrivate('hidden', true); give('open'); w.s.db.prepare("UPDATE conversations SET title='x'").run() }
    assert.equal((await ask(url)).status, 200, `${url} unrelated`)
  }
})

test('/search/all without chats checks the caller after the embedder too', async (t) => {
  let w = null
  let during = () => {}
  const base = fakeEmbedder()
  w = await world(t, { embedder: { ...base, embedQuery: async (q) => { during(); return base.embedQuery(q) } } })
  const ask = () => w.s.http('/search/all?q=find+the+tulips&chats=0', { token: w.agents.open.token })
  for (let i = 0; i < 100 && (await ask()).json.semantic !== 'ready'; i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal((await ask()).json.semantic, 'ready')
  during = () => w.setPrivate('hidden', true)
  assert.equal((await ask()).status, 409)
  // The framing feature decides how integration text is shaped for the caller.
  const framing = (v) => w.s.db.prepare('UPDATE devices SET features=? WHERE id=?').run(v, w.agents.open.deviceId)
  during = () => framing('["integration_framing"]')
  assert.equal((await ask()).status, 409)
  during = () => {}
  assert.equal((await ask()).status, 200)
  during = () => w.s.db.prepare('DELETE FROM devices WHERE id=?').run(w.agents.open.deviceId)
  assert.equal((await ask()).status, 401)
})

test('/memories/recall checks the caller after its wait too', async (t) => {
  let w = null
  let during = () => {}
  const base = fakeEmbedder({ dim: 3, vectors: { 'tulips Find the tulips.': [1, 0, 0], 'find the tulips': [1, 0, 0] } })
  w = await world(t, { embedder: { ...base, embedQuery: async (q) => { during(); return base.embedQuery(q) } } })
  w.setPrivate('open', true)
  w.setPrivate('hidden', true)
  const { user_id: userId } = w.s.db.prepare('SELECT user_id FROM devices WHERE id=?').get(w.agents.hidden.deviceId)
  upsertMemory(w.s.db, { userId, name: 'tulips', description: 'Find the tulips.', body: '', by: 'agent', originDeviceId: w.agents.hidden.deviceId })
  const recall = (mode) => w.s.http('/memories/recall', { method: 'POST', token: w.agents.open.token, body: { text: 'find the tulips', mode } })
  for (let i = 0; i < 100 && (await recall('auto')).json.semantic !== 'ready'; i++) await new Promise((r) => setTimeout(r, 20))
  // The server's own pass may have run before the memory was there.
  await runVectorIndexer(w.s.db, base)
  for (const mode of ['query', 'auto']) {
    const ask = () => recall(mode)
    during = () => {}
    assert.deepEqual((await ask()).json.memories.map((m) => m.name), ['tulips'], mode)
    // Private when it asked, ordinary by the time the answer is ready.
    during = () => w.setPrivate('open', false)
    const r = await ask()
    assert.deepEqual([r.status, r.json.memories], [200, []], mode)
    w.setPrivate('open', true)
    // One that never settles is refused rather than answered.
    let on = false
    during = () => { w.setPrivate('open', on); on = !on }
    assert.deepEqual(await ask(), { status: 503, json: { error: 'search_busy' } }, mode)
    w.setPrivate('open', true)
  }
})

test('another process flipping a device private and back is seen', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-http-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'j.db')
  let during = () => {}
  const w = await world(t, { dbPath, searchReader: readerThat(() => during()) })
  const other = new Database(dbPath)
  t.after(() => other.close())
  assert.equal((await w.s.http(ROUTES[0], { token: w.agents.open.token })).status, 200)
  during = () => { for (const on of [1, 0]) other.prepare('UPDATE devices SET private=? WHERE id=?').run(on, w.agents.hidden.deviceId) }
  for (const url of ROUTES) assert.equal((await w.s.http(url, { token: w.agents.open.token })).status, 409, url)
})

test('a caller signed out while its search failed hears 401, not try again', async (t) => {
  let w = null
  const out = async () => {
    w.s.db.prepare('DELETE FROM devices WHERE id=?').run(w.agents.open.deviceId)
    throw Object.assign(new Error('search_unavailable'), { statusCode: 503, body: { error: 'search_unavailable' } })
  }
  const found = async () => ({ candidates: [] })
  for (const [url, tracker] of [...ROUTES.map((url) => [url, out]), [ROUTES[3], found]]) {
    w = await world(t, { searchReader: { messages: out, chats: out, recent: out, tracker, close: async () => {} } })
    assert.equal((await w.s.http(url, { token: w.agents.open.token })).status, 401, url)
  }
})

test('a failed search is a 503; the tracker results stand without their chats', async (t) => {
  const fail = async () => { throw Object.assign(new Error('search_unavailable'), { statusCode: 503, body: { error: 'search_unavailable' } }) }
  const { s, agents } = await world(t, { searchReader: { messages: fail, chats: fail, recent: fail, tracker: async () => ({ candidates: [] }), close: async () => {} } })
  for (const url of ROUTES.slice(0, 3)) {
    const r = await s.http(url, { token: agents.open.token })
    assert.deepEqual([r.status, r.json], [503, { error: 'search_unavailable' }], url)
  }
  const all = await s.http(ROUTES[3], { token: agents.open.token })
  assert.equal(all.status, 200)
  assert.ok(Array.isArray(all.json.results))
  assert.equal('chats' in all.json, false)
})

const recallOptions = (token, text) => ({ method: 'POST', token, body: { text, mode: 'query' } })

function databaseFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-http-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'j.db')
}

test('tracker search and query recall rank in the reader process', async (t) => {
  const { s, agents } = await world(t, { dbPath: databaseFile(t) })
  const { token, deviceId } = agents.open
  upsertMemory(s.db, { userId: 1, name: 'garden', description: 'plant the tulips', body: '', by: 'agent', originDeviceId: deviceId })
  const prepare = s.db.prepare.bind(s.db)
  let rankingCalls = 0
  t.mock.method(s.db, 'prepare', (sql) => {
    const stmt = prepare(sql)
    if (!/bm25\s*\(/i.test(sql)) return stmt
    return { all: (...args) => { rankingCalls++; return stmt.all(...args) } }
  })
  const strict = await s.http('/search/all?q=tulips&chats=0', { token })
  assert.deepEqual(strict.json.results.map((h) => h.why), ['words'])
  assert.equal(rankingCalls, 0)
  const loose = await s.http('/search/all?q=tulips+primroses&chats=0', { token })
  assert.deepEqual(loose.json.results.map((h) => h.why), ['some_words'])
  assert.equal(rankingCalls, 0)
  const recall = await s.http('/memories/recall', recallOptions(token, 'plant tulips'))
  assert.deepEqual(recall.json.memories.map((m) => m.name), ['garden'])
  assert.equal(rankingCalls, 0)
})

test('tracker search and recall check candidates after the last reader wait', async (t) => {
  const dbPath = databaseFile(t)
  const child = createSearchReader({ dbPath })
  let during = () => {}
  const searchReader = {
    ...child,
    async tracker(userId, opts, control) {
      const result = await child.tracker(userId, opts, control)
      during(opts, result.candidates)
      return result
    },
  }
  const { s, agents } = await world(t, { dbPath, searchReader })
  const { token, deviceId } = agents.open
  const item = (title) => createItem(s.db, { userId: 1, deviceId, originDeviceId: deviceId, originConvoId: 'open', createdBy: 'agent', kind: 'task', title }).item
  const deleted = item('paint tulips for the garden')
  const edited = item('paint tulips in spring')
  const hidden = item('tulips behind the fence')
  const kept = item('paint tulips on paper')
  during = ({ someWords }, candidates) => {
    if (!someWords) return
    assert.ok(candidates.some((c) => c.ref_id === hidden.id))
    s.db.prepare('DELETE FROM items WHERE id = ?').run(deleted.id)
    s.db.prepare("UPDATE items SET title = 'daffodils' WHERE id = ?").run(edited.id)
    s.db.prepare("UPDATE items SET consent = '{}' WHERE id = ?").run(hidden.id)
    s.db.prepare("UPDATE items SET title = 'paint tulips on a wall' WHERE id = ?").run(kept.id)
  }
  const r = await s.http('/search/all?q=paint+tulips&chats=0', { token })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.results.map((h) => [h.id, h.snippet]), [[kept.id, '**paint tulips** on a wall']])

  const { memory } = upsertMemory(s.db, { userId: 1, name: 'garden', description: 'plant the tulips', body: '', by: 'agent', originDeviceId: deviceId })
  during = (_opts, candidates) => {
    assert.ok(candidates.some((c) => c.ref_id === memory.id))
    deleteMemory(s.db, 1, memory.id)
  }
  const recall = await s.http('/memories/recall', recallOptions(token, 'tulips'))
  assert.deepEqual([recall.status, recall.json.memories], [200, []])
})

test('recall asks again itself when who may read what changes, and is busy after three tries', async (t) => {
  let w = null
  let tries = 0
  let changes = 0
  const tracker = async () => {
    if (++tries <= changes) for (const on of [true, false]) w.setPrivate('hidden', on)
    return { candidates: [] }
  }
  const none = async () => ({ hits: [], chats: [] })
  w = await world(t, { searchReader: { messages: none, chats: none, recent: none, tracker, close: async () => {} } })
  const ask = () => fetch(`${w.s.base}/memories/recall`, {
    method: 'POST',
    headers: { authorization: `Bearer ${w.agents.open.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'tulips', mode: 'query' }),
  })
  changes = 2
  const found = await ask()
  assert.deepEqual([found.status, (await found.json()).memories, tries], [200, [], 3])
  tries = 0
  changes = Infinity
  const busy = await ask()
  assert.deepEqual([busy.status, await busy.json(), busy.headers.get('retry-after'), tries], [503, { error: 'search_busy' }, '5', 3])
})

test('the chat read is the last wait: tracker rows changed during it are not answered', async (t) => {
  const dbPath = databaseFile(t)
  const child = createSearchReader({ dbPath })
  const reads = []
  let during = () => {}
  const searchReader = {
    ...child,
    async tracker(...args) { reads.push('tracker'); return child.tracker(...args) },
    async chats(...args) {
      reads.push('chats')
      const result = await child.chats(...args)
      during()
      return result
    },
  }
  const { s, agents } = await world(t, { dbPath, searchReader })
  const { token, deviceId } = agents.open
  const item = (title) => createItem(s.db, { userId: 1, deviceId, originDeviceId: deviceId, originConvoId: 'open', createdBy: 'agent', kind: 'task', title }).item
  const deleted = item('paint tulips for the garden')
  const kept = item('paint tulips on paper')
  during = () => s.db.prepare('DELETE FROM items WHERE id = ?').run(deleted.id)
  const r = await s.http('/search/all?q=paint+tulips', { token })
  assert.deepEqual(r.json.results.map((h) => h.id), [kept.id])
  assert.ok(Array.isArray(r.json.chats))
  assert.deepEqual(reads, ['tracker', 'tracker', 'chats'])
})

function childPid(dbPath) {
  const pid = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).find((p) => {
    try {
      const args = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0')
      return args[1]?.endsWith('/search-child.js') && args[2] === dbPath
    } catch { return false }
  })
  assert.ok(pid, 'search process is running')
  return Number(pid)
}

test('a killed tracker reader returns 503 and is replaced for the next request', { skip: process.platform !== 'linux' }, async (t) => {
  const dbPath = databaseFile(t)
  const child = createSearchReader({ dbPath })
  let queued
  const searchReader = {
    ...child,
    tracker(...args) {
      const result = child.tracker(...args)
      queued?.()
      return result
    },
  }
  const { s, agents } = await world(t, { dbPath, searchReader })
  const ask = () => s.http('/search/all?q=tulips&chats=0', { token: agents.open.token })
  assert.equal((await ask()).status, 200)
  const pid = childPid(dbPath)
  process.kill(pid, 'SIGSTOP')
  const running = new Promise((resolve) => { queued = resolve })
  const result = ask()
  await running
  process.kill(pid, 'SIGKILL')
  assert.deepEqual(await result, { status: 503, json: { error: 'search_unavailable' } })
  assert.equal((await ask()).status, 200)
})

test('a disconnected tracker or recall caller frees its place in the search queue', { skip: process.platform !== 'linux' }, async (t) => {
  const dbPath = databaseFile(t)
  const child = createSearchReader({ dbPath, queueMax: 1 })
  let observe = () => {}
  const searchReader = {
    ...child,
    tracker(...args) {
      const result = child.tracker(...args)
      observe(result)
      return result
    },
  }
  const { s, agents } = await world(t, { dbPath, searchReader })
  const token = agents.open.token
  await child.tracker(1, { query: 'tulips' })
  const pid = childPid(dbPath)
  for (const pathname of ['/search/all?q=tulips&chats=0', '/memories/recall']) {
    process.kill(pid, 'SIGSTOP')
    const holder = child.tracker(1, { query: 'tulips' })
    const queued = Promise.withResolvers()
    const dropped = Promise.withResolvers()
    observe = (result) => {
      queued.resolve()
      result.then(dropped.resolve, dropped.reject)
    }
    const controller = new AbortController()
    const response = fetch(s.base + pathname, {
      signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(pathname.startsWith('/memories') ? { method: 'POST', body: JSON.stringify({ text: 'tulips' }) } : {}),
    })
    const disconnected = assert.rejects(response, { name: 'AbortError' })
    await queued.promise
    observe = () => {}
    assert.deepEqual(await s.http('/memories/recall', recallOptions(token, 'tulips')), { status: 503, json: { error: 'search_busy' } })
    assert.deepEqual(await s.http('/search/all?q=tulips&chats=0', { token }), { status: 503, json: { error: 'search_busy' } })
    const aborted = assert.rejects(dropped.promise, { name: 'AbortError' })
    controller.abort()
    await disconnected
    let timer
    try {
      await Promise.race([aborted, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('the search was still queued after its caller hung up')), 5000)
      })])
    } finally {
      // A paused reader would keep the server, and this test, from ending.
      clearTimeout(timer)
      process.kill(pid, 'SIGCONT')
    }
    await Promise.all([holder, child.tracker(1, { query: 'tulips' })])
  }
})
