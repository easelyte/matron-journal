import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { openDb } from '../src/db.js'
import { world, post, grantOf, incoming, notices } from './federation-world.js'

// An offer sent again, or withdrawn and made anew, while the grantee's
// answer to the first is on its way: whichever arrives first, both journals
// end in the same state, and an accepted copy follows the mission.

// Two journals whose ops can be held back: `hold(w.a, 'grant.offer')` keeps
// that journal's queued ops from going out until `release()`.
async function heldWorld(t) {
  const w = await world(t)
  for (const { db } of [w.a, w.b]) {
    db.exec(`CREATE TABLE held(op TEXT);
      CREATE TRIGGER held_new AFTER INSERT ON fed_outbox WHEN NEW.op IN (SELECT op FROM held)
        BEGIN UPDATE fed_outbox SET next_at=9e15 WHERE seq=NEW.seq; END;
      CREATE TRIGGER held_due AFTER UPDATE OF next_at ON fed_outbox WHEN NEW.op IN (SELECT op FROM held) AND NEW.next_at < 9e15
        BEGIN UPDATE fed_outbox SET next_at=9e15 WHERE seq=NEW.seq; END`)
  }
  const due = (s) => s.db.prepare("UPDATE fed_outbox SET next_at=0 WHERE state='queued'").run()
  return Object.assign(w, {
    hold: (s, ...ops) => { for (const op of ops) s.db.prepare('INSERT INTO held VALUES(?)').run(op) },
    release: () => { for (const { db } of [w.a, w.b]) db.prepare('DELETE FROM held').run() },
    // One journal's queue goes out, the other's waits.
    only: async (s) => { due(s); await s.federationOutbox.tick() },
    async settleAll() { for (let i = 0; i < 3; i++) { due(w.a); due(w.b); await w.settle() } },
  })
}

const share = async (w, level = 'read') => {
  // Two sendings never share a millisecond.
  await new Promise((r) => setTimeout(r, 3))
  const r = await w.phones.alice(`/missions/${w.mission.id}/shares`, post({ contact: 'bob@b.example', level }))
  assert.equal(r.status, 201, JSON.stringify(r.json))
  return r.json.grant.id
}
const answer = async (w, decision = 'approve') => {
  const r = await w.phones.bob(`/grants/${incoming(w.b)[0].id}/answer`, post({ decision }))
  assert.equal(r.status, 200, JSON.stringify(r.json))
}
const openCards = (w) => w.b.db.prepare("SELECT id FROM items WHERE user_id=? AND consent='share' AND state='open'").all(w.users.bob.id)
const copies = async (w) => (await w.phones.bob('/missions?scope=shared')).json.missions
const states = (w, id) => [grantOf(w.a, id).state, grantOf(w.a, id).level, incoming(w.b)[0].state, incoming(w.b)[0].level]

// The share stands on both sides, and the copy follows what alice writes.
async function follows(w, id, level = 'read') {
  assert.deepEqual(states(w, id), ['active', level, 'active', level])
  assert.deepEqual(openCards(w), [])
  await w.aliceBox(`/missions/${w.mission.id}`, { method: 'PATCH', body: { status: 'Beds dug', convo_id: 'work' } })
  await w.settleAll()
  assert.deepEqual((await copies(w)).map((m) => m.status), ['Beds dug'], 'the copy follows')
  assert.equal(incoming(w.b)[0].offer_sent, grantOf(w.a, id).sent_at, 'both journals hold the same stamp')
}

test('offered again before the answer: the accept names the later sending', async (t) => {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  await share(w)
  await w.settle()
  await answer(w)
  await w.settleAll()
  await follows(w, id)
})

for (const first of ['offer', 'accept']) {
  test(`offered again while the accept is on its way, the ${first} arriving first`, async (t) => {
    const w = await heldWorld(t)
    const id = await share(w)
    await w.settle()
    w.hold(w.a, 'grant.offer')
    w.hold(w.b, 'grant.answer')
    await answer(w)
    await share(w)
    await w.settle()
    assert.deepEqual(states(w, id), ['pending', 'read', 'active', 'read'])
    w.release()
    if (first === 'offer') {
      await w.only(w.a)
      assert.equal(incoming(w.b)[0].offer_sent, grantOf(w.a, id).sent_at)
      await w.only(w.b)
    } else await w.only(w.b)
    await w.settleAll()
    await follows(w, id)
    assert.deepEqual(w.a.db.prepare("SELECT state FROM fed_outbox WHERE op='grant.offer' ORDER BY seq").all().map((r) => r.state), ['sent', 'sent'])
  })
}

