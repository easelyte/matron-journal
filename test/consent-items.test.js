import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnConsentItemFields, spawnConsentClosing, spawnConsentFollowUp, consentLink, fileSpawnConsentItem, closeSpawnConsentItem, chatConsentItemFields, chatConsentClosing } from '../src/consent-items.js'
import { transferConsentClosing } from '../src/transfer-consent.js'
import { openDb } from '../src/db.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'

const card = {
  request_id: 'sp-1', from_name: 'box-6', from_convo_title: 'parent session',
  target_name: 'opal', workdir: '/home/alice/proj', task: 'fix the flaky test and report back', topic: 'flaky test',
}

test('consentLink names the ask by kind and id', () => {
  assert.equal(consentLink('spawn', 'sp-1'), 'matron://consent/spawn/sp-1')
})

test('spawnConsentItemFields: title names the computer and the topic; body carries the task and how to answer, in plain words', () => {
  const f = spawnConsentItemFields(card)
  assert.equal(f.title, 'Start a new chat on opal: flaky test?')
  assert.ok(f.body.includes('fix the flaky test and report back'))
  assert.ok(f.body.includes('opal'))
  assert.ok(f.body.includes('parent session'))
  assert.ok(/Approve/.test(f.body) && /Decline/.test(f.body))
  assert.ok(!f.body.includes('Model'))
  assert.ok(!f.body.includes('/home/alice/proj'), 'no folder path in the text')
  assert.ok(!/spawn|Directory/i.test(f.body), f.body)
  assert.ok(!/chat back/i.test(f.body))
  assert.deepEqual(f.labels, ['consent'])
  assert.deepEqual(f.links, [{ url: 'matron://consent/spawn/sp-1', title: 'New chat request' }])
})

test('spawnConsentItemFields: model names and fallbacks never reach the text', () => {
  const f = spawnConsentItemFields({ ...card, fallback_model: 'opus', fallback_reason: 'fable_limit' })
  assert.ok(!/opus|fable/i.test(f.body))
  const named = spawnConsentItemFields({ ...card, model: 'fable', fallback_model: 'opus', fallback_reason: 'fable_limit' })
  assert.ok(!/opus|fable/i.test(named.body))
})

test('spawnConsentItemFields: effort never reaches the text', () => {
  assert.ok(!spawnConsentItemFields({ ...card, effort: 'max' }).body.includes('Effort'))
})

test('spawnConsentClosing: a started spawn on a fallback names no model', () => {
  const c = spawnConsentClosing({ outcome: 'started', modelFallback: { model: 'opus', model_reason: 'fable_limit' } }, { targetName: 'opal' })
  assert.equal(c.comment, 'Approved. The new chat started on opal.')
  const coord = spawnConsentClosing({ outcome: 'started', modelFallback: { model: 'opus', model_reason: 'fable_limit' } }, { targetName: 'opal', decidedBy: { reason: 'ok' } })
  assert.ok(coord.comment.includes('The new chat started on opal.'))
})

test('spawnConsentItemFields: without a topic the title falls back to the task, cut to fit', () => {
  const f = spawnConsentItemFields({ ...card, topic: '', task: 'x'.repeat(500) })
  assert.ok(f.title.startsWith('Start a new chat on opal: xxxx'))
  assert.ok(f.title.length <= 200)
  assert.ok(f.title.endsWith('…?'))
})

test('spawnConsentItemFields: the chat-back line shows up only when asked for', () => {
  const f = spawnConsentItemFields({ ...card, model: 'opus', link: true })
  assert.ok(!f.body.includes('opus'))
  assert.ok(/chat back/i.test(f.body))
})

test('spawnConsentItemFields: the folder never shows, so a backtick in it cannot matter', () => {
  const f = spawnConsentItemFields({ ...card, workdir: '/tmp/a`b' })
  assert.ok(!f.body.includes('a`b'))
  assert.ok(!f.body.includes('/tmp/a'))
})

