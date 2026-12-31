// MATRON_GOOGLE_SHARE as a list of user names: two people, one covered.
import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { setDeviceFeatures } from '../src/db.js'
import { parseGoogleShareSwitch } from '../src/docs-google-schema.js'
import { append, upsertConversation } from '../src/journal.js'
import { notifyBadge } from '../src/notify.js'
import { makeWsClient, startTestServer } from './helpers.js'
import { makeFakeGoogleHelper, studioAccount } from './support/fake-google-helper.js'

const id = () => randomUUID()
const FEATURE = 'google_docs_share_v1'

async function world(t) {
  const helper = await makeFakeGoogleHelper()
  const dir = await mkdtemp(join(tmpdir(), 'matron-google-names-'))
  let at = Date.now(), server = null
  const h = { helper, now: () => at, clock: ms => { at += ms } }
  h.restart = async googleShare => {
    await server?.close()
    server = h.s = await startTestServer({ dbPath: join(dir, 'journal.sqlite'), googleShare,
      googleHelper: { ...helper.config, now: h.now } })
  }
  t.after(async () => { await server?.close(); await helper.close(); await rm(dir, { recursive: true, force: true }) })
  await h.restart('1')
  h.call = (who, path, method = 'GET', body = null, device = who.client) =>
    h.s.http(path, { method, token: device.token, body })

  const person = async name => {
    const user = await createUser(h.s.db, name, 'sample-password')
    const who = { id: user.id, client: createClientDevice(h.s.db, user.id, 'phone'),
      agent: createAgent(h.s.db, user.id, 'desk'), chat: name + '-chat' }
    setDeviceFeatures(h.s.db, who.agent.deviceId, ['docs', FEATURE])
    upsertConversation(h.s.db, { id: who.chat, ownerUserId: who.id, agentDeviceId: who.agent.deviceId, agentKind: 'claude' })
    who.newDoc = async () => (await h.call(who, `/conversations/${who.chat}/docs`, 'POST',
      { title: 'Spring proposal', markdown: 'Photos and posters.', mutation_key: id() }, who.agent)).json.doc
    return who
  }
  h.alice = await person('alice')
  h.bob = await person('bob')
  return h
}

// Connect, up to the point where Google sends the browser back.
async function signIn(h, who) {
  const reply = await fetch(h.s.base + '/google/accounts/connect', { method: 'POST',
    headers: { authorization: 'Bearer ' + who.client.token, 'content-type': 'application/json' },
    body: JSON.stringify({ request_id: id() }) })
  assert.equal(reply.status, 202)
  const cookie = reply.headers.get('set-cookie').split(';')[0]
  const task = await h.helper.run((await reply.json()).op.op_id)
  assert.equal(task.result.status, 204)
  return { state: task.state, cookie }
}
const callback = (h, { state, cookie }, who) => fetch(`${h.s.base}/google/callback?state=${state}&code=sample-code`,
  { redirect: 'manual', headers: { cookie, ...(who && { authorization: 'Bearer ' + who.client.token }) } })

async function queueShare(h, who, doc) {
  const reply = await h.call(who, `/docs/${doc.id}/google`, 'POST', { request_id: id(), version: 1,
    account_id: studioAccount.id, format: 'doc', people: [{ email: 'carol@example.com', role: 'reader' }],
    anyone: null, notify: false, message: null })
  assert.equal(reply.status, 202, JSON.stringify(reply.json))
  return reply.json.op.op_id
}
const askShare = (h, who, doc) => h.call(who, `/conversations/${who.chat}/docs/${doc.id}/google/share-ask`, 'POST',
  { contact: 'dana@example.com', mutation_key: id() }, who.agent)
const askRow = (h, doc) => h.s.db.prepare(`SELECT a.state,a.item_id,i.state AS item FROM google_asks a
  JOIN items i ON i.id=a.item_id WHERE a.doc_id=?`).get(doc.id)
const eventCount = (h, who) => h.s.db.prepare('SELECT count(*) FROM events WHERE user_id=?').pluck().get(who.id)

