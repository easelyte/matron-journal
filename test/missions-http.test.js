import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { append, upsertConversation } from '../src/journal.js'
import { pinDevicePrivate } from '../src/db.js'
import { saveGithubIdentity } from '../src/github-accounts.js'
import { visibleMission } from '../src/missions-http.js'
import { CONVOS_MAX } from '../src/missions.js'
import { addComment } from '../src/items.js'

async function fleet(t) {
  const s = await startTestServer({})
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const pat = await createUser(s.db, 'pat', 'pw')
  const agent = createAgent(s.db, alice.id, 'box-2')
  const patAgent = createAgent(s.db, pat.id, 'pat-box')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agent.deviceId })
  upsertConversation(s.db, { id: 'c2', ownerUserId: alice.id, title: 'C2', agentDeviceId: agent.deviceId })
  upsertConversation(s.db, { id: 'p1', ownerUserId: pat.id, title: 'P1', agentDeviceId: patAgent.deviceId })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  return { s, alice, pat, agent, patAgent, client: login.json.token }
}
const start = (s, token, body, headers = {}) => s.http('/missions', { method: 'POST', token, body: { title: 'Missions', body: 'goal', convo_id: 'c1', ...body }, headers })
const post = (s, token, body, headers = {}) => s.http('/milestones', { method: 'POST', token, body: { convo_id: 'c1', kind: 'progress', title: 'step', ...body }, headers })
const item = (s, token, body) => s.http('/items', { method: 'POST', token, body: { kind: 'question', title: 'Q?', convo_id: 'c1', ...body } })

test('client mission and milestone zones reach only the owner agent', async (t) => {
  const { s, agent, client } = await fleet(t)
  const box = await makeWsClient(s.base, { token: agent.token, cursor: null })
  const phone = await makeWsClient(s.base, { token: client, cursor: null })
  t.after(() => { box.close(); phone.close() })
  for (const ws of [box, phone]) await ws.waitFor((f) => f.op === 'hello_ok')
  for (const [type, write, tz] of [['mission', start, 'Asia/Tokyo'], ['milestone', post, 'UTC']]) {
    const r = await write(s, client, {}, { 'X-Matron-Time-Zone': tz })
    assert.equal(r.status, 201)
    const marker = await box.waitFor((f) => f.kind === 'journal' && f.type === type)
    const copy = await phone.waitFor((f) => f.kind === 'journal' && f.seq === marker.seq)
    assert.equal(marker.sent_tz, tz)
    assert.equal(s.db.prepare('SELECT sent_tz FROM events WHERE seq=?').get(marker.seq).sent_tz, tz)
    assert.ok(!JSON.stringify([copy, marker.payload, r.json]).includes('sent_tz'))
  }
})

test('POST /missions: 201 with the next shared number, marker on the convo, existing on a second start, idempotent replay, 400/404 on junk', async (t) => {
  const { s, agent, client } = await fleet(t)
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const it = await item(s, agent.token, {})
  assert.equal(it.json.item.num, 1)
  const r = await start(s, agent.token, {}, { 'idempotency-key': 'k1' })
  assert.equal(r.status, 201); assert.equal(r.json.mission.num, 2); assert.equal(r.json.mission.state, 'open'); assert.equal(r.json.existing, undefined)
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission')
  assert.equal(marker.convo_id, 'c1'); assert.equal(marker.payload.action, 'created'); assert.equal(marker.payload.num, 2); assert.equal(marker.payload.by, 'agent')
  ws.close()
  const replay = await start(s, agent.token, {}, { 'idempotency-key': 'k1' })
  assert.equal(replay.status, 200); assert.equal(replay.json.mission.id, r.json.mission.id)
  const second = await start(s, agent.token, { title: 'Other' })
  assert.equal(second.status, 200); assert.equal(second.json.existing, true); assert.equal(second.json.mission.title, 'Missions')
  assert.equal((await s.http('/items/it_x', { token: agent.token })).status, 404)
  const moved = await s.http(`/items/${it.json.item.id}`, { token: agent.token })
  assert.equal(moved.json.item.mission_id, r.json.mission.id); assert.equal(moved.json.item.mission_num, 2)
  assert.equal((await start(s, agent.token, { title: '' })).status, 400)
  assert.equal((await start(s, agent.token, { title: 'x'.repeat(201) })).status, 400)
  assert.equal((await start(s, agent.token, { convo_id: 'p1' })).status, 404)
  assert.equal((await start(s, agent.token, { convo_id: 'nope' })).status, 404)
  assert.equal((await s.http('/missions', { method: 'POST', body: { title: 'x', convo_id: 'c1' } })).status, 401)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='mission'").get().n, 1)
})

test('POST /milestones: 409 no_mission writes nothing; 201 with marker seq as anchor; replay 200; GET /milestones newest first; 409 on a closed mission', async (t) => {
  const { s, agent, client } = await fleet(t)
  const none = await post(s, agent.token, {})
  assert.equal(none.status, 409); assert.equal(none.json.blocked_by, 'no_mission')
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM milestones').get().n, 0)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='milestone'").get().n, 0)
  const m = (await start(s, agent.token, {})).json.mission
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const r = await post(s, agent.token, { kind: 'user_input', title: 'Alice asked', body: 'b' }, { 'idempotency-key': 'm1' })
  assert.equal(r.status, 201); assert.equal(r.json.milestone.num, 3, 'mission #1, its own project #2'); assert.equal(r.json.mission.id, m.id)
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'milestone')
  assert.equal(marker.seq, r.json.milestone.seq); assert.equal(marker.payload.milestone_id, r.json.milestone.id)
  assert.equal(marker.payload.mission_num, m.num); assert.equal(marker.payload.kind, 'user_input'); assert.equal(marker.payload.by, 'agent')
  ws.close()
  assert.equal((await post(s, agent.token, { kind: 'user_input', title: 'Alice asked' }, { 'idempotency-key': 'm1' })).status, 200)
  const r2 = await post(s, agent.token, { title: 'later' })
  assert.equal(r2.status, 201)
  const list = await s.http('/milestones?convo=c1', { token: client })
  assert.deepEqual(list.json.milestones.map((l) => l.title), ['later', 'Alice asked'])
  assert.equal((await post(s, agent.token, { kind: 'nope' })).status, 400)
  assert.equal((await post(s, agent.token, { title: '' })).status, 400)
  assert.equal((await post(s, agent.token, { convo_id: 'p1' })).status, 404)
  const detail = await s.http(`/missions/${m.num}`, { token: client })
  assert.equal(detail.json.mission.milestones, 2); assert.equal(detail.json.mission.last_milestone.title, 'later')
  assert.equal(detail.json.milestones[0].title, 'later')
  const closed = await s.http(`/missions/${m.id}/close`, { method: 'POST', token: agent.token, body: { summary: 'done' } })
  assert.equal(closed.status, 200)
  const after = await post(s, agent.token, { title: 'too late' })
  assert.equal(after.status, 409); assert.equal(after.json.blocked_by, 'closed')
})

test('close: agent blocked by user items then agent items (409 with the list); user close records closed_over_open_items and the marker carries open_item_nums', async (t) => {
  const { s, agent, client } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const q = (await item(s, agent.token, {})).json.item
  const tk = (await item(s, agent.token, { kind: 'task', title: 'T' })).json.item
  const close = (token, summary = 's') => s.http(`/missions/${m.id}/close`, { method: 'POST', token, body: { summary } })
  let r = await close(agent.token)
  assert.equal(r.status, 409); assert.equal(r.json.blocked_by, 'user_items'); assert.deepEqual(r.json.items, [{ num: q.num, title: 'Q?' }])
  await s.http(`/items/${q.id}/close`, { method: 'POST', token: client, body: { resolution: 'answered' } })
  r = await close(agent.token)
  assert.equal(r.status, 409); assert.equal(r.json.blocked_by, 'agent_items'); assert.deepEqual(r.json.items, [{ num: tk.num, title: 'T' }])
  assert.equal((await close(agent.token, '')).status, 400)
  const ws = await makeWsClient(s.base, { token: agent.token, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  r = await close(client, 'forced')
  assert.equal(r.status, 200); assert.equal(r.json.mission.closed_by, 'user'); assert.equal(r.json.mission.closed_over_open_items, 1)
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.action === 'closed')
  assert.deepEqual(marker.payload.open_item_nums, [tk.num]); assert.equal(marker.payload.by, 'user')
  ws.close()
  assert.equal((await close(client)).status, 409)
  assert.equal((await s.http(`/missions/${m.id}`, { method: 'PATCH', token: agent.token, body: { title: 'x' } })).status, 409)
  assert.equal((await s.http(`/items/${tk.id}`, { token: client })).json.item.state, 'open')
})

test('close: a hidden open item on a private-owned conversation still blocks the close, but is absent from an ordinary agent\'s 409 items list', async (t) => {
  const { s, alice, agent } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret3', ownerUserId: alice.id, title: 'S3', agentDeviceId: priv.deviceId })
  const m = (await start(s, agent.token, {})).json.mission
  const joined = await s.http(`/missions/${m.id}/join`, { method: 'POST', token: priv.token, body: { convo_id: 'secret3' } })
  assert.equal(joined.status, 200)
  const hidden = (await s.http('/items', { method: 'POST', token: priv.token, body: { kind: 'task', title: 'Hidden task', convo_id: 'secret3' } })).json.item
  assert.equal(hidden.mission_id, m.id)
  const close = (token) => s.http(`/missions/${m.id}/close`, { method: 'POST', token, body: { summary: 's' } })
  // Ordinary agent: still blocked (the hidden item exists and is open), but
  // the 409 names nothing it can't see.
  const asOrdinary = await close(agent.token)
  assert.equal(asOrdinary.status, 409); assert.equal(asOrdinary.json.blocked_by, 'agent_items'); assert.deepEqual(asOrdinary.json.items, [])
  // The private device itself is unfiltered and sees the real item.
  const asPrivate = await close(priv.token)
  assert.equal(asPrivate.status, 409); assert.equal(asPrivate.json.blocked_by, 'agent_items')
  assert.deepEqual(asPrivate.json.items, [{ num: hidden.num, title: 'Hidden task' }])
})

test('join: attaches c2 and repoints its items; a conversation on another mission joins it (200, was 409); PATCH updates and emits the marker on the origin', async (t) => {
  const { s, agent, client } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const it2 = (await item(s, agent.token, { convo_id: 'c2', kind: 'task', title: 'T2' })).json.item
  const j = await s.http(`/missions/${m.num}/join`, { method: 'POST', token: agent.token, body: { convo_id: 'c2' } })
  assert.equal(j.status, 200); assert.equal(j.json.mission.conversations, 2)
  assert.equal((await s.http(`/items/${it2.id}`, { token: client })).json.item.mission_id, m.id)
  const other = await s.http('/missions', { method: 'POST', token: agent.token, body: { title: 'B', convo_id: 'c2' } })
  assert.equal(other.status, 200); assert.equal(other.json.existing, true); assert.equal(other.json.mission.id, m.id)
  upsertConversation(s.db, { id: 'c3', ownerUserId: 1, title: 'C3', agentDeviceId: agent.deviceId })
  const b = (await s.http('/missions', { method: 'POST', token: agent.token, body: { title: 'B', convo_id: 'c3' } })).json.mission
  const moved = await s.http(`/missions/${b.id}/join`, { method: 'POST', token: agent.token, body: { convo_id: 'c2' } })
  assert.equal(moved.status, 200); assert.equal(moved.json.mission.id, b.id)
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const p = await s.http(`/missions/${m.id}`, { method: 'PATCH', token: agent.token, body: { title: 'Renamed' } })
  assert.equal(p.status, 200); assert.equal(p.json.mission.title, 'Renamed')
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.action === 'updated')
  assert.equal(marker.convo_id, 'c1'); assert.equal(marker.payload.title, 'Renamed')
  ws.close()
  assert.equal((await s.http(`/missions/${m.id}`, { method: 'PATCH', token: agent.token, body: {} })).status, 400)
})

