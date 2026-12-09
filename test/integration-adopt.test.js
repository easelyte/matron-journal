import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { createItem, addComment } from '../src/items.js'
import { setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'
import { runAdmin } from '../bin/matron-admin.js'

// Converting an existing script device into an integration (spec:
// integration identities §10 "Converting an existing script device"; the
// adopt criterion of §12).

async function world(t, opts = {}) {
  const s = await startTestServer(opts)
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const events = []
  const adopt = (deviceId, extra = [], deps = {}) => runAdmin(s.db, ['integration', 'adopt', String(deviceId), ...extra], { securityLog: { record: (u, event, f) => events.push({ event, ...f }) }, isConnected: () => false, ...deps })
  return { s, alice, phone, adopt, events }
}

// A script device with one conversation, an open task it filed (awaiting
// the agent), an open question awaiting the user, and a comment of its.
function scriptDevice(s, alice, name = 'backup-script', convoId = 'c-backups') {
  const dev = createAgent(s.db, alice.id, name)
  upsertConversation(s.db, { id: convoId, ownerUserId: alice.id, title: 'Backups', agentDeviceId: dev.deviceId })
  const task = createItem(s.db, { userId: alice.id, kind: 'task', title: 'rotate disks', awaiting: 'agent', originConvoId: convoId, originDeviceId: dev.deviceId, createdBy: 'agent' }).item
  const question = createItem(s.db, { userId: alice.id, kind: 'question', title: 'prune?', actions: ['Yes', 'No'], awaiting: 'user', originConvoId: convoId, originDeviceId: dev.deviceId, createdBy: 'agent' }).item
  const comment = addComment(s.db, { userId: alice.id, itemId: question.id, author: 'agent', deviceId: dev.deviceId, body: 'nightly run done' }).comment
  return { dev, task, question, comment, convoId }
}

const snapshotOf = (db, deviceId) => ({
  device: db.prepare('SELECT * FROM devices WHERE id=?').get(deviceId),
  integ: db.prepare('SELECT * FROM integrations WHERE device_id=?').get(deviceId) ?? null,
  convos: db.prepare('SELECT * FROM conversations WHERE agent_device_id=? OR system=? ORDER BY id').all(deviceId, `integration:${deviceId}`),
  items: db.prepare('SELECT id, awaiting, origin_convo_id FROM items ORDER BY id').all(),
  comments: db.prepare('SELECT id, source_device_id FROM item_comments ORDER BY id').all(),
  log: db.prepare('SELECT COUNT(*) n FROM integration_admin_log').get().n,
})

test('adopt: its one conversation becomes the feed, items stay feed-owned and await the user, the token keeps working', async (t) => {
  const { s, alice, phone, adopt, events } = await world(t)
  const { dev, task, question, comment, convoId } = scriptDevice(s, alice)
  const out = await adopt(dev.deviceId, ['--slug', 'backups', '--scopes', 'messages,notices,update_own', '--name', 'Backups'])
  assert.match(out, /slug=backups/)
  assert.match(out, /its conversation/)
  assert.equal(s.db.prepare('SELECT kind, name FROM devices WHERE id=?').get(dev.deviceId).kind, 'integration')
  const row = s.db.prepare('SELECT * FROM integrations WHERE device_id=?').get(dev.deviceId)
  assert.equal(row.feed_convo_id, convoId)
  assert.equal(row.display_name, 'Backups')
  assert.deepEqual(JSON.parse(row.scopes), ['messages', 'notices', 'update_own'])
  const convo = s.db.prepare('SELECT * FROM conversations WHERE id=?').get(convoId)
  assert.equal(convo.system, `integration:${dev.deviceId}`)
  assert.equal(convo.agent_device_id, null)
  // Items: still where they were (now feed-owned), the task awaits the
  // user, kinds kept; no Coordinator needed.
  const tr = s.db.prepare('SELECT * FROM items WHERE id=?').get(task.id)
  assert.equal(tr.awaiting, 'user')
  assert.equal(tr.kind, 'task')
  assert.equal(tr.origin_convo_id, convoId)
  const qr = s.db.prepare('SELECT * FROM items WHERE id=?').get(question.id)
  assert.equal(qr.awaiting, 'user')
  assert.equal(qr.kind, 'question')
  assert.equal(qr.filed_by_device_id, dev.deviceId)
  assert.equal(s.db.prepare('SELECT source_device_id FROM item_comments WHERE id=?').get(comment.id).source_device_id, dev.deviceId)
  // The same token, now under the integration gate.
  const me = await s.http('/integration/v1/whoami', { token: dev.token })
  assert.equal(me.status, 200)
  assert.equal(me.json.slug, 'backups')
  const old = await s.http('/items?scope=all', { token: dev.token })
  assert.equal(old.status, 403)
  assert.equal(old.json.error, 'integration_route_forbidden')
  // It can still close an item it filed.
  const closed = await s.http(`/integration/v1/items/${question.id}/close`, { method: 'POST', token: dev.token, body: { resolution: 'done' } })
  assert.equal(closed.status, 200)
  // The apps see the item tagged with it.
  const read = await s.http(`/items/${task.id}`, { token: phone.token })
  assert.deepEqual(read.json.item.source, { type: 'integration', slug: 'backups', display_name: 'Backups' })
  const [log] = s.db.prepare('SELECT * FROM integration_admin_log WHERE integration_device_id=?').all(dev.deviceId)
  assert.equal(log.action, 'adopt')
  assert.equal(log.actor, 'admin_cli')
  assert.equal(JSON.parse(log.detail).feed, 'existing')
  assert.deepEqual(events.map((e) => e.event), ['integration_created'])
  // It is managed like any other now.
  const list = await s.http('/integrations', { token: phone.token })
  assert.equal(list.json.integrations[0].id, dev.deviceId)
})

test('adopt: a device with no conversation gets a new feed; questions in its scopes file the notice', async (t) => {
  const { s, alice, adopt } = await world(t)
  const dev = createAgent(s.db, alice.id, 'cron')
  const out = await adopt(dev.deviceId, ['--slug', 'cron', '--scopes', 'notices,questions'])
  assert.match(out, /a new conversation/)
  const row = s.db.prepare('SELECT * FROM integrations WHERE device_id=?').get(dev.deviceId)
  assert.equal(row.display_name, 'cron')
  const feed = s.db.prepare('SELECT * FROM conversations WHERE id=?').get(row.feed_convo_id)
  assert.equal(feed.system, `integration:${dev.deviceId}`)
  assert.equal(feed.agent_device_id, null)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM items WHERE origin_convo_id=?').get(row.feed_convo_id).n, 1)
})

test('adopt is refused, changing nothing: two conversations, a room, another device\'s open item, a live socket, a taken slug, not an agent', async (t) => {
  const { s, alice, phone, adopt } = await world(t)
  const two = scriptDevice(s, alice, 'two', 'c-two')
  upsertConversation(s.db, { id: 'c-two-b', ownerUserId: alice.id, title: 'Other', agentDeviceId: two.dev.deviceId })
  const roomy = scriptDevice(s, alice, 'roomy', 'c-roomy')
  upsertConversation(s.db, { id: 'room-1', ownerUserId: alice.id, title: 'Room', agentDeviceId: createAgent(s.db, alice.id, 'box-a').deviceId })
  s.db.prepare("INSERT INTO convo_agents(convo_id, agent_device_id, initiator_device_id, state, created_at) VALUES('room-1', ?, ?, 'joined', ?)").run(roomy.dev.deviceId, phone.deviceId, Date.now())
  const live = scriptDevice(s, alice, 'live', 'c-live')
  const bridge = scriptDevice(s, alice, 'bridge', 'c-bridge')
  s.db.prepare("UPDATE devices SET features='[]' WHERE id=?").run(bridge.dev.deviceId)
  // A bridge whose hello carried no features, but which acknowledged events.
  const acked = scriptDevice(s, alice, 'acked', 'c-acked')
  s.db.prepare('UPDATE devices SET cursor=5 WHERE id=?').run(acked.dev.deviceId)
  await runAdmin(s.db, ['integration', 'create', 'alice', 'taken', 'Taken'], { securityLog: { record() {} } })
  const fine = scriptDevice(s, alice, 'fine', 'c-fine')
  // An open item another device filed in its conversation.
  const shared = scriptDevice(s, alice, 'shared', 'c-shared')
  createItem(s.db, { userId: alice.id, kind: 'task', title: 'from the phone', awaiting: 'agent', originConvoId: 'c-shared', originDeviceId: phone.deviceId, createdBy: 'user' })
  // An open item another device filed, handed over to it (the owner moves, the filer stays).
  const handed = scriptDevice(s, alice, 'handed', 'c-handed')
  const other = createAgent(s.db, alice.id, 'box-b')
  upsertConversation(s.db, { id: 'c-other', ownerUserId: alice.id, title: 'Other box', agentDeviceId: other.deviceId })
  const moved = createItem(s.db, { userId: alice.id, kind: 'question', title: 'from box-b', awaiting: 'user', originConvoId: 'c-other', originDeviceId: other.deviceId, createdBy: 'agent' }).item
  s.db.prepare('UPDATE items SET origin_convo_id=?, origin_device_id=? WHERE id=?').run('c-handed', handed.dev.deviceId, moved.id)
  // The Coordinator's own conversation.
  const coord = scriptDevice(s, alice, 'coord-box', 'c-coord')
  s.db.prepare('INSERT INTO user_settings(user_id, coordinator_convo_id, updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET coordinator_convo_id=excluded.coordinator_convo_id').run(alice.id, 'c-coord', Date.now())
  const cases = [
    [shared.dev.deviceId, ['--slug', 'shared'], {}, /adopt_refused \(open_items\)/],
    [handed.dev.deviceId, ['--slug', 'handed'], {}, /adopt_refused \(open_items\)/],
    [coord.dev.deviceId, ['--slug', 'coord'], {}, /adopt_refused \(coordinator\)/],
    [two.dev.deviceId, ['--slug', 'two'], {}, /adopt_refused \(owns_conversations\)/],
    [roomy.dev.deviceId, ['--slug', 'roomy'], {}, /adopt_refused \(joined_room\)/],
    [live.dev.deviceId, ['--slug', 'live'], { isConnected: () => true }, /adopt_refused \(connected\)/],
    // The CLI's own check: a device that said hello over a WebSocket.
    [bridge.dev.deviceId, ['--slug', 'bridge'], { isConnected: undefined }, /adopt_refused \(connected\)/],
    [acked.dev.deviceId, ['--slug', 'acked'], { isConnected: undefined }, /adopt_refused \(connected\)/],
    [fine.dev.deviceId, ['--slug', 'taken'], {}, /slug_taken/],
    [fine.dev.deviceId, ['--slug', 'journal'], {}, /slug_reserved/],
    [phone.deviceId, ['--slug', 'phone'], {}, /adopt_refused \(not_agent\)/],
  ]
  for (const [id, argv, deps, re] of cases) {
    const before = snapshotOf(s.db, id)
    // isConnected undefined: the CLI's own default.
    const d = 'isConnected' in deps ? deps : { isConnected: () => false }
    await assert.rejects(runAdmin(s.db, ['integration', 'adopt', String(id), ...argv], { securityLog: { record() {} }, ...d }), re)
    assert.deepEqual(snapshotOf(s.db, id), before, `device ${id} unchanged`)
  }
  // Integrations off: nothing is adopted.
  setIntegrationsEnabled(s.db, false)
  await assert.rejects(adopt(fine.dev.deviceId, ['--slug', 'fine']), /integrations_disabled/)
  assert.equal(s.db.prepare('SELECT kind FROM devices WHERE id=?').get(fine.dev.deviceId).kind, 'agent')
})

test('a socket still open when its device is adopted is closed by the server', async (t) => {
  const { s, alice, adopt } = await world(t)
  const { dev } = scriptDevice(s, alice, 'sock', 'c-sock')
  const c = await makeWsClient(s.base, { token: dev.token, cursor: null })
  t.after(() => c.close())
  await c.waitFor((f) => f.op === 'hello_ok' || f.kind === 'snapshot' || f.op === 'snapshot_required', 3000).catch(() => {})
  await adopt(dev.deviceId, ['--slug', 'sock'])
  const closed = new Promise((resolve) => c.ws.on('close', resolve))
  c.send({ op: 'ping' })
  await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('socket not closed')), 3000))])
})

test('a silent socket still open when its device is adopted is closed by the revocation sweep', async (t) => {
  const { s, alice, adopt } = await world(t, { revocationSweepMs: 100 })
  const { dev } = scriptDevice(s, alice, 'quiet', 'c-quiet')
  const c = await makeWsClient(s.base, { token: dev.token, cursor: null })
  t.after(() => c.close())
  await c.waitFor((f) => f.op === 'hello_ok', 3000)
  const closed = new Promise((resolve) => c.ws.on('close', (code) => resolve(code)))
  await adopt(dev.deviceId, ['--slug', 'quiet'])
  // No frame from the socket: only the sweep can find it.
  const code = await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('socket not closed')), 3000))])
  assert.equal(code, 4001)
  assert.ok(c.frames.some((f) => f.op === 'error' && f.code === 'revoked'))
})
