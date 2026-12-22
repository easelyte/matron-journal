// Which stored approvals an agent device is shown (src/approval-present.js).
// No route can enrol a passkey yet, so these tests make one by marking a
// second enrolled key as a passkey after it has signed a tap: what is stored
// is then exactly what a passkey tap will leave behind (a comment with an
// approval whose key is of kind 'passkey').
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { makeWsClient } from './helpers.js'
import { startWithKey, signIn, enrolKeyByPassword, signTap, signAccount } from './approval-helpers.js'
import { createAgent, createUser } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { hasActiveKey, approvalKeyIdOfDevice, requireApproval } from '../src/approval-keys.js'
import {
  presentStoredApproval, parseApprovalKinds, announceApprovalKinds, forgetApprovalKinds, deviceUnderstandsKind, frameNeedsApprovalShaping,
} from '../src/approval-present.js'

const asPasskey = (s, keyId) => s.db.prepare("UPDATE approval_keys SET kind='passkey', rp_id='chat.example', origin='https://chat.example', backup_eligible=0, backed_up=0, sign_count=0 WHERE key_id=?").run(keyId)

// alice with an enclave key on her phone and a second key on a browser
// device, a box with one conversation, and a step-up question from the box.
async function world(t) {
  const base = await startWithKey(t)
  const { s, alice } = base
  const browser = signIn(s, alice.id, 'browser')
  const browserKey = await enrolKeyByPassword(s, { token: browser.token, userId: alice.id, secret: base.secret, name: 'browser' })
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: box.deviceId })
  const sockets = []
  t.after(() => { for (const w of sockets) { try { w.close() } catch { /* closed */ } } })
  const connect = async (token, hello = {}, cursor = null) => {
    const w = await makeWsClient(s.base, { token, cursor, hello })
    sockets.push(w)
    await w.waitFor((f) => f.op === 'hello_ok')
    return w
  }
  const ask = async () => (await s.http('/items', { method: 'POST', token: box.token, body: { convo_id: 'c1', kind: 'question', title: 'Go?', body: 'b', actions: ['Yes', 'No'], step_up: true } })).json.item
  // A signed tap by `who` ({token, key}); → the stored comment.
  const tap = async (item, who, action = 'Yes') => {
    const approval = await signTap(s, { token: who.token, key: who.key, item, action })
    const r = await s.http(`/items/${item.id}/comments`, { method: 'POST', token: who.token, body: { action, approval } })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json.comment
  }
  const read = async (token, item) => (await s.http(`/items/${item.id}`, { token })).json
  const markerOf = (w, commentId) => w.journal().find((f) => f.type === 'item' && f.payload.comment?.id === commentId)
  return { ...base, browser: { ...browser, key: browserKey }, phone: { token: base.token, key: base.key }, box, connect, ask, tap, read, markerOf }
}

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms))

test('parseApprovalKinds keeps the known kinds and nothing else', () => {
  assert.deepEqual([...parseApprovalKinds(['enclave', 'passkey'])], ['enclave', 'passkey'])
  assert.deepEqual([...parseApprovalKinds(['passkey', 'passkey', 'laser', 5, null])], ['passkey'])
  for (const raw of [undefined, null, 'passkey', { passkey: true }, 7, []]) assert.equal(parseApprovalKinds(raw).size, 0)
})

test('a device understands a kind only while every live connection of it announced the kind', () => {
  const db = {}
  const a = {}, b = {}
  assert.equal(deviceUnderstandsKind(db, 5, 'passkey'), false, 'no connection')
  announceApprovalKinds(db, 5, a, ['enclave', 'passkey'])
  assert.equal(deviceUnderstandsKind(db, 5, 'passkey'), true)
  assert.equal(deviceUnderstandsKind(db, 6, 'passkey'), false, 'another device')
  assert.equal(deviceUnderstandsKind({}, 5, 'passkey'), false, 'another database')
  announceApprovalKinds(db, 5, b, [])
  assert.equal(deviceUnderstandsKind(db, 5, 'passkey'), false, 'a second socket that did not announce it')
  forgetApprovalKinds(db, 5, b)
  assert.equal(deviceUnderstandsKind(db, 5, 'passkey'), true)
  announceApprovalKinds(db, 5, a, ['enclave'])
  assert.equal(deviceUnderstandsKind(db, 5, 'passkey'), false, 'a later announcement replaces the earlier one')
  forgetApprovalKinds(db, 5, a)
  assert.equal(deviceUnderstandsKind(db, 5, 'passkey'), false)
  assert.equal(deviceUnderstandsKind(db, null, 'passkey'), false)
})

