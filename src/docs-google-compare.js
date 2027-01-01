import { micromark } from 'micromark'
import { gfmStrikethrough, gfmStrikethroughHtml } from 'micromark-extension-gfm-strikethrough'
import { parseFragment } from 'parse5'
import { digest } from './docs-google-wire.js'
import { decodeEntities } from './docs-share-markdown.js'
import { plainText, visibleText } from './peer-text.js'

const BLOCK_LIMIT = 50_000
const LINE_LIMIT = 200_000
const EDIT_LIMIT = 501
const markup = /[\\<>`*_~|\[\]#]/
// Anything outside plain Latin text may be a hidden character.
const uncommon = /[^\t\n\x20-\x7e\u00a1-\u00ac\u00ae-\u024f]/
const word = /[\p{L}\p{N}\p{M}]/u
// These belong to the character before them, and a joiner to the next as well.
const attached = /[\u200c\u200d\ufe0f\u20e3\p{EMod}\u{e0020}-\u{e007f}]/u
const joiner = /[\u200c\u200d]/
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })
const listMark = /^\s*(?:(\d{1,9})([.)])|([-+*]))(?:\s+|$)/
const divider = /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const underline = /^(?:=+|-+)$/
const cellsOf = line => {
  const cells = line.split(/(?<!\\)\|/).map(cell => cell.trim())
  if (!cells[0]) cells.shift()
  if (cells.length && !cells.at(-1)) cells.pop()
  return cells
}
const alignments = cells => cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell)) ?
  cells.map(cell => (cell.startsWith(':') ? ':' : '') + '-' + (cell.endsWith(':') ? ':' : '')).join('|') : null
// A soft line break reads as a space. A hard one stays.
function joined(text) {
  if (!text.includes('\n')) return text.trim()
  const lines = text.trim().split('\n')
  return lines.map((line, i) => {
    const words = line.trim()
    if (i === lines.length - 1) return words
    return words.endsWith('\\') ? words + '\n' : line.endsWith('  ') ? words + '\\\n' : words + ' '
  }).join('')
}

function indentOf(raw) {
  let width = 0
  for (const char of raw) {
    if (char === ' ') width++
    else if (char === '\t') width += 4 - width % 4
    else break
  }
  return width
}

// Splits Markdown into blocks whose keys keep everything a reader can see:
// the words, list and heading structure, and the table shape.
// Wrapping and blank lines are left out.
export function blocks(markdown) {
  const result = [], lists = [], headings = []
  let lines = 0
  let open = null, fence = null, columns = 0, section = null, path = ''
  const enterHeading = (block, level, title) => {
    while (headings.length && headings.at(-1)[0] >= level) headings.pop()
    headings.push([level, title])
    block.path = path = JSON.stringify(headings)
    block.section = section = title.slice(0, 160)
  }
  const add = block => {
    result.push(block)
    return block
  }
  for (let start = 0, end; start < markdown.length; start = end + 1) {
    if (result.length > BLOCK_LIMIT || ++lines > LINE_LIMIT) return null
    end = markdown.indexOf('\n', start)
    if (end < 0) end = markdown.length
    const raw = markdown.slice(start, end), line = raw.trim()
    if (fence) {
      fence.end = end
      if (line[0] === fence.marks[0] && line.length >= fence.marks.length && /^(`+|~+)$/.test(line)) fence = null
      continue
    }
    if (!line) {
      open = null
      columns = 0
      continue
    }
    if (open?.html) {
      open.end = end
      continue
    }
    const indent = indentOf(raw)
    let depth = lists.length
    while (depth && indent < lists[depth - 1].content) depth--
    const block = { start, end, section, path, depth, kind: 'paragraph', html: line[0] === '<' }
    const plain = indent - (depth ? lists[depth - 1].content : 0) < 4
    const marks = plain ? /^(?:`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[0] : null
    const heading = plain ? /^(#{1,6})\s+(\S[^]*)$/.exec(line) : null
    const rule = plain && divider.test(line)
    const item = plain && !rule ? listMark.exec(raw) : null
    if (plain && open?.kind === 'paragraph' && underline.test(line)) {
      enterHeading(open, line[0] === '=' ? 1 : 2, joined(markdown.slice(open.start, open.end)))
      Object.assign(open, { kind: 'heading', end })
      open = null
      continue
    }
    if (marks) block.kind = 'code'
    else if (heading) block.kind = 'heading'
    else if (item) block.kind = 'list'
    else if (rule || /^[<>]/.test(line) || !plain && !open) block.kind = 'structure'
    if (block.kind === 'paragraph' && line.includes('|') && !columns) {
      const next = markdown.indexOf('\n', end + 1)
      const second = markdown.slice(end + 1, next < 0 ? markdown.length : next)
      const shape = second.includes('|') ? alignments(cellsOf(second)) : null
      const header = shape && cellsOf(line)
      if (header && header.length === cellsOf(second).length) {
        lists.length = depth
        columns = header.length
        open = null
        // The header and its divider stand for the shape of the whole table.
        add({ ...block, kind: 'table', end: end + 1 + second.length, key: shape })
        for (const cell of header) add({ ...block, kind: 'cell', raw: cell, key: cell })
        end += 1 + second.length
        continue
      }
    }
    if (block.kind === 'paragraph' && columns) {
      const cells = cellsOf(line)
      while (cells.length < columns) cells.push('')
      cells.forEach((cell, i) => add({ ...block, kind: 'cell', raw: cell, key: (i < columns ? '' : '+') + cell }))
      continue
    }
    columns = 0
    if (block.kind === 'paragraph' && open) {
      open.end = end
      continue
    }
    const sibling = lists[depth]
    lists.length = depth
    if (item) {
      const number = item[1] === undefined ? null : Number(item[1])
      const delimiter = item[2] ?? item[3]
      const next = sibling?.delimiter === delimiter
      const width = item[0].trimStart().length, mark = item[0].trim().length
      lists.push({ content: indent + (width > mark && width - mark < 5 ? width : mark + 1), number, delimiter })
      block.list = [number === null ? 'bullet' : 'ordered', delimiter, next ? '' : number ?? 'start'].join(':')
      block.mark = block.list + (next && number !== null && number !== sibling.number + 1 ? ':' + number : '')
      block.text = start + item[0].length
    }
    if (heading) enterHeading(block, heading[1].length, joined(heading[2]))
    if (marks) fence = Object.assign(block, { marks })
    add(block)
    open = item || block.kind === 'paragraph' || block.kind === 'structure' && !rule ? block : null
  }
  if (result.length > BLOCK_LIMIT) return null
  for (const block of result) {
    if (block.raw === undefined) {
      const whole = markdown.slice(block.start, block.end)
      block.raw = block.kind === 'paragraph' ? whole.trim() : whole
      if (block.kind === 'paragraph') block.start += whole.length - whole.trimStart().length
    }
    const exact = block.kind === 'code' || block.kind === 'structure'
    block.key = [block.kind, exact ? '' : block.depth, block.mark ?? '', block.key ??
      (exact ? block.raw : joined(block.text === undefined ? block.raw : markdown.slice(block.text, block.end)))].join('\0')
  }
  return result
}

// The same words however they are written: Google's export escapes symbols,
// writes emphasis, headings, bullets and tables its own way, and has no quotes.
function loosely(block) {
  const { kind, raw } = block
  if (kind === 'code') {
    const lines = raw.split('\n')
    return ['code', ...lines.slice(1, /^\s*(?:`{3,}|~{3,})\s*$/.test(lines.at(-1)) ? -1 : undefined).map(line => line.trimEnd())].join('\0')
  }
  if (kind === 'table') return 'table\0' + block.key.split('\0')[3].split('|').map(cell => cell.replace(/^:-$/, '-')).join('|')
  const line = raw.trim()
  if (divider.test(line)) return 'divider'
  let words = raw, level = ''
  if (kind === 'heading') {
    const marks = /^\s*(#{1,6})\s/.exec(raw)
    level = marks ? marks[1].length : line.at(-1) === '=' ? 1 : 2
    words = marks ? line.slice(marks[1].length).replace(/(?<=\s)#+$/, '') : line.slice(0, line.lastIndexOf('\n'))
  } else if (kind === 'list') {
    level = [block.depth, block.list].join(':')
    words = line.slice(listMark.exec(line)?.[0].length ?? 0)
      .replace(/^\[([ xX])\]\s/, (_, mark) => mark === ' ' ? '☐ ' : '☑ ')
  } else if (line[0] === '>') words = raw.replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
  words = decodeEntities(joined(words)).replace(/\\([!-/:-@[-`{-~])/g, '$1').replaceAll('_', '*')
    .replace(/<((?:https?:\/\/|mailto:)[^<>\s]{1,2048})>/gi, '$1')
    .replace(/\[([^[\]\s]{1,2048})\]\((?:mailto:)?([^()\s]{1,2048})\)/g, (link, label, url) => label === url ? url : link)
    .replace(/\s{2,}|[^\S ]/g, ' ').trim()
  return [kind === 'structure' ? 'paragraph' : kind, level, words].join('\0')
}

function lookup(blocks) {
  const map = new Map()
  blocks.forEach(({ key }, i) => map.set(key, map.has(key) ? -1 : i))
  return map
}

// A longest increasing sequence of unique matching blocks supplies stable anchors.
function aligned(before, after) {
  const left = lookup(before), right = lookup(after)
  const tails = [], matches = []
  for (const [key, a] of left) {
    const b = right.get(key)
    if (a < 0 || !(b >= 0)) continue
    let lo = 0, hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (tails[mid].b < b) lo = mid + 1
      else hi = mid
    }
    tails[lo] = { a, b, prev: tails[lo - 1] }
  }
  for (let node = tails.at(-1); node; node = node.prev) matches.push(node)
  matches.reverse()
  matches.push({ a: before.length, b: after.length })
  const pairs = []
  let a = 0, b = 0
  for (const anchor of matches) {
    while (a < anchor.a && b < anchor.b && before[a].key === after[b].key) pairs.push([a++, b++])
    let endA = anchor.a, endB = anchor.b
    while (endA > a && endB > b && before[endA - 1].key === after[endB - 1].key) { endA--; endB-- }
    const place = [a, endA]
    if (endA - a === endB - b) {
      const unique = endA - a === 1
      while (a < endA) pairs.push([a++, b++, unique])
    } else {
      while (a < endA) pairs.push([a++, null])
      while (b < endB) pairs.push([null, b++, false, place])
    }
    while (a <= anchor.a && b <= anchor.b && a < before.length && b < after.length) pairs.push([a++, b++])
    a = anchor.a + 1
    b = anchor.b + 1
  }
  return pairs
}

// The changed words of one sentence, widened to whole words. The text around
// them is identical on both sides, spaces included.
function changedWords(before, after) {
  const shorter = Math.min(before.length, after.length)
  let start = 0, end = 0
  while (start < shorter && before[start] === after[start]) start++
  while (end < shorter - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++
  const splits = (text, at) => {
    if (at <= 0 || at >= text.length) return false
    if (/[\udc00-\udfff]/.test(text[at])) return true
    const left = /[\udc00-\udfff]/.test(text[at - 1]) ? text.slice(at - 2, at) : text[at - 1]
    const right = String.fromCodePoint(text.codePointAt(at))
    return attached.test(right) || joiner.test(left) || word.test(left) && word.test(right)
  }
  while (start > 0 && (splits(before, start) || splits(after, start))) start--
  while (end > 0 && (splits(before, before.length - end) || splits(after, after.length - end))) end--
  return { at: start, old: before.slice(start, before.length - end), new: after.slice(start, after.length - end) }
}

function sentenceChanges(before, after, segmented) {
  const both = before + after
  if (both.length > 16_384 || /\n/.test(both) || markup.test(both) ||
      uncommon.test(both) && (visibleText(before) !== before || visibleText(after) !== after)) return []
  const split = text => {
    if (!segmented.has(text)) segmented.set(text, [...sentences.segment(text)])
    return segmented.get(text)
  }
  const a = split(before), b = split(after)
  if (a.length !== b.length) return []
  const changes = []
  let rebuilt = '', copied = 0
  a.forEach(({ segment, index }, i) => {
    const next = b[i].segment
    if (segment === next) return
    const change = changedWords(segment, next)
    change.at += index
    changes.push(change)
    rebuilt += before.slice(copied, change.at) + change.new
    copied = change.at + change.old.length
  })
  return rebuilt + before.slice(copied) === after ? changes : []
}

// Every change from a to b in document order. Its identity names the place in
// a and what changed there, so equal identities mean the same change.
function changesBetween(a, b, limit = Infinity, loose = false, segmented = new Map()) {
  const changes = []
  for (const [i, j, unique, place] of aligned(a, b)) {
    if (changes.length >= limit) return null
    const from = a[i], to = b[j]
    if (from?.key === to?.key) continue
    const parts = !loose && from?.kind === 'paragraph' && to?.kind === 'paragraph' && from.depth === to.depth ?
      sentenceChanges(from.raw, to.raw, segmented) : []
    for (const part of parts) changes.push({ i, from, to, part, direct: !!unique, identity: [i, part.at, part.old, part.new] })
    if (!parts.length) changes.push({ i, j, from, to, place, direct: false, identity: [i, place ?? null, from?.key ?? null, to?.key ?? null] })
  }
  return changes.length < limit ? changes : null
}

const sourceKey = value => 'edit:' + digest(value)

function editsFrom(changes, version) {
  const edits = [], insertions = new Map()
  for (const { i, from, to, part, place, direct, identity } of changes) {
    const old_text = part ? part.old : from?.raw ?? null, new_text = part ? part.new : to?.raw ?? null
    if (old_text?.length > 8192 || new_text?.length > 8192) return null
    let key = identity
    if (!from) {
      // The place in the last sent version stays put when other parts change.
      const insertion = JSON.stringify([place[0], to.key])
      const occurrence = insertions.get(insertion) ?? 0
      insertions.set(insertion, occurrence + 1)
      key = ['insert', place[0], to.key, occurrence]
    }
    edits.push({ source_key: sourceKey([version, key]), old_text, new_text,
      range: { block: i, section: from?.section ?? to?.section ?? null, at: part?.at ?? null, direct,
        paragraph: part ? from.raw : null } })
  }
  return edits
}

const comparable = (markdown, loose) => {
  const all = blocks(markdown)
  if (loose && all) for (const block of all) block.key = loosely(block)
  return all
}

// A loose comparison is for text that never was a Google export: it skips
// differences in how Markdown is written, and none of its edits is direct.
export function googleEdits(before, after, version, { limit = EDIT_LIMIT, loose = false } = {}) {
  if (before === after) return []
  const a = comparable(before, loose), b = comparable(after, loose)
  if (!a || !b) return null
  const changes = changesBetween(a, b, limit, loose)
  return changes && editsFrom(changes, version)
}

const emphasis = ['***', '**', '__', '~~', '*', '_', '`']
// The export writes text suggested for deletion without its bold, italics or code font.
function unformatted(text, words) {
  if (!words) return text
  for (let before; before !== text;) {
    before = text
    for (const mark of emphasis) text = text.replace(mark + words + mark, () => words)
  }
  return text
}
const count = (text, words) => text.split(words).length - 1

// Whether a waiting suggestion alone turns `before` into `after` in Google's
// export: the words it would delete stay, unformatted, and the words it would
// add are already there, next to those.
function explains(before, after, old, added) {
  const plain = unformatted(before, old)
  if (!added) return plain !== before && after === plain
  if (!before) return after.trim() === added.trim() && !old
  for (let at = after.indexOf(added); at >= 0; at = after.indexOf(added, at + 1)) {
    const rest = after.slice(0, at) + after.slice(at + added.length)
    if (rest !== before && rest !== plain) continue
    if (!old || after.slice(0, at).endsWith(old) || after.startsWith(old, at + added.length)) return true
  }
  return false
}

// The edits that aren't only a waiting suggestion showing in the export.
// Suggestions don't say where they are, so an edit is left out only when no
// more edits gain the same words (or lose the same formatting) than there are
// suggestions that would do it. Otherwise one of them may be real.
export function withoutSuggested(edits, suggestions) {
  const groups = new Map()
  for (const { old_text: old, new_text: added } of suggestions) {
    const key = JSON.stringify([old || '', added || ''])
    const group = groups.get(key) ?? { old: old || '', added: added || '', times: 0 }
    group.times++
    groups.set(key, group)
  }
  const sides = edits.map(({ old_text, new_text, range: { paragraph, at } }) => paragraph == null ?
    [old_text ?? '', new_text ?? ''] :
    [paragraph, paragraph.slice(0, at) + (new_text ?? '') + paragraph.slice(at + (old_text?.length ?? 0))])
  const dropped = new Set()
  for (const { old, added, times } of groups.values()) {
    if (!old && !added) continue
    const touched = sides.flatMap(([before, after], i) =>
      (added ? count(after, added) > count(before, added) : unformatted(before, old) !== before) ? [i] : [])
    if (touched.length > times) continue
    for (const i of touched) if (explains(...sides[i], old, added)) dropped.add(i)
  }
  return edits.filter((_, i) => !dropped.has(i))
}

export function googleEditQuote(range, oldText) {
  const { paragraph, at } = range ?? {}
  if (!oldText || !paragraph || at == null || paragraph.slice(at, at + oldText.length) !== oldText) return null
  const sentence = sentences.segment(paragraph).containing(at)
  const end = at + oldText.length - sentence.index
  if (end > sentence.segment.length) return null
  const clean = text => visibleText(decodeEntities(text))
  const quote = clean(sentence.segment.slice(0, Math.max(end, sentence.segment.trimEnd().length)))
  const start = clean(sentence.segment.slice(0, at - sentence.index)).length
  return quote.length <= 300 && quote.indexOf(oldText) === start &&
    quote.indexOf(oldText, start + 1) === -1 ? quote : null
}

function sectionsOf(all) {
  const sections = [{ key: '', heading: null, body: [] }]
  for (const block of all) {
    if (block.kind === 'heading') sections.push({ key: block.path, heading: block, body: [] })
    else sections.at(-1).body.push(block)
  }
  return sections
}

const excerptLimit = 1024
const inlineMarkdown = { extensions: [gfmStrikethrough()], htmlExtensions: [gfmStrikethroughHtml()] }
const nodeText = node => node.value ?? node.childNodes?.map(nodeText).join('') ?? ''
const plainLine = (text, redact) => {
  // Only short excerpts go through the Markdown renderer. Filter the visible
  // words again in case rendering joined or decoded parts of an address.
  const html = micromark(text.slice(0, excerptLimit), inlineMarkdown)
  const rendered = nodeText(parseFragment(html))
  // Cutting an excerpt can leave an opening Markdown delimiter unmatched.
  const words = text.length > excerptLimit ? plainText(rendered) : rendered
  return redact(visibleText(words)).replace(/\s+/g, ' ').trim()
}
const cutLine = line => line.length <= 160 ? line : visibleText(line.slice(0, 159)).trimEnd() + '…'
const summaryWords = /[$€£¥]?[\p{L}\p{N}\p{M}]+(?:[.,'’][\p{L}\p{N}\p{M}]+)*%?|[^\s]/gu

function shortReplacement(change, redact) {
  const { from, to } = change
  if (!from || !to || from.kind !== to.kind || !['paragraph', 'cell', 'list'].includes(from.kind) ||
      from.raw.length > excerptLimit || to.raw.length > excerptLimit) return null
  const tokens = text => [...text.matchAll(summaryWords)]
    .map(match => ({ key: match[0], index: match.index }))
  const left = plainLine(from.raw, redact), right = plainLine(to.raw, redact)
  const a = tokens(left), b = tokens(right)
  let started = false, ended = false, oldStart, oldEnd, newStart, newEnd
  for (const [i, j] of aligned(a, b)) {
    if (a[i]?.key === b[j]?.key) {
      if (started) ended = true
      continue
    }
    if (ended) return null
    started = true
    if (i != null) {
      oldStart ??= a[i].index
      oldEnd = a[i].index + a[i].key.length
    }
    if (j != null) {
      newStart ??= b[j].index
      newEnd = b[j].index + b[j].key.length
    }
  }
  if (oldStart == null || newStart == null || oldEnd - oldStart > 40 || newEnd - newStart > 40) return null
  return [left.slice(oldStart, oldEnd), right.slice(newStart, newEnd)]
}

// Both inputs must already have passed the outgoing Markdown filter.
export function googleVersionChanges(before, after, redact) {
  const title = plainLine(after.title, redact)
  const lines = title && title !== plainLine(before.title, redact) ? ['New title: ' + title] : []
  if (before.markdown === after.markdown) return lines.map(cutLine)
  const a = blocks(before.markdown), b = blocks(after.markdown)
  if (!a || !b) return null
  const left = sectionsOf(a), right = sectionsOf(b)
  const changed = []
  let remaining = EDIT_LIMIT
  for (const [i, j] of aligned(left, right)) {
    const from = left[i], to = right[j]
    if (from?.key !== to?.key) {
      if (from) changed.push({ heading: from.heading, verb: 'Removed' })
      if (to) changed.push({ heading: to.heading, verb: 'New' })
      remaining -= Number(!!from) + Number(!!to)
    } else {
      const edits = changesBetween(from.body, to.body, remaining)
      if (!edits) return null
      const headingChanged = from.heading?.key !== to.heading?.key
      if (headingChanged || edits.length) changed.push({ heading: to.heading, edits: headingChanged ? [] : edits })
      remaining -= Number(headingChanged) + edits.length
    }
    if (remaining <= 0) return null
  }
  const overflow = lines.length + changed.length > 3
  const shown = (overflow ? 2 : 3) - lines.length
  for (const { heading, verb, edits } of changed.slice(0, shown)) {
    if (!heading) {
      lines.push('Updated the introduction.')
      continue
    }
    const section = plainLine(heading.raw, redact)
    if (verb) lines.push(section ? verb + ' section: ' + section + '.' : verb + ' section.')
    else {
      const replacement = edits.length === 1 && shortReplacement(edits[0], redact)
      const detail = replacement && section + ': “' + replacement[0] + '” is now “' + replacement[1] + '”.'
      lines.push(section && detail && detail.length <= 160 ? detail : section ? 'Updated ' + section + '.' : 'Updated section.')
    }
  }
  if (overflow) lines.push('And ' + (changed.length - shown) + ' more sections.')
  return lines.map(cutLine)
}

const neighbour = block => block ? [block.key, block.raw] : null
const contextAt = (all, i) => [all[i].path, neighbour(all[i - 1]), neighbour(all[i + 1])]

export function applyGoogleEdit(source, head, range, oldText, newText) {
  if (!range?.direct || !range.paragraph || range.at == null || typeof oldText !== 'string' || typeof newText !== 'string') return null
  const baseline = blocks(source)
  const current = source === head ? baseline : blocks(head)
  if (!baseline || !current) return null
  const block = baseline[range.block]
  if (block?.raw !== range.paragraph || block.kind !== 'paragraph' || block.raw.slice(range.at, range.at + oldText.length) !== oldText) return null
  let index = range.block
  if (source !== head) {
    const context = JSON.stringify(contextAt(baseline, index))
    const matches = (item, i, all) => item.key === block.key && item.raw === block.raw &&
      JSON.stringify(contextAt(all, i)) === context
    if (baseline.filter(matches).length !== 1) return null
    index = current.findIndex(matches)
    if (index < 0 || current.findLastIndex(matches) !== index) return null
  }
  const target = current[index]
  const replace = (text, at) => text.slice(0, at) + newText + text.slice(at + oldText.length)
  const next = replace(head, target.start + range.at)
  const rebuilt = blocks(next), result = rebuilt?.[index]
  return rebuilt?.length === current.length && result?.kind === 'paragraph' &&
    result.raw === replace(block.raw, range.at) ? next : null
}

// The client's edits that the target doesn't have in the same place. Each
// change in the target accounts for one edit, in document order. An edit
// whose match is uncertain counts as removed.
export function omittedGoogleEdits(baseline, current, target, points, version, loose = false) {
  const kept = new Set()
  const matchKey = (change, all) => JSON.stringify(change.from ? change.identity :
    [change.identity, contextAt(all, change.j)])
  const [a, client, ours] = [baseline, current, target].map(text => typeof text === 'string' ? comparable(text, loose) : null)
  if (a && client && ours) {
    const available = new Map(), segmented = new Map()
    changesBetween(a, ours, Infinity, loose, segmented).forEach((change, order) => {
      const key = matchKey(change, ours)
      if (!available.has(key)) available.set(key, [])
      available.get(key).push(order)
    })
    for (const orders of available.values()) orders.reverse()
    const changes = changesBetween(a, client, EDIT_LIMIT, loose, segmented)
    const edits = changes && editsFrom(changes, version) || []
    let last = -1
    edits.forEach(({ source_key }, i) => {
      const orders = available.get(matchKey(changes[i], client)) ?? []
      while (orders.at(-1) <= last) orders.pop()
      if (!orders.length) return
      last = orders.pop()
      kept.add(source_key)
    })
  }
  return points.filter(p => !kept.has(p.source_key)).map(p => ({ point_id: p.id, author_label: p.author_label,
    section: p.range.section, old_text: p.old_text, new_text: p.new_text,
    ...(p.google_url && { text: p.text, google_url: p.google_url }) }))
}
