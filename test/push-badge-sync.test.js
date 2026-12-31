import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, setApnsRegistration, setFcmRegistration } from '../src/db.js'
import { makeHub } from '../src/hub.js'
import { makePushPipeline } from '../src/push.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation, appendAndBroadcast, toEventShape } from '../src/journal.js'
import { createItem } from '../src/items.js'
import { setDeviceLevel } from '../src/notify.js'
import { startTestServer } from './helpers.js'

const wait = (ms) => new Promise((res) => setTimeout(res, ms))
const SYNC = 40
const settle = () => wait(SYNC * 3)

async function setup(t, { itemHoldMs = 0, ...opts } = {}) {
  const db = openDb(':memory:')
  const hub = makeHub()
  const alice = await createUser(db, 'alice', 'pw')
  const box = createAgent(db, alice.id, 'box-a').deviceId
  upsertConversation(db, { id: 'work', ownerUserId: alice.id, title: 'Some work', agentDeviceId: box })
  const apns = []
  const fcm = []
  const answer = { status: 200, reason: null }
  const pipeline = makePushPipeline({
    db, hub, badgeSyncMs: SYNC, itemHoldMs, ...opts,
    apnsClient: { send: async (o) => { apns.push(o); await answer.delay; return answer } },
    fcmClient: { send: async (o) => { fcm.push(o); return answer }, close() {} },
  })
  t.after(() => { pipeline.close(); hub.close(); db.close() })
  const mac = createClientDevice(db, alice.id, 'mac', 'macos').deviceId
  const iphone = createClientDevice(db, alice.id, 'iphone', 'ios').deviceId
  setApnsRegistration(db, iphone, { apnsToken: 'iphone-token', apnsEnv: 'prod' })
  const android = createClientDevice(db, alice.id, 'android').deviceId
  setFcmRegistration(db, android, { token: 'fcm-token-alice-phone-0001', pushKey: null })
  const file = () => createItem(db, { userId: alice.id, kind: 'question', title: 'Ship it?', awaiting: 'user', originConvoId: 'work', originDeviceId: box, createdBy: 'agent' }).item
  // One item marker. `quiet`: broadcast only, never handed to onAppend, as
  // the journal's own closes are.
  function emit(item, { action = 'updated', by = 'agent', awaiting = null, origin = null, quiet = false } = {}) {
    const payload = { action, item_id: item.id, num: item.num, kind: item.kind, title: item.title, awaiting, by }
    const sender = by === 'user' ? 'user:alice' : 'agent:box-a'
    const r = appendAndBroadcast(db, hub, { userId: alice.id, convoId: 'work', sender, type: 'item', payload })
    if (!quiet) pipeline.onAppend(alice.id, toEventShape({ seq: r.seq, convo_id: 'work', ts: r.ts, sender, type: 'item', payload }), origin)
  }
  const close = (item, o = {}) => {
    db.prepare("UPDATE items SET state='closed', resolution='answered', awaiting=NULL WHERE id=?").run(item.id)
    emit(item, { action: 'closed', ...o })
  }
  const handBack = (item, o = {}) => {
    db.prepare("UPDATE items SET awaiting='agent' WHERE id=?").run(item.id)
    emit(item, { awaiting: 'agent', ...o })
  }
  // Files `n` items and lets every push about them go out, so what is left in
  // `apns` and `fcm` afterwards is only what the test does next.
  async function filed(n) {
    const items = Array.from({ length: n }, file)
    for (const item of items) emit(item, { action: 'created', awaiting: 'user' })
    await wait(itemHoldMs)
    await settle()
    apns.length = 0
    fcm.length = 0
    return items
  }
  const connect = (deviceId, readyState = 1) => hub.register({ userId: alice.id, deviceId, kind: 'client', ws: { readyState, send() {} } })
  const badges = () => ({
    apns: apns.map((o) => [o.category, o.payload.aps.badge]),
    fcm: fcm.map((o) => [o.data.type, o.data.badge]),
  })
  return { answer, alice, db, hub, pipeline, apns, fcm, mac, iphone, android, file, emit, close, handBack, filed, connect, badges }
}

