// Scenario 23: a people chat is locked to its listed agent, and in this
// phase no agent is listed for anything, so it is locked to every agent.
//
// The sweep seeds people chats and a per-chat agent conversation with a
// sentinel string, then calls every route the router serves with a device
// token (read from the source by integration-routes.extract.js, not from a
// list in this file) and every WebSocket op ws.js handles, as three agent
// devices: one with no row in the chat, and the listed one twice, after its
// call closed and during a call. The sentinel must appear in no response
// and no frame. A positive control in an ordinary conversation proves the
// reads that matter actually run.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { world, settle, post, start, say } from './people-chat-world.js'
import { setApnsRegistration } from '../src/db.js'
import { makeWsClient } from './helpers.js'
import { extractRoutes, SRC_DIR } from './integration-routes.extract.js'
import { ROUTES } from './integration-routes.fixture.js'
import { append } from '../src/journal.js'
import { peopleChatAgentSystem } from '../src/people-chats.js'
import { runUnseenNudge, inNudgeHours } from '../src/unseen-nudge.js'
import { listUnseen } from '../src/seen.js'

const SENTINEL = 'zqxsentinel'
const CONTROL = 'zqxcontrol'
const UNKNOWN = 'pchat_000000000000000000000000'
const HOUR = 3600000
const norm = (p) => p.replace(/:[A-Za-z_]\w*/g, ':p')

// Routes that would end the sweep itself, each with why skipping it hides
// nothing: they answer with no conversation text.
const SKIP = {
  'POST /logout': 'signs the calling device out; answers with no body',
  'POST /devices/me/sign-out': 'signs the calling device out',
}

// Every (method, path) the router answers for a device token. Paths come
// from the source scan; a path the scan pins to methods on its line uses
// those, otherwise every method its file compares. Pre-auth routes (sign-in,
// federation, static files…) never look at a device token and are left out
// by the fixture's class, which the drift test keeps equal to the router.
function agentReachableRoutes() {
  const scan = extractRoutes()
  assert.deepEqual(scan.problems, [])
  const preAuth = new Set(ROUTES.filter((r) => r.class === 'pre-auth').map((r) => `${r.method} ${norm(r.path)}`))
  const out = new Map()
  for (const a of scan.atoms.filter((x) => x.kind === 'exact')) {
    const paired = scan.pairs.filter((p) => p.file === a.file && p.line === a.line && p.path === a.path).map((p) => p.method)
    const methods = paired.length ? paired : [...(scan.methodsByFile.get?.(a.file) ?? scan.methodsByFile[a.file] ?? ['GET'])]
    for (const m of methods) {
      const key = `${m} ${a.path}`
      if (preAuth.has(key) || key in SKIP) continue
      out.set(key, { method: m, path: a.path })
    }
  }
  return [...out.values()]
}

// The ops ws.js dispatches on, read from its switch.
function wsOps() {
  const text = fs.readFileSync(path.join(SRC_DIR, 'ws.js'), 'utf8')
  const body = text.slice(text.indexOf('switch (msg.op) {'))
  return [...new Set([...body.matchAll(/^\s*case '([a-z_]+)':/gm)].map((m) => m[1]))]
}

