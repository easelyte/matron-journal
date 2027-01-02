// The client's chat list is read in the other process (src/chat-list.js),
// and what only this one knows still rides it: a people chat's state, the
// number of unread chats and the user's chat names.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decoratePeopleChats } from '../src/people-chats.js'
import { snapshot } from '../src/journal.js'
import { world, start } from './people-chat-world.js'

test('a people chat\'s state is on its row, whole or changed, and a change to it sends the row again', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-list-people-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const w = await world(t, { sockets: false, dbPath: path.join(dir, 'j.db') })
  const made = await start(w, 'sam', 'priya')
  assert.equal(made.status, 201, JSON.stringify(made.json))

  const get = async (who, since) => {
    const r = await w[`${who}Phone`](since === undefined ? '/snapshot' : `/snapshot?since=${encodeURIComponent(since)}`)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    return r.json
  }
  const inProcess = (userId) => decoratePeopleChats(w.s.db, snapshot(w.s.db, userId).conversations)

  const plain = await get('sam')
  assert.deepEqual(plain.conversations, JSON.parse(JSON.stringify(inProcess(w.sam.id))))
  const chat = plain.conversations.find((c) => c.people_chat)
  assert.equal(chat.people_chat.state, made.json.people_chat.state)

  const first = await get('sam', '')
  assert.deepEqual(first.conversations, plain.conversations)
  assert.equal(first.people_chat_unread, plain.people_chat_unread)
  assert.deepEqual((await get('sam', first.list_version)).conversations, [])

  // The invited person takes it: the inviter's row changes in its people chat
  // state, and is sent again.
  const theirs = (await get('priya', '')).conversations.find((c) => c.people_chat)
  const answered = await w.priyaPhone(`/people-chats/${theirs.people_chat.id}/answer`, { method: 'POST', body: { decision: 'open' } })
  assert.equal(answered.status, 200, JSON.stringify(answered.json))
  const after = await get('sam', first.list_version)
  assert.equal(after.partial, true)
  assert.equal(after.conversations.find((c) => c.id === chat.id)?.people_chat.state, 'open')
})