const LOWERED = (n) => ({ apns: [['badge', n]], fcm: [['badge', String(n)]] })

test('closing an item on the Mac sends the phones the new badge, quietly, on both transports', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(3)
  s.connect(s.mac)
  s.close(a, { by: 'user', origin: s.mac })
  assert.deepEqual(s.badges(), { apns: [], fcm: [] }, 'gathered first')
  await settle()
  assert.deepEqual(s.badges(), LOWERED(2))
  assert.equal(s.apns[0].pushType, 'alert')
  assert.equal(s.apns[0].priority, 5)
  assert.equal(s.apns[0].collapseId, 'badge')
  assert.deepEqual(s.apns[0].payload, { aps: { badge: 2 } }, 'no alert, no sound, no wake')
  assert.deepEqual(s.fcm[0].data, { type: 'badge', badge: '2' })
  assert.equal(s.fcm[0].priority, 'normal')
  assert.equal(s.fcm[0].collapseKey, 'badge')
})

test('a Mac gets the background push its app reads; a device of unknown platform gets both', async (t) => {
  const s = await setup(t)
  setApnsRegistration(s.db, s.mac, { apnsToken: 'mac-token', apnsEnv: 'prod' })
  const old = createClientDevice(s.db, s.alice.id, 'old sign-in').deviceId
  setApnsRegistration(s.db, old, { apnsToken: 'old-token', apnsEnv: 'prod' })
  const [a] = await s.filed(2)
  s.close(a)
  await settle()
  const got = (token) => s.apns.filter((o) => o.deviceToken === token).map((o) => [o.pushType, o.payload.aps])
  assert.deepEqual(got('iphone-token'), [['alert', { badge: 1 }]])
  assert.deepEqual(got('mac-token'), [['background', { 'content-available': 1, badge: 1 }]])
  assert.deepEqual(got('old-token'), [['alert', { badge: 1 }], ['background', { 'content-available': 1, badge: 1 }]])
})

test('an agent closing an item, or handing it back to itself, lowers the badge too', async (t) => {
  const s = await setup(t)
  const [a, b] = await s.filed(2)
  s.close(a)
  await settle()
  assert.deepEqual(s.badges(), LOWERED(1))
  s.apns.length = 0
  s.fcm.length = 0
  s.handBack(b)
  await settle()
  assert.deepEqual(s.badges(), LOWERED(0))
})

test('a close that is only broadcast, never handed to onAppend, lowers the badge', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(1)
  s.close(a, { quiet: true })
  await settle()
  assert.deepEqual(s.badges(), LOWERED(0))
})

test('five answers in a row send one push', async (t) => {
  const s = await setup(t)
  for (const item of await s.filed(5)) s.close(item, { by: 'user', origin: s.mac })
  await settle()
  assert.deepEqual(s.badges(), LOWERED(0))
})

test('an item event that leaves the count alone sends nothing', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(1)
  s.emit(a, { awaiting: 'user' })
  await settle()
  assert.deepEqual(s.badges(), { apns: [], fcm: [] })
})

test('the answering phone is told only when its app is closed (answered from a notification)', async (t) => {
  const s = await setup(t)
  const [a, b] = await s.filed(2)
  s.close(a, { by: 'user', origin: s.iphone })
  await settle()
  assert.deepEqual(s.badges().apns, [['badge', 1]])
  s.apns.length = 0
  s.connect(s.iphone)
  s.close(b, { by: 'user', origin: s.iphone })
  await settle()
  assert.deepEqual(s.badges().apns, [])
})

test('a connected phone still hears of a change someone else made in the same few seconds', async (t) => {
  const s = await setup(t)
  const [a, b] = await s.filed(2)
  s.connect(s.iphone)
  s.close(a, { by: 'user', origin: s.iphone })
  s.close(b)
  await settle()
  assert.deepEqual(s.badges().apns, [['badge', 0]])
})

