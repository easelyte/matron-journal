// Recommended action (protocol.md "Recommended action"): an agent names the
// one of the offered labels it would pick, with an optional one-line reason,
// so an app can draw that button as the primary one. On items and on a
// comment's buttons alike; any button is still a valid tap.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { openDb } from '../src/db.js'
import { itemMarkerPayload } from '../src/items-marker.js'
import { validateItemFields, createItem, getItem } from '../src/items.js'

async function fleet(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const agent = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agent.deviceId })
  const login = await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'mac' } })
  return { s, alice, agent, client: login.json.token }
}

const BUTTONS = ['Approve', 'Hold', 'Rework']
const mkItem = (s, token, body) => s.http('/items', { method: 'POST', token, body: { kind: 'question', title: 'Ready to go?', convo_id: 'c1', ...body } })
const patch = (s, token, id, body) => s.http(`/items/${id}`, { method: 'PATCH', token, body })
const comment = (s, token, id, body) => s.http(`/items/${id}/comments`, { method: 'POST', token, body })

test('POST /items: the recommendation and its reason are stored and read back; none reads null', async (t) => {
  const { s, agent, client } = await fleet(t)
  const r = await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: ' Hold ', recommended_reason: '  Tests are still running  ' })
  assert.equal(r.status, 201, JSON.stringify(r.json))
  assert.equal(r.json.item.recommended_action, 'Hold')
  assert.equal(r.json.item.recommended_reason, 'Tests are still running')
  const got = await s.http(`/items/${r.json.item.id}`, { token: client })
  assert.equal(got.json.item.recommended_action, 'Hold')
  assert.equal(got.json.item.recommended_reason, 'Tests are still running')
  const list = await s.http('/items', { token: client })
  assert.equal(list.json.items.find((i) => i.id === r.json.item.id).recommended_action, 'Hold')
  const plain = await mkItem(s, agent.token, { actions: BUTTONS })
  assert.equal(plain.json.item.recommended_action, null)
  assert.equal(plain.json.item.recommended_reason, null)
  const bare = await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: 'Hold' })
  assert.equal(bare.json.item.recommended_reason, null)
  const cleared = await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: '' })
  assert.equal(cleared.json.item.recommended_action, null)
})

test('POST /items validation: the label must be offered; not on a notice or a multi-select question', async (t) => {
  const { s, agent } = await fleet(t)
  for (const body of [
    { actions: BUTTONS, recommended_action: 'Later' },
    { actions: BUTTONS, recommended_action: 'hold' },
    { actions: BUTTONS, recommended_action: 3 },
    { recommended_action: 'Hold' },
    { actions: [], recommended_action: 'Hold' },
    { actions: BUTTONS, multi_select: true, recommended_action: 'Hold' },
    { kind: 'notice', recommended_action: 'Seen' },
  ]) {
    const r = await mkItem(s, agent.token, body)
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.deepEqual(r.json, { error: 'invalid_recommended_action' }, JSON.stringify(body))
  }
})

test('recommended_reason: one line of up to 120 characters, only with a recommendation', async (t) => {
  const { s, agent } = await fleet(t)
  assert.equal((await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'x'.repeat(120) })).status, 201)
  const long = await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'x'.repeat(121) })
  assert.deepEqual([long.status, long.json], [400, { error: 'invalid_recommended_reason', max: 120 }])
  for (const body of [
    { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'two\nlines' },
    { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 7 },
    { actions: BUTTONS, recommended_reason: 'No recommendation to go with' },
    { actions: BUTTONS, recommended_action: null, recommended_reason: 'Nor here' },
  ]) {
    const r = await mkItem(s, agent.token, body)
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.equal(r.json.error, 'invalid_recommended_reason', JSON.stringify(body))
  }
})

test('PATCH /items/:id: set against the stored buttons, cleared with null, dropped when its label goes', async (t) => {
  const { s, agent } = await fleet(t)
  const id = (await mkItem(s, agent.token, { actions: BUTTONS })).json.item.id
  let r = await patch(s, agent.token, id, { recommended_action: 'Rework', recommended_reason: 'The copy needs a pass' })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(r.json.item.recommended_action, 'Rework')
  assert.equal(r.json.item.recommended_reason, 'The copy needs a pass')
  r = await patch(s, agent.token, id, { recommended_action: 'Later' })
  assert.deepEqual([r.status, r.json], [400, { error: 'invalid_recommended_action' }])
  r = await patch(s, agent.token, id, { recommended_reason: 'Reason alone' })
  assert.deepEqual([r.status, r.json], [400, { error: 'invalid_recommended_reason' }])
  // Re-sending the list keeps it; a list that still offers the label keeps it.
  r = await patch(s, agent.token, id, { actions: BUTTONS })
  assert.equal(r.json.item.recommended_action, 'Rework')
  r = await patch(s, agent.token, id, { actions: ['Rework', 'Drop'] })
  assert.equal(r.json.item.recommended_action, 'Rework')
  assert.equal(r.json.item.recommended_reason, 'The copy needs a pass')
  r = await patch(s, agent.token, id, { recommended_reason: null })
  assert.equal(r.json.item.recommended_action, 'Rework')
  assert.equal(r.json.item.recommended_reason, null)
  // A list without the label drops it, reason and all.
  await patch(s, agent.token, id, { recommended_action: 'Rework', recommended_reason: 'Back again' })
  r = await patch(s, agent.token, id, { actions: ['Approve', 'Drop'] })
  assert.equal(r.json.item.recommended_action, null)
  assert.equal(r.json.item.recommended_reason, null)
  // A new list may name a new recommendation in the same write.
  r = await patch(s, agent.token, id, { actions: ['Yes', 'No'], recommended_action: 'No', recommended_reason: 'Safer for now' })
  assert.equal(r.json.item.recommended_action, 'No')
  r = await patch(s, agent.token, id, { recommended_action: null })
  assert.equal(r.json.item.recommended_action, null)
  assert.equal(r.json.item.recommended_reason, null)
  // Turning the question multi-select drops it, and none may be added.
  await patch(s, agent.token, id, { recommended_action: 'Yes' })
  r = await patch(s, agent.token, id, { actions: ['Yes', 'No'], multi_select: true })
  assert.equal(r.json.item.recommended_action, null)
  r = await patch(s, agent.token, id, { recommended_action: 'Yes' })
  assert.deepEqual([r.status, r.json], [400, { error: 'invalid_recommended_action' }])
})