async function hello(t, h, device, cursor) {
  const socket = await makeWsClient(h.s.base, { token: device.token, cursor, hello: { features: [FEATURE] } })
  t.after(() => socket.close())
  const ok = await socket.waitFor(f => f.op === 'hello_ok')
  return { socket, offered: ok.features?.[FEATURE] === true }
}

async function surfaces(t, h, who) {
  const doc = h.s.db.prepare('SELECT id FROM docs WHERE user_id=? LIMIT 1').get(who.id)
  return {
    web: (await hello(t, h, who.client)).offered,
    agent: (await hello(t, h, who.agent)).offered,
    accounts: (await h.call(who, '/google/accounts')).status,
    document: (await h.call(who, `/docs/${doc.id}/google`)).status,
    cards: (await h.call(who, '/docs/google-feedback-cards')).status,
    agentFlags: !!(await h.call(who, `/conversations/${who.chat}/docs`, 'GET', null, who.agent)).json.can_ask_google_share,
    ask: (await askShare(h, who, await who.newDoc())).status,
  }
}
const ON = { web: true, agent: true, accounts: 200, document: 200, cards: 200, agentFlags: true, ask: 202 }
const OFF = { web: false, agent: false, accounts: 404, document: 404, cards: 404, agentFlags: false, ask: 404 }

test('the switch reads 1, on, 0, off, empty and a list of names', () => {
  for (const raw of ['1', 'on', ' ON ', true]) assert.equal(parseGoogleShareSwitch(raw).mode, 'on', String(raw))
  for (const raw of [undefined, '', '0', 'off', 'OFF', false]) assert.equal(parseGoogleShareSwitch(raw).mode, 'off', String(raw))
  assert.deepEqual(parseGoogleShareSwitch('alice, bob,,'), { mode: 'list', names: ['alice', 'bob'] })
})

test('a list covers only its people; on covers everybody; off and unknown names cover nobody', async t => {
  const h = await world(t)
  for (const who of [h.alice, h.bob]) await who.newDoc()
  for (const [value, alice, bob] of [['alice', ON, OFF], ['on', ON, ON], ['1', ON, ON],
    ['0', OFF, OFF], ['off', OFF, OFF], ['', OFF, OFF], ['carol', OFF, OFF]]) {
    await h.restart(value)
    assert.deepEqual(await surfaces(t, h, h.alice), alice, `alice with "${value}"`)
    assert.deepEqual(await surfaces(t, h, h.bob), bob, `bob with "${value}"`)
  }
})

test('the sign-in return only works for a covered person', async t => {
  const h = await world(t)
  const alice = await signIn(h, h.alice), bob = await signIn(h, h.bob)
  await h.restart('alice')
  assert.equal((await callback(h, bob)).status, 404)
  assert.equal((await callback(h, bob, h.bob)).status, 404)
  assert.equal((await callback(h, alice, h.bob)).status, 404)
  assert.equal(h.helper.callbacks.length, 0)
  assert.equal((await callback(h, alice, h.alice)).status, 303)
})

