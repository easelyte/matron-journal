// A linked people chat between two journals: false messages, older journals,
// lost messages, and the order of live events.
import test from 'node:test'
import assert from 'node:assert/strict'
import { post, settle } from './people-chat-world.js'
import { places, send } from './people-chat-to-world.js'
import { answer, finishTurn, handOver, link, linked, linkOf, scene, shareMission, tap, unlink, workConvo, workLines } from './people-chat-link-world.js'
import { makeWsClient } from './helpers.js'
import { signEnvelope, newOpId } from '../src/federation-envelope.js'
import { PEER_TRIES_MAX, sweepLinks } from '../src/people-chat-links.js'

const two = 'two journals'
const ctxOf = (p) => ({ db: p.s.db, hub: p.s.hub })
const refOf = (p) => p.s.db.prepare("SELECT ref FROM fed_rooms WHERE kind='chat'").get().ref
const outbox = (p) => p.s.db.prepare("SELECT op, state FROM fed_outbox WHERE op='chat.mission' ORDER BY seq").all()
// A signed `chat.mission` from one person's journal to the other's.
async function wire(from, to, body) {
  const envelope = signEnvelope({ from: `${from.name}@${from.s.federation.host}`, to: `${to.name}@${to.s.federation.host}`, op: 'chat.mission', id: newOpId(),
    body: { chat: refOf(from), ...body } }, from.s.federation.key.privateKey)
  return to.s.http('/federation/v1', post(envelope))
}
const rows = (p) => p.s.db.prepare('SELECT count(*) FROM chat_links').pluck().get()

test('a link message is believed only for a share between these two, and starts nothing', async (t) => {
  const c = await scene(t, two)
  const { priya, sam } = c
  // Sam's own mission, not shared; and one Priya shared but took back.
  const alone = await sam.s.http('/missions', { token: sam.box.token, ...post({ convo_id: workConvo(sam, 'sams'), title: 'Sam alone' }) })
  const m = await shareMission(c, priya, sam)
  assert.equal((await priya.http('/grants/' + m.grant, { method: 'DELETE' })).status, 200)
  await c.flush()
  const before = sam.texts().length
  for (const grant of [m.grant, 'gr_unknown', alone.json.mission.id.replace(/^[a-z]+_/, 'gr_')]) {
    const r = await wire(priya, sam, { grant, rev: 1 })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.ok(JSON.stringify(r.json).includes('not_shared'))
  }
  for (const bad of [{ grant: 5, rev: 1 }, { grant: 'x', rev: 1 }, { grant: m.grant }, { grant: m.grant, rev: 0 }, { grant: m.grant, rev: '1' }]) assert.equal((await wire(priya, sam, bad)).status, 400, JSON.stringify(bad))
  assert.equal((await wire(priya, sam, { grant: null, rev: 9 })).status, 200)
  assert.deepEqual([rows(sam), sam.texts().length], [0, before])
  const other = await shareMission(c, priya, sam, { title: 'Posters' })
  assert.equal((await wire(priya, sam, { grant: other.grant, rev: 1 })).status, 200)
  assert.equal((await linkOf(sam)).title, 'Posters')
  assert.equal(sam.s.db.prepare('SELECT count(*) FROM chat_work').pluck().get(), 0)
  assert.equal(sam.bridge.frames.filter((f) => f.event === 'called').length, 0)
})

test('the newer link wins, whatever order the messages come in', async (t) => {
  const c = await scene(t, two)
  const { priya, sam } = c
  const [a, b] = [await shareMission(c, priya, sam, { title: 'Reels' }), await shareMission(c, priya, sam, { title: 'Posters' })]
  await wire(priya, sam, { grant: b.grant, rev: 5 })
  await wire(priya, sam, { grant: a.grant, rev: 4 })
  await wire(priya, sam, { grant: null, rev: 3 })
  assert.equal((await linkOf(sam)).title, 'Posters')
  const [low, high] = [a, b].sort((x, y) => (x.grant < y.grant ? -1 : 1))
  await wire(priya, sam, { grant: high.grant, rev: 6 })
  await wire(priya, sam, { grant: low.grant, rev: 6 })
  assert.equal((await linkOf(sam)).mission_id, high.idFor(sam), 'a tie goes the same way on both')
  await wire(priya, sam, { grant: null, rev: 7 })
  assert.equal(await linkOf(sam), null)
})

