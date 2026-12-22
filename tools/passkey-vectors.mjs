#!/usr/bin/env node
// Writes the passkey section of test/fixtures/approval-vectors.json: WebAuthn
// assertions over the fixture's statements, made with its throwaway test key,
// one for each thing a verifier must accept or refuse. Run it only to add a
// vector: ECDSA signatures differ on every run, so it rewrites every passkey
// vector, and the fixture's copies in other repositories must then be
// replaced with the new file, byte for byte.
//
//   node tools/passkey-vectors.mjs
import crypto from 'node:crypto'
import fs from 'node:fs'
import { canonicalize } from '../src/federation-jcs.js'

const file = new URL('../test/fixtures/approval-vectors.json', import.meta.url)
const fx = JSON.parse(fs.readFileSync(file, 'utf8'))
const privateKey = crypto.createPrivateKey(fx.private_key_pem)
const sha256 = (d) => crypto.createHash('sha256').update(d).digest()

const RP_ID = 'chat.example'
const ORIGIN = 'https://chat.example'
const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10

function assertion(statement, { rpId = RP_ID, flags = UP | UV, signCount = 0, clientData = {}, challenge } = {}) {
  const counter = Buffer.alloc(4); counter.writeUInt32BE(signCount)
  const authData = Buffer.concat([sha256(Buffer.from(rpId, 'utf8')), Buffer.from([flags]), counter])
  // Key order as browsers write it; `crossOrigin: false` is what Chrome adds.
  const cd = { type: 'webauthn.get', challenge: challenge ?? sha256(Buffer.from(statement, 'utf8')).toString('base64url'), origin: ORIGIN, crossOrigin: false, ...clientData }
  for (const k of Object.keys(cd)) if (cd[k] === undefined) delete cd[k]
  const clientDataJson = Buffer.from(JSON.stringify(cd), 'utf8')
  const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJson)]), privateKey).toString('base64url')
  return { statement, signature, webauthn: { authenticator_data: authData.toString('base64url'), client_data_json: clientDataJson.toString('base64url') } }
}

const tap = fx.statements.item_tap.statement
const reply = fx.statements.item_tap_reply.statement
const account = (subject) => canonicalize({ v: 1, type: 'account', journal: 'journal.example', user: 'alice', key_id: fx.key_id, nonce: JSON.parse(tap).nonce, signed_at: 1790000000000, subject })

const good = (note, a, { key = 'device_bound', stored = 0, signCount = 0, backedUp = false, counter = 'none' } = {}) =>
  ({ note, key, stored_sign_count: stored, ...a, expect: { ok: true, sign_count: signCount, backed_up: backedUp, counter } })
const bad = (note, detail, a, { key = 'device_bound' } = {}) => ({ note, key, stored_sign_count: 0, ...a, expect: { ok: false, detail } })

