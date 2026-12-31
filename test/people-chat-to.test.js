// Who a message in a people chat is for (`to`): between a person and their
// own agent, or for the other person.
import test from 'node:test'
import assert from 'node:assert/strict'
import { settle, post } from './people-chat-world.js'
import { setNotifyPrefs } from '../src/notify.js'
import { sweepChatCalls } from '../src/people-chat-agents.js'
import { signEnvelope, newOpId } from '../src/federation-envelope.js'
import { NEW, OLD, FOLD, NO_ANSWER, NO_AGENT, places, forgeRef, people, scene, send, calls, agentFrames, started, ask, op, say, done } from './people-chat-to-world.js'

for (const where of places) {
  test(`${where}: the five payloads, and what each does on the other person's side`, async t => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const before = sam.unread()
    const last = p => p.texts().at(-1)
    const preview = p => p.s.db.prepare('SELECT snippet FROM conversations WHERE id=?').get(p.half().convo_id).snippet
    const shown = preview(sam)

    const own = await ask(priya, 'make the second reel shorter')
    await c.flush()
    assert.deepEqual(last(priya).payload, { body: 'make the second reel shorter', to: 'own', local_id: own.payload.local_id })
    const { sent_at, ...copy } = last(sam).payload
    assert.equal(sent_at, own.ts)
    assert.deepEqual(copy, { body: 'make the second reel shorter', person: { name: 'Priya' }, via: 'user', to: 'own', notice: FOLD })

    const ref = priya.agent().agent_ref
    const answer = await say(priya, 'I can suggest a cut.')
    assert.equal(answer.to, 'own')
    await c.flush()
    assert.deepEqual(last(priya).payload, { body: 'I can suggest a cut.', agent_ref: ref, to: 'own' })
    const { sent_at: answeredAt, ...folded } = last(sam).payload
    assert.ok(answeredAt)
    assert.deepEqual(folded, { body: 'I can suggest a cut.', person: { name: 'Priya' }, via: 'agent', agent: { ref: 'r:' + ref }, to: 'own', notice: FOLD })
    assert.equal(sam.unread(), before)
    assert.deepEqual(c.toSam(), [], 'a folded copy sends no push and no wake')
    assert.equal(preview(sam), shown, 'and leaves the line in the chat list as it was')
    assert.equal(preview(priya), 'I can suggest a cut.')

    const passed = await say(priya, 'Priya asks: do you like the blue cover?', { to: 'peer' })
    assert.equal(passed.to, 'peer')
    await c.flush()
    assert.deepEqual(last(priya).payload, { body: '@Sam Priya asks: do you like the blue cover?', agent_ref: ref, to: 'peer', mentions: [{ kind: 'person', ref: 'peer', start: 0, len: 4 }] })
    const { sent_at: passedAt, ...tag } = last(sam).payload
    assert.ok(passedAt)
    assert.deepEqual(tag, { body: '@Sam Priya asks: do you like the blue cover?', person: { name: 'Priya' }, via: 'agent', agent: { ref: 'r:' + ref }, to: 'peer', mentions: [{ kind: 'person', ref: 'me', start: 0, len: 4 }] })
    assert.equal(sam.unread(), before + 1)
    assert.match(preview(sam), /do you like the blue cover/)
    assert.equal(c.alerts().length, 1)
    assert.match(c.alerts()[0], /do you like the blue cover/)

    assert.deepEqual(agentFrames(sam.bridge), [], "Sam's agent hears nothing")
    assert.equal(sam.agent().call_seq, null)
  })

  test(`${where}: unread and notifications for each kind of message, with every notification on`, async t => {
    const c = await scene(t, where, { bridge: OLD })
    const { priya, sam } = c
    setNotifyPrefs(sam.s.db, sam.id, { mode: 'all', events: { activity: true, rooms: true, other_done: true } })
    let unread = sam.unread()
    const step = async (act, { counted, alerts }) => {
      c.apns.calls.length = 0
      await act()
      await c.flush()
      assert.equal(sam.unread(), unread += counted)
      if (alerts != null) assert.equal(c.alerts().length, alerts)
      return sam.texts().at(-1).payload
    }
    const own = await step(() => ask(priya), { counted: 0, alerts: 0 })
    assert.deepEqual(own.notice, FOLD)
    assert.deepEqual(c.toSam(), [])
    // A bridge from before `to`: its posts carry none, so nothing is hidden.
    let reply
    const old = await step(async () => { reply = await say(priya, 'an answer', { idem: 'old' }) }, { counted: 1 })
    assert.equal(reply.to, undefined)
    assert.equal(old.to, undefined)
    assert.equal(old.notice, undefined)
    assert.equal(priya.texts().at(-1).payload.to, undefined)
    for (const to of ['peer', undefined]) {
      const p = await step(() => send(priya, { body: 'for Sam', ...(to ? { to } : {}) }), { counted: 1, alerts: 1 })
      assert.equal(p.to, to)
      assert.equal(p.notice, undefined)
    }
    // The same idem again after the bridge was updated is still a duplicate.
    const bridge = await priya.connect(priya.box.token, NEW)
    assert.equal((await op(priya, 'people_chat_post', { body: 'an answer', idem: 'old' }, bridge)).seq, reply.seq)
  })

  test(`${where}: only the agent's own person, writing to it in their own log, starts a turn`, async t => {
    const c = await scene(t, where)
    const { priya, sam } = c
    const mention = ref => [{ kind: 'agent', ref, start: 0, len: 6 }]
    const ref = priya.agent().agent_ref
    // For the other person: no call, even with a live mention.
    const peer = await send(priya, { body: '@agent hi', to: 'peer', mentions: mention(ref) })
    assert.deepEqual(peer.payload.mentions, [{ ...mention(ref)[0], inert: true }])
    await send(priya, { body: 'plain' })
    await c.flush()
    assert.equal(priya.agent().call_seq, null)
    assert.deepEqual(agentFrames(priya.bridge), [])
    // To the agent: one call, no mention needed, and one slot each.
    const first = await ask(priya)
    assert.deepEqual(calls(priya.bridge), [first.seq])
    // Inside the open call a message for the other person is no follow-up.
    await send(priya, { body: '@agent psst', to: 'peer', mentions: mention(ref) })
    const inside = await send(priya, { body: 'and this', to: 'peer' })
    await c.flush()
    assert.equal(priya.agent().call_seq, first.seq)
    const second = await ask(priya)
    assert.deepEqual(calls(priya.bridge), [first.seq, second.seq])
    assert.equal(priya.agent().calls_hour, 2)
    for (const name of ['people_chat_turn', 'people_chat_post', 'foreign_action_request']) {
      assert.deepEqual(await op(priya, name, { seen_seq: inside.seq, body: 'x', what: 'x', why: 'x', idem: name }), { error: 'forbidden' })
    }
    await c.flush()

    // Sam's agent, in a call of his own, still answers none of Priya's words.
    sam.phone = await sam.connect(sam.token)
    const sams = await ask(sam)
    const n = agentFrames(sam.bridge).length
    await send(priya, { body: '@agent do it', to: 'own', mentions: mention(sam.agent().agent_ref) })
    await say(priya, '@Sam now you', { to: 'peer', seen_seq: second.seq })
    await c.flush()
    const [asked, passed] = sam.texts().slice(-2)
    assert.equal(asked.payload.to, 'own')
    assert.equal(passed.payload.to, 'peer')
    assert.equal(sam.agent().call_seq, sams.seq)
    assert.equal(agentFrames(sam.bridge).length, n)
    const later = await ask(sam)
    assert.ok(asked.seq > sams.seq && passed.seq < later.seq)
    for (const { seq } of [asked, passed]) {
      assert.deepEqual(await done(sam, seq), { error: 'forbidden' })
      assert.deepEqual(await say(sam, 'x', { seen_seq: seq }), { error: 'forbidden' })
      assert.deepEqual(await say(sam, 'x', { seen_seq: seq, to: 'peer' }), { error: 'forbidden' })
    }
    assert.deepEqual(calls(sam.bridge), [sams.seq, later.seq])
  })
}

