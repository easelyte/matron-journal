import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser } from '../src/auth.js'

test('an approved link mints no device once its starter has been revoked', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  await createUser(s.db, 'alice', 'hunter22')
  const login = async (n) => (await s.http('/login', { method: 'POST', body: { username: 'alice', password: 'hunter22', device_name: n } })).json
  const stolen = await login('stolen-laptop')
  const owner = await login('owner-phone')
  const start = await s.http('/link/start', { method: 'POST', token: stolen.token, body: {} })
  const claim = await s.http('/link/claim', { method: 'POST', body: { link_code: start.json.link_code, device_name: 'attacker' } })
  const approve = await s.http('/link/approve', { method: 'POST', token: stolen.token, body: { link_code: start.json.link_code } })
  assert.equal(approve.status, 200)
  const rev = await s.http(`/devices/${stolen.device_id}/revoke`, { method: 'POST', token: owner.token, body: {} })
  assert.equal(rev.status, 200)
  const dead = await s.http('/devices', { token: stolen.token })
  assert.equal(dead.status, 401)
  const poll = await s.http('/link/poll', { method: 'POST', body: { claim_token: claim.json.claim_token } })
  assert.equal(poll.status, 404)
})
