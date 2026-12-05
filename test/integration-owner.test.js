import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { setDeviceFeatures } from '../src/db.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'
import { runStaleAwaiting, staleCandidates } from '../src/stale-awaiting.js'
import { WHY_INTEGRATION_LINEAGE } from '../src/cause-hops.js'
import { getSpawn } from '../src/spawns.js'
import { getParticipant } from '../src/participants.js'
import { fleet, parkSpawn, parkInviteAsk, answer } from './consent-fleet.js'

// Who owns an integration's item once the user acts on it, and what that
// changes elsewhere (spec: integration identities §5.2, §5.4; AC 16, 25
// and 27 cases that need the real feed and safety net).

const ALL = ['messages', 'notices', 'questions', 'update_own']
const FRAMING = ['integration_framing']
const HOUR = 3600000
const iso = (ms) => new Date(ms).toISOString()
let ipSeq = 0
const freshIp = () => `203.0.113.${++ipSeq % 250 + 1}`

// An integration with a real token for `userId`. → {integ, file(body)}
function integrationOf(s, userId) {
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const token = newIntegrationToken()
  const integ = insertIntegration(s.db, { userId, slug: 'ci', displayName: 'CI', scopes: ALL, tokenHash: hashIntegrationToken(token) })
  const file = async (body) => {
    const r = await s.http('/integration/v1/items', { method: 'POST', token, body, headers: { 'cf-connecting-ip': freshIp() } })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json
  }
  return { integ, file }
}

// --- the stale-awaiting sweep ------------------------------------------------

test('the stale-awaiting sweep leaves a pending_owner item alone, hands it back once the flag clears, and never sees a feed-owned item awaiting the user', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const phone = (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'alice-phone' } })).json
  const { integ, file } = integrationOf(s, alice.id)
  const answered = await file({ kind: 'question', title: 'Retry the deploy?', actions: ['Retry'] })
  const unanswered = await file({ kind: 'notice', title: 'Backup done' })
  // No Coordinator at all: the reply waits as pending_owner.
  const r = await s.http(`/items/${answered.id}/comments`, { method: 'POST', token: phone.token, body: { body: 'yes, retry' } })
  assert.equal(r.json.forwarded, false)
  const row = (id) => s.db.prepare('SELECT * FROM items WHERE id=?').get(id)
  assert.equal(row(answered.id).awaiting, 'agent')
  assert.equal(row(answered.id).origin_convo_id, integ.feedConvoId)
  assert.equal(row(answered.id).pending_owner, 1)
  // Quiet for 13 hours.
  const then = Date.now() - 13 * HOUR
  s.db.prepare('UPDATE items SET created_at=?, updated_at=?').run(then, then)
  s.db.prepare('UPDATE item_comments SET created_at=?').run(then)
  const sweep = () => runStaleAwaiting({ db: s.db, hub: s.hub, log: { error() {}, log() {} } })
  assert.equal(sweep(), 0, 'pending_owner: left alone')
  assert.equal(row(answered.id).awaiting, 'agent')
  // Its hold is the flag, not a label: with the flag cleared, the feed (an
  // integration with no connection) is an unreachable owner.
  s.db.prepare('UPDATE items SET pending_owner=0 WHERE id=?').run(answered.id)
  assert.equal(sweep(), 1)
  assert.equal(row(answered.id).awaiting, 'user')
  // A feed-owned item awaiting the user is never a candidate.
  assert.equal(row(unanswered.id).awaiting, 'user')
  const ids = staleCandidates(s.db, Date.now(), 0).map((c) => c.id)
  assert.equal(ids.includes(unanswered.id), false)
})

// --- authority after the real safety net (AC 16, 27) -------------------------