test('both link at the same moment and end on the same mission', async (t) => {
  const c = await scene(t, two)
  const { priya, sam } = c
  const [a, b] = [await shareMission(c, priya, sam, { title: 'Reels' }), await shareMission(c, sam, priya, { title: 'Posters' })]
  await Promise.all([link(priya, a.mission.id), link(sam, b.mission.id)])
  await c.flush()
  await c.flush()
  const [mine, theirs] = [await linkOf(priya), await linkOf(sam)]
  assert.equal(mine.title, theirs.title)
  assert.notEqual(mine.shared_by, theirs.shared_by)
})

test('an older journal is sent nothing, shows nothing red, and gets the finished sentence', async (t) => {
  const c = await linked(t, two, { samWork: 'off', samBridge: ['people_chat', 'people_chat_to'] })
  const { priya, sam } = c
  sam.phone = await sam.connect(sam.token)
  assert.deepEqual(outbox(priya), [])
  assert.equal((await linkOf(priya)).peer_sees, false)
  assert.equal(await linkOf(sam), null)
  const r = await handOver(priya, 'shorter')
  await tap(priya, 'Yes')
  await finishTurn(priya, r)
  await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'private words' })
  await send(priya, { body: 'and a normal message', to: 'peer' })
  assert.equal((await unlink(priya)).status, 200)
  await c.flush()
  const chat = (await priya.http('/people-chats/' + priya.half().id)).json.people_chat
  assert.equal(chat.state, 'open')
  assert.equal(priya.s.db.prepare("SELECT undelivered_at FROM fed_rooms WHERE kind='chat'").get().undelivered_at, null)
  assert.deepEqual(sam.texts().slice(-2).map((e) => e.payload.body), ["Priya's Claude finished some work", 'and a normal message'])
  assert.deepEqual([sam.lines('chat.linked'), sam.lines('chat.unlinked'), workLines(sam)], [[], [], []])
  // It is updated the same day: the next try gets through.
  assert.equal((await link(priya, c.m.mission.id)).status, 200)
  await c.flush()
  assert.equal(await linkOf(sam), null)
  sam.s.peopleChatWorkSwitch.set('on')
  sweepLinks(ctxOf(priya), Date.now() + 61_000)
  await c.flush()
  assert.equal((await linkOf(sam)).title, 'Reels')
  assert.equal((await linkOf(priya)).peer_sees, true)
})

test('a journal that refuses the message changes nothing in the chat, and waiting messages arrive', async (t) => {
  let refuse = false
  const c = await scene(t, two, { wrapClient: (client) => ({ ...client, postEnvelope: (base, envelope, ...rest) => refuse && envelope.op === 'chat.mission'
    ? Promise.resolve({ status: 400, body: { error: 'unknown_op' }, signed: true }) : client.postEnvelope(base, envelope, ...rest) }) })
  const { priya, sam } = c
  const m = await shareMission(c, priya, sam)
  refuse = true
  await link(priya, m.mission.id)
  await send(priya, { body: 'after the link', to: 'peer' })
  await c.flush()
  assert.equal(priya.s.db.prepare("SELECT undelivered_at FROM fed_rooms WHERE kind='chat'").get().undelivered_at, null)
  assert.equal(sam.texts().at(-1).payload.body, 'after the link')
  assert.equal((await linkOf(priya)).peer_sees, false)
  assert.deepEqual(priya.lines().filter((l) => /deliver/i.test(l)), [])
  assert.equal(outbox(priya).filter((x) => x.state === 'queued').length, 0)
  refuse = false
  sweepLinks(ctxOf(priya), Date.now() + 61_000)
  await c.flush()
  assert.equal((await linkOf(priya)).peer_sees, true)
  assert.equal(sam.lines('chat.linked').length, 1)
})

