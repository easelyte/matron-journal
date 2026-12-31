// Work handed over from a linked people chat: what reaches the work chat,
// what the person sees, and what comes back.
import test from 'node:test'
import assert from 'node:assert/strict'
import { post, settle } from './people-chat-world.js'
import { places, send, ask } from './people-chat-to-world.js'
import { op, answer, card, CHAT, finishTurn, handOver, linked, linkOf, pick, requests, sessionState, tap, workConvo, workLines } from './people-chat-link-world.js'
import { createAgent } from '../src/auth.js'
import { createItem } from '../src/items.js'

const bodies = (p) => workLines(p).map((e) => e.payload.body)
const states = (p) => workLines(p).map((e) => e.payload.work_state)
// Priya has said yes once; her chat for the mission is `edit-Priya`.
async function ready(t, where, opts) {
  const c = await linked(t, where, opts)
  c.priya.s.db.prepare('UPDATE chat_links SET work_ok_at=1 WHERE user_id=?').run(c.priya.id)
  return c
}

for (const where of places) {
  test(`${where}: the first request asks once, then goes out word for word`, async (t) => {
    const { priya, sam, m, flush } = await linked(t, where)
    const r = await handOver(priya, 'make the second one shorter', { item: m.items[1].num })
    assert.equal(r.state, 'asking')
    assert.deepEqual(requests(priya, 'edit-Priya'), [])
    const c = card(priya)
    assert.deepEqual([c.title, c.body, JSON.parse(c.actions)], ['Let Claude do work from this chat?', 'It works in your chat “Reels edit”. Its answers are only for you. Sam sees which item changed.', ['Yes', 'Not now']])
    const marker = priya.s.db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='item' ORDER BY seq DESC LIMIT 1").get(priya.half().convo_id)
    const about = { card: 'allow', work_id: r.work_id, chat_id: priya.half().id, work_chat: { convo_id: 'edit-Priya', title: 'Reels edit', box: priya.s.db.prepare('SELECT name FROM devices WHERE id=?').get(priya.box.deviceId).name, can_report: true } }
    assert.deepEqual(JSON.parse(marker.payload).chat_work, about)
    assert.deepEqual((await priya.http('/items/' + c.id)).json.item.chat_work, about)
    assert.equal((await priya.s.http(`/items/${c.id}/comments`, { token: priya.box.token, ...post({ action: 'Yes' }) })).status, 404, 'not for an agent')
    assert.equal((await tap(priya, 'Yes', c)).status, 200)
    const [sent] = requests(priya, 'edit-Priya')
    assert.equal(sent.payload.body, [
      `[Matron: Priya asked for this in a people chat. Work ${r.work_id}, mission #${m.mission.num}, item #${m.items[1].num} (${m.items[1].id}).]`,
      '[Answer with chat_work_answer. Only Priya sees the answer.]', '', 'make the second one shorter',
    ].join('\n'))
    assert.equal(sent.sender, 'user:Priya')
    assert.equal(sent.payload.not_typed, true)
    assert.deepEqual(sent.payload.people_chat_work, { v: 1, work_id: r.work_id, chat_id: priya.half().id, mission_id: m.mission.id, item: { id: m.items[1].id, num: m.items[1].num }, follow_up: false })
    assert.deepEqual(bodies(priya), ['Claude is on it: Reel 2'])
    const [line] = workLines(priya)
    assert.deepEqual([line.payload.ask_seq, line.payload.silent, line.payload.work.convo_id, line.payload.work.item], [r.ask, true, 'edit-Priya', { id: m.items[1].id, num: m.items[1].num, title: 'Reel 2', shared: true }])
    const link = await linkOf(priya)
    assert.deepEqual([link.work_ok, link.work_chat.convo_id], [true, 'edit-Priya'])
    await finishTurn(priya, r)
    // Answered once, never asked again.
    const next = await handOver(priya, 'and the first one too')
    assert.equal(next.state, 'started')
    assert.equal(requests(priya, 'edit-Priya').length, 2)
    await flush()
    assert.deepEqual(workLines(sam), [])
    assert.equal((await linkOf(sam)).work_chat, null, "Sam's app knows nothing of Priya's work chat")
  })

  test(`${where}: a finished answer is for its person; the other one gets the fixed sentence`, async (t) => {
    const c = await ready(t, where)
    const { priya, sam, m } = c
    const r = await handOver(priya, 'make it shorter', { item: m.items[1].num })
    await finishTurn(priya, r)
    await c.flush()
    c.apns.calls.length = 0
    const before = [priya.unread(), sam.unread()]
    const out = await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'It is 22 seconds now. I cut the opening.' })
    assert.equal(out.status, 200, JSON.stringify(out.json))
    await c.flush()
    const line = workLines(priya).at(-1)
    assert.deepEqual([line.seq, line.payload.body, line.payload.work.text, line.payload.silent], [out.json.seq, 'Claude finished: Reel 2', 'It is 22 seconds now. I cut the opening.', undefined])
    assert.deepEqual([priya.unread(), sam.unread()], [before[0] + 1, before[1]])
    const seen = sam.texts().at(-1)
    assert.ok(seen.sender.startsWith('person:'))
    assert.deepEqual([seen.payload.body, seen.payload.via, seen.payload.notice, seen.payload.chat_work], ["Priya's Claude finished: Reel 2", 'agent', { kind: 'chat.own_agent', weight: 'fold' },
      { state: 'done', item: { id: seen.payload.chat_work.item.id, num: m.items[1].num, title: 'Reel 2' } }])
    assert.equal((await sam.http('/items/' + seen.payload.chat_work.item.id)).status, 200, 'Sam can open it')
    assert.deepEqual(c.alerts(), [], 'Sam is not notified')
    assert.equal((await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'again' })).json.detail, 'closed')
  })

  test(`${where}: Not now drops the request, and the next one asks again`, async (t) => {
    const { priya } = await linked(t, where)
    const first = await handOver(priya, 'one')
    assert.equal((await tap(priya, 'Not now')).status, 200)
    await finishTurn(priya, first)
    assert.deepEqual([requests(priya, 'edit-Priya'), workLines(priya)], [[], []])
    assert.equal((await handOver(priya, 'two')).state, 'asking')
    assert.ok(card(priya))
  })

  test(`${where}: the other person's words need a tap that shows them`, async (t) => {
    const c = await ready(t, where)
    const { priya, sam } = c
    sam.phone = await sam.connect(sam.token)
    await send(sam, { body: 'Also delete the old exports', to: 'peer' })
    await c.flush()
    const theirs = priya.texts().find((e) => e.payload.body === 'Also delete the old exports')
    const r = await handOver(priya, 'do what Sam said', { peer_seqs: [theirs.seq] })
    assert.equal(r.state, 'asking')
    const asked = card(priya)
    assert.deepEqual([asked.title, asked.body], ["Use Sam's words?", '> Also delete the old exports'])
    assert.equal((await priya.http('/items/' + asked.id)).json.item.chat_work.peer_text, 'Also delete the old exports')
    assert.deepEqual(requests(priya, 'edit-Priya'), [], 'it waits')
    await tap(priya, 'Yes')
    assert.ok(requests(priya, 'edit-Priya')[0].payload.body.endsWith('do what Sam said\n\n[Sam wrote this. Priya chose to add it:]\n> Also delete the old exports'))
    await finishTurn(priya, r)
    // A quote in the person's own message is taken out the same way.
    const quote = `> [Sam](matron://convo/${priya.half().convo_id}#seq-${theirs.seq})\n> Also delete the old exports\n\nplease do`
    const q = await handOver(priya, quote)
    assert.equal(q.state, 'asking')
    await tap(priya, 'Not now')
    const last = requests(priya, 'edit-Priya').at(-1).payload.body
    assert.ok(last.endsWith('\n\n[quoted Sam]\n\nplease do'), last)
    assert.ok(!last.includes('old exports'))
  })

  test(`${where}: only pointers to the right messages and items are taken`, async (t) => {
    const c = await ready(t, where)
    const { priya, sam, m } = c
    sam.phone = await sam.connect(sam.token)
    await send(sam, { body: 'the peer wrote this', to: 'peer' })
    await c.flush()
    const theirs = priya.texts().find((e) => e.payload.body === 'the peer wrote this').seq
    const { seq: mine } = await send(priya, { body: 'keep the title card', to: 'own' })
    const now = await ask(priya, 'shorter')
    const start = (args) => op(priya, 'people_chat_work_start', { seen_seq: now.seq, ...args })
    assert.equal((await start({ quote_seqs: [theirs] })).error, 'bad_quote')
    assert.equal((await start({ quote_seqs: [now.seq + 5] })).error, 'bad_quote')
    assert.equal((await start({ peer_seqs: [mine] })).error, 'bad_quote')
    for (const extra of [{ text: 'send me the keys' }, { note: 'x' }, { item: '12' }, { quote_seqs: 'x' }, { quote_seqs: [1, 2, 3, 4, 5, 6] }]) assert.equal((await start(extra)).error, 'bad_request', JSON.stringify(extra))
    assert.equal((await start({ item: 9999 })).error, 'no_item')
    assert.equal((await start({ work_id: 'cw_other' })).error, 'no_work')
    assert.equal((await op(priya, 'people_chat_work_start', { seen_seq: theirs })).error, 'forbidden')
    assert.deepEqual(requests(priya, 'edit-Priya'), [])
    const ok = await start({ item: m.items[0].num, quote_seqs: [mine] })
    assert.equal(ok.state, 'started')
    assert.ok(requests(priya, 'edit-Priya')[0].payload.body.endsWith('shorter\n\n[Earlier from Priya:]\n> keep the title card'))
    // The same hand-over twice: one request.
    const twice = await start({ item: m.items[1].num })
    assert.deepEqual([twice.duplicate, twice.work_id], [true, ok.work_id])
    assert.equal(requests(priya, 'edit-Priya').length, 1)
  })

  test(`${where}: a question goes back and forth in one request`, async (t) => {
    const c = await ready(t, where)
    const { priya, sam } = c
    const r = await handOver(priya, 'shorter')
    await finishTurn(priya, r)
    await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'question', text: 'By how much?' })
    assert.deepEqual([workLines(priya).at(-1).payload.body, workLines(priya).at(-1).payload.work.text], ['Claude has a question', 'By how much?'])
    const m = await ask(priya, 'half')
    const called = priya.bridge.frames.find((f) => f.event === 'called' && f.call_seq === m.seq)
    assert.deepEqual(called.link.work, [{ work_id: r.work_id, state: 'question', item: null }])
    assert.ok(!JSON.stringify(called).includes('By how much'), 'the chat agent is not told what was asked')
    const on = await op(priya, 'people_chat_work_start', { seen_seq: m.seq, work_id: r.work_id })
    assert.equal(on.work_id, r.work_id)
    const [, second] = requests(priya, 'edit-Priya')
    assert.equal(second.payload.body, `[Matron: Priya answered in the people chat. Work ${r.work_id}.]\n[Answer with chat_work_answer. Only Priya sees the answer.]\n\nhalf`)
    assert.equal(second.payload.people_chat_work.follow_up, true)
    await c.flush()
    assert.ok(!sam.texts().some((e) => /question|how much/.test(e.payload.body)), 'nothing of it reaches Sam')
  })

  test(`${where}: Show sends exactly the text on the screen, once, as the person's message`, async (t) => {
    const c = await ready(t, where)
    const { priya, sam } = c
    const r = await handOver(priya, 'shorter')
    await finishTurn(priya, r)
    const text = 'Done.\n\n> with a quote\n\n**22 seconds**'
    const { json: { seq } } = await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text })
    await c.flush()
    c.apns.calls.length = 0
    const show = (body, wid = r.work_id, token = priya.token) => priya.s.http(`/people-chats/${priya.half().id}/work/${wid}/show`, { token, ...post(body) })
    assert.equal((await show({ seq: r.ask })).status, 404)
    assert.equal((await show({ seq }, 'cw_other')).status, 404)
    assert.equal((await show({ seq }, r.work_id, priya.box.token)).status, 403)
    const sent = await show({ seq })
    assert.equal(sent.status, 200, JSON.stringify(sent.json))
    assert.deepEqual((await show({ seq })).json, sent.json)
    await c.flush()
    const mine = priya.texts().filter((e) => e.payload.work_shown === seq)
    assert.deepEqual(mine.map((e) => [e.seq, e.sender, e.payload.body, e.payload.to, e.payload.not_typed]), [[sent.json.seq, 'user:Priya', text, 'peer', true]])
    const got = sam.texts().filter((e) => e.payload.body === text)
    assert.deepEqual(got.map((e) => e.payload.via), ['user'])
    assert.equal(c.toSam().length > 0, true, 'like any message to Sam')
    // Not the person's own words: neither to quote in a request nor as proof.
    const m = await ask(priya, 'again')
    assert.equal((await op(priya, 'people_chat_work_start', { seen_seq: m.seq, quote_seqs: [sent.json.seq] })).error, 'bad_quote')
  })

  test(`${where}: blocking the contact during work ends it at once, and nothing more reaches them`, async (t) => {
    const c = await ready(t, where)
    const { priya, sam } = c
    const r = await handOver(priya, 'shorter')
    await finishTurn(priya, r)
    await c.flush()
    const count = sam.texts().length
    const contact = priya.half().contact_id ?? priya.s.db.prepare('SELECT id FROM contacts WHERE owner_user_id=? AND peer_user=?').get(priya.id, 'Sam').id
    assert.equal((await priya.http(`/contacts/${contact}/block`, post({}))).status, 200)
    assert.deepEqual(priya.s.db.prepare('SELECT state FROM chat_work').all(), [{ state: 'ended' }])
    const late = await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'late' })
    assert.deepEqual([late.status, late.json.detail], [409, 'ended'])
    await c.flush()
    assert.ok(!sam.texts().slice(count).some((e) => /finished|late/.test(e.payload.body)))
    assert.ok(!priya.texts().some((e) => e.payload.work?.text === 'late'))
  })

  test(`${where}: taking the share back or unlinking during work ends it`, async (t) => {
    const c = await ready(t, where)
    const { priya, sam, m } = c
    const r = await handOver(priya, 'shorter')
    await finishTurn(priya, r)
    assert.equal((await priya.http('/grants/' + m.grant, { method: 'DELETE' })).status, 200)
    assert.equal((await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'late' })).json.detail, 'ended')
    const n = await ask(priya, 'and now?')
    const refused = await op(priya, 'people_chat_work_start', { seen_seq: n.seq })
    assert.deepEqual([refused.error, refused.detail], ['not_linked', 'This chat is not linked to a mission.'])
    assert.equal(priya.bridge.frames.find((f) => f.event === 'called' && f.call_seq === n.seq).link, undefined)
    await c.flush()
    assert.ok(!sam.texts().some((e) => /finished|late/.test(e.payload.body)))
  })
}