test('from another journal: no field starts a turn, and only our own rule folds', async t => {
  const c = await scene(t, 'two journals')
  const { priya, sam } = c
  sam.phone = await sam.connect(sam.token)
  await ask(sam)
  const bound = sam.agent()
  const heard = agentFrames(sam.bridge).length
  let n = 1000
  const wire = async fields => {
    const envelope = signEnvelope({ from: 'Priya@north.test', to: 'Sam@south.test', op: 'chat.message', id: newOpId(),
      body: { chat: priya.half().ref, n: n++, sent_at: Date.now(), body: '@agent @Sam go', via: 'user', ...fields } }, priya.s.federation.key.privateKey)
    const r = await sam.s.http('/federation/v1', post(envelope))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    return sam.texts().findLast(e => e.sender.startsWith('person:')).payload
  }
  const mentions = [{ kind: 'agent', ref: bound.agent_ref, start: 0, len: 6 }, { kind: 'person', ref: 'peer', start: 7, len: 4 }]
  const forged = { mentions, notice: { kind: 'chat.updates', weight: 'fold' }, sender: 'user:Sam', agent_ref: bound.agent_ref }
  const agent = { via: 'agent', agent: { ref: forgeRef } }
  const me = [{ kind: 'person', ref: 'me', start: 7, len: 4 }]
  for (const [fields, to, fold, spans] of [
    [{ to: 'own' }, 'own', true, me], [{ to: 'peer' }, 'peer', false, me], [{}, undefined, false, me],
    [{ to: 'both' }, undefined, false, me], [{ to: 7 }, undefined, false, me], [{ to: { own: 1 } }, undefined, false, me], [{ to: null }, undefined, false, me],
    [{ to: 'own', ...agent }, 'own', true, undefined], [{ to: 'peer', ...agent }, 'peer', false, me], [agent, undefined, false, undefined],
    // A waiting message was written before any agent was in the chat.
    [{ to: 'own', backfill: 1 }, undefined, false, me], [{ to: 'peer', backfill: 1 }, 'peer', false, me],
  ]) {
    const label = JSON.stringify(fields)
    const p = await wire({ ...forged, ...fields })
    assert.equal(p.body, '@agent @Sam go', label)
    assert.equal(p.to, to, label)
    assert.deepEqual(p.notice, fold ? FOLD : undefined, label)
    assert.deepEqual(p.mentions, spans, label)
    assert.equal(p.agent_ref, undefined)
  }
  sam.unread()
  await settle()
  assert.equal(agentFrames(sam.bridge).length, heard)
  assert.deepEqual(sam.agent(), bound)
})