test('GET /missions: counts and sort; state filter; PATCH /items/:id {mission} moves and detaches', async (t) => {
  const { s, agent, client } = await fleet(t)
  const a = (await start(s, agent.token, {})).json.mission
  const b = (await start(s, agent.token, { title: 'B', convo_id: 'c2' })).json.mission
  const it = (await item(s, agent.token, {})).json.item
  await post(s, agent.token, { convo_id: 'c2', title: 'b1' })
  const list = await s.http('/missions', { token: client })
  assert.deepEqual(list.json.missions.map((m) => m.id), [b.id, a.id])
  assert.equal(list.json.missions[1].needs_you, 1); assert.equal(list.json.missions[1].open_items, 1)
  assert.equal(list.json.missions[0].last_milestone.title, 'b1')
  const mv = await s.http(`/items/${it.id}`, { method: 'PATCH', token: agent.token, body: { mission: `#${b.num}` } })
  assert.equal(mv.status, 200); assert.equal(mv.json.item.mission_id, b.id); assert.equal(mv.json.item.mission_num, b.num)
  const det = await s.http(`/items/${it.id}`, { method: 'PATCH', token: agent.token, body: { mission: null } })
  assert.equal(det.json.item.mission_id, null)
  assert.equal((await s.http(`/items/${it.id}`, { method: 'PATCH', token: agent.token, body: { mission: '#999' } })).status, 404)
  await s.http(`/missions/${b.id}/close`, { method: 'POST', token: client, body: { summary: 'x' } })
  assert.equal((await s.http('/missions?state=open', { token: client })).json.missions.length, 1)
  assert.equal((await s.http('/missions?state=closed', { token: client })).json.missions.length, 1)
  assert.equal((await s.http('/missions?state=bogus', { token: client })).status, 400)
})

test('privacy sieve: an ordinary agent cannot see a mission born in a private convo, nor its milestones through another mission', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  // A second private-owned convo, deliberately never given its own mission,
  // so joining it to 'pub' below is a plain first join, not a move off 'm'.
  upsertConversation(s.db, { id: 'secret2', ownerUserId: alice.id, title: 'S2', agentDeviceId: priv.deviceId })
  const m = (await s.http('/missions', { method: 'POST', token: priv.token, body: { title: 'Hidden', convo_id: 'secret' } })).json.mission
  assert.equal((await s.http('/missions', { token: agent.token })).json.missions.length, 0)
  assert.equal((await s.http(`/missions/${m.id}`, { token: agent.token })).status, 404)
  assert.equal((await s.http('/missions', { token: client })).json.missions.length, 1)
  assert.equal((await s.http('/missions', { token: priv.token })).json.missions.length, 1)
  // an ordinary agent cannot start a mission in a private convo or post milestones there
  assert.equal((await start(s, agent.token, { convo_id: 'secret' })).status, 404)
  assert.equal((await post(s, agent.token, { convo_id: 'secret' })).status, 404)
  // Critical 3: a mission invisible to GET /missions/:id must not be reachable
  // as a PATCH /items/:id {mission} target either — same 404, no existence oracle.
  const pubItem = (await item(s, agent.token, {})).json.item
  assert.equal((await s.http(`/items/${pubItem.id}`, { method: 'PATCH', token: agent.token, body: { mission: m.id } })).status, 404)
  assert.equal((await s.http(`/items/${pubItem.id}`, { method: 'PATCH', token: agent.token, body: { mission: `#${m.num}` } })).status, 404)
  assert.equal((await s.http(`/items/${pubItem.id}`, { token: agent.token })).json.item.mission_id, null)
  // a public mission that a private convo joined: the private convo's milestones are filtered for the ordinary agent
  const pub = (await start(s, agent.token, {})).json.mission
  const firstJoin = await s.http(`/missions/${pub.id}/join`, { method: 'POST', token: priv.token, body: { convo_id: 'secret2' } })
  assert.equal(firstJoin.status, 200)
  // A repeat join of the same mission (secret2 is already attached to pub) is a no-op: 200, not 409.
  assert.equal((await s.http(`/missions/${pub.id}/join`, { method: 'POST', token: priv.token, body: { convo_id: 'secret2' } })).status, 200)
  // Important #5 / Critical 1: post a milestone from the private convo, then
  // read pub both as the ordinary agent (sieved) and as the client
  // (unsieved) — the milestone, the counts AND last_milestone must all agree
  // with the (sieved) arrays, not just the arrays on their own.
  const hiddenMilestone = await post(s, priv.token, { convo_id: 'secret2', title: 'private step' })
  assert.equal(hiddenMilestone.status, 201)
  const detailAsAgent = await s.http(`/missions/${pub.id}`, { token: agent.token })
  assert.equal(detailAsAgent.status, 200)
  assert.equal(detailAsAgent.json.milestones.length, 0)
  assert.equal(detailAsAgent.json.mission.milestones, 0)
  assert.equal(detailAsAgent.json.mission.last_milestone, null)
  assert.equal(detailAsAgent.json.mission.conversations, 1)
  assert.equal(detailAsAgent.json.conversations.length, 1)
  const listAsAgent = (await s.http('/missions', { token: agent.token })).json.missions.find((x) => x.id === pub.id)
  assert.equal(listAsAgent.milestones, 0); assert.equal(listAsAgent.last_milestone, null); assert.equal(listAsAgent.conversations, 1)
  const detailAsClient = await s.http(`/missions/${pub.id}`, { token: client })
  assert.equal(detailAsClient.json.milestones.length, 1)
  assert.equal(detailAsClient.json.mission.milestones, 1)
  assert.equal(detailAsClient.json.mission.last_milestone.title, 'private step')
  assert.equal(detailAsClient.json.mission.conversations, 2)
})

test('forged publish of mission/milestone types is rejected; oversized bodies 400 with nothing written', async (t) => {
  const { s, agent } = await fleet(t)
  const ws = await makeWsClient(s.base, { token: agent.token, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  ws.send({ op: 'publish', convo_id: 'c1', type: 'milestone', payload: { num: 1 } })
  const badMilestone = await ws.waitFor((f) => f.op === 'error' || f.error)
  assert.match(JSON.stringify(badMilestone), /bad_request/)
  const before = ws.frames.length
  ws.send({ op: 'publish', convo_id: 'c1', type: 'mission', payload: { action: 'created' } })
  const badMission = await new Promise((resolve, reject) => {
    const t0 = Date.now()
    const iv = setInterval(() => {
      const hit = ws.frames.slice(before).find((f) => f.op === 'error' || f.error)
      if (hit) { clearInterval(iv); resolve(hit) }
      else if (Date.now() - t0 > 2000) { clearInterval(iv); reject(new Error('waitFor timeout')) }
    }, 10)
  })
  assert.match(JSON.stringify(badMission), /bad_request/)
  ws.close()
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type IN ('milestone','mission')").get().n, 0)
  // Well under readBody's 1 MB / 413 cap — this is deterministically a
  // validation 400 (BODY_MAX), not a transport-size 413.
  const big = await s.http('/missions', { method: 'POST', token: agent.token, body: { title: 'x', body: 'y'.repeat(40000), convo_id: 'c1' } })
  assert.equal(big.status, 400)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM missions').get().n, 0)
})

// Task 7 re-review, extra 1: writableConvo confirms the conversation exists
// right before createMilestone's own transaction re-reads it — a genuine
// TOCTOU window if the row vanishes in between. Simulated deterministically
// (no real concurrency needed): intercept db.prepare so the FIRST call to
// createMilestone's own "does this convo exist" query deletes the row a
// moment before it runs, reproducing the exact race the code comments
// already describe for create/join without needing two overlapping requests.
test('POST /milestones: convo deleted between the write-gate and the write (TOCTOU) maps no_convo to 404, never the generic 500', async (t) => {
  const { s, agent } = await fleet(t)
  const realPrepare = s.db.prepare.bind(s.db)
  let armed = true
  s.db.prepare = (sql) => {
    if (armed && sql === 'SELECT mission_id FROM conversations WHERE id=? AND owner_user_id=?') {
      armed = false
      realPrepare('DELETE FROM conversations WHERE id=?').run('c1')
    }
    return realPrepare(sql)
  }
  let r
  try { r = await post(s, agent.token, {}) } finally { s.db.prepare = realPrepare }
  assert.equal(r.status, 404)
  assert.deepEqual(r.json, { error: 'not_found' })
})

// Task 7 re-review, extra 2: visibleMission must hand back a row already
// sieved for the caller — not just an id safe to reuse — so a future
// consumer that serialises it directly (unlike today's two, which only read
// .id) can never leak an ordinary agent's counts/last_milestone assembled
// from a private-owned conversation it isn't allowed to see. Same fixture
// shape as the "privacy sieve" test above (a public mission joined by a
// private-owned conversation that then posts a milestone), but calls
// visibleMission directly to pin the guarantee at its own source, not only
// as observed through GET /missions/:id's separate missionDetail re-fetch.
test('visibleMission returns sieved counts/last_milestone for an ordinary agent, not the raw row', async (t) => {
  const { s, alice, agent } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret2', ownerUserId: alice.id, title: 'S2', agentDeviceId: priv.deviceId })
  const pub = (await start(s, agent.token, {})).json.mission
  assert.equal((await s.http(`/missions/${pub.id}/join`, { method: 'POST', token: priv.token, body: { convo_id: 'secret2' } })).status, 200)
  assert.equal((await post(s, priv.token, { convo_id: 'secret2', title: 'private step' })).status, 201)
  const seenByOrdinaryAgent = visibleMission(s.db, { kind: 'agent', userId: alice.id, deviceId: agent.deviceId }, pub.id)
  assert.equal(seenByOrdinaryAgent.milestones, 0)
  assert.equal(seenByOrdinaryAgent.last_milestone, null)
  assert.equal(seenByOrdinaryAgent.conversations, 1)
  const seenByPrivateAgent = visibleMission(s.db, { kind: 'agent', userId: alice.id, deviceId: priv.deviceId }, pub.id)
  assert.equal(seenByPrivateAgent.milestones, 1)
  assert.equal(seenByPrivateAgent.last_milestone.title, 'private step')
})

// ---------------------------------------------------------------------------
// Final review, C1: the origin sieve lives in getMission now, so the two
// routes that target a CONVERSATION rather than an already-visible mission
// (POST /missions, POST /milestones) can no longer hand an ordinary agent a
// hidden mission's row — or write into it. Mirrors the "privacy sieve"
// fixture above: the user joins a public conversation to a private-origin
// mission, then that conversation's ordinary agent calls both routes.
// ---------------------------------------------------------------------------
test('privacy sieve: a public convo joined to a private-origin mission is not an oracle — POST /missions 404s and POST /milestones 409s with nothing written', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  const hidden = (await s.http('/missions', { method: 'POST', token: priv.token, body: { title: 'Hidden', body: 'secret goal', convo_id: 'secret' } })).json.mission
  // Only the user can do this: they can see both sides.
  assert.equal((await s.http(`/missions/${hidden.id}/join`, { method: 'POST', token: client, body: { convo_id: 'c1' } })).status, 200)
  // c1's own ordinary agent: the mission is still invisible on every route.
  assert.equal((await s.http(`/missions/${hidden.id}`, { token: agent.token })).status, 404)
  const existing = await start(s, agent.token, {})
  assert.equal(existing.status, 404)
  assert.deepEqual(existing.json, { error: 'not_found' })
  const ms = await post(s, agent.token, {})
  assert.equal(ms.status, 409); assert.equal(ms.json.blocked_by, 'no_mission')
  assert.equal(ms.json.mission, undefined)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM milestones').get().n, 0)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='milestone'").get().n, 0)
  // The client is unfiltered: same conversation, same route, 201.
  const byUser = await post(s, client, {})
  assert.equal(byUser.status, 201); assert.equal(byUser.json.mission.id, hidden.id)
  assert.equal((await s.http('/missions', { token: agent.token })).json.missions.length, 0)
})

// ---------------------------------------------------------------------------
// Fix round 2, Critical: the marker events themselves. C1 closed the ROUTES,
// but the user — who legitimately sees both sides — can still join a PUBLIC
// conversation to a private-origin mission and post a milestone there. Those
// markers land in that public conversation, and ws.js replays events verbatim
// (no per-type payload sieve), so an ordinary agent used to read the private
// mission's TITLE out of its own replay while GET /missions/:id 404'd. The
// title is now dropped at write time; the marker itself still lands.
// ---------------------------------------------------------------------------
test("privacy sieve: markers written across the boundary carry numbers only — an ordinary agent's replay never sees the private mission's title", async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  const TITLE = 'SECRET-MISSION-TITLE'
  const hidden = (await s.http('/missions', { method: 'POST', token: priv.token, body: { title: TITLE, body: 'secret goal', convo_id: 'secret' } })).json.mission
  // Exactly the state the C1 fixture builds: only the user can join the
  // public conversation to it, and only the user can post the milestone.
  assert.equal((await s.http(`/missions/${hidden.id}/join`, { method: 'POST', token: client, body: { convo_id: 'c1' } })).status, 200)
  const ms = await post(s, client, { title: 'a public step', body: 'own content' })
  assert.equal(ms.status, 201)
  // The mission is still invisible to c1's own ordinary agent on every route.
  assert.equal((await s.http(`/missions/${hidden.id}`, { token: agent.token })).status, 404)

  // The agent replays c1 from the beginning (cursor 0 = full replay) — the
  // leak's actual path.
  const ws = await makeWsClient(s.base, { token: agent.token, cursor: 0 })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const milestoneFrame = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'milestone')
  const joinFrame = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission')
  for (const f of ws.journal()) {
    assert.equal(f.convo_id, 'c1')  // the origin conversation never replays to it at all
    assert.equal(JSON.stringify(f.payload).includes(TITLE), false, `${f.type} marker leaked the title`)
  }
  // The events still LAND, carrying every number: suppressing them would
  // leave the user's own timeline with a hole.
  assert.equal(joinFrame.payload.action, 'joined')
  assert.equal(joinFrame.payload.num, hidden.num)
  assert.equal(joinFrame.payload.mission_id, hidden.id)
  assert.equal(joinFrame.payload.by, 'user')
  assert.equal('title' in joinFrame.payload, false)
  assert.equal(milestoneFrame.payload.mission_num, hidden.num)
  assert.equal('mission_title' in milestoneFrame.payload, false)
  // The milestone's OWN fields are that conversation's content and stay.
  assert.equal(milestoneFrame.payload.title, 'a public step')
  assert.equal(milestoneFrame.payload.body, 'own content')
  assert.equal(milestoneFrame.seq, ms.json.milestone.seq)
  ws.close()

  // Same over the HTTP read of the same conversation, and in the STORED rows
  // (the drop is at write time, so history cannot be replayed any other way).
  const read = await s.http('/convo/c1/messages?limit=50', { token: agent.token })
  assert.equal(JSON.stringify(read.json.events).includes(TITLE), false)
  const stored = s.db.prepare("SELECT payload FROM events WHERE convo_id='c1' AND type IN ('mission','milestone')").all()
  assert.equal(stored.length, 2)
  for (const row of stored) assert.equal(row.payload.includes(TITLE), false)
  // The conversation-preview snippet is not a back door either.
  assert.equal(s.db.prepare("SELECT snippet FROM conversations WHERE id='c1'").get().snippet.includes(TITLE), false)

  // The user's own replay of the ORIGIN conversation still names it: nothing
  // crossed the boundary there, and the client is unfiltered.
  const userWs = await makeWsClient(s.base, { token: client, cursor: 0 })
  await userWs.waitFor((f) => f.op === 'hello_ok')
  const created = await userWs.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.convo_id === 'secret')
  assert.equal(created.payload.action, 'created')
  assert.equal(created.payload.title, TITLE)
  // …and the user sees the title-less markers on c1, exactly as stored.
  const userJoin = await userWs.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.convo_id === 'c1')
  assert.equal('title' in userJoin.payload, false)
  userWs.close()
  // A private agent still reads the mission itself in full — the sieve, not
  // the marker, is what decides that.
  assert.equal((await s.http(`/missions/${hidden.id}`, { token: priv.token })).json.mission.title, TITLE)
})

