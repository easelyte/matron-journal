import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, setDeviceFeatures } from '../src/db.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'
import { insertIntegration } from '../src/integrations.js'
import { getItem, listComments, createItem } from '../src/items.js'
import {
  readerOf, shapeItem, shapeItems, shapeComment, shapeText, shapeEvent, sourceOf, notIntegrationFiledSql, agentMayWrite, mayWriteItem,
  WITHHELD_TEXT, WITHHELD_LABEL, FEDERATION_TEXT,
} from '../src/integration-text.js'
import { CANARY, hasCanary, fileIntegrationItem, moveItem } from './integration-fixtures.js'

// The choke point for integration text (integration-text.js), over the
// item and comment shapes the read routes hand it.

async function world() {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const bob = await createUser(db, 'bob', 'pw')
  const box = createAgent(db, alice.id, 'box-a')
  const bobBox = createAgent(db, bob.id, 'bob-box')
  upsertConversation(db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
  const integ = insertIntegration(db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  const phone = createClientDevice(db, alice.id, 'phone')
  const filed = fileIntegrationItem(db, { userId: alice.id, integ, clientDeviceId: phone.deviceId })
  const who = {
    client: { kind: 'client', userId: alice.id, deviceId: null },
    box: { kind: 'agent', userId: alice.id, deviceId: box.deviceId },
    bobBox: { kind: 'agent', userId: bob.id, deviceId: bobBox.deviceId },
  }
  const frame = (on) => setDeviceFeatures(db, box.deviceId, on ? ['integration_framing'] : null)
  return { db, alice, bob, box, integ, filed, who, frame }
}

const SOURCE = { type: 'integration', slug: 'ci', display_name: 'CI' }

test('readerOf: client, framing agent, other agent; another person\'s items never frame; fixed readers', async () => {
  const { db, alice, who, frame } = await world()
  assert.equal(readerOf(db, who.client).kind, 'client')
  assert.equal(readerOf(db, who.box).kind, 'agent', 'no hello yet: no feature')
  frame(true)
  assert.equal(readerOf(db, who.box).kind, 'framing_agent')
  assert.equal(readerOf(db, who.box, { itemUserId: alice.id }).kind, 'framing_agent')
  assert.equal(readerOf(db, who.box, { itemUserId: alice.id + 1 }).kind, 'agent')
  assert.equal(readerOf(db, null).kind, 'agent', 'no caller fails closed')
  assert.equal(readerOf(db, { kind: 'integration', userId: alice.id, deviceId: 99 }).kind, 'agent')
  for (const as of ['org_peer', 'handover_copy', 'federation']) assert.equal(readerOf(db, null, { as }).kind, as)
  assert.throws(() => readerOf(db, null, { as: 'nobody' }))
})

test('shapeItem: a feed-owned item is left out for every agent; clients get the text with source', async () => {
  const { db, alice, filed, who, frame } = await world()
  const item = getItem(db, alice.id, filed.item.id)
  const client = shapeItem(readerOf(db, who.client), item)
  assert.deepEqual(client.source, SOURCE)
  assert.ok(client.title.includes(CANARY))
  assert.equal('filed_by_device_id' in client, false)
  assert.equal('pending_owner' in client, false)
  assert.equal(shapeItem(readerOf(db, who.box), item), null)
  frame(true)
  assert.equal(shapeItem(readerOf(db, who.box), item), null, 'framing changes nothing while the feed owns it')
  db.prepare('UPDATE items SET pending_owner=1 WHERE id=?').run(item.id)
  assert.equal(shapeItem(readerOf(db, who.box), getItem(db, alice.id, item.id)), null, 'pending_owner stays feed-owned')
  assert.deepEqual(shapeItems(readerOf(db, who.box), [item, item]), [])
})

test('agentMayWrite / mayWriteItem: no agent writes a feed-owned item, framing or not; the app always may; the moved item is writable', async () => {
  const { db, alice, box, filed, who, frame } = await world()
  const raw = () => db.prepare('SELECT * FROM items WHERE id=?').get(filed.item.id)
  for (const on of [false, true]) {
    frame(on)
    assert.equal(agentMayWrite(db, raw()), false)
    assert.equal(agentMayWrite(db, getItem(db, alice.id, filed.item.id)), false)
    assert.equal(mayWriteItem(db, who.box, raw()), false)
  }
  db.prepare('UPDATE items SET pending_owner=1 WHERE id=?').run(filed.item.id)
  assert.equal(agentMayWrite(db, raw()), false, 'pending_owner stays feed-owned')
  assert.equal(mayWriteItem(db, who.client, raw()), true)
  assert.throws(() => agentMayWrite(db, { id: filed.item.id }), /origin_convo_id/)
  moveItem(db, filed.item.id, 'coord', box.deviceId)
  assert.equal(agentMayWrite(db, raw()), true)
  assert.equal(mayWriteItem(db, who.box, getItem(db, alice.id, filed.item.id)), true)
})

test('shapeItem after a move: framing agent gets text + source, other agents placeholders + source, org peer and hand-over nothing, federation the placeholder alone', async () => {
  const { db, alice, box, filed, who, frame } = await world()
  moveItem(db, filed.item.id, 'coord', box.deviceId)
  const item = getItem(db, alice.id, filed.item.id)
  frame(true)
  const framed = shapeItem(readerOf(db, who.box), item)
  assert.ok(framed.title.includes(CANARY)); assert.deepEqual(framed.source, SOURCE)
  frame(false)
  const withheld = shapeItem(readerOf(db, who.box), item)
  assert.equal(hasCanary(withheld), false)
  assert.equal(withheld.title, WITHHELD_TEXT); assert.equal(withheld.body, WITHHELD_TEXT)
  assert.deepEqual(withheld.actions, [WITHHELD_LABEL, WITHHELD_LABEL])
  assert.deepEqual(withheld.labels, [WITHHELD_LABEL])
  assert.deepEqual(withheld.links, [])
  assert.equal(withheld.chosen_action, WITHHELD_LABEL); assert.deepEqual(withheld.chosen_actions, [WITHHELD_LABEL])
  assert.deepEqual(withheld.source, SOURCE)
  // A framing agent of another person reads alice's item withheld.
  setDeviceFeatures(db, who.bobBox.deviceId, ['integration_framing'])
  assert.equal(shapeItem(readerOf(db, who.bobBox), item).title, WITHHELD_TEXT)
  assert.equal(shapeItem(readerOf(db, null, { as: 'org_peer' }), item), null)
  assert.equal(shapeItem(readerOf(db, null, { as: 'handover_copy' }), item), null)
  const fed = shapeItem(readerOf(db, null, { as: 'federation' }), item)
  assert.equal(hasCanary(fed), false)
  assert.equal(fed.title, FEDERATION_TEXT); assert.equal('source' in fed, false); assert.equal('filed_by_device_id' in fed, false)
})

test('shapeComment: the integration\'s comment is withheld whole, a tap only in its copied label; the user\'s words and other comments untouched', async () => {
  const { db, alice, box, filed, who } = await world()
  moveItem(db, filed.item.id, 'coord', box.deviceId)
  const own = createItem(db, { userId: alice.id, kind: 'task', title: 't', originConvoId: 'coord', originDeviceId: box.deviceId, createdBy: 'agent' }).item
  const reader = readerOf(db, who.box)
  const [comment, tap] = listComments(db, filed.item.id).map((c) => shapeComment(reader, c))
  assert.equal(comment.body, WITHHELD_TEXT); assert.deepEqual(comment.source, SOURCE)
  assert.equal(tap.action, WITHHELD_LABEL); assert.equal(tap.meta.action, WITHHELD_LABEL); assert.deepEqual(tap.source, SOURCE)
  assert.equal(hasCanary([comment, tap]), false)
  assert.equal('source_device_id' in comment, false)
  const client = listComments(db, filed.item.id).map((c) => shapeComment(readerOf(db, who.client), c))
  assert.ok(hasCanary(client)); assert.deepEqual(client[1].source, SOURCE)
  // An ordinary item and comment read exactly as before.
  const plain = shapeItem(reader, getItem(db, alice.id, own.id))
  assert.equal('source' in plain, false)
  assert.deepEqual(JSON.parse(JSON.stringify(plain)), JSON.parse(JSON.stringify(getItem(db, alice.id, own.id))))
  assert.throws(() => shapeItem(reader, { title: 'x', origin_convo_id: 'c' }), /filed_by_device_id/)
  assert.throws(() => shapeComment(reader, { body: 'x' }), /source_device_id/)
})

test('a tap sent without words: its body, the label it copied, is withheld like the label; the user\'s own words stay theirs', async () => {
  const { db, box, filed, who, frame } = await world()
  moveItem(db, filed.item.id, 'coord', box.deviceId)
  const label = `${CANARY} yes`
  const setTap = (body, meta) => db.prepare('UPDATE item_comments SET body=?, meta=? WHERE id=?').run(body, JSON.stringify(meta), filed.tap.id)
  const tapAs = (reader) => listComments(db, filed.item.id).map((c) => shapeComment(reader, c)).find((c) => c.id === filed.tap.id)
  const marker = (body, extra) => ({
    seq: 1, convo_id: 'coord', type: 'item', sender: 'user:alice',
    payload: { item_id: filed.item.id, num: 1, kind: 'question', title: `${CANARY} title`, action: 'commented', comment: { id: filed.tap.id, body, actions: [], chosen_action: null, ...extra } },
  })
  // The marker of a tap the comment row does not name (a tap on the item's
  // own buttons): the item's label all the same.
  const untagged = (e) => ({ ...e, payload: { ...e.payload, comment: { ...e.payload.comment, id: 'ic_unknown' } } })
  const fed = readerOf(db, null, { as: 'federation' })
  for (const [labels, meta, extra] of [
    [[label], { action: label }, { action: label }],
    [[label, 'No'], { action: label, selected: [label, 'No'] }, { action: label, selected: [label, 'No'] }],
  ]) {
    const copied = labels.join(', ')
    setTap(copied, meta)
    frame(false)
    const old = readerOf(db, who.box)
    const t = tapAs(old)
    assert.equal(t.body, WITHHELD_LABEL, `${copied}: the copied label is withheld`)
    assert.equal(hasCanary(t), false)
    for (const e of [marker(copied, extra), untagged(marker(copied, extra))]) {
      const got = shapeEvent(old, e)
      assert.equal(got.payload.comment.body, WITHHELD_LABEL, `${copied}: the marker's copy too`)
      assert.equal(hasCanary(got), false)
      assert.equal(shapeEvent(fed, e).payload.comment.body, FEDERATION_TEXT)
    }
    assert.equal(tapAs(fed).body, FEDERATION_TEXT)
    frame(true)
    assert.equal(tapAs(readerOf(db, who.box)).body, copied, 'a framing bridge gets the label')
    assert.equal(shapeEvent(readerOf(db, who.box), marker(copied, extra)).payload.comment.body, copied)
    assert.equal(tapAs(readerOf(db, who.client)).body, copied, 'and the app')
    assert.equal(shapeEvent(readerOf(db, who.client), marker(copied, extra)).payload.comment.body, copied)
  }
  // A tap with the user's own words: theirs, for every reader.
  setTap('go ahead', { action: label })
  frame(false)
  for (const reader of [readerOf(db, who.box), readerOf(db, who.client), fed]) {
    assert.equal(tapAs(reader).body, 'go ahead')
    assert.equal(shapeEvent(reader, marker('go ahead', { action: label })).payload.comment.body, 'go ahead')
    assert.equal(shapeEvent(reader, untagged(marker('go ahead', { action: label }))).payload.comment.body, 'go ahead')
  }
  assert.equal(tapAs(readerOf(db, who.box)).action, WITHHELD_LABEL)
})

test('shapeText and sourceOf: untagged text is withheld from every agent; notIntegrationFiledSql', async () => {
  const { db, alice, box, integ, filed, who, frame } = await world()
  const t = `${CANARY} title`
  const owner = { ownerConvoId: integ.feedConvoId }
  assert.equal(shapeText(readerOf(db, who.client), t, integ.deviceId, owner), t)
  assert.equal(shapeText(readerOf(db, who.box), t, integ.deviceId, owner), null)
  moveItem(db, filed.item.id, 'coord', box.deviceId)
  frame(true)
  assert.equal(shapeText(readerOf(db, who.box), t, integ.deviceId, { ownerConvoId: 'coord' }), WITHHELD_TEXT)
  assert.equal(shapeText(readerOf(db, who.box), 'mine', box.deviceId, { ownerConvoId: 'coord' }), 'mine')
  assert.deepEqual(sourceOf(readerOf(db, who.box), integ.deviceId), SOURCE)
  assert.equal(sourceOf(readerOf(db, null, { as: 'federation' }), integ.deviceId), null)
  const n = db.prepare(`SELECT COUNT(*) AS n FROM items i WHERE ${notIntegrationFiledSql('i')}`).get().n
  assert.equal(n, 0)
})

test('integrationSource after removal: no slug, the device name and id', async () => {
  const { db, alice, box, integ, filed, who } = await world()
  moveItem(db, filed.item.id, 'coord', box.deviceId)
  db.prepare('DELETE FROM integrations WHERE device_id=?').run(integ.deviceId)
  const item = shapeItem(readerOf(db, who.client), getItem(db, alice.id, filed.item.id))
  assert.deepEqual(item.source, { type: 'integration', slug: null, display_name: 'CI', device_id: integ.deviceId })
})

test('shapeEvent: markers and fallback text of an integration item, per reader; feed messages reach no agent', async () => {
  const { db, alice, box, integ, filed, who, frame } = await world()
  const marker = {
    seq: 1, convo_id: 'coord', type: 'item', sender: 'user:alice',
    payload: {
      item_id: filed.item.id, num: 1, kind: 'question', title: `${CANARY} title`, action: 'commented', actions: [`${CANARY} yes`, 'No'],
      chosen_action: `${CANARY} yes`, origin_convo_id: integ.feedConvoId, origin_convo_title: 'CI',
      comment: { id: filed.tap.id, body: '', action: `${CANARY} yes`, actions: [], chosen_action: null },
    },
  }
  const fallback = { seq: 2, convo_id: 'coord', type: 'text', sender: 'user:alice', payload: { body: `📌 Question #1 "${CANARY} title" — alice commented:`, fallback_for: 'item', item_id: filed.item.id } }
  const feedMessage = { seq: 3, convo_id: integ.feedConvoId, type: 'text', sender: 'integration:CI', payload: { body: `${CANARY} message` } }
  const other = { seq: 4, convo_id: 'coord', type: 'text', sender: 'agent:box-a', payload: { body: 'hello' } }
  // Feed-owned: no agent receives the item's events at all.
  assert.equal(shapeEvent(readerOf(db, who.box), marker), null)
  assert.equal(shapeEvent(readerOf(db, who.box), fallback), null)
  assert.equal(shapeEvent(readerOf(db, who.box), feedMessage), null)
  assert.equal(shapeEvent(readerOf(db, who.box), other), other)
  const client = readerOf(db, who.client)
  assert.deepEqual(shapeEvent(client, feedMessage), feedMessage)
  assert.deepEqual(shapeEvent(client, marker).payload.source, SOURCE)
  assert.deepEqual(shapeEvent(client, marker).payload.comment.source, SOURCE)
  assert.ok(hasCanary(shapeEvent(client, marker)))
  moveItem(db, filed.item.id, 'coord', box.deviceId)
  frame(true)
  const framed = shapeEvent(readerOf(db, who.box), marker)
  assert.ok(hasCanary(framed)); assert.deepEqual(framed.payload.source, SOURCE); assert.deepEqual(framed.payload.comment.source, SOURCE)
  assert.deepEqual(shapeEvent(readerOf(db, who.box), fallback).payload.source, SOURCE)
  frame(false)
  const withheld = shapeEvent(readerOf(db, who.box), marker)
  assert.equal(hasCanary(withheld), false)
  assert.equal(withheld.payload.title, WITHHELD_TEXT)
  assert.equal(withheld.payload.comment.action, WITHHELD_LABEL)
  assert.deepEqual(withheld.payload.source, SOURCE); assert.deepEqual(withheld.payload.comment.source, SOURCE)
  const untaggedTap = { ...marker, payload: { ...marker.payload, comment: { ...marker.payload.comment, id: 'ic_unknown' } } }
  assert.equal(shapeEvent(readerOf(db, who.box), untaggedTap).payload.comment.action, WITHHELD_LABEL, 'a tap copies the item\'s label')
  const fb = shapeEvent(readerOf(db, who.box), fallback)
  assert.equal(fb.payload.body, `📌 Question #1 "${WITHHELD_TEXT}" — alice commented:`, 'the title is withheld, the line kept')
  const odd = shapeEvent(readerOf(db, who.box), { ...fallback, payload: { ...fallback.payload, body: `${CANARY} not a fallback line` } })
  assert.equal(odd.payload.body, WITHHELD_TEXT, 'a line that does not read as composed is withheld whole'); assert.equal(hasCanary(fb), false)
  const fed = shapeEvent(readerOf(db, null, { as: 'federation' }), marker)
  assert.equal(hasCanary(fed), false); assert.equal('source' in fed.payload, false); assert.equal('source' in fed.payload.comment, false)
  assert.equal(shapeEvent(readerOf(db, null, { as: 'org_peer' }), marker), null)
  // An ordinary item's marker is untouched.
  const own = createItem(db, { userId: alice.id, kind: 'task', title: 't', originConvoId: 'coord', originDeviceId: box.deviceId, createdBy: 'agent' }).item
  const plain = { ...marker, payload: { item_id: own.id, title: 't', actions: [] } }
  assert.equal(shapeEvent(readerOf(db, who.box), plain), plain)
})