test('share asks, cards, counts and pushes of a person no longer covered are as with sharing off', async t => {
  const h = await world(t)
  const [kept, open, cancelled] = [await h.alice.newDoc(), await h.bob.newDoc(), await h.bob.newDoc()]
  for (const [who, doc] of [[h.alice, kept], [h.bob, open], [h.bob, cancelled]]) {
    assert.equal((await askShare(h, who, doc)).status, 202)
  }
  // Cancelled by a trigger, its card not yet closed.
  h.s.db.prepare("UPDATE google_asks SET state='cancelled' WHERE doc_id=?").run(cancelled.id)
  for (const who of [h.alice, h.bob]) {
    append(h.s.db, { userId: who.id, convoId: who.chat, sender: 'journal', type: 'text', payload: { body: 'last' } })
  }
  const before = eventCount(h, h.bob)
  await h.restart('alice')

  assert.deepEqual([askRow(h, kept).state, askRow(h, kept).item], ['open', 'open'])
  assert.deepEqual([askRow(h, open).state, askRow(h, open).item], ['cancelled', 'closed'])
  // No closing marker, so no card and no push.
  assert.equal(askRow(h, cancelled).item, 'open')
  assert.equal(eventCount(h, h.bob), before)
  assert.equal(notifyBadge(h.s.db, h.bob.id), 0)
  assert.equal(notifyBadge(h.s.db, h.alice.id), 1)
  assert.deepEqual((await h.call(h.bob, '/items')).json.items, [])
  assert.equal((await h.call(h.alice, '/items')).json.items.length, 1)
  assert.equal((await h.call(h.bob, '/items/' + askRow(h, cancelled).item_id)).status, 404)
  assert.equal((await h.call(h.alice, '/items/' + askRow(h, kept).item_id)).status, 200)

  const marker = f => f.kind === 'journal' && f.payload?.consent === 'doc_google_share_ask'
  for (const [who, seen] of [[h.alice, true], [h.bob, false]]) {
    const { socket } = await hello(t, h, who.client, 0)
    await socket.waitFor(f => f.payload?.body === 'last')
    assert.equal(socket.frames.some(marker), seen)
  }
})

test('background work for a person no longer covered stops asking Google', async t => {
  const h = await world(t)
  const files = {}, queued = {}, claimed = {}, sent = {}, docs = {}
  for (const [name, who] of [['alice', h.alice], ['bob', h.bob]]) {
    assert.equal((await callback(h, await signIn(h, who))).status, 303)
    docs[name] = await who.newDoc()
    sent[name] = await queueShare(h, who, docs[name])
    files[name] = (await h.helper.run(sent[name])).data.file_id
    claimed[name] = await h.helper.begin(await queueShare(h, who, await who.newDoc()))
    queued[name] = await queueShare(h, who, await who.newDoc())
    await h.helper.wakeFor(queued[name])
  }
  const queuedWire = (await h.helper.get(queued.bob)).json
  // A settled operation the helper has not yet been told about.
  h.s.db.prepare("UPDATE google_ops SET resolved_by='owner',resolution_notified=NULL,finished_at=? WHERE op_id=?")
    .run(h.now(), sent.bob)
  await h.restart('alice')
  const reads = h.helper.reads.length, woken = h.helper.wakeups.length

  await h.s.googleFeedbackSweep()
  h.clock(17 * 60_000)
  // The clock also expired the queued shares; put them back.
  h.s.db.prepare("UPDATE google_ops SET expires_at=? WHERE state='queued'").run(h.now() + 600_000)
  await h.s.googleFeedbackSweep()
  await h.call(h.bob, `/docs/${docs.bob.id}`)
  await wait(1300)
  const asked = h.helper.reads.slice(reads)
  assert.ok(asked.some(r => r.file_id === files.alice))
  assert.deepEqual(asked.filter(r => r.owner_id === String(h.bob.id)), [])
  const wakeups = h.helper.wakeups.slice(woken).map(w => w.op_id)
  assert.ok(wakeups.includes(queued.alice))
  assert.ok(!wakeups.includes(queued.bob) && !wakeups.includes(sent.bob), wakeups.join())

  assert.deepEqual((await h.helper.get(queued.bob)).json, { error: 'invalid_state' })
  assert.deepEqual((await h.helper.claim(queuedWire)).json, { error: 'invalid_state' })
  // What the helper had already claimed, it can still finish.
  const { op, claimId } = claimed.bob
  assert.equal((await h.helper.submit(op, claimId, 'failed', null, { code: 'offline', retry_after_ms: null, email: null })).status, 204)

  // A deleted document's recovery card is made for the covered person only.
  h.s.db.prepare('UPDATE google_doc_state SET deleted_at=?').run(h.now())
  await h.s.googleFeedbackSweep()
  const cards = who => h.s.db.prepare("SELECT count(*) FROM items WHERE user_id=? AND consent='doc_google_feedback'")
    .pluck().get(who.id)
  assert.deepEqual([cards(h.alice), cards(h.bob)], [1, 0])
})