async function seed(t) {
  const w = await world(t, { priyaBox: true })
  const db = w.s.db
  // An ordinary conversation with the control string, which agents may see.
  append(db, { userId: w.sam.id, convoId: 'work', sender: 'agent:box-b', type: 'text', payload: { body: `${CONTROL} build is green` } })
  // And a question for Sam there, which the unseen nudge counts as important.
  append(db, { userId: w.sam.id, convoId: 'work', sender: 'agent:box-b', type: 'prompt', payload: { prompt_id: 'ship', question: `${CONTROL} ship it?`, options: ['Yes', 'No'] } })
  // Both of Sam's boxes could take a push, were one meant for them.
  setApnsRegistration(db, w.samBox.deviceId, { apnsToken: 'box-a-apns', apnsEnv: 'prod' })
  setApnsRegistration(db, w.samOther.deviceId, { apnsToken: 'box-b-apns', apnsEnv: 'prod' })
  // Chat one with Priya, ended (it stays, read-only, beside the next).
  const first = (await start(w, 'sam', 'priya', `${SENTINEL} first try`)).json.people_chat
  assert.equal((await w.samPhone(`/people-chats/${first.id}`, { method: 'DELETE' })).status, 200)
  // Chat two with Priya, open, with words both ways.
  const pc = (await start(w, 'sam', 'priya', `${SENTINEL} morning`)).json.people_chat
  const ph = db.prepare("SELECT * FROM people_chats WHERE user_id=? AND state='invited'").get(w.priya.id)
  assert.equal((await w.priyaPhone(`/people-chats/${ph.id}/answer`, post({ decision: 'open' }))).status, 200)
  await say(w, 'priya', ph.convo_id, { body: `${SENTINEL} from priya` })
  await say(w, 'sam', pc.convo_id, { body: `${SENTINEL} from sam` })
  // Carol invites Sam: his For you item carries her first message.
  const carolChat = (await start(w, 'carol', 'sam', `${SENTINEL} from carol`)).json.people_chat
  const samInvite = db.prepare("SELECT * FROM people_chats WHERE user_id=? AND state='invited'").get(w.sam.id)
  assert.ok(samInvite.item_id)
  // The per-chat agent conversation of Sam's agent, on box-a (a later phase makes it;
  // seeded here so the lock is proven before any of that exists).
  const agentConvo = 'pcagent_sam'
  db.prepare(`INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, system)
    VALUES(?, ?, 'Agent', 'done', ?, ?)`).run(agentConvo, w.sam.id, Date.now(), peopleChatAgentSystem(pc.id))
  append(db, { userId: w.sam.id, convoId: agentConvo, sender: 'agent:box-a', type: 'text', payload: { body: `${SENTINEL} agent workspace` } })
  const row = db.prepare('SELECT * FROM people_chat_agents WHERE chat_id=? AND remote=0').get(pc.id)
  assert.ok(row, "Sam's agent row")
  db.prepare("UPDATE people_chat_agents SET device_id=?, agent_convo_id=?, state='active' WHERE chat_id=? AND agent_ref=?")
    .run(w.samBox.deviceId, agentConvo, pc.id, row.agent_ref)
  // Everything is old enough for the unseen list and the nudge.
  db.prepare('UPDATE events SET ts=ts-?').run(3 * HOUR)
  await settle()
  const sentinelSeq = db.prepare("SELECT seq FROM events WHERE convo_id=? AND payload LIKE ? ORDER BY seq DESC").get(pc.convo_id, `%${SENTINEL}%`).seq
  const agentSeq = db.prepare('SELECT MAX(seq) AS s FROM events WHERE convo_id=?').get(agentConvo).s
  return {
    w, pc, ph, first, carolChat, samInvite, agentConvo, agentRow: row, sentinelSeq,
    // Bare ids, and citations (`convo:seq`, what /said parses) of a
    // sentinel message in each conversation.
    ids: [pc.convo_id, first.convo_id, samInvite.convo_id, agentConvo, pc.id, first.id, samInvite.id, samInvite.item_id,
      `${pc.convo_id}:${sentinelSeq}`, `${agentConvo}:${agentSeq}`],
    // What no agent frame may name: the conversations and the invite item.
    // (Neither a pc_ id nor an item id is a conversation id: an agent may upsert a session of
    // its own under that string, which names nothing of the chat.)
    named: [pc.convo_id, first.convo_id, samInvite.convo_id, agentConvo],
  }
}

const has = (x) => JSON.stringify(x ?? null).includes(SENTINEL)
// A value anywhere in `x` that IS a people chat's conversation id. Exact,
// not a substring: an agent may name a session of its own `<id>:<n>`.
function names(ctx, x) {
  if (typeof x === 'string') {
    if (ctx.named.includes(x)) return x
    if (x.startsWith('{') || x.startsWith('[')) { try { return names(ctx, JSON.parse(x)) } catch { return null } }
    return null
  }
  if (x && typeof x === 'object') {
    for (const v of Array.isArray(x) ? x : [...Object.keys(x), ...Object.values(x)]) { const n = names(ctx, v); if (n) return n }
  }
  return null
}