// A marker written into ANOTHER private-owned conversation has not crossed
// anything: the title travels, or a private agent's own timeline would be
// needlessly degraded.
test('privacy sieve: a private-origin mission joined to a second PRIVATE conversation keeps its title in the marker', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  upsertConversation(s.db, { id: 'secret2', ownerUserId: alice.id, title: 'S2', agentDeviceId: priv.deviceId })
  const TITLE = 'SECRET-MISSION-TITLE'
  const hidden = (await s.http('/missions', { method: 'POST', token: priv.token, body: { title: TITLE, convo_id: 'secret' } })).json.mission
  assert.equal((await s.http(`/missions/${hidden.id}/join`, { method: 'POST', token: priv.token, body: { convo_id: 'secret2' } })).status, 200)
  assert.equal((await s.http('/milestones', { method: 'POST', token: priv.token, body: { convo_id: 'secret2', kind: 'progress', title: 'step' } })).status, 201)
  const payloads = s.db.prepare("SELECT payload FROM events WHERE convo_id='secret2' AND type IN ('mission','milestone')").all().map((r) => JSON.parse(r.payload))
  assert.equal(payloads.length, 2)
  assert.equal(payloads.find((p) => p.action === 'joined').title, TITLE)
  assert.equal(payloads.find((p) => p.mission_num !== undefined && p.milestone_id).mission_title, TITLE)
  // The ordinary agent cannot replay either conversation in the first place.
  const ws = await makeWsClient(s.base, { token: agent.token, cursor: 0 })
  await ws.waitFor((f) => f.op === 'hello_ok')
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(ws.journal().filter((f) => f.convo_id.startsWith('secret')), [])
  ws.close()
})

// Final review, minor: GET /missions/:id used to answer 200 with a `null`
// body if the mission vanished between visibleMission and missionDetail's own
// re-fetch. Forced deterministically (the db.prepare interception pattern
// above): delete the row just before the SECOND resolve of the same query.
test('GET /missions/:id: a mission that vanishes between the visibility gate and the detail read is 404, never 200 null', async (t) => {
  const { s, agent } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const realPrepare = s.db.prepare.bind(s.db)
  let seen = 0
  s.db.prepare = (sql) => {
    if (sql.startsWith('SELECT m.*,') && sql.includes('WHERE m.id=?')) {
      seen++
      if (seen === 2) realPrepare('DELETE FROM missions WHERE id=?').run(m.id)
    }
    return realPrepare(sql)
  }
  let r
  try { r = await s.http(`/missions/${m.id}`, { token: agent.token }) } finally { s.db.prepare = realPrepare }
  assert.equal(r.status, 404)
  assert.deepEqual(r.json, { error: 'not_found' })
})

// Final review, I4(a): GET /milestones?convo= is a per-conversation read and
// carries the same ownership + privacy gate as every other conversation read.
test('GET /milestones?convo=: 400 without a convo; 404 for unknown, another user\'s, and (for an ordinary agent) a private-owned one; the owner sees the list', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  await s.http('/missions', { method: 'POST', token: priv.token, body: { title: 'Hidden', convo_id: 'secret' } })
  assert.equal((await s.http('/milestones', { method: 'POST', token: priv.token, body: { convo_id: 'secret', kind: 'progress', title: 'private step' } })).status, 201)
  await start(s, agent.token, {})
  assert.equal((await post(s, agent.token, { title: 'public step' })).status, 201)

  assert.equal((await s.http('/milestones', { token: agent.token })).status, 400)
  assert.equal((await s.http('/milestones?convo=', { token: agent.token })).status, 400)
  assert.equal((await s.http('/milestones?convo=nope', { token: agent.token })).status, 404)
  assert.equal((await s.http('/milestones?convo=p1', { token: agent.token })).status, 404)
  assert.equal((await s.http('/milestones?convo=p1', { token: client })).status, 404)
  assert.equal((await s.http('/milestones?convo=secret', { token: agent.token })).status, 404)
  const asOwner = await s.http('/milestones?convo=secret', { token: client })
  assert.equal(asOwner.status, 200)
  assert.deepEqual(asOwner.json.milestones.map((l) => l.title), ['private step'])
  const asPrivateAgent = await s.http('/milestones?convo=secret', { token: priv.token })
  assert.deepEqual(asPrivateAgent.json.milestones.map((l) => l.title), ['private step'])
  assert.deepEqual((await s.http('/milestones?convo=c1', { token: agent.token })).json.milestones.map((l) => l.title), ['public step'])
})

// Final review, I4(b): the 200-conversation cap is a real 400, and seeding
// the conversations straight into SQL keeps it a millisecond test.
test('POST /missions/:id/join: 400 once the mission already holds CONVOS_MAX top-level conversations; sub-chats never count', async (t) => {
  const { s, agent } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const userId = s.db.prepare('SELECT owner_user_id FROM conversations WHERE id=?').get('c1').owner_user_id
  const conv = s.db.prepare("INSERT INTO conversations(id, owner_user_id, title, session_state, mission_id, created_at) VALUES(?,?,'pad','running',?,0)")
  const link = s.db.prepare("INSERT INTO mission_conversations(mission_id, convo_id, user_id, how, joined_at) VALUES(?,?,?,'joined',0)")
  for (let i = 0; i < CONVOS_MAX - 1; i++) { conv.run(`pad${i}`, userId, m.id); link.run(m.id, `pad${i}`, userId) }
  const joinC = (id) => s.http(`/missions/${m.id}/join`, { method: 'POST', token: agent.token, body: { convo_id: id } })
  const full = await joinC('c2')
  assert.equal(full.status, 400)
  assert.deepEqual(full.json, { error: 'bad_request' })
  assert.equal(s.db.prepare('SELECT mission_id FROM conversations WHERE id=?').get('c2').mission_id, null)
  upsertConversation(s.db, { id: 'kid', ownerUserId: userId, title: 'k', agentDeviceId: agent.deviceId, parentConvoId: 'c2' })
  assert.equal((await joinC('kid')).status, 200, 'a sub-chat is never counted')
  // One slot back (an ended link) and the same call succeeds — the cap is the only reason.
  s.db.prepare("UPDATE mission_conversations SET ended_at=1 WHERE convo_id='pad0'").run()
  assert.equal((await joinC('c2')).status, 200)
})

// Final review, I4(c): the 502 path over real HTTP. The anchor marker is
// appended INSIDE createMilestone's transaction, so a failing append must
// leave no milestone row AND no marker event — not just a 502 status.
test('POST /milestones: a failing marker append is 502 marker_append_failed with no milestone row and no marker event', async (t) => {
  const { s, agent } = await fleet(t)
  await start(s, agent.token, {})
  const realPrepare = s.db.prepare.bind(s.db)
  const EVENT_INSERT = 'INSERT INTO events(user_id, seq, convo_id, ts, sender, type, payload, blob_ref, idem_key, sent_tz) VALUES(?,?,?,?,?,?,?,?,?,?)'
  s.db.prepare = (sql) => (sql === EVENT_INSERT
    ? { run: () => { throw new Error('disk on fire') } }
    : realPrepare(sql))
  let r
  try { r = await post(s, agent.token, { title: 'never lands' }) } finally { s.db.prepare = realPrepare }
  assert.equal(r.status, 502)
  assert.deepEqual(r.json, { error: 'marker_append_failed' })
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM milestones').get().n, 0)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='milestone'").get().n, 0)
  // The next attempt, with the disk back, still works (nothing was wedged).
  assert.equal((await post(s, agent.token, { title: 'lands' })).status, 201)
})

