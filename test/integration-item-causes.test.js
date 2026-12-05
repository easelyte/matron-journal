import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { createSpawnRequest, getSpawn } from '../src/spawns.js'
import { createItem } from '../src/items.js'
import { insertIntegration } from '../src/integrations.js'
import { resolveAskCause, whyStartedBy, WHY_INTEGRATION_LABEL } from '../src/ask-cause.js'
import { integrationInLineage, recordCarryOn, WHY_INTEGRATION_LINEAGE } from '../src/cause-hops.js'
import { needsUserAnswer } from '../src/memory-proposals-http.js'
import { verifyOwnAsk } from '../src/consent-own-ask.js'
import { getParticipant, recordJoined } from '../src/participants.js'
import { getTransfer } from '../src/transfers.js'
import { setAutoApproveCoordinatorSpawns } from '../src/settings.js'
import { setDeviceConsentUserOnly } from '../src/db.js'
import { WHY_CARRY_ON_USER_ONLY } from '../src/session-control.js'
import { fleet, parkSpawn, parkInviteAsk, answer, settle } from './consent-fleet.js'

// A typed reply or a tap on an item an integration filed is still the
// user's words, but words given in answer to an integration's text: it
// never approves anything else. resolveAskCause fails it as an integration
// cause, the lineage scan counts it as one at every depth, and every caller
// of either sends the ask to the user.

const MIN = 60 * 1000
const iso = (ms) => new Date(ms).toISOString()
const INTEGRATION_WHY = whyStartedBy('integration')
let n = 0
// A past time no other comment here was given: a cause's item:<num>@<time>
// ref matches the item's user comments by created_at (ask-cause.js
// resolveItem), so two taps sharing one would be read together.
// `Date.now() - offset - ++n` repeats whenever the clock has moved on by as
// many ms as n has.
const usedAt = new Set()
const pastAt = (offset) => {
  let t = Date.now() - offset
  while (usedAt.has(t)) t--
  usedAt.add(t)
  return t
}

// An item `deviceId` filed, owned at first by `ownerConvoId`.
const fileItem = (db, { userId, ownerConvoId, deviceId, createdBy = 'agent' }) =>
  createItem(db, { userId, kind: 'question', title: 'Deploy failed: retry?', actions: ['Retry', 'Skip'], originConvoId: ownerConvoId, originDeviceId: deviceId, createdBy }).item
// An integration and an item it filed into its feed.
function integrationItem(db, userId) {
  const integ = insertIntegration(db, { userId, slug: `ci-${++n}`, displayName: 'CI runs' })
  return { integ, item: fileItem(db, { userId, ownerConvoId: integ.feedConvoId, deviceId: integ.deviceId }) }
}
// The user's typed reply (or, with `tap`, a tap) on an item, as the cause
// the bridge stamps on the turn it starts.
function userAnswers(db, { userId, item, deviceId, tap = null, replyTo = null, at = pastAt(MIN) }) {
  const meta = tap ? { action: tap, ...(replyTo ? { reply_to: replyTo } : {}) } : null
  db.prepare(`INSERT INTO item_comments(id,item_id,user_id,author,device_id,kind,body,meta,created_at)
    VALUES(?,?,?,'user',?,'comment',?,?,?)`).run(`ic_${++n}`, item.id, userId, deviceId, tap ?? 'go ahead', meta && JSON.stringify(meta), at)
  return { kind: tap ? 'item_tap' : 'item_reply', ref: `item:${item.num}@${iso(at)}` }
}
// An agent-authored comment offering buttons (an integration's, when
// `deviceId` is one); `source` sets source_device_id.
function agentComment(db, { userId, item, deviceId, source = null, at = pastAt(2 * MIN) }) {
  const id = `ic_${++n}`
  db.prepare(`INSERT INTO item_comments(id,item_id,user_id,author,device_id,kind,body,actions,created_at,source_device_id)
    VALUES(?,?,?,'agent',?,'comment','Retry the deploy?',?,?,?)`).run(id, item.id, userId, deviceId, JSON.stringify(['Retry']), at, source)
  return { id, at }
}
const moveItem = (db, item, convoId) => db.prepare('UPDATE items SET origin_convo_id=? WHERE id=?').run(convoId, item.id)
const retitle = (db, item) => db.prepare("UPDATE items SET title='Retry the deploy now' WHERE id=?").run(item.id)

