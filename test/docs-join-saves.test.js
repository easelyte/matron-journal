import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as key } from 'node:crypto'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { answerContact, getContactRaw, requestContact } from '../src/contacts.js'
import { saveAppliedGoogleEdit } from '../src/docs.js'
import { upsertConversation } from '../src/journal.js'
import { post, world } from './federation-world.js'
import { makeWsClient, startTestServer } from './helpers.js'

const MINUTE = 60_000
const inbox = '/docs/shared-with-me'

/** Moves only the clock; the server's own timers go on as usual. */
function clock(t) {
  const { now } = Date
  let ahead = 0
  t.mock.method(Date, 'now', () => now() + ahead)
  return (ms) => { ahead += ms }
}

async function setup(t) {
  const s = await startTestServer({ docShare: true, docEdit: true })
  t.after(() => s.close())
  const person = async (name) => {
    const user = await createUser(s.db, name, 'sample-password')
    const device = createClientDevice(s.db, user.id, name + '-web', 'web')
    return { id: user.id, device, call: (path, method = 'GET', body = null, token = device.token) => s.http(path, { method, body, token }) }
  }
  const alice = await person('alice')
  const bob = await person('bob')
  requestContact(s.db, { userId: alice.id, peerName: 'bob', by: 'user' })
  answerContact(s.db, { userId: bob.id, contactId: getContactRaw(s.db, bob.id, 'alice').id, decision: 'approve' })
  const box = createAgent(s.db, alice.id, 'Desk')
  upsertConversation(s.db, { id: 'plans', ownerUserId: alice.id, agentDeviceId: box.deviceId, agentKind: 'claude' })
  const { id } = (await alice.call('/conversations/plans/docs', 'POST', { title: 'Launch plan', markdown: 'Draft', mutation_key: key() }, box.token)).json.doc
  const head = () => s.db.prepare('SELECT version,markdown,updated_by FROM docs WHERE id=?').get(id)
  const saved = (r) => { assert.equal(r.status, 200, JSON.stringify(r.json)); return r }
  /** `sitting`: null for an app that sends none. */
  const type = async (markdown, { sitting = 'alice-laptop', token } = {}) => saved(await alice.call(`/docs/${id}`, 'PUT',
    { base_version: head().version, markdown, mutation_key: key(), ...(sitting && { sitting }) }, token))
  const restore = async (version) => saved(await alice.call(`/docs/${id}/versions/${version}/restore`, 'POST',
    { base_version: head().version, mutation_key: key() }))
  const agent = async (markdown) => saved(await alice.call(`/conversations/plans/docs/${id}`, 'PUT',
    { base_version: head().version, markdown, mutation_key: key() }, box.token))
  const share = async () => (await alice.call(`/docs/${id}/share`, 'POST',
    { contact_id: getContactRaw(s.db, alice.id, 'bob').id, base_version: head().version, mutation_key: key(), role: 'edit' })).json.share_id
  const theirs = (shareId) => async (markdown, sitting = 'bob-laptop') => {
    const { base } = (await bob.call(`${inbox}/${shareId}`)).json
    return saved(await bob.call(`${inbox}/${shareId}`, 'PUT', { base, markdown, mutation_key: key(), ...(sitting && { sitting }) }))
  }
  /** The texts one can go back to, oldest first, and the current one. */
  const texts = () => [...s.db.prepare('SELECT markdown FROM doc_versions WHERE doc_id=? ORDER BY version').pluck().all(id), head().markdown]
  return { s, alice, bob, id, head, type, restore, agent, share, theirs, texts }
}

