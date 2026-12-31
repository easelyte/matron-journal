import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { openDb, addIntegrations } from '../src/db.js'
import { createUser, createAgent, login, revokeDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { createItem, getItem } from '../src/items.js'
import { offerHandover, acceptHandover } from '../src/item-handover.js'
import {
  INTEGRATION_SYSTEM_PREFIX, cleanDisplayName, insertIntegration, isIntegrationDevice, integrationSource,
} from '../src/integrations.js'

const OLD_CHECK = "CHECK(kind IN ('client','agent'))"
const NEW_CHECK = "CHECK(kind IN ('client','agent','integration'))"
const devicesSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='devices'").get().sql
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)

function tmpDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-integration-schema-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'journal.db')
}

test('fresh database: widened kind CHECK, integration tables and columns', () => {
  const db = openDb(':memory:')
  assert.ok(devicesSql(db).includes(NEW_CHECK))
  for (const t of ['integrations', 'integration_writes', 'integration_admin_log', 'integration_held_markers']) {
    assert.ok(tables(db).includes(t), t)
  }
  assert.deepEqual(cols(db, 'integrations'), ['device_id', 'user_id', 'slug', 'display_name', 'feed_convo_id', 'scopes',
    'push_level', 'caps', 'created_at', 'created_by_device_id', 'revoked_at', 'revoked_token_hash', 'removed_at', 'suspended_at', 'suspended_reason'])
  assert.deepEqual(cols(db, 'integration_writes'), ['id', 'integration_device_id', 'ts', 'route', 'http_status', 'result',
    'count', 'item_id', 'item_kind', 'event_seq', 'idem_key', 'ip', 'bytes', 'body_hash', 'answer'])
  assert.deepEqual(cols(db, 'integration_admin_log'), ['id', 'integration_device_id', 'ts', 'action', 'actor',
    'actor_device_id', 'ip', 'detail'])
  assert.deepEqual(cols(db, 'integration_held_markers'), ['id', 'item_id', 'payload', 'created_at'])
  assert.ok(cols(db, 'items').includes('filed_by_device_id'))
  assert.ok(cols(db, 'items').includes('pending_owner'))
  assert.ok(cols(db, 'item_comments').includes('source_device_id'))
  assert.ok(cols(db, 'devices').includes('features'))
  db.close()
})

test('insertIntegration: device, feed conversation and integrations row; slug unique per user', async () => {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const bob = await createUser(db, 'bob', 'pw')
  const box = createAgent(db, alice.id, 'box-a')
  const { deviceId, feedConvoId } = insertIntegration(db, { userId: alice.id, slug: 'github', displayName: '  Git   Hub ', scopes: ['notices'] })
  assert.ok(deviceId > box.deviceId)
  const dev = db.prepare('SELECT * FROM devices WHERE id=?').get(deviceId)
  assert.equal(dev.kind, 'integration')
  assert.equal(dev.name, 'Git Hub')
  assert.match(dev.token_hash, /^[0-9a-f]{64}$/)
  const feed = db.prepare('SELECT * FROM conversations WHERE id=?').get(feedConvoId)
  assert.equal(feed.title, 'Git Hub')
  assert.equal(feed.system, `${INTEGRATION_SYSTEM_PREFIX}${deviceId}`)
  assert.equal(feed.agent_device_id, null)
  const row = db.prepare('SELECT * FROM integrations WHERE device_id=?').get(deviceId)
  assert.equal(row.slug, 'github')
  assert.equal(row.display_name, 'Git Hub')
  assert.equal(row.feed_convo_id, feedConvoId)
  assert.equal(row.scopes, '["notices"]')
  assert.equal(row.push_level, 'normal')
  assert.ok(isIntegrationDevice(db, deviceId))
  assert.equal(isIntegrationDevice(db, box.deviceId), false)
  assert.equal(isIntegrationDevice(db, 999), false)
  assert.deepEqual(integrationSource(db, deviceId), { type: 'integration', slug: 'github', display_name: 'Git Hub' })
  assert.equal(integrationSource(db, box.deviceId), null)
  // Two token hashes made up for two integrations never collide.
  const second = insertIntegration(db, { userId: alice.id, slug: 'backups', displayName: 'Backups' })
  assert.notEqual(db.prepare('SELECT token_hash FROM devices WHERE id=?').get(second.deviceId).token_hash, dev.token_hash)
  assert.throws(() => insertIntegration(db, { userId: alice.id, slug: 'github', displayName: 'Other' }), /UNIQUE/)
  assert.ok(insertIntegration(db, { userId: bob.id, slug: 'github', displayName: 'GitHub' }).deviceId)
  assert.ok(insertIntegration(db, { userId: alice.id, slug: null, displayName: 'No slug' }).deviceId)
  assert.ok(insertIntegration(db, { userId: alice.id, slug: null, displayName: 'No slug 2' }).deviceId)
  assert.throws(() => insertIntegration(db, { userId: alice.id, slug: 'bad', displayName: 'a\u0001b' }), /display_name_invalid/)
  assert.equal(db.prepare("SELECT COUNT(*) n FROM devices WHERE name='a\u0001b'").get().n, 0)
  // Removed: the integrations row goes, the device row stays as a tombstone.
  db.prepare('DELETE FROM integrations WHERE device_id=?').run(deviceId)
  assert.deepEqual(integrationSource(db, deviceId), { type: 'integration', slug: null, display_name: 'Git Hub', device_id: deviceId })
  db.close()
})