// --- resolveAskCause and the lineage scan, directly ---------------------------

let s, alice, boxA, boxB, clientDev, who
test.before(async () => {
  s = await startTestServer()
  alice = await createUser(s.db, 'alice', 'pw')
  boxA = createAgent(s.db, alice.id, 'box-a')
  boxB = createAgent(s.db, alice.id, 'box-b')
  await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  clientDev = s.db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='client'").get(alice.id).id
  who = { kind: 'agent', userId: alice.id, deviceId: boxA.deviceId, name: 'box-a' }
})
test.after(() => s?.close())

const convo = () => {
  const id = `c${++n}`
  upsertConversation(s.db, { id, ownerUserId: alice.id, title: 'Chat', agentDeviceId: boxA.deviceId })
  return id
}
const resolve = (causes, fromConvoId) => resolveAskCause(s.db, { who, userId: alice.id, causes, createdAt: Date.now(), fromConvoId })
const answers = (item, extra = {}) => userAnswers(s.db, { userId: alice.id, item, deviceId: clientDev, ...extra })
const said = (convoId) => {
  const { seq } = append(s.db, { userId: alice.id, convoId, sender: 'user:alice', type: 'text', payload: { body: 'start a helper' } })
  return { kind: 'user_message', ref: `${convoId}:${seq}` }
}
const inLineage = (causes) => integrationInLineage(s.db, { userId: alice.id, causes })

test('a typed reply and a tap on an integration-filed item fail with the integration why, before and after the move, a handover and a title edit', () => {
  const { integ, item } = integrationItem(s.db, alice.id)
  const reply = answers(item)
  const tap = answers(item, { tap: 'Retry' })
  const coord = convo()
  const other = convo()
  const fails = (convoId) => {
    for (const cause of [reply, tap]) {
      assert.deepEqual(resolve([cause], convoId), { ok: false, why: INTEGRATION_WHY }, `${cause.kind} from ${convoId}`)
      assert.equal(inLineage([cause]), true)
    }
  }
  // Still in the feed: asked from the feed or from anywhere else.
  fails(integ.feedConvoId)
  fails(coord)
  // Moved to the conversation that asks (it now owns the item).
  moveItem(s.db, item, coord)
  fails(coord)
  retitle(s.db, item)
  fails(coord)
  // Handed over to another conversation.
  moveItem(s.db, item, other)
  fails(other)
})

test('a turn mixing such a reply with a resolving user message still fails', () => {
  const { item } = integrationItem(s.db, alice.id)
  const c = convo()
  moveItem(s.db, item, c)
  const words = said(c)
  assert.equal(resolve([words], c).ok, true)
  for (const cause of [answers(item), answers(item, { tap: 'Retry' })]) {
    assert.deepEqual(resolve([words, cause], c), { ok: false, why: INTEGRATION_WHY })
    assert.deepEqual(resolve([cause, words], c), { ok: false, why: INTEGRATION_WHY })
  }
})

test('a reply or tap on an item an agent or the user filed resolves as before', () => {
  const c = convo()
  const byAgent = fileItem(s.db, { userId: alice.id, ownerConvoId: c, deviceId: boxA.deviceId })
  const byUser = fileItem(s.db, { userId: alice.id, ownerConvoId: c, deviceId: clientDev, createdBy: 'user' })
  for (const item of [byAgent, byUser]) {
    for (const cause of [answers(item), answers(item, { tap: 'Retry' })]) {
      const r = resolve([cause], c)
      assert.equal(r.ok, true, `${cause.kind} on #${item.num}`)
      assert.deepEqual(r.root, { kind: 'item', ref: cause.ref, at: Date.parse(cause.ref.split('@')[1]) })
      assert.equal(inLineage([cause]), false)
    }
  }
})