test('one sitting\'s saves are one version', async (t) => {
  const wait = clock(t)
  const { alice, id, head, type, texts } = await setup(t)
  for (const markdown of ['D', 'Do', 'Doo', 'Doors']) { await type(markdown); wait(3000) }
  assert.deepEqual(texts(), ['Draft', 'Doors'])
  assert.equal(head().version, 5, 'every save still has a number of its own')
  const { versions } = (await alice.call(`/docs/${id}/versions`)).json
  assert.deepEqual(versions.map((v) => [v.version, v.by_name]), [[5, 'You'], [1, 'Desk']])
  const stale = await alice.call(`/docs/${id}`, 'PUT', { base_version: 4, markdown: 'Other', mutation_key: key() })
  assert.deepEqual([stale.status, stale.json.current_version], [409, 5])
  const body = { base_version: 5, markdown: 'Doors open', mutation_key: key(), sitting: 'alice-laptop' }
  const first = await alice.call(`/docs/${id}`, 'PUT', body)
  await type('Doors open at 8')
  assert.deepEqual(await alice.call(`/docs/${id}`, 'PUT', { ...body, sitting: 'opened-anew' }), first, 'a retry gets the first answer')
  assert.deepEqual(texts(), ['Draft', 'Doors open at 8'])
})

test('a pause of ten minutes starts a new version', async (t) => {
  const wait = clock(t)
  const { type, texts } = await setup(t)
  await type('One')
  wait(9 * MINUTE)
  await type('Two')
  wait(10 * MINUTE)
  await type('Three')
  await type('Four')
  assert.deepEqual(texts(), ['Draft', 'Two', 'Four'])
})

test('a long sitting leaves a version every half hour', async (t) => {
  const wait = clock(t)
  const { type, texts } = await setup(t)
  for (let minute = 0; minute <= 95; minute += 5) { await type(`Minute ${minute}`); wait(5 * MINUTE) }
  assert.deepEqual(texts(), ['Draft', 'Minute 25', 'Minute 55', 'Minute 85', 'Minute 95'])
})

test('a document just started', async (t) => {
  const wait = clock(t)
  const { s, alice } = await setup(t)
  const { id } = (await alice.call('/docs', 'POST', { mutation_key: key() })).json.doc
  let base = 1
  const put = (fields) => alice.call(`/docs/${id}`, 'PUT', { base_version: base++, mutation_key: key(), sitting: 'alice-laptop', ...fields })
  for (const fields of [{ title: 'Par' }, { title: 'Party' }, { markdown: 'Cake' }]) { await put(fields); wait(3000) }
  const older = () => s.db.prepare('SELECT title,markdown FROM doc_versions WHERE doc_id=? ORDER BY version').all(id)
  assert.deepEqual(older(), [{ title: 'Untitled', markdown: '' }])
  wait(31 * MINUTE)
  await put({ markdown: 'Tea' })
  assert.deepEqual(older(), [{ title: 'Untitled', markdown: '' }, { title: 'Party', markdown: 'Cake' }])
})

test('two people taking turns keep each other\'s text', async (t) => {
  const { type, share, theirs, texts, head } = await setup(t)
  const bobTypes = theirs(await share())
  await type('Alice 1')
  await type('Alice 2')
  await bobTypes('Bob 1')
  await bobTypes('Bob 2')
  assert.equal(head().updated_by, 'recipient')
  await type('Alice 3')
  await bobTypes('Bob 3')
  await type('Alice 4')
  await type('Alice 5')
  assert.deepEqual(texts(), ['Draft', 'Alice 2', 'Bob 2', 'Alice 3', 'Bob 3', 'Alice 5'])
})

test('an earlier share\'s text is not joined by the next one\'s', async (t) => {
  const { alice, id, share, theirs, texts } = await setup(t)
  const first = await share()
  await theirs(first)('Bob 1')
  assert.equal((await alice.call(`/docs/${id}/share/${first}`, 'DELETE')).status, 204)
  await theirs(await share())('Bob 2')
  assert.deepEqual(texts(), ['Draft', 'Bob 1', 'Bob 2'])
})

test('an agent\'s saves stay versions of their own', async (t) => {
  const { type, agent, texts } = await setup(t)
  await type('Alice 1')
  await type('Alice 2')
  await agent('Agent 1')
  await agent('Agent 2')
  await type('Alice 3')
  await type('Alice 4')
  assert.deepEqual(texts(), ['Draft', 'Alice 2', 'Agent 1', 'Agent 2', 'Alice 4'])
})