test('presentStoredApproval: the concrete target', async (t) => {
  const w = await world(t)
  const { s } = w
  const item = await w.ask()
  const stored = await w.tap(item, w.browser)
  asPasskey(s, w.browser.key.keyId)
  const marker = { id: stored.id, action: 'Yes', signed: true, key_id: w.browser.key.keyId }
  const agent = { kind: 'agent', deviceId: w.box.deviceId }

  // A passkey-signed comment presented to an agent device without the
  // capability comes out with no approval, signed or key_id.
  const hidden = presentStoredApproval(s.db, stored, agent)
  assert.equal(hidden.approval, null)
  assert.equal(hidden.id, stored.id)
  assert.equal(hidden.action, 'Yes')
  const hiddenMarker = presentStoredApproval(s.db, marker, agent)
  assert.deepEqual(hiddenMarker, { id: stored.id, action: 'Yes', journal_verified: 'passkey' })
  assert.equal(frameNeedsApprovalShaping(s.db, { type: 'item', payload: { comment: marker } }), true)

  // One of the owner's apps always gets it unchanged.
  assert.equal(presentStoredApproval(s.db, stored, { kind: 'client' }), stored)
  assert.equal(presentStoredApproval(s.db, marker, { kind: 'client' }), marker)

  // An agent that announced the kind on a live connection gets it.
  const conn = {}
  announceApprovalKinds(s.db, w.box.deviceId, conn, ['enclave', 'passkey'])
  assert.equal(presentStoredApproval(s.db, stored, agent), stored)
  assert.equal(presentStoredApproval(s.db, marker, agent), marker)
  // Another agent device does not, and neither does any reader that is
  // neither a client nor an agent, whatever is announced.
  assert.equal(presentStoredApproval(s.db, stored, { kind: 'agent', deviceId: w.box.deviceId + 100 }).approval, null)
  for (const kind of ['federation', 'org_peer', 'handover_copy', 'something_new', undefined]) {
    assert.equal(presentStoredApproval(s.db, stored, { kind, deviceId: w.box.deviceId }).approval, null, String(kind))
  }
  forgetApprovalKinds(s.db, w.box.deviceId, conn)
  assert.equal(presentStoredApproval(s.db, stored, agent).approval, null, 'gone with the connection')

  // A key the journal cannot name, or an approval it cannot read, is hidden.
  const unknown = { ...stored, approval: { statement: JSON.stringify({ key_id: 'f'.repeat(64) }), signature: 'x' } }
  assert.equal(presentStoredApproval(s.db, unknown, agent).approval, null)
  assert.equal(presentStoredApproval(s.db, { ...stored, approval: { statement: 'not json', signature: 'x' } }, agent).approval, null)
  assert.deepEqual(presentStoredApproval(s.db, { id: 'c', signed: true }, agent), { id: 'c' })

  // An enclave key's tap, and a comment with no signed tap, are untouched for everyone.
  const phoneTap = await w.tap(await w.ask(), w.phone)
  assert.equal(presentStoredApproval(s.db, phoneTap, agent), phoneTap)
  const phoneMarker = { id: phoneTap.id, signed: true, key_id: w.key.keyId }
  assert.equal(presentStoredApproval(s.db, phoneMarker, agent), phoneMarker)
  assert.equal(frameNeedsApprovalShaping(s.db, { type: 'item', payload: { comment: phoneMarker } }), false)
  const plain = { id: 'c', body: 'hello', approval: null }
  assert.equal(presentStoredApproval(s.db, plain, agent), plain)
  assert.equal(presentStoredApproval(s.db, null, agent), null)
})