test('a new item records the device that filed it, and a handover keeps it', async () => {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const boxA = createAgent(db, alice.id, 'box-a')
  const boxB = createAgent(db, alice.id, 'box-b')
  upsertConversation(db, { id: 'ca', ownerUserId: alice.id, title: 'A', agentDeviceId: boxA.deviceId })
  upsertConversation(db, { id: 'cb', ownerUserId: alice.id, title: 'B', agentDeviceId: boxB.deviceId })
  const it = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'ca', originDeviceId: boxA.deviceId, createdBy: 'agent' }).item
  const filedBy = () => db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(it.id).d
  assert.equal(filedBy(), boxA.deviceId)
  assert.equal(it.filed_by_device_id, undefined, 'not on the wire yet')
  assert.equal(it.pending_owner, undefined, 'not on the wire yet')
  assert.equal(it.device_name, 'box-a')
  offerHandover(db, { userId: alice.id, itemId: it.id, toConvoId: 'cb', offeredBy: 'owner', offeredByDeviceId: boxA.deviceId, offeredByConvoId: 'ca' })
  acceptHandover(db, { userId: alice.id, itemId: it.id })
  const after = getItem(db, alice.id, it.id)
  assert.equal(after.origin_device_id, boxB.deviceId)
  assert.equal(filedBy(), boxA.deviceId)
  assert.equal(after.device_name, 'box-a')
  // The journal's own items (device 0) have no filing device.
  const own = createItem(db, { userId: alice.id, kind: 'notice', title: 'N', originConvoId: 'ca', originDeviceId: 0, createdBy: 'agent' }).item
  assert.equal(db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(own.id).d, null)
  db.close()
})

