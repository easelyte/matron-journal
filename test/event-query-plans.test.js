import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { openDb } from '../src/db.js'

// Without ANALYZE statistics SQLite prefers the primary key (user_id, seq)
// over idx_events_convo, and a query for one conversation then reads every
// event the user has. On a large journal that blocks the server for as long
// as it takes. `+user_id` (or INDEXED BY) keeps it on the conversation.
const src = new URL('../src/', import.meta.url)
const statements = readdirSync(src).filter((name) => name.endsWith('.js')).flatMap((name) =>
  [...readFileSync(new URL(name, src), 'utf8').matchAll(/(["'`])((?:SELECT|WITH)\b(?:(?!\1)[\s\S])*)\1/g)]
    .map((m) => ({ name, sql: m[2].replace(/\s+/g, ' ') })))
  .filter(({ sql }) => /\bFROM events\b/.test(sql) && !sql.includes('INDEXED BY'))

test('a query for one conversation never goes through the user’s whole history', () => {
  const read = statements.filter(({ sql }) => /\bconvo_id ?= ?[?@]/.test(sql))
  assert.ok(read.length > 20, `only ${read.length} statements found`)
  // One row by its seq or its idempotency key has an index of its own.
  const slow = read.filter(({ sql }) => /(?<![+\w])(?:e\.)?user_id ?= ?[?@]/.test(sql) && !/\b(?:seq|idem_key) ?= ?[?@]/.test(sql))
  assert.deepEqual(slow.map(({ name, sql }) => `${name}: ${sql}`), [])
})

test('the chat agent reads its chat through the conversation index', () => {
  const db = openDb(':memory:')
  const { sql } = statements.find(({ name, sql }) => name === 'people-chat-agents.js' && sql.startsWith('SELECT seq,convo_id,ts,sender,type,payload'))
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(1, 'chat', 0, 9, 50).map((row) => row.detail).join('\n')
  assert.match(plan, /idx_events_convo \(convo_id=\? AND seq>\? AND seq<\?\)/)
  db.close()
})