test('typing for long does not push out the older versions', async (t) => {
  const wait = clock(t)
  const { agent, type, texts } = await setup(t)
  for (let n = 1; n <= 60; n++) await agent(`Agent ${n}`)
  assert.deepEqual([texts().length, texts()[0]], [51, 'Agent 10'])
  for (let n = 1; n <= 200; n++) { await type(`Alice ${n}`); wait(3000) }
  assert.deepEqual([texts().length, texts()[0], texts().at(-2), texts().at(-1)], [51, 'Agent 11', 'Agent 60', 'Alice 200'])
})

test('going back and a used Google suggestion keep the text before them', async (t) => {
  const { s, alice, id, head, type, restore, texts } = await setup(t)
  await type('Alice 1')
  await type('Alice 2')
  await restore(1)
  assert.deepEqual(texts(), ['Draft', 'Alice 2', 'Draft'])
  await type('Alice 3')
  assert.deepEqual(texts(), ['Draft', 'Alice 2', 'Draft', 'Alice 3'])
  const who = { kind: 'client', userId: alice.id, deviceId: alice.device.deviceId }
  assert.ok(s.db.transaction(() => saveAppliedGoogleEdit(s.db, who, id, head().version, 'From Google', Date.now()))())
  await type('From Google')
  assert.deepEqual(texts(), ['Draft', 'Alice 2', 'Draft', 'Alice 3', 'From Google'], 'an unchanged save changes nothing')
  await type('Alice 4')
  await type('Alice 5')
  assert.deepEqual(texts(), ['Draft', 'Alice 2', 'Draft', 'Alice 3', 'From Google', 'Alice 5'])
})

test('a version that Google has or that is under review stays', async (t) => {
  const { s, alice, id, head, type, texts } = await setup(t)
  await type('Alice 1')
  s.db.prepare(`INSERT INTO google_review_drafts VALUES('review',?,?,'file','plans','{}',?,NULL,'{}','requested',0)`)
    .run(alice.id, id, head().version)
  await type('Alice 2')
  await type('Alice 3')
  assert.deepEqual(texts(), ['Draft', 'Alice 1', 'Alice 3'])
  s.db.prepare("UPDATE google_review_drafts SET state='cancelled',base_version=?").run(head().version)
  await type('Alice 4')
  assert.deepEqual(texts(), ['Draft', 'Alice 1', 'Alice 4'])
  const columns = s.db.pragma('table_info(google_publications)')
  const row = Object.fromEntries(columns.map(({ name, type }) => [name, type === 'INTEGER' ? 1 : 'x']))
  Object.assign(row, { owner_id: alice.id, doc_id: id, version: head().version })
  s.db.pragma('foreign_keys=OFF')
  s.db.prepare(`INSERT INTO google_publications(${Object.keys(row)}) VALUES(${Object.keys(row).map((name) => '@' + name)})`).run(row)
  await type('Alice 5')
  assert.deepEqual(texts(), ['Draft', 'Alice 1', 'Alice 4', 'Alice 5'])
  for (const [state, kept] of [['queued', true], ['claimed', true], ['failed', false]]) {
    const op = { op_id: state, request_id: state, request_hash: 'x', owner_id: alice.id, device_id: 1, doc_id: id, doc_version: head().version,
      kind: 'send_version', intent_json: '{}', created_at: 0, expires_at: 0, state }
    s.db.prepare(`INSERT INTO google_ops(${Object.keys(op)}) VALUES(${Object.keys(op).map((name) => '@' + name)})`).run(op)
    const before = head().markdown
    await type(before + '.')
    assert.equal(texts().includes(before), kept, state)
  }
})

test('two devices, an app that sends no sitting and a restored text are not joined', async (t) => {
  const { s, alice, id, type, restore, share, theirs, texts } = await setup(t)
  const phone = createClientDevice(s.db, alice.id, 'alice-phone', 'web')
  await type('Laptop 1')
  await type('Laptop 2')
  await type('Phone 1', { sitting: 'alice-phone', token: phone.token })
  await type('Phone 2', { sitting: 'alice-phone', token: phone.token })
  await type('Laptop 3')
  assert.deepEqual(texts(), ['Draft', 'Laptop 2', 'Phone 2', 'Laptop 3'])
  await type('Older app 1', { sitting: null })
  await type('Older app 2', { sitting: null })
  assert.deepEqual(texts().slice(3), ['Laptop 3', 'Older app 1', 'Older app 2'])
  const bobTypes = theirs(await share())
  await bobTypes('Bob laptop', 'alice-phone')
  await bobTypes('Bob phone', 'bob-phone')
  await bobTypes('Bob older app', null)
  await bobTypes('Bob laptop 2')
  assert.deepEqual(texts().slice(5), ['Older app 2', 'Bob laptop', 'Bob phone', 'Bob older app', 'Bob laptop 2'])
  assert.equal((await alice.call(`/docs/${id}`)).json.sitting, undefined)
})