test('an item an integration filed is never headed with a box name', async () => {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const { deviceId, feedConvoId } = insertIntegration(db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  const it = createItem(db, { userId: alice.id, kind: 'notice', title: 'Build failed', originConvoId: feedConvoId, originDeviceId: deviceId, createdBy: 'agent' }).item
  assert.equal(db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(it.id).d, deviceId)
  assert.equal(it.device_name, null)
  db.close()
})

// The shape a database had before integrations: the old kind CHECK, no
// integration tables, no new columns. Everything else is current.
function makeLegacy(db) {
  db.exec(`DROP TABLE integrations; DROP TABLE integration_writes; DROP TABLE integration_admin_log; DROP TABLE integration_held_markers;
    ALTER TABLE items DROP COLUMN filed_by_device_id; ALTER TABLE items DROP COLUMN pending_owner;
    ALTER TABLE item_comments DROP COLUMN source_device_id;`)
  db.unsafeMode(true)
  db.pragma('writable_schema = ON')
  db.prepare("UPDATE sqlite_master SET sql=replace(sql, ?, ?) WHERE type='table' AND name='devices'").run(NEW_CHECK, OLD_CHECK)
  db.pragma('writable_schema = OFF')
  db.unsafeMode(false)
}

test('a database from before integrations is migrated once, keeping devices, ids and the filer', async (t) => {
  const dbPath = tmpDb(t)
  let db = openDb(dbPath)
  const alice = await createUser(db, 'alice', 'pw')
  const bob = await createUser(db, 'bob', 'pw')
  const boxA = createAgent(db, alice.id, 'box-a')
  const boxB = createAgent(db, alice.id, 'box-b')
  const phone = await login(db, { username: 'alice', password: 'pw', deviceName: 'phone' })
  const gone = createAgent(db, alice.id, 'gone')
  revokeDevice(db, gone.deviceId) // the high-water is above every live id
  db.exec("UPDATE devices SET private=1, private_eligible=1, tag_char='A', features='[\"x\"]' WHERE name='box-b'")
  upsertConversation(db, { id: 'ca', ownerUserId: alice.id, title: 'A', agentDeviceId: boxA.deviceId })
  upsertConversation(db, { id: 'cb', ownerUserId: alice.id, title: 'B', agentDeviceId: boxB.deviceId })
  upsertConversation(db, { id: 'cbob', ownerUserId: bob.id, title: 'Bob', agentDeviceId: boxB.deviceId })
  const mk = (o) => createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'ca', createdBy: 'agent', ...o }).item.id
  const plain = mk({ originDeviceId: boxA.deviceId })
  const byUser = mk({ originDeviceId: phone.deviceId, createdBy: 'user' })
  const journalOwn = mk({ originDeviceId: 0 })
  const handed = mk({ originDeviceId: boxA.deviceId })
  const handedGone = mk({ originDeviceId: boxA.deviceId })
  const handedForeign = mk({ originDeviceId: boxA.deviceId })
  db.prepare("UPDATE items SET filed_convo_id='cb', origin_convo_id='ca' WHERE id=?").run(handed)
  db.prepare("UPDATE items SET filed_convo_id='nowhere', origin_device_id=? WHERE id=?").run(boxB.deviceId, handedGone)
  db.prepare("UPDATE items SET filed_convo_id='cbob' WHERE id=?").run(handedForeign)
  // A row in a table whose foreign key names devices ON DELETE CASCADE.
  db.prepare('INSERT INTO seen_devices(device_id, first_at) VALUES (?, ?)').run(phone.deviceId, 1234)
  const devices = db.prepare('SELECT * FROM devices ORDER BY id').all()
  const deviceCols = db.pragma('table_info(devices)')
  const objects = () => db.prepare(`SELECT type,name,sql FROM sqlite_master
    WHERE type IN ('index','trigger','view') AND sql IS NOT NULL ORDER BY name`).all()
    .filter((o) => !/integration/.test(o.name) && !/integration_/.test(o.sql))
  makeLegacy(db)
  const beforeObjects = objects()
  const triggerCount = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name='devices'").get().n
  assert.ok(triggerCount >= 5)
  const highWater = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='devices'").get().seq
  assert.equal(highWater, gone.deviceId)
  // Today's FILER_DEVICE derivation, read off the legacy database.
  const derived = new Map(db.prepare(`SELECT i.id, CASE WHEN i.filed_convo_id IS NULL THEN i.origin_device_id
    ELSE (SELECT fc.agent_device_id FROM conversations fc WHERE fc.id = i.filed_convo_id AND fc.owner_user_id = i.user_id) END AS d
    FROM items i`).all().map((r) => [r.id, r.d]))
  db.close()

  db = openDb(dbPath)
  assert.ok(devicesSql(db).includes(NEW_CHECK))
  assert.deepEqual(db.prepare('SELECT * FROM devices ORDER BY id').all(), devices)
  assert.deepEqual(db.pragma('table_info(devices)'), deviceCols)
  assert.deepEqual(objects(), beforeObjects)
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='devices'").get().seq, highWater)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
  assert.ok(db.prepare('SELECT 1 FROM private_devices WHERE id=?').get(boxB.deviceId))
  const filedBy = new Map(db.prepare('SELECT id, filed_by_device_id AS d FROM items').all().map((r) => [r.id, r.d]))
  for (const [id, d] of derived) assert.equal(filedBy.get(id), d === 0 ? null : d, id)
  assert.equal(filedBy.get(plain), boxA.deviceId)
  assert.equal(filedBy.get(byUser), phone.deviceId)
  assert.equal(filedBy.get(journalOwn), null)
  assert.equal(filedBy.get(handed), boxB.deviceId)
  assert.equal(filedBy.get(handedGone), null)
  assert.equal(filedBy.get(handedForeign), null)
  assert.equal(getItem(db, alice.id, plain).device_name, 'box-a')
  assert.throws(() => db.prepare("UPDATE devices SET kind='other' WHERE id=?").run(boxA.deviceId), /CHECK/)
  // A new device still allocates above the high-water.
  const integ = insertIntegration(db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  assert.equal(integ.deviceId, gone.deviceId + 1)
  db.close()

  // Re-opening is a no-op: the table is not rebuilt, a stored filer is
  // never touched (a changed filer stays changed), and a NULL whose
  // derivation is NULL stays NULL. An item filed while a rollback ran the
  // previous binary (column kept, never written) gets its filer.
  db = openDb(dbPath)
  db.prepare('UPDATE items SET filed_by_device_id=? WHERE id=?').run(boxB.deviceId, plain)
  db.prepare('UPDATE items SET filed_by_device_id=NULL WHERE id=?').run(byUser)
  const sqlBefore = devicesSql(db)
  const rootpage = db.prepare("SELECT rootpage FROM sqlite_master WHERE type='table' AND name='devices'").get().rootpage
  db.close()
  db = openDb(dbPath)
  assert.equal(devicesSql(db), sqlBefore)
  assert.equal(db.prepare("SELECT rootpage FROM sqlite_master WHERE type='table' AND name='devices'").get().rootpage, rootpage)
  assert.equal(db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(plain).d, boxB.deviceId)
  assert.equal(db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(byUser).d, phone.deviceId, 'filed during a rollback')
  assert.equal(db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(handedGone).d, null)
  assert.equal(db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(journalOwn).d, null)
  assert.equal(db.prepare("SELECT kind FROM devices WHERE id=?").get(integ.deviceId).kind, 'integration')
  // The cascades still work: the row survived the rebuild, and goes with
  // its device. Last, as the revoke moves the phone's open items to the
  // box running their conversation.
  const seenRow = () => db.prepare('SELECT device_id, first_at FROM seen_devices WHERE device_id=?').get(phone.deviceId)
  assert.deepEqual(seenRow(), { device_id: phone.deviceId, first_at: 1234 })
  revokeDevice(db, phone.deviceId)
  assert.equal(seenRow(), undefined)
  db.close()
})