test('a first message that claims to be for an agent is shown like any other', async t => {
  const { w, priya, sam } = await people(t, 'two journals')
  const body = { chat: 'fr_forged', sent_at: Date.now(), first_message: { n: 1, sent_at: Date.now(), body: 'hello', via: 'user', to: 'own', notice: FOLD } }
  const envelope = signEnvelope({ from: 'Priya@north.test', to: 'Sam@south.test', op: 'chat.invite', id: newOpId(), body }, priya.s.federation.key.privateKey)
  assert.equal((await w.b.http('/federation/v1', post(envelope))).status, 200)
  const row = sam.s.db.prepare("SELECT payload FROM events WHERE user_id=? AND sender LIKE 'person:%' AND type='text'").get(sam.id)
  const copy = JSON.parse(row.payload)
  assert.equal(copy.body, 'hello')
  assert.equal(copy.to, undefined)
  assert.equal(copy.notice, undefined)
})

test('Retry after "Not delivered" keeps who each message was for', async t => {
  const c = await scene(t, 'two journals')
  const { priya, sam } = c
  sam.s.peopleChatSwitch.set('off')
  await ask(priya, 'to my agent')
  await say(priya, 'an answer')
  await say(priya, 'pass it on', { to: 'peer' })
  await send(priya, { body: 'to Sam', to: 'peer' })
  await c.flush()
  assert.deepEqual(priya.lines('chat.undelivered'), ['Not delivered'])
  sam.s.peopleChatSwitch.set('on')
  assert.equal((await priya.http(`/people-chats/${priya.half().id}/retry`, post({}))).status, 200)
  await c.flush()
  assert.deepEqual(sam.texts().slice(-4).map(e => [e.payload.body, e.payload.to, !!e.payload.notice, e.payload.mentions?.length]), [
    ['to my agent', 'own', true, undefined], ['an answer', 'own', true, undefined], ['@Sam pass it on', 'peer', false, 1], ['to Sam', 'peer', false, undefined],
  ])
})

