import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { append, upsertConversation } from '../src/journal.js'
import { getLabel, labelChanges, setLabel } from '../src/labels.js'
import { listPins, movePin, pinLabels, removePin, upsertPin } from '../src/pins.js'
import { startTestServer, makeWsClient } from './helpers.js'

async function seedDb(t) {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const alice = await createUser(db, 'alice', 'pw')
  const bob = await createUser(db, 'bob', 'pw')
  for (const [id, title] of [['desk', '[aa] Yes, I accept the plan as written'], ['work', 'Work'], ['new', 'New']]) {
    upsertConversation(db, { id, ownerUserId: alice.id, title })
  }
  upsertConversation(db, { id: 'b1', ownerUserId: bob.id, title: 'B1' })
  return { db, alice, bob }
}
const label = (convo_id, name, emoji = '') => ({ convo_id, label: name, emoji })

test('labels: set, edit one part, clear; every change has its own version', async (t) => {
  const { db, alice } = await seedDb(t)
  assert.deepEqual(labelChanges(db, alice.id), { changes: [], at: 0 })
  assert.deepEqual(setLabel(db, alice.id, 'desk', { label: 'Help desk' }, { now: 100 }), label('desk', 'Help desk'))
  assert.deepEqual(setLabel(db, alice.id, 'desk', { emoji: '🛟' }, { now: 100 }), label('desk', 'Help desk', '🛟'))
  assert.equal(labelChanges(db, alice.id).at, 101, 'never the same version twice, whatever the clock says')
  assert.equal(setLabel(db, alice.id, 'desk', { label: 'Help desk', emoji: '🛟' }, { now: 200 }), null, 'no change')
  assert.deepEqual(labelChanges(db, alice.id, 101), { changes: [], at: 101 })
  setLabel(db, alice.id, 'desk', { label: '', emoji: '' }, { now: 50 })
  assert.equal(getLabel(db, alice.id, 'desk'), null)
  assert.deepEqual(labelChanges(db, alice.id), { changes: [], at: 102 })
  assert.deepEqual(labelChanges(db, alice.id, 101), { changes: [label('desk', '')], at: 102 }, 'an app that was away hears of the clearing')
  assert.equal(setLabel(db, alice.id, 'work', { label: '', emoji: '' }), null, 'nothing to clear')
  assert.throws(() => setLabel(db, alice.id, 'b1', { label: 'X' }), /no_convo/)
})

test('a pin reads and writes the chat\'s one label', async (t) => {
  const { db, alice } = await seedDb(t)
  setLabel(db, alice.id, 'work', { emoji: '🔧' })
  upsertPin(db, alice.id, 'work', { label: 'Workshop' })
  assert.deepEqual(getLabel(db, alice.id, 'work'), { label: 'Workshop', emoji: '🔧' })
  setLabel(db, alice.id, 'work', { label: 'Garage' })
  assert.equal(listPins(db, alice.id)[0].label, 'Garage')
  assert.deepEqual(pinLabels(db, alice.id).get('work'), { label: 'Garage', emoji: '🔧' })
  setLabel(db, alice.id, 'desk', { label: 'Help desk' })
  upsertPin(db, alice.id, 'desk', { emoji: '🛟' })
  assert.equal(listPins(db, alice.id)[1].label, 'Help desk', 'a chat with a name pins without one')
  setLabel(db, alice.id, 'desk', { label: '' })
  assert.equal(listPins(db, alice.id)[1].label, 'Yes, I accept the plan a', 'a pin is never nameless: the start of the chat\'s title')
})