// Final review minor: the fields and the mission move are ONE write. Over
// real HTTP that has to show as one marker and one `updated_at` — the two
// old statements stamped the row twice and could have half-applied.
test('PATCH /items/:id {title, mission}: both land in one write, one updated_at, one `updated` marker', async (t) => {
  const { s, agent } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const it = (await item(s, agent.token, { convo_id: 'c2' })).json.item
  assert.equal(it.mission_id, null)
  const before = s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='item'").get().n
  const r = await s.http(`/items/${it.id}`, { method: 'PATCH', token: agent.token, body: { title: 'Renamed', mission: `#${m.num}` } })
  assert.equal(r.status, 200)
  assert.equal(r.json.item.title, 'Renamed')
  assert.equal(r.json.item.mission_id, m.id)
  assert.equal(r.json.item.mission_num, m.num)
  const row = s.db.prepare('SELECT title, mission_id, updated_at FROM items WHERE id=?').get(it.id)
  assert.equal(row.title, 'Renamed'); assert.equal(row.mission_id, m.id)
  assert.equal(row.updated_at, r.json.item.updated_at)
  const markers = s.db.prepare("SELECT payload FROM events WHERE type='item' ORDER BY seq").all().slice(before)
  assert.equal(markers.length, 1)
  assert.equal(JSON.parse(markers[0].payload).action, 'updated')
  // An unknown or invisible mission is 404 and changes NOTHING, title included.
  const bad = await s.http(`/items/${it.id}`, { method: 'PATCH', token: agent.token, body: { title: 'Nope', mission: '#4242' } })
  assert.equal(bad.status, 404)
  assert.equal(s.db.prepare('SELECT title FROM items WHERE id=?').get(it.id).title, 'Renamed')
})

// Final review, I2 (accepted exception): three values let a filtered caller
// learn that hidden rows EXIST without ever naming them —
// `closed_over_open_items`, the close marker's `open_item_nums`, and
// `mission_num` on an item whose mission the caller cannot read. The ruling
// is that number-only exposure is allowed and documented (docs/protocol.md,
// "Accepted exception — numbers, never words"); this test pins BOTH halves,
// so neither the numbers nor the silence around them can drift.
test('accepted exception: hidden items are counted in closed_over_open_items and named by number in the close marker — never by title', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret2', ownerUserId: alice.id, title: 'S2', agentDeviceId: priv.deviceId })
  const pub = (await start(s, agent.token, {})).json.mission
  assert.equal((await s.http(`/missions/${pub.id}/join`, { method: 'POST', token: priv.token, body: { convo_id: 'secret2' } })).status, 200)
  const hiddenItem = (await s.http('/items', { method: 'POST', token: priv.token, body: { kind: 'task', title: 'SECRET-TITLE', convo_id: 'secret2' } })).json.item
  assert.equal(hiddenItem.mission_id, pub.id)

  // The hidden item BLOCKS the ordinary agent's close (it is open, whether
  // or not this caller may see it) but is never named in the 409.
  const blocked = await s.http(`/missions/${pub.id}/close`, { method: 'POST', token: agent.token, body: { summary: 'done' } })
  assert.equal(blocked.status, 409); assert.equal(blocked.json.blocked_by, 'agent_items')
  assert.deepEqual(blocked.json.items, [])
  assert.ok(!JSON.stringify(blocked.json).includes('SECRET-TITLE'))

  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const closed = await s.http(`/missions/${pub.id}/close`, { method: 'POST', token: client, body: { summary: 'closing over it' } })
  assert.equal(closed.status, 200)
  assert.equal(closed.json.mission.closed_over_open_items, 1)
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload?.action === 'closed')
  ws.close()
  assert.deepEqual(marker.payload.open_item_nums, [hiddenItem.num])
  assert.ok(!JSON.stringify(marker.payload).includes('SECRET-TITLE'))

  // The ordinary agent reads the closed mission: the raw count crosses the
  // sieve, every WORD stays behind it.
  const asAgent = await s.http(`/missions/${pub.id}`, { token: agent.token })
  assert.equal(asAgent.status, 200)
  assert.equal(asAgent.json.mission.closed_over_open_items, 1)
  assert.equal(asAgent.json.mission.open_items, 0)
  assert.deepEqual(asAgent.json.items, [])
  assert.ok(!JSON.stringify(asAgent.json).includes('SECRET-TITLE'))
})

test('accepted exception: an item the caller CAN see carries mission_num for a mission it cannot — the number only, and the mission itself still 404s', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  const hidden = (await s.http('/missions', { method: 'POST', token: priv.token, body: { title: 'SECRET-TITLE', convo_id: 'secret' } })).json.mission
  const pubItem = (await item(s, agent.token, {})).json.item
  // Only the user can perform this move — the agent's own PATCH 404s (C1/Critical 3).
  assert.equal((await s.http(`/items/${pubItem.id}`, { method: 'PATCH', token: agent.token, body: { mission: hidden.id } })).status, 404)
  assert.equal((await s.http(`/items/${pubItem.id}`, { method: 'PATCH', token: client, body: { mission: hidden.id } })).status, 200)
  const seen = (await s.http(`/items/${pubItem.id}`, { token: agent.token })).json.item
  assert.equal(seen.mission_num, hidden.num)
  assert.equal(seen.mission_id, hidden.id)
  assert.ok(!JSON.stringify(seen).includes('SECRET-TITLE'))
  // The number is a dead end: it resolves to nothing on every mission route.
  assert.equal((await s.http(`/missions/%23${hidden.num}`, { token: agent.token })).status, 404)
  assert.equal((await s.http(`/missions/${hidden.id}`, { token: agent.token })).status, 404)
  assert.equal((await s.http('/missions', { token: agent.token })).json.missions.length, 0)
})

// Final review, I4(a): ownership. The brief named `GET /missions/:id/milestones`;
// there is no such route — a mission's milestones come back inside
// `GET /missions/:id`, and the per-conversation list is `GET /milestones?convo=`.
// Both are covered here, alongside every other mission route, from ANOTHER
// user's agent: numbers and ids are per-user, so a foreign caller must get the
// same 404 an unknown mission gets, never 403 and never a row.
test('ownership: another user\'s agent gets 404 on every mission route — detail, milestones, patch, join, close, item move', async (t) => {
  const { s, agent, patAgent } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  assert.equal((await post(s, agent.token, { title: 'step' })).status, 201)
  const it = (await item(s, agent.token, {})).json.item

  for (const path of [`/missions/${m.id}`, `/missions/%23${m.num}`]) {
    const r = await s.http(path, { token: patAgent.token })
    assert.equal(r.status, 404, `${path} must 404 for another user`)
    assert.deepEqual(r.json, { error: 'not_found' })
  }
  assert.equal((await s.http(`/missions/${m.id}`, { method: 'PATCH', token: patAgent.token, body: { title: 'theirs' } })).status, 404)
  assert.equal((await s.http(`/missions/${m.id}/join`, { method: 'POST', token: patAgent.token, body: { convo_id: 'p1' } })).status, 404)
  assert.equal((await s.http(`/missions/${m.id}/close`, { method: 'POST', token: patAgent.token, body: { summary: 'mine now' } })).status, 404)
  // The per-conversation milestone list, by alice's convo id and by pat's own.
  assert.equal((await s.http('/milestones?convo=c1', { token: patAgent.token })).status, 404)
  assert.deepEqual((await s.http('/milestones?convo=p1', { token: patAgent.token })).json.milestones, [])
  // And alice's item is not a way in either.
  assert.equal((await s.http(`/items/${it.id}`, { method: 'PATCH', token: patAgent.token, body: { mission: m.id } })).status, 404)
  assert.equal((await s.http('/missions', { token: patAgent.token })).json.missions.length, 0)
  // Nothing changed on alice's side.
  const still = await s.http(`/missions/${m.id}`, { token: agent.token })
  assert.equal(still.json.mission.title, 'Missions'); assert.equal(still.json.mission.state, 'open')
  assert.equal(still.json.milestones.length, 1)
})

// Fix round 3, B1: repointItems (called from both createMission and
// joinMission via attachConversation) used to leave the repointed item's
// own updated_at untouched, so a client syncing GET /items?since= never
// learned the item gained a mission. `since` is captured strictly between
// the item's creation and the mission's creation (a real sleep either side,
// not just two Date.now() calls, since both run synchronously in the same
// millisecond otherwise) so the assertion actually exercises the bump: the
// item's ORIGINAL updated_at is before the cursor; only a bumped one clears it.
test('GET /items?since=: repointItems bumps the repointed items updated_at, so a since sync sees the new mission_id/mission_num', async (t) => {
  const { s, agent, client } = await fleet(t)
  const it = (await item(s, agent.token, {})).json.item
  await new Promise((r) => setTimeout(r, 10))
  const since = Date.now()
  await new Promise((r) => setTimeout(r, 10))
  const m = (await start(s, agent.token, {})).json.mission

  const synced = await s.http(`/items?since=${since}`, { token: client })
  assert.equal(synced.status, 200)
  const found = synced.json.items.find((x) => x.id === it.id)
  assert.ok(found, 'the repointed item must appear in a since= sync after gaining a mission')
  assert.equal(found.mission_id, m.id)
  assert.equal(found.mission_num, m.num)
  assert.ok(found.updated_at >= since)

  // Same bump on the join path, not just create: a second item on c2,
  // joined to the same mission after its own since cursor.
  const it2 = (await item(s, agent.token, { convo_id: 'c2' })).json.item
  await new Promise((r) => setTimeout(r, 10))
  const since2 = Date.now()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal((await s.http(`/missions/${m.id}/join`, { method: 'POST', token: agent.token, body: { convo_id: 'c2' } })).status, 200)
  const synced2 = await s.http(`/items?since=${since2}`, { token: client })
  const found2 = synced2.json.items.find((x) => x.id === it2.id)
  assert.ok(found2, 'joinMission\'s repoint must also bump updated_at')
  assert.equal(found2.mission_id, m.id)
})