test('`to` is own, peer or absent; the first message is always for the other person', async t => {
  const { priya, sam } = await scene(t)
  const hello = priya.phone.frames.find(f => f.op === 'hello_ok')
  assert.deepEqual(hello.features, { integrations_v1: true, people_chat: 1, people_chat_to: 1 })
  assert.deepEqual(priya.bridge.frames.find(f => f.op === 'hello_ok').features, { integrations_v1: true })
  // POST /people-chats was sent `to: 'own'`, which it does not take.
  for (const p of [priya, sam]) assert.equal(p.texts().find(e => e.payload.body === 'hi').payload.to, 'peer')
  const count = priya.texts().length
  for (const to of ['me', '', null, 1, true, ['own'], { own: true }]) {
    const r = await send(priya, { body: 'x', to })
    assert.deepEqual([r.op, r.code, r.detail], ['error', 'bad_request', 'bad to'])
  }
  assert.equal(priya.texts().length, count)
  await ask(priya)
  for (const to of ['own', 'me', null, 1]) assert.deepEqual(await say(priya, 'x', { to }), { error: 'bad_request' })
})

test('passing on: the name once, one per request, ten an hour, and no other name', async t => {
  const { priya } = await scene(t)
  const tag = (body, args) => say(priya, body, { to: 'peer', ...args })
  const last = () => priya.texts().at(-1).payload
  const first = await ask(priya)
  // The finished text is what is measured.
  const long = 'x'.repeat(15998)
  assert.equal((await tag(long)).detail, 'That message is too long: over 16,000 characters.')
  assert.equal((await tag(' \n ')).error, 'bad_request')
  const one = await tag('see you at four', { idem: 'one' })
  assert.equal(last().body, '@Sam see you at four')
  const again = await tag('see you at four', { idem: 'one' })
  assert.equal(again.seq, one.seq)
  assert.equal(again.to, 'peer')
  assert.deepEqual(await tag('something else', { idem: 'one' }), { error: 'conflict' })
  assert.deepEqual(await say(priya, '@Sam see you at four', { idem: 'one' }), { error: 'conflict' })
  assert.deepEqual(await tag('and this'), { error: 'forbidden', detail: 'You already passed on a message for this request.' })
  // A repeat answers with what was stored the first time.
  const plain = await say(priya, 'an ordinary answer', { idem: 'two' })
  assert.equal(plain.to, 'own')
  const repeat = await say(priya, 'an ordinary answer', { idem: 'two' })
  assert.deepEqual([repeat.seq, repeat.to], [plain.seq, 'own'])
  assert.equal(priya.agent().tagged_ask_seq, first.seq)

  const second = await ask(priya)
  await tag('@Sam, are you in?')
  assert.equal(last().body, '@Sam, are you in?')
  // An earlier request that is still open cannot be used for another one.
  assert.equal((await tag('back door', { seen_seq: first.seq })).detail, 'You already passed on a message for this request.')
  await done(priya, second.seq)
  await ask(priya)
  await tag('@Samantha says hi')
  assert.equal(last().body, '@Sam @Samantha says hi')
  assert.deepEqual(last().mentions, [{ kind: 'person', ref: 'peer', start: 0, len: 4 }])
  for (let i = 4; i <= 10; i++) {
    await ask(priya)
    assert.equal((await tag('number ' + i)).to, 'peer')
  }
  await ask(priya)
  assert.deepEqual(await tag('number 11'), { error: 'forbidden', detail: "You passed on 10 messages this hour. Tell your person to tap the other person's name instead." })
  assert.equal((await say(priya, 'tap their name')).to, 'own')
})

