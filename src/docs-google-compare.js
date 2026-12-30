import { digest } from './docs-google-wire.js'

const markup = /[\\<>`*_~|\[\]#]/
const words = /[\p{L}\p{N}\p{M}]+|[^\s]/gu
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })
const visible = text => text.replace(/\s+/g, ' ').trim()

function blocks(markdown) {
  const result = []
  let paragraph, fence, section = null
  for (const match of markdown.matchAll(/[^\n]+|\n(?=\n|$)/g)) {
    const raw = match[0]
    const line = raw.trim()
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    const marks = /^(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      fence.raw += '\n' + raw
      if (marks?.[0] === fence.marks[0] && marks.length >= fence.marks.length && line === marks) fence = null
      continue
    }
    if (!line) { paragraph = null; continue }
    let kind = heading ? 'heading' : marks ? 'code' : /^\s*(?:[-+*]|\d+[.)])\s/.test(raw) ? 'list' :
      /\|/.test(raw) ? 'table' : /^\s*(?:>|[-*_]{3}|<)/.test(raw) || /^ {4}|^\t/.test(raw) ? 'structure' : 'paragraph'
    if (heading) section = visible(heading[2]).slice(0, 160)
    if (kind === 'paragraph' && paragraph) {
      paragraph.raw += '\n' + raw
      continue
    }
    if (kind === 'table') {
      paragraph = null
      const cells = raw.split(/(?<!\\)\|/)
      if (!cells[0]?.trim()) cells.shift()
      if (!cells.at(-1)?.trim()) cells.pop()
      if (!cells.every(cell => /^\s*:?-+:?\s*$/.test(cell))) {
        for (const cell of cells) result.push({ raw: cell.trim(), kind: 'cell', section, offset: match.index })
      }
      if (result.length > 50_000) return null
      continue
    }
    const block = { raw, kind, section, offset: match.index }
    result.push(block)
    if (result.length > 50_000) return null
    paragraph = kind === 'paragraph' ? block : null
    if (marks) fence = Object.assign(block, { marks })
  }
  for (const block of result) block.key = block.kind + '\0' + (block.kind === 'code' ? block.raw : visible(block.raw))
  return result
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
    if (endA - a === endB - b) {
      const unique = endA - a === 1
      while (a < endA) pairs.push([a++, b++, unique])
    } else {
      while (a < endA) pairs.push([a++, null])
      while (b < endB) pairs.push([null, b++])
    }
    while (a <= anchor.a && b <= anchor.b && a < before.length && b < after.length) pairs.push([a++, b++])
    a = anchor.a + 1
    b = anchor.b + 1
  }
  return pairs
}

function sentenceChanges(before, after) {
  if (before.length + after.length > 16_384 || /\n/.test(before + after) || markup.test(before + after)) return []
  const a = [...sentences.segment(before)], b = [...sentences.segment(after)]
  if (a.length !== b.length) return []
  return a.flatMap(({ segment, index }, i) => {
    const next = b[i].segment
    if (segment === next) return []
    const x = [...segment.matchAll(words)], y = [...next.matchAll(words)]
    let start = 0, end = 0
    while (start < x.length && start < y.length && x[start][0] === y[start][0]) start++
    while (end < x.length - start && end < y.length - start && x[x.length - 1 - end][0] === y[y.length - 1 - end][0]) end++
    if (start === x.length || start === y.length) return [{ at: index, old: segment, new: next }]
    const xEnd = x[x.length - 1 - end], yEnd = y[y.length - 1 - end]
    return [{ at: index + x[start].index, old: segment.slice(x[start].index, xEnd.index + xEnd[0].length),
      new: next.slice(y[start].index, yEnd.index + yEnd[0].length) }]
  })
}

export function googleEdits(before, after, version, limit = 501) {
  if (before === after) return []
  const a = blocks(before), b = blocks(after), edits = [], insertions = new Map()
  if (!a || !b) return null
  for (const [i, j, unique] of aligned(a, b)) {
    const from = a[i], to = b[j]
    if (from?.key === to?.key) continue
    const changes = from?.kind === 'paragraph' && to?.kind === 'paragraph' ? sentenceChanges(from.raw, to.raw) : []
    for (const part of changes.length ? changes : [{ old: from?.raw ?? null, new: to?.raw ?? null }]) {
      const section = from?.section ?? to?.section ?? null
      const range = { block: i, section, at: part.at ?? null, direct: !!unique && part.at !== undefined,
        paragraph: part.at === undefined ? null : from.raw }
      if (part.old?.length > 8192 || part.new?.length > 8192) return null
      let occurrence = null
      if (i === null) {
        const insertion = digest([section, part.new])
        occurrence = insertions.get(insertion) ?? 0
        insertions.set(insertion, occurrence + 1)
      }
      edits.push({ source_key: 'edit:' + digest([version, i, part.at, part.old, part.new, occurrence]),
        old_text: part.old, new_text: part.new, range })
      if (edits.length >= limit) return null
    }
  }
  return edits
}

export function applyGoogleEdit(source, head, range, oldText, newText) {
  if (!range?.direct || !range.paragraph || range.at == null || typeof oldText !== 'string' || typeof newText !== 'string') return null
  const baseline = blocks(source)
  const current = blocks(head)
  if (!baseline || !current) return null
  const block = baseline[range.block]
  if (block?.raw !== range.paragraph || block.kind !== 'paragraph' || block.raw.slice(range.at, range.at + oldText.length) !== oldText) return null
  const same = current.filter(item => item.kind === 'paragraph' && item.raw === block.raw)
  const originals = baseline.filter(item => item.kind === 'paragraph' && item.raw === block.raw)
  const target = originals.length === 1 && same.length === 1 ? same[0] :
    baseline.length === current.length && baseline.every((item, i) => current[i].key === item.key) ? current[range.block] : null
  if (!target || target.raw !== block.raw) return null
  const at = target.offset + range.at
  return head.slice(0, at) + newText + head.slice(at + oldText.length)
}

export function omittedGoogleEdits(baseline, target, points, version) {
  const changes = googleEdits(baseline, target, version) ?? []
  const incorporated = new Set(changes.map(({ range, old_text, new_text }) => digest([range.block, range.at, old_text, new_text])))
  return points.filter(p => !incorporated.has(digest([p.range.block, p.range.at, p.old_text, p.new_text])))
    .map(p => ({ point_id: p.id, author_label: p.author_label, section: p.range.section,
      old_text: p.old_text, new_text: p.new_text }))
}
