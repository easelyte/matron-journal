import { createHash } from 'node:crypto'
import { MARKDOWN_MAX } from './docs.js'

const LINE_LIMIT = 2000
const INVALID_LAYOUT_FILTER_MAX = 64 * 1024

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

// Recognize potential Markdown structure even in prose or code.
function lineContent(line) {
  const prefix = /[ \t]+|>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])/y
  let start = 0
  while (prefix.test(line)) start = prefix.lastIndex
  return line.slice(start)
}

function precedingContext(lines) {
  let previous, heading, atxHeading, fence
  let paragraph = 0
  return lines.map((line, i) => {
    const context = { previous, heading, atxHeading }
    const source = i === 0 ? line.replace(/^\uFEFF/, '') : line
    const marker = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(source)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && /^[ \t]*\r?$/.test(marker[2])) {
        fence = undefined
      }
    } else if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1]
    } else if (/^ {0,3}#{1,6}[ \t]/.test(source)) {
      atxHeading = line
    }
    if (line.trim()) {
      previous = line
      const content = lineContent(source)
      if (content.startsWith('#')) {
        heading = line
        paragraph = i + 1
      } else if (/^(?:=+|-+)[ \t]*$/.test(content) && paragraph < i) {
        heading = lines.slice(paragraph, i + 1).join('\n')
        paragraph = i + 1
      } else if (!content) paragraph = i + 1
    } else paragraph = i + 1
    return context
  })
}

function uniquePositions(lines) {
  const result = new Map()
  lines.forEach((line, i) => result.set(line, result.has(line) ? -1 : i))
  return result
}

// Record how far each line's preceding unique anchors reach in the other draft.
function precedingAnchorEnds(lines, own, other) {
  let furthest = -1
  return lines.map((line, i) => {
    const end = furthest
    if (own.get(line) === i) furthest = Math.max(furthest, other.get(line) ?? -1)
    return end
  })
}

function movedLookAlike(shown, sent, blocks, positions) {
  const originals = new Map()
  for (const { at, visible, original } of blocks) {
    const text = original.join('\n')
    for (let i = 0; i < visible.length; i++) originals.set(at + i, text)
  }
  const byVisible = Map.groupBy(positions.keys(), at => shown[at])
  // A plain occurrence maps to undefined and can be mistaken for a hidden one.
  const twins = [...byVisible.values()].filter(group => new Set(group.map(at => originals.get(at))).size > 1).flat()
  if (!twins.length) return false
  const before = precedingContext(shown), after = precedingContext(sent)
  const uniqueBefore = uniquePositions(shown), uniqueAfter = uniquePositions(sent)
  const beforeEnds = precedingAnchorEnds(shown, uniqueBefore, uniqueAfter)
  const afterEnds = precedingAnchorEnds(sent, uniqueAfter, uniqueBefore)
  return twins.some(at => {
    const next = positions.get(at)
    return before[at].previous !== after[next].previous || before[at].heading !== after[next].heading ||
      before[at].atxHeading !== after[next].atxHeading || beforeEnds[at] >= next || afterEnds[next] >= at
  })
}

function* definitions(lines) {
  for (const [start, line] of lines.entries()) {
    const content = lineContent(start === 0 ? line.replace(/^\uFEFF/, '') : line)
    if (!content.startsWith('[')) continue
    let tail = content.slice(1)
    let label = ''
    for (let i = start; i < lines.length; i++) {
      // An unescaped bracket ends the scan. A label can continue across lines.
      const part = /^(?:\\[\\[\]]|\\(?![\\[\]])|[^\\[\]])*/.exec(tail)[0]
      label += part
      if (tail.startsWith(']:', part.length)) {
        const key = label.replace(/[\t\n\r ]+/g, ' ').trim().toLowerCase().toUpperCase()
        if (key) {
          // A destination can occupy the next line, which may be the locked one.
          const continues = !tail.slice(part.length + 2).trim() && lines[i + 1]?.trim()
          const end = i + (continues ? 2 : 1)
          yield { start, label: key, text: lines.slice(start, end).join('\n') }
        }
        break
      }
      if (part.length !== tail.length || !lines[i + 1]?.trim()) break
      label += '\n'
      tail = lineContent(lines[i + 1])
    }
  }
}

function shadowsDefinition(full, rebuilt, blocks) {
  if (!full.includes(']:')) return false
  const lines = full.split('\n')
  const locked = new Set()
  for (const { start, original } of blocks) {
    for (let i = 0; i < original.length; i++) locked.add(start + i)
  }
  // A destination or title can continue below the label. Conservatively
  // protect definitions followed by a locked line before the next blank line.
  const followedByLock = new Set()
  let hasLock = false
  for (let i = lines.length - 1; i >= 0; i--) {
    hasLock = locked.has(i) || (hasLock && !!lines[i].trim())
    if (hasLock) followedByLock.add(i)
  }
  const lockedLabels = new Set()
  const first = new Map()
  const duplicates = new Set()
  for (const def of definitions(lines)) {
    if (followedByLock.has(def.start)) lockedLabels.add(def.label)
    if (first.has(def.label)) duplicates.add(def.label)
    else first.set(def.label, def.text)
  }
  if (!lockedLabels.size) return false
  // A candidate in code or prose can become active after a surrounding edit.
  for (const label of lockedLabels) {
    if (duplicates.has(label)) return true
  }
  for (const def of definitions(rebuilt)) {
    if (!lockedLabels.has(def.label)) continue
    if (first.get(def.label) !== def.text) return true
    first.delete(def.label)
  }
  return false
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
  const tooLarge = { error: 'markdown_too_large' }
  const privateAddress = { error: 'private_address' }
  if (!blocks.length) {
    if (Buffer.byteLength(sent) > MARKDOWN_MAX) return tooLarge
    return filter(sent, true) === sent ? { markdown: sent } : privateAddress
  }

  const locked = new Set(blocks.flatMap(block => block.visible))
  const lockedLines = lines => lines.flatMap((line, i) => locked.has(line) ? [i] : [])
  const before = lockedLines(shown)
  const refusal = { error: 'locked_text', locked_lines: before.map(i => i + 1) }
  const invalidLayout = () => {
    if (Buffer.byteLength(sent) > INVALID_LAYOUT_FILTER_MAX) return refusal
    return filter(sent, true) === sent ? refusal : privateAddress
  }

  const lines = sent.split('\n')
  const after = lockedLines(lines)
  if (before.length !== after.length || before.some((i, k) => shown[i] !== lines[after[k]])) return invalidLayout()
  const positions = new Map(before.map((i, k) => [i, after[k]]))
  if (blocks.some(({ at, visible }) => visible.some((_, i) => positions.get(at + i) !== positions.get(at) + i))) return invalidLayout()
  const { output, restored } = rebuild(lines, blocks, positions)
  const markdown = output.join('\n')
  if (Buffer.byteLength(markdown) > MARKDOWN_MAX) return tooLarge
  if (filter(sent, true) !== sent) return privateAddress
  if (movedLookAlike(shown, lines, blocks, positions)) return refusal
  let end = 0
  for (const [i, { original }] of blocks.entries()) {
    const at = restored[i]
    if (at === undefined || at < end || original.some((line, j) => line !== output[at + j])) return refusal
    end = at + original.length
  }
  if (shadowsDefinition(full, output, blocks) || filter(markdown, true) !== sent) return refusal
  return { markdown }
}