// The consent fleet, its Coordinator's box framing, and an integration.
async function netFleet(t) {
  const f = await fleet(t)
  setDeviceFeatures(f.s.db, f.coordDev.deviceId, FRAMING)
  Object.assign(f, integrationOf(f.s, f.alice.id))
  f.target.ws.on('message', (d) => {
    const x = JSON.parse(d)
    if (x.kind === 'rpc' && x.request?.method === 'start') {
      f.target.send({ op: 'agent_response', request_id: x.request.request_id, to_device_id: 0, ok: true, result: { convo_id: `child-${x.request.request_id}` } })
    }
  })
  // The user acts through the route; the Coordinator's bridge gets the
  // turn, and stamps its cause from the marker as a bridge does.
  f.act = async (itemId, body) => {
    const r = await f.s.http(`/items/${itemId}/comments`, { method: 'POST', token: f.clientToken, body })
    assert.equal(r.status, 201)
    assert.equal(r.json.forwarded, true)
    const turn = await f.coord.waitFor((x) => x.kind === 'journal' && x.payload?.comment?.id === r.json.comment.id)
    assert.equal(turn.convo_id, 'coord')
    assert.equal(turn.payload.integration_root, true)
    return { kind: body.action ? 'item_tap' : 'item_reply', ref: `item:${turn.payload.num}@${iso(turn.payload.comment.created_at)}` }
  }
  return f
}
const approve = (f, kind, id) => answer(f, f.coordDev.token, { kind, id, decision: 'approve', reason: 'the user asked for it' })
function refused(r) {
  assert.equal(r.status, 403)
  assert.deepEqual(r.json, { error: 'forbidden', detail: 'integration_ask', why: WHY_INTEGRATION_LINEAGE })
}

test('a reply on a feed-owned item moves it, is the Coordinator\'s turn, and a spawn citing it is refused for the Coordinator\'s approval', async (t) => {
  const f = await netFleet(t)
  const q = await f.file({ kind: 'question', title: 'Deploy failed: spin up a helper?', actions: ['Spin one up', 'No'] })
  const reply = await f.act(q.id, { body: 'yes, start a helper on opal' })
  assert.equal(f.s.db.prepare('SELECT origin_convo_id FROM items WHERE id=?').get(q.id).origin_convo_id, 'coord')
  const fromReply = await parkSpawn(f, { rid: 's1', from: 'coord', ws: f.coord, causes: [reply] })
  refused(await approve(f, 'spawn', fromReply))
  assert.equal(getSpawn(f.s.db, fromReply).state, 'awaiting_user')
  // A tap on the same item, after the move.
  const tap = await f.act(q.id, { action: 'Spin one up' })
  assert.equal(tap.kind, 'item_tap')
  const fromTap = await parkSpawn(f, { rid: 's2', from: 'coord', ws: f.coord, causes: [tap] })
  refused(await approve(f, 'spawn', fromTap))
  assert.equal(getSpawn(f.s.db, fromTap).state, 'awaiting_user')
})

test('a chat ask resting on a reply the safety net delivered goes to the user', async (t) => {
  const f = await netFleet(t)
  const n = await f.file({ kind: 'notice', title: 'Review requested on the release branch' })
  const reply = await f.act(n.id, { body: 'get someone to review it' })
  await parkInviteAsk(f, { causes: [reply] })
  const key = `room/${f.targetDev.deviceId}`
  refused(await approve(f, 'chat', key))
  assert.equal(getParticipant(f.s.db, 'room', f.targetDev.deviceId).state, 'awaiting_user')
})

test('pointer change to a conversation with no agent leaves the items where they are', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  setDeviceFeatures(s.db, box.deviceId, FRAMING)
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
  upsertConversation(s.db, { id: 'notes', ownerUserId: alice.id, title: 'Notes' })
  setCoordinatorConvoId(s.db, alice.id, 'coord')
  const phone = (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'alice-phone' } })).json
  const { file } = integrationOf(s, alice.id)
  const q = await file({ kind: 'question', title: 'Ok?', actions: ['Ok'] })
  assert.equal((await s.http(`/items/${q.id}/comments`, { method: 'POST', token: phone.token, body: { action: 'Ok' } })).json.forwarded, true)
  assert.equal((await s.http('/coordinator', { method: 'PUT', token: phone.token, body: { convo_id: 'notes' } })).status, 200)
  assert.equal(s.db.prepare('SELECT origin_convo_id FROM items WHERE id=?').get(q.id).origin_convo_id, 'coord')
})