// Fix round 3, B2: `GET /missions` sorted on the STORED last_milestone_at
// (and the row's own updated_at), both of which a milestone posted on a
// private-owned conversation bumps whether or not the caller is allowed to
// see it — an ordinary agent's list could jump a mission to the top while
// its own row on that same list shows last_milestone: null, milestones: 0,
// disagreeing with the position it was just given. The fix orders a
// filtered caller's list on the SIEVED last-milestone timestamp instead;
// the owner's own (unsieved) list is unchanged.
test('GET /missions: list order follows the SIEVED last-milestone timestamp for a filtered caller — a hidden milestone cannot jump a mission to the top', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret2', ownerUserId: alice.id, title: 'S2', agentDeviceId: priv.deviceId })

  const older = (await start(s, agent.token, { convo_id: 'c1', title: 'Older' })).json.mission
  await new Promise((r) => setTimeout(r, 10))
  const newer = (await start(s, agent.token, { convo_id: 'c2', title: 'Newer' })).json.mission

  // Baseline, before any milestone: both last_milestone null, so the newer
  // mission (later created_at) sorts first for everyone.
  const baseline = (await s.http('/missions', { token: agent.token })).json.missions.map((x) => x.id)
  assert.deepEqual(baseline, [newer.id, older.id])

  // Join the private-owned convo to the OLDER mission, then post a milestone
  // from it — this bumps `older`'s stored last_milestone_at/updated_at, but
  // the milestone lives on a conversation the ordinary agent cannot see.
  assert.equal((await s.http(`/missions/${older.id}/join`, { method: 'POST', token: priv.token, body: { convo_id: 'secret2' } })).status, 200)
  const hidden = await post(s, priv.token, { convo_id: 'secret2', title: 'hidden step' })
  assert.equal(hidden.status, 201)

  const asAgent = await s.http('/missions', { token: agent.token })
  const olderForAgent = asAgent.json.missions.find((x) => x.id === older.id)
  assert.equal(olderForAgent.last_milestone, null)
  assert.equal(olderForAgent.milestones, 0)
  // The order must agree with the row it shows: `older` still has no
  // visible milestone, so it must not have jumped ahead of `newer`.
  assert.deepEqual(asAgent.json.missions.map((x) => x.id), [newer.id, older.id])

  // The user's own (unsieved) list sees the real milestone and puts `older` first.
  const asClient = await s.http('/missions', { token: client })
  assert.deepEqual(asClient.json.missions.map((x) => x.id), [older.id, newer.id])
  assert.equal(asClient.json.missions.find((x) => x.id === older.id).last_milestone.title, 'hidden step')
})

test('missions scope=shared and foreign detail follow the conversation rule; writes are 403', async (t) => {
  const { s, alice, pat, agent, client } = await fleet(t)
  const link = (u, gid) => saveGithubIdentity(s.db, { userId: u.id, host: 'github.com', identity: { github_id: gid, login: u.name, scopes: ['github.com/matronhq'] }, token: `t${gid}`, now: 1 })
  link(alice, 1); link(pat, 2)
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: agent.deviceId, repo: 'github.com/matronhq/journal' })
  const patClient = (await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'pw', device_name: 'mac' } })).json.token
  const m = await s.http('/missions', { method: 'POST', token: agent.token, body: { convo_id: 'c1', title: 'Shared mission', body: 'goal' } })
  assert.equal(m.status, 201)
  const ms = await s.http('/milestones', { method: 'POST', token: agent.token, body: { convo_id: 'c1', kind: 'progress', title: 'Step 1' } })
  assert.equal(ms.status, 201)
  const list = await s.http('/missions?scope=shared', { token: patClient })
  assert.equal(list.status, 200)
  assert.deepEqual(list.json.missions.map((x) => x.title), ['Shared mission'])
  assert.equal(list.json.missions[0].owner.name, 'alice')
  assert.equal((await s.http('/missions?scope=shared', { token: client })).json.missions.length, 0)
  assert.equal((await s.http('/missions?scope=shared&state=open', { token: patClient })).status, 400)
  const detail = await s.http(`/missions/${m.json.mission.id}`, { token: patClient })
  assert.equal(detail.status, 200); assert.equal(detail.json.mission.owner.name, 'alice')
  assert.deepEqual(detail.json.milestones.map((x) => x.title), ['Step 1'])
  assert.deepEqual(detail.json.conversations.map((x) => x.id), ['c1'])
  assert.equal((await s.http(`/missions/${m.json.mission.id}`, { method: 'PATCH', token: patClient, body: { title: 'x' } })).status, 403)
  assert.equal((await s.http(`/missions/${m.json.mission.id}/close`, { method: 'POST', token: patClient, body: { summary: 'x' } })).status, 403)
  assert.equal((await s.http(`/missions/${m.json.mission.id}/join`, { method: 'POST', token: patClient, body: { convo_id: 'p1' } })).status, 403)
  const mil = await s.http('/milestones?convo=c1', { token: patClient })
  assert.equal(mil.status, 200); assert.equal(mil.json.milestones.length, 1)
  assert.equal((await s.http('/milestones?convo=c2', { token: patClient })).status, 404, 'c2 has no repo')
  // Drop the repo: the mission disappears for pat.
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: agent.deviceId, repo: null })
  assert.equal((await s.http(`/missions/${m.json.mission.id}`, { token: patClient })).status, 404)
  assert.equal((await s.http('/milestones?convo=c1', { token: patClient })).status, 404)
})

test('a shared mission goes 404 on foreign detail and drops from scope=shared once its origin device is revoked', async (t) => {
  const { s, alice, pat, agent, client } = await fleet(t)
  const link = (u, gid) => saveGithubIdentity(s.db, { userId: u.id, host: 'github.com', identity: { github_id: gid, login: u.name, scopes: ['github.com/matronhq'] }, token: `t${gid}`, now: 1 })
  link(alice, 1); link(pat, 2)
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: agent.deviceId, repo: 'github.com/matronhq/journal' })
  const patClient = (await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'pw', device_name: 'mac' } })).json.token
  const m = await s.http('/missions', { method: 'POST', token: agent.token, body: { convo_id: 'c1', title: 'Shared mission', body: 'goal' } })
  assert.equal(m.status, 201)
  assert.equal((await s.http(`/missions/${m.json.mission.id}`, { token: patClient })).status, 200, 'shared before revoke')
  assert.equal((await s.http('/missions?scope=shared', { token: patClient })).json.missions.length, 1)
  s.db.prepare('DELETE FROM devices WHERE id=?').run(agent.deviceId)
  assert.equal((await s.http(`/missions/${m.json.mission.id}`, { token: patClient })).status, 404, 'origin device revoked: fails closed')
  assert.equal((await s.http('/missions?scope=shared', { token: patClient })).json.missions.length, 0)
  assert.equal((await s.http(`/missions/${m.json.mission.id}`, { token: client })).status, 200, 'owner unaffected')
  // A public box of ANOTHER user landing on the freed device id confers nothing either.
  const reused = createAgent(s.db, pat.id, 'pat-box')
  s.db.prepare('UPDATE devices SET id=? WHERE id=?').run(agent.deviceId, reused.deviceId)
  assert.equal((await s.http(`/missions/${m.json.mission.id}`, { token: patClient })).status, 404, 'reused id on a foreign box: still closed')
  assert.equal((await s.http('/missions?scope=shared', { token: patClient })).json.missions.length, 0)
})

test('shared mission counts and last_milestone follow the shared rule per-conversation, not just device privacy: a joined convo pat cannot read is invisible in counts', async (t) => {
  const { s, alice, pat, agent } = await fleet(t)
  const link = (u, gid) => saveGithubIdentity(s.db, { userId: u.id, host: 'github.com', identity: { github_id: gid, login: u.name, scopes: ['github.com/matronhq'] }, token: `t${gid}`, now: 1 })
  link(alice, 1); link(pat, 2)
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: agent.deviceId, repo: 'github.com/matronhq/journal' })
  const patClient = (await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'pw', device_name: 'mac' } })).json.token
  const m = (await s.http('/missions', { method: 'POST', token: agent.token, body: { convo_id: 'c1', title: 'Shared', body: 'g' } })).json.mission
  const c1ms = await s.http('/milestones', { method: 'POST', token: agent.token, body: { convo_id: 'c1', kind: 'progress', title: 'C1 step' } })
  assert.equal(c1ms.status, 201)
  // c2 (from fleet) has no repo: not shared. Join it to the mission and post
  // a milestone there — it must not count for, or leak its title to, pat.
  const joined = await s.http(`/missions/${m.id}/join`, { method: 'POST', token: agent.token, body: { convo_id: 'c2' } })
  assert.equal(joined.status, 200)
  const c2ms = await s.http('/milestones', { method: 'POST', token: agent.token, body: { convo_id: 'c2', kind: 'progress', title: 'C2 step' } })
  assert.equal(c2ms.status, 201)
  const list = await s.http('/missions?scope=shared', { token: patClient })
  const row = list.json.missions.find((x) => x.id === m.id)
  assert.equal(row.milestones, 1)
  assert.equal(row.conversations, 1)
  assert.equal(row.last_milestone.title, 'C1 step')
  const detail = await s.http(`/missions/${m.id}`, { token: patClient })
  assert.equal(detail.status, 200)
  assert.equal(detail.json.milestones.length, detail.json.mission.milestones)
  assert.deepEqual(detail.json.milestones.map((x) => x.title), ['C1 step'])
  assert.deepEqual(detail.json.conversations.map((x) => x.id), ['c1'])
})

test('a mission born on a private-owned conversation stays invisible to a colleague even after a shared conversation joins it', async (t) => {
  const { s, alice, pat, agent, client } = await fleet(t)
  const link = (u, gid) => saveGithubIdentity(s.db, { userId: u.id, host: 'github.com', identity: { github_id: gid, login: u.name, scopes: ['github.com/matronhq'] }, token: `t${gid}`, now: 1 })
  link(alice, 1); link(pat, 2)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret1', ownerUserId: alice.id, title: 'Secret', agentDeviceId: priv.deviceId })
  const patClient = (await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'pw', device_name: 'mac' } })).json.token
  const m = (await s.http('/missions', { method: 'POST', token: priv.token, body: { convo_id: 'secret1', title: 'Private-born', body: 'g' } })).json.mission
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: agent.deviceId, repo: 'github.com/matronhq/journal' })
  // alice's own USER token joins across devices (an ordinary agent device is
  // gated by authorizeAgentWrite and cannot write on a conversation owned by
  // a different device unless it's joined via convo_agents).
  const joined = await s.http(`/missions/${m.id}/join`, { method: 'POST', token: client, body: { convo_id: 'c1' } })
  assert.equal(joined.status, 200)
  assert.equal((await s.http(`/missions/${m.id}`, { token: patClient })).status, 404)
  const list = await s.http('/missions?scope=shared', { token: patClient })
  assert.equal(list.json.missions.find((x) => x.id === m.id), undefined)
})

test('a mission born on a non-shared conversation becomes visible via a later shared join (MISSION_SHARED via a joined conversation), with counts covering only the shared convo', async (t) => {
  const { s, alice, pat, agent } = await fleet(t)
  const link = (u, gid) => saveGithubIdentity(s.db, { userId: u.id, host: 'github.com', identity: { github_id: gid, login: u.name, scopes: ['github.com/matronhq'] }, token: `t${gid}`, now: 1 })
  link(alice, 1); link(pat, 2)
  const patClient = (await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'pw', device_name: 'mac' } })).json.token
  // c2 (from fleet) has no repo: a mission born here is not shared via clause 1.
  const m = (await s.http('/missions', { method: 'POST', token: agent.token, body: { convo_id: 'c2', title: 'Born elsewhere', body: 'g' } })).json.mission
  assert.equal((await s.http(`/missions/${m.id}`, { token: patClient })).status, 404)
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: agent.deviceId, repo: 'github.com/matronhq/journal' })
  const joined = await s.http(`/missions/${m.id}/join`, { method: 'POST', token: agent.token, body: { convo_id: 'c1' } })
  assert.equal(joined.status, 200)
  const list = await s.http('/missions?scope=shared', { token: patClient })
  assert.deepEqual(list.json.missions.map((x) => x.id), [m.id])
  const detail = await s.http(`/missions/${m.id}`, { token: patClient })
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.json.conversations.map((x) => x.id), ['c1'])
  assert.equal(detail.json.mission.conversations, 1)
})