test('a text gone back to survives typing on, also when its source is trimmed', async (t) => {
  const { type, agent, restore, texts } = await setup(t)
  for (let n = 1; n <= 50; n++) await agent(`Agent ${n}`)
  await restore(1)
  await type('Draft!')
  await type('Draft!!')
  assert.deepEqual(texts().slice(-3), ['Agent 50', 'Draft', 'Draft!!'])
})

test('a save without a change does not make a sitting longer', async (t) => {
  const wait = clock(t)
  const { type, texts } = await setup(t)
  await type('Minute 0')
  wait(9 * MINUTE)
  await type('Minute 0')
  for (let minute = 9; minute < 39; minute += 5) { await type(`Minute ${minute}`); wait(5 * MINUTE) }
  assert.deepEqual(texts(), ['Draft', 'Minute 29', 'Minute 34'])
})

test('a clock set back does not join the text from before', async (t) => {
  const wait = clock(t)
  const { type, texts } = await setup(t)
  wait(24 * 60 * MINUTE)
  await type('Before')
  wait(-24 * 60 * MINUTE)
  for (let minute = 0; minute <= 60; minute += 5) { await type(`Minute ${minute}`); wait(5 * MINUTE) }
  assert.deepEqual(texts(), ['Draft', 'Before', 'Minute 25', 'Minute 55', 'Minute 60'])
})

test('a save that takes out most of a text keeps it', async (t) => {
  const { type, texts } = await setup(t)
  const lines = (n) => Array.from({ length: n }, (_, i) => `Line ${i} of the launch plan`).join('\n')
  await type(lines(20))
  await type(lines(19))
  assert.equal(texts().length, 2)
  await type(lines(12))
  assert.deepEqual(texts(), ['Draft', lines(19), lines(12)])
  await type(lines(5))
  assert.deepEqual(texts(), ['Draft', lines(19), lines(12), lines(5)])
  await type('')
  assert.equal(texts().length, 4, 'a short text is typed again soon enough')
  await type(lines(20))
  await type('x'.repeat(lines(20).length))
  assert.deepEqual(texts(), ['Draft', lines(19), lines(12), lines(20), 'x'.repeat(lines(20).length)], 'pasted over')
})

for (const [name, step, least] of [['a third at a time', 0.67, 1], ['a few lines at a time', 0.97, 0.9]]) {
  test(`a text written and then deleted ${name} is kept once`, async (t) => {
    const wait = clock(t)
    const { type, texts } = await setup(t)
    const lines = (n) => Array.from({ length: n }, (_, i) => `Line ${i} of the launch plan`).join('\n')
    for (let n = 50; n <= 800; n += 50) { await type(lines(n)); wait(MINUTE) }
    for (let n = 800; n > 0;) { n = Math.floor(n * step); await type(lines(n)); wait(2000) }
    const kept = texts()
    assert.equal(kept.length, 3)
    assert.equal(kept[0], 'Draft')
    assert.ok(kept[1].length >= lines(800).length * least, `${kept[1].length} of ${lines(800).length}`)
    assert.equal(kept[2], '')
  })
}

test('an old document keeps its text at the first letter', async (t) => {
  const { s, type, agent, texts } = await setup(t)
  const pass = (days) => ['docs', 'doc_versions'].forEach((table) => s.db.prepare(`UPDATE ${table} SET updated_at=updated_at-?`).run(days * 24 * 60 * MINUTE))
  await agent('Old and dear')
  pass(91)
  await type('O')
  assert.deepEqual(texts(), ['Old and dear', 'O'], 'only what was replaced 90 days ago goes')
  pass(89)
  await type('On')
  assert.deepEqual(texts(), ['Old and dear', 'O', 'On'])
  pass(91)
  await type('On')
  assert.deepEqual(texts(), ['O', 'On'], 'the newest older one always stays')
})