test('a pin saved with an empty name shows the title, and the chat gets no name', async (t) => {
  const { db, alice } = await seedDb(t)
  const pin = () => listPins(db, alice.id)[0]
  upsertPin(db, alice.id, 'work', { label: '', emoji: '🔧' })
  assert.deepEqual([pin().label, pin().emoji], ['Work', '🔧'])
  assert.deepEqual(getLabel(db, alice.id, 'work'), { label: '', emoji: '🔧' })
  assert.equal(db.prepare("SELECT label FROM convo_pins WHERE convo_id='work'").get().label, 'Work', 'the copy an older journal reads')
  upsertPin(db, alice.id, 'work', { label: 'Workshop' })
  upsertPin(db, alice.id, 'work', { label: '' })
  assert.deepEqual([pin().label, pin().emoji], ['Work', '🔧'], 'and an edit can take the name away')
  upsertPin(db, alice.id, 'new', { label: '' })
  assert.equal(getLabel(db, alice.id, 'new'), null, 'no label at all without an icon')
  assert.throws(() => upsertPin(db, alice.id, 'desk', { emoji: '🛟' }), /no_label/, 'leaving the name out is still an error')
})

test('unpinning drops a name that came with the pin and keeps one the user gave the chat', async (t) => {
  const { db, alice } = await seedDb(t)
  upsertPin(db, alice.id, 'desk', { label: 'Help desk' })
  removePin(db, alice.id, 'desk')
  assert.equal(getLabel(db, alice.id, 'desk'), null)

  setLabel(db, alice.id, 'work', { label: 'Garage' })
  upsertPin(db, alice.id, 'work', { label: 'Workshop' })
  removePin(db, alice.id, 'work')
  assert.equal(getLabel(db, alice.id, 'work').label, 'Workshop')

  upsertPin(db, alice.id, 'new', { label: 'Inbox' })
  assert.equal(setLabel(db, alice.id, 'new', { label: 'Inbox' }), null, 'saved as it was: nothing to send')
  removePin(db, alice.id, 'new')
  assert.equal(getLabel(db, alice.id, 'new').label, 'Inbox', 'but from then on it is the chat\'s own')
})

test('moving a pin takes the label along, except over a name the target already has', async (t) => {
  const { db, alice } = await seedDb(t)
  setLabel(db, alice.id, 'desk', { label: 'Help desk', emoji: '🛟' })
  upsertPin(db, alice.id, 'desk', {})
  movePin(db, alice.id, 'desk', 'new')
  assert.equal(getLabel(db, alice.id, 'desk'), null)
  assert.deepEqual(getLabel(db, alice.id, 'new'), { label: 'Help desk', emoji: '🛟' })
  removePin(db, alice.id, 'new')
  assert.equal(getLabel(db, alice.id, 'new').label, 'Help desk', 'still the user\'s own name after the move')

  setLabel(db, alice.id, 'work', { label: 'Garage' })
  upsertPin(db, alice.id, 'new', {})
  movePin(db, alice.id, 'new', 'work')
  assert.deepEqual(getLabel(db, alice.id, 'work'), { label: 'Garage', emoji: '🛟' })
  assert.deepEqual(getLabel(db, alice.id, 'new'), { label: 'Help desk', emoji: '' }, 'a name that was not taken over stays')
})

test('moving a pin onto a chat with only a name or only an emoji: each part goes over, or stays', async (t) => {
  const { db, alice } = await seedDb(t)
  setLabel(db, alice.id, 'desk', { label: 'Help desk', emoji: '🛟' })
  setLabel(db, alice.id, 'new', { emoji: '📮' })
  upsertPin(db, alice.id, 'desk', {})
  movePin(db, alice.id, 'desk', 'new')
  assert.deepEqual(getLabel(db, alice.id, 'new'), { label: 'Help desk', emoji: '📮' })
  assert.deepEqual(getLabel(db, alice.id, 'desk'), { label: '', emoji: '🛟' }, 'the emoji that did not go over is still there')

  setLabel(db, alice.id, 'work', { label: 'Garage' })
  movePin(db, alice.id, 'new', 'work')
  assert.deepEqual(getLabel(db, alice.id, 'work'), { label: 'Garage', emoji: '📮' })
  assert.deepEqual(getLabel(db, alice.id, 'new'), { label: 'Help desk', emoji: '' }, 'the name that did not go over is still there')

  removePin(db, alice.id, 'work')
  setLabel(db, alice.id, 'desk', { label: '', emoji: '' })
  upsertPin(db, alice.id, 'desk', { label: 'Inbox', emoji: '📥' })
  movePin(db, alice.id, 'desk', 'work')
  assert.equal(getLabel(db, alice.id, 'desk'), null, 'what came with the pin goes with it, taken over or not')
})