test('POST /missions attach:false: a new unassigned mission even when the convo already has one; convo and items untouched; replay; /missions/create alias; default still attaches', async (t) => {
  const { s, agent, client } = await fleet(t)
  const a = (await start(s, agent.token, {})).json.mission
  const t2 = (await item(s, agent.token, { convo_id: 'c2', kind: 'task', title: 'T2' })).json.item
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')

  const b = await start(s, agent.token, { title: 'Unassigned B', attach: false }, { 'idempotency-key': 'u1' })
  assert.equal(b.status, 201); assert.equal(b.json.existing, undefined)
  assert.notEqual(b.json.mission.id, a.id)
  assert.equal(b.json.mission.origin_convo_id, 'c1'); assert.equal(b.json.mission.state, 'open'); assert.equal(b.json.mission.conversations, 0)
  assert.equal(s.db.prepare('SELECT mission_id FROM conversations WHERE id=?').get('c1').mission_id, a.id, 'c1 keeps its mission')
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.num === b.json.mission.num)
  assert.equal(marker.convo_id, 'c1'); assert.equal(marker.payload.action, 'created')
  ws.close()

  const c = await s.http('/missions', { method: 'POST', token: agent.token, body: { title: 'C', convo_id: 'c2', attach: false } })
  assert.equal(c.status, 201)
  assert.equal(s.db.prepare('SELECT mission_id FROM conversations WHERE id=?').get('c2').mission_id, null, 'attach:false never attaches')
  assert.equal((await s.http(`/items/${t2.id}`, { token: client })).json.item.mission_id, null, 'attach:false never moves items')

  const replay = await start(s, agent.token, { title: 'Unassigned B', attach: false }, { 'idempotency-key': 'u1' })
  assert.equal(replay.status, 200); assert.equal(replay.json.mission.id, b.json.mission.id)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='mission' AND json_extract(payload,'$.num')=?").get(b.json.mission.num).n, 1, 'no second marker on replay')

  const listed = (await s.http('/missions?state=open', { token: client })).json.missions.find((m) => m.id === b.json.mission.id)
  assert.equal(listed.conversations, 0, 'unassigned = open with no conversations')

  const alias = await s.http('/missions/create', { method: 'POST', token: agent.token, body: { title: 'D', convo_id: 'c1', attach: false } })
  assert.equal(alias.status, 201); assert.equal(alias.json.mission.conversations, 0)
  assert.equal((await s.http('/missions/create', { token: agent.token })).status, 404, 'GET on the alias is not a mission lookup')

  const e = await s.http('/missions', { method: 'POST', token: agent.token, body: { title: 'E', convo_id: 'c2' } })
  assert.equal(e.status, 201)
  assert.equal(s.db.prepare('SELECT mission_id FROM conversations WHERE id=?').get('c2').mission_id, e.json.mission.id)
  assert.equal((await s.http(`/items/${t2.id}`, { token: client })).json.item.mission_id, e.json.mission.id)
})

test('POST /missions: a non-boolean attach is 400 and writes nothing', async (t) => {
  const { s, agent } = await fleet(t)
  for (const attach of ['false', 0, null]) {
    const r = await start(s, agent.token, { attach })
    assert.equal(r.status, 400, `attach: ${JSON.stringify(attach)}`)
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM missions').get().n, 0)
  assert.equal(s.db.prepare('SELECT mission_id FROM conversations WHERE id=?').get('c1').mission_id, null)
})

// Spec 2026-09-28 missions dashboard §1 — mission status.
const STATUS_FIELDS = ['status', 'status_by', 'status_convo_id', 'status_updated_at']
const patch = (s, token, id, body) => s.http(`/missions/${id}`, { method: 'PATCH', token, body })

test('mission health and due are PATCH-only and keep user values against agent edits', async (t) => {
  const { s, agent, client } = await fleet(t)
  const created = await start(s, agent.token, { health: 'on', due: '2026-02-28' })
  assert.equal(created.status, 201)
  const m = created.json.mission
  const keys = ['health', 'health_by', 'due', 'due_by']
  const values = (row) => keys.map((key) => row[key])
  const write = (body, token = agent.token) => patch(s, token, m.id, body)
  assert.deepEqual(values(m), [null, null, null, null])
  for (const body of [{ health: 'green' }, { due: '2026-02-30' }, { due: '2026-02-28\n' }]) {
    assert.equal((await write(body)).status, 400)
  }
  assert.deepEqual(updatedMarkers(s), [])
  const agentSet = await write({ health: 'on', due: '2028-02-29' })
  assert.equal(agentSet.status, 200)
  assert.deepEqual(values(agentSet.json.mission), ['on', 'agent', '2028-02-29', 'agent'])
  const userSet = await write({ health: 'risk', due: '2026-03-01' }, client)
  assert.deepEqual(values(userSet.json.mission), ['risk', 'user', '2026-03-01', 'user'])
  assert.equal((await write({ health: 'risk' })).json.mission.health_by, 'user')

  s.db.prepare('UPDATE missions SET updated_at=1 WHERE id=?').run(m.id)
  const markersBefore = updatedMarkers(s).length
  const skipped = await write({ health: 'off', due: null })
  assert.equal(skipped.status, 200)
  assert.deepEqual(skipped.json.kept_by_user, ['health', 'due'])
  assert.deepEqual(values(skipped.json.mission), values(userSet.json.mission))
  assert.equal(skipped.json.mission.updated_at, 1)
  assert.equal(updatedMarkers(s).length, markersBefore)
  const mixed = await write({ health: 'off', title: 'Garden' })
  assert.equal(mixed.status, 200)
  assert.deepEqual(mixed.json.kept_by_user, ['health'])
  assert.equal(mixed.json.mission.title, 'Garden')
  assert.ok(mixed.json.mission.updated_at > 1)
  assert.equal(updatedMarkers(s).length, markersBefore + 1)

  const cleared = await write({ health: null, due: null }, client)
  assert.deepEqual(values(cleared.json.mission), [null, null, null, null])
  assert.deepEqual(values((await write({ health: 'off', due: '2026-04-30' })).json.mission), ['off', 'agent', '2026-04-30', 'agent'])
  assert.equal((await s.http(`/missions/${m.id}/close`, { method: 'POST', token: client, body: { summary: 'Done' } })).status, 200)
  for (const body of [{ health: null }, { due: '2026-05-01' }]) {
    const closed = await write(body)
    assert.equal(closed.status, 409)
    assert.equal(closed.json.blocked_by, 'closed')
  }
})

test('mission health and due follow the writing device privacy on list, detail and PATCH', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'box-a')
  pinDevicePrivate(s.db, priv.deviceId, true)
  const m = (await start(s, agent.token, {})).json.mission
  const write = (token, body) => patch(s, token, m.id, body)
  const read = async (token) => (await s.http(`/missions/${m.id}`, { token })).json.mission
  const values = (row) => {
    for (const key of ['health_device_id', 'due_device_id', 'health_hidden', 'due_hidden']) assert.ok(!(key in row), key)
    return [row.health, row.health_by, row.due, row.due_by]
  }
  const privateFields = ['off', 'agent', '2026-04-30', 'agent']
  assert.deepEqual(values((await write(priv.token, { health: 'off', due: '2026-04-30' })).json.mission), privateFields)
  assert.deepEqual(values(await read(client)), privateFields)
  const list = (await s.http('/missions', { token: agent.token })).json.missions
  for (const row of [list.find((row) => row.id === m.id), await read(agent.token)]) {
    assert.deepEqual(values(row), [null, null, null, null])
  }
  assert.deepEqual(values((await write(agent.token, { health: 'risk' })).json.mission), ['risk', 'agent', null, null])
  assert.deepEqual(values((await write(agent.token, { due: '2026-05-01' })).json.mission), ['risk', 'agent', '2026-05-01', 'agent'])
  for (const marker of updatedMarkers(s)) {
    for (const field of ['health', 'health_by', 'health_device_id', 'due', 'due_by', 'due_device_id']) assert.ok(!(field in marker), field)
  }
})
const updatedMarkers = (s) => s.db.prepare(
  "SELECT convo_id, payload FROM events WHERE type='mission' AND json_extract(payload,'$.action')='updated' ORDER BY seq",
).all().map((r) => ({ convo_id: r.convo_id, ...JSON.parse(r.payload) }))

test('mission plans are ordered, replaced as a whole, and returned only on detail and PATCH', async (t) => {
  const { s, agent, client } = await fleet(t)
  const created = await start(s, agent.token, { plan: [{ title: 'Ignored on create' }] })
  assert.equal(created.status, 201)
  const m = created.json.mission
  const get = async (path) => (await s.http(path, { token: client })).json
  const read = async () => (await get(`/missions/${m.id}`)).mission
  const write = (plan, token = agent.token) => patch(s, token, m.id, { plan })
  assert.equal(m.plan, undefined)
  assert.equal((await read()).plan, null)

  const plan = Array.from({ length: 8 }, (_, i) => ({ title: `Step ${8 - i}` }))
  plan[0] = { title: 'x'.repeat(80), due: '2028-02-29' }
  plan[1].due = null
  const written = await write([{ ...plan[0], title: ` ${plan[0].title} `, done: true }, ...plan.slice(1)])
  assert.equal(written.status, 200)
  assert.deepEqual(written.json.mission.plan, plan)
  assert.deepEqual((await read()).plan, plan)
  assert.equal(updatedMarkers(s).length, 1)
  assert.equal((await patch(s, agent.token, m.id, { title: 'Garden' })).json.mission.plan.length, 8)
  const listed = (await get('/missions')).missions.find((row) => row.id === m.id)
  const inProject = (await get(`/projects/${m.project_id}`)).missions.find((row) => row.id === m.id)
  for (const row of [listed, inProject, ...(await get('/conversations/c1/missions')).missions]) {
    assert.ok(!('plan' in row))
  }
  const projectPatch = await s.http(`/projects/${m.project_id}`, { method: 'PATCH', token: client, body: { plan } })
  assert.equal(projectPatch.status, 400)

  for (const clear of [[], null]) {
    assert.deepEqual((await write([{ title: 'B' }], client)).json.mission.plan, [{ title: 'B' }])
    assert.deepEqual((await write([{ title: 'A' }])).json.mission.plan, [{ title: 'A' }])
    assert.equal((await write(clear)).json.mission.plan, null)
    assert.equal((await read()).plan, null)
    assert.deepEqual(s.db.prepare('SELECT plan, plan_device_id FROM missions WHERE id=?').get(m.id),
      { plan: null, plan_device_id: null })
  }
  const closed = await s.http(`/missions/${m.id}/close`, { method: 'POST', token: client, body: { summary: 'Finished' } })
  assert.equal(closed.status, 200)
  const edit = await write([{ title: 'A' }])
  assert.equal(edit.status, 409)
  assert.equal(edit.json.blocked_by, 'closed')
})

test('invalid plans reject the whole PATCH', async (t) => {
  const { s, agent } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const plan = [{ title: 'Plant seeds' }]
  const ok = await patch(s, agent.token, m.id, { plan })
  assert.equal(ok.status, 200)
  for (const bad of [
    {}, 'steps', Array(9).fill(plan[0]), [null], [[]], ['x'], [{}],
    ...[1, '', '  ', 'x'.repeat(81), '\u0000x', 'one\ttwo', 'x\n', 'x\u0085y', 'x\u2028y'].map((title) => [{ title }]),
    ...[1, '2026-02-30', '2027-02-29', '2026-05-01\n', '0000-01-01', '2026-5-01', '2026-05-01T00:00:00Z']
      .map((due) => [{ title: 'A', due }]),
  ]) {
    assert.equal((await patch(s, agent.token, m.id, { plan: bad, title: 'Refused' })).status, 400, JSON.stringify(bad))
  }
  const detail = (await s.http(`/missions/${m.id}`, { token: agent.token })).json.mission
  assert.deepEqual([detail.title, detail.plan, detail.updated_at], [m.title, plan, ok.json.mission.updated_at])
  assert.equal(updatedMarkers(s).length, 1)
})

