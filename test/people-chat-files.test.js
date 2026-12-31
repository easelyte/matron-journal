// Files in a people chat (src/people-chat-files.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUser, login } from '../src/auth.js'
import { getBlob } from '../src/db.js'
import { append, upsertConversation } from '../src/journal.js'
import { runExpireVoiceNotes, runReapMedia, runReapOrphanBlobs } from '../src/retention.js'
import { places, send } from './people-chat-to-world.js'
import { begin, own, posts, reads, requests, scene as chatScene, show, until } from './people-chat-session-world.js'

const last = (p) => p.texts().at(-1)
const READY = "price-list.pdf is ready. Your Matron can't open files here yet."
const DAY = 86400000
const scene = (t, where, opts) => chatScene(t, where, { server: { mediaDir: fs.mkdtempSync(path.join(os.tmpdir(), 'chat-files-')) }, ...opts })

async function upload(p, { body = 'the prices', type = 'application/pdf', token = p.token } = {}) {
  const r = await fetch(p.s.base + '/media', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type }, body })
  assert.equal(r.status, 200)
  return (await r.json()).media_id
}
const opens = async (p, id, token = p.token) => {
  const r = await fetch(`${p.s.base}/media/${id}`, { headers: { authorization: `Bearer ${token}` } })
  return r.status === 200 ? r.text() : r.status
}
const files = (p) => p.s.db.prepare('SELECT * FROM chat_files WHERE user_id=? ORDER BY rowid').all(p.id)

test('the other person can open a file once their copy is there, and nobody else', async (t) => {
  const c = await scene(t, 'one journal', { open: false })
  const { priya, sam } = c
  const db = priya.s.db
  const id = await upload(priya)
  const sent = await send(priya, { body: 'Here you go.', to: 'peer', files: [{ blob_ref: id, name: 'C:\\stuff\\price\u202e-list.pdf', size: 1, id: 'cf_mine' }] })
  assert.notEqual(sent.op, 'error', JSON.stringify(sent))
  const [mine] = last(priya).payload.files
  assert.match(mine.id, /^cf_[0-9a-f]{18}$/)
  assert.deepEqual(mine, { id: mine.id, blob_ref: id, name: 'price-list.pdf', mime: 'application/pdf', size: 10, sha256: getBlob(db, id).sha256 })
  // Not open yet: nothing has crossed.
  assert.equal(await opens(sam, id), 404)
  assert.equal((await sam.http(`/people-chats/${sam.half().id}/answer`, { method: 'POST', body: { decision: 'open' } })).status, 200)
  await c.flush()
  const copy = sam.texts().find((e) => e.payload.files).payload
  assert.equal(copy.body, 'Here you go.')
  assert.deepEqual(copy.files, [{ ...mine, id: copy.files[0].id }])
  assert.notEqual(copy.files[0].id, mine.id)
  assert.equal(await opens(sam, id), 'the prices')
  assert.equal(await opens(sam, id, sam.box.token), 'the prices')
  assert.equal(await opens(priya, id), 'the prices')
  assert.deepEqual([files(priya), files(sam)].map((l) => l.map((f) => [f.id, f.version, f.blob_id, f.seq])), [
    [[mine.id, 1, id, priya.texts().find((e) => e.payload.files).seq]], [[copy.files[0].id, 1, id, sam.texts().find((e) => e.payload.files).seq]]])
  await createUser(db, 'Alex', 'pw')
  const { token } = await login(db, { username: 'Alex', password: 'pw', deviceName: 'phone' })
  assert.equal(await opens(priya, id, token), 404)
})