test('a database from before labels: the pins\' names and emoji carry over, once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'labels-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'j.db')
  let db = openDb(path)
  const alice = await createUser(db, 'alice', 'pw')
  upsertConversation(db, { id: 'desk', ownerUserId: alice.id, title: 'Desk' })
  db.exec('DROP TABLE convo_labels')
  db.prepare("INSERT INTO convo_pins(user_id,convo_id,label,emoji,position,created_at,updated_at) VALUES(?,'desk','Help desk','🛟',0,10,20)").run(alice.id)
  db.close()
  db = openDb(path)
  assert.deepEqual(listPins(db, alice.id).map((p) => [p.label, p.emoji]), [['Help desk', '🛟']])
  setLabel(db, alice.id, 'desk', { label: '', emoji: '' })
  db.close()
  db = openDb(path)
  assert.equal(getLabel(db, alice.id, 'desk'), null, 'a cleared label does not come back at the next start')
  db.close()
})

async function fleet(t, opts = {}) {
  const s = await startTestServer(opts)
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  for (const id of ['desk', 'work']) upsertConversation(s.db, { id, ownerUserId: alice.id, title: id, agentDeviceId: box.deviceId })
  upsertConversation(s.db, { id: 'b1', ownerUserId: bob.id, title: 'B1' })
  const login = async (username, device_name) => (await s.http('/login', { method: 'POST', body: { username, password: 'pw', device_name } })).json.token
  const mac = await login('alice', 'mac'); const phone = await login('alice', 'phone'); const stranger = await login('bob', 'mac')
  const put = (convo, body, token = mac) => s.http(`/labels/${convo}`, { method: 'PUT', token, body })
  const connect = async (token, hello = {}) => {
    const ws = await makeWsClient(s.base, { token, hello })
    t.after(() => ws.close())
    return { ws, hello: await ws.waitFor((f) => f.op === 'hello_ok') }
  }
  return { s, alice, box, mac, phone, stranger, put, connect }
}

test('/labels: the owner\'s app only; validation; the title is left alone', async (t) => {
  const { s, box, mac, stranger, put } = await fleet(t)
  assert.equal((await s.http('/labels')).status, 401)
  assert.equal((await s.http('/labels', { token: box.token })).status, 403)
  assert.equal((await put('desk', { label: 'X' }, box.token)).status, 403)
  assert.equal((await put('desk', { label: 'X' }, stranger)).status, 404)
  assert.equal((await put('nope', { label: 'X' })).status, 404)
  for (const body of [{}, [], { label: 7 }, { label: null }, { label: 'x'.repeat(25) }, { emoji: 'two words' }, { emoji: 'x'.repeat(17) }, { emoji: null }]) {
    assert.equal((await put('desk', body)).status, 400, JSON.stringify(body))
  }
  const r = await put('desk', { label: ' Help\ndesk ', emoji: '🛟' })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json, label('desk', 'Help desk', '🛟'))
  assert.equal(s.db.prepare("SELECT title FROM conversations WHERE id='desk'").get().title, 'desk')
  const all = (await s.http('/labels', { token: mac })).json
  assert.deepEqual(all.changes, [label('desk', 'Help desk', '🛟')])
  assert.deepEqual((await s.http(`/labels?since=${all.at}`, { token: mac })).json, { changes: [], at: all.at })
  for (const q of ['', '-1', 'abc']) assert.equal((await s.http(`/labels?since=${q}`, { token: mac })).status, 400)
  assert.deepEqual((await put('desk', { label: '  ', emoji: '' })).json, label('desk', ''))
  assert.deepEqual((await s.http('/labels', { token: mac })).json.changes, [])
})

