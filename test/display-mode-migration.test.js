import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { openDb, addDisplayModeSetting } from '../src/db.js'

const tmpDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'display-mode-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'j.db')
}
const cols = (db) => db.prepare('PRAGMA table_info(user_settings)').all().map((c) => c.name)

// A database from before the column: openDb's migrations, then the column dropped.
function legacy(t) {
  const dbPath = tmpDb(t)
  const db = openDb(dbPath)
  db.exec('ALTER TABLE user_settings DROP COLUMN display_mode')
  db.close()
  return dbPath
}

test('addDisplayModeSetting adds the column once and is idempotent', (t) => {
  const db = new Database(legacy(t))
  t.after(() => db.close())
  assert.ok(!cols(db).includes('display_mode'))
  addDisplayModeSetting(db)
  addDisplayModeSetting(db)
  assert.equal(cols(db).filter((c) => c === 'display_mode').length, 1)
})

// The worst interleaving on two handles: opener A migrates right after opener
// B's column probe returns. B must not trust a probe taken before the lock:
// either A is held off by B's lock, or B sees A's column.
test('a second opener migrating between the other one\'s probe and ALTER', (t) => {
  const dbPath = legacy(t)
  const a = new Database(dbPath, { timeout: 50 })
  const b = new Database(dbPath)
  t.after(() => { a.close(); b.close() })
  let aRan = null
  const prepare = b.prepare.bind(b)
  b.prepare = (sql) => {
    const stmt = prepare(sql)
    if (aRan !== null || !/table_info\(user_settings\)/.test(sql)) return stmt
    const all = stmt.all.bind(stmt)
    stmt.all = (...args) => {
      const rows = all(...args)
      try { addDisplayModeSetting(a); aRan = 'migrated' } catch (err) {
        if (err.code !== 'SQLITE_BUSY') throw err
        aRan = 'held off'
      }
      return rows
    }
    return stmt
  }
  addDisplayModeSetting(b)
  assert.equal(aRan, 'held off')
  addDisplayModeSetting(a)
  assert.equal(cols(b).filter((c) => c === 'display_mode').length, 1)
})