test('a tap on a label an integration wrote fails, even on an item an agent filed', () => {
  const { integ } = integrationItem(s.db, alice.id)
  const c = convo()
  const item = fileItem(s.db, { userId: alice.id, ownerConvoId: c, deviceId: boxA.deviceId })
  // The integration's own comment (author 'agent', its device).
  const written = agentComment(s.db, { userId: alice.id, item, deviceId: integ.deviceId })
  assert.deepEqual(resolve([answers(item, { tap: 'Retry', replyTo: written.id })], c), { ok: false, why: WHY_INTEGRATION_LABEL })
  // A comment whose source is the integration, whichever device stored it.
  const relayed = agentComment(s.db, { userId: alice.id, item, deviceId: boxA.deviceId, source: integ.deviceId })
  assert.deepEqual(resolve([answers(item, { tap: 'Retry', replyTo: relayed.id })], c), { ok: false, why: WHY_INTEGRATION_LABEL })
  // A reply_to that names no comment of the item cannot be checked.
  assert.deepEqual(resolve([answers(item, { tap: 'Retry', replyTo: 'ic_gone' })], c), { ok: false, why: WHY_INTEGRATION_LABEL })
  // After a title edit, still the same.
  retitle(s.db, item)
  assert.deepEqual(resolve([answers(item, { tap: 'Retry', replyTo: written.id })], c), { ok: false, why: WHY_INTEGRATION_LABEL })
  // The agent's own buttons resolve.
  const own = agentComment(s.db, { userId: alice.id, item, deviceId: boxA.deviceId })
  assert.equal(resolve([answers(item, { tap: 'Retry', replyTo: own.id })], c).ok, true)
})

test('an integration\'s comment never resolves as item_reply or item_tap authority', () => {
  const { integ } = integrationItem(s.db, alice.id)
  const c = convo()
  const item = fileItem(s.db, { userId: alice.id, ownerConvoId: c, deviceId: boxA.deviceId })
  const written = agentComment(s.db, { userId: alice.id, item, deviceId: integ.deviceId, source: integ.deviceId })
  s.db.prepare('UPDATE item_comments SET meta=? WHERE id=?').run(JSON.stringify({ action: 'Retry' }), written.id)
  const ref = `item:${item.num}@${iso(written.at)}`
  assert.deepEqual(resolve([{ kind: 'item_reply', ref }], c), { ok: false, why: 'the item_reply cause is not a comment the user left on that item' })
  assert.deepEqual(resolve([{ kind: 'item_tap', ref }], c), { ok: false, why: 'the item_tap cause is not a tap the user left on that item' })
})

test('a spawn outcome whose spawn rests on such a reply fails', () => {
  const { item } = integrationItem(s.db, alice.id)
  const c = convo()
  moveItem(s.db, item, c)
  const id = `sp_${++n}`
  createSpawnRequest(s.db, { id, userId: alice.id, fromDeviceId: boxA.deviceId, fromConvoId: c, targetDeviceId: boxB.deviceId, workdir: '/w', task: 't', causes: [answers(item)], now: Date.now() - MIN })
  s.db.prepare("UPDATE agent_spawn_requests SET state='started' WHERE id=?").run(id)
  assert.deepEqual(resolve([{ kind: 'spawn_outcome', ref: `spawn:${id}` }], c), { ok: false, why: INTEGRATION_WHY })
})

test('the lineage scan finds such a reply in a cited spawn\'s causes and behind a hop', () => {
  const { item } = integrationItem(s.db, alice.id)
  const c = convo()
  const cause = answers(item, { tap: 'Retry' })
  // A cited spawn (spawn_outcome, or a spawned session's opening turn).
  const id = `sp-${++n}`
  createSpawnRequest(s.db, { id, userId: alice.id, fromDeviceId: boxA.deviceId, fromConvoId: c, targetDeviceId: boxB.deviceId, workdir: '/w', task: 't', causes: [said(c), cause], now: Date.now() })
  assert.equal(inLineage([said(c), { kind: 'spawn_outcome', ref: `spawn:${id}` }]), true)
  assert.equal(inLineage([{ kind: 'other', ref: `spawned:${id}` }]), true)
  // A carry-on the Coordinator sent on such a turn.
  const carry = recordCarryOn(s.db, { userId: alice.id, fromConvoId: c, targetConvoId: convo(), causes: [cause] })
  assert.equal(inLineage([{ kind: 'carry_on', ref: `carry_on:${carry}` }]), true)
  // A recorded room message posted on such a turn.
  s.db.prepare('INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, created_at) VALUES(?,?,?,?,?,1,?,?)')
    .run(alice.id, 'room:r-item@4', 'r-item', 4, c, JSON.stringify([said(c), cause]), Date.now())
  assert.equal(inLineage([{ kind: 'room_message', ref: 'room:r-item@4' }]), true)
  // After a title edit and a move, the same.
  retitle(s.db, item)
  moveItem(s.db, item, c)
  assert.equal(inLineage([{ kind: 'room_message', ref: 'room:r-item@4' }]), true)
})

