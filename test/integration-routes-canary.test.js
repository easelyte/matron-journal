import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, makeWsClient } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { setDeviceFeatures, deviceFeatures } from '../src/db.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { setNoticesEnabled } from '../src/settings.js'
import { insertIntegration } from '../src/integrations.js'
import { itemMarkerPayload, itemFallbackText } from '../src/items-marker.js'
import { userTimeZone, weekStartOf, formatWeekKey } from '../src/timeline.js'
import { CANARY, hasCanary, fileIntegrationItem } from './integration-fixtures.js'
import { ROUTES, WS_OPS } from './integration-routes.fixture.js'

// The canary sweep (spec: integration identities §5.5 "Fixture test over
// every agent-readable route"): every route the fixture flags
// returnsItemText is called over one integration item still owned by its
// feed, with a canary in every text field the integration wrote, its
// messages in the feed, and its item's marker in the Coordinator's
// conversation. An agent, with or without the framing feature, finds the
// canary nowhere in the whole response; the user's app finds it. The
// readers and moves the per-route tests cover in depth
// (integration-reads.test.js) are not repeated here: this is the breadth
// check that no flagged route was left out.

const HOUR = 3600000

// Routes that need setup this sweep does not make, each with the test that
// covers it instead.
const SKIP = {
  'POST /items/:id/handover/:handoverId': 'needs a hand-over in flight; the item lookup that answers 404 to an agent is the one POST /items/:id/comments uses, swept here',
}

// Exits whose agent checks run as todo until they pass; empty now that
// history and hello replay are shaped at delivery.
const PENDING_B2 = new Set([])

// Routes where the user's app is not expected to see the canary in this
// world, and why.
const CLIENT_WITHOUT_TEXT = {
  'POST /items': 'answers with the new item, not the integration\'s',
  'PATCH /items/:id/comments/:commentId': 'agents only (a transcript); the app gets 403',
  'POST /items/:id/handover': 'a body with no target answers 400 before any item is returned',
  'GET /unseen': 'agents only',
  'GET /roster': 'conversations and their status, no message text',
  'GET /timeline/quiet': 'missions that went quiet: no item titles in this world',
  'GET /timeline/long': 'missions open long: no item titles in this world',
  'GET /timeline/finished': 'finished missions: none in this world',
  'GET /timeline/projects': 'project cards: names and counts',
  'GET /timeline/weeks': 'week list: counts and dates',
  'GET /timeline/projects/:id/history': 'past weeks of the project: none yet',
  'GET /timeline/weeks/:week/projects': 'project lines for the week, no item titles',
  'PATCH /missions/:id': 'answers with the mission, not its items',
  'POST /missions/:id/close': 'the app\'s close is the user\'s override: it closes and answers with the mission (the 409 listing items is an agent\'s)',
}

async function world(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: box.deviceId })
  setCoordinatorConvoId(s.db, alice.id, 'coord')
  setNoticesEnabled(s.db, alice.id, false)
  const phone = (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'pw', device_name: 'alice-phone' } })).json
  const integ = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI' })
  const mission = (await s.http('/missions', { method: 'POST', token: box.token, body: { convo_id: 'coord', title: 'Launch', attach: false } })).json.mission
  // Filed two hours ago (the unseen list waits half an hour), tapped by the
  // user, on the mission. A second one answered and closed: a decision.
  const filed = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id, ago: 2 * HOUR })
  s.db.prepare('UPDATE items SET mission_id=? WHERE id=?').run(mission.id, filed.item.id)
  const decided = fileIntegrationItem(s.db, { userId: alice.id, integ, clientDeviceId: phone.device_id, ago: 2 * HOUR })
  s.db.prepare("UPDATE items SET mission_id=?, state='closed', resolution='answered', awaiting=NULL, closed_at=? WHERE id=?")
    .run(mission.id, Date.now() - HOUR, decided.item.id)
  // Event text: the integration's message in its feed, and its item's
  // marker and fallback text in the Coordinator's conversation.
  append(s.db, { userId: alice.id, convoId: integ.feedConvoId, sender: 'integration:CI', type: 'text', payload: { body: `${CANARY} build failed` } })
  const item = s.db.prepare('SELECT * FROM items WHERE id=?').get(filed.item.id)
  const marker = itemMarkerPayload({ item: { ...filed.item, ...item, actions: filed.item.actions }, action: 'created', by: 'agent' })
  append(s.db, { userId: alice.id, convoId: 'coord', sender: 'integration:CI', type: 'item', payload: marker })
  append(s.db, { userId: alice.id, convoId: 'coord', sender: 'integration:CI', type: 'text',
    payload: { body: itemFallbackText(marker, { actor: 'CI', body: item.body }), fallback_for: 'item', item_id: item.id, num: item.num, action: 'created' } })
  const tz = userTimeZone(s.db, alice.id)
  const week = formatWeekKey(weekStartOf(Date.now(), tz), tz)
  return { s, alice, box, phone: phone.token, integ, mission, filed, week }
}