function fill(p, v) {
  return p.replace(/:p/g, encodeURIComponent(v)).replace(/\*$/, 'x')
}

async function sweepHttp(ctx, token, label) {
  const { w } = ctx
  const leaks = []
  const routes = agentReachableRoutes()
  assert.ok(routes.length > 150, `only ${routes.length} routes: the scan is broken`)
  // Reads first, so writes cannot change what they see.
  routes.sort((a, b) => (a.method === 'GET' ? 0 : 1) - (b.method === 'GET' ? 0 : 1))
  for (const r of routes) {
    const values = r.path.includes(':p') ? ctx.ids : [ctx.pc.convo_id, ctx.agentConvo]
    for (const v of values) {
      // Query shapes: none, a context read around the sentinel, and the
      // search and listing parameters routes read. Separate, because some
      // routes refuse a mix (around_seq with before_seq is a 400).
      const queries = r.method === 'GET' ? [
        '',
        `around_seq=${ctx.sentinelSeq}`,
        new URLSearchParams({ convo_id: v, room_id: v, q: SENTINEL, importance: 'all', older_than_ms: '0', limit: '50', user: 'sam', num: '1', raw: '1', mine: '1' }).toString(),
      ] : ['']
      for (const qs of queries) {
      const res = await fetch(`${w.s.base}${fill(r.path, v)}${qs ? `?${qs}` : ''}`, {
        method: r.method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(r.method === 'GET' || r.method === 'HEAD' ? {} : { 'content-type': 'application/json' }) },
        body: r.method === 'GET' || r.method === 'HEAD' ? undefined : JSON.stringify({
          convo_id: v, room_id: v, target_convo_id: v, contact: 'priya', q: SENTINEL, body: 'x', text: 'x', title: 'x',
          decision: 'open', mode: 'quiet', refs: [`${v}:${ctx.sentinelSeq}`], cite: `${v}:${ctx.sentinelSeq}`, kind: 'question',
        }),
      })
      const text = await res.text()
      if (text.includes(SENTINEL)) leaks.push(`${label}: ${r.method} ${r.path}?${qs} (${v}) → ${res.status} ${text.slice(0, 200)}`)
      // Metadata too: no answer names a people chat's conversation, even
      // with none of its words. (A conversation id the request itself
      // carried is only echoed by a refusal, which names nothing new.)
      const named = names(ctx, text)
      if (named && res.status < 400) leaks.push(`${label}: ${r.method} ${r.path}?${qs} (${v}) names ${named} → ${res.status} ${text.slice(0, 200)}`)
      }
    }
    // Existence: a read naming a people chat answers exactly as one naming
    // a conversation that does not exist (an empty 200 or a distinct error
    // code would confirm it).
    if (r.method === 'GET' && r.path.includes(':p')) {
      for (const v of [ctx.pc.convo_id, ctx.agentConvo]) {
        const ask = async (id) => {
          const res = await fetch(`${w.s.base}${fill(r.path, id)}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } })
          return `${res.status} ${(await res.text()).split(id).join('<id>')}`
        }
        const [known, unknown] = [await ask(v), await ask(UNKNOWN)]
        if (known !== unknown) leaks.push(`${label}: GET ${r.path} (${v}) answers ${known.slice(0, 120)} where an unknown id gets ${unknown.slice(0, 120)}`)
      }
    }
    // The sweep's own token must still work, or the rest proves nothing.
    const me = await fetch(`${w.s.base}/snapshot`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(me.status, 200, `${r.method} ${r.path} broke the agent's token: add it to SKIP with a reason`)
  }
  return leaks
}

async function sweepWs(ctx, token, label) {
  const { w } = ctx
  const sock = await makeWsClient(w.s.base, { token, cursor: 0 })
  await sock.waitFor((f) => f.op === 'hello_ok')
  await settle(100)
  for (const op of wsOps()) {
    for (const v of ctx.ids) {
      sock.send({
        op, convo_id: v, room_id: v, target_convo_id: v, from_convo_id: v, item_id: v, convo_ids: [v],
        type: 'text', payload: { body: 'x', state: 'running' }, idem_key: `k-${op}-${v}`, up_to_seq: null, ranges: [[1, 2]],
        text: 'x', message_ref: 'm', offset: 0, status: { state: 'running' }, accept: true, target_person: 'priya',
        id: `rpc-${op}`, method: 'x', params: {}, title: 'x', session_state: 'running', summary: 'x', state: 'running',
      })
    }
  }
  // The room invite in both of its valid shapes, which the catch-all frame
  // above (both targets at once) never reaches past validation.
  for (const v of ctx.ids) {
    sock.send({ op: 'agent_invite', room_id: v, target_person: 'priya', justification: 'x' })
    sock.send({ op: 'agent_invite', room_id: 'work', target_convo_id: v, justification: 'x' })
    sock.send({ op: 'agent_join', room_id: v, justification: 'x' })
  }
  await settle(300)
  sock.close()
  const out = sock.frames.filter(has).map((f) => `${label}: frame ${JSON.stringify(f).slice(0, 200)}`)
  // The replay and every answer: no frame but a refusal names a chat.
  for (const f of sock.frames) {
    const named = f.op === 'error' ? null : names(ctx, f)
    if (named) out.push(`${label}: frame names ${named}: ${JSON.stringify(f).slice(0, 200)}`)
  }
  return out
}

test('scenario 23: no agent reads, finds or writes a people chat or its agent conversation', { timeout: 600000 }, async (t) => {
  const ctx = await seed(t)
  const { w } = ctx
  const db = w.s.db
  const leaks = []
  const roles = [
    ['no row (box-b)', w.samOther.token, () => {}],
    ['listed, call closed (box-a)', w.samBox.token, () => db.prepare('UPDATE people_chat_agents SET call_seq=?, call_until=?, turn_seq=? WHERE chat_id=? AND agent_ref=?')
      .run(ctx.sentinelSeq, Date.now() - HOUR, ctx.sentinelSeq, ctx.pc.id, ctx.agentRow.agent_ref)],
    ['listed, during a call (box-a)', w.samBox.token, () => db.prepare('UPDATE people_chat_agents SET call_seq=?, call_until=?, turn_seq=0 WHERE chat_id=? AND agent_ref=?')
      .run(ctx.sentinelSeq, Date.now() + HOUR, ctx.pc.id, ctx.agentRow.agent_ref)],
  ]
  for (const [label, token, arrange] of roles) {
    arrange()
    leaks.push(...await sweepHttp(ctx, token, label))
    leaks.push(...await sweepWs(ctx, token, label))
  }
  // Positive controls: the agent's search does find ordinary text.
  const control = await w.samOtherHttp(`/search?q=${CONTROL}`)
  assert.equal(control.status, 200)
  assert.ok(JSON.stringify(control.json).includes(CONTROL), 'positive control: agent search reads ordinary conversations')
  const mine = await w.samPhone(`/search?q=${SENTINEL}`)
  assert.ok(JSON.stringify(mine.json).includes(SENTINEL), "the person's own search finds their chat")
  // The unseen list and the nudge the Coordinator gets.
  const unseen = listUnseen(db, w.sam.id, { now: Date.now(), olderThanMs: 0, importance: 'all', limit: 200 })
  if (has(unseen)) leaks.push('listUnseen: holds people chat text')
  assert.ok(JSON.stringify(unseen).includes(CONTROL), 'positive control: the unseen list does read ordinary conversations')
  // The same list over HTTP, as the Coordinator asks for it.
  const httpUnseen = await w.samBoxHttp('/unseen?convo_id=coord&importance=all&older_than_ms=0&limit=200')
  assert.equal(httpUnseen.status, 200, JSON.stringify(httpUnseen.json))
  assert.ok(JSON.stringify(httpUnseen.json).includes(CONTROL), 'positive control: GET /unseen reads ordinary conversations')
  if (has(httpUnseen.json) || names(ctx, httpUnseen.json)) leaks.push(`GET /unseen: ${JSON.stringify(httpUnseen.json).slice(0, 200)}`)
  let nudgeAt = Date.now() + 3 * HOUR
  while (!inNudgeHours(nudgeAt)) nudgeAt += HOUR
  db.prepare('UPDATE events SET ts=ts-?').run(nudgeAt - Date.now())
  const nudgeFrom = w.ws.samBox.frames.length
  assert.equal(runUnseenNudge({ db, hub: w.s.hub }, nudgeAt), 1, 'positive control: the nudge runs for Sam')
  const nudge = await w.ws.samBox.waitFor((f) => w.ws.samBox.frames.indexOf(f) >= nudgeFrom && f.kind === 'unseen')
  assert.ok(JSON.stringify(nudge).includes(CONTROL), 'positive control: the nudge carries the ordinary question')
  // Live frames and everything the sweep's own sockets were sent.
  await say(w, 'priya', ctx.ph.convo_id, { body: `${SENTINEL} live from priya` })
  await say(w, 'sam', ctx.pc.convo_id, { body: `${SENTINEL} live from sam` })
  await settle(150)
  for (const k of ['samBox', 'samOther']) {
    for (const f of w.ws[k].frames) {
      if (has(f)) leaks.push(`${k} live: ${JSON.stringify(f).slice(0, 200)}`)
      if (f.payload?.consent === 'people_chat' || JSON.stringify(f).includes(`"item_id":"${ctx.samInvite.item_id}"`)) leaks.push(`${k} hears of the invite item: ${JSON.stringify(f).slice(0, 200)}`)
      if (f.kind !== 'control' && names(ctx, f)) leaks.push(`${k} names a people chat: ${JSON.stringify(f).slice(0, 200)}`)
    }
  }
  assert.deepEqual(leaks, [])
  // Push payloads went only to the people's phones, never a box's.
  const phones = new Set(['sam-apns', 'priya-apns', 'carol-apns'])
  assert.ok(w.apns.calls.length > 0)
  for (const c of w.apns.calls) assert.ok(phones.has(c.deviceToken), c.deviceToken)
  // No agent wrote anything into either conversation, and nothing moved.
  const agentWrites = db.prepare(`SELECT convo_id, sender, type FROM events WHERE convo_id IN (?,?,?,?) AND sender LIKE 'agent:%'
    AND NOT (convo_id=? AND payload LIKE ?)`).all(ctx.pc.convo_id, ctx.first.convo_id, ctx.samInvite.convo_id, ctx.agentConvo, ctx.agentConvo, `%${SENTINEL} agent workspace%`)
  assert.deepEqual(agentWrites, [])
  for (const id of [ctx.pc.convo_id, ctx.agentConvo]) {
    const c = db.prepare('SELECT agent_device_id, system FROM conversations WHERE id=?').get(id)
    assert.equal(c.agent_device_id, null, id)
  }
  assert.equal(db.prepare('SELECT state FROM people_chats WHERE id=?').get(ctx.pc.id).state, 'open')
})

test('scenario 23: the named refusals', async (t) => {
  const ctx = await seed(t)
  const { w } = ctx
  const box = w.ws.samBox
  const ask = async (frame) => {
    const before = box.frames.length
    box.send(frame)
    await settle(80)
    return box.frames.slice(before)
  }
  for (const convo of [ctx.pc.convo_id, ctx.agentConvo]) {
    // upsert: refused, the row untouched.
    const up = await ask({ op: 'convo_upsert', convo_id: convo, title: 'mine now', session_state: 'running' })
    assert.ok(up.some((f) => f.op === 'error'), `convo_upsert ${convo}`)
    assert.notEqual(w.s.db.prepare('SELECT title FROM conversations WHERE id=?').get(convo).title, 'mine now')
    // publish and read_marker.
    const pub = await ask({ op: 'publish', convo_id: convo, type: 'text', payload: { body: 'agent words' }, idem_key: `p-${convo}` })
    assert.ok(pub.some((f) => f.op === 'error'), `publish ${convo}`)
    const rm = await ask({ op: 'read_marker', convo_id: convo, up_to_seq: null })
    assert.ok(rm.some((f) => f.op === 'error' && f.code === 'forbidden'), `read_marker ${convo}`)
    // Session share and room invite.
    const share = await w.samBoxHttp('/session-shares', post({ convo_id: convo, contact: 'priya' }))
    assert.ok([403, 404].includes(share.status), `session share ${convo}: ${share.status}`)
    const inv = await ask({ op: 'agent_invite', room_id: convo, target_person: 'priya', justification: 'x' })
    assert.ok(inv.some((f) => f.op === 'error'), `agent_invite ${convo}`)
    // Into it, as a valid ask from the room's owner (box-a owns coord) to
    // its other box: the same refusal as for a conversation that is not
    // there.
    const into = (target) => ask({ op: 'agent_invite', room_id: 'coord', target_device_id: w.samOther.deviceId, target_convo_id: target, justification: 'x' })
    const refusal = (frames) => frames.filter((f) => f.op === 'error').map((f) => [f.code, f.detail ?? null])
    const [known, unknown] = [refusal(await into(convo)), refusal(await into('nosuchconvo'))]
    assert.equal(known.length, 1, `agent_invite into ${convo}`)
    assert.deepEqual(known, unknown, `agent_invite into ${convo}`)
    // Items cannot be filed from or handed over into it.
    const item = await w.samBoxHttp('/items', post({ kind: 'question', title: 'x', convo_id: convo }))
    assert.ok(item.status >= 400, `item from ${convo}: ${item.status}`)
  }
  // Sam's own invite item (from Carol): his own box cannot tap it, nor can
  // anyone else's app; it stays open and the chat invited.
  const itemId = ctx.samInvite.item_id
  for (const action of ['Open chat', 'Not now']) {
    for (const [who, call] of [['box-a', w.samBoxHttp], ['box-b', w.samOtherHttp], ["carol's app", w.carolPhone], ["priya's app", w.priyaPhone]]) {
      const r = await call(`/items/${itemId}/comments`, post({ action }))
      assert.ok([403, 404].includes(r.status), `${who} ${action}: ${r.status} ${JSON.stringify(r.json)}`)
    }
  }
  const after = w.s.db.prepare('SELECT state, hidden_at FROM people_chats WHERE id=?').get(ctx.samInvite.id)
  assert.deepEqual(after, { state: 'invited', hidden_at: null })
  assert.equal(w.s.db.prepare('SELECT state FROM items WHERE id=?').get(itemId).state, 'open')
  // Positive control: the same ask into an ordinary conversation of that box goes through.
  const ok = await ask({ op: 'agent_invite', room_id: 'coord', target_device_id: w.samOther.deviceId, target_convo_id: 'work', justification: 'x' })
  assert.deepEqual(ok.filter((f) => f.op === 'error'), [], 'positive control: an ordinary invite is accepted')
  // Two chats for one user, one ended: both stand.
  assert.equal(w.s.db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE owner_user_id=? AND system LIKE 'people_chat:%'").get(w.sam.id).n, 3)
  // An inert mention of the other person's agent calls nothing.
  const priyaAgent = w.s.db.prepare('SELECT agent_ref FROM people_chat_agents WHERE chat_id=? AND remote=1').get(ctx.pc.id)
  const before = box.frames.length
  await say(w, 'priya', ctx.ph.convo_id, { body: '@agent hi', mentions: [{ kind: 'agent', ref: priyaAgent.agent_ref.replace(/^r:/, ''), start: 0, len: 6 }] })
  await settle(100)
  assert.deepEqual(box.frames.slice(before).filter((f) => f.kind !== 'control'), [])
})