test('each item lookup in the lineage scan spends one of its lookups', () => {
  const c = convo()
  const item = fileItem(s.db, { userId: alice.id, ownerConvoId: c, deviceId: boxA.deviceId })
  // Recorded room messages, each posted on a clean reply: one lookup for the
  // span, then two for every message (the hop, its item).
  const room = (count) => {
    const id = `r-budget-${++n}`
    for (let seq = 1; seq <= count; seq++) {
      s.db.prepare('INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, created_at) VALUES(?,?,?,?,?,1,?,?)')
        .run(alice.id, `room:${id}@${seq}`, id, seq, c, JSON.stringify([answers(item)]), Date.now())
    }
    return [{ kind: 'room_message', ref: `room:${id}@1-${count}` }]
  }
  assert.equal(inLineage(room(20)), false)
  // 1 + 40 * 2 lookups is past the budget of 64: not ruled clean.
  assert.equal(inLineage(room(40)), true)
})

// --- The callers --------------------------------------------------------------

// The consent fleet (test/consent-fleet.js): 'coord' is the Coordinator's
// conversation, 'ask' another session's, 'room' a room the asker owns.
async function itemFleet(t, opts) {
  const f = await fleet(t, opts)
  const db = f.s.db
  const clientId = db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='client'").get(f.alice.id).id
  const { integ, item } = integrationItem(db, f.alice.id)
  f.integ = integ
  f.item = item
  f.answers = (it, extra = {}) => userAnswers(db, { userId: f.alice.id, item: it, deviceId: clientId, ...extra })
  f.agentItem = (convoId) => fileItem(db, { userId: f.alice.id, ownerConvoId: convoId, deviceId: f.coordDev.deviceId })
  f.said = (convoId) => {
    const { seq } = append(db, { userId: f.alice.id, convoId, sender: 'user:alice', type: 'text', payload: { body: 'start a helper on opal' } })
    return { kind: 'user_message', ref: `${convoId}:${seq}` }
  }
  return f
}
function autoStart(f) {
  f.target.ws.on('message', (d) => {
    const x = JSON.parse(d)
    if (x.kind === 'rpc' && x.request?.method === 'start') {
      f.target.send({ op: 'agent_response', request_id: x.request.request_id, to_device_id: 0, ok: true, result: { convo_id: `child-${x.request.request_id}` } })
    }
  })
}
const approve = (f, kind, id) => answer(f, f.coordDev.token, { kind, id, decision: 'approve', reason: 'the user asked for it' })
const decline = (f, kind, id) => answer(f, f.coordDev.token, { kind, id, decision: 'decline', reason: 'not now' })
function refused(r) {
  assert.equal(r.status, 403)
  assert.deepEqual(r.json, { error: 'forbidden', detail: 'integration_ask', why: WHY_INTEGRATION_LINEAGE })
}

test('POST /consent/answer: the Coordinator\'s approval of a spawn resting on such a reply or tap is refused, its own or another session\'s, before and after the move', async (t) => {
  const f = await itemFleet(t)
  autoStart(f)
  // Another session's spawn, the item still in the feed.
  const fromFeed = await parkSpawn(f, { rid: 'q1', causes: [f.answers(f.item)] })
  refused(await approve(f, 'spawn', fromFeed))
  assert.equal(getSpawn(f.s.db, fromFeed).state, 'awaiting_user')
  // The Coordinator's own spawn, once the item is its own, retitled, and
  // mixed with the user's words.
  moveItem(f.s.db, f.item, 'coord')
  retitle(f.s.db, f.item)
  for (const [rid, causes] of [['q2', [f.answers(f.item, { tap: 'Retry' })]], ['q3', [f.said('coord'), f.answers(f.item)]]]) {
    const id = await parkSpawn(f, { rid, from: 'coord', ws: f.coord, causes })
    refused(await approve(f, 'spawn', id))
    assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  }
  // Handed over to another session, which asks.
  moveItem(f.s.db, f.item, 'ask')
  const handed = await parkSpawn(f, { rid: 'q4', causes: [f.answers(f.item, { tap: 'Retry' })] })
  refused(await approve(f, 'spawn', handed))
  // A reply on an item the Coordinator's agent filed is approved as before.
  const clean = await parkSpawn(f, { rid: 'q5', from: 'coord', ws: f.coord, causes: [f.answers(f.agentItem('coord'))] })
  assert.equal((await approve(f, 'spawn', clean)).status, 200)
  await f.coord.waitFor((x) => x.kind === 'spawn' && x.event === 'outcome' && x.request_id === clean)
})