// How to call each flagged route. `:id` and friends come from the world.
const CALLS = {
  'GET /snapshot': () => ({ path: '/snapshot' }),
  'GET /roster': () => ({ path: '/roster' }),
  'GET /search': () => ({ path: `/search?q=${CANARY}` }),
  'GET /search/all': () => ({ path: `/search/all?q=${CANARY}` }),
  'GET /convo/:id/messages': () => ({ path: '/convo/coord/messages' }),
  'GET /items': () => ({ path: '/items' }),
  'POST /items': () => ({ method: 'POST', path: '/items', body: { kind: 'question', title: 'Which?', convo_id: 'coord' } }),
  'GET /items/:id': (w) => ({ path: `/items/${w.filed.item.id}` }),
  'PATCH /items/:id': (w) => ({ method: 'PATCH', path: `/items/${w.filed.item.id}`, body: { awaiting: 'user' } }),
  'POST /items/:id/comments': (w) => ({ method: 'POST', path: `/items/${w.filed.item.id}/comments`, body: { body: 'on it' } }),
  'PATCH /items/:id/comments/:commentId': (w) => ({ method: 'PATCH', path: `/items/${w.filed.item.id}/comments/${w.filed.comment.id}`, body: { blob_ref: 'x', transcript: 'x' } }),
  'POST /items/:id/rank': (w) => ({ method: 'POST', path: `/items/${w.filed.item.id}/rank`, body: { position: 'top' } }),
  'POST /items/:id/handover': (w) => ({ method: 'POST', path: `/items/${w.filed.item.id}/handover`, body: {} }),
  'POST /items/:id/close': (w) => ({ method: 'POST', path: `/items/${w.filed.item.id}/close`, body: { resolution: 'done' } }),
  'POST /items/:id/reopen': (w) => ({ method: 'POST', path: `/items/${w.filed.item.id}/reopen`, body: {} }),
  'GET /missions/:id': (w) => ({ path: `/missions/${w.mission.id}` }),
  'PATCH /missions/:id': (w) => ({ method: 'PATCH', path: `/missions/${w.mission.id}`, body: { status: 'on track' } }),
  'POST /missions/:id/close': (w) => ({ method: 'POST', path: `/missions/${w.mission.id}/close`, body: { summary: 'done', convo_id: 'coord' } }),
  'GET /projects': () => ({ path: '/projects' }),
  'GET /projects/:id': (w) => ({ path: `/projects/${w.mission.project_id}` }),
  'GET /projects/:id/feed': (w) => ({ path: `/projects/${w.mission.project_id}/feed?kind=decisions` }),
  'GET /timeline/weeks': () => ({ path: '/timeline/weeks' }),
  'GET /timeline/weeks/:week': (w, agent) => ({ path: `/timeline/weeks/${w.week}${agent ? '?raw=1' : ''}` }),
  'GET /timeline/weeks/:week/projects': (w) => ({ path: `/timeline/weeks/${w.week}/projects` }),
  'GET /timeline/quiet': () => ({ path: '/timeline/quiet' }),
  'GET /timeline/long': () => ({ path: '/timeline/long' }),
  'GET /timeline/finished': () => ({ path: '/timeline/finished' }),
  'GET /timeline/projects': () => ({ path: '/timeline/projects' }),
  'GET /timeline/projects/:id': (w, agent) => ({ path: `/timeline/projects/${w.mission.project_id}${agent ? '?raw=1' : ''}` }),
  'GET /timeline/projects/:id/history': (w) => ({ path: `/timeline/projects/${w.mission.project_id}/history` }),
  'GET /unseen': () => ({ path: '/unseen?convo_id=coord&importance=all' }),
  'GET /lookup': (w) => ({ path: `/lookup?user=alice&num=${w.filed.item.num}` }),
  'GET /u/:user/:num': (w) => ({ path: `/u/alice/${w.filed.item.num}`, headers: { accept: 'application/json' } }),
}