for (const where of places) {
  test(`a message with only a file has words, and the person's own session gets the file (${where})`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    await begin(priya)
    const id = await upload(priya)
    await own(priya, '', { files: [{ blob_ref: id, name: 'price-list.pdf' }] })
    const { body, auto_body, files: [file] } = last(priya).payload
    assert.deepEqual([body, auto_body, file.name], ['Sent a file.', true, 'price-list.pdf'])
    const request = requests(priya).at(-1).payload
    assert.equal(request.body, 'Sent a file.')
    assert.deepEqual(request.people_chat_work.files, [{ blob_ref: id, name: 'price-list.pdf', mime: 'application/pdf', size: 10 }])
    await c.flush()
    const copy = last(sam).payload
    if (where === 'one journal') {
      assert.deepEqual([copy.body, copy.auto_body, copy.notice], ['Sent a file.', true, undefined])
      assert.equal(await opens(sam, id), 'the prices')
    } else {
      assert.deepEqual([copy.body, copy.files], [READY, undefined])
      assert.ok(!JSON.stringify(sam.s.db.prepare('SELECT payload FROM events').all()).includes(id))
    }
    const r = await reads(priya, '/messages?limit=1')
    assert.deepEqual(r.json.messages[0].files, request.people_chat_work.files)
  })

  test(`the session posts files; one of an own row stays home until it is shown (${where})`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    await begin(priya)
    const id = await upload(priya, { token: priya.box.token })
    const list = [{ blob_ref: id, name: 'price-list.pdf' }]
    const kept = await posts(priya, { text: 'The prices, for you.', to: 'chat', private: true, files: list })
    assert.equal(kept.status, 200, JSON.stringify(kept.json))
    assert.equal(last(priya).payload.files[0].blob_ref, id)
    await c.flush()
    assert.equal(await opens(sam, id), 404)
    assert.equal(files(sam).length, 0)

    const { json } = await show(priya, kept.json.seq)
    assert.equal((await show(priya, kept.json.seq)).json.seq, json.seq)
    assert.equal(files(priya).length, 2)
    assert.equal(last(priya).payload.files[0].name, 'price-list.pdf')
    await c.flush()
    assert.equal(last(sam).payload.body, where === 'one journal' ? 'The prices, for you.' : 'The prices, for you.\n' + READY)
    assert.equal(await opens(sam, id), where === 'one journal' ? 'the prices' : 404)

    const key = { idem: 'same' }
    const both = await posts(priya, { text: 'And for both.', files: list }, key)
    assert.equal(both.json.shown_to, 'both')
    assert.equal((await posts(priya, { text: 'And for both.', files: list }, key)).json.duplicate, true)
    assert.equal((await posts(priya, { text: 'And for both.' }, key)).status, 409)
    await c.flush()
    assert.equal(last(sam).payload.body, where === 'one journal' ? 'And for both.' : 'And for both.\n' + READY)
    if (where === 'one journal') assert.equal(last(sam).payload.notice, undefined)
  })
}

for (const where of places) {
  test(`a voice note for someone who can't play it is its words, or says that there is one (${where})`, async (t) => {
    const c = await scene(t, where, { session: 'Priya' })
    const { priya, sam } = c
    const voice = { blob_ref: await upload(priya, { type: 'audio/webm' }), name: 'voice-note.webm' }
    const pdf = { blob_ref: await upload(priya), name: 'price-list.pdf' }
    const none = "Priya sent a voice note. Your Matron can't play it here yet."
    for (const [body, files, said] of [
      ['Make it bolder', [voice], 'Make it bolder'], ['', [voice], none],
      ['Make it bolder', [voice, pdf], 'Make it bolder\n' + READY], ['', [voice, pdf], none + '\n' + READY],
    ]) {
      await send(priya, { body, to: 'peer', files })
      await c.flush()
      assert.deepEqual([last(sam).payload.body, last(sam).payload.files], [said, undefined])
      assert.equal(last(priya).payload.files[0].name, 'voice-note.webm')
    }
  })
}

