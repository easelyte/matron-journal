// Linking a people chat to a mission the two people share.
import test from 'node:test'
import assert from 'node:assert/strict'
import { post } from './people-chat-world.js'
import { places } from './people-chat-to-world.js'
import { card, handOver, link, linked, linkOf, pick, scene, shareMission, unlink, workConvo } from './people-chat-link-world.js'

for (const where of places) {
  test(`${where}: linking shows on both sides, once, and starts nothing`, async (t) => {
    const c = await linked(t, where)
    const { priya, sam, m } = c
    assert.deepEqual(priya.lines('chat.linked'), ['You linked this chat to Reels'])
    assert.deepEqual(sam.lines('chat.linked'), ['Priya linked this chat to Reels'])
    const mine = await linkOf(priya)
    const theirs = await linkOf(sam)
    const { linked_at: at, ...rest } = mine
    assert.ok(at > 0)
    assert.deepEqual(rest, { kind: 'mission', mission_id: m.mission.id, num: m.mission.num, title: 'Reels', shared_by: 'me', linked_by: 'me', peer_sees: true, agent: 'Claude', can_work: true, work_ok: false, work_chat: null })
    assert.equal(theirs.mission_id, m.idFor(sam))
    assert.deepEqual([theirs.shared_by, theirs.linked_by, theirs.title, theirs.peer_sees], ['peer', 'peer', 'Reels', true])
    assert.equal((await sam.http(`/missions/${theirs.mission_id}`)).status, 200, 'the id opens the mission for Sam')
    assert.equal((await link(priya, m.mission.id)).status, 200)
    await c.flush()
    assert.equal(priya.lines('chat.linked').length, 1, 'the same mission again says nothing')
    assert.equal(sam.lines('chat.linked').length, 1)
    assert.deepEqual([priya.unread(), sam.unread()].map((n) => typeof n), ['number', 'number'])
    assert.equal(c.toSam().length, 0, 'no notification')
    assert.equal(card(priya), undefined)
  })

  test(`${where}: either person can unlink, and either can link again`, async (t) => {
    const c = await linked(t, where)
    const { priya, sam, m } = c
    assert.equal((await unlink(sam)).json.people_chat.link ?? null, null)
    await c.flush()
    assert.equal(await linkOf(priya), null)
    assert.deepEqual(sam.lines('chat.unlinked'), ['You unlinked this chat'])
    assert.deepEqual(priya.lines('chat.unlinked'), ['Sam unlinked this chat'])
    assert.equal((await unlink(sam)).status, 200, 'not linked: nothing to do')
    assert.equal((await link(sam, m.idFor(sam))).status, 200)
    await c.flush()
    assert.equal((await linkOf(priya)).linked_by, 'peer')
    assert.equal((await linkOf(sam)).peer_sees, true)
  })

  test(`${where}: a mission of the person who was invited to the chat; its share ends`, async (t) => {
    const c = await linked(t, where, { owner: 'sam' })
    const { priya, sam, m } = c
    assert.deepEqual([(await linkOf(priya)).shared_by, (await linkOf(sam)).shared_by], ['peer', 'me'])
    assert.equal((await sam.http('/grants/' + m.grant, { method: 'DELETE' })).status, 200)
    await c.flush()
    for (const p of [priya, sam]) {
      assert.equal(await linkOf(p), null, p.name)
      assert.deepEqual(p.lines('chat.unlinked'), ['Reels is no longer shared. This chat is not linked any more.'], p.name)
    }
    const again = await link(sam, m.mission.id)
    assert.deepEqual([again.status, again.json], [409, { error: 'conflict', detail: 'not_shared' }])
  })

  test(`${where}: another mission replaces the link and keeps no work chat of the first`, async (t) => {
    const c = await linked(t, where)
    const { priya, sam, m } = c
    workConvo(priya, 'mine')
    assert.equal((await pick(priya, { convo_id: 'mine' })).status, 200)
    const second = await shareMission(c, sam, priya, { title: 'Posters' })
    assert.equal((await link(sam, second.idFor(sam))).status, 200)
    await c.flush()
    const now = await linkOf(priya)
    assert.deepEqual([now.title, now.shared_by, now.linked_by, now.work_chat], ['Posters', 'peer', 'peer', null])
    assert.deepEqual(priya.lines('chat.unlinked'), [], 'one line, not two')
    assert.equal((await link(priya, m.mission.id)).json.people_chat.link.work_chat.convo_id, 'mine')
  })

  test(`${where}: what a chat can be linked to`, async (t) => {
    const c = await scene(t, where)
    const { priya, sam } = c
    assert.deepEqual((await priya.http(`/people-chats/${priya.half().id}/link`)).json.missions, [])
    const m = await shareMission(c, priya, sam)
    const own = await priya.s.http('/missions', { token: priya.box.token, ...post({ convo_id: workConvo(priya, 'alone'), title: 'Private plans' }) })
    const choices = (await priya.http(`/people-chats/${priya.half().id}/link`)).json
    assert.equal(choices.link, null)
    assert.deepEqual(choices.missions, [{ mission_id: m.mission.id, num: m.mission.num, title: 'Reels', shared_by: 'me' }])
    assert.ok(choices.work_chats.some((w) => w.convo_id === 'edit-Priya' && w.can_report && w.box))
    assert.ok(!choices.work_chats.some((w) => w.convo_id === priya.half().convo_id), 'no people chat')
    assert.deepEqual((await sam.http(`/people-chats/${sam.half().id}/link`)).json.missions.map((x) => [x.mission_id, x.shared_by]), [[m.idFor(sam), 'peer']])
    assert.deepEqual([(await link(priya, own.json.mission.id)).json, (await link(priya, 'ms_nothing')).status], [{ error: 'conflict', detail: 'not_shared' }, 404])
    assert.equal((await link(priya, 7)).status, 400)
    for (const [method, path, body] of [['GET', 'link'], ['PUT', 'link', { mission_id: m.mission.id }], ['DELETE', 'link'], ['PUT', 'work-chat', { new: true }], ['POST', 'work/cw_1/show', { seq: 1 }]]) {
      const r = await priya.s.http(`/people-chats/${priya.half().id}/${path}`, { method, body, token: priya.box.token })
      assert.equal(r.status, 403, `${method} ${path}: not for an agent`)
    }
  })

  test(`${where}: a chat that is not open can't be linked, and one that ends closes its link and its card`, async (t) => {
    const c = await scene(t, where, { open: false })
    const { priya, sam } = c
    const m = await shareMission(c, priya, sam)
    assert.deepEqual((await link(priya, m.mission.id)).json, { error: 'conflict', detail: 'not_open' })
    assert.equal((await sam.http(`/people-chats/${sam.half().id}/answer`, post({ decision: 'open' }))).status, 200)
    await c.flush()
    assert.equal((await link(priya, m.mission.id)).status, 200)
    assert.equal((await handOver(priya, 'make the second one shorter')).state, 'asking')
    const { id } = card(priya)
    await c.flush()
    assert.equal((await sam.http('/people-chats/' + sam.half().id, { method: 'DELETE' })).status, 200)
    await c.flush()
    for (const p of [priya, sam]) assert.equal(await linkOf(p), null, p.name)
    const item = priya.s.db.prepare('SELECT state, resolution FROM items WHERE id=?').get(id)
    assert.deepEqual(item, { state: 'closed', resolution: 'cancelled' })
  })

  test(`${where}: without the switch nothing of it shows`, async (t) => {
    const c = await scene(t, where, { work: 'off' })
    const { priya, sam } = c
    const m = await shareMission(c, priya, sam)
    assert.equal((await link(priya, m.mission.id)).status, 404)
    assert.equal(await linkOf(priya), null)
    for (const sock of [priya.phone, priya.bridge]) assert.equal(sock.frames.find((f) => f.op === 'hello_ok').features?.people_chat_work, undefined)
    assert.equal((await handOver(priya, 'do it')).error, 'forbidden')
  })
}

test('one journal: a list of names switches it on for those people only', async (t) => {
  const c = await scene(t, 'one journal', { samWork: 'off' })
  const { priya, sam } = c
  const m = await shareMission(c, priya, sam)
  assert.equal((await link(sam, m.mission.id)).status, 404)
  assert.equal((await link(priya, m.mission.id)).status, 200)
  assert.equal((await linkOf(priya)).peer_sees, false)
  assert.deepEqual(sam.lines('chat.linked'), [])
})