test('POST /consent/answer: a chat ask resting on such a reply goes to the user', async (t) => {
  const f = await itemFleet(t)
  const key = `room/${f.targetDev.deviceId}`
  await parkInviteAsk(f, { causes: [f.answers(f.item)] })
  refused(await approve(f, 'chat', key))
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
  await decline(f, 'chat', key)
  moveItem(f.s.db, f.item, 'ask')
  await parkInviteAsk(f, { causes: [f.said('ask'), f.answers(f.item, { tap: 'Retry' })] })
  refused(await approve(f, 'chat', key))
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
})

test('POST /consent/answer: a transfer resting on such a tap goes to the user, even with Coordinator file approvals on', async (t) => {
  const f = await itemFleet(t)
  const db = f.s.db
  assert.equal((await f.s.http('/coordinator', { method: 'PUT', token: f.clientToken, body: { transfer_consent: true } })).status, 200)
  upsertConversation(db, { id: 'tgt', ownerUserId: f.alice.id, title: 'Reviewer', agentDeviceId: f.targetDev.deviceId })
  recordJoined(db, { convoId: 'room', agentDeviceId: f.targetDev.deviceId, initiatorDeviceId: f.askerDev.deviceId })
  db.prepare("UPDATE convo_agents SET target_convo_id='tgt' WHERE convo_id='room' AND agent_device_id=?").run(f.targetDev.deviceId)
  moveItem(db, f.item, 'ask')
  const send = async (name, causes) => {
    const r = await f.s.http('/transfers', {
      method: 'POST', token: f.askerDev.token,
      body: { room_id: 'room', from_convo_id: 'ask', name, size: 25, sha256: 'a'.repeat(64), content_type: 'text/plain', reason: 'the notes', scan: { verdict: 'clean', findings: [] }, causes },
    })
    assert.equal(r.status, 201)
    return r.json.transfer_id
  }
  const id = await send('a.txt', [f.answers(f.item, { tap: 'Retry' })])
  refused(await approve(f, 'transfer', id))
  assert.equal(getTransfer(db, id).consent, 'awaiting_user')
  const mixed = await send('b.txt', [f.said('ask'), f.answers(f.item)])
  refused(await approve(f, 'transfer', mixed))
})

test('ws.js: the Coordinator spawn auto-approval skips an ask resting on such a reply', async (t) => {
  const f = await itemFleet(t)
  autoStart(f)
  setAutoApproveCoordinatorSpawns(f.s.db, f.alice.id, true)
  moveItem(f.s.db, f.item, 'coord')
  const held = await parkSpawn(f, { rid: 'a1', from: 'coord', ws: f.coord, causes: [f.answers(f.item)] })
  await settle()
  assert.equal(getSpawn(f.s.db, held).state, 'awaiting_user')
  // The same ask on an agent's item is approved at once.
  const auto = await parkSpawn(f, { rid: 'a2', from: 'coord', ws: f.coord, causes: [f.answers(f.agentItem('coord'))] })
  await f.coord.waitFor((x) => x.kind === 'spawn' && x.event === 'outcome' && x.request_id === auto)
  assert.equal(getSpawn(f.s.db, auto).state, 'started')
})

test('consent-own-ask.js: the Coordinator\'s own ask resting on such a reply is unverified', async (t) => {
  // POST /consent/answer refuses such an ask on its lineage first, so the
  // own-ask check is called here as that route calls it.
  const f = await itemFleet(t)
  moveItem(f.s.db, f.item, 'coord')
  retitle(f.s.db, f.item)
  const who = { kind: 'agent', userId: f.alice.id, deviceId: f.coordDev.deviceId, name: 'coord-box' }
  const own = (causes) => verifyOwnAsk({ db: f.s.db }, {
    who, convoId: 'coord', reason: 'the user asked',
    ask: { kind: 'spawn', id: 'sp_x', own: true, askConvoId: 'coord', causes: JSON.stringify(causes), createdAt: Date.now() },
  })
  for (const causes of [[f.answers(f.item)], [f.answers(f.item, { tap: 'Retry' })], [f.said('coord'), f.answers(f.item)]]) {
    assert.deepEqual(await own(causes), { ok: false, status: 403, body: { error: 'forbidden', detail: 'own_ask_unverified', why: INTEGRATION_WHY } })
  }
  const clean = await own([f.answers(f.agentItem('coord'))])
  assert.equal(clean.ok, true)
  assert.equal(clean.root.kind, 'item')
})