fx.passkey = {
  note: 'TEST ONLY. WebAuthn assertions by the throwaway key above, used as a browser passkey. The challenge is base64url of SHA-256 of the statement string; the signature (base64url DER, ES256) is over authenticator_data || SHA-256(client_data_json). Each assertion names the stored key it is checked against and what a verifier must answer.',
  keys: {
    device_bound: { key_id: fx.key_id, public_key: fx.public_key, rp_id: RP_ID, origin: ORIGIN, backup_eligible: false },
    syncable: { key_id: fx.key_id, public_key: fx.public_key, rp_id: RP_ID, origin: ORIGIN, backup_eligible: true },
  },
  assertions: {
    item_tap: good('A tap on an item\'s own button.', assertion(tap)),
    item_tap_reply: good('A tap on a follow-up question\'s button.', assertion(reply)),
    attach_key: good('An account statement a passkey may sign: attaching itself.', assertion(account({ op: 'attach_key', key_id: fx.key_id }))),
    revoke_key: good('An account statement a passkey may sign: removing a passkey.', assertion(account({ op: 'revoke_key', key_id: fx.key_id }))),
    cross_origin_false: good('crossOrigin false is what a browser writes for the page\'s own assertion. It must pass.', assertion(tap, { clientData: { crossOrigin: false } })),
    cross_origin_absent: good('No crossOrigin member at all. It must pass.', assertion(tap, { clientData: { crossOrigin: undefined } })),
    counter_advanced: good('A counter that went up: the new value is stored.', assertion(tap, { signCount: 42 }), { stored: 41, signCount: 42, counter: 'advanced' }),
    counter_none: good('Stored 0 and asserted 0: this authenticator keeps no counter. It must pass and never suspends.', assertion(tap, { signCount: 0 }), { stored: 0, signCount: 0, counter: 'none' }),
    counter_regressed: good('The assertion itself is valid, but the counter fell from a stored non-zero value. The tap is refused, the passkey suspended, and nothing is counted towards a lockdown.', assertion(tap, { signCount: 5 }), { stored: 9, signCount: 5, counter: 'regressed' }),
    counter_unchanged: good('A non-zero counter that did not go up is treated as one that fell.', assertion(tap, { signCount: 9 }), { stored: 9, signCount: 9, counter: 'regressed' }),
    backed_up_later: good('A syncable passkey that was not backed up at enrolment is backed up now (BS set). It passes; the key is recorded as synced.', assertion(tap, { flags: UP | UV | BE | BS }), { key: 'syncable', backedUp: true }),
    syncable_not_backed_up: good('A syncable passkey, not backed up.', assertion(tap, { flags: UP | UV | BE }), { key: 'syncable' }),
    wrong_challenge: bad('The challenge is not the hash of this statement.', 'challenge', assertion(tap, { challenge: sha256(Buffer.from(reply, 'utf8')).toString('base64url') })),
    user_not_present: bad('UP flag missing.', 'flags', assertion(tap, { flags: UV })),
    user_not_verified: bad('UV flag missing.', 'flags', assertion(tap, { flags: UP })),
    wrong_type: bad('clientDataJSON type is webauthn.create.', 'type', assertion(tap, { clientData: { type: 'webauthn.create' } })),
    wrong_rp_id: bad('rpIdHash is of another relying party.', 'rp_id', assertion(tap, { rpId: 'evil.example' })),
    wrong_origin: bad('The assertion was made on another origin.', 'origin', assertion(tap, { clientData: { origin: 'https://evil.example' } })),
    cross_origin_true: bad('crossOrigin true: made inside another site\'s frame.', 'cross_origin', assertion(tap, { clientData: { crossOrigin: true } })),
    cross_origin_null: bad('crossOrigin present and not false: null.', 'cross_origin', assertion(tap, { clientData: { crossOrigin: null } })),
    cross_origin_string: bad('crossOrigin present and not false: the string "false".', 'cross_origin', assertion(tap, { clientData: { crossOrigin: 'false' } })),
    top_origin_present: bad('topOrigin present, whatever its value.', 'cross_origin', assertion(tap, { clientData: { topOrigin: ORIGIN } })),
    backup_eligible_changed: bad('BE set on a key enrolled as not backup eligible.', 'backup_eligible', assertion(tap, { flags: UP | UV | BE })),
    backup_eligible_cleared: bad('BE clear on a key enrolled as backup eligible.', 'backup_eligible', assertion(tap, { flags: UP | UV }), { key: 'syncable' }),
    signature_over_statement: bad('A well-formed assertion whose signature is over the statement bytes, as an app\'s key signs.', 'signature',
      { ...assertion(tap), signature: fx.statements.item_tap.signature }),
  },
  old_verifier: {
    note: 'NEVER FORWARDED. What software that predates passkeys does with a passkey approval. A box\'s approval gate takes only exactly {statement, signature} and refuses this approval, with its webauthn member, as bad_statement. The reference verifier (tools/approval-verify.mjs) ignores the extra member and checks the signature over the statement\'s bytes, which fails: signature. Both read as forged and count towards a box\'s lockdown, so a journal never sends a passkey approval to a box that has not announced that it understands them.',
    approval: assertion(tap),
    expect_gate: 'bad_statement',
    expect_verifier: 'signature',
  },
}

fs.writeFileSync(file, `${JSON.stringify(fx, null, 2)}\n`)
console.log(`wrote ${Object.keys(fx.passkey.assertions).length} passkey assertions`)