test('journal_verified: the journal vouches for a live passkey\'s tap to an ordinary box of the same account, and to nobody else', async (t) => {
  const w = await world(t)
  const { s } = w
  const item = await w.ask()
  const stored = await w.tap(item, w.browser)
  asPasskey(s, w.browser.key.keyId)
  const keyId = w.browser.key.keyId
  const marker = { id: stored.id, action: 'Yes', signed: true, key_id: keyId }
  const agent = { kind: 'agent', deviceId: w.box.deviceId }
  const mark = (comment, reader = agent) => presentStoredApproval(s.db, comment, reader).journal_verified

  // The mark, on the read and on the marker, with nothing an older bridge
  // would read as a signature.
  const read = presentStoredApproval(s.db, stored, agent)
  assert.equal(read.journal_verified, 'passkey')
  assert.equal(read.approval, null)
  assert.deepEqual(presentStoredApproval(s.db, marker, agent), { id: stored.id, action: 'Yes', journal_verified: 'passkey' })

  // Never for anything but a real agent device.
  for (const reader of [{ kind: 'federation' }, { kind: 'org_peer', deviceId: w.box.deviceId }, { kind: 'something_new', deviceId: w.box.deviceId }, { kind: 'agent' }, { kind: 'agent', deviceId: w.box.deviceId + 100 }, { kind: 'agent', deviceId: w.browser.deviceId }, null, {}]) {
    assert.equal(mark(stored, reader), undefined, String(JSON.stringify(reader)))
    assert.equal(mark(marker, reader), undefined, String(JSON.stringify(reader)))
  }
  // A client is given the comment as stored: no mark there either.
  assert.equal(presentStoredApproval(s.db, stored, { kind: 'client' }), stored)

  // Never for another account's box.
  const bob = await createUser(s.db, 'bob', 'pw-bob-123456')
  const bobBox = createAgent(s.db, bob.id, 'box-b')
  assert.equal(mark(stored, { kind: 'agent', deviceId: bobBox.deviceId }), undefined)

  // A box that announced the kind gets the approval itself and no mark.
  const conn = {}
  announceApprovalKinds(s.db, w.box.deviceId, conn, ['enclave', 'passkey'])
  assert.equal(presentStoredApproval(s.db, stored, agent), stored)
  assert.equal(mark(marker), undefined)
  forgetApprovalKinds(s.db, w.box.deviceId, conn)

  // A protected box, or one in locked mode, acts on what it checks itself.
  s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(w.box.deviceId)
  assert.equal(mark(stored), undefined)
  assert.equal(mark(marker), undefined)
  s.db.prepare('UPDATE devices SET protected=0, locked=? WHERE id=?').run(JSON.stringify({ on: true, until: null, lockdown_until: null }), w.box.deviceId)
  assert.equal(mark(stored), undefined)
  s.db.prepare('UPDATE devices SET locked=NULL WHERE id=?').run(w.box.deviceId)
  assert.equal(mark(stored), 'passkey')

  // Only while the passkey is live and not suspended, judged when read.
  s.db.prepare('UPDATE approval_keys SET suspended_at=? WHERE key_id=?').run(Date.now(), keyId)
  assert.equal(mark(stored), undefined)
  assert.equal(mark(marker), undefined)
  s.db.prepare('UPDATE approval_keys SET suspended_at=NULL, revoked_at=? WHERE key_id=?').run(Date.now(), keyId)
  assert.equal(mark(stored), undefined)
  s.db.prepare('UPDATE approval_keys SET revoked_at=NULL WHERE key_id=?').run(keyId)
  assert.equal(mark(stored), 'passkey')

  // An enclave key's tap is signed, not vouched for; an unsigned comment is neither.
  const phoneTap = await w.tap(await w.ask(), w.phone)
  assert.equal(mark(phoneTap), undefined)
  assert.equal(mark({ id: 'c', body: 'hello', approval: null }), undefined)
  // A key the journal cannot name is not vouched for.
  assert.equal(mark({ id: 'c', signed: true, key_id: 'f'.repeat(64) }), undefined)
})