test('a journal that does not take the link is asked again for 7 days, then no more', async (t) => {
  const c = await linked(t, two, { samWork: 'off' })
  const { priya, sam } = c
  const start = Date.now()
  const row = () => priya.s.db.prepare('SELECT peer_tries AS tries, peer_next_at AS at FROM chat_links ORDER BY rev DESC LIMIT 1').get()
  const waits = []
  let now = start
  while (row().at != null) {
    assert.ok(waits.length < 100)
    waits.push(row().at - now)
    now = row().at
    sweepLinks(ctxOf(priya), now)
  }
  const [h, near] = [3600_000, (a, b) => Math.abs(a - b) < 60_000]
  assert.ok(near(waits[0], 60_000) && near(waits[1], 600_000) && near(waits[2], h) && waits.slice(3).every((w) => near(w, 6 * h)), waits.join())
  assert.ok(near(now - start, 7 * 24 * h + h + 660_000), 'seven days and the quick tries')
  assert.equal(waits.length, PEER_TRIES_MAX)
  // Well past the quick tries it still gets through: here, an unlink too.
  assert.equal((await link(priya, c.m.mission.id)).status, 200)
  for (let i = 0; i < 8; i++) sweepLinks(ctxOf(priya), row().at)
  sam.s.peopleChatWorkSwitch.set('on')
  sweepLinks(ctxOf(priya), row().at)
  await c.flush()
  assert.equal((await linkOf(sam)).title, 'Reels')
  sam.s.peopleChatWorkSwitch.set('off')
  assert.equal((await unlink(priya)).status, 200)
  for (let i = 0; i < 8; i++) sweepLinks(ctxOf(priya), row().at)
  sam.s.peopleChatWorkSwitch.set('on')
  sweepLinks(ctxOf(priya), row().at)
  await c.flush()
  assert.equal(await linkOf(sam), null)
  assert.equal(row().at, null, 'taken: nothing left to try')
})

test('a journal that is away gets the newest state from the outbox, and nothing older', async (t) => {
  let away = false
  const gone = () => Promise.reject(new Error('unreachable'))
  const c = await scene(t, two, { wrapClient: (client) => ({ ...client,
    fetchWellKnown: (...args) => away ? gone() : client.fetchWellKnown(...args), postEnvelope: (...args) => away ? gone() : client.postEnvelope(...args) }) })
  const { priya, sam } = c
  const [a, b] = [await shareMission(c, priya, sam, { title: 'Reels' }), await shareMission(c, priya, sam, { title: 'Posters' })]
  away = true
  const queued = () => priya.s.db.prepare("SELECT body, expires_at - created_at AS life FROM fed_outbox WHERE op='chat.mission' AND state='queued'").all()
  await link(priya, a.mission.id)
  await c.flush()
  assert.deepEqual(queued().map((q) => q.life), [7 * 24 * 3600_000], 'as long as a share taken back')
  sweepLinks(ctxOf(priya), Date.now() + 61_000)
  await c.flush()
  assert.equal(queued().length, 1, 'one waits, however often it is tried')
  await link(priya, b.mission.id)
  await c.flush()
  assert.deepEqual(queued().map((q) => JSON.parse(q.body).grant), [b.grant], 'the older one is dropped')
  away = false
  const due = () => priya.s.db.prepare("UPDATE fed_outbox SET next_at=0 WHERE state='queued'").run()
  due()
  await c.flush()
  assert.deepEqual([(await linkOf(sam)).title, sam.lines('chat.linked')], ['Posters', ['Priya linked this chat to Posters']])
  assert.equal((await linkOf(priya)).peer_sees, true)
  // A link that waits when the other person unlinks or the share ends is
  // not sent any more.
  away = true
  await unlink(priya)
  await link(priya, a.mission.id)
  await c.flush()
  assert.equal((await priya.http('/grants/' + a.grant, { method: 'DELETE' })).status, 200)
  away = false
  due()
  await c.flush()
  assert.ok(!sam.lines('chat.linked').some((l) => l.includes('Reels')))
  assert.equal(outbox(priya).at(-1).state, 'cancelled', 'not sent and refused: never sent')
  assert.deepEqual(priya.lines().filter((l) => /deliver/i.test(l)), [])
})