const flagged = ROUTES.filter((r) => r.returnsItemText).map((r) => `${r.method} ${r.path}`)
// Reads first, so they see the world as built; the mission's close while
// its items are open (a 409 that lists them), then the item's close and
// reopen.
const ORDER = (k) => (k.startsWith('GET ') ? 0 : k === 'POST /missions/:id/close' ? 2 : k.includes('/close') ? 3 : k.includes('/reopen') ? 4 : 1)
const swept = flagged.filter((k) => !(k in SKIP)).sort((a, b) => ORDER(a) - ORDER(b))

async function sweep(w, token, { agent }) {
  const out = {}
  for (const key of swept) {
    const c = CALLS[key](w, agent)
    const r = await fetch(w.s.base + c.path, {
      method: c.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, ...(c.body ? { 'content-type': 'application/json' } : {}), ...c.headers },
      body: c.body ? JSON.stringify(c.body) : undefined,
    })
    // The whole body as text: no per-route knowledge of where text sits.
    out[key] = { status: r.status, text: await r.text() }
  }
  return out
}

// Hello replay from the start of the journal, up to a last event in the
// Coordinator's conversation that every reader is sent. An agent's hello
// replaces its stored features (ws.js), so a bridge that frames says so in
// `features` here.
async function helloReplay(w, token, { features } = {}) {
  const { seq } = append(w.s.db, { userId: w.alice.id, convoId: 'coord', sender: 'user:alice', type: 'text', payload: { body: 'end of replay' } })
  const c = await makeWsClient(w.s.base, { token, cursor: 0, hello: features ? { features } : {} })
  try {
    await c.waitFor((f) => f.kind === 'journal' && f.seq === seq, 5000)
    return c.frames
  } finally { c.close() }
}

test('every flagged route has a call or a reasoned skip', () => {
  for (const key of flagged) assert.ok(key in CALLS || key in SKIP, `${key} is flagged returnsItemText: add a call to CALLS (or a reasoned SKIP)`)
  for (const key of [...Object.keys(CALLS), ...Object.keys(SKIP), ...PENDING_B2].filter((k) => !k.startsWith('WS '))) {
    assert.ok(flagged.includes(key), `${key} is not a flagged route in the fixture`)
  }
  assert.ok(Object.keys(SKIP).length <= 3, 'keep the skip list short')
  assert.ok(WS_OPS.some((o) => o.op === 'hello' && o.returnsItemText))
})

for (const framing of [false, true]) {
  test(`an agent ${framing ? 'with' : 'without'} integration_framing finds no canary on any flagged route while the item is feed-owned`, async (t) => {
    const w = await world(t)
    setDeviceFeatures(w.s.db, w.box.deviceId, framing ? ['integration_framing'] : null)
    const res = await sweep(w, w.box.token, { agent: true })
    for (const [key, r] of Object.entries(res)) {
      assert.ok(r.status < 500, `${key}: ${r.status}`)
      const check = () => assert.equal(hasCanary(r.text), false, `${key} (${r.status}) carries the canary to the agent`)
      if (PENDING_B2.has(key)) await t.test(key, { todo: 'pending B2: event text not shaped yet' }, check)
      else check()
    }
    const frames = await helloReplay(w, w.box.token, { features: framing ? ['integration_framing'] : undefined })
    // The replay ran for the bridge this iteration names.
    assert.deepEqual(deviceFeatures(w.s.db, w.box.deviceId) ?? [], framing ? ['integration_framing'] : [])
    await t.test('WS hello replay', { todo: PENDING_B2.has('WS hello') && 'pending B2: event text not shaped yet' }, () => {
      assert.equal(hasCanary(frames), false, 'the hello replay carries the canary to the agent')
    })
  })
}

test('the user\'s app finds the canary on the flagged routes', async (t) => {
  const w = await world(t)
  const res = await sweep(w, w.phone, { agent: false })
  const missing = []
  const stale = []
  for (const [key, r] of Object.entries(res)) {
    assert.ok(r.status < 500, `${key}: ${r.status}`)
    if (key in CLIENT_WITHOUT_TEXT) { if (hasCanary(r.text)) stale.push(key); continue }
    if (!hasCanary(r.text)) missing.push(`${key} (${r.status})`)
  }
  assert.deepEqual(missing, [], 'the app reads the integration\'s text')
  assert.deepEqual(stale, [], 'these carry the text to the app after all: take them out of CLIENT_WITHOUT_TEXT')
  assert.ok(hasCanary(await helloReplay(w, w.phone)), 'the app\'s hello replay carries it')
})
