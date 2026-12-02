// The memory proposal card for an update: it leads with what changes, says
// "unchanged" rather than showing a field twice, and shows a body edit as a
// folded line diff (src/line-diff.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { seed } from './search-fixtures.js'
import { upsertMemory } from '../src/memories.js'
import { recordProposal } from '../src/memory-proposals.js'
import { proposalItemFields } from '../src/memory-proposals-http.js'
import { lineDiff, foldDiff } from '../src/line-diff.js'

const ops = (d) => d.ops.map((o) => (o.op === '@' ? `@${o.count}` : `${o.op}${o.text}`))

test('lineDiff: kept, removed and added lines, removals before additions', () => {
  assert.deepEqual(ops(lineDiff('a\nb\nc', 'a\nB\nc')), [' a', '-b', '+B', ' c'])
  assert.deepEqual(ops(lineDiff('a\nb', 'a\nb\nc')), [' a', ' b', '+c'])
  assert.deepEqual(ops(lineDiff('a\nb\nc', 'b')), ['-a', ' b', '-c'])
  assert.deepEqual(ops(lineDiff('', 'x')), ['+x'])
  assert.deepEqual(ops(lineDiff('x', '')), ['-x'])
  assert.deepEqual(ops(lineDiff('same', 'same')), [' same'])
  const d = lineDiff('1\n2\n3\n4', '0\n1\n3\n4\n5')
  assert.deepEqual([d.added, d.removed], [2, 1])
  assert.deepEqual(ops(d), ['+0', ' 1', '-2', ' 3', ' 4', '+5'])
})

test('lineDiff: a middle too big for the table is all removed, then all added', () => {
  const a = Array.from({ length: 600 }, (_, i) => `a${i}`).join('\n')
  const b = Array.from({ length: 600 }, (_, i) => `b${i}`).join('\n')
  const d = lineDiff(a, b)
  assert.deepEqual([d.added, d.removed, d.ops[0].op, d.ops.at(-1).op], [600, 600, '-', '+'])
})

test('foldDiff keeps two lines of context and folds longer unchanged runs', () => {
  const before = Array.from({ length: 12 }, (_, i) => `l${i}`).join('\n')
  const after = before.replace('l6', 'L6')
  const { ops: shown, folded } = foldDiff(lineDiff(before, after).ops, 2)
  assert.equal(folded, true)
  assert.deepEqual(shown.map((o) => (o.op === '@' ? `@${o.count}` : `${o.op}${o.text}`)), ['@4', ' l4', ' l5', '-l6', '+L6', ' l7', ' l8', '@3'])
  // A run of one is shown rather than folded.
  const short = foldDiff(lineDiff('a\nb\nc\nd', 'a\nb\nc\nD').ops, 2)
  assert.deepEqual([short.folded, short.ops.length], [false, 5])
})

const BODY = ['**Why:** one', 'two', 'three', '', '**How to apply:** four', 'five', 'six', 'seven'].join('\n')

function card(memory, fields) {
  const db = seed()
  upsertMemory(db, { userId: 1, name: 'rule', description: 'The rule.', body: BODY, type: 'feedback', scope: 'global', by: 'user', now: 1000, ...memory })
  const { proposal } = recordProposal(db, { userId: 1, name: 'rule', action: 'save', fields: { description: 'The rule.', body: BODY, ...fields }, fromDeviceId: 1, fromConvoId: 'c1' })
  return proposalItemFields(db, proposal).body
}

test('a scope-only change leads with that one line and shows no body twice', () => {
  const body = card({}, { scope: 'repo:desk' })
  assert.match(body, /\*\*Only the scope changes:\*\* global → repo:desk\./)
  assert.match(body, /\*\*Description \(unchanged\):\*\*/)
  assert.match(body, /\*\*Body:\*\* unchanged\./)
  assert.doesNotMatch(body, /Proposed body|Current description|```diff/)
  assert.ok(body.indexOf('Only the scope') < body.indexOf('- **Name:**'), 'the summary comes first')
})

test('a body edit shows a folded diff, then the whole proposed body', () => {
  const body = card({}, { scope: 'repo:desk', body: `${BODY}\n\n**Scope:** repo:desk.` })
  assert.match(body, /\*\*What changes:\*\* the scope \(global → repo:desk\) and the body\./)
  assert.match(body, /\*\*Body changes\*\* \(2 lines added, 0 removed\):/)
  assert.ok(body.includes('```diff\n@@ 6 unchanged lines @@\n  six\n  seven\n+ \n+ **Scope:** repo:desk.\n```'), body)
  assert.match(body, /\*\*The whole proposed body:\*\*\n\n```\n\*\*Why:\*\* one/)
})

test('a short body edit shows the whole diff and no second copy', () => {
  const body = card({ body: 'a\nb' }, { body: 'a\nc' })
  assert.ok(body.includes('```diff\n  a\n- b\n+ c\n```'), body)
  assert.doesNotMatch(body, /The whole proposed body/)
  assert.match(body, /\*\*What changes:\*\* the body\./)
})

test('a changed description shows both; a body added to an empty one is shown whole', () => {
  const body = card({ body: '' }, { description: 'The new rule.', body: 'Why: x' })
  assert.match(body, /\*\*Proposed description:\*\*\n\n```\nThe new rule\.\n```\n\n\*\*Current description:\*\*\n\n```\nThe rule\.\n```/)
  assert.match(body, /\*\*Proposed body\*\* \(the memory has none now\):\n\n```\nWhy: x\n```/)
})

test('a body that differs only in line endings says so instead of an empty diff', () => {
  const body = card({ body: 'a\nb' }, { body: 'a\r\nb' })
  assert.match(body, /\*\*What changes:\*\* the body's line endings or control characters\./)
  assert.match(body, /\*\*Body:\*\* the text reads the same; only line endings or invisible control characters change\./)
  assert.doesNotMatch(body, /```diff/)
})

test('trailing spaces stay on a diff line', () => {
  assert.ok(card({ body: 'a\nb' }, { body: 'a\nb  ' }).includes('```diff\n  a\n- b\n+ b  \n```'))
})

test('a proposal that matches the memory says nothing changes', () => {
  assert.match(card({}, {}), /\*\*Nothing changes:\*\* this matches the memory as it stands\./)
})

test('the diff block cannot be closed early by the agent\'s text', () => {
  const body = card({ body: 'a' }, { body: 'a\n```\nnot code' })
  assert.ok(body.includes('````diff\n  a\n+ ```\n+ not code\n````'), body)
})