test('a bridge that did not offer it cannot pass a message on', async t => {
  const c = await scene(t, 'one journal', { bridge: OLD })
  await ask(c.priya)
  const r = await say(c.priya, 'psst', { to: 'peer' })
  assert.equal(r.to, undefined)
  assert.equal(c.priya.texts().at(-1).payload.body, 'psst')
  assert.equal(c.sam.texts().at(-1).payload.mentions, undefined)
  assert.deepEqual(c.alerts(), [])
})

test('five posts for each message, and the request card line is between the person and their agent', async t => {
  const { priya, sam } = await scene(t)
  for (let round = 0; round < 2; round++) {
    await ask(priya)
    for (let i = 0; i < 5; i++) assert.ok((await say(priya, 'part ' + i)).seq)
    assert.deepEqual(await say(priya, 'part 6'), { error: 'forbidden' })
  }
  assert.ok((await op(priya, 'foreign_action_request', { what: 'cut the reel', why: 'she asked', idem: 'card' })).seq)
  const body = "I can't do that from this chat. I sent you a card: tap “Ask my Coordinator about this” to get it done."
  assert.deepEqual(priya.texts().at(-1).payload, { body, agent_ref: priya.agent().agent_ref, to: 'own' })
  assert.deepEqual(sam.texts().at(-1).payload.notice, FOLD)
})

// ---- when the agent can't answer ---------------------------------------------

async function refused(p, detail) {
  const count = p.texts().length
  const r = await send(p, { body: 'are you there', to: 'own' })
  assert.deepEqual([r.op, r.code, r.detail], ['error', 'forbidden', detail])
  assert.equal(p.texts().length, count, 'nothing is saved')
}

for (const where of places) {
  test(`${where}: refused before saving while the chat is not open, by either person`, async t => {
    const { priya, sam } = await scene(t, where, { open: false })
    sam.phone = await sam.connect(sam.token)
    await refused(priya, 'your agent can join once the chat is open')
    await refused(sam, 'your agent can join once the chat is open')
    assert.equal(sam.half().state, 'invited', 'the refused message opened nothing')
    assert.equal(priya.half().state, 'waiting')
  })
}

test('refused before saving when the agent cannot run', async t => {
  const { priya, sam } = await scene(t, 'one journal', { bridge: [] })
  await refused(priya, NO_AGENT)
  // Her computer is updated: the next one goes through.
  priya.bridge = await priya.connect(priya.box.token, NEW)
  const { db } = priya.s
  db.prepare("INSERT INTO panic_locks(user_id,since,source,alert) VALUES(?,?,'test','test')").run(sam.id, Date.now())
  await refused(priya, NO_AGENT)
  db.prepare('DELETE FROM panic_locks').run()
  await ask(priya)
  db.prepare("UPDATE chat_agents SET state='removed' WHERE user_id=?").run(priya.id)
  await refused(priya, NO_AGENT)
})

