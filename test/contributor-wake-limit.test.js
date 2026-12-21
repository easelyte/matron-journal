import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { world, post, mirrorOf } from './federation-world.js'

// A write that crosses the person boundary on a shared mission (a
// contributor's comment on the owner's item, or the owner's reply on an item
// a contributor filed) wakes the other side's box at the pace an agent
// comment from another of the owner's own conversations does: a burst
// coalesces, every comment is still stored and every marker still shown.

function recordingWaker() {
  const calls = []
  return { calls, waker: { enabled: true, wake: (box, userId) => { calls.push({ box, userId }); return true } } }
}
const N = 12

async function sharedWorld(t) {
  const { calls, waker } = recordingWaker()
  const s = await startTestServer({ waker })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const boxes = { aliceBox: createAgent(s.db, alice.id, 'box-a'), aliceOther: createAgent(s.db, alice.id, 'box-a2'), bobBox: createAgent(s.db, bob.id, 'box-b') }
  upsertConversation(s.db, { id: 'work', ownerUserId: alice.id, title: 'Garden', agentDeviceId: boxes.aliceBox.deviceId })
  upsertConversation(s.db, { id: 'other', ownerUserId: alice.id, title: 'Other', agentDeviceId: boxes.aliceOther.deviceId })
  upsertConversation(s.db, { id: 'bobwork', ownerUserId: bob.id, title: 'Bob', agentDeviceId: boxes.bobBox.deviceId })
  const login = async (name) => (await s.http('/login', post({ username: name, password: 'pw', device_name: `${name}-phone` }))).json.token
  const tok = { alicePhone: await login('alice'), bobPhone: await login('bob') }
  for (const [k, v] of Object.entries(boxes)) tok[k] = v.token
  const w = { s, calls, alice, bob }
  for (const k of Object.keys(tok)) w[k] = (p, o = {}) => s.http(p, { token: tok[k], ...o })
  w.mission = (await w.aliceBox('/missions', post({ convo_id: 'work', title: 'Launch' }))).json.mission
  w.item = (await w.aliceBox('/items', post({ convo_id: 'work', kind: 'question', title: 'Which caterer?' }))).json.item
  await w.alicePhone('/contacts', post({ user: 'bob' }))
  const theirs = (await w.bobPhone('/contacts')).json.contacts[0]
  assert.equal((await w.bobPhone(`/contacts/${theirs.id}/answer`, post({ decision: 'approve' }))).status, 200)
  const g = await w.alicePhone(`/missions/${w.mission.id}/shares`, post({ contact: 'bob', level: 'contribute' }))
  assert.equal((await w.bobPhone(`/grants/${g.json.grant.id}/answer`, post({ decision: 'approve' }))).status, 200)
  return w
}
// The person: markers in a conversation flagged `throttled`, and not: a
// bridge takes no turn for a throttled one.
const throttledMarkers = (s, userId, convoId) => s.db.prepare("SELECT COALESCE(json_extract(payload, '$.throttled'), 0) AS t FROM events WHERE user_id=? AND convo_id=? AND type='item' AND sender LIKE 'person:%' AND json_extract(payload, '$.action')='commented' ORDER BY seq").all(userId, convoId).map((r) => r.t)
const oneThenThrottled = (n) => [0, ...Array(n - 1).fill(1)]
const wakesOf = (calls, box) => calls.filter((c) => c.box === box).length
const personMarkers = (s, userId, convoId) => s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE user_id=? AND convo_id=? AND type='item' AND sender LIKE 'person:%' AND json_extract(payload, '$.action')='commented'").get(userId, convoId).n

test('a burst of contributor comments wakes the owner\'s box as often as the owner\'s own agent\'s burst does', async (t) => {
  const w = await sharedWorld(t)

  // The owner's second agent, commenting from another conversation.
  w.calls.length = 0
  for (let i = 0; i < N; i++) {
    assert.equal((await w.aliceOther(`/items/${w.item.id}/comments`, post({ body: `own ${i}`, as_convo_id: 'other', convo_id: 'other' }))).status, 201)
  }
  const ownWakes = wakesOf(w.calls, 'box-a')
  assert.equal(ownWakes, 1)

  // The contributor's agent, the same burst on the same kind of item.
  const item = (await w.aliceBox('/items', post({ convo_id: 'work', kind: 'question', title: 'Which venue?' }))).json.item
  w.calls.length = 0
  const replies = []
  for (let i = 0; i < N; i++) {
    const r = await w.bobBox(`/items/${item.id}/comments`, post({ body: `contrib ${i}`, convo_id: 'bobwork' }))
    assert.equal(r.status, 201)
    replies.push(r.json)
  }
  assert.equal(wakesOf(w.calls, 'box-a'), ownWakes)
  // Every comment is stored and every marker shown.
  assert.equal(w.s.db.prepare("SELECT COUNT(*) AS n FROM item_comments WHERE item_id=? AND kind='comment'").get(item.id).n, N)
  assert.equal(personMarkers(w.s, w.alice.id, 'work'), N)
  assert.deepEqual(throttledMarkers(w.s, w.alice.id, 'work'), oneThenThrottled(N))
  // The first write woke the owner; the rest say they did not.
  assert.equal(replies[0].owner_notified, undefined)
  for (const r of replies.slice(1)) {
    assert.equal(r.owner_notified, false)
    assert.match(r.owner_notice, /rate-limited/)
  }

  // A close and a reopen in the same burst do not wake it either.
  w.calls.length = 0
  assert.equal((await w.bobBox(`/items/${item.id}/close`, post({ resolution: 'done' }))).status, 200)
  assert.equal((await w.bobBox(`/items/${item.id}/reopen`, post({}))).status, 200)
  assert.equal(wakesOf(w.calls, 'box-a'), 0)
})