test('memory: a write resting on such a reply becomes a proposal', async (t) => {
  const f = await itemFleet(t)
  moveItem(f.s.db, f.item, 'coord')
  const who = { kind: 'agent', userId: f.alice.id, deviceId: f.coordDev.deviceId }
  const needs = (causes) => needsUserAnswer(f.s.db, who, { convoId: 'coord', causes })
  assert.equal(needs([f.answers(f.item)]), INTEGRATION_WHY)
  assert.equal(needs([f.said('coord'), f.answers(f.item, { tap: 'Retry' })]), INTEGRATION_WHY)
  assert.equal(needs([f.answers(f.agentItem('coord'))]), null)
  // Through the route: the write waits for the user as a proposal.
  const put = (name, causes) => f.s.http(`/memories/${name}`, { method: 'PUT', token: f.coordDev.token, body: { description: 'Never deploy on Fridays.', convo_id: 'coord', causes } })
  const r = await put('from-integration', [f.answers(f.item)])
  assert.equal(r.status, 202)
  assert.equal(f.s.db.prepare("SELECT state FROM memory_proposals WHERE name='from-integration'").get().state, 'pending')
  assert.equal((await put('from-agent-item', [f.answers(f.agentItem('coord'))])).status, 201)
})

test('session-control: a carry-on to a user-only box resting on such a tap is refused', async (t) => {
  const f = await itemFleet(t)
  upsertConversation(f.s.db, { id: 'tgt', ownerUserId: f.alice.id, title: 'work', agentDeviceId: f.targetDev.deviceId })
  setDeviceConsentUserOnly(f.s.db, f.targetDev.deviceId, true)
  moveItem(f.s.db, f.item, 'coord')
  const carryOn = (rid, causes) => f.coord.send({ op: 'session_control', request_id: rid, from_convo_id: 'coord', target_convo_id: 'tgt', action: 'carry_on', message: 'carry on', causes })
  for (const [rid, causes] of [['s1', [f.answers(f.item, { tap: 'Retry' })]], ['s2', [f.said('coord'), f.answers(f.item)]]]) {
    carryOn(rid, causes)
    const err = await f.coord.waitFor((x) => x.kind === 'control' && x.op === 'error' && x.ref === 'session_control' && x.request_id === rid)
    assert.deepEqual([err.code, err.detail, err.why], ['forbidden', 'user_only', WHY_CARRY_ON_USER_ONLY])
  }
  assert.equal(f.target.frames.some((x) => x.kind === 'rpc' && x.request?.method === 'session_control'), false)
  // A tap on the Coordinator's own item goes.
  carryOn('s3', [f.answers(f.agentItem('coord'), { tap: 'Retry' })])
  const req = await f.target.waitFor((x) => x.kind === 'rpc' && x.request?.method === 'session_control')
  f.target.send({ op: 'agent_response', request_id: req.request.request_id, to_device_id: 0, ok: true, result: { applied: 'now' } })
  await f.coord.waitFor((x) => x.kind === 'session_control' && x.event === 'result' && x.request_id === 's3')
})

test('routines-http.js: a routine write resting on such a reply is unverified', async (t) => {
  const f = await itemFleet(t)
  moveItem(f.s.db, f.item, 'coord')
  const post = (name, causes) => f.s.http('/routines', {
    method: 'POST', token: f.coordDev.token,
    body: { convo_id: 'coord', causes, name, title: 'Daily sweep', schedule: '5 7 * * *', prompt: `Routine ${name}: sweep.` },
  })
  for (const causes of [[f.answers(f.item)], [f.said('coord'), f.answers(f.item, { tap: 'Retry' })]]) {
    const r = await post('build-sweep', causes)
    assert.deepEqual({ status: r.status, json: r.json }, { status: 403, json: { error: 'forbidden', detail: 'routine_write_unverified', why: INTEGRATION_WHY } })
  }
  assert.equal((await post('build-sweep', [f.answers(f.agentItem('coord'))])).status, 201)
})