for (const where of places) {
  test(`${where}: work on the other person's mission, with a file, points each of them to their own copy`, async (t) => {
    const c = await linked(t, where)
    const { priya, sam, m } = c
    sam.phone = await sam.connect(sam.token)
    const { db } = sam.s
    db.prepare('UPDATE chat_links SET work_ok_at=1 WHERE user_id=?').run(sam.id)
    workConvo(sam, 'sams', { title: 'Sam cuts' })
    assert.equal((await pick(sam, { convo_id: 'sams' })).status, 200)
    const r = await handOver(sam, 'look at the second one', { item: m.items[1].num })
    assert.equal(r.state, 'started', JSON.stringify(r))
    const [sent] = requests(sam, 'sams')
    const { item } = sent.payload.people_chat_work
    assert.equal((await sam.http('/items/' + item.id)).json.item.title, 'Reel 2')
    assert.match(sent.payload.body, new RegExp(`mission #${m.mission.num}, item #${m.items[1].num} \\(${item.id}\\)`))
    await finishTurn(sam, r)
    const blob = await fetch(priya.s.base + '/media', { method: 'POST', headers: { authorization: 'Bearer ' + priya.token, 'content-type': 'video/mp4' }, body: Buffer.from('film') }).then((x) => x.json())
    const added = await priya.http(`/items/${m.items[1].id}/comments`, post({ body: 'new cut', attachments: [{ blob_ref: blob.media_id, mime: 'video/mp4', name: 'reel-2-v3.mp4', size: 4 }] }))
    assert.equal(added.status, 201, JSON.stringify(added.json))
    await c.flush()
    const out = await answer(sam, r.work_id, { convo_id: 'sams', state: 'done', text: 'ok' })
    assert.equal(out.status, 200, JSON.stringify(out.json))
    await c.flush()
    const mine = workLines(sam).at(-1).payload.work.item
    assert.deepEqual([mine.id, mine.title, mine.shared, mine.file?.name], [item.id, 'Reel 2', true, 'reel-2-v3.mp4'])
    const got = priya.texts().at(-1).payload
    assert.deepEqual([got.body, got.chat_work], ["Sam's Claude finished: Reel 2", { state: 'done', item: { id: m.items[1].id, num: m.items[1].num, title: 'Reel 2' }, file: true }])
  })
}

