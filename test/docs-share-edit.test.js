import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { applySharedEdit, prepareSharedEdit } from '../src/docs-share-edit.js'
import { makeShareFilter } from '../src/docs-share-markdown.js'

const filter = makeShareFilter()
const view = full => filter(full, true)
function edit(full, sent) {
  const prepared = prepareSharedEdit(full, view(full), filter)
  return prepared ? applySharedEdit(full, sent, prepared, filter) : { error: 'not_editable' }
}

test('section 3 accepts changes around a locked line and refuses changes to it', () => {
  const full = 'Shorten this paragraph.\n\nSee [the budget](http://localhost/b) for costs.\n\nConclusion'
  const shown = view(full)
  assert.equal(shown, 'Shorten this paragraph.\n\nSee [the budget] for costs.\n\nConclusion')
  const lock = 'See [the budget] for costs.'
  assert.deepEqual(edit(full, shown.replace('Shorten this paragraph.', 'Shorter.')),
    { markdown: full.replace('Shorten this paragraph.', 'Shorter.') })
  assert.deepEqual(edit(full, shown.replace(`Shorten this paragraph.\n\n${lock}`, `${lock}\n\nShorten this paragraph.`)),
    { markdown: full.replace(/^(.*?)\n\n(.*?)\n\n/, '$2\n\n$1\n\n') })
  for (const replacement of ['', lock.replace('costs', 'prices'), `${lock}\n${lock}`]) {
    assert.deepEqual(edit(full, shown.replace(lock, replacement)), { error: 'locked_text', locked_lines: [3] })
  }
  assert.equal(edit(full, shown + '\nhttp://localhost:9').error, 'private_address')
  assert.equal(edit('Intro\nMore in [here](docs/plan)\nEnd', 'Intro\n```\nMore in [here]\nEnd').error, 'locked_text')
})

