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
import { upsertMemory } from '../src/memories.js'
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
  return { messages: answer({ hits: rows }), recent: answer({ hits: rows }), chats: answer({ chats: rows }), close: async () => {} }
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
    assert.equal((await ask()).status, 409, mode)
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
  for (const url of ROUTES) {
    w = await world(t, { searchReader: { messages: out, chats: out, recent: out, close: async () => {} } })
    assert.equal((await w.s.http(url, { token: w.agents.open.token })).status, 401, url)
  }
})

test('a failed search is a 503; the tracker results stand without their chats', async (t) => {
  const fail = async () => { throw Object.assign(new Error('search_unavailable'), { statusCode: 503, body: { error: 'search_unavailable' } }) }
  const { s, agents } = await world(t, { searchReader: { messages: fail, chats: fail, recent: fail, close: async () => {} } })
  for (const url of ROUTES.slice(0, 3)) {
    const r = await s.http(url, { token: agents.open.token })
    assert.deepEqual([r.status, r.json], [503, { error: 'search_unavailable' }], url)
  }
  const all = await s.http(ROUTES[3], { token: agents.open.token })
  assert.equal(all.status, 200)
  assert.ok(Array.isArray(all.json.results))
  assert.equal('chats' in all.json, false)
})