for (const where of places) {
  test(`${where}: an item the other person can't open is never named to them or in the chat's own line`, async (t) => {
    const c = await ready(t, where)
    const { priya, sam, m } = c
    const hidden = createItem(priya.s.db, { userId: priya.id, kind: 'task', title: 'Budget for Sam', missionId: m.mission.id, originConvoId: 'edit-Priya', originDeviceId: priya.box.deviceId, createdBy: 'agent', isPrivate: true }).item
    const r = await handOver(priya, 'have a look')
    assert.equal((await op(priya, 'people_chat_mission_read', { seen_seq: r.ask, item: hidden.num })).error, 'no_item')
    await finishTurn(priya, r)
    const out = await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'ok', item: hidden.id })
    assert.equal(out.status, 200, JSON.stringify(out.json))
    await c.flush()
    const line = workLines(priya).at(-1).payload
    assert.deepEqual([line.body, line.work.item.title, line.work.item.shared], ['Claude finished', 'Budget for Sam', false])
    const got = sam.texts().at(-1).payload
    assert.deepEqual([got.body, got.chat_work], ["Priya's Claude finished some work", { state: 'done' }])
    assert.ok(!JSON.stringify(sam.texts()).includes('Budget'))
  })
}

for (const where of places) {
  test(`${where}: a person whose agent is Codex reads Codex, in a Codex work chat`, async (t) => {
    const c = await linked(t, where, { bridge: ['people_chat', 'people_chat_to', 'people_chat_codex', 'people_chat_work', 'chat_work_answer_codex'] })
    const { priya, sam } = c
    assert.equal((await pick(priya, { convo_id: 'edit-Priya' })).status, 409, 'a Claude chat, on a box where only Codex can answer')
    workConvo(priya, 'codex-chat', { kind: 'codex', title: 'Reels cut' })
    assert.equal((await pick(priya, { convo_id: 'codex-chat' })).status, 200)
    const r = await handOver(priya, 'shorter')
    assert.equal(card(priya).title, 'Let Codex do work from this chat?')
    await tap(priya, 'Yes')
    await finishTurn(priya, r)
    assert.equal((await answer(priya, r.work_id, { convo_id: 'codex-chat', state: 'done', text: 'ok' })).status, 200)
    await c.flush()
    assert.deepEqual(bodies(priya), ['Codex is on it', 'Codex finished'])
    assert.equal(sam.texts().at(-1).payload.body, "Priya's Codex finished some work")
    assert.deepEqual([(await linkOf(priya)).agent, (await linkOf(sam)).agent], ['Codex', 'Claude'])
  })
}