test('cleanDisplayName: collapse, trim, alphabet and the 80 limit', () => {
  assert.equal(cleanDisplayName('  GitHub   Actions\t\n CI  '), 'GitHub Actions CI')
  assert.equal(cleanDisplayName("Ops & Backups: nightly #2 / alice@example.com +1 o'clock_x-y"), "Ops & Backups: nightly #2 / alice@example.com +1 o'clock_x-y")
  assert.equal(cleanDisplayName('Café Zürich'), 'Café Zürich')
  assert.equal(cleanDisplayName('Git​Hub‮'), 'GitHub', 'format characters stripped')
  assert.equal(cleanDisplayName('a'.repeat(80)), 'a'.repeat(80))
  assert.equal(cleanDisplayName(`  ${'a'.repeat(40)}     ${'b'.repeat(39)}  `), `${'a'.repeat(40)} ${'b'.repeat(39)}`, '80 after collapsing')
  assert.equal(cleanDisplayName('a'.repeat(81)), null)
  assert.equal(cleanDisplayName(''), null)
  assert.equal(cleanDisplayName('   \t '), null)
  assert.equal(cleanDisplayName('​‍'), null)
  assert.equal(cleanDisplayName('Git<Hub>'), null)
  assert.equal(cleanDisplayName('line\u0000break'), null)
  assert.equal(cleanDisplayName('emoji 🚀'), null)
  assert.equal(cleanDisplayName(null), null)
  assert.equal(cleanDisplayName(42), null)
})

