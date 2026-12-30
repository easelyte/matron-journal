// Several messages waiting for a person's own agent: each gets its answer or a
// line, across reconnects, computer moves, skipped turns and failures.
import test from 'node:test'
import assert from 'node:assert/strict'
import { settle } from './people-chat-world.js'
import { createAgent } from '../src/auth.js'
import { sweepChatCalls } from '../src/people-chat-agents.js'
import { NEW, NO_ANSWER, NO_ANSWERS, scene, send, calls, started, ask, op, say, done } from './people-chat-to-world.js'

test('messages sent while the agent starts are each delivered, in order', async t => {
  const { priya } = await scene(t)
  const seqs = []
  for (const body of ['one', 'two', 'three']) seqs.push((await send(priya, { body, to: 'own' })).seq)
  const aside = await send(priya, { body: 'aside', to: 'peer' })
  await started(priya.bridge)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === seqs.at(-1))
  assert.deepEqual(calls(priya.bridge), seqs)
  assert.ok(!calls(priya.bridge).includes(aside.seq))
  for (const seen_seq of seqs) {
    assert.equal((await say(priya, 'answer', { seen_seq })).to, 'own')
    assert.equal((await done(priya, seen_seq)).seen_seq, seen_seq)
  }
  assert.equal(priya.agent().call_until, null)
  assert.deepEqual(priya.lines('chat.timeout'), [])
})

test('a new computer gets the messages the old one left unanswered', async t => {
  const { priya } = await scene(t)
  const answered = await ask(priya)
  await say(priya, 'answer')
  await done(priya, answered.seq)
  const left = await ask(priya)
  const other = createAgent(priya.s.db, priya.id, 'box-q')
  const next = await priya.connect(other.token, NEW)
  priya.s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(priya.box.deviceId)
  const m = await send(priya, { body: 'still there?', to: 'own' })
  await started(next)
  await next.waitFor(f => f.event === 'called' && f.call_seq === m.seq)
  assert.deepEqual(calls(next), [left.seq, m.seq])
})

const askAll = async (p, ...bodies) => {
  const seqs = []
  for (const body of bodies) seqs.push((await ask(p, body)).seq)
  return seqs
}
async function reconnect(p) {
  p.bridge.close()
  await settle()
  return async () => { p.bridge = await p.connect(p.box.token, NEW) }
}

test('a message sent while the computer reconnects does not replace the one before it', async t => {
  const { priya } = await scene(t)
  const a = await ask(priya, 'first question')
  const back = await reconnect(priya)
  const b = await send(priya, { body: 'second question', to: 'own' })
  await back()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === b.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, b.seq])
  for (const seen_seq of [a.seq, b.seq]) {
    assert.ok((await say(priya, 'answer', { seen_seq })).seq)
    assert.equal((await done(priya, seen_seq)).seen_seq, seen_seq)
  }
  assert.deepEqual(priya.lines('chat.timeout'), [])
})

test('after a reconnect every message without a finished turn is named again, an answered one as answered', async t => {
  const { priya } = await scene(t)
  const [a, b, c] = await askAll(priya, 'a', 'b', 'c')
  const named = () => priya.bridge.frames.filter(f => f.event === 'called').map(f => [f.call_seq, !!f.delivered])
  await (await reconnect(priya))()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === c)
  assert.deepEqual(named(), [[a, false], [b, false], [c, false]])
  await say(priya, 'answer', { seen_seq: a })
  await (await reconnect(priya))()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === c)
  assert.deepEqual(named(), [[a, true], [b, false], [c, false]])
  await done(priya, a)
  await (await reconnect(priya))()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === c)
  assert.deepEqual(named(), [[b, false], [c, false]])
})

test('a turn that skips earlier messages writes the line for them, once', async t => {
  const { priya, sam } = await scene(t)
  const [, b] = await askAll(priya, 'a', 'b')
  const [, , e] = await askAll(priya, 'c', 'd', 'e')
  await say(priya, 'answer to b', { seen_seq: b })
  await done(priya, b)
  assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWER])
  await say(priya, 'answer to e', { seen_seq: e })
  await done(priya, e)
  assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWER, NO_ANSWERS])
  assert.deepEqual(sam.lines('chat.timeout'), [])
})

test('messages that wait together have five posts each', async t => {
  const { priya } = await scene(t)
  const seqs = await askAll(priya, '1', '2', '3', '4', '5', '6')
  for (const seen_seq of seqs) {
    assert.ok((await say(priya, 'answer', { seen_seq })).seq)
    await done(priya, seen_seq)
  }
  const [a, b] = await askAll(priya, 'a', 'b')
  for (let i = 0; i < 4; i++) assert.ok((await say(priya, 'part ' + i, { seen_seq: a })).seq)
  // One that arrives meanwhile gives the running one no more.
  const c = (await ask(priya, 'c')).seq
  assert.ok((await say(priya, 'part 4', { seen_seq: a })).seq)
  assert.deepEqual(await say(priya, 'part 5', { seen_seq: a }), { error: 'forbidden' })
  await done(priya, a)
  assert.ok((await say(priya, 'one', { seen_seq: b })).seq)
  assert.equal((await say(priya, 'see you', { seen_seq: b, to: 'peer' })).to, 'peer')
  for (let i = 0; i < 3; i++) assert.ok((await say(priya, 'more ' + i, { seen_seq: b })).seq)
  // The line that goes with a card starts the next message's count too.
  await done(priya, b)
  assert.ok((await op(priya, 'foreign_action_request', { what: 'x', why: 'y', idem: 'c', seen_seq: c })).seq)
  for (let i = 0; i < 5; i++) assert.ok((await say(priya, 'last ' + i, { seen_seq: c })).seq)
  assert.deepEqual(await say(priya, 'over', { seen_seq: c }), { error: 'forbidden' })
})