test('spawnConsentClosing: approve and decline are decided by the user; expiry and failure are cancelled', () => {
  const started = spawnConsentClosing({ outcome: 'started' }, { targetName: 'opal', link: false })
  assert.equal(started.resolution, 'decided'); assert.equal(started.author, 'user')
  assert.ok(started.comment.includes('Approved') && started.comment.includes('opal'))
  assert.ok(!/A chat between the two/.test(started.comment))
  const linked = spawnConsentClosing({ outcome: 'started', roomId: 'r1' }, { targetName: 'opal', link: true })
  assert.ok(/A chat between the two/.test(linked.comment))
  const declined = spawnConsentClosing({ outcome: 'declined' }, { targetName: 'opal' })
  assert.equal(declined.resolution, 'decided'); assert.equal(declined.author, 'user')
  assert.ok(declined.comment.includes('Declined'))
  const expired = spawnConsentClosing({ outcome: 'expired' }, { targetName: 'opal' })
  assert.equal(expired.resolution, 'cancelled'); assert.equal(expired.author, 'agent')
  assert.ok(expired.comment.includes('a day'))
  const failed = spawnConsentClosing({ outcome: 'failed', errorCode: 'agent_unreachable' }, { targetName: 'opal' })
  assert.equal(failed.resolution, 'cancelled'); assert.equal(failed.author, 'agent')
  assert.ok(failed.comment.includes('Approved') && !failed.comment.includes('agent_unreachable'))
})

test('spawnConsentItemFields: the task is fenced, so markdown in it (images, links, emphasis) renders as text', () => {
  const f = spawnConsentItemFields({ ...card, task: '![p](https://x/px.png) **bold** [go](https://phish)' })
  assert.ok(f.body.includes('```\n![p](https://x/px.png) **bold** [go](https://phish)\n```'))
  assert.ok(!f.body.includes('> !['))
})

test('spawnConsentItemFields: markup in device and conversation names is stripped, never rendered', () => {
  const f = spawnConsentItemFields({ ...card, from_name: 'dev*6_[x]', target_name: 'op**al', from_convo_title: 'ses"sion <b>' })
  assert.ok(f.body.includes('(dev6x) wants'))
  assert.ok(f.body.includes('on **opal**'))
  assert.ok(f.body.includes('"session b"'))
  assert.equal(f.title, 'Start a new chat on opal: flaky test?')
})

test('spawnConsentClosing: an outcome this build does not know closes neutrally, never as an approval', () => {
  const c = spawnConsentClosing({ outcome: 'weird' }, { targetName: 'opal' })
  assert.equal(c.resolution, 'cancelled'); assert.equal(c.author, 'agent')
  assert.ok(!c.comment.includes('Approved'))
  assert.equal(c.comment, 'Closed.')
})

test('closeSpawnConsentItem never throws: a lookup that fails is a false, not an exception past the outcome frame', () => {
  const broken = { prepare() { throw new Error('database connection is not open') } }
  assert.equal(closeSpawnConsentItem({ db: broken, hub: null }, 'sp-1', { outcome: 'declined' }), false)
})

test('fileSpawnConsentItem against a spawn row that is gone files nothing: create and link are one transaction', async () => {
  const db = openDb(':memory:')
  const alice = await createUser(db, 'alice', 'pw')
  const agent = createAgent(db, alice.id, 'box-6')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: agent.deviceId })
  const hub = { broadcast() {}, sendToDevice() {}, connsOf() { return [] } }
  const item = fileSpawnConsentItem({ db, hub }, { userId: alice.id, fromDeviceId: agent.deviceId, fromName: 'box-6', fromConvoId: 'c1', spawnId: 'no-such-row', card })
  assert.equal(item, null)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM items').get().n, 0)
})

test('spawnConsentItemFields: a task containing a backtick fence stays verbatim — the fence around it just grows', () => {
  const task = 'run ``` then ```` and report'
  const f = spawnConsentItemFields({ ...card, task })
  assert.ok(f.body.includes(`\`\`\`\`\`\n${task}\n\`\`\`\`\``))
  assert.ok(!f.body.includes(`\n\`\`\`\n${task}`))
})