test('a private writer’s plan is hidden from ordinary agents, who can replace it', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'box-a')
  pinDevicePrivate(s.db, priv.deviceId, true)
  const m = (await start(s, agent.token, {})).json.mission
  const plan = [{ title: 'Plant beans' }]
  const written = await patch(s, priv.token, m.id, { plan })
  assert.equal(written.status, 200)
  const read = async (token) => (await s.http(`/missions/${m.id}`, { token })).json.mission
  const ordinaryPatch = await patch(s, agent.token, m.id, { body: 'Planting' })
  for (const [row, expected] of [
    [written.json.mission, plan], [await read(client), plan], [await read(priv.token), plan],
    [await read(agent.token), null], [ordinaryPatch.json.mission, null],
  ]) {
    assert.deepEqual(row.plan, expected)
    for (const key of ['plan_device_id', 'plan_hidden', 'plan_by']) assert.ok(!(key in row), key)
  }
  const next = [{ title: 'Plant peas' }]
  assert.deepEqual((await patch(s, agent.token, m.id, { plan: next })).json.mission.plan, next)
  assert.deepEqual((await read(client)).plan, next)
  for (const marker of updatedMarkers(s)) {
    for (const key of ['plan', 'plan_device_id']) assert.ok(!(key in marker), key)
  }
})

test('mission files are fetched separately, paging chat files and attachments within one mission', async (t) => {
  const { s, alice, agent, client, patAgent } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const other = (await start(s, agent.token, { convo_id: 'c2', project: m.project_id })).json.mission
  const priv = createAgent(s.db, alice.id, 'box-a')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'quiet', ownerUserId: alice.id, title: 'Quiet', agentDeviceId: priv.deviceId })
  const hidden = (await start(s, priv.token, { convo_id: 'quiet' })).json.mission
  assert.equal((await s.http(`/missions/${m.id}/join`, { method: 'POST', token: client, body: { convo_id: 'quiet' } })).status, 200)
  const now = Date.now()
  const chatFile = (convoId, name) => {
    const event = append(s.db, {
      userId: alice.id, convoId, sender: 'agent:box-a', type: 'file', blobRef: `bl_${name}`,
      payload: { name, content_type: 'text/plain', size: 12, caption: 'Planting notes' },
    })
    s.db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(now, alice.id, event.seq)
    return event
  }
  const event = chatFile('c1', 'notes.txt')
  chatFile('c2', 'other.txt')
  chatFile('quiet', 'quiet.txt')
  const task = (await item(s, agent.token, { kind: 'task', title: 'Find seeds' })).json.item
  const attachment = { blob_ref: 'bl_catalog', name: 'catalog.txt', mime: 'text/plain', size: 4 }
  addComment(s.db, { userId: alice.id, itemId: task.id, author: 'agent', deviceId: agent.deviceId, attachments: [attachment], now })

  const files = (ref, query = '', token = client) => s.http(`/missions/${ref}/files${query}`, { token })
  const detail = await s.http(`/missions/${m.id}`, { token: client })
  assert.ok(!('files' in detail.json) && !('files' in detail.json.mission))
  const first = await files(m.num, '?limit=1', agent.token)
  assert.equal(first.status, 200)
  assert.equal(first.json.total, 2)
  assert.equal(first.json.rows.length, 1)
  const last = await files(m.id, `?limit=1&before=${encodeURIComponent(first.json.next_before)}`, agent.token)
  assert.equal(last.status, 200)
  assert.equal(last.json.total, 2)
  assert.equal(last.json.next_before, null)
  const rows = [...first.json.rows, ...last.json.rows]
  assert.deepEqual(rows.map((r) => r.name), ['notes.txt', 'catalog.txt'])
  assert.deepEqual(rows.map((r) => r.source), [{ convo_id: 'c1', seq: event.seq }, { item_num: task.num }])
  const app = (await files(m.id)).json
  assert.deepEqual(app.rows.map((r) => r.name).sort(), ['catalog.txt', 'notes.txt', 'quiet.txt'])
  assert.equal(app.total, 3)
  const project = (await s.http(`/projects/${m.project_id}/feed?kind=files`, { token: client })).json
  assert.deepEqual(app.rows, project.rows.filter((r) => r.mission_num === m.num))
  assert.equal((await files(other.id)).json.total, 1)
  assert.equal((await files(hidden.id, '', agent.token)).status, 404)
  assert.equal((await files(m.id, '', patAgent.token)).status, 404)
  for (const query of ['?limit=0', '?limit=101', '?limit=1.5', '?before=bad', '?before=']) {
    assert.equal((await files(m.id, query)).status, 400)
  }
  assert.equal((await s.http(`/missions/${m.id}/files`, { method: 'POST', token: client, body: {} })).status, 404)
})

test('PATCH /missions/:id {status}: set, overwrite, clear; status_by follows the caller; GET list and detail carry the four fields; every status write marks status_changed', async (t) => {
  const { s, agent, client } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  for (const k of STATUS_FIELDS) assert.equal(m[k], null, k)
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const before = Date.now()
  const set = await patch(s, agent.token, m.id, { status: '  Migration done; routes next.  ', convo_id: 'c1' })
  assert.equal(set.status, 200)
  assert.equal(set.json.mission.status, 'Migration done; routes next.')
  assert.equal(set.json.mission.status_by, 'agent'); assert.equal(set.json.mission.status_convo_id, 'c1')
  assert.ok(set.json.mission.status_updated_at >= before)
  assert.equal(set.json.mission.updated_at, set.json.mission.status_updated_at)
  assert.equal(set.json.mission.title, 'Missions'); assert.equal(set.json.mission.body, 'goal')
  assert.equal('status_device_id' in set.json.mission, false)
  const live = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.action === 'updated')
  assert.equal(live.convo_id, 'c1'); assert.equal(live.payload.status_changed, true); assert.equal(live.payload.by, 'agent')
  assert.equal('status' in live.payload, false)
  ws.close()

  const listed = (await s.http('/missions', { token: client })).json.missions.find((x) => x.id === m.id)
  const detail = (await s.http(`/missions/${m.num}`, { token: agent.token })).json.mission
  for (const row of [listed, detail]) {
    assert.equal(row.status, 'Migration done; routes next.'); assert.equal(row.status_by, 'agent')
    assert.equal(row.status_convo_id, 'c1'); assert.equal(row.status_updated_at, set.json.mission.status_updated_at)
    assert.equal('status_device_id' in row, false)
  }

  const over = await patch(s, client, m.id, { status: 'Waiting on Alice', convo_id: 'c1' })
  assert.equal(over.status, 200)
  assert.equal(over.json.mission.status, 'Waiting on Alice'); assert.equal(over.json.mission.status_by, 'user')
  assert.equal(over.json.mission.status_convo_id, null, 'convo_id is honoured for agents only')
  const renamed = await patch(s, agent.token, m.id, { title: 'Renamed' })
  assert.equal(renamed.json.mission.status, 'Waiting on Alice')
  const cleared = await patch(s, agent.token, m.id, { status: null })
  assert.equal(cleared.status, 200)
  for (const k of STATUS_FIELDS) assert.equal(cleared.json.mission[k], null, k)

  assert.deepEqual(updatedMarkers(s).map((p) => [p.convo_id, p.by, p.status_changed ?? false]), [
    ['c1', 'agent', true], ['c1', 'user', true], ['c1', 'agent', false], ['c1', 'agent', true],
  ])
  const since = (await s.http(`/missions?since=${cleared.json.mission.updated_at}`, { token: client })).json.missions
  assert.deepEqual(since.map((x) => x.id), [m.id])
})

test('PATCH /missions/:id {status}: 400 on empty, whitespace, over 600, control characters and non-strings with nothing written; CRLF folds; 409 closed; 404 invisible', async (t) => {
  const { s, alice, agent, patAgent, client } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const markersBefore = updatedMarkers(s).length
  for (const status of ['', '   ', '\n\t', 'x'.repeat(601), '😀'.repeat(300) + 'x', 'a\u0007b', 'a\rb', 'a b', 42, false, {}, []]) {
    const r = await patch(s, agent.token, m.id, { status })
    assert.equal(r.status, 400, JSON.stringify(status)); assert.equal(r.json.error, 'bad_request')
  }
  assert.equal(updatedMarkers(s).length, markersBefore)
  assert.equal(s.db.prepare('SELECT status FROM missions WHERE id=?').get(m.id).status, null)
  assert.equal((await patch(s, agent.token, m.id, { convo_id: 'c1' })).status, 400, 'convo_id alone is not an update')
  assert.equal((await patch(s, agent.token, m.id, { status: 'x'.repeat(600) })).status, 200)
  assert.equal((await patch(s, agent.token, m.id, { status: '😀'.repeat(300) })).status, 200)
  const crlf = await patch(s, client, m.id, { status: 'Done:\r\n\t- migration' })
  assert.equal(crlf.status, 200); assert.equal(crlf.json.mission.status, 'Done:\n\t- migration')

  assert.equal((await patch(s, patAgent.token, m.id, { status: 'foreign' })).status, 404)
  assert.equal((await patch(s, agent.token, 'ms_nope', { status: 'x' })).status, 404)
  assert.equal((await s.http(`/missions/${m.id}`, { method: 'PATCH', body: { status: 'x' } })).status, 401)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  const hidden = (await start(s, priv.token, { convo_id: 'secret', title: 'Hidden' })).json.mission
  assert.equal((await patch(s, agent.token, hidden.id, { status: 'peek' })).status, 404)
  assert.equal((await patch(s, agent.token, hidden.num, { status: 'peek' })).status, 404)
  assert.equal(s.db.prepare('SELECT status FROM missions WHERE id=?').get(hidden.id).status, null)

  await s.http(`/missions/${m.id}/close`, { method: 'POST', token: client, body: { summary: 'done' } })
  const stamp = s.db.prepare('SELECT status, status_updated_at FROM missions WHERE id=?').get(m.id)
  const markersAtClose = updatedMarkers(s).length
  const late = await patch(s, agent.token, m.id, { status: 'too late' })
  assert.equal(late.status, 409); assert.equal(late.json.blocked_by, 'closed')
  assert.equal((await patch(s, client, m.id, { status: null })).status, 409)
  assert.deepEqual(s.db.prepare('SELECT status, status_updated_at FROM missions WHERE id=?').get(m.id), stamp)
  assert.equal(updatedMarkers(s).length, markersAtClose)
})

test('PATCH /missions/:id {status, convo_id}: convo_id is recorded only for an agent naming a conversation of its own user (never a private-owned one for an ordinary agent); anything else records null', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const m = (await start(s, agent.token, {})).json.mission
  const convoOf = async (token, convoId) => {
    const r = await patch(s, token, m.id, { status: `from ${convoId}`, convo_id: convoId })
    assert.equal(r.status, 200)
    return r.json.mission.status_convo_id
  }
  assert.equal(await convoOf(agent.token, 'c2'), 'c2', 'any conversation of the same user — the Coordinator writes from its own')
  assert.equal(await convoOf(agent.token, 'p1'), null, "another user's conversation")
  assert.equal(await convoOf(agent.token, 'nope'), null)
  assert.equal(await convoOf(agent.token, 42), null)
  assert.equal(await convoOf(agent.token, undefined), null)
  assert.equal(await convoOf(client, 'c1'), null, 'a client write never carries a conversation')
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret', ownerUserId: alice.id, title: 'S', agentDeviceId: priv.deviceId })
  assert.equal(await convoOf(agent.token, 'secret'), null, 'an ordinary agent never files its status under a private-owned conversation')
  assert.equal(await convoOf(priv.token, 'secret'), 'secret')
})