for (const how of ['a failed turn', 'the time limit']) {
  test(`${how} with several messages waiting closes the call with one line for all`, async t => {
    const { priya } = await scene(t)
    const [a, b, c] = await askAll(priya, 'a', 'b', 'c')
    if (how === 'a failed turn') await done(priya, a, 'failed')
    else sweepChatCalls({ db: priya.s.db, hub: priya.s.hub }, priya.agent().call_until)
    assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWERS])
    assert.equal(priya.agent().call_until, null)
    for (const seen_seq of [b, c]) assert.equal((await say(priya, 'late', { seen_seq })).error, 'forbidden')
    // Only the one still without an answer: the line speaks of one message.
    const [d, e] = await askAll(priya, 'd', 'e')
    await say(priya, 'answer', { seen_seq: d })
    await done(priya, d, 'failed')
    assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWERS, NO_ANSWER])
    assert.equal((await done(priya, e, 'failed')).error, 'forbidden')
  })
}

for (const how of ['every computer is gone', 'the computer is offline and the time is up']) {
  test(`the line speaks of the earlier messages too when ${how}`, async t => {
    const { priya } = await scene(t)
    const { db } = priya.s
    await askAll(priya, 'a', 'b')
    if (how === 'every computer is gone') db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(priya.box.deviceId)
    else {
      priya.bridge.close()
      await settle()
      db.prepare('UPDATE devices SET last_seen_at=1 WHERE id=?').run(priya.box.deviceId)
      db.prepare('UPDATE chat_agents SET call_until=1 WHERE user_id=? AND remote=0').run(priya.id)
    }
    await send(priya, { body: 'c', to: 'own' })
    await settle()
    assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWERS])
    assert.equal(priya.agent().call_until, null)
  })
}

test('a message told it was not answered is never called later', async t => {
  const { priya } = await scene(t)
  const { db } = priya.s
  const a = await send(priya, { body: 'a', to: 'own' })
  const { link_id, agent_ref } = priya.agent()
  for (let i = 0; i < 59; i++) db.prepare("INSERT INTO chat_agent_usage VALUES(?,?,'call',?)").run(link_id, agent_ref, Date.now())
  const x = await send(priya, { body: 'x', to: 'own' })
  await settle()
  assert.equal(priya.lines('chat.break').length, 1)
  db.prepare('UPDATE chat_agent_usage SET at=1 WHERE rowid=(SELECT min(rowid) FROM chat_agent_usage)').run()
  const d = await send(priya, { body: 'd', to: 'own' })
  await started(priya.bridge)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === d.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, d.seq])
  await (await reconnect(priya))()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === d.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, d.seq])
  assert.equal((await say(priya, 'late', { seen_seq: x.seq })).error, 'forbidden')
  for (const seen_seq of [a.seq, d.seq]) { await say(priya, 'answer', { seen_seq }); await done(priya, seen_seq) }
  assert.deepEqual(priya.lines('chat.timeout'), [], 'its break line is the only one')
})

test('two computer moves never repeat an answered message', async t => {
  const { priya } = await scene(t)
  const { db, hub } = priya.s
  const [a, b, c] = await askAll(priya, 'a', 'b', 'c')
  for (const seen_seq of [a, b]) { await say(priya, 'answer', { seen_seq }); await done(priya, seen_seq) }
  for (const name of ['box-2', 'box-3']) {
    const box = createAgent(db, priya.id, name)
    const sock = await priya.connect(box.token, NEW)
    db.prepare('UPDATE chat_agents SET capability_wait_until=1 WHERE user_id=? AND remote=0').run(priya.id)
    db.prepare("UPDATE devices SET features='[]' WHERE user_id=? AND kind='agent' AND id<>?").run(priya.id, box.deviceId)
    sweepChatCalls({ db, hub, broker: priya.s.broker, spawnStartTimeoutMs: 1000 })
    assert.equal(priya.agent().pending_seq, c)
    await started(sock)
    await sock.waitFor(f => f.event === 'called' && f.call_seq === c)
    assert.deepEqual(calls(sock), [c], name)
  }
})