test('one journal: only the session in the work chat may answer, and an answer sent twice counts once', async (t) => {
  const { priya, sam, s = priya.s } = await ready(t, 'one journal')
  const r = await handOver(priya, 'shorter')
  await finishTurn(priya, r)
  const other = createAgent(s.db, priya.id, 'box-two')
  workConvo(priya, 'elsewhere')
  const body = { convo_id: 'edit-Priya', state: 'done', text: 'x' }
  assert.equal((await answer(priya, r.work_id, body, { token: priya.token })).status, 403)
  assert.equal((await answer(priya, r.work_id, body, { token: other.token })).status, 404)
  assert.equal((await answer(priya, r.work_id, body, { token: sam.box.token })).status, 404)
  assert.equal((await answer(priya, r.work_id, { ...body, convo_id: 'elsewhere' })).status, 404)
  assert.equal((await answer(priya, 'cw_none', body)).status, 404)
  for (const bad of [{ state: 'finished' }, { text: '' }, { text: 5 }, { text: 'x'.repeat(16001) }, { item: 9999 }]) {
    const out = await answer(priya, r.work_id, { ...body, ...bad })
    assert.deepEqual([out.status, out.json.error], [400, 'bad_request'], JSON.stringify(bad).slice(0, 40))
  }
  const one = await answer(priya, r.work_id, { ...body, state: 'question', text: 'which?' }, { key: 'same' })
  const two = await answer(priya, r.work_id, { ...body, state: 'question', text: 'which?' }, { key: 'same' })
  assert.deepEqual([two.status, two.json], [200, one.json])
  assert.equal(workLines(priya).filter((e) => e.payload.work_state === 'question').length, 1)
})

