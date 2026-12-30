import { createHash } from 'node:crypto'
import { parse, postprocess, preprocess } from 'micromark'

const LINE_LIMIT = 2000

export const recipientBase = (version, shown) =>
  `${version}.${createHash('sha256').update(shown).digest('hex').slice(0, 24)}`

// A longest common subsequence keeps unchanged lines outside the differing
// blocks. The caller bounds both dimensions before allocating the matrix.
function differingBlocks(full, shown) {
  const lengths = Array.from({ length: full.length + 1 }, () => new Uint16Array(shown.length + 1))
  for (let i = full.length - 1; i >= 0; i--) {
    for (let j = shown.length - 1; j >= 0; j--) {
      lengths[i][j] = full[i] === shown[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1])
    }
  }
  const blocks = []
  let i = 0, j = 0
  while (i < full.length || j < shown.length) {
    if (i < full.length && j < shown.length && full[i] === shown[j]) {
      i++
      j++
      continue
    }
    const start = i, at = j
    do {
      if (j === shown.length || (i < full.length && lengths[i + 1][j] >= lengths[i][j + 1])) i++
      else j++
    } while ((i < full.length || j < shown.length) && !(i < full.length && j < shown.length && full[i] === shown[j]))
    blocks.push({ start, at, original: full.slice(start, i), visible: shown.slice(at, j) })
  }
  return blocks
}

function rebuild(lines, blocks, positions) {
  const output = []
  const restored = []
  let from = 0
  for (const block of blocks) {
    const at = positions.get(block.at)
    if (!block.visible.length) continue
    for (let i = from; i < at; i++) output.push(lines[i])
    restored.push(output.length)
    output.push(...block.original)
    from = at + block.visible.length
  }
  for (let i = from; i < lines.length; i++) output.push(lines[i])
  return { output, restored }
}

function markdownEvents(text) {
  return postprocess(parse().document().write(preprocess()(text, undefined, true)))
}

function precedingContext(lines) {
  const headings = new Map()
  const text = lines.join('\n')
  for (const [event, token] of markdownEvents(text)) {
    if (event === 'exit' && (token.type === 'atxHeading' || token.type === 'setextHeading')) {
      headings.set(token.end.line - 1, text.slice(token.start.offset, token.end.offset))
    }
  }
  let previous, heading
  return lines.map((line, i) => {
    const context = { previous, heading }
    if (line.trim()) previous = line
    if (headings.has(i)) heading = headings.get(i)
    return context
  })
}

function uniquePositions(lines) {
  const result = new Map()
  lines.forEach((line, i) => result.set(line, result.has(line) ? -1 : i))
  return result
}

function movedLookAlike(shown, sent, blocks, positions) {
  const byVisible = Map.groupBy(blocks, block => block.visible.join('\n'))
  const twins = [...byVisible.values()].filter(group => new Set(group.map(block => block.original.join('\n'))).size > 1).flat()
  if (!twins.length) return false
  const before = precedingContext(shown), after = precedingContext(sent)
  const uniqueBefore = uniquePositions(shown), uniqueAfter = uniquePositions(sent)
  const anchors = [...uniqueBefore].filter(([line, i]) => i !== -1 && uniqueAfter.get(line) >= 0)
  return twins.some(({ at }) => {
    const next = positions.get(at)
    return before[at].previous !== after[next].previous || before[at].heading !== after[next].heading ||
      anchors.some(([line, i]) => (i < at) !== (uniqueAfter.get(line) < next))
  })
}

function definitions(text) {
  const result = []
  if (!text.includes(']:')) return result
  let definition
  for (const [event, token, context] of markdownEvents(text)) {
    if (event === 'enter' && token.type === 'definition') {
      definition = { token, text: context.sliceSerialize(token) }
      result.push(definition)
    }
    if (event === 'enter' && token.type === 'definitionLabelString') {
      // Ignore case and differences in whitespace within the label.
      definition.label = context.sliceSerialize(token).replace(/[\t\n\r ]+/g, ' ').replace(/^ | $/g, '')
        .toLowerCase().toUpperCase()
    }
  }
  return result
}

function shadowsDefinition(full, rebuilt, blocks) {
  const before = definitions(full)
  const lockedLabels = new Set(before.filter(({ token }) => blocks.some(({ start, original }) =>
    token.start.line <= start + original.length && token.end.line > start)).map(({ label }) => label))
  if (!lockedLabels.size) return false
  const first = new Map()
  const counts = new Map()
  for (const def of before) {
    if (!lockedLabels.has(def.label)) continue
    if (!first.has(def.label)) first.set(def.label, def.text)
    counts.set(def.text, (counts.get(def.text) ?? 0) + 1)
  }
  return definitions(rebuilt).some(def => {
    if (!lockedLabels.has(def.label)) return false
    if (first.has(def.label) && first.get(def.label) !== def.text) return true
    first.delete(def.label)
    const count = counts.get(def.text) ?? 0
    counts.set(def.text, count - 1)
    return count === 0
  })
}

// The same preparation governs both the read's editable bit and the save.
export function prepareSharedEdit(full, shown, filter) {
  if (full === shown) return { blocks: [], shown: null }
  const original = full.split('\n'), visible = shown.split('\n')
  if (Math.max(original.length, visible.length) > LINE_LIMIT || filter(shown, true) !== shown) return null
  const blocks = differingBlocks(original, visible)
  const identity = new Map(blocks.map(({ at }) => [at, at]))
  if (rebuild(visible, blocks, identity).output.join('\n') !== full) return null
  return { blocks, shown: visible }
}

export function applySharedEdit(full, sent, prepared, filter) {
  const { blocks, shown } = prepared
  const locked = new Set(blocks.flatMap(block => block.visible))
  const lockedLines = lines => lines.flatMap((line, i) => locked.has(line) ? [i] : [])
  const before = shown ? lockedLines(shown) : []
  const refusal = { error: 'locked_text', locked_lines: before.map(i => i + 1) }
  if (filter(sent, true) !== sent) return { error: 'private_address' }
  if (!blocks.length) return { markdown: sent }

  const lines = sent.split('\n')
  const after = lockedLines(lines)
  if (before.length !== after.length || before.some((i, k) => shown[i] !== lines[after[k]])) return refusal
  const positions = new Map(before.map((i, k) => [i, after[k]]))
  if (blocks.some(({ at, visible }) => visible.some((_, i) => positions.get(at + i) !== positions.get(at) + i))) return refusal
  if (movedLookAlike(shown, lines, blocks, positions)) return refusal

  const { output, restored } = rebuild(lines, blocks, positions)
  let end = 0
  for (const [i, { original }] of blocks.entries()) {
    const at = restored[i]
    if (at === undefined || at < end || original.some((line, j) => line !== output[at + j])) return refusal
    end = at + original.length
  }
  const markdown = output.join('\n')
  if (shadowsDefinition(full, markdown, blocks) || filter(markdown, true) !== sent) return refusal
  return { markdown }
}