test('a new question: its alert carries the badge, and no second push follows', async (t) => {
  const s = await setup(t, { itemHoldMs: 60 })
  await s.filed(1)
  s.emit(s.file(), { action: 'created', awaiting: 'user' })
  await wait(60 + SYNC * 3)
  assert.deepEqual(s.badges(), { apns: [['attention', 2]], fcm: [['alert', '2']] })
})

test('a new question a device is set not to be alerted about still raises its badge', async (t) => {
  const s = await setup(t, { itemHoldMs: 60 })
  await s.filed(1)
  setDeviceLevel(s.db, s.iphone, 'off')
  s.emit(s.file(), { action: 'created', awaiting: 'user' })
  await wait(60 + SYNC * 3)
  assert.deepEqual(s.badges(), { apns: [['badge', 2]], fcm: [['alert', '2']] })
})

test('a question settled within the hold sends nothing at all', async (t) => {
  const s = await setup(t, { itemHoldMs: 150 })
  await s.filed(1)
  const item = s.file()
  s.emit(item, { action: 'created', awaiting: 'user' })
  await wait(20)
  s.close(item)
  await wait(150 + SYNC * 3)
  assert.deepEqual(s.badges(), { apns: [], fcm: [] })
})

test('a question answered just after its alert goes out lowers the badge again', async (t) => {
  // Between the alert (at the hold) and the end of the badge's own wait.
  const s = await setup(t, { itemHoldMs: 60, badgeSyncMs: 200 })
  const item = s.file()
  s.emit(item, { action: 'created', awaiting: 'user' })
  await wait(120)
  assert.deepEqual(s.badges(), { apns: [['attention', 1]], fcm: [['alert', '1']] })
  s.close(item, { by: 'user', origin: s.mac })
  await wait(400)
  assert.deepEqual(s.badges(), { apns: [['attention', 1], ['badge', 0]], fcm: [['alert', '1'], ['badge', '0']] })
})

test('the 20-minute wake interval neither holds a badge update back nor is spent by one', async (t) => {
  const s = await setup(t, { backgroundWakeMs: 20 * 60 * 1000 })
  const [a, b] = await s.filed(2)
  s.close(a, { by: 'user', origin: s.mac })
  await settle()
  s.close(b, { by: 'user', origin: s.mac })
  await settle()
  assert.deepEqual(s.badges().apns, [['badge', 1], ['badge', 0]])
})

test('an alert the provider refused leaves the device to be told quietly', async (t) => {
  const s = await setup(t, { itemHoldMs: 60 })
  await s.filed(1)
  s.answer.status = 500
  s.emit(s.file(), { action: 'created', awaiting: 'user' })
  await wait(75)
  assert.deepEqual(s.badges(), { apns: [['attention', 2]], fcm: [['alert', '2']] })
  s.answer.status = 200
  await wait(SYNC * 3)
  assert.deepEqual(s.badges(), { apns: [['attention', 2], ['badge', 2]], fcm: [['alert', '2'], ['badge', '2']] })
})

test('items filed just after a close wait out their own hold', async (t) => {
  const s = await setup(t, { itemHoldMs: 200 })
  const [a] = await s.filed(1)
  s.close(a)
  const [b, c] = [s.file(), s.file()]
  s.emit(b, { action: 'created', awaiting: 'user' })
  s.emit(c, { action: 'created', awaiting: 'user' })
  await wait(120)
  assert.deepEqual(s.badges(), { apns: [], fcm: [] }, 'not at the close\'s own turn')
  await wait(250)
  assert.deepEqual(s.apns.map((o) => o.category), ['attention', 'attention'], 'their alerts carry it')
  assert.equal(s.apns.at(-1).payload.aps.badge, 2)
})

