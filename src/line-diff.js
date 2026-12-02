// A line diff for showing a person what an edit changes (the memory
// proposal card, src/memory-proposals-http.js). Pure and dependency-free.
//
// lineDiff(before, after) → { ops, added, removed } where `ops` is the whole
// text as [{op: ' ' | '-' | '+', text}], removals before additions within a
// change. The common head and tail are matched first, then the middle by a
// longest-common-subsequence table; a middle too big for the table (more
// than MAX_CELLS) is shown as all removed then all added, which is still a
// correct diff, only a coarser one.
//
// foldDiff(ops, context) keeps each change with `context` unchanged lines
// either side and replaces every longer run of unchanged lines with one
// {op: '@', count} marker. → { ops, folded } (folded: anything was cut).

const MAX_CELLS = 250000

const linesOf = (s) => (s === '' ? [] : String(s).split('\n'))

export function lineDiff(before, after) {
  const a = linesOf(before ?? '')
  const b = linesOf(after ?? '')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const am = a.slice(head, a.length - tail)
  const bm = b.slice(head, b.length - tail)
  const ops = a.slice(0, head).map((text) => ({ op: ' ', text }))
  ops.push(...middle(am, bm))
  ops.push(...a.slice(a.length - tail).map((text) => ({ op: ' ', text })))
  return { ops, added: ops.filter((o) => o.op === '+').length, removed: ops.filter((o) => o.op === '-').length }
}

function middle(a, b) {
  const n = a.length
  const m = b.length
  if (!n || !m || n * m > MAX_CELLS) return [...a.map((text) => ({ op: '-', text })), ...b.map((text) => ({ op: '+', text }))]
  // lcs[i][j]: the longest common subsequence of a[i..] and b[j..].
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  }
  const out = []
  let i = 0
  let j = 0
  let removed = []
  let added = []
  const flush = () => { out.push(...removed, ...added); removed = []; added = [] }
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { flush(); out.push({ op: ' ', text: a[i] }); i++; j++ }
    else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) added.push({ op: '+', text: b[j++] })
    else removed.push({ op: '-', text: a[i++] })
  }
  flush()
  return out
}

export function foldDiff(ops, context = 2) {
  const keep = ops.map(() => false)
  ops.forEach((o, k) => {
    if (o.op === ' ') return
    for (let x = Math.max(0, k - context); x <= Math.min(ops.length - 1, k + context); x++) keep[x] = true
  })
  const out = []
  let folded = false
  for (let k = 0; k < ops.length;) {
    if (keep[k]) { out.push(ops[k++]); continue }
    let end = k
    while (end < ops.length && !keep[end]) end++
    // A single unchanged line costs no more to show than its marker.
    if (end - k === 1) out.push(ops[k])
    else { out.push({ op: '@', count: end - k }); folded = true }
    k = end
  }
  return { ops: out, folded }
}
