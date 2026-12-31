// A person's log holds every message of all their chats. A read of one chat
// must use the chat's own index: with `user_id=?` in the query, SQLite may
// pick (user_id, seq) instead and read the whole log, which on a large
// database stops the journal for more than a minute. A small test database
// never shows that, so this asks SQLite for its plan.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { openDb } from '../src/db.js'

const src = new URL('../src/', import.meta.url)
const files = readdirSync(src).filter(f => /^(people-chat|federation-chat).*\.js$/.test(f))
const queries = files.flatMap(file => [...readFileSync(new URL(file, src), 'utf8').matchAll(/(["'`])(SELECT\b(?:(?!\1).)*?\bFROM events\b(?:(?!\1).)*)\1/gs)]
  // The filled-in parts are a sort direction, which may be left out, and a
  // filter on the rows already found.
  .map(([, , sql]) => ({ file, sql: sql.replace('${order}', '').replace('${counted}', '1') }))
  .filter(({ sql }) => /\bconvo_id\s*=/.test(sql)))
// The chat's messages in order, or one exact message.
const good = /idx_events_(?:convo|last_message|idem|read_marker|from_person) \(|sqlite_autoindex_events_1 \(user_id=\? AND seq=\?\)/

test('people chat queries read one chat, not every message its owner has', () => {
  assert.ok(queries.length >= 10, `found ${queries.length} queries`)
  const db = openDb(':memory:')
  try {
    for (const { file, sql } of queries) {
      const args = Array((sql.match(/\?/g) || []).length).fill(1)
      const steps = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail)
      const events = steps.filter(s => /^(?:SEARCH|SCAN) (?:events|e)\b/.test(s))
      assert.ok(events.length, `${file}: ${sql}: ${steps.join('; ')}`)
      for (const step of events) assert.match(step, good, `${file}: ${sql}`)
    }
  } finally { db.close() }
})