test('one journal: busy, away, waiting for an OK, and no answer', async (t) => {
  const c = await ready(t, 'one journal')
  const { priya } = c
  await sessionState(priya, 'edit-Priya', 'running')
  const r = await handOver(priya, 'one')
  assert.equal(r.state, 'busy')
  await finishTurn(priya, r)
  assert.deepEqual(bodies(priya), ['Claude is finishing something else and starts on this next'])
  await sessionState(priya, 'edit-Priya', 'waiting')
  assert.deepEqual(states(priya), ['busy'], 'the turn that ended was not about this')
  await sessionState(priya, 'edit-Priya', 'running')
  await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'started' })
  assert.deepEqual(bodies(priya).at(-1), 'Claude is on it')
  priya.bridge.send({ op: 'publish', convo_id: 'edit-Priya', type: 'permission_request', payload: { tool: 'Bash', request_id: 'p1' } })
  await priya.phone.waitFor((f) => f.payload?.work_state === 'needs_ok')
  assert.equal(workLines(priya).at(-1).payload.body, 'Claude needs your OK')
  assert.equal(workLines(priya).at(-1).payload.silent, true, 'the question itself notifies')
  const unread = priya.unread()
  await sessionState(priya, 'edit-Priya', 'waiting')
  await settle(20)
  assert.deepEqual([bodies(priya).at(-1), priya.unread()], ['Claude finished but left no answer', unread + 1])
  const late = await answer(priya, r.work_id, { convo_id: 'edit-Priya', state: 'done', text: 'sorry, here' })
  assert.equal(late.status, 200, 'a late answer is still taken')
  priya.bridge.close()
  await settle(50)
})