test('the first item after a start waits out its hold too', async (t) => {
  const s = await setup(t, { itemHoldMs: 200 })
  const item = s.file()
  s.emit(item, { action: 'created', awaiting: 'user' })
  await wait(120)
  s.close(item)
  await wait(300)
  assert.deepEqual(s.badges(), { apns: [], fcm: [] })
})

test('items already waiting at the start are counted: the first close after it lowers the badge', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(2)
  s.pipeline.close()
  const later = []
  const next = makePushPipeline({ db: s.db, hub: s.hub, badgeSyncMs: SYNC, apnsClient: { send: async (o) => { later.push(o.payload.aps.badge); return { status: 200 } } } })
  t.after(() => next.close())
  s.emit(a, { awaiting: 'user', quiet: true })
  await settle()
  assert.deepEqual(later, [], 'nothing changed')
  s.close(a, { quiet: true })
  await settle()
  assert.deepEqual(later, [1])
})

test('a count that changed without an item event is caught by the next push', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(2)
  setDeviceLevel(s.db, s.android, 'off')
  s.db.prepare("UPDATE items SET awaiting='agent' WHERE id=?").run(a.id)
  const r = appendAndBroadcast(s.db, s.hub, { userId: s.alice.id, convoId: 'work', sender: 'agent:box-a', type: 'prompt', payload: { question: 'go?' } })
  s.pipeline.onAppend(s.alice.id, toEventShape({ seq: r.seq, convo_id: 'work', ts: r.ts, sender: 'agent:box-a', type: 'prompt', payload: { question: 'go?' } }), null)
  await settle()
  assert.deepEqual(s.badges(), { apns: [['attention', 1]], fcm: [['badge', '1']] })
})

test('an alert taken only after the badge moved on is followed by one more quiet push', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(1)
  let release
  s.answer.delay = new Promise((res) => { release = res })
  const r = appendAndBroadcast(s.db, s.hub, { userId: s.alice.id, convoId: 'work', sender: 'agent:box-a', type: 'prompt', payload: { question: 'go?' } })
  s.pipeline.onAppend(s.alice.id, toEventShape({ seq: r.seq, convo_id: 'work', ts: r.ts, sender: 'agent:box-a', type: 'prompt', payload: { question: 'go?' } }), null)
  s.answer.delay = null
  s.close(a)
  await settle()
  assert.deepEqual(s.badges().apns, [['attention', 1], ['badge', 0]])
  release()
  await settle()
  assert.deepEqual(s.badges(), {
    apns: [['attention', 1], ['badge', 0], ['badge', 0]], // only the late one is sent again
    fcm: [['alert', '1'], ['badge', '0']],
  })
})

test('a count that slipped back unannounced does not hide the next change', async (t) => {
  const s = await setup(t)
  const [a, b] = await s.filed(2)
  s.close(a)
  s.db.prepare("UPDATE items SET state='open', awaiting='user' WHERE id=?").run(a.id)
  await settle()
  assert.deepEqual(s.badges(), { apns: [], fcm: [] }, 'back where it was')
  s.close(b)
  await settle()
  assert.deepEqual(s.badges(), LOWERED(1))
})

test('a phone whose socket is still closing is told', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(1)
  s.connect(s.iphone, 2)
  s.close(a, { by: 'user', origin: s.iphone })
  await settle()
  assert.deepEqual(s.badges().apns, [['badge', 0]])
})

test('a connected phone that answered is still corrected after an old number reaches it late', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(1)
  let release
  s.answer.delay = new Promise((res) => { release = res })
  const r = appendAndBroadcast(s.db, s.hub, { userId: s.alice.id, convoId: 'work', sender: 'agent:box-a', type: 'prompt', payload: { question: 'go?' } })
  s.pipeline.onAppend(s.alice.id, toEventShape({ seq: r.seq, convo_id: 'work', ts: r.ts, sender: 'agent:box-a', type: 'prompt', payload: { question: 'go?' } }), null)
  s.answer.delay = null
  s.connect(s.iphone)
  s.close(a, { by: 'user', origin: s.iphone })
  release()
  await settle()
  assert.deepEqual(s.badges().apns, [['attention', 1], ['badge', 0]])
})