// The server and the admin CLI can open the same file at the same moment.
// Each opener is its own process, all released at the same instant, so
// their probes and ALTERs interleave the way a real race would; every
// column probe has to run under the write lock or the second ALTER fails.
test('two openers migrating the same old database at once both succeed', async (t) => {
  const { spawn } = await import('node:child_process')
  const dbPath = tmpDb(t)
  let db = openDb(dbPath)
  const alice = await createUser(db, 'alice', 'pw')
  const boxA = createAgent(db, alice.id, 'box-a')
  upsertConversation(db, { id: 'ca', ownerUserId: alice.id, title: 'A', agentDeviceId: boxA.deviceId })
  const id = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'ca', originDeviceId: boxA.deviceId, createdBy: 'agent' }).item.id
  makeLegacy(db)
  db.close()

  const dbUrl = new URL('../src/db.js', import.meta.url).href
  // Load the module first, then spin until the shared start time.
  const code = `const { openDb } = await import(process.argv[1])
    const at = Number(process.argv[3]); while (Date.now() < at) {}
    openDb(process.argv[2]).close()`
  const opener = (at) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, dbUrl, dbPath, String(at)], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (status) => resolve(status === 0 ? null : err))
  })
  for (let round = 0; round < 2; round++) {
    if (round > 0) {
      db = openDb(dbPath)
      makeLegacy(db)
      db.close()
    }
    const at = Date.now() + 1500
    assert.deepEqual(await Promise.all([opener(at), opener(at), opener(at), opener(at)]), [null, null, null, null], `round ${round}`)

    db = openDb(dbPath)
    assert.ok(devicesSql(db).includes(NEW_CHECK))
    assert.ok(cols(db, 'items').includes('pending_owner'))
    assert.ok(cols(db, 'item_comments').includes('source_device_id'))
    assert.equal(db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(id).d, boxA.deviceId)
    // The backfill fills only NULLs: a later change sticks.
    db.prepare('UPDATE items SET filed_by_device_id=4242 WHERE id=?').run(id)
    db.close()
    db = openDb(dbPath)
    assert.equal(db.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(id).d, 4242)
    db.close()
  }
})

// The same race, made deterministic on two handles: opener A runs its whole
// migration right after opener B's first column probe returns, the worst
// interleaving. B must not trust a probe taken before the lock: either A is
// held off by B's lock, or B sees A's columns. The backfill fills only NULLs.
test('a second opener migrating between the other one\'s probe and ALTER', async (t) => {
  const dbPath = tmpDb(t)
  let db = openDb(dbPath)
  const alice = await createUser(db, 'alice', 'pw')
  const boxA = createAgent(db, alice.id, 'box-a')
  upsertConversation(db, { id: 'ca', ownerUserId: alice.id, title: 'A', agentDeviceId: boxA.deviceId })
  const id = createItem(db, { userId: alice.id, kind: 'task', title: 'T', originConvoId: 'ca', originDeviceId: boxA.deviceId, createdBy: 'agent' }).item.id
  makeLegacy(db)
  db.close()

  const a = new Database(dbPath, { timeout: 50 })
  const b = new Database(dbPath)
  t.after(() => { a.close(); b.close() })
  let aRan = null
  const prepare = b.prepare.bind(b)
  b.prepare = (sql) => {
    const stmt = prepare(sql)
    if (aRan !== null || !/table_info\(items\)/.test(sql)) return stmt
    const all = stmt.all.bind(stmt)
    stmt.all = (...args) => {
      const rows = all(...args)
      try { addIntegrations(a); aRan = 'migrated' } catch (err) {
        if (err.code !== 'SQLITE_BUSY') throw err
        aRan = 'held off'
      }
      return rows
    }
    return stmt
  }
  addIntegrations(b)
  assert.ok(aRan, 'the other opener ran in the window')
  addIntegrations(a)
  assert.equal(cols(b, 'items').filter((c) => c === 'filed_by_device_id').length, 1)
  assert.ok(cols(b, 'items').includes('pending_owner'))
  assert.ok(cols(b, 'item_comments').includes('source_device_id'))
  assert.equal(b.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(id).d, boxA.deviceId)
  b.prepare('UPDATE items SET filed_by_device_id=4242 WHERE id=?').run(id)
  addIntegrations(a)
  addIntegrations(b)
  assert.equal(a.prepare('SELECT filed_by_device_id AS d FROM items WHERE id=?').get(id).d, 4242)
})