test('labels: live frames on a real change, catch-up on hello and /snapshot, nothing for agents', async (t) => {
  const { s, box, mac, phone, stranger, put, connect } = await fleet(t)
  assert.equal('labels' in (await s.http('/snapshot', { token: mac })).json, false, 'left out while there are none')
  const app = await connect(phone, { features: ['chat_labels_v1'], labels_since: 0 })
  assert.deepEqual(app.hello.labels, { changes: [], at: 0 })
  assert.equal(app.hello.features.chat_labels_v1, true)
  const old = await connect(phone)
  assert.equal('labels' in old.hello, false)
  assert.equal('chat_labels_v1' in old.hello.features, false)
  const bridge = await connect(box.token, { features: ['chat_labels_v1'], labels_since: 0 })
  assert.equal('labels' in bridge.hello, false)
  assert.equal('chat_labels_v1' in bridge.hello.features, false)
  const bob = await connect(stranger, { labels_since: 0 })

  await put('desk', { label: 'Help desk' })
  const { at, ...frame } = await app.ws.waitFor((f) => f.kind === 'labels')
  assert.deepEqual(frame, { kind: 'labels', changes: [label('desk', 'Help desk')] })
  assert.deepEqual((await s.http('/snapshot', { token: mac })).json.labels, { changes: [label('desk', 'Help desk')], at })
  assert.equal('labels' in (await s.http('/snapshot', { token: box.token })).json, false)
  assert.equal('pin' in (await s.http('/roster', { token: box.token })).json.conversations.find((c) => c.id === 'desk'), false, 'an unpinned chat\'s name is not for agents')

  // A pin made by an app that only knows pins names the chat for the others.
  await s.http('/pins/work', { method: 'PUT', token: mac, body: { label: 'Garage', emoji: '🔧' } })
  assert.deepEqual((await app.ws.waitFor((f) => f.kind === 'labels' && f.at > at)).changes, [label('work', 'Garage', '🔧')])
  // And a pinned chat renamed on its own reaches the apps that only know pins.
  await put('work', { label: 'Workshop' })
  await app.ws.waitFor((f) => f.kind === 'pins' && f.pins[0].label === 'Workshop')

  const count = (kind) => app.ws.frames.filter((f) => f.kind === kind).length
  const before = [count('labels'), count('pins')]
  await put('work', { label: 'Workshop' })
  await put('desk', { emoji: '🛟' })
  await app.ws.waitFor((f) => f.kind === 'labels' && f.changes[0].emoji === '🛟')
  assert.deepEqual([count('labels'), count('pins')], [before[0] + 1, before[1]], 'saved as it was, or not pinned: nothing extra is sent')

  await s.http('/pins/work', { method: 'DELETE', token: mac })
  const back = await connect(phone, { labels_since: at })
  assert.deepEqual(back.hello.labels.changes.map((c) => [c.convo_id, c.label]), [['work', 'Workshop'], ['desk', 'Help desk']], 'a name given to the chat itself outlives the pin')
  assert.equal(bob.ws.frames.some((f) => f.kind === 'labels'), false)
  assert.equal(bridge.ws.frames.some((f) => f.kind === 'labels'), false)
})

test('a label cleared while an app is still replaying, after its hello_ok, reaches it once it is registered', async (t) => {
  // The replay waits after its first batch until the server's send threshold,
  // read afresh at each check, lets it go on.
  let parked = true
  const { s, alice, mac, phone, put, connect } = await fleet(t, { replayBackpressureBytes: { valueOf: () => (parked ? -1 : Infinity) } })
  s.db.transaction(() => {
    for (let i = 0; i < 520; i++) append(s.db, { userId: alice.id, convoId: 'desk', sender: 'agent:a', type: 'text', payload: { body: `m${i}` } })
  })()
  await put('desk', { label: 'Help desk', emoji: '🛟' })
  const { ws, hello } = await connect(phone, { cursor: 0, labels_since: 0 })
  assert.deepEqual(hello.labels.changes, [label('desk', 'Help desk', '🛟')])
  assert.equal((await put('desk', { label: '', emoji: '' })).status, 200)
  const { at } = (await s.http(`/labels?since=${hello.labels.at}`, { token: mac })).json
  assert.ok(at > hello.labels.at)
  assert.equal(s.hub.connsOf(alice.id).length, 0, 'precondition: not registered yet')
  parked = false
  assert.deepEqual(await ws.waitFor((f) => f.kind === 'labels', 10000), { kind: 'labels', changes: [label('desk', '')], at })
})

