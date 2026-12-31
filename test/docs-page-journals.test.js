import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getContactRaw, contactRow } from '../src/contacts.js'
import { setApnsRegistration } from '../src/db.js'
import { newOpId, signEnvelope } from '../src/federation-envelope.js'
import { setConvoNotify } from '../src/notify.js'
import { ensurePeopleConvo } from '../src/people-convo.js'
import { makeWsClient } from './helpers.js'
import { post, world } from './federation-world.js'

const cards = '/docs/share-cards'
const inbox = '/docs/shared-with-me'
const from = 'sam@a.example'
const key = () => randomUUID()

async function until(check, what = 'it never happened') {
  for (let n = 0; n < 300; n++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(what)
}

// Sam on a.example shares with Priya on b.example.
async function setup(t, { old, disk, reply } = {}) {
  const dir = disk ? await mkdtemp(join(tmpdir(), 'matron-docs-page-')) : null
  if (dir) t.after(() => rm(dir, { recursive: true, force: true }))
  const pushes = []
  const net = { reads: 0, down: false }
  const w = await world(t, {
    names: ['sam', 'priya'],
    apnsClients: { 'b.example': { send: async (request) => { pushes.push(request); return { status: 200 } } } },
    serverOptions: Object.fromEntries(['a.example', 'b.example'].map((host) => [host,
      { docShare: true, docEdit: !(old && host === 'a.example'), ...(dir ? { dbPath: join(dir, host + '.db') } : {}) }])),
    wrapClient: (client) => ({ ...client, async postEnvelope(...args) {
      if (args[1].op !== 'doc.read') return client.postEnvelope(...args)
      net.reads++
      if (net.down) throw new Error('unreachable')
      if (net.hold && args[1].body.mode === 'card') { net.waiting = true; await net.hold }
      const answer = await client.postEnvelope(...args)
      reply?.(answer.body?.result?.body)
      return answer
    } }),
  })
  const { sam, priya } = w.phones
  const device = w.b.db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='client'").pluck().get(w.users.priya.id)
  setApnsRegistration(w.b.db, device, { apnsToken: 'sample-token', apnsEnv: 'prod' })
  const make = async (title = 'Launch plan') => {
    w.a.db.prepare(`INSERT INTO docs(id,user_id,home_kind,home_id,origin_convo_id,title,markdown,bytes,version,updated_at,updated_convo_id,updated_device_id,updated_by)
      VALUES(?,?,'chat','','',?,'Draft',5,1,?,'',1,'user')`).run('doc_' + title.replaceAll(' ', '-'), w.users.sam.id, title, Date.now())
    return 'doc_' + title.replaceAll(' ', '-')
  }
  const share = async (docId, role = old ? 'comment' : 'edit') => {
    const r = await sam(`/docs/${docId}/share`, post({ contact_id: getContactRaw(w.a.db, w.users.sam.id, 'priya@b.example').id, base_version: 1, mutation_key: key(), role }))
    assert.equal(r.status, 201, JSON.stringify(r.json))
    await w.settle()
    return r.json.share_id
  }
  let b = w.b
  const row = (id) => b.db.prepare('SELECT * FROM doc_share_inbox WHERE id=?').get(id)
  const caught = (id) => until(() => { const r = row(id); return r.ended_at !== null || r.known_revision >= r.revision }, 'the change was not read')
  const save = (docId, base_version, fields) => sam(`/docs/${docId}`, { method: 'PUT', body: { base_version, mutation_key: key(), ...fields } })
  return { ...w, sam, priya, net, make, share, row, caught, save,
    alerts: () => pushes.filter((push) => push.pushType === 'alert' && push.category !== 'badge'),
    arrivals: async () => (await priya(cards)).json.cards.filter((card) => card.kind === 'shared'),
    list: async () => (await priya(inbox)).json,
    async restartReader(opts) { b = await w.restartJournal('b.example', opts); return b } }
}

test('the received list is what the last notices said, newest change first', async (t) => {
  const w = await setup(t)
  const socket = await makeWsClient(w.b.base, { token: w.tokens.priya, hello: { features: ['docs_share_v1'] } })
  t.after(() => socket.close())
  const first = await w.make(), second = await w.make('Guest list')
  const one = await w.share(first)
  await w.caught(one)
  w.a.db.prepare('UPDATE docs SET updated_at=updated_at+1 WHERE id=?').run(second)
  const two = await w.share(second)
  await w.caught(two)
  assert.deepEqual((await w.list()).shares.map((s) => s.share_id), [two, one])
  w.a.db.prepare('UPDATE docs SET updated_at=updated_at-1000').run()
  w.b.db.prepare('UPDATE doc_share_inbox SET updated_at=updated_at-1000').run()
  assert.equal((await w.save(first, 1, { markdown: 'Second draft', title: 'Launch day' })).status, 200)
  await w.settle()
  await w.caught(one)
  const reads = w.net.reads
  const seen = socket.frames.filter((f) => f.op === 'refresh').length
  assert.ok(seen >= 3, 'the app hears of what was read')
  await w.stopJournal('a.example')
  const { shares, ...page } = await w.list()
  assert.deepEqual(page, { next_cursor: null })
  const { updated_at, ...top } = shares[0]
  assert.ok(updated_at > 0)
  assert.deepEqual(top, { share_id: one, revision: 2, title: 'Launch day', version: 2, owner_label: from, mission: null, project: null, role: 'edit', last_by: 'owner' })
  assert.equal(shares[1].title, 'Guest list')
  assert.equal(w.net.reads, reads, 'no live read')
  assert.equal((await w.priya(`${inbox}/${one}`)).status, 503)
})

test('an older journal says no last editor', async (t) => {
  const w = await setup(t, { old: true })
  const id = await w.share(await w.make())
  await w.caught(id)
  const [row] = (await w.list()).shares
  assert.deepEqual([row.title, row.role, row.last_by], ['Launch plan', 'comment', null])
  const [card] = await w.arrivals()
  assert.deepEqual([card.title, card.role], [`${from} shared “Launch plan” with you`, 'comment'])
})

test('one card per share between two journals, opened, updated and ended', async (t) => {
  const w = await setup(t)
  const docId = await w.make()
  const id = await w.share(docId)
  await w.caught(id)
  const [card] = await w.arrivals()
  assert.deepEqual([card.share_id, card.role, card.owner_label, card.doc_title], [id, 'edit', from, 'Launch plan'])
  assert.equal(w.alerts().length, 1)
  assert.ok(!JSON.stringify(w.alerts()).includes('Launch plan'))

  assert.equal((await w.sam(`/docs/${docId}/share/${id}`, { method: 'PATCH', body: { role: 'comment' } })).status, 200)
  assert.equal((await w.save(docId, 1, { title: 'Launch day' })).status, 200)
  await w.settle()
  await w.caught(id)
  const [changed] = await w.arrivals()
  assert.deepEqual([changed.id, changed.role, changed.doc_title], [card.id, 'comment', 'Launch day'])

  assert.equal((await w.priya(`${inbox}/${id}`)).status, 200)
  assert.deepEqual(await w.arrivals(), [])
  assert.equal((await w.save(docId, 2, { markdown: 'More' })).status, 200)
  await w.settle()
  await w.caught(id)
  assert.deepEqual([await w.arrivals(), w.alerts().length], [[], 1])

  const other = await w.share(await w.make('Guest list'))
  await w.caught(other)
  const [open] = await w.arrivals()
  assert.equal((await w.sam(`/docs/doc_Guest-list/share/${other}`, { method: 'DELETE' })).status, 204)
  await w.settle()
  assert.deepEqual(await w.arrivals(), [])
  assert.equal((await w.priya(`${cards}/${open.id}`)).status, 404)
  assert.equal(w.b.db.prepare('SELECT state FROM items WHERE id=?').pluck().get(open.id), 'closed')
  const { title, updated_at, last_by } = w.row(other)
  assert.deepEqual([title, updated_at, last_by], [null, null, null], 'nothing of an ended share is kept')
})

test('a card that is over while the list waits for another journal is not in the answer', async (t) => {
  const w = await setup(t)
  const titles = ['Launch plan', 'Guest list', 'Menu', 'Budget']
  const ids = []
  for (const title of titles) {
    ids.push(await w.share(await w.make(title)))
    await w.caught(ids.at(-1))
  }
  const said = await w.sam(`/docs/doc_Launch-plan/sharing/threads`, post({ share_id: ids[0], mutation_key: key(), base_version: 1, text: 'See this',
    anchor: { quote: 'Draft', occurrence: 1, occurrences: 1 } }))
  assert.equal(said.status, 201, JSON.stringify(said.json))
  await w.settle()
  const open = await w.arrivals()
  assert.equal(open.length, 4)
  let release
  w.net.hold = new Promise((resolve) => { release = resolve })
  const asked = w.priya(cards)
  await until(() => w.net.waiting, 'the comment card was not read')
  assert.equal((await w.sam(`/docs/doc_Guest-list/share/${ids[1]}`, { method: 'DELETE' })).status, 204)
  await w.settle()
  assert.notEqual(w.row(ids[1]).ended_at, null)
  const seen = open.find((card) => card.share_id === ids[2])
  assert.equal((await w.priya(`${cards}/${seen.id}`, { method: 'PATCH', body: { alert_revision: 1 } })).status, 204)
  w.net.hold = null
  release()
  const { json } = await asked
  assert.equal(json.incomplete, undefined, 'the comment card made it in time')
  assert.deepEqual(json.cards.filter((card) => card.kind === 'shared').map((card) => card.doc_title).sort(), ['Budget', 'Launch plan'])
  assert.equal(json.cards.length, 3)
})

test('a journal that goes down after sharing is read when it is back', async (t) => {
  const w = await setup(t, { disk: true })
  w.net.down = true
  const id = await w.share(await w.make())
  await until(() => w.net.reads === 1)
  assert.deepEqual(await w.list(), { shares: [], next_cursor: null, incomplete: true })
  assert.deepEqual(await w.arrivals(), [])
  w.net.down = false
  await w.restartReader()
  await w.caught(id)
  assert.equal((await w.arrivals()).length, 1)
  assert.deepEqual((await w.list()).shares.map((s) => s.title), ['Launch plan'])
  await w.restartReader()
  assert.equal((await w.arrivals()).length, 1)
})

test('shares from before are read into the list without a card', async (t) => {
  const w = await setup(t, { disk: true })
  const id = await w.share(await w.make())
  await w.caught(id)
  // As the version before leaves it.
  w.b.db.prepare('DELETE FROM items WHERE id IN (SELECT item_id FROM doc_share_arrivals)').run()
  w.b.db.exec('DROP TRIGGER doc_inbox_end_forget; DROP TABLE doc_share_arrivals')
  for (const column of ['title', 'version', 'updated_at', 'role', 'last_by', 'known_revision', 'announce']) w.b.db.exec(`ALTER TABLE doc_share_inbox DROP COLUMN ${column}`)
  await w.restartReader()
  await w.caught(id)
  assert.deepEqual((await w.list()).shares.map((s) => s.title), ['Launch plan'])
  assert.deepEqual(await w.arrivals(), [])
})

test('blocking the person before their document was read leaves no card', async (t) => {
  const w = await setup(t)
  w.net.down = true
  const id = await w.share(await w.make())
  await until(() => w.net.reads === 1)
  const contact = contactRow(getContactRaw(w.b.db, w.users.priya.id, from))
  assert.equal((await w.priya(`/contacts/${contact.id}/block`, post({}))).status, 200)
  w.net.down = false
  await w.settle()
  assert.notEqual(w.row(id).ended_at, null)
  assert.deepEqual([(await w.list()).shares, await w.arrivals(), w.alerts()], [[], [], []])
})

test('a paused share is out of the list and its card waits', async (t) => {
  const w = await setup(t)
  const id = await w.share(await w.make())
  await w.caught(id)
  const [card] = await w.arrivals()
  w.a.db.prepare('INSERT INTO panic_locks(user_id,since) VALUES(?,?)').run(w.users.sam.id, Date.now())
  await w.settle()
  await w.caught(id)
  assert.deepEqual(await w.list(), { shares: [], next_cursor: null })
  assert.equal((await w.priya(`${cards}/${card.id}`)).status, 423)
  assert.deepEqual((await w.priya('/items?docs_share=1&state=open')).json.items, [])
  w.a.db.prepare('UPDATE panic_locks SET cleared_at=? WHERE user_id=?').run(Date.now(), w.users.sam.id)
  await w.settle()
  await w.caught(id)
  assert.deepEqual([(await w.list()).shares.length, (await w.arrivals())[0].id, w.alerts().length], [1, card.id, 1])
})

test('a day of quiet, and what the other journal may not decide', async (t) => {
  const w = await setup(t, { reply(body) {
    if (body?.title) Object.assign(body, { title: 'Plan”\u202e [open](https://example.com)', updated_at: Date.now() + 9e9 })
  } })
  setConvoNotify(w.b.db, w.users.priya.id, ensurePeopleConvo(w.b.db, w.users.priya.id).id, { mute_until: Date.now() + 24 * 3600_000 })
  const id = await w.share(await w.make())
  await w.caught(id)
  const [card] = await w.arrivals()
  assert.deepEqual([card.title, w.alerts()], [`${from} shared “Plan' [open](https://example.com)” with you`, []])
  const [row] = (await w.list()).shares
  assert.ok(row.updated_at <= Date.now(), 'not on top for ever')
  assert.doesNotMatch(row.title, /\u202e/)
})

test('a document posted in a people chat gets no card of its own', async (t) => {
  const w = await setup(t)
  const offer = (in_chat) => {
    const share_id = randomUUID()
    return [share_id, w.b.http('/federation/v1', post(signEnvelope({ from, to: 'priya@b.example', op: 'doc.offer', id: newOpId(),
      body: { share_id, revision: 1, created_at: Date.now(), ...(in_chat ? { in_chat } : {}) } }, w.a.federation.key.privateKey)))]
  }
  const [quiet, sent] = offer(true)
  assert.equal((await sent).status, 200)
  const [told, sentToo] = offer()
  assert.equal((await sentToo).status, 200)
  assert.deepEqual([w.row(quiet).announce, w.row(told).announce], [0, 1])
})