test('journal_verified is the journal\'s word alone: nobody can write it, and one that arrives is dropped', async (t) => {
  const w = await world(t)
  const { s } = w
  const agent = { kind: 'agent', deviceId: w.box.deviceId }
  // Whatever a comment or marker carries under the name is dropped for
  // every reader that is not one of the owner's apps.
  for (const reader of [agent, { kind: 'federation' }, { kind: 'something_new' }]) {
    assert.deepEqual(presentStoredApproval(s.db, { id: 'c', body: 'x', journal_verified: 'passkey' }, reader), { id: 'c', body: 'x' })
    assert.deepEqual(presentStoredApproval(s.db, { id: 'c', signed: true, key_id: w.key.keyId, journal_verified: 'passkey' }, reader), { id: 'c', signed: true, key_id: w.key.keyId })
  }

  // A live marker that somehow carried the field is shaped, never sent as built.
  assert.equal(frameNeedsApprovalShaping(s.db, { type: 'item', payload: { comment: { id: 'c', body: 'x', journal_verified: 'passkey' } } }), true)
  assert.equal(frameNeedsApprovalShaping(s.db, { type: 'item', payload: { comment: { id: 'c', body: 'x' } } }), false)

  // A comment posted with the field, by the box or by an app, is stored
  // and read back without it; so is an unsigned tap.
  const item = (await s.http('/items', { method: 'POST', token: w.box.token, body: { convo_id: 'c1', kind: 'question', title: 'Plain?', body: 'b', actions: ['Yes', 'No'] } })).json.item
  const boxWs = await w.connect(w.box.token)
  const posts = [
    await s.http(`/items/${item.id}/comments`, { method: 'POST', token: w.box.token, body: { body: 'from the box', journal_verified: 'passkey' } }),
    await s.http(`/items/${item.id}/comments`, { method: 'POST', token: w.browser.token, body: { body: 'from the browser', journal_verified: 'passkey' } }),
    await s.http(`/items/${item.id}/comments`, { method: 'POST', token: w.browser.token, body: { action: 'Yes', journal_verified: 'passkey' } }),
  ]
  for (const r of posts) {
    assert.equal(r.status, 201, JSON.stringify(r.json))
    assert.equal('journal_verified' in r.json.comment, false)
  }
  for (const token of [w.box.token, w.phone.token]) {
    for (const c of (await w.read(token, item)).comments) assert.equal('journal_verified' in c, false)
  }
  const tapId = posts[2].json.comment.id
  await boxWs.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === tapId)
  for (const f of boxWs.journal().filter((x) => x.type === 'item' && x.payload.comment)) assert.equal('journal_verified' in f.payload.comment, false)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM item_comments WHERE item_id=? AND (COALESCE(meta,'') LIKE '%journal_verified%' OR COALESCE(approval,'') LIKE '%journal_verified%')").get(item.id).n, 0)
})

test('item reads: a box that has not announced passkeys reads a passkey tap as unsigned; the apps read it as stored', async (t) => {
  const w = await world(t)
  const item = await w.ask()
  const stored = await w.tap(item, w.browser)
  assert.equal(typeof stored.approval.statement, 'string')
  asPasskey(w.s, w.browser.key.keyId)
  const boxWs = await w.connect(w.box.token)
  const find = (r) => r.comments.find((c) => c.id === stored.id)
  assert.equal(find(await w.read(w.box.token, item)).approval, null)
  assert.equal(find(await w.read(w.box.token, item)).journal_verified, 'passkey')
  assert.equal('journal_verified' in find(await w.read(w.phone.token, item)), false)
  assert.equal(find(await w.read(w.box.token, item)).action, 'Yes', 'the tap itself is still there')
  assert.deepEqual(find(await w.read(w.phone.token, item)).approval, stored.approval)
  assert.deepEqual(find(await w.read(w.browser.token, item)).approval, stored.approval)
  // By number, as a bridge reads the thread to check a tap.
  const byNum = (await w.s.http(`/items/${item.num}`, { token: w.box.token })).json
  assert.equal(find(byNum).approval, null)

  // The same box announcing the capability after a reconnect reads the approval.
  boxWs.close(); await wait()
  const newer = await w.connect(w.box.token, { approval_kinds: ['enclave', 'passkey'] })
  assert.deepEqual(find(await w.read(w.box.token, item)).approval, stored.approval)

  // Capability lost: it reconnects without the field (a rollback).
  newer.close(); await wait()
  await w.connect(w.box.token)
  assert.equal(find(await w.read(w.box.token, item)).approval, null)
})

test('a box with no live connection is shown no passkey approval', async (t) => {
  const w = await world(t)
  const item = await w.ask()
  const stored = await w.tap(item, w.browser)
  asPasskey(w.s, w.browser.key.keyId)
  const ws = await w.connect(w.box.token, { approval_kinds: ['passkey'] })
  assert.ok((await w.read(w.box.token, item)).comments.find((c) => c.id === stored.id).approval)
  ws.close(); await wait()
  assert.equal((await w.read(w.box.token, item)).comments.find((c) => c.id === stored.id).approval, null)
})

