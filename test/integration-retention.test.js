import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db.js'
import { createUser } from '../src/auth.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { recordWrite, setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'
import { drainAsync, expireIntegrationWritesPass, runExpireIntegrationWrites, INTEGRATION_WRITES_KEEP_DAYS, INTEGRATION_IDEM_KEEP_DAYS } from '../src/retention.js'
import { startTestServer } from './helpers.js'

// The integrations' request audit is kept 90 days, by a paged pass of the
// retention schedule that yields between pages; the management audit is
// never pruned (spec: integration identities §8.2, AC 21).

const DAY = 24 * 3600000

async function seed(db, { old = 7, fresh = 3, now = Date.now() } = {}) {
  const alice = await createUser(db, 'alice', 'pw')
  const { deviceId } = insertIntegration(db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ['messages'] })
  for (let i = 0; i < old; i++) recordWrite(db, { deviceId, route: 'POST /integration/v1/messages', status: 201, result: 'ok', now: now - (INTEGRATION_WRITES_KEEP_DAYS + 1) * DAY - i })
  for (let i = 0; i < fresh; i++) recordWrite(db, { deviceId, route: 'POST /integration/v1/messages', status: 201, result: 'ok', now: now - (INTEGRATION_WRITES_KEEP_DAYS - 1) * DAY + i })
  db.prepare(`INSERT INTO integration_admin_log(integration_device_id, ts, action, actor, detail) VALUES(?, ?, 'create', 'admin_cli', NULL)`).run(deviceId, now - 400 * DAY)
  return deviceId
}

test('the pass deletes rows past 90 days a page at a time, yielding after each page', async () => {
  const db = openDb(':memory:')
  await seed(db)
  const gen = expireIntegrationWritesPass(db, { batchSize: 3 })
  let yields = 0
  const sizes = []
  let r
  for (;;) {
    r = gen.next()
    sizes.push(db.prepare('SELECT COUNT(*) n FROM integration_writes').get().n)
    if (r.done) break
    yields += 1
  }
  // 7 old rows in pages of 3: 3, 3, 1, then an empty read ends it.
  assert.equal(yields, 3)
  assert.deepEqual(sizes, [7, 4, 3, 3])
  assert.equal(r.value.expired, 7)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM integration_writes').get().n, 3)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM integration_admin_log').get().n, 1, 'the management audit is kept')
  // Again: nothing to do.
  assert.equal(runExpireIntegrationWrites(db).expired, 0)
  db.close()
})

test('driven by drainAsync it hands the loop back between pages', async () => {
  const db = openDb(':memory:')
  await seed(db, { old: 5, fresh: 1 })
  let turns = 0
  const r = await drainAsync(expireIntegrationWritesPass(db, { batchSize: 2 }), { yieldFn: async () => { turns += 1 } })
  assert.equal(r.expired, 5)
  assert.equal(turns, 3)
  db.close()
})

test('the retention schedule runs the pass', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integ-retention-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'j.db')
  const db = openDb(dbPath)
  await seed(db, { old: 4, fresh: 2 })
  db.close()
  const s = await startTestServer({ dbPath, mediaDir: path.join(dir, 'media') })
  t.after(() => s.close())
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM integration_writes').get().n, 2)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM integration_admin_log').get().n, 1)
})

test('an idempotency key outlives its audit row: a retry after 90 days replays, after a year it is a new write', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const token = newIntegrationToken()
  const { deviceId, feedConvoId } = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ['messages'], tokenHash: hashIntegrationToken(token) })
  const post = (body) => s.http('/integration/v1/messages', { method: 'POST', token, body })
  const texts = () => s.db.prepare("SELECT COUNT(*) n FROM events WHERE convo_id=? AND type='text'").get(feedConvoId).n
  const body = { text: 'deploy done', idem_key: 'd-1' }
  const first = await post(body)
  assert.equal(first.status, 201)
  assert.equal(texts(), 1)

  // 91 days on: the audit row is gone, the key is not.
  const r = runExpireIntegrationWrites(s.db, { now: Date.now() + (INTEGRATION_WRITES_KEEP_DAYS + 1) * DAY })
  assert.ok(r.expired >= 1)
  assert.equal(r.expiredKeys, 0)
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM integration_writes WHERE result='ok'").get().n, 0)
  const again = await post(body)
  assert.equal(again.status, 201)
  assert.deepEqual(again.json, first.json)
  assert.equal(texts(), 1, 'the retry stored nothing')
  const conflict = await post({ ...body, text: 'something else' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.error, 'idem_key_conflict')
  assert.equal(texts(), 1)

  // Past a year the key is forgotten: the same request is a new write.
  const r2 = runExpireIntegrationWrites(s.db, { now: Date.now() + (INTEGRATION_IDEM_KEEP_DAYS + 1) * DAY })
  assert.equal(r2.expiredKeys, 1)
  const fresh = await post(body)
  assert.equal(fresh.status, 201)
  assert.notEqual(fresh.json.seq, first.json.seq)
  assert.equal(texts(), 2)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM integration_idem WHERE integration_device_id=?').get(deviceId).n, 1)
})

test('the idempotency keys are filled once from the request audit when their table is first made', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integ-idem-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'j.db')
  let db = openDb(dbPath)
  const alice = await createUser(db, 'alice', 'pw')
  const { deviceId } = insertIntegration(db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ['messages'] })
  recordWrite(db, { deviceId, route: 'POST /integration/v1/messages', status: 201, result: 'ok', idemKey: 'k1', bodyHash: 'h1', answer: { seq: 7 } })
  recordWrite(db, { deviceId, route: 'POST /integration/v1/messages', status: 400, result: 'rejected', idemKey: 'k2' })
  db.exec('DROP TABLE integration_idem')
  db.close()
  db = openDb(dbPath)
  t.after(() => db.close())
  const rows = db.prepare('SELECT idem_key, body_hash, http_status, answer FROM integration_idem').all()
  assert.deepEqual(rows.map((x) => ({ ...x })), [{ idem_key: 'k1', body_hash: 'h1', http_status: 201, answer: '{"seq":7}' }])
})

test('a filing\'s key expires with its replay record: after a year the same key files a new item', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const token = newIntegrationToken()
  const { feedConvoId } = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ['notices'], tokenHash: hashIntegrationToken(token) })
  const file = (title) => s.http('/integration/v1/items', { method: 'POST', token, body: { kind: 'notice', title, idem_key: 'k' } })
  const items = () => s.db.prepare('SELECT title FROM items WHERE origin_convo_id=? ORDER BY created_at, id').all(feedConvoId).map((r) => r.title)
  const first = await file('disk full')
  assert.equal(first.status, 201)
  // Within the year the key still replays.
  runExpireIntegrationWrites(s.db, { now: Date.now() + (INTEGRATION_WRITES_KEEP_DAYS + 1) * DAY })
  assert.equal((await file('disk full')).json.id, first.json.id)
  assert.deepEqual(items(), ['disk full'])
  const r = runExpireIntegrationWrites(s.db, { now: Date.now() + (INTEGRATION_IDEM_KEEP_DAYS + 1) * DAY })
  assert.equal(r.expiredKeys, 1)
  const later = await file('backup failed')
  assert.equal(later.status, 201)
  assert.notEqual(later.json.id, first.json.id)
  assert.deepEqual(items(), ['disk full', 'backup failed'])
})