test('a message without `to` continues only a call that began with a mention', async t => {
  const { priya } = await scene(t)
  const mentions = [{ kind: 'agent', ref: priya.agent().agent_ref, start: 0, len: 6 }]
  const a = await ask(priya, 'for my agent')
  const plain = await send(priya, { body: 'Sam, see you at four' })
  await settle()
  assert.deepEqual(calls(priya.bridge), [a.seq])
  const b = await ask(priya, 'again')
  assert.deepEqual(await say(priya, 'x', { seen_seq: plain.seq, to: 'peer' }), { error: 'forbidden' })
  await say(priya, 'answer', { seen_seq: a.seq })
  await done(priya, a.seq)
  await say(priya, 'answer', { seen_seq: b.seq })
  await done(priya, b.seq)
  // An older app: the mention opens a call, and a plain message continues it.
  const c = await send(priya, { body: '@agent help', mentions })
  const d = await send(priya, { body: 'one more thing' })
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === d.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, b.seq, c.seq, d.seq])
})

test('a resend calls the agent for a message the journal saved but never got to', async t => {
  const { priya } = await scene(t)
  const { db } = priya.s
  const m = await ask(priya, 'a')
  const again = async (ask = m) => {
    const n = priya.texts().length
    priya.phone.send({ op: 'send', convo_id: priya.half().convo_id, type: 'text', payload: { body: 'other words', to: 'own' }, local_id: ask.payload.local_id })
    await settle()
    assert.equal(priya.texts().length, n)
    return calls(priya.bridge)
  }
  // What a stop between saving and calling leaves behind.
  const forget = () => db.prepare('UPDATE chat_agents SET call_seq=NULL,call_until=NULL,pending_seq=NULL,call_start_seq=NULL WHERE user_id=? AND remote=0').run(priya.id)
  assert.deepEqual(await again(), [m.seq], 'already called')
  forget()
  assert.deepEqual(await again(), [m.seq, m.seq])
  await say(priya, 'answer')
  await done(priya, m.seq)
  forget()
  assert.deepEqual(await again(), [m.seq, m.seq], 'already answered')
  const next = await ask(priya, 'b')
  await done(priya, next.seq, 'failed')
  const after = calls(priya.bridge)
  forget()
  assert.deepEqual(await again(), after, 'older than a finished one')
  assert.deepEqual(await again(next), after, 'its sender was told to send it again')
})

// An older app sends a mention without `to`.
const mention = (p, body = '@agent help') => send(p, { body, mentions: [{ kind: 'agent', ref: p.agent().agent_ref, start: 0, len: 6 }] })

test('a mention from an older app is called again when a message with `to` follows during a reconnect', async t => {
  const { priya } = await scene(t)
  const m = await mention(priya)
  await started(priya.bridge)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === m.seq)
  const back = await reconnect(priya)
  const b = await send(priya, { body: 'b', to: 'own' })
  await back()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === b.seq)
  assert.deepEqual(calls(priya.bridge), [m.seq, b.seq])
  for (const seen_seq of [m.seq, b.seq]) {
    assert.ok((await say(priya, 'answer', { seen_seq })).seq)
    assert.equal((await done(priya, seen_seq)).seen_seq, seen_seq)
  }
  assert.deepEqual(priya.lines('chat.timeout'), [])
})

test('a turn that skips a mention followed by a message with `to` writes the line for it', async t => {
  const { priya } = await scene(t)
  await mention(priya)
  await started(priya.bridge)
  const b = await ask(priya, 'b')
  await say(priya, 'answer', { seen_seq: b.seq })
  await done(priya, b.seq)
  assert.deepEqual(priya.lines('chat.timeout'), [NO_ANSWER])
})

test('while the agent starts, messages of both kinds each get their call', async t => {
  const { priya } = await scene(t)
  const a = await mention(priya)
  const b = await send(priya, { body: 'b', to: 'own' })
  const c = await mention(priya)
  await started(priya.bridge)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === c.seq)
  assert.deepEqual(calls(priya.bridge), [a.seq, b.seq, c.seq])
})

test('a new computer gets the mention that waited before a message with `to`', async t => {
  const { priya } = await scene(t)
  const a = await mention(priya)
  await started(priya.bridge)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === a.seq)
  const other = createAgent(priya.s.db, priya.id, 'box-q')
  const next = await priya.connect(other.token, NEW)
  priya.s.db.prepare('UPDATE devices SET protected=1 WHERE id=?').run(priya.box.deviceId)
  const b = await send(priya, { body: 'b', to: 'own' })
  await started(next)
  await next.waitFor(f => f.event === 'called' && f.call_seq === b.seq)
  assert.deepEqual(calls(next), [a.seq, b.seq])
})

test('between older apps, the newest mention still stands for the ones before it', async t => {
  const { priya } = await scene(t)
  const a = await mention(priya)
  await started(priya.bridge)
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === a.seq)
  const back = await reconnect(priya)
  const b = await mention(priya)
  await back()
  await priya.bridge.waitFor(f => f.event === 'called' && f.call_seq === b.seq)
  assert.deepEqual(calls(priya.bridge), [b.seq])
  await say(priya, 'answer', { seen_seq: b.seq })
  await done(priya, b.seq)
  assert.deepEqual(priya.lines('chat.timeout'), [])
})