test('live markers: signed and key_id reach an announcing box and the apps, never a box that has not announced', async (t) => {
  const w = await world(t)
  const item = await w.ask()
  const approval = await signTap(w.s, { token: w.browser.token, key: w.browser.key, item, action: 'No' })
  const old = createAgent(w.s.db, w.alice.id, 'box-b')
  w.s.db.prepare("INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, created_at) VALUES('c1',?,?,'joined',1)").run(old.deviceId, w.box.deviceId)
  const oldWs = await w.connect(old.token)
  const newWs = await w.connect(w.box.token, { approval_kinds: ['enclave', 'passkey'] })
  const phoneWs = await w.connect(w.phone.token)
  // The key becomes a passkey the moment the tap's nonce is spent, inside
  // the tap's own transaction: the marker that follows is a passkey tap's.
  w.s.db.exec(`CREATE TRIGGER flip AFTER UPDATE OF used_at ON approval_nonces BEGIN
    UPDATE approval_keys SET kind='passkey', rp_id='chat.example', origin='https://chat.example' WHERE key_id='${w.browser.key.keyId}'; END`)
  const r2 = await w.s.http(`/items/${item.id}/comments`, { method: 'POST', token: w.browser.token, body: { action: 'No', approval } })
  assert.equal(r2.status, 201, JSON.stringify(r2.json))
  const id2 = r2.json.comment.id
  await phoneWs.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === id2)
  await oldWs.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === id2)
  await newWs.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === id2)
  const c = (ws) => w.markerOf(ws, id2).payload.comment
  assert.equal(c(phoneWs).signed, true)
  assert.equal(c(phoneWs).key_id, w.browser.key.keyId)
  assert.equal(c(newWs).signed, true)
  assert.equal(c(newWs).key_id, w.browser.key.keyId)
  assert.equal('signed' in c(oldWs), false)
  assert.equal('key_id' in c(oldWs), false)
  assert.equal(c(oldWs).action, 'No', 'the tap is delivered, as an unsigned one')
  // The journal vouches for it to the box that cannot check it, and to
  // nobody who was given the signature.
  assert.equal(c(oldWs).journal_verified, 'passkey')
  assert.equal('journal_verified' in c(newWs), false)
  assert.equal('journal_verified' in c(phoneWs), false)
})

test('replay and history: a stored passkey marker is shaped for the box that reads it, at the time it reads', async (t) => {
  const w = await world(t)
  const item = await w.ask()
  const stored = await w.tap(item, w.browser)
  asPasskey(w.s, w.browser.key.keyId)
  const of = (frames) => frames.find((f) => f.type === 'item' && f.payload.comment?.id === stored.id)

  const old = await w.connect(w.box.token, {}, 0)
  await old.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === stored.id)
  assert.equal('signed' in of(old.journal()).payload.comment, false)
  assert.equal('key_id' in of(old.journal()).payload.comment, false)
  const history = await w.s.http('/convo/c1/messages?limit=50', { token: w.box.token })
  assert.equal(history.status, 200)
  assert.ok(of(history.json.events), 'the marker is in the history')
  assert.equal('signed' in of(history.json.events).payload.comment, false)
  old.close(); await wait()

  const newer = await w.connect(w.box.token, { approval_kinds: ['passkey'] }, 0)
  await newer.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === stored.id)
  assert.equal(of(newer.journal()).payload.comment.signed, true)
  assert.equal(of(newer.journal()).payload.comment.key_id, w.browser.key.keyId)
  const history2 = await w.s.http('/convo/c1/messages?limit=50', { token: w.box.token })
  assert.equal(of(history2.json.events).payload.comment.signed, true)

  const app = await w.connect(w.phone.token, {}, 0)
  await app.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === stored.id)
  assert.equal(of(app.journal()).payload.comment.signed, true)
})

test('an enclave key\'s tap reaches every box signed, announced or not', async (t) => {
  const w = await world(t)
  const boxWs = await w.connect(w.box.token)
  const item = await w.ask()
  const stored = await w.tap(item, w.phone)
  await boxWs.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.comment?.id === stored.id)
  assert.equal(w.markerOf(boxWs, stored.id).payload.comment.signed, true)
  assert.equal(w.markerOf(boxWs, stored.id).payload.comment.key_id, w.key.keyId)
  assert.deepEqual((await w.read(w.box.token, item)).comments.find((c) => c.id === stored.id).approval, stored.approval)
})

