import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { runAdmin } from '../bin/matron-admin.js'
import { createUser } from '../src/auth.js'
import { openDb } from '../src/db.js'
import { append, markRead, upsertConversation } from '../src/journal.js'
import { countsAsUnread, countsAsUnreadSql } from '../src/message-types.js'
import { setMarkedUnread } from '../src/unread-marks.js'

test('JS and SQL agree on which events count as unread', (t) => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  const sql = db.prepare(`SELECT ${countsAsUnreadSql('e', 'e.system')} AS aliased, ${countsAsUnreadSql('', 'system')} AS unaliased
    FROM (SELECT ? AS sender, ? AS type, ? AS payload, ? AS system) e`)
  const cases = [
    ['text', { body: 'reply' }, true],
    ['text', {}, false, 'user:alice'],
    ['text', {}, true, 'User:alice'],
    ['text', { from: 'person' }, true, 'person:pat'],
    ['text', { via: 'user' }, true, 'person:pat'],
    ['text', { via: 'agent' }, false, 'person:pat'],
    ['text', { via: 'agent', sent_at: null }, false, 'person:pat'],
    ['text', { via: 'agent', sent_at: 5 }, true, 'person:pat'],
    ['text', { via: ['agent'] }, true, 'person:pat'],
    ['text', { via: 'agent' }, true, 'agent:box'],
    ['file', { via: 'agent' }, true, 'person:pat'],
    ['text', { quiet: true }, true, 'integration:ci'],
    ['text', { silent: true }, false],
    ['text', { silent: 1 }, true],
    ['text', { silent: 'true' }, true],
    ['text', { notice: {} }, false],
    ['text', { step: {} }, false],
    ['text', { from_session: {} }, false],
    ['text', { notice: [], step: [], from_session: [] }, true],
    ['text', { notice: null, step: null, from_session: null }, true],
    ['text', { notice: 'status', step: true, from_session: 1 }, true],
    ['text', { fallback_for: 'item' }, false],
    ['text', { fallback_for: '' }, true],
    ['text', { fallback_for: null }, true],
    ['text', { fallback_for: ['item'] }, true],
    ['text', { fallback_for: {} }, true],
    ['text', { fallback_for: 1 }, true],
    ['text', { from: 'agent' }, false],
    ['text', { from: ['agent'] }, true],
    ['text', null, true],
    ['text', [], true],
    ['text', '{', true, 'agent:box', '{'],
    ['tool_output', null, false],
    ['diff', {}, false],
    ['spawn_outcome', { outcome: 'failed' }, true],
    ['spawn_outcome', { outcome: 'failed', silent: true }, false],
    ['spawn_outcome', { outcome: ['failed'] }, false],
    ['spawn_outcome', { outcome: 'started' }, false],
    ['spawn_outcome', { outcome: 'declined' }, false],
    ['spawn_outcome', { outcome: 'expired' }, false],
    ['spawn_outcome', {}, false],
    ['spawn_outcome', null, false],
    ['prompt', { notice: {} }, true],
    ['permission_request', null, true],
    ['file', 'attachment', true],
    ['image', 1, true],
    ['summary', {}, false],
  ]
  for (const [type, payload, expected, sender = 'agent:box', json = JSON.stringify(payload)] of cases) {
    const label = JSON.stringify({ sender, type, payload: json })
    assert.equal(countsAsUnread(sender, type, payload), expected, label)
    assert.deepEqual(sql.get(sender, type, json, null), { aliased: Number(expected), unaliased: Number(expected) }, label)
    assert.equal(countsAsUnread(sender, type, payload, 'people_chat_agent:pr_sample'), false, label)
    assert.deepEqual(sql.get(sender, type, json, 'people_chat_agent:pr_sample'), { aliased: 0, unaliased: 0 }, label)
  }
})

test('recount-unread uses the latest read marker, only lowers counts and preserves marks', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const { id: userId } = await createUser(db, 'alice', 'pw')
  const stored = { main: 7, marked: 3, small: 1, child: 3, zero: 0, work: 2 }
  const add = (convoId, type = 'text', payload = { body: 'reply' }) =>
    append(db, { userId, convoId, sender: 'agent:box', type, payload }).seq
  for (const id of Object.keys(stored)) {
    upsertConversation(db, { id, ownerUserId: userId, parentConvoId: id === 'child' ? 'main' : null })
  }
  const first = add('main')
  add('main')
  markRead(db, userId, 'main', null)
  markRead(db, userId, 'main', first)
  add('main', 'tool_output', { command: 'make' })
  add('main')
  add('marked', 'text', { body: 'working', step: {} })
  add('small')
  add('small')
  add('zero')
  add('work', 'diff', {})
  const store = db.prepare('UPDATE conversations SET unread_count=? WHERE id=?')
  for (const [id, count] of Object.entries(stored)) store.run(count, id)
  setMarkedUnread(db, userId, ['marked'], true)
  const counts = () => Object.fromEntries(db.prepare('SELECT id, unread_count FROM conversations').all()
    .map(({ id, unread_count }) => [id, unread_count]))
  const mark = () => db.prepare("SELECT marked_at, bumped FROM convo_unread_marks WHERE convo_id='marked'").get()
  const oldMark = mark()
  assert.equal(oldMark.bumped, 0)

  db.pragma('query_only = ON')
  assert.equal(await runAdmin(db, ['recount-unread', '--dry-run']), 'would change 3 conversation(s), total unread 13 -> 4')
  assert.deepEqual(counts(), stored)
  assert.deepEqual(mark(), oldMark)
  db.pragma('query_only = OFF')

  assert.equal(await runAdmin(db, ['recount-unread']), 'changed 3 conversation(s), total unread 13 -> 4')
  assert.deepEqual(counts(), { main: 2, marked: 1, small: 1, child: 3, zero: 0, work: 0 })
  assert.deepEqual(mark(), { marked_at: oldMark.marked_at, bumped: 1 })
  assert.equal(await runAdmin(db, ['recount-unread']), 'changed 0 conversation(s), total unread 4 -> 4')
})