test('the audit pages read by index, newest first, with no sort of the whole history', () => {
  const db = openDb(':memory:')
  const plans = [
    'SELECT id FROM integration_writes WHERE integration_device_id=? AND id < ? ORDER BY id DESC LIMIT ?',
    "SELECT l.id FROM integration_admin_log l LEFT JOIN devices d ON d.id = l.actor_device_id AND d.kind = 'client' AND l.actor = 'client' WHERE l.integration_device_id=? AND l.id < ? ORDER BY l.id DESC LIMIT ?",
  ].map((q) => db.prepare(`EXPLAIN QUERY PLAN ${q}`).all(1, 2, 3).map((r) => r.detail).join('; '))
  assert.match(plans[0], /idx_integration_writes_device_id/)
  assert.match(plans[1], /idx_integration_admin_log_device_id/)
  for (const p of plans) assert.doesNotMatch(p, /TEMP B-TREE/)
})

test('a management audit from before suspension is widened once, keeping its rows, ids and indexes', async (t) => {
  const OLD_ACTION = "CHECK(action IN ('create','scopes','push_level','caps','rename','rotate','revoke','remove','adopt'))"
  const OLD_ACTOR = "CHECK(actor IN ('client','admin_cli'))"
  const NEW_ACTION = "CHECK(action IN ('create','scopes','push_level','caps','rename','rotate','revoke','remove','adopt','suspend','confirm'))"
  const NEW_ACTOR = "CHECK(actor IN ('client','admin_cli','journal'))"
  const dbPath = tmpDb(t)
  let db = openDb(dbPath)
  const insert = (d, action, actor) => d.prepare('INSERT INTO integration_admin_log(integration_device_id, ts, action, actor) VALUES(7, 1, ?, ?)').run(action, actor).lastInsertRowid
  const first = insert(db, 'create', 'client')
  const last = insert(db, 'rotate', 'admin_cli')
  db.prepare('DELETE FROM integration_admin_log WHERE id=?').run(last) // the high-water is above every row
  // The definition as it was before.
  db.unsafeMode(true)
  db.pragma('writable_schema = ON')
  db.prepare("UPDATE sqlite_master SET sql=replace(replace(sql, ?, ?), ?, ?) WHERE type='table' AND name='integration_admin_log'").run(NEW_ACTION, OLD_ACTION, NEW_ACTOR, OLD_ACTOR)
  db.pragma('writable_schema = OFF')
  db.unsafeMode(false)
  db.close()
  db = new Database(dbPath)
  assert.throws(() => insert(db, 'suspend', 'journal'), /CHECK/)
  db.close()

  db = openDb(dbPath)
  t.after(() => db.close())
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='integration_admin_log'").get().sql
  assert.ok(sql.includes(NEW_ACTION) && sql.includes(NEW_ACTOR))
  assert.deepEqual(db.prepare('SELECT id, action, actor FROM integration_admin_log').all(), [{ id: first, action: 'create', actor: 'client' }])
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='integration_admin_log' AND sql IS NOT NULL ORDER BY name").all().map((r) => r.name)
  assert.deepEqual(indexes, ['idx_integration_admin_log_device', 'idx_integration_admin_log_device_id'])
  // The new action and actor go in, under an id above the old high-water.
  assert.ok(insert(db, 'suspend', 'journal') > last)
  assert.throws(() => insert(db, 'other', 'journal'), /CHECK/)
  // Opening again rebuilds nothing.
  addIntegrations(db)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM integration_admin_log').get().n, 2)
})