test('a quiet push the provider refused is tried again, a few times only', async (t) => {
  const s = await setup(t, { badgeRetryMs: 30 })
  const [a, b] = await s.filed(2)
  s.answer.status = 503
  s.close(a)
  await wait(SYNC + 20)
  assert.deepEqual(s.badges(), LOWERED(1))
  s.answer.status = 200
  await wait(120)
  assert.deepEqual(s.badges(), { apns: [['badge', 1], ['badge', 1]], fcm: [['badge', '1'], ['badge', '1']] })
  s.apns.length = 0
  s.fcm.length = 0
  s.answer.status = 503
  s.close(b)
  await wait(400)
  assert.equal(s.apns.length, 4, 'once and three retries')
  assert.equal(s.fcm.length, 4)
})

test('a retry does not carry a new item\'s count before its hold ends', async (t) => {
  const s = await setup(t, { badgeRetryMs: 60, itemHoldMs: 300 })
  const [a] = await s.filed(2)
  // The clock moves only here, so a slow machine cannot end the hold early.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const pass = async (ms) => {
    for (let i = 0; i < ms; i += 10) {
      t.mock.timers.tick(10)
      await new Promise((res) => setImmediate(res))
    }
  }
  s.answer.status = 503
  s.close(a)
  await pass(SYNC + 20)
  assert.deepEqual(s.badges(), LOWERED(1))
  s.answer.status = 200
  const [b, c] = [s.file(), s.file()]
  s.emit(b, { action: 'created', awaiting: 'user' })
  s.emit(c, { action: 'created', awaiting: 'user' })
  await pass(150)
  assert.deepEqual(s.badges(), LOWERED(1), 'the retry was due, and waits')
  // Both settled within the hold: the count is back at 1, which no other
  // push will say, so the retry still has to.
  s.close(b)
  s.close(c)
  await pass(400)
  assert.deepEqual(s.badges(), { apns: [['badge', 1], ['badge', 1]], fcm: [['badge', '1'], ['badge', '1']] })
})

test('a retried background push restarts the wake interval', async (t) => {
  let clock = Date.now()
  const s = await setup(t, { badgeRetryMs: 30, backgroundWakeMs: 1000, now: () => clock })
  const [a] = await s.filed(1)
  setApnsRegistration(s.db, s.iphone, { apnsToken: null, apnsEnv: null })
  setApnsRegistration(s.db, s.mac, { apnsToken: 'mac-token', apnsEnv: 'prod' })
  s.answer.status = 503
  s.close(a, { quiet: true })
  await wait(SYNC + 15)
  assert.deepEqual(s.badges().apns, [['wake', 0]])
  s.answer.status = 200
  clock += 900
  await wait(60)
  assert.equal(s.apns.length, 2, 'the retry')
  const meta = () => {
    const r = appendAndBroadcast(s.db, s.hub, { userId: s.alice.id, convoId: 'work', sender: 'agent:box-a', type: 'convo_meta', payload: { title: 'New name' } })
    s.pipeline.onAppend(s.alice.id, toEventShape({ seq: r.seq, convo_id: 'work', ts: r.ts, sender: 'agent:box-a', type: 'convo_meta', payload: { title: 'New name' } }), null)
  }
  clock += 200
  meta()
  await wait(10)
  assert.equal(s.apns.length, 2, '1,100 ms after the first attempt, 200 ms after the retry')
  clock += 900
  meta()
  await wait(10)
  assert.equal(s.apns.length, 3)
})

