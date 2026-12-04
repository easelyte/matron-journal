import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation } from '../src/journal.js'

const post = (body) => ({ method: 'POST', body })

test('an ended share shows the grantee nothing of the mission as it is now', async (t) => {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  await createUser(s.db, 'bob', 'pw')
  const aliceBox = createAgent(s.db, alice.id, 'alice-box')
  upsertConversation(s.db, { id: 'work', ownerUserId: alice.id, title: 'Work', agentDeviceId: aliceBox.deviceId })
  const login = async (n) => (await s.http('/login', post({ username: n, password: 'pw', device_name: `${n}-phone` }))).json.token
  const ap = await login('alice'); const bp = await login('bob')
  const A = (p, o = {}) => s.http(p, { token: ap, ...o })
  const B = (p, o = {}) => s.http(p, { token: bp, ...o })
  const X = (p, o = {}) => s.http(p, { token: aliceBox.token, ...o })
  await A('/contacts', post({ user: 'bob' }))
  const theirs = (await B('/contacts')).json.contacts[0]
  await B(`/contacts/${theirs.id}/answer`, post({ decision: 'approve' }))
  const m = (await X('/missions', post({ convo_id: 'work', title: 'One', attach: false }))).json.mission
  const gid = (await X(`/missions/${m.id}/shares`, post({ contact: 'bob', level: 'read', convo_id: 'work' }))).json.grant.id
  assert.equal((await A(`/grants/${gid}/answer`, post({ decision: 'approve' }))).json.grant.state, 'pending')
  assert.equal((await B(`/grants/${gid}/answer`, post({ decision: 'approve' }))).json.grant?.state, 'active')
  assert.equal((await B(`/missions/${m.id}`)).status, 200)
  // While the share is live the grantee's row names the mission.
  assert.equal((await B(`/grants/${gid}`)).json.grant.mission.title, 'One')
  assert.equal((await A(`/grants/${gid}`, { method: 'DELETE' })).json.grant.state, 'revoked')
  assert.equal((await A(`/missions/${m.id}`, { method: 'PATCH', body: { title: 'Renamed later' } })).status, 200)
  assert.equal((await B(`/missions/${m.id}`)).status, 404)
  // Once it has ended, the grantee's history carries nothing of the mission
  // as it is now; the owner's row still does.
  const one = (await B(`/grants/${gid}`)).json.grant
  assert.equal(one.state, 'revoked')
  assert.equal(one.mission, undefined)
  const listed = (await B('/grants?direction=in&state=revoked')).json.grants.find((g) => g.id === gid)
  assert.equal(listed.mission, undefined)
  assert.equal((await A(`/grants/${gid}`)).json.grant.mission.title, 'Renamed later')
})
