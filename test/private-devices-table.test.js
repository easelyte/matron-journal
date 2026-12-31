// private_devices is a table kept by triggers (db.js ensurePrivateDevices).
// Every read-time sieve trusts it, so it must always equal what the view it
// replaced returned: devices with the private flag, plus revoked private
// devices' tombstones.
import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb, pinDevicePrivate } from '../src/db.js'
import { createUser, createAgent, revokeDevice, revokeOwnedDevice } from '../src/auth.js'

const listed = (db) => db.prepare('SELECT id FROM private_devices ORDER BY id').all().map((r) => r.id)
const union = (db) => db.prepare('SELECT id FROM devices WHERE private = 1 UNION SELECT id FROM revoked_private_devices ORDER BY id').all().map((r) => r.id)

test('private_devices follows flag changes, revocations and tombstone changes', async () => {
  const db = openDb(':memory:')
  assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name='private_devices'").get().type, 'table')
  const u = await createUser(db, 'alice', 'pw')
  const a = createAgent(db, u.id, 'box-a').deviceId
  const b = createAgent(db, u.id, 'box-b').deviceId
  const c = createAgent(db, u.id, 'box-c').deviceId
  assert.deepEqual(listed(db), [])
  pinDevicePrivate(db, a, true)
  pinDevicePrivate(db, b, true)
  assert.deepEqual(listed(db), [a, b], 'setting the flag lists the device')
  pinDevicePrivate(db, b, false)
  assert.deepEqual(listed(db), [a], 'clearing the flag unlists it')
  revokeOwnedDevice(db, u.id, a)
  assert.deepEqual(listed(db), [a], 'a revoked private device stays listed by its tombstone')
  revokeDevice(db, c)
  assert.deepEqual(listed(db), [a], 'revoking a public device lists nothing')
  db.prepare('INSERT INTO devices(id, user_id, kind, name, token_hash, created_at, private) VALUES(900, ?, ?, ?, ?, 0, 1)').run(u.id, 'agent', 'direct', 'h900')
  assert.deepEqual(listed(db), [a, 900], 'a device inserted private is listed')
  db.prepare('DELETE FROM revoked_private_devices WHERE id=?').run(a)
  assert.deepEqual(listed(db), [900], 'removing the tombstone unlists a device that no longer exists')
  db.prepare('INSERT INTO revoked_private_devices(id, user_id, revoked_at) VALUES(900, ?, 0)').run(u.id)
  db.prepare('UPDATE devices SET private = 0 WHERE id = 900').run()
  assert.deepEqual(listed(db), [900], 'a tombstone keeps a device listed after its flag clears')
  assert.deepEqual(listed(db), union(db))
})

test('a database with the old view, or a table that drifted, is put right on open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-private-devices-'))
  try {
    const file = path.join(dir, 'j.db')
    let db = openDb(file)
    const u = await createUser(db, 'alice', 'pw')
    const a = createAgent(db, u.id, 'box-a').deviceId
    const b = createAgent(db, u.id, 'box-b').deviceId
    pinDevicePrivate(db, a, true)
    pinDevicePrivate(db, b, true)
    revokeOwnedDevice(db, u.id, b)
    // The schema an older build left: the view, and none of the triggers.
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'private_devices_%'").all()) db.exec(`DROP TRIGGER ${name}`)
    db.exec('DROP TABLE private_devices')
    db.exec('CREATE VIEW private_devices AS SELECT id FROM devices WHERE private = 1 UNION ALL SELECT id FROM revoked_private_devices')
    db.close()
    db = openDb(file)
    assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name='private_devices'").get().type, 'table')
    assert.deepEqual(listed(db), [a, b].sort((x, y) => x - y))
    // Drift both ways: a listed id that is no longer private, and a private one missing.
    db.exec('DELETE FROM private_devices')
    db.exec('INSERT INTO private_devices(id) VALUES (12345)')
    db.close()
    db = openDb(file)
    assert.deepEqual(listed(db), union(db))
    assert.ok(!listed(db).includes(12345))
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