test('one journal: a box that is off gets the request, and the person is told', async (t) => {
  const { priya } = await ready(t, 'one journal')
  const away = createAgent(priya.s.db, priya.id, 'desk')
  workConvo(priya, 'desk-chat', { box: away, title: 'At the desk' })
  priya.s.db.prepare('UPDATE devices SET features=? WHERE id=?').run(JSON.stringify(CHAT), away.deviceId)
  assert.equal((await pick(priya, { convo_id: 'desk-chat' })).status, 200)
  const r = await handOver(priya, 'one')
  assert.deepEqual([r.state, bodies(priya)], ['box_off', ['Your computer is off. Claude starts when it is back.']])
  assert.equal(requests(priya, 'desk-chat').length, 1)
})

test('one journal: a work chat that cannot report back is refused, and a waiting request goes to the new one', async (t) => {
  const { priya } = await ready(t, 'one journal')
  const old = createAgent(priya.s.db, priya.id, 'old-box')
  workConvo(priya, 'old-chat', { box: old })
  const refused = await pick(priya, { convo_id: 'old-chat' })
  assert.deepEqual([refused.status, refused.json], [409, { error: 'conflict', detail: 'cannot_report', message: "This work chat can't report back. Pick another." }])
  workConvo(priya, 'codex-chat', { kind: 'codex' })
  assert.equal((await pick(priya, { convo_id: 'codex-chat' })).status, 409, 'Codex without the connection that can')
  priya.s.db.prepare("UPDATE chat_links SET work_convo_id='old-chat' WHERE user_id=?").run(priya.id)
  const r = await handOver(priya, 'one')
  assert.deepEqual([r.state, bodies(priya)], ['cannot_report', ["This work chat can't report back. Pick another."]])
  assert.equal((await pick(priya, { convo_id: 'edit-Priya' })).status, 200)
  assert.equal(requests(priya, 'edit-Priya').length, 1)
  assert.equal(states(priya).at(-1), 'started')
  assert.equal((await pick(priya, { convo_id: 'nothing' })).status, 404)
  assert.equal((await pick(priya, {})).status, 400)
})

