import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { cleanBody, sanitizePeerText } from '../src/peer-text.js'

test('flattens control characters and newlines to single spaces', () => {
  assert.equal(sanitizePeerText('a\nb\r\nc\td\x00e', 100), 'a b c d e')
})
test('collapses runs, trims, caps', () => {
  assert.equal(sanitizePeerText('  a \n\n  b  ', 100), 'a b')
  assert.equal(sanitizePeerText('x'.repeat(10), 4), 'xxxx')
})
test('non-strings coerce, nullish becomes empty', () => {
  assert.equal(sanitizePeerText(null, 10), '')
  assert.equal(sanitizePeerText(undefined, 10), '')
  assert.equal(sanitizePeerText(42, 10), '42')
})

test('sanitizeConsentText strips format characters, bidi overrides included', async () => {
  const { sanitizeConsentText } = await import('../src/peer-text.js')
  assert.equal(sanitizeConsentText('a​b⁠c﻿d', 100), 'abcd')
  assert.equal(sanitizeConsentText('‮evil‬ ok ⁦x⁩', 100), 'evil ok x')
  assert.equal(sanitizeConsentText('​​', 100), '')
  assert.equal(sanitizeConsentText(null, 10), '')
})
test('sanitizeConsentText keeps ZWJ and ZWNJ so joined emoji survive', async () => {
  const { sanitizeConsentText } = await import('../src/peer-text.js')
  assert.equal(sanitizeConsentText('ping \u{1F469}‍\u{1F4BB}', 100), 'ping \u{1F469}‍\u{1F4BB}')
  assert.equal(sanitizeConsentText('a‌b', 100), 'a‌b')
})
test('sanitizePeerText itself is unchanged for format characters', () => {
  assert.equal(sanitizePeerText('a​b', 100), 'a​b')
})

for (const [name, br] of [
  ['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r'], ['NEL', '\u0085'],
  ['vertical tab', '\v'], ['form feed', '\f'], ['line separator', '\u2028'], ['paragraph separator', '\u2029'],
]) {
  test(`cleanBody normalizes ${name} and preserves mention spans`, () => {
    const prefix = '😀' + br
    const mention = { kind: 'agent', ref: 'a', start: prefix.length, len: 6 }
    const result = cleanBody(prefix + '@Agent' + br + 'next', [mention])
    assert.equal(result.body, '😀\n@Agent\nnext')
    assert.deepEqual(result.mentions, [{ ...mention, start: 3 }])
  })
}

// The bridge keeps a byte-identical copy of this file and tests its own copy of the cleaning against it.
test('cleanBody matches the vectors shared with the bridge', async () => {
  const { cleanBody } = await import('../src/peer-text.js')
  const vectors = JSON.parse(fs.readFileSync(new URL('./fixtures/room-text-vectors.json', import.meta.url), 'utf8'))
  for (const v of vectors) {
    const got = cleanBody(v.input.map(([s, n]) => s.repeat(n)).join(''))
    assert.equal(got.limit, v.limit, v.name)
    assert.equal(got.empty, v.empty, v.name)
    if ('clean' in v) assert.equal(got.body, v.clean, v.name)
  }
})

const ENGLAND = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}'

test('sanitizeConsentText keeps the England flag and no other tag characters', async () => {
  const { sanitizeConsentText } = await import('../src/peer-text.js')
  assert.equal(sanitizeConsentText(`go ${ENGLAND}!`, 100), `go ${ENGLAND}!`)
  assert.equal(sanitizeConsentText('\u{1f3f4}\u{e0075}\u{e0073}\u{e007f}a\u{e0061}\u{e0002}', 100), '\u{1f3f4}a')
})

test('a cut inside a flag leaves no hidden tags or half characters', async () => {
  const { cleanBody, sanitizeConsentText } = await import('../src/peer-text.js')
  for (let n = 1; n < ENGLAND.length; n++) {
    assert.equal(sanitizeConsentText('a' + ENGLAND, 1 + n), n < 2 ? 'a' : 'a\u{1f3f4}')
    const marker = '… (cut: too long)'
    const { body } = cleanBody('a'.repeat(16000 - marker.length - n) + ENGLAND + 'b'.repeat(100))
    assert.equal(body, 'a'.repeat(16000 - marker.length - n) + (n < 2 ? '' : '\u{1f3f4}') + marker)
  }
})

test('room and card text drop lone surrogate halves and keep whole emoji', async () => {
  const { cleanBody, sanitizeConsentText } = await import('../src/peer-text.js')
  const text = '\udc00a\ud83d👩\udc00b\ud800'
  assert.equal(cleanBody(text).body, 'a👩b')
  assert.equal(sanitizeConsentText(text, 4), 'a👩b')
  assert.equal(sanitizePeerText(text, 4), 'a👩b')
  assert.equal(cleanBody('\udc00\ud800').empty, true)
})

test('a character cap never leaves half an emoji', async () => {
  const { cleanBody, sanitizeConsentText, MESSAGE_BODY_MAX } = await import('../src/peer-text.js')
  assert.equal(sanitizeConsentText('a👩b', 2), 'a')
  assert.equal(sanitizePeerText('a👩b', 2), 'a')
  const marker = '… (cut: too long)'
  const prefix = 'a'.repeat(MESSAGE_BODY_MAX - marker.length - 1)
  assert.equal(cleanBody(prefix + '👩' + 'b'.repeat(marker.length)).body, prefix + marker)
})

test('variation selectors and Hangul fillers count as empty only by themselves', async () => {
  const { cleanBody, sanitizeConsentText } = await import('../src/peer-text.js')
  const invisible = '\ufe00\ufe0f\u115f\u1160\u3164\uffa0'
  for (const ch of invisible) {
    const body = ` \u200d${ch}\t`
    assert.equal(cleanBody(body).empty, true)
    assert.equal(sanitizeConsentText(body, 100), '')
  }
  const body = `❤️${invisible}x`
  assert.equal(cleanBody(body).empty, false)
  assert.equal(cleanBody(body).body, body)
  assert.equal(sanitizeConsentText(body, 100), body)
})
