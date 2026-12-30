import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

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
