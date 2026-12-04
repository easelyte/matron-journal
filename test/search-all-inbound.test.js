import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { createSource } from '../src/inbound.js'

test('an agent\'s /search/all leaves inbound-source conversations out, as /search does', async (t) => {
  const s = await startTestServer({ unseenNudge: false })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const { source, key } = createSource(s.db, alice.id, 'Scout')
  const r = await fetch(s.base + '/inbound/reports', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ body: 'Three posts about gardening.' }) })
  assert.equal(r.status, 201)
  const viaSearch = await s.http('/search?q=gardening&mode=chats', { token: box.token })
  assert.deepEqual(viaSearch.json.chats, [])
  const all = await s.http('/search/all?q=gardening', { token: box.token })
  assert.equal((all.json.chats || []).some((c) => c.convo_id === source.convo_id), false, 'agent /search/all returned the inbound conversation')
})