test('only an enclave key id is ever stamped on a message a box receives', async (t) => {
  const w = await world(t)
  const boxWs = await w.connect(w.box.token, { approval_kinds: ['enclave', 'passkey'] })
  const browserWs = await w.connect(w.browser.token)
  const phoneWs = await w.connect(w.phone.token)
  asPasskey(w.s, w.browser.key.keyId)
  assert.equal(w.s.db.prepare('SELECT device_id FROM approval_keys WHERE key_id=?').get(w.browser.key.keyId).device_id, w.browser.deviceId, 'the passkey is attached to the browser')
  assert.equal(approvalKeyIdOfDevice(w.s.db, w.alice.id, w.browser.deviceId), null)
  assert.equal(approvalKeyIdOfDevice(w.s.db, w.alice.id, w.deviceId), w.key.keyId)
  browserWs.send({ op: 'send', convo_id: 'c1', payload: { body: 'from the browser' } })
  const fromBrowser = await boxWs.waitFor((f) => f.kind === 'journal' && f.payload?.body === 'from the browser')
  assert.equal(fromBrowser.approval_key_id, null)
  phoneWs.send({ op: 'send', convo_id: 'c1', payload: { body: 'from the phone' } })
  const fromPhone = await boxWs.waitFor((f) => f.kind === 'journal' && f.payload?.body === 'from the phone')
  assert.equal(fromPhone.approval_key_id, w.key.keyId)
})

test('GET /approval-keys: a box gets enclave keys with the fields it always had; an app gets every key and its kind', async (t) => {
  const w = await world(t)
  asPasskey(w.s, w.browser.key.keyId)
  const forBox = (await w.s.http('/approval-keys', { token: w.box.token })).json
  assert.deepEqual(forBox.keys.map((k) => k.key_id), [w.key.keyId])
  assert.deepEqual(Object.keys(forBox.keys[0]).sort(), ['alg', 'created_at', 'device_id', 'enrolled_via', 'key_id', 'name', 'public_key', 'revoked_at'])
  assert.deepEqual(Object.keys(forBox).sort(), ['enabled', 'journal', 'keys', 'requests'])
  // Announcing the capability changes nothing here: a box learns passkeys
  // from its own pinned file, never from the journal's list.
  await w.connect(w.box.token, { approval_kinds: ['enclave', 'passkey'] })
  assert.deepEqual((await w.s.http('/approval-keys', { token: w.box.token })).json, forBox)

  const forApp = (await w.s.http('/approval-keys', { token: w.phone.token })).json
  assert.deepEqual(forApp.kinds, ['enclave'], 'no web origin is configured')
  assert.deepEqual(forApp.keys.map((k) => [k.key_id, k.kind]), [[w.key.keyId, 'enclave'], [w.browser.key.keyId, 'passkey']])
  const pk = forApp.keys[1]
  assert.deepEqual([pk.rp_id, pk.origin, pk.synced, pk.backed_up, pk.suspended_at], ['chat.example', 'https://chat.example', false, false, null])
  assert.equal('rp_id' in forApp.keys[0], false)
})

test('a passkey never turns the account\'s guards on, and its plain signature is no approval', async (t) => {
  const w = await world(t)
  const { s, alice } = w
  asPasskey(s, w.browser.key.keyId)
  // Its own signature over the statement's bytes is not a passkey approval at all.
  const approval = await signAccount(s, { token: w.browser.token, key: w.browser.key, subject: { op: 'test' } })
  const who = { userId: alice.id, deviceId: w.browser.deviceId, kind: 'client' }
  const r = requireApproval({ db: s.db, journalHost: 'journal.example' }, who, { approval }, { type: 'account', subject: { op: 'test' } })
  assert.deepEqual(r, { ok: false, status: 400, body: { error: 'approval_invalid', reason: 'bad_statement' } })
  // With the enclave key gone, the passkey alone does not count as a key.
  s.db.prepare('UPDATE approval_keys SET revoked_at=1 WHERE key_id=?').run(w.key.keyId)
  assert.equal(hasActiveKey(s.db, alice.id), false)
})