const chatCard = {
  kind: 'agent_chat', request: 'invite', room_id: 'room-1', from_device_id: 7, from_name: 'dev-a', target_device_id: 12,
  topic: 'ci logs', justification: 'need the failing job output', from_convo_id: 'c-a', from_convo_title: 'A:xy fixing ci',
  to_name: 'dev-b', to_convo_id: 'c-b', to_convo_title: 'B:qq reviewing',
}

test('chatConsentItemFields leads with the chats, keeps the computers and quotes the reason literally', () => {
  const f = chatConsentItemFields({
    ...chatCard, from_convo_title: '🐣 [95] Coordinator', to_convo_title: '[3b] Spring reels',
  })
  assert.equal(f.title, 'Coordinator wants to chat with Spring reels: ci logs')
  assert.equal(f.body.split('\n')[0], '**Coordinator** wants to chat with **Spring reels**: ci logs')
  assert.ok(f.body.includes('- **From:** Coordinator (dev-a)\n- **To:** Spring reels (dev-b)\n\n'))
  assert.ok(!f.body.includes('**Topic:**'))
  assert.ok(f.body.includes("**Why, in Coordinator's words:**\n\n```text\nneed the failing job output\n```"))
  assert.ok(f.body.endsWith('If you do nothing, it goes away after a day.'))
  assert.deepEqual(f.labels, ['consent'])
  assert.deepEqual(f.links, [{ url: 'matron://consent/chat/room-1/12', title: 'Chat request' }])
})

test('chatConsentItemFields names the room in a join or falls back to the computers', () => {
  const f = chatConsentItemFields({ ...chatCard, request: 'join', topic: '', from_convo_title: '', to_convo_title: '', target_device_id: 7 })
  assert.equal(f.title, "dev-a wants to join dev-b's chat")
  assert.equal(f.body.split('\n')[0], "**dev-a** wants to join **dev-b**'s chat")
  assert.deepEqual(f.links, [{ url: 'matron://consent/chat/room-1/7', title: 'Chat request' }])
  assert.equal(chatConsentItemFields({ ...chatCard, request: 'join', topic: '', from_convo_title: 'Coordinator', to_convo_title: 'Spring reels' }).title,
    'Coordinator wants to join Spring reels')
})

test('chatConsentItemFields flattens and caps hostile titles and keeps backticks in the reason', () => {
  const reason = '`peer` said [see](https://example.com) and ```text'
  const f = chatConsentItemFields({
    ...chatCard,
    from_convo_title: '`open` [link](https://example.com)\n# forged www.example.com team@example.com',
    to_convo_title: 'x'.repeat(1000),
    topic: 'Test',
    justification: reason,
  })
  assert.match(f.title, /^open linkhttps:\/\/example.com forged www\.example\.com team@example\.com wants to chat with x+/)
  assert.ok(f.title.length <= 200)
  assert.match(f.body, /^\*\*open linkhttps :\/\/example\.com forged www \.example\.com team @example\.com\*\* wants to chat with \*\*x{120}\*\*: Test\n/)
  assert.ok(f.body.includes('````text\n' + reason + '\n````'))
  assert.match(chatConsentItemFields({ ...chatCard, topic: 'matron://contact?sample' }).body, /matron :\/\/contact\?sample/)
  assert.equal(chatConsentItemFields({ ...chatCard, from_convo_title: 'x'.repeat(1000), to_convo_title: 'y'.repeat(1000) }).title.length, 200)
})

test('chatConsentClosing: approve and deny are decided by the user; expiry and a dissolved room are cancelled', () => {
  assert.deepEqual(chatConsentClosing('approved'), { resolution: 'decided', author: 'user', comment: 'Approved. The invitation is sent.' })
  assert.deepEqual(chatConsentClosing('denied'), { resolution: 'decided', author: 'user', comment: 'Declined.' })
  assert.deepEqual(chatConsentClosing('expired'), { resolution: 'cancelled', author: 'agent', comment: 'No answer within a day.' })
  assert.deepEqual(chatConsentClosing('left'), { resolution: 'cancelled', author: 'agent', comment: 'The chat was closed before you answered.' })
  assert.equal(chatConsentClosing('weird').resolution, 'cancelled')
})