test('decision A guards look-alikes by the previous line, heading and unique lines', () => {
  const full = '## Budget\nContext\n[here](docs/b)\n\n## Payroll\nContext\n[here](docs/p)'
  const shown = view(full)
  for (const sent of [
    shown.replace('Context', 'New context'),
    shown.replace('## Budget', '## New budget'),
    shown.replace('## Budget', '## Payroll').replace(/## Payroll(?=\nContext\n\[here\]$)/, '## Budget'),
  ]) assert.equal(edit(full, sent).error, 'locked_text')
  const anchored = 'Unique note\nContext\n[here](docs/b)\nContext\n[here](docs/p)\nEnd'
  assert.equal(edit(anchored, 'Context\n[here]\nUnique note\nContext\n[here]\nEnd').error, 'locked_text')
  const paths = '## Staging\n- http://localhost/a\n\n## Production\n- http://localhost/b'
  assert.equal(edit(paths, '## Production\n- ‹private address›\n\n## Staging\n- ‹private address›').error, 'locked_text')
  assert.equal(edit(full, shown + '\nNew paragraph').markdown, full + '\nNew paragraph')
  const identical = full.replace('docs/p', 'docs/b')
  assert.equal(edit(identical, view(identical).replace('## Budget', '## New budget')).markdown,
    identical.replace('## Budget', '## New budget'))
})

test('decision A prevents new definitions of locked labels and preserves two-line definitions', () => {
  const full = 'Read [the budget][budget plan].\n\n[Budget Plan]:\nhttp://localhost/b\n\nEnd'
  const shown = view(full)
  assert.deepEqual(edit(full, shown.replace('End', 'New\nEnd')), { markdown: full.replace('End', 'New\nEnd') })
  for (const definition of [
    '[bUDGET   plan]: https://example.com/x',
    '[BUDGET\n PLAN]:\n  https://example.com/x',
    '> [budget plan]: https://example.com/x',
  ]) {
    const sent = definition + '\n\n' + shown
    assert.equal(view(sent), sent)
    assert.equal(edit(full, sent).error, 'locked_text')
  }
  const duplicate = full.replace('\n\nEnd', '\n\n[budget plan]: https://example.com/x\n\nEnd')
  const moved = '[budget plan]: https://example.com/x\n\n' + view(duplicate).replace('[budget plan]: https://example.com/x\n\n', '')
  assert.equal(edit(duplicate, moved).error, 'locked_text')

  const titled = 'Read [x][b].\n\n[b]: https://example.com/a\n  "For http://localhost/b"\n\nEnd'
  assert.equal(edit(titled, '[b]: https://example.com/x\n\n' + view(titled)).error, 'locked_text')
  assert.deepEqual(edit(titled, view(titled).replace('End', 'New end')), { markdown: titled.replace('End', 'New end') })
})

test('a document with one definition of a locked label remains editable', () => {
  const full = 'See [plan][b].\n\n[b]: http://localhost/b'
  assert.deepEqual(edit(full, view(full).replace('See', 'Read')), { markdown: full.replace('See', 'Read') })
})

test('a leading BOM cannot hide a duplicate definition of a locked label', () => {
  const full = 'See [plan][b].\n\n[b]: http://localhost/b'
  const sent = '\uFEFF[b]: https://example.com/x\n\n' + view(full)
  assert.deepEqual(edit(full, sent), { error: 'locked_text', locked_lines: [3] })
})

test('removing a fence cannot activate a duplicate definition of a locked label', () => {
  const full = 'See [plan][b].\n\n```\n[b]: https://example.com/x\n```\n\n[b]: http://localhost/b'
  const sent = view(full).replaceAll('```\n', '')
  assert.deepEqual(edit(full, sent), { error: 'locked_text', locked_lines: [7] })
})

test('adding a blank line cannot activate a duplicate definition of a locked label', () => {
  const full = 'See [plan][b].\n\nWrite it as\n[b]: https://example.com/x\n\n[b]: http://localhost/b'
  const sent = view(full).replace('Write it as\n', 'Write it as\n\n')
  assert.deepEqual(edit(full, sent), { error: 'locked_text', locked_lines: [6] })
})

test('a hash line that is not a heading cannot mask swapped and renamed headings', () => {
  for (const context of ['```sh\n# start\nnpm start\n```', '~~~~\n# start\n~~~\n~~~~', '#tag']) {
    const section = (heading, address) => `## ${heading}\n${context}\n- ${address}`
    const full = [section('Staging', 'http://localhost/a'), section('Production', 'http://localhost/b')].join('\n\n')
    const sent = view([section('Production server', 'http://localhost/b'),
      section('Staging server', 'http://localhost/a')].join('\n\n'))
    const lockedLines = context.split('\n').length + 2
    assert.deepEqual(edit(full, sent), { error: 'locked_text', locked_lines: [lockedLines, 2 * lockedLines + 1] }, context)
  }
})

test('a large draft with missing locked lines is refused without filtering it', () => {
  const full = 'See [plan](docs/plan)'
  const prepared = prepareSharedEdit(full, view(full), filter)
  const sent = '\n\t'.repeat(255_000)
  const unexpectedFilter = () => assert.fail('An invalid draft over 64 KiB reached the Markdown filter')
  assert.deepEqual(applySharedEdit(full, sent, prepared, unexpectedFilter), { error: 'locked_text', locked_lines: [1] })
})

test('decision B refuses a diff that cannot rebuild the unchanged original', () => {
  const full = '[here](docs/a)\n/tmp/a\n[here]\n- item'
  const shown = '[here]\n‹private address›\n[here]\n- item'
  assert.equal(view(full), shown)
  assert.equal(edit(full, shown + ' two').error, 'not_editable')
})

test('unsafe size and non-idempotent shown text are not editable', () => {
  const full = '[here](docs/a)\n' + 'x\n'.repeat(1999)
  assert.equal(edit(full, view(full)).error, 'not_editable')
  const nonIdempotent = 'See [x](https://example.com "http://localhost/a")'
  // An artificial non-idempotent filter isolates the guard from filter updates.
  const unstable = text => text.replace(/x/, 'xx')
  assert.equal(prepareSharedEdit(nonIdempotent, unstable(nonIdempotent), unstable), null)
  const plain = 'x\n'.repeat(2001)
  assert.equal(edit(plain, plain + 'tail').markdown, plain + 'tail')
})

test('decision H keeps blank lines and headings while hiding split addresses', () => {
  for (const separator of ['\n# Plan', '\n## Next steps', '\n\n## Next steps', '\n \t\n## Next steps', '\r\n\r\n## Next steps']) {
    assert.equal(view('Run it at http://localhost:3000' + separator), 'Run it at ‹private address›' + separator)
  }
  assert.equal(view('http://localhost:3000\n\n?next'), '‹private address›\n\n?next')
  assert.equal(view('http://localhost:3000\n/path'), '‹private address›')
  const full = 'Run it at http://localhost:3000\n\n## Next steps'
  assert.equal(edit(full, view(full).replace('Next steps', 'Plan')).markdown, full.replace('Next steps', 'Plan'))
})

test('seeded edits preserve every hidden original in order and reproduce the sent view', { timeout: 10_000 }, () => {
  let seed = 7
  const random = upper => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % upper
  const lines = [
    'Intro', '## Head', '', '', '- item', '[here](docs/a)', '[here](http://localhost/b)', '[here]',
    '[here](https://example.com)', 'see ~/notes.md now', '[b]: http://localhost/b', '[b]:', 'docs/plan',
    '[b]: https://example.com', '```', '```', '~~~', '`code', 'x` y', '[a](docs/', 'z)',
    '| a | ~/x |', '| b | c |', '[budget][b]', '> quote ~/x', '/tmp/a', '#tag', '?q', '<b>', 'text)',
  ]
  let accepted = 0, hiddenAccepted = 0
  const started = performance.now()
  for (let trial = 0; trial < 12000; trial++) {
    const full = Array.from({ length: 3 + random(9) }, () => lines[random(lines.length)]).join('\n')
    const shown = view(full)
    const prepared = prepareSharedEdit(full, shown, filter)
    if (!prepared) continue
    const draft = shown.split('\n')
    for (let k = 1 + random(3); k > 0; k--) {
      const i = random(draft.length || 1)
      const action = random(3)
      if (action === 0) draft.splice(i, 1)
      if (action === 1) draft.splice(i, 0, lines[random(lines.length)])
      if (action === 2 && draft.length) {
        const [moved] = draft.splice(i, 1)
        draft.splice(random(draft.length + 1), 0, moved)
      }
    }
    const sent = draft.join('\n')
    if (sent === shown) continue
    const result = applySharedEdit(full, sent, prepared, filter)
    if (result.error) continue
    accepted++
    assert.equal(view(result.markdown), sent)
    const saved = result.markdown.split('\n')
    let cursor = 0
    for (const { original } of prepared.blocks) {
      if (!original.length) continue
      const position = saved.findIndex((_, i) => i >= cursor && original.every((line, j) => saved[i + j] === line))
      assert.ok(position >= cursor, JSON.stringify({ full, sent, result, original }))
      cursor = position + original.length
    }
    if (cursor) hiddenAccepted++
  }
  assert.ok(accepted > 1000 && hiddenAccepted > 500, JSON.stringify({ accepted, hiddenAccepted }))
  assert.ok(performance.now() - started < 10_000)
})

test('look-alikes include plain lines under ATX and underlined headings', () => {
  const atx = '## A\n[here](docs/a)\n\n## B\n[here]'
  const underlined = 'A\n=\n\nContext\n[here](docs/a)\n\nB\n=\n\nContext\n[here]'
  assert.deepEqual(edit(atx, '## B\n[here]\n\n## A\n[here]'),
    { error: 'locked_text', locked_lines: [2, 5] })
  assert.deepEqual(edit(underlined, 'B\n=\n\nContext\n[here]\n\nA\n=\n\nContext\n[here]'),
    { error: 'locked_text', locked_lines: [5, 11] })
})

test('look-alikes include individual lines in adjacent hidden blocks', () => {
  const full = '## A\n- http://localhost/a\n- http://localhost/b\n\n## B\n- http://localhost/c'
  assert.deepEqual(edit(full, '## B\n- ‹private address›\n- ‹private address›\n\n## A\n- ‹private address›'),
    { error: 'locked_text', locked_lines: [2, 3, 6] })
})

test('seeded section moves keep links with their headings, including plain look-alikes', () => {
  let seed = 5
  const random = upper => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % upper
  const linksByHeading = markdown => {
    let heading
    const links = new Map()
    for (const line of markdown.split('\n')) {
      if (line.startsWith('## ')) heading = line
      const link = /\(docs\/\d+-\d+\)|http:\/\/localhost\/\d+-\d+/.exec(line)?.[0]
      if (link) links.set(link, heading)
    }
    return links
  }
  let accepted = 0, acceptedWithPlain = 0
  for (let trial = 0; trial < 4000; trial++) {
    const sections = Array.from({ length: 2 + random(3) }, (_, i) => {
      const body = Array.from({ length: 1 + random(4) }, (_, line) =>
        [`[here](docs/${i}-${line})`, `- http://localhost/${i}-${line}`, '[here]', 'Note', ''][random(5)])
      return [`## Section ${i}`, ...body, ''].join('\n')
    })
    const join = parts => parts.join('\n').trimEnd()
    const full = join(sections)
    const expected = linksByHeading(full)
    if (!expected.size) continue
    const a = random(sections.length), b = random(sections.length)
    if (a === b) continue
    const first = sections[a]
    sections[a] = sections[b]
    sections[b] = first
    const sent = view(join(sections))
    const result = edit(full, sent)
    if (result.error) continue
    accepted++
    if (full.split('\n').includes('[here]')) acceptedWithPlain++
    assert.deepEqual(linksByHeading(result.markdown), expected, JSON.stringify({ full, sent, result }))
    assert.equal(view(result.markdown), sent)
  }
  assert.ok(accepted > 100 && acceptedWithPlain > 20, JSON.stringify({ accepted, acceptedWithPlain }))
})