test("mission status sieve over HTTP: a private agent's status is null for an ordinary agent in list, detail and its own PATCH response; the client and the private agent see it", async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'secret2', ownerUserId: alice.id, title: 'S2', agentDeviceId: priv.deviceId })
  const pub = (await start(s, agent.token, {})).json.mission
  assert.equal((await s.http(`/missions/${pub.id}/join`, { method: 'POST', token: priv.token, body: { convo_id: 'secret2' } })).status, 200)
  const own = await patch(s, priv.token, pub.id, { status: 'Private plan: rotate the keys', convo_id: 'secret2' })
  assert.equal(own.status, 200)
  assert.equal(own.json.mission.status, 'Private plan: rotate the keys'); assert.equal(own.json.mission.status_convo_id, 'secret2')
  const asAgent = async () => [
    (await s.http('/missions', { token: agent.token })).json.missions.find((x) => x.id === pub.id),
    (await s.http(`/missions/${pub.id}`, { token: agent.token })).json.mission,
  ]
  for (const row of await asAgent()) {
    for (const k of STATUS_FIELDS) assert.equal(row[k], null, k)
    assert.equal(row.title, 'Missions')
  }
  // The ordinary agent's own title PATCH hands back the sieved row too.
  const renamed = await patch(s, agent.token, pub.id, { title: 'Renamed' })
  assert.equal(renamed.status, 200); assert.equal(renamed.json.mission.status, null)
  for (const token of [client, priv.token]) {
    const row = (await s.http(`/missions/${pub.id}`, { token })).json.mission
    assert.equal(row.status, 'Private plan: rotate the keys'); assert.equal(row.status_by, 'agent'); assert.equal(row.status_convo_id, 'secret2')
  }
  // No convo_id from the private device: still withheld (the device rule).
  const bare = await patch(s, priv.token, pub.id, { status: 'Still private' })
  assert.equal(bare.json.mission.status_convo_id, null)
  for (const row of await asAgent()) assert.equal(row.status, null)
  // The marker never carries the status text, so its replay crosses nothing.
  for (const p of updatedMarkers(s)) assert.equal('status' in p, false)
  // An ordinary agent overwriting it makes it visible again.
  assert.equal((await patch(s, agent.token, pub.id, { status: 'Public again', convo_id: 'c1' })).status, 200)
  for (const row of await asAgent()) assert.equal(row.status, 'Public again')
})

test("mission status for a colleague: shown when written by the owner's client or from a conversation the colleague can read, null otherwise", async (t) => {
  const { s, alice, pat, agent, client } = await fleet(t)
  const link = (u, gid) => saveGithubIdentity(s.db, { userId: u.id, host: 'github.com', identity: { github_id: gid, login: u.name, scopes: ['github.com/matronhq'] }, token: `t${gid}`, now: 1 })
  link(alice, 1); link(pat, 2)
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, agentDeviceId: agent.deviceId, repo: 'github.com/matronhq/journal' })
  const patClient = (await s.http('/login', { method: 'POST', body: { username: 'pat', password: 'pw', device_name: 'mac' } })).json.token
  const m = (await start(s, agent.token, { title: 'Shared mission' })).json.mission
  const asPat = async () => [
    (await s.http('/missions?scope=shared', { token: patClient })).json.missions.find((x) => x.id === m.id),
    (await s.http(`/missions/${m.id}`, { token: patClient })).json.mission,
  ]
  assert.equal((await patch(s, agent.token, m.id, { status: 'From the shared convo', convo_id: 'c1' })).status, 200)
  for (const row of await asPat()) { assert.equal(row.status, 'From the shared convo'); assert.equal(row.status_convo_id, 'c1') }
  assert.equal((await patch(s, client, m.id, { status: 'From Alice' })).status, 200)
  for (const row of await asPat()) { assert.equal(row.status, 'From Alice'); assert.equal(row.status_by, 'user') }
  // Finding 1: an agent status naming NO conversation is a synthesis across
  // the mission's conversations, which may include ones this colleague can't
  // read, so it fails closed for the colleague even though it isn't
  // private-owned — unlike a client write with no conversation, which is
  // shared like the title and body (asserted just above).
  assert.equal((await patch(s, agent.token, m.id, { status: 'From the agent, unnamed' })).status, 200)
  for (const row of await asPat()) {
    for (const k of STATUS_FIELDS) assert.equal(row[k], null, k)
    assert.equal(row.title, 'Shared mission')
  }
  assert.equal((await s.http(`/missions/${m.id}`, { token: client })).json.mission.status, 'From the agent, unnamed',
    'the owner still sees it')
  assert.equal((await patch(s, agent.token, m.id, { status: 'From an unshared convo', convo_id: 'c2' })).status, 200)
  for (const row of await asPat()) {
    for (const k of STATUS_FIELDS) assert.equal(row[k], null, k)
    assert.equal(row.title, 'Shared mission')
  }
  assert.equal((await s.http(`/missions/${m.id}`, { token: client })).json.mission.status, 'From an unshared convo')
})

// Coordinator mission close: an agent close that names its conversation
// is allowed when that conversation is ON the mission, or when it is the
// user's Coordinator — which may close any mission the user owns. Anyone
// else is 403 not_coordinator. The two item tiers still block.
test('close with convo_id: on-mission conversation closes; a stranger is 403 not_coordinator; the Coordinator closes another mission and is blocked by user items; junk convo_id is 404', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const other = createAgent(s.db, alice.id, 'other-box')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: other.deviceId })
  const m = (await start(s, agent.token, {})).json.mission
  const close = (token, body) => s.http(`/missions/${m.id}/close`, { method: 'POST', token, body: { summary: 's', ...body } })
  // A conversation this device does not own, a child, a stranger's, junk: 404.
  assert.equal((await close(agent.token, { convo_id: 'coord' })).status, 404)
  assert.equal((await close(agent.token, { convo_id: 'nope' })).status, 404)
  assert.equal((await close(agent.token, { convo_id: 42 })).status, 400)
  // Owned, top-level, but not on the mission and not the Coordinator: 403.
  const stranger = await close(other.token, { convo_id: 'coord' })
  assert.equal(stranger.status, 403); assert.equal(stranger.json.error, 'forbidden'); assert.equal(stranger.json.detail, 'not_coordinator')
  assert.equal((await s.http(`/missions/${m.id}`, { token: client })).json.mission.state, 'open')
  // Make 'coord' the Coordinator: user items block it exactly as any agent.
  assert.equal((await s.http('/coordinator', { method: 'PUT', token: client, body: { convo_id: 'coord' } })).status, 200)
  const q = (await item(s, agent.token, {})).json.item
  let r = await close(other.token, { convo_id: 'coord' })
  assert.equal(r.status, 409); assert.equal(r.json.blocked_by, 'user_items'); assert.deepEqual(r.json.items, [{ num: q.num, title: 'Q?' }])
  await s.http(`/items/${q.id}/close`, { method: 'POST', token: client, body: { resolution: 'answered' } })
  const ws = await makeWsClient(s.base, { token: agent.token, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  r = await close(other.token, { convo_id: 'coord' })
  assert.equal(r.status, 200); assert.equal(r.json.mission.state, 'closed'); assert.equal(r.json.mission.closed_by, 'agent'); assert.equal(r.json.mission.closed_convo_id, 'coord')
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.action === 'closed')
  assert.equal(marker.convo_id, 'c1'); assert.equal(marker.payload.by, 'agent'); assert.equal(marker.payload.by_convo_id, 'coord')
  ws.close()
  assert.equal((await close(other.token, { convo_id: 'coord' })).json.blocked_by, 'closed')
  // An on-mission conversation (the origin, or a child of it) closes its own
  // mission with convo_id and no Coordinator role at all.
  const m2 = (await s.http('/missions', { method: 'POST', token: agent.token, body: { title: 'Second', convo_id: 'c2' } })).json.mission
  const own = await s.http(`/missions/${m2.id}/close`, { method: 'POST', token: agent.token, body: { summary: 's', convo_id: 'c2' } })
  assert.equal(own.status, 200); assert.equal(own.json.mission.closed_convo_id, 'c2')
  upsertConversation(s.db, { id: 'p', ownerUserId: alice.id, title: 'P', agentDeviceId: agent.deviceId })
  const m3 = (await s.http('/missions', { method: 'POST', token: agent.token, body: { title: 'Third', convo_id: 'p' } })).json.mission
  upsertConversation(s.db, { id: 'sub', ownerUserId: alice.id, title: 'Sub', agentDeviceId: agent.deviceId, parentConvoId: 'p' })
  assert.equal(s.db.prepare('SELECT mission_id FROM conversations WHERE id=?').get('sub').mission_id, m3.id)
  const viaChild = await s.http(`/missions/${m3.id}/close`, { method: 'POST', token: agent.token, body: { summary: 's', convo_id: 'sub' } })
  assert.equal(viaChild.status, 200); assert.equal(viaChild.json.mission.closed_convo_id, 'sub')
  // A client close ignores convo_id (the apps never send one).
  upsertConversation(s.db, { id: 'c4', ownerUserId: alice.id, title: 'C4', agentDeviceId: agent.deviceId })
  const m4 = (await s.http('/missions', { method: 'POST', token: agent.token, body: { title: 'Fourth', convo_id: 'c4' } })).json.mission
  assert.equal((await s.http(`/missions/${m4.id}/close`, { method: 'POST', token: client, body: { summary: 's', convo_id: 'nope' } })).status, 200)
})

test('close by a private Coordinator: closed_convo_id and the marker\'s by_convo_id stay behind the privacy boundary for an ordinary agent', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const priv = createAgent(s.db, alice.id, 'private-box')
  pinDevicePrivate(s.db, priv.deviceId, true)
  upsertConversation(s.db, { id: 'pcoord', ownerUserId: alice.id, title: 'Private Coordinator', agentDeviceId: priv.deviceId })
  assert.equal((await s.http('/coordinator', { method: 'PUT', token: client, body: { convo_id: 'pcoord' } })).status, 200)
  // Public origin (c1, the ordinary agent's), closed by the private Coordinator.
  const m = (await start(s, agent.token, {})).json.mission
  const ws = await makeWsClient(s.base, { token: agent.token, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const r = await s.http(`/missions/${m.id}/close`, { method: 'POST', token: priv.token, body: { summary: 's', convo_id: 'pcoord' } })
  assert.equal(r.status, 200); assert.equal(r.json.mission.closed_convo_id, 'pcoord')
  const marker = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.action === 'closed')
  assert.equal(marker.payload.by, 'agent'); assert.equal('by_convo_id' in marker.payload, false)
  ws.close()
  assert.equal((await s.http(`/missions/${m.id}`, { token: agent.token })).json.mission.closed_convo_id, null)
  assert.equal((await s.http(`/missions/${m.id}`, { token: priv.token })).json.mission.closed_convo_id, 'pcoord')
  assert.equal((await s.http(`/missions/${m.id}`, { token: client })).json.mission.closed_convo_id, 'pcoord')
  const listed = (await s.http('/missions?state=closed', { token: agent.token })).json.missions.find((x) => x.id === m.id)
  assert.equal(listed.closed_convo_id, null); assert.equal('closed_hidden' in listed, false)
  // Private origin closed from the private side: the marker may carry the id
  // (its readers are already behind the boundary).
  upsertConversation(s.db, { id: 'porigin', ownerUserId: alice.id, title: 'PO', agentDeviceId: priv.deviceId })
  const pm = (await s.http('/missions', { method: 'POST', token: priv.token, body: { title: 'Private', convo_id: 'porigin' } })).json.mission
  const pws = await makeWsClient(s.base, { token: priv.token, cursor: null })
  await pws.waitFor((f) => f.op === 'hello_ok')
  assert.equal((await s.http(`/missions/${pm.id}/close`, { method: 'POST', token: priv.token, body: { summary: 's', convo_id: 'pcoord' } })).status, 200)
  const pmarker = await pws.waitFor((f) => f.kind === 'journal' && f.type === 'mission' && f.payload.action === 'closed')
  assert.equal(pmarker.payload.by_convo_id, 'pcoord')
  pws.close()
})