test('a notice takes no recommendation on PATCH either', async (t) => {
  const { s, agent } = await fleet(t)
  const id = (await mkItem(s, agent.token, { kind: 'notice', title: 'Heads up' })).json.item.id
  const r = await patch(s, agent.token, id, { recommended_action: 'Seen' })
  assert.deepEqual([r.status, r.json], [400, { error: 'invalid_recommended_action' }])
})

test('an agent comment with buttons carries its own recommendation; the item keeps its own', async (t) => {
  const { s, agent, client } = await fleet(t)
  const id = (await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: 'Approve' })).json.item.id
  const r = await comment(s, agent.token, id, { body: 'Which colour?', actions: ['Red', 'Blue'], recommended_action: 'Blue', recommended_reason: 'Matches the logo' })
  assert.equal(r.status, 201, JSON.stringify(r.json))
  assert.equal(r.json.comment.recommended_action, 'Blue')
  assert.equal(r.json.comment.recommended_reason, 'Matches the logo')
  assert.equal(r.json.item.recommended_action, 'Approve')
  const thread = await s.http(`/items/${id}`, { token: client })
  const asked = thread.json.comments.find((c) => c.id === r.json.comment.id)
  assert.equal(asked.recommended_action, 'Blue')
  assert.equal(asked.recommended_reason, 'Matches the logo')
  // The other button is still a valid tap.
  const tap = await comment(s, client, id, { action: 'Red', reply_to: r.json.comment.id })
  assert.equal(tap.status, 201, JSON.stringify(tap.json))
  assert.equal(tap.json.comment.recommended_action, null)
  const plain = await comment(s, agent.token, id, { body: 'No buttons here' })
  assert.equal(plain.json.comment.recommended_action, null)
  assert.equal(plain.json.comment.recommended_reason, null)
})

test('comment validation: the label must be one of the comment\'s buttons; a comment without buttons has none', async (t) => {
  const { s, agent, client } = await fleet(t)
  const id = (await mkItem(s, agent.token, { actions: BUTTONS })).json.item.id
  for (const body of [
    { body: 'Which?', actions: ['Red', 'Blue'], recommended_action: 'Hold' },
    { body: 'Which?', recommended_action: 'Hold' },
    { body: 'Which?', actions: [], recommended_action: 'Red' },
    { body: 'Which?', actions: ['Red', 'Blue'], multi_select: true, recommended_action: 'Red' },
  ]) {
    const r = await comment(s, agent.token, id, body)
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.deepEqual(r.json, { error: 'invalid_recommended_action' }, JSON.stringify(body))
  }
  const reason = await comment(s, agent.token, id, { body: 'Which?', actions: ['Red', 'Blue'], recommended_reason: 'Alone' })
  assert.deepEqual([reason.status, reason.json], [400, { error: 'invalid_recommended_reason' }])
  // A user's comment offers no buttons, so it names no recommendation.
  const user = await comment(s, client, id, { body: 'Thoughts', recommended_action: 'Hold' })
  assert.deepEqual([user.status, user.json], [400, { error: 'invalid_recommended_action' }])
})

test('markers carry the recommendation only when there is one', async (t) => {
  const { s, agent, client } = await fleet(t)
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((f) => f.op === 'hello_ok')
  const id = (await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'Wait for review' })).json.item.id
  const created = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.action === 'created')
  assert.equal(created.payload.recommended_action, 'Hold')
  assert.equal(created.payload.recommended_reason, 'Wait for review')
  await comment(s, agent.token, id, { body: 'Which colour?', actions: ['Red', 'Blue'], recommended_action: 'Red' })
  const asked = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.action === 'commented')
  assert.equal(asked.payload.comment.recommended_action, 'Red')
  assert.equal(asked.payload.comment.recommended_reason, null)
  await patch(s, agent.token, id, { recommended_action: null })
  const updated = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.action === 'updated')
  assert.ok(!('recommended_action' in updated.payload))
  assert.ok(!('recommended_reason' in updated.payload))
  // A plain marker's shape is unchanged.
  const p = itemMarkerPayload({ item: { id: 'it_1', num: 1, kind: 'question', title: 'Q', actions: ['Go'] }, action: 'created', by: 'agent' })
  assert.ok(!('recommended_action' in p))
})