test('spawnConsentItemFields: a spawn onto a project says "joins the project" with its title; without one the line is absent', () => {
  const plain = spawnConsentItemFields(card)
  assert.ok(!/joins the project/i.test(plain.body), 'no project line without mission_num')
  const withMission = spawnConsentItemFields({ ...card, mission_num: 42, mission_title: 'Ship the *panel*' })
  // Title passed through plain(): markdown/control characters stripped, same as every other peer string here.
  assert.ok(withMission.body.includes('- **Joins the project "Ship the panel"**'), withMission.body)
  assert.ok(!withMission.body.includes('42'), 'no number')
  const untitled = spawnConsentItemFields({ ...card, mission_num: 42 })
  assert.ok(untitled.body.includes('- **Joins the project**\n'), 'no dangling quotes when the title is absent')
})

test('spawnConsentClosing: the approval itself closes the item as decided, before any outcome; the Coordinator form names its reason', () => {
  const tap = spawnConsentClosing({ outcome: 'approved' }, { targetName: 'opal' })
  assert.equal(tap.resolution, 'decided'); assert.equal(tap.author, 'user')
  assert.ok(tap.comment.startsWith('Approved. Starting the new chat on opal.'))
  const coord = spawnConsentClosing({ outcome: 'approved' }, { targetName: 'opal', decidedBy: { reason: 'follows the box rules' } })
  assert.equal(coord.resolution, 'decided'); assert.equal(coord.author, 'agent'); assert.equal(coord.byCoordinator, true)
  assert.ok(coord.comment.startsWith('Approved automatically: follows the box rules. Starting the new chat on opal.'))
  const gone = spawnConsentClosing({ outcome: 'gone' }, { targetName: '' })
  assert.equal(gone.resolution, 'cancelled'); assert.equal(gone.comment, 'Closed. The request is no longer waiting for an answer.')
  assert.equal(chatConsentClosing('gone').comment, gone.comment)
})

test('spawnConsentFollowUp: only a start or a failed start adds a note to an item its approval already closed', () => {
  assert.equal(spawnConsentFollowUp({ outcome: 'started' }, { targetName: 'opal' }), 'The new chat started on opal.')
  assert.equal(spawnConsentFollowUp({ outcome: 'started', roomId: 'r1', modelFallback: { model: 'opus' } }, { targetName: 'opal', link: true }),
    'The new chat started on opal. A chat between the two was opened.')
  assert.equal(spawnConsentFollowUp({ outcome: 'failed', errorCode: 'agent_unreachable' }, { targetName: 'opal' }), 'The new chat could not be started.')
  for (const outcome of ['approved', 'declined', 'expired', 'gone']) assert.equal(spawnConsentFollowUp({ outcome }, { targetName: 'opal' }), null)
})

test('automatic consent comments punctuate the reason once', () => {
  for (const reason of ['Fine.', 'Fine!', 'Fine?', 'Fine…', 'Fine...', 'Fine']) {
    const decidedBy = { kind: 'coordinator', reason }
    const end = reason === 'Fine' ? 'Fine.' : reason
    const spawn = (outcome) => spawnConsentClosing({ outcome }, { targetName: 'opal', decidedBy }).comment
    assert.ok(spawn('approved').startsWith(`Approved automatically: ${end} Starting`))
    assert.equal(spawn('started'), `Approved automatically: ${end} The new chat started on opal.`)
    assert.equal(spawn('declined'), `Declined automatically: ${end}`)
    assert.equal(spawn('failed'), `Approved automatically: ${reason === 'Fine.' ? 'Fine' : reason}, but the new chat could not be started.`)
    assert.equal(chatConsentClosing('approved', decidedBy).comment, `Approved automatically: ${end} The invitation is sent.`)
    assert.equal(chatConsentClosing('denied', decidedBy).comment, `Declined automatically: ${end}`)
    assert.equal(transferConsentClosing('approved', decidedBy).comment, `Approved automatically: ${end}`)
    assert.ok(transferConsentClosing('declined', decidedBy).comment.startsWith(`Declined automatically: ${end} The file`))
  }
})