const stored = (s, convo) => s.db.prepare('SELECT label, emoji FROM convo_pins WHERE convo_id=?').get(convo)

test('a pinned chat\'s name: agents see it on /roster, and the pin\'s own row keeps it for an older server', async (t) => {
  const { s, box, mac, put } = await fleet(t)
  const pin = async () => (await s.http('/roster', { token: box.token })).json.conversations.find((c) => c.id === 'desk').pin
  await s.http('/pins/desk', { method: 'PUT', token: mac, body: { label: 'Inbox' } })
  assert.deepEqual(await pin(), { label: 'Inbox', emoji: '' })
  await put('desk', { label: 'Help desk', emoji: '🛟' })
  assert.deepEqual(await pin(), { label: 'Help desk', emoji: '🛟' })
  assert.deepEqual(stored(s, 'desk'), { label: 'Help desk', emoji: '🛟' })
  await s.http('/pins/desk', { method: 'PUT', token: mac, body: { emoji: '📥' } })
  assert.deepEqual(stored(s, 'desk'), { label: 'Help desk', emoji: '📥' })
  await put('desk', { label: '', emoji: '' })
  assert.deepEqual(stored(s, 'desk'), { label: 'desk', emoji: '' }, 'without a name, the title it shows')
  await put('work', { label: 'Garage' })
  await s.http('/pins/desk/move', { method: 'POST', token: mac, body: { to_convo_id: 'work' } })
  assert.deepEqual(stored(s, 'work'), { label: 'Garage', emoji: '' })
})

test('a pin showing its chat\'s title follows a retitle live, by the bridge or the journal; a named one hears nothing', async (t) => {
  const { s, alice, box, mac, phone, put, connect } = await fleet(t)
  await s.http('/pins/desk', { method: 'PUT', token: mac, body: { label: 'Inbox' } })
  await s.http('/pins/work', { method: 'PUT', token: mac, body: { label: 'Garage' } })
  await put('desk', { label: '' })
  const app = (await connect(phone)).ws
  const bridge = (await connect(box.token)).ws
  const pinFrames = () => app.frames.filter((f) => f.kind === 'pins')
  const shows = (label) => app.waitFor((f) => f.kind === 'pins' && f.pins[0].label === label)
  const retitled = (convo, title) => app.waitFor((f) => f.type === 'convo_meta' && f.convo_id === convo && f.payload.title.startsWith(title))

  bridge.send({ op: 'convo_upsert', convo_id: 'desk', title: '[aa] Fresh start' })
  await shows('Fresh start')
  // The journal's own retitle: a session takes its mission's name.
  assert.equal((await s.http('/missions', { method: 'POST', token: box.token, body: { convo_id: 'desk', title: 'Launch week' } })).status, 201)
  await shows('Launch week')
  const count = pinFrames().length

  // A chat the user named, or a new session tag only: the pin reads as before.
  bridge.send({ op: 'convo_upsert', convo_id: 'work', title: 'Other work' })
  await retitled('work', 'Other work')
  bridge.send({ op: 'convo_upsert', convo_id: 'desk', title: '[bb] Fresh start' })
  await retitled('desk', '[bb]')
  await put('work', { emoji: '🔧' })
  await app.waitFor((f) => f.kind === 'pins' && f.pins[1].emoji === '🔧')
  assert.equal(pinFrames().length, count + 1, 'only the last change was one')
  assert.deepEqual(listPins(s.db, alice.id).map((p) => p.label), ['Launch week', 'Garage'])
})