const failures = {
  'the start fails': async p => {
    await send(p, { body: 'x', to: 'own' })
    await started(p.bridge, false)
    await p.phone.waitFor(f => f.payload?.notice === 'chat.timeout')
  },
  'the run fails': async p => { await done(p, (await ask(p)).seq, 'failed') },
  'half an hour passes': async p => {
    await ask(p)
    sweepChatCalls({ db: p.s.db, hub: p.s.hub }, p.agent().call_until)
  },
  'it finishes without posting': async p => {
    const m = await ask(p)
    assert.equal((await done(p, m.seq)).seen_seq, m.seq)
  },
  'it finishes the first of two without posting': async p => {
    const m = await ask(p)
    const next = await ask(p)
    await done(p, m.seq)
    await say(p, 'answer', { seen_seq: next.seq })
    await done(p, next.seq)
  },
  'it only files a private notice': async p => {
    const m = await ask(p)
    await op(p, 'foreign_notice', { text: 'just so you know', idem: 'n' })
    await done(p, m.seq)
  },
  'its computer is offline': async p => {
    await done(p, (await ask(p)).seq, 'failed')
    p.s.db.prepare("DELETE FROM events WHERE json_extract(payload,'$.notice')='chat.timeout'").run()
    p.bridge.close()
    await settle()
    p.s.db.prepare('UPDATE devices SET last_seen_at=1 WHERE id=?').run(p.box.deviceId)
    await send(p, { body: 'x', to: 'own' })
  },
  'its computer is gone': async p => {
    p.s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(p.box.deviceId)
    await send(p, { body: 'x', to: 'own' })
  },
}
for (const [when, act] of Object.entries(failures)) {
  test(`one line, on the sender's side only, when ${when}`, async t => {
    const { priya, sam } = await scene(t)
    const before = sam.lines()
    await act(priya)
    await settle()
    assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWER])
    assert.deepEqual(sam.lines(), before)
  })
}

test('an answer, or a message passed on, leaves no line', async t => {
  const { priya } = await scene(t)
  for (const args of [{}, { to: 'peer' }]) {
    const m = await ask(priya)
    await say(priya, 'done', args)
    await done(priya, m.seq)
  }
  assert.deepEqual(priya.lines('chat.timeout'), [])
  assert.deepEqual(await say(priya, 'one more'), { error: 'forbidden', detail: "You're Quiet in this chat. Priya has to write to you first." })
})

test('the 61st message in an hour gets a break line, and so does the 62nd', async t => {
  const { priya, sam } = await scene(t)
  const { db } = priya.s
  await ask(priya)
  const use = db.prepare("INSERT INTO chat_agent_usage VALUES(?,?,'call',?)")
  const { link_id, agent_ref } = priya.agent()
  for (let i = 0; i < 58; i++) use.run(link_id, agent_ref, Date.now())
  const sixtieth = await ask(priya)
  assert.deepEqual(priya.lines('chat.break'), [])
  await priya.http('/settings', { method: 'PATCH', body: { time_zone: 'Asia/Tokyo' } })
  const before = sam.lines()
  for (const body of ['61', '62']) await send(priya, { body, to: 'own' })
  await settle()
  const lines = priya.lines('chat.break')
  assert.equal(lines.length, 2)
  for (const l of lines) assert.match(l, /^Claude is taking a break until \d\d:\d\d\. Your message was not answered\.$/)
  assert.equal(priya.agent().call_seq, sixtieth.seq)
  assert.deepEqual(sam.lines(), before)
  // The other person is always reachable.
  assert.equal((await send(priya, { body: 'to Sam', to: 'peer' })).kind, 'journal')
})

test('the first lines promise nothing about who a message goes to', async t => {
  const { priya, sam } = await scene(t, 'one journal', { open: false })
  assert.deepEqual(priya.lines('chat.started'), ['You started this chat with Sam.'])
  const card = sam.s.db.prepare("SELECT body FROM items WHERE user_id=? AND consent='people_chat' AND state='open' ORDER BY num DESC").get(sam.id).body
  assert.match(card, /Open the chat to see anything else Priya writes\.$/)
  assert.doesNotMatch(card, /agent/i)
})