test('a contact the switch does not cover keeps the link on one side', async (t) => {
  const c = await linked(t, two, { samWork: 'Someone' })
  assert.equal((await linkOf(c.priya)).peer_sees, false)
  assert.equal(await linkOf(c.sam), null)
})

test('an older bridge: no link in its calls, no tools, and its chats are not picked', async (t) => {
  const c = await linked(t, 'one journal', { bridge: ['people_chat', 'people_chat_to'] })
  const { priya } = c
  const view = await linkOf(priya)
  assert.deepEqual([view.can_work, view.work_chat], [false, null])
  const r = await handOver(priya, 'shorter')
  assert.equal(r.error, 'forbidden')
  assert.equal(priya.bridge.frames.find((f) => f.event === 'called').link, undefined)
  assert.equal((await priya.http(`/people-chats/${priya.half().id}/link`)).json.work_chats.every((w) => !w.can_report), true)
})

for (const where of places) {
  test(`${where}: every event of linked work reaches the open apps in order`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const m = await shareMission(c, priya, sam)
    const apps = []
    for (const p of [priya, sam]) {
      const sock = await makeWsClient(p.s.base, { token: p.token, cursor: null })
      t.after(() => sock.close())
      await sock.waitFor((f) => f.op === 'hello_ok')
      apps.push({ p, sock, from: p.s.db.prepare('SELECT coalesce(max(seq),0) FROM events WHERE user_id=?').pluck().get(p.id) })
    }
    const check = async (label) => {
      await c.flush()
      await settle(40)
      for (const { p, sock, from } of apps) {
        assert.deepEqual(sock.journal().map((f) => f.seq), p.s.db.prepare('SELECT seq FROM events WHERE user_id=? AND seq>? ORDER BY seq').pluck().all(p.id, from), `${label}, ${p.name}`)
      }
    }
    await link(priya, m.mission.id)
    await check('link')
    const r = await handOver(priya, 'shorter', { item: m.items[0].num })
    await check('card')
    await tap(priya, 'Yes')
    await finishTurn(priya, r)
    await check('sent')
    await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'question', text: 'how?' })
    const n = await handOver(priya, 'so', { work_id: r.work_id })
    await finishTurn(priya, n)
    const { json: { seq } } = await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'there' })
    await priya.http(`/people-chats/${priya.half().id}/work/${r.work_id}/show`, post({ seq }))
    await check('answers')
    await handOver(priya, 'another')
    await priya.http('/grants/' + m.grant, { method: 'DELETE' })
    await check('share ended')
    assert.equal(await linkOf(sam), null)
  })

  test(`${where}: with the switch off again nothing stored reaches the other person`, async (t) => {
    const c = await linked(t, where)
    const { priya, sam } = c
    const r = await handOver(priya, 'shorter')
    await tap(priya, 'Yes')
    await finishTurn(priya, r)
    await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'question', text: 'private words' })
    for (const s of new Set([priya.s, sam.s])) s.peopleChatWorkSwitch.set('off')
    assert.equal(await linkOf(priya), null)
    assert.equal((await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'more' })).status, 404)
    await send(priya, { body: 'hello', to: 'peer' })
    // What an unsent stretch sends again: everything of the chat.
    if (where === two) priya.s.db.prepare("UPDATE fed_rooms SET gap_seq=1 WHERE kind='chat'").run()
    await priya.s.federationOutbox?.tick()
    await c.flush()
    assert.ok(!sam.texts().some((e) => /private words|question|is on it/.test(JSON.stringify(e.payload))))
    assert.equal(sam.texts().at(-1).payload.body, 'hello')
  })
}