test('the accept sends a waiting later offer at once, and the copy with it', async (t) => {
  const w = await heldWorld(t)
  await share(w)
  await w.settle()
  w.hold(w.a, 'grant.offer')
  w.hold(w.b, 'grant.answer')
  await answer(w)
  await share(w)
  w.release()
  await w.only(w.b)
  // Nothing here moves alice's next retry: the accept does.
  await w.settle()
  assert.equal((await copies(w)).length, 1)
})

test('offered again after the accept arrived changes nothing', async (t) => {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  await answer(w)
  await w.settleAll()
  const again = await w.phones.alice(`/missions/${w.mission.id}/shares`, post({ contact: 'bob@b.example', level: 'read' }))
  assert.deepEqual([again.status, again.json.existing], [200, true])
  await follows(w, id)
})

for (const first of ['offer', 'accept']) {
  for (const [how, from, to] of [['at a higher level', 'read', 'contribute'], ['at a lower level', 'contribute', 'read'], ['after a withdrawal', 'read', 'read']]) {
    test(`offered again ${how} while the accept is on its way, the ${first === 'offer' ? 'withdrawal' : 'accept'} arriving first`, async (t) => {
      const w = await heldWorld(t)
      const id = await share(w, from)
      await w.settle()
      w.hold(w.a, 'grant.offer', 'grant.revoke')
      w.hold(w.b, 'grant.answer')
      await answer(w)
      if (from === to) assert.equal((await w.phones.alice(`/grants/${id}`, { method: 'DELETE' })).status, 200)
      await share(w, to)
      await w.settle()
      w.release()
      await w.only(first === 'offer' ? w.a : w.b)
      await w.settleAll()
      // bob said yes to another offer: he is asked about this one.
      assert.deepEqual(states(w, id), ['pending', to, 'pending', to])
      assert.equal(openCards(w).length, 1)
      assert.deepEqual(await copies(w), [])
      await answer(w)
      await w.settleAll()
      await follows(w, id, to)
    })
  }
}

test('offered again at another level before the answer: one card, at the level now offered', async (t) => {
  const w = await heldWorld(t)
  const id = await share(w, 'read')
  await w.settle()
  await share(w, 'contribute')
  await w.settleAll()
  assert.deepEqual(states(w, id), ['pending', 'contribute', 'pending', 'contribute'])
  assert.equal(openCards(w).length, 1)
  await answer(w)
  await w.settleAll()
  await follows(w, id, 'contribute')
})

test('bob leaves before the later sending reaches him: no card stays behind', async (t) => {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  w.hold(w.a, 'grant.offer')
  w.hold(w.b, 'grant.answer', 'grant.revoke')
  await answer(w)
  await share(w)
  await w.settle()
  // The accept arrives, then bob leaves, and the offer reopens his card
  // before alice hears that he left.
  w.release()
  w.hold(w.a, 'grant.offer')
  w.hold(w.b, 'grant.revoke')
  await w.only(w.b)
  assert.equal((await w.phones.bob(`/grants/${incoming(w.b)[0].id}`, { method: 'DELETE' })).status, 200)
  w.release()
  w.hold(w.b, 'grant.revoke')
  await w.only(w.a)
  assert.equal(incoming(w.b)[0].state, 'pending')
  w.release()
  await w.settleAll()
  assert.deepEqual([grantOf(w.a, id).state, incoming(w.b)[0].state], ['revoked', 'revoked'])
  assert.deepEqual(openCards(w), [])
})

test('an owner journal that never delivers the later sending: the copy still follows', async (t) => {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  w.hold(w.a, 'grant.offer')
  w.hold(w.b, 'grant.answer')
  await answer(w)
  await share(w)
  await w.settle()
  // As an older journal does: the accept arrives and it drops the offer.
  w.release()
  w.hold(w.a, 'grant.offer')
  await w.only(w.b)
  w.a.db.prepare("UPDATE fed_outbox SET state='cancelled' WHERE op='grant.offer' AND state='queued'").run()
  w.release()
  await w.settleAll()
  assert.ok(incoming(w.b)[0].offer_sent < grantOf(w.a, id).sent_at)
  await w.aliceBox('/milestones', post({ convo_id: 'work', kind: 'progress', title: 'Seeds in' }))
  await w.settleAll()
  assert.equal((await copies(w))[0].milestones, 1)
  await follows(w, id)
})

