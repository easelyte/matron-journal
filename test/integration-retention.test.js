import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db.js'
import { createUser } from '../src/auth.js'
import { insertIntegration } from '../src/integrations.js'
import { recordWrite } from '../src/integration-api.js'
import { drainAsync, expireIntegrationWritesPass, runExpireIntegrationWrites, INTEGRATION_WRITES_KEEP_DAYS } from '../src/retention.js'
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