test('what is no file of the person is refused, and nothing is saved', async (t) => {
  const { priya, sam } = await scene(t, 'one journal')
  await begin(priya)
  const mine = await upload(priya)
  const theirs = await upload(sam)
  const file = { blob_ref: mine, name: 'a.pdf' }
  priya.s.db.prepare("INSERT INTO blobs(id,owner_user_id,content_type,size,sha256,disk_path,created_at) VALUES('huge',?,'video/mp4',50000001,'x','/nowhere',0)").run(priya.id)
  const count = priya.texts().length
  for (const list of [[{ blob_ref: theirs, name: 'a.pdf' }], [{ blob_ref: 'nothing', name: 'a.pdf' }], [{ blob_ref: mine }], 'a.pdf', [null], [{ blob_ref: 'huge', name: 'a.mp4' }], Array(11).fill(file)]) {
    assert.equal((await send(priya, { body: 'see this', to: 'peer', files: list })).op, 'error', JSON.stringify(list))
    const r = await posts(priya, { text: 'see this', files: list })
    assert.deepEqual([r.status, r.json.error], [400, 'bad_request'])
  }
  assert.equal((await send(priya, { body: '', to: 'peer', files: [] })).op, 'error')
  assert.equal(priya.texts().length, count)
  assert.notEqual((await send(priya, { body: '', to: 'peer', files: Array(10).fill(file) })).op, 'error')
})

test('someone whose apps show no files gets their names in words', async (t) => {
  const c = await scene(t, 'one journal', { session: 'Priya' })
  const { priya, sam } = c
  const id = await upload(priya)
  await send(priya, { body: '', to: 'peer', files: [{ blob_ref: id, name: 'price-list.pdf' }] })
  await until(() => last(sam).payload.body === READY)
  assert.deepEqual([last(sam).payload.files, last(sam).payload.auto_body], [undefined, undefined])
  assert.equal(await opens(sam, id), 404)
  // And can't send one.
  assert.equal((await sam.http('/people-chats/' + sam.half().id)).status, 200)
  sam.phone = await sam.connect(sam.token)
  assert.equal((await send(sam, { body: 'x', to: 'peer', files: [{ blob_ref: await upload(sam), name: 'a.pdf' }] })).op, 'error')
})

test('no clean-up takes a file a chat shows', async (t) => {
  const c = await scene(t, 'one journal')
  const { priya, sam } = c
  const db = priya.s.db
  const [id, spare] = [await upload(priya), await upload(priya, { body: 'never sent' })]
  // One that is attached elsewhere too, and a voice note.
  const [both, voice] = [await upload(priya, { body: 'in two chats' }), await upload(priya, { body: 'words', type: 'audio/mp4' })]
  await send(priya, { body: '', to: 'peer', files: [id, both, voice].map((blob_ref) => ({ blob_ref, name: 'a' })) })
  upsertConversation(db, { id: 'other', ownerUserId: priya.id })
  for (const blobRef of [both, voice]) append(db, { userId: priya.id, convoId: 'other', sender: 'user:Priya', type: 'file', payload: { blob_ref: blobRef }, blobRef })
  db.prepare('UPDATE blobs SET created_at=?').run(Date.now() - 9 * DAY)
  db.prepare("UPDATE blobs SET transcript='words', transcript_status='done', transcribed_at=1 WHERE id=?").run(voice)
  runExpireVoiceNotes(db, { days: 7 })
  // Far too full, but what a chat shows can't go; then room for just that.
  runReapMedia(db, { quotaBytes: 100, highPct: 10, lowPct: 1 })
  runReapMedia(db, { quotaBytes: 100, highPct: 35, lowPct: 30 })
  assert.equal(getBlob(db, spare), undefined)
  const again = await upload(priya, { body: 'never sent' })
  db.prepare('UPDATE blobs SET created_at=?').run(Date.now() - 9 * DAY)
  runReapOrphanBlobs(db, { graceMs: DAY, mediaDir: path.dirname(path.dirname(getBlob(db, id).disk_path)) })
  assert.equal(getBlob(db, again), undefined)
  for (const kept of [id, both, voice]) assert.ok(getBlob(db, kept), 'kept')
  assert.equal(await opens(sam, id), 'the prices')
})
