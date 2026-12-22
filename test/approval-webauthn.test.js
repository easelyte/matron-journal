import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { verifyAssertion, signCountVerdict, validWebauthnShape, challengeOf } from '../src/approval-webauthn.js'
import { parseStatement, verifySignature } from '../src/approvals.js'
import { verifyApproval } from '../tools/approval-verify.mjs'

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/approval-vectors.json', import.meta.url), 'utf8'))
const pk = fx.passkey

function storedKey(name) {
  const k = pk.keys[name]
  const raw = Buffer.from(k.public_key, 'base64url')
  const publicKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' })
  return { publicKey, rpId: k.rp_id, origin: k.origin, backupEligible: k.backup_eligible }
}

test('every passkey vector gets the answer it names', () => {
  for (const [name, v] of Object.entries(pk.assertions)) {
    assert.ok(parseStatement(v.statement), `${name}: statement is canonical`)
    const r = verifyAssertion(storedKey(v.key), v.statement, v.signature, v.webauthn)
    if (v.expect.ok) {
      assert.deepEqual(r, { ok: true, signCount: v.expect.sign_count, backedUp: v.expect.backed_up }, name)
      assert.equal(signCountVerdict(v.stored_sign_count, r.signCount), v.expect.counter, name)
    } else {
      assert.deepEqual(r, { ok: false, detail: v.expect.detail }, name)
    }
  }
})

test('the vectors cover what must exist before a passkey can sign', () => {
  const details = new Set(Object.values(pk.assertions).filter((v) => !v.expect.ok).map((v) => v.expect.detail))
  for (const d of ['challenge', 'flags', 'type', 'rp_id', 'origin', 'cross_origin', 'backup_eligible', 'signature']) assert.ok(details.has(d), d)
  for (const name of ['cross_origin_true', 'cross_origin_null', 'cross_origin_string', 'top_origin_present']) assert.equal(pk.assertions[name].expect.detail, 'cross_origin', name)
  const counters = new Set(Object.values(pk.assertions).filter((v) => v.expect.ok).map((v) => v.expect.counter))
  assert.deepEqual([...counters].sort(), ['advanced', 'none', 'regressed'])
  for (const name of ['item_tap', 'item_tap_reply', 'attach_key', 'revoke_key', 'cross_origin_false', 'backed_up_later', 'counter_none']) assert.equal(pk.assertions[name].expect.ok, true, name)
})

test('a passkey signature never verifies as a signature over the statement', () => {
  // What a verifier that predates passkeys would do with one.
  for (const [name, v] of Object.entries(pk.assertions)) {
    if (name === 'signature_over_statement') continue
    assert.equal(verifySignature(pk.keys[v.key].public_key, v.statement, v.signature), false, name)
  }
  const old = pk.old_verifier
  // A box's gate refuses anything but exactly {statement, signature}; the
  // gate lives in the bridge, whose own test runs this vector through it.
  assert.equal(old.expect_gate, 'bad_statement')
  assert.deepEqual(Object.keys(old.approval).sort(), ['signature', 'statement', 'webauthn'])
  // The reference verifier ignores the extra member and fails the signature.
  const expectTap = { journal: 'journal.example', user: 'alice', type: 'item_tap', subject: { box: 'box-a' }, item_num: 7, action: 'Approve', reply_to: null }
  const keys = { keys: [{ key_id: fx.key_id, public_key: fx.public_key, name: 'test' }] }
  const at = { now: JSON.parse(old.approval.statement).signed_at + 1000, maxAgeMs: 60000 }
  assert.deepEqual(verifyApproval(old.approval, { keys, expect: expectTap, ...at }), { ok: false, reason: old.expect_verifier })
  assert.equal(old.expect_verifier, 'signature')
  // The verifier is sound on the same statement signed as an app signs it.
  assert.equal(verifyApproval(fx.statements.item_tap, { keys, expect: expectTap, ...at }).ok, true)
  assert.equal(verifySignature(fx.public_key, old.approval.statement, old.approval.signature), false)
  assert.equal(verifyAssertion(storedKey('device_bound'), old.approval.statement, old.approval.signature, old.approval.webauthn).ok, true)
})

test('validWebauthnShape takes exactly the two base64url members', () => {
  const w = pk.assertions.item_tap.webauthn
  assert.equal(validWebauthnShape(w), true)
  for (const bad of [null, [], 'x', {}, { authenticator_data: w.authenticator_data }, { ...w, extra: 1 }, { ...w, client_data_json: '' },
    { ...w, client_data_json: `${w.client_data_json}=` }, { ...w, authenticator_data: 5 }, { ...w, authenticator_data: 'a+b/' }]) {
    assert.equal(validWebauthnShape(bad), false, JSON.stringify(bad))
  }
})

test('verifyAssertion refuses malformed input as shape, without throwing', () => {
  const key = storedKey('device_bound')
  const v = pk.assertions.item_tap
  assert.deepEqual(verifyAssertion(key, v.statement, v.signature, { ...v.webauthn, extra: 'x' }), { ok: false, detail: 'shape' })
  assert.deepEqual(verifyAssertion(key, v.statement, 'not base64url!', v.webauthn), { ok: false, detail: 'shape' })
  assert.deepEqual(verifyAssertion(key, 5, v.signature, v.webauthn), { ok: false, detail: 'shape' })
  const short = Buffer.from(v.webauthn.authenticator_data, 'base64url').subarray(0, 36).toString('base64url')
  assert.deepEqual(verifyAssertion(key, v.statement, v.signature, { ...v.webauthn, authenticator_data: short }), { ok: false, detail: 'shape' })
  const notJson = Buffer.from('not json').toString('base64url')
  assert.deepEqual(verifyAssertion(key, v.statement, v.signature, { ...v.webauthn, client_data_json: notJson }), { ok: false, detail: 'client_data' })
  const arr = Buffer.from('[]').toString('base64url')
  assert.deepEqual(verifyAssertion(key, v.statement, v.signature, { ...v.webauthn, client_data_json: arr }), { ok: false, detail: 'client_data' })
})

test('a backed-up flag on a credential that cannot be backed up is refused', () => {
  const key = storedKey('device_bound')
  const v = pk.assertions.item_tap
  const authData = Buffer.from(v.webauthn.authenticator_data, 'base64url')
  authData[32] |= 0x10
  const r = verifyAssertion(key, v.statement, v.signature, { ...v.webauthn, authenticator_data: authData.toString('base64url') })
  assert.deepEqual(r, { ok: false, detail: 'backup_eligible' })
})

test('challengeOf is the hash of the statement string', () => {
  const s = pk.assertions.item_tap.statement
  assert.equal(challengeOf(s), crypto.createHash('sha256').update(s, 'utf8').digest('base64url'))
  assert.equal(JSON.parse(Buffer.from(pk.assertions.item_tap.webauthn.client_data_json, 'base64url')).challenge, challengeOf(s))
})

test('signCountVerdict', () => {
  assert.equal(signCountVerdict(0, 0), 'none')
  assert.equal(signCountVerdict(0, 1), 'advanced')
  assert.equal(signCountVerdict(7, 8), 'advanced')
  assert.equal(signCountVerdict(7, 7), 'regressed')
  assert.equal(signCountVerdict(7, 0), 'regressed')
})