test('a retry dropped because another device took the token leaves that device\'s wake alone', async (t) => {
  let clock = Date.now()
  const s = await setup(t, { badgeRetryMs: 30, backgroundWakeMs: 1000, now: () => clock })
  const [a] = await s.filed(1)
  setApnsRegistration(s.db, s.iphone, { apnsToken: null, apnsEnv: null })
  setApnsRegistration(s.db, s.mac, { apnsToken: 'mac-token', apnsEnv: 'prod' })
  s.answer.status = 503
  s.close(a, { quiet: true })
  await wait(SYNC + 15)
  assert.deepEqual(s.badges().apns, [['wake', 0]])
  s.answer.status = 200
  setApnsRegistration(s.db, s.iphone, { apnsToken: 'mac-token', apnsEnv: 'prod' })
  clock += 900
  await wait(60)
  assert.equal(s.apns.length, 1, 'the retry was dropped')
  clock += 200
  const r = appendAndBroadcast(s.db, s.hub, { userId: s.alice.id, convoId: 'work', sender: 'agent:box-a', type: 'convo_meta', payload: { title: 'New name' } })
  s.pipeline.onAppend(s.alice.id, toEventShape({ seq: r.seq, convo_id: 'work', ts: r.ts, sender: 'agent:box-a', type: 'convo_meta', payload: { title: 'New name' } }), null)
  await wait(10)
  assert.equal(s.apns.length, 2, '1,100 ms after the only background push')
})

test('a badge update an older relay sent as a wake restarts the wake interval', async (t) => {
  const s = await setup(t, { backgroundWakeMs: 20 * 60 * 1000 })
  // The set-up's own events have already used this phone's wake: give it a
  // new token, which starts afresh.
  const [a] = await s.filed(1)
  setApnsRegistration(s.db, s.iphone, { apnsToken: 'iphone-token-2', apnsEnv: 'prod' })
  s.answer.sentAs = 'wake'
  s.close(a, { quiet: true })
  await settle()
  assert.deepEqual(s.badges().apns, [['badge', 0]])
  const r = appendAndBroadcast(s.db, s.hub, { userId: s.alice.id, convoId: 'work', sender: 'agent:box-a', type: 'convo_meta', payload: { title: 'New name' } })
  s.pipeline.onAppend(s.alice.id, toEventShape({ seq: r.seq, convo_id: 'work', ts: r.ts, sender: 'agent:box-a', type: 'convo_meta', payload: { title: 'New name' } }), null)
  await settle()
  assert.deepEqual(s.badges().apns, [['badge', 0]], 'no second wake')
})

test('an item event after close() arms nothing', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(1)
  s.pipeline.close()
  s.close(a)
  await settle()
  assert.deepEqual(s.badges(), { apns: [], fcm: [] })
})

test('close() drops an update still being gathered', async (t) => {
  const s = await setup(t)
  const [a] = await s.filed(1)
  s.close(a)
  s.pipeline.close()
  await settle()
  assert.deepEqual(s.badges(), { apns: [], fcm: [] })
})

test('wiring: closing an item over HTTP on one device sends another the new badge', async (t) => {
  const apns = []
  const s = await startTestServer({ badgeSyncMs: SYNC, apnsClient: { send: async (o) => { apns.push(o); return { status: 200, reason: null } }, close() {} } })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const agent = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'work', ownerUserId: alice.id, title: 'Some work', agentDeviceId: agent.deviceId })
  const login = async (name) => (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: name, platform: name === 'mac' ? 'macos' : 'ios' } })).json.token
  const mac = await login('mac')
  const phone = await login('phone')
  await s.http('/push/register', { method: 'POST', token: phone, body: { apns_token: 'phone-token', environment: 'prod' } })
  const filed = await s.http('/items', { method: 'POST', token: agent.token, body: { kind: 'question', title: 'Ship it?', convo_id: 'work' } })
  assert.equal(filed.status, 201, JSON.stringify(filed.json))
  await settle()
  apns.length = 0
  const closed = await s.http(`/items/${filed.json.item.id}/close`, { method: 'POST', token: mac, body: { resolution: 'answered' } })
  assert.equal(closed.status, 200, JSON.stringify(closed.json))
  await settle()
  assert.deepEqual(apns.map((o) => [o.deviceToken, o.pushType, o.payload.aps]), [['phone-token', 'alert', { badge: 0 }]])
})