test('a later sending that cannot be delivered once the share stands is told to the owner', async (t) => {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  w.hold(w.a, 'grant.offer')
  w.hold(w.b, 'grant.answer')
  await answer(w)
  await share(w)
  await w.settle()
  w.release()
  w.hold(w.a, 'grant.offer')
  await w.only(w.b)
  w.a.db.prepare("UPDATE fed_outbox SET expires_at=1 WHERE op='grant.offer' AND state='queued'").run()
  w.release()
  await w.only(w.a)
  assert.equal(grantOf(w.a, id).state, 'active')
  assert.equal(notices(w.a, w.users.alice.id).filter((n) => /^Couldn't update .*bob@b\.example/.test(n.title)).length, 1)
})

test('a clock set back still gives a later stamp', async (t) => {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  await answer(w, 'decline')
  await w.settle()
  const ahead = Date.now() + 60_000
  w.a.db.prepare('UPDATE grants SET sent_at=? WHERE id=?').run(ahead, id)
  w.b.db.prepare('UPDATE fed_grants_in SET offer_sent=?').run(ahead)
  await share(w)
  await w.settle()
  assert.equal(incoming(w.b)[0].state, 'pending')
  await answer(w)
  await w.settleAll()
  await follows(w, id)
})

// alice's agent asks to share, and she approves.
async function agentShare(w, level) {
  const r = await w.aliceBox(`/missions/${w.mission.id}/shares`, post({ contact: 'bob@b.example', level, convo_id: 'work' }))
  assert.equal(r.status, 202, JSON.stringify(r.json))
  assert.equal(r.json.grant.state, 'awaiting_owner')
  assert.equal(grantOf(w.a, r.json.grant.id).sent_at, null)
  const ok = await w.phones.alice(`/grants/${r.json.grant.id}/answer`, post({ decision: 'approve' }))
  assert.equal(ok.status, 200, JSON.stringify(ok.json))
}
// As if alice's clock ran an hour ahead at the last sending, and was then set right.
function clockWasAhead(w, id) {
  const ahead = Date.now() + 3600_000
  w.a.db.prepare('UPDATE grants SET sent_at=?, first_sent_at=? WHERE id=?').run(ahead, ahead, id)
  w.b.db.prepare('UPDATE fed_grants_in SET offer_sent=?').run(ahead)
  return ahead
}

test("a clock set back, then an agent's ask approved: a later stamp, and a card", async (t) => {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  await answer(w, 'decline')
  await w.settle()
  const ahead = clockWasAhead(w, id)
  await agentShare(w, 'read')
  assert.ok(grantOf(w.a, id).sent_at > ahead)
  await w.settleAll()
  assert.deepEqual(states(w, id), ['pending', 'read', 'pending', 'read'])
  assert.equal(openCards(w).length, 1)
  await answer(w)
  await w.settleAll()
  await follows(w, id)
})

test("a clock set back, then an agent's ask approved: the accept of the withdrawn offer does not count", async (t) => {
  const w = await heldWorld(t)
  const id = await share(w, 'contribute')
  await w.settle()
  clockWasAhead(w, id)
  w.hold(w.a, 'grant.offer', 'grant.revoke')
  w.hold(w.b, 'grant.answer')
  await answer(w)
  assert.equal((await w.phones.alice(`/grants/${id}`, { method: 'DELETE' })).status, 200)
  await agentShare(w, 'read')
  w.release()
  await w.only(w.b)
  assert.equal(grantOf(w.a, id).state, 'pending')
  await w.settleAll()
  assert.deepEqual(states(w, id), ['pending', 'read', 'pending', 'read'])
  await answer(w)
  await w.settleAll()
  await follows(w, id)
})

const snapshots = (w) => w.a.db.prepare("SELECT state FROM fed_outbox WHERE op='mission.snapshot' ORDER BY seq").all().map((r) => r.state)
const answers = (w) => w.b.db.prepare("SELECT seq FROM fed_outbox WHERE op='grant.answer' ORDER BY seq").all().map((r) => r.seq)
// Puts bob's answer `seq` on the wire (again), whatever became of his row.
async function deliver(w, seq, id = null) {
  const { state } = incoming(w.b)[0]
  w.b.db.prepare("UPDATE fed_grants_in SET state='active'").run()
  w.b.db.prepare("UPDATE fed_outbox SET state='queued', next_at=0, id=COALESCE(?, id) WHERE seq=?").run(id, seq)
  await w.b.federationOutbox.tick()
  w.b.db.prepare('UPDATE fed_grants_in SET state=?').run(state)
  assert.equal(w.b.db.prepare('SELECT state FROM fed_outbox WHERE seq=?').get(seq).state, 'sent')
}

// Bob accepts, alice offers again, bob leaves, and only then does the first
// accept land: alice's side is active, bob has a new card.
async function acceptAfterLeave(t) {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  w.hold(w.a, 'grant.offer')
  w.hold(w.b, 'grant.answer')
  await answer(w)
  await share(w)
  assert.equal((await w.phones.bob(`/grants/${incoming(w.b)[0].id}`, { method: 'DELETE' })).status, 200)
  await w.only(w.b)
  // The leave names the first sending: stale. Then the first accept lands.
  assert.equal(grantOf(w.a, id).state, 'pending')
  w.release()
  w.hold(w.a, 'grant.offer')
  await deliver(w, answers(w)[0])
  assert.equal(grantOf(w.a, id).state, 'active')
  w.release()
  await w.settleAll()
  assert.deepEqual(states(w, id), ['active', 'read', 'pending', 'read'])
  assert.equal(openCards(w).length, 1)
  return { w, id }
}

test('an accept that lands after bob left: accepting the later sending brings the copy', async (t) => {
  const { w, id } = await acceptAfterLeave(t)
  await answer(w)
  await w.settleAll()
  assert.equal((await copies(w)).length, 1, 'the copy is there')
  await follows(w, id)
  assert.equal(snapshots(w).filter((s) => s === 'sent').length, 1)
})

for (const by of ['alice', "alice's agent"]) {
  test(`the same while a raise asked by ${by} waits: the copy comes, and the raise still waits`, async (t) => {
    const { w, id } = await acceptAfterLeave(t)
    const ask = { contact: 'bob@b.example', level: 'contribute' }
    const path = `/missions/${w.mission.id}/shares`
    const r = by === 'alice' ? await w.phones.alice(path, post(ask)) : await w.aliceBox(path, post({ ...ask, convo_id: 'work' }))
    const waits = by === 'alice' ? 'pending' : 'awaiting_owner'
    assert.equal(r.json.grant.pending_state, waits, JSON.stringify(r.json))
    await w.settleAll()
    await answer(w)
    await w.settleAll()
    await follows(w, id)
    // His yes to the share leaves alice's raise as it was.
    assert.deepEqual([grantOf(w.a, id).pending_state, grantOf(w.a, id).pending_level], [waits, 'contribute'])
    if (by === 'alice') return
    // She approves: bob, who has the share, is asked about the raise.
    assert.equal((await w.phones.alice(`/grants/${id}/answer`, post({ decision: 'approve' }))).status, 200)
    await w.settleAll()
    assert.equal(openCards(w).length, 1)
    await answer(w)
    await w.settleAll()
    assert.deepEqual(states(w, id), ['active', 'contribute', 'active', 'contribute'])
  })
}

test('an accept delivered twice sends one copy; repeats under new ids never pile up', async (t) => {
  const w = await heldWorld(t)
  const id = await share(w)
  await w.settle()
  await answer(w)
  await w.settleAll()
  assert.deepEqual(snapshots(w), ['sent'])
  const [seq] = answers(w)
  for (let i = 0; i < 3; i++) await deliver(w, seq)
  await w.settleAll()
  assert.deepEqual(snapshots(w), ['sent'])
  w.hold(w.a, 'mission.snapshot')
  const old = w.b.db.prepare('SELECT id FROM fed_outbox WHERE seq=?').get(seq).id
  const ids = [...'01234'].filter((c) => !old.endsWith(c)).slice(0, 4).map((c) => old.slice(0, -1) + c)
  for (const other of ids.slice(0, 3)) await deliver(w, seq, other)
  assert.equal(snapshots(w).filter((s) => s === 'queued').length, 1)
  w.release()
  await w.settleAll()
  assert.deepEqual(snapshots(w), ['sent', 'cancelled', 'cancelled', 'sent'])
  // One naming an earlier sending is not a second yes.
  w.a.db.prepare('UPDATE grants SET sent_at=sent_at+1 WHERE id=?').run(id)
  await deliver(w, seq, ids[3])
  await w.settleAll()
  assert.equal(snapshots(w).length, 4)
})

test('two processes opening an older database at once: the one that comes second to first_sent_at still opens it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-upgrade-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'journal.db')
  const old = openDb(file)
  old.exec('ALTER TABLE grants DROP COLUMN first_sent_at')
  old.close()
  // The other process adds the column just after this one first read the
  // table's columns.
  const { prepare } = Database.prototype
  t.after(() => { Database.prototype.prepare = prepare })
  Database.prototype.prepare = function (sql, ...rest) {
    const stmt = prepare.call(this, sql, ...rest)
    if (sql !== 'PRAGMA table_info(grants)') return stmt
    Database.prototype.prepare = prepare
    const cols = stmt.all()
    assert.ok(!cols.some((c) => c.name === 'first_sent_at'))
    const other = new Database(file)
    other.exec('ALTER TABLE grants ADD COLUMN first_sent_at INTEGER')
    other.close()
    return { all: () => cols }
  }
  const db = openDb(file)
  t.after(() => db.close())
  assert.equal(Database.prototype.prepare, prepare, 'the other process came in between')
  assert.equal(db.prepare('PRAGMA table_info(grants)').all().filter((c) => c.name === 'first_sent_at').length, 1)
})