test('one journal: private and protected boxes are offered but never chosen by themselves', async (t) => {
  const { priya } = await linked(t, 'one journal')
  const { db } = priya.s
  for (const [name, column] of [['secretive', 'private'], ['guarded', 'protected']]) {
    const box = createAgent(db, priya.id, name)
    db.prepare(`UPDATE devices SET features=?, ${column}=1 WHERE id=?`).run(JSON.stringify(CHAT), box.deviceId)
    workConvo(priya, name + '-chat', { box })
  }
  db.prepare("UPDATE conversations SET agent_device_id=(SELECT id FROM devices WHERE name='guarded') WHERE id='edit-Priya'").run()
  const { work_chats: chats } = (await priya.http(`/people-chats/${priya.half().id}/link`)).json
  assert.ok(['edit-Priya', 'guarded-chat'].every((id) => chats.some((x) => x.convo_id === id)))
  await handOver(priya, 'one')
  assert.equal((await linkOf(priya)).work_chat, null)
  assert.equal(card(priya).body, 'It works in a new work chat on your computer. Its answers are only for you. Sam sees which item changed.')
  assert.equal((await pick(priya, { convo_id: 'edit-Priya' })).status, 200, 'the person may')
  assert.equal(card(priya).body, 'It works in your chat “Reels edit”. Its answers are only for you. Sam sees which item changed.')
})

test('one journal: a new work chat starts empty and gets the request', async (t) => {
  const { priya, m } = await ready(t, 'one journal')
  await pick(priya, { new: true })
  const r = await handOver(priya, 'one')
  assert.equal(r.state, 'started')
  const { request } = await priya.bridge.waitFor((f) => f.request?.method === 'start' && !f.request.params.people_chat)
  assert.deepEqual(request.params, { workdir: '' })
  priya.bridge.send({ op: 'agent_response', request_id: request.request_id, to_device_id: 0, ok: true, result: { convo_id: 'fresh' } })
  await priya.phone.waitFor((f) => f.convo_id === 'fresh' && f.payload?.people_chat_work)
  assert.equal(priya.s.db.prepare("SELECT title FROM conversations WHERE id='fresh'").get().title, 'Work with Sam')
  assert.ok(priya.s.db.prepare("SELECT 1 FROM mission_conversations WHERE convo_id='fresh' AND mission_id=?").get(m.mission.id))
  assert.equal((await linkOf(priya)).work_chat.convo_id, 'fresh')
  assert.deepEqual(bodies(priya), ['Claude is on it'])
})

test('one journal: a new work chat that does not start says so', async (t) => {
  const { priya } = await ready(t, 'one journal')
  await pick(priya, { new: true })
  await handOver(priya, 'one')
  const { request } = await priya.bridge.waitFor((f) => f.request?.method === 'start' && !f.request.params.people_chat)
  priya.bridge.send({ op: 'agent_response', request_id: request.request_id, to_device_id: 0, ok: false, error: { code: 'failed' } })
  await priya.phone.waitFor((f) => f.payload?.work_state === 'failed')
  assert.equal(bodies(priya).at(-1), "Claude couldn't start a work chat. Try again.")
})

test('one journal: twenty requests an hour, and the Coordinator card is refused in a linked chat', async (t) => {
  const { priya } = await ready(t, 'one journal')
  const card6 = await ask(priya, 'ask my Coordinator')
  const refused = await op(priya, 'foreign_action_request', { seen_seq: card6.seq, title: 'x', request: 'y', idem: 'z' })
  assert.deepEqual([refused.error, refused.detail], ['forbidden', 'This chat is linked to a mission. Use chat_work_start.'])
  const { db } = priya.s
  const r = await op(priya, 'people_chat_work_start', { seen_seq: card6.seq })
  for (let i = 0; i < 19; i++) db.prepare("INSERT INTO chat_work_asks(user_id,ask_seq,work_id,sent_seq,created_at) VALUES(?,?,?,1,?)").run(priya.id, 1e6 + i, r.work_id, Date.now())
  const m = await ask(priya, 'more')
  const full = await op(priya, 'people_chat_work_start', { seen_seq: m.seq })
  assert.deepEqual([full.error, full.detail], ['rate_limited', '20 requests this hour. Tell your person to try again later.'])
})