test('every path that hands a comment or an item marker to an agent goes through presentStoredApproval', () => {
  const src = new URL('../src/', import.meta.url)
  const read = (f) => fs.readFileSync(new URL(f, src), 'utf8')
  const files = fs.readdirSync(src).filter((f) => f.endsWith('.js'))

  // The presenter sits in the two functions every such path already has to
  // call (integration-text.js refuses a row that skipped its query).
  const shaping = read('integration-text.js')
  const body = (name) => {
    const at = shaping.indexOf(`export function ${name}(`)
    assert.ok(at >= 0, name)
    return shaping.slice(at, shaping.indexOf('\nexport ', at + 1))
  }
  for (const fn of ['shapeComment', 'shapeEvent']) assert.match(body(fn), /presentStoredApproval\(reader\.db, /, `${fn} presents the approval`)
  assert.match(body('liveShaper'), /frameNeedsApprovalShaping\(db, frame\)/)

  // Live delivery: every broadcast of a journal frame is given the shaper,
  // except the copies of another person's room message, which are text
  // frames built in place and never item markers.
  const TEXT_ONLY = new Set(['federation-rooms.js', 'person-rooms-events.js'])
  for (const f of files) {
    if (f === 'hub.js') continue
    for (const line of read(f).split('\n')) {
      if (!/\bbroadcastJournal\(/.test(line)) continue
      if (TEXT_ONLY.has(f)) assert.match(line, /type: 'text'|\.\.\.event/, `${f}: only text copies may skip the shaper`)
      else assert.match(line, /liveShaper\(db, frame\)/, `${f}: ${line.trim()}`)
    }
  }
  // The hub sends an agent the shaped frame whenever it is given a shaper.
  assert.match(read('hub.js'), /if \(c\.kind === 'agent' && shapeFor\) \{\s+const shaped = shapeFor\(c\)/)

  // Replay and history: stored events reach a non-client only through
  // shapeEvent / shapeEvents.
  const ws = read('ws.js')
  assert.match(ws, /const shaped = shapeEvent\(reader, journalFrame\(e\)\)/)
  assert.equal((ws.match(/ws\.send\(JSON\.stringify\(journalFrame\(e\)\)\)/g) ?? []).length, 1, 'the one unshaped replay send is the client branch')
  const http = read('http.js')
  for (const m of http.matchAll(/json\(res, 200, \{ events: ([^}]+)\}/g)) {
    if (/toEventShape/.test(m[1])) assert.match(m[1], /shapeEvents\(readerOf\(db, who/, m[0])
  }

  // Item routes answer through replyItems or shapeReply, which shape every
  // comment; a module that starts reading stored comments must be added
  // here once its answers are shown to pass through shapeComment (or to
  // null the approval for a reader who is not the owner).
  const READS_COMMENTS = ['contribute-http.js', 'coordinator-takeover.js', 'federation-contribute.js', 'federation-outbox.js', 'handover-session.js',
    'integration-api.js', 'integration-manage.js', 'integration-owner.js', 'item-handover-http.js', 'items-http.js', 'items-marker.js', 'items.js',
    'memory-proposals-http.js', 'people-replies.js', 'search-all.js', 'sharing-events.js', 'stale-awaiting.js', 'talk-requests-events.js']
  const reads = files.filter((f) => /\b(listComments|getComment|rowToComment|commentById|itemMarkerPayload)\(/.test(read(f))).sort()
  assert.deepEqual(reads, READS_COMMENTS)
  const items = read('items-http.js')
  assert.match(items, /if \(body\.comment\) body = \{ \.\.\.body, comment: shapeComment\(reader, body\.comment\) \}/)
  assert.match(items, /if \(Array\.isArray\(body\.comments\)\) body = \{ \.\.\.body, comments: shapeComments\(reader, body\.comments\) \}/)
})

test('two hellos racing on one socket leave nothing behind when it closes', async (t) => {
  const w = await world(t)
  const other = createAgent(w.s.db, w.alice.id, 'box-b')
  const WebSocket = (await import('ws')).default
  const ws = new WebSocket(w.s.base.replace('http', 'ws') + '/ws')
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej) })
  // Both sent before the first can finish: each may announce for its device.
  ws.send(JSON.stringify({ op: 'hello', token: w.box.token, cursor: null, approval_kinds: ['passkey'] }))
  ws.send(JSON.stringify({ op: 'hello', token: other.token, cursor: null, approval_kinds: ['passkey'] }))
  await wait(150)
  ws.close()
  await wait(100)
  assert.equal(deviceUnderstandsKind(w.s.db, w.box.deviceId, 'passkey'), false)
  assert.equal(deviceUnderstandsKind(w.s.db, other.deviceId, 'passkey'), false)
})
