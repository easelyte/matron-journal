// What a later version leaves in the database when this one runs on it again.
import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createUser } from '../src/auth.js'
import { getBlob, insertBlob, openDb } from '../src/db.js'
import { append, upsertConversation } from '../src/journal.js'
import { chatMessages } from '../src/people-chat-agents.js'
import { runExpireVoiceNotes, runReapMedia } from '../src/retention.js'
import { ask, scene } from './people-chat-to-world.js'

const DAY = 86400000

test('the per-chat agent is not given a row that is for its person alone', async (t) => {
  const { priya } = await scene(t)
  const { db } = priya.s
  append(db, { userId: priya.id, convoId: priya.half().convo_id, sender: 'journal', type: 'text',
    payload: { body: 'from your notes', notice: 'chat.private', agent_ref: priya.agent().agent_ref } })
  const m = await ask(priya, 'what now?')
  const read = chatMessages(db, { kind: 'agent', userId: priya.id, deviceId: priya.box.deviceId }, priya.half().convo_id, '0', 50)
  assert.ok(read.some((e) => e.seq === m.seq))
  assert.ok(!JSON.stringify(read).includes('from your notes'))
})

for (const later of [true, false]) {
  test(`clean-up when space is short ${later ? 'keeps the files of a people chat' : 'goes on as before without that table'}`, async () => {
    const db = openDb(':memory:')
    db.exec('DROP TABLE IF EXISTS chat_files')
    const user = await createUser(db, 'alice', 'pw')
    upsertConversation(db, { id: 'c1', ownerUserId: user.id })
    const ids = ['orphan', 'attached', 'voice']
    for (const id of ids) insertBlob(db, { id, ownerUserId: user.id, contentType: id === 'voice' ? 'audio/mp4' : 'text/plain', size: 10, sha256: 'x', diskPath: '/nowhere/' + id })
    // The last two are attached in another conversation too.
    for (const id of ids.slice(1)) append(db, { userId: user.id, convoId: 'c1', sender: 'user:alice', type: 'file', payload: { blob_ref: id }, blobRef: id })
    db.prepare('UPDATE blobs SET created_at=?').run(Date.now() - 9 * DAY)
    db.prepare("UPDATE blobs SET transcript='words', transcript_status='done', transcribed_at=1 WHERE id='voice'").run()
    if (later) {
      db.exec('CREATE TABLE chat_files(id TEXT, user_id INTEGER, chat_id TEXT, seq INTEGER, blob_id TEXT)')
      for (const id of ids) db.prepare("INSERT INTO chat_files VALUES(?,?,'pr_1',1,?)").run('cf_' + id, user.id, id)
    }
    runExpireVoiceNotes(db, { days: 7 })
    runReapMedia(db, { quotaBytes: 100, highPct: 10, lowPct: 1 })
    assert.deepEqual(ids.filter((id) => getBlob(db, id)), later ? ids : [])
  })
}