test('a burst of owner replies on a contributor-filed item wakes the contributor\'s box once', async (t) => {
  const w = await sharedWorld(t)
  const filed = await w.bobBox('/items', post({ mission: w.mission.id, kind: 'question', title: 'Vegetarian?', convo_id: 'bobwork' }))
  assert.equal(filed.status, 201)
  const mine = (await w.alicePhone('/items?limit=500')).json.items.find((i) => i.title === 'Vegetarian?')
  w.calls.length = 0
  for (let i = 0; i < N; i++) {
    assert.equal((await w.aliceBox(`/items/${mine.id}/comments`, post({ body: `reply ${i}`, convo_id: 'work' }))).status, 201)
  }
  assert.equal(personMarkers(w.s, w.bob.id, 'bobwork'), N)
  assert.deepEqual(throttledMarkers(w.s, w.bob.id, 'bobwork'), oneThenThrottled(N))
  assert.equal(wakesOf(w.calls, 'box-b'), 1)
})

test('a contributor\'s comments on an item they filed leave its wake budget for the owner\'s replies', async (t) => {
  const w = await sharedWorld(t)
  assert.equal((await w.bobBox('/items', post({ mission: w.mission.id, kind: 'question', title: 'Gluten free?', convo_id: 'bobwork' }))).status, 201)
  const mine = (await w.alicePhone('/items?limit=500')).json.items.find((i) => i.title === 'Gluten free?')
  const theirs = (await w.bobPhone('/items?scope=shared')).json.items.find((i) => i.title === 'Gluten free?')
  w.calls.length = 0
  // The item lives in alice's People conversation, which has no agent: bob's
  // writes on it wake nobody, are never reported as throttled, and spend
  // none of the six wakes the item allows in ten minutes.
  for (let i = 0; i < N; i++) {
    const r = await w.bobBox(`/items/${theirs.id}/comments`, post({ body: `more ${i}`, convo_id: 'bobwork' }))
    assert.equal(r.status, 201)
    assert.equal(r.json.owner_notified, undefined)
  }
  assert.equal(w.calls.length, 0)
  // No session will start a turn for it, so it is never shown as queued.
  assert.equal(w.s.db.prepare('SELECT turn_requested_at FROM items WHERE id=?').get(mine.id).turn_requested_at, null)
  const { crossPersonWake } = await import('../src/contribute-http.js')
  let left = 0
  for (let i = 0; i < 10; i++) if (crossPersonWake(w.s.db, mine.id, `probe:${i}`)) left++
  assert.equal(left, 6)
})

test('across journals: a contributor\'s burst and the owner\'s replies each wake the other box once', async (t) => {
  const a = recordingWaker()
  const b = recordingWaker()
  const w = await world(t, { wakers: { 'a.example': a.waker, 'b.example': b.waker } })
  assert.equal((await w.phones.alice(`/missions/${w.mission.id}/shares`, post({ contact: 'bob@b.example', level: 'contribute' }))).status, 201)
  await w.settle()
  assert.equal((await w.phones.bob(`/items/${mirrorOf(w.b, w.users.bob.id).id}/comments`, post({ action: 'Accept' }))).status, 200)
  await w.settle()
  const box = createAgent(w.b.db, w.users.bob.id, 'box-b')
  upsertConversation(w.b.db, { id: 'bobwork', ownerUserId: w.users.bob.id, title: 'Bob work', agentDeviceId: box.deviceId })
  const bobBox = (p, o = {}) => w.b.http(p, { token: box.token, ...o })
  const copy = (await w.phones.bob('/missions?scope=shared')).json.missions[0]

  // bob files an item from his box; alice's side has it under her number.
  assert.equal((await bobBox('/items', post({ mission: copy.id, kind: 'question', title: 'Which compost?', convo_id: 'bobwork' }))).status, 202)
  await w.settle()
  const owned = w.a.db.prepare('SELECT * FROM items WHERE user_id=? AND mission_id=?').get(w.users.alice.id, w.mission.id)

  // bob's burst of comments on alice's own item, through his copy.
  const hers = (await w.aliceBox('/items', post({ convo_id: 'work', kind: 'question', title: 'Which seeds?' }))).json.item
  await w.settle()
  const hersCopy = (await w.phones.bob('/items?scope=shared')).json.items.find((i) => i.num === hers.num)
  a.calls.length = 0
  for (let i = 0; i < N; i++) assert.equal((await bobBox(`/items/${hersCopy.id}/comments`, post({ body: `c ${i}`, convo_id: 'bobwork' }))).status, 202)
  await w.settle()
  assert.equal(w.a.db.prepare("SELECT COUNT(*) AS n FROM item_comments WHERE item_id=? AND kind='comment'").get(hers.id).n, N)
  assert.equal(personMarkers(w.a, w.users.alice.id, 'work'), N)
  assert.deepEqual(throttledMarkers(w.a, w.users.alice.id, 'work'), oneThenThrottled(N))
  assert.equal(wakesOf(a.calls, 'alice-box'), 1)

  // alice's burst of replies reaches the conversation that filed it.
  b.calls.length = 0
  for (let i = 0; i < N; i++) assert.equal((await w.aliceBox(`/items/${owned.id}/comments`, post({ body: `r ${i}`, convo_id: 'work' }))).status, 201)
  // Each reply is two envelopes (the item's event, then the notice).
  for (let i = 0; i < 3; i++) await w.settle()
  assert.equal(personMarkers(w.b, w.users.bob.id, 'bobwork'), N)
  assert.deepEqual(throttledMarkers(w.b, w.users.bob.id, 'bobwork'), oneThenThrottled(N))
  assert.equal(wakesOf(b.calls, 'box-b'), 1)
})