test('validateItemFields: a partial write without actions leaves the label to the caller', () => {
  const v = validateItemFields({ recommended_action: ' Hold ' }, { partial: true })
  assert.deepEqual(v, { ok: true, value: { recommended_action: 'Hold', recommended_reason: null } })
  assert.deepEqual(validateItemFields({ recommended_reason: null }, { partial: true }), { ok: true, value: { recommended_reason: null } })
})

test('migration: an older database gains both columns on items and comments, and reopening is a no-op', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recact-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'j.db')
  let db = openDb(file)
  for (const table of ['items', 'item_comments']) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN recommended_action`)
    db.exec(`ALTER TABLE ${table} DROP COLUMN recommended_reason`)
  }
  db.close()
  db = openDb(file)
  const second = openDb(file)
  for (const table of ['items', 'item_comments']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
    assert.ok(cols.includes('recommended_action'), table)
    assert.ok(cols.includes('recommended_reason'), table)
  }
  second.close()
  db.close()
})

test('a reason that is only a line break is refused, not read as none; lone surrogates are refused', async (t) => {
  const { s, agent } = await fleet(t)
  const id = (await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'Kept' })).json.item.id
  for (const body of [{ recommended_reason: '\n' }, { recommended_action: 'Hold', recommended_reason: 'Wait\n' }]) {
    const r = await patch(s, agent.token, id, body)
    assert.deepEqual([r.status, r.json], [400, { error: 'invalid_recommended_reason' }], JSON.stringify(body))
  }
  assert.equal((await s.http(`/items/${id}`, { token: agent.token })).json.item.recommended_reason, 'Kept')
  const lone = 'Hold\uD800'
  assert.deepEqual((await mkItem(s, agent.token, { actions: [lone] })).json, { error: 'invalid_actions' })
  assert.deepEqual((await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: lone })).json, { error: 'invalid_recommended_action' })
  assert.deepEqual((await mkItem(s, agent.token, { actions: BUTTONS, recommended_action: 'Hold', recommended_reason: 'Why\uDC00' })).json, { error: 'invalid_recommended_reason' })
})

test('a consent item\'s recommendation never reaches an agent: the reply marker the asker hears carries none', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const { item } = createItem(s.db, { userId: alice.id, kind: 'question', title: 'New chat?', actions: ['Approve', 'Decline'], originConvoId: 'c1', originDeviceId: agent.deviceId, createdBy: 'agent', consent: 'spawn' })
  const set = await patch(s, client, item.id, { recommended_action: 'Approve', recommended_reason: 'Private words' })
  assert.equal(set.status, 200, JSON.stringify(set.json))
  assert.equal(set.json.item.recommended_action, 'Approve')
  const ws = await makeWsClient(s.base, { token: agent.token, cursor: null })
  t.after(() => ws.close())
  await ws.waitFor((f) => f.op === 'hello_ok')
  assert.equal((await comment(s, client, item.id, { body: 'Why this box?' })).status, 201)
  const heard = await ws.waitFor((f) => f.kind === 'journal' && f.type === 'item' && f.payload.action === 'commented' && f.payload.item_id === item.id)
  assert.ok(!('recommended_action' in heard.payload))
  assert.ok(!('recommended_reason' in heard.payload))
  assert.ok(!JSON.stringify(heard).includes('Private words'))
  const stored = s.db.prepare("SELECT payload FROM events WHERE type='item' AND json_extract(payload, '$.item_id')=?").all(item.id)
  assert.ok(stored.every((r) => !r.payload.includes('Private words')))
})

test('a tap on one of the journal\'s own questions validates a recommendation before it is handled', async (t) => {
  const { s, alice, agent, client } = await fleet(t)
  const { item } = createItem(s.db, { userId: alice.id, kind: 'question', title: 'New chat?', actions: ['Approve', 'Decline'], originConvoId: 'c1', originDeviceId: agent.deviceId, createdBy: 'agent', consent: 'spawn' })
  for (const [extra, error] of [[{ recommended_action: 3 }, 'invalid_recommended_action'], [{ recommended_action: 'Approve' }, 'invalid_recommended_action'], [{ recommended_reason: 'x'.repeat(121) }, 'invalid_recommended_reason']]) {
    const r = await comment(s, client, item.id, { action: 'Approve', ...extra })
    assert.equal(r.status, 400, JSON.stringify(extra))
    assert.equal(r.json.error, error, JSON.stringify(extra))
  }
  const offered = await comment(s, client, item.id, { action: 'Approve', actions: ['X'], recommended_action: 3 })
  assert.deepEqual([offered.status, offered.json], [403, { error: 'forbidden' }])
  assert.equal(getItem(s.db, alice.id, item.id).chosen_action, null)
})