test('a sitting is a short plain id', async (t) => {
  const { alice, bob, id, head, share } = await setup(t)
  const shareId = await share()
  const { base } = (await bob.call(`${inbox}/${shareId}`)).json
  for (const sitting of ['', 'short', 'x'.repeat(65), 'with space', 7, null]) {
    const own = await alice.call(`/docs/${id}`, 'PUT', { base_version: head().version, markdown: 'No', mutation_key: key(), sitting })
    const theirs = await bob.call(`${inbox}/${shareId}`, 'PUT', { base, markdown: 'No', mutation_key: key(), sitting })
    assert.deepEqual([own.status, theirs.status, head().markdown], [400, 400, 'Draft'], String(sitting))
  }
})

test('the journal says that it joins saves', async (t) => {
  const { s, alice, bob, share } = await setup(t)
  const hello = async (features) => {
    const socket = await makeWsClient(s.base, { token: alice.device.token, hello: { features } })
    t.after(() => socket.close())
    return (await socket.waitFor((f) => f.op === 'hello_ok')).features.docs_join_saves
  }
  assert.equal(await hello(['docs', 'docs_edit_v1', 'docs_join_saves']), true)
  assert.equal(await hello(['docs', 'docs_edit_v1']), undefined)
  assert.equal((await bob.call(`${inbox}/${await share()}`)).json.joins_saves, true)
})

for (const old of [false, true]) test(old ? 'saves to an older journal are versions of their own' : 'saves from another journal are joined', async (t) => {
  const w = await world(t, {
    names: ['alice', 'bob'],
    serverOptions: Object.fromEntries(['a.example', 'b.example'].map((host) => [host, { docShare: true, docEdit: true }])),
    wrapClient: (client) => ({ ...client, async postEnvelope(...args) {
      const answer = await client.postEnvelope(...args)
      if (old) delete answer.body?.result?.body?.joins_saves
      return answer
    } }),
  })
  const { alice, bob } = w.phones
  w.a.db.prepare(`INSERT INTO docs(id,user_id,home_kind,home_id,origin_convo_id,title,markdown,bytes,version,updated_at,updated_convo_id,updated_device_id,updated_by)
    VALUES('plan',?,'chat','','','Launch plan','Draft',5,1,?,'',1,'user')`).run(w.users.alice.id, Date.now())
  const { share_id: id } = (await alice('/docs/plan/share', post({ base_version: 1, mutation_key: key(), role: 'edit',
    contact_id: getContactRaw(w.a.db, w.users.alice.id, 'bob@b.example').id }))).json
  await w.settle()
  for (const markdown of ['Bob 1', 'Bob 2', 'Bob 3']) {
    const view = (await bob(`${inbox}/${id}`)).json
    assert.equal(view.joins_saves, old ? undefined : true)
    const r = await bob(`${inbox}/${id}`, { ...post({ base: view.base, markdown, mutation_key: key(),
      ...(view.joins_saves && { sitting: 'bob-laptop' }) }), method: 'PUT' })
    assert.equal(r.status, 200, JSON.stringify(r.json))
  }
  const { version } = w.a.db.prepare("SELECT version FROM docs WHERE id='plan'").get()
  assert.equal((await alice('/docs/plan', { ...post({ base_version: version, markdown: 'Alice', mutation_key: key() }), method: 'PUT' })).status, 200)
  assert.deepEqual(w.a.db.prepare("SELECT version,markdown,updated_by FROM doc_versions WHERE doc_id='plan' ORDER BY version").all(), [
    { version: 1, markdown: 'Draft', updated_by: 'user' },
    ...(old ? [2, 3] : []).map((version) => ({ version, markdown: `Bob ${version - 1}`, updated_by: 'recipient' })),
    { version: 4, markdown: 'Bob 3', updated_by: 'recipient' },
  ])
})
