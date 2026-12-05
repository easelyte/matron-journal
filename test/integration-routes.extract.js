// Reads the routes the journal's HTTP router registers out of its source.
// The router is hand-written (`if (req.method === 'GET' && url.pathname ===
// '/me')`, `path.match(/^\/items\/([^/]+)…$/)` and the like, spread over
// http.js and the handle*Route modules), so there is no route table to ask.
// This reads every comparison of the request path in src/ and turns each
// into path patterns, so the drift check (integration-routes-drift.test.js)
// can compare them with the hand-built fixture. A comparison it cannot read
// is reported, never skipped, so a new way of matching a path fails loudly.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

// Files under src/ that compare a `pathname` but are not the journal's
// router. Each needs a reason; the drift check fails on an entry that no
// longer names a file.
export const NOT_JOURNAL_ROUTES = {
  'relay.js': 'the push relay, a separate server with its own routes',
}

// The expressions that hold the request path: `url.pathname`, or a local
// `path` / `pathname` copied from it. `u.pathname`, `checked.url.pathname`
// and `path.join(...)` are other things.
const REF = String.raw`(?<![\w.$])(?:url\.pathname|pathname|path)(?![\w$])`
const STR = String.raw`'(\/[^'\\]*)'`
const IDENT = String.raw`([A-Za-z_$][\w$]*)`
// The body of a regex literal: classes may hold a '/'.
const RE_BODY = String.raw`(?:\[[^\]\n]*\]|\\.|[^/\\\n\[])+`
const METHOD_RE = /req\.method\s*[!=]==\s*'([A-Z]+)'/g

// Constants a comparison may name, read from one file: NAME → '/path', or
// an array or object of them. A comparison resolves a name only from the
// file it sits in, and only when that file declares the name exactly once
// in a form read here: a name another file declares says nothing about
// this file's binding, and a name declared twice (two scopes) or in any
// other form is left unresolved, so the comparison is reported.
function constantsOf(text) {
  const strings = new Map()
  const arrays = new Map()
  const objects = new Map()
  const declared = new Map()
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) declared.set(m[1], (declared.get(m[1]) ?? 0) + 1)
  // A string or a list counts only when the literal is the whole
  // initialiser: `'/a' + '/b'` or `[…].concat(x)` is some other value.
  for (const m of text.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*'(\/[^'\\]*)'(?=[ \t]*(?:;|\r?\n|$))/g)) strings.set(m[1], m[2])
  for (const m of text.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*\[([^\]]*)\](?=[ \t]*(?:;|\r?\n|$))/g)) {
    // Only a list of path literals and nothing else: a list that mixes in
    // a variable or a spread is left unresolved, so a route reading it is
    // reported instead of half-read.
    const members = m[2].split(',').map((x) => x.trim()).filter(Boolean)
    const items = members.map((x) => /^'(\/[^'\\]*)'$/.exec(x)?.[1])
    if (items.length && items.every((x) => x != null)) arrays.set(m[1], items)
  }
  for (const m of text.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*\{([^\n]*)\}\s*$/gm)) {
    // Likewise only a table whose every key is a path literal: a spread,
    // a computed key or any other key leaves it unresolved.
    const members = topLevelMembers(m[2])
    const keys = members?.map((x) => /^'(\/[^'\\]*)'\s*:/.exec(x)?.[1])
    if (keys?.length && keys.every((x) => x != null)) objects.set(m[1], keys)
  }
  const once = (map) => (id) => (declared.get(id) === 1 ? map.get(id) : undefined)
  return { string: once(strings), array: once(arrays), object: once(objects) }
}

// The comma-separated members of an object body, split at depth 0 so a
// value like `f(a, b)` or `{ x: 1, y: 2 }` stays one member; null if the
// brackets or quotes do not balance.
function topLevelMembers(body) {
  const members = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) { if (--depth < 0) return null }
    else if (c === ',' && depth === 0) { members.push(body.slice(start, i)); start = i + 1 }
  }
  if (quote || depth !== 0) return null
  members.push(body.slice(start))
  return members.map((x) => x.trim()).filter(Boolean)
}

// ---- regex literal → path patterns ------------------------------------
// Handles the subset route regexes use: ^ $, literal characters and \/ \.
// escapes, character classes and \d with a quantifier (one path segment
// value → ':p'), groups (capturing or not), alternation and an optional `?`
// on a group. Anything else throws, so the drift check names the regex.
// So does a regex not anchored at both ends in every alternative (`^a$|^b$`,
// or `^(?:a|b)$`): `/\/x$/` also matches '/y/x', which no path list covers.

function parseRegex(src) {
  let i = 0
  const fail = (why) => { throw new Error(`cannot read route regex /${src}/ (${why} at ${i})`) }
  const quantified = () => {
    const q = src[i]
    if (q === '+' || q === '*') { i++; return true }
    if (q === '{') { const end = src.indexOf('}', i); if (end < 0) fail('open {'); i = end + 1; return true }
    return false
  }
  function alternatives(depth = 0) {
    const alts = [[]]
    while (i < src.length && src[i] !== ')') {
      const c = src[i]
      if (c === '|') { i++; alts.push([]); continue }
      const seq = alts[alts.length - 1]
      if (c === '^' || c === '$') {
        if (depth) fail('anchor inside a group')
        seq.push({ anchor: c })
        i++
        continue
      }
      if (c === '(') {
        i++
        if (src.startsWith('?:', i)) i += 2
        else if (src[i] === '?') fail('lookaround')
        const inner = alternatives(depth + 1)
        if (src[i] !== ')') fail('unclosed group')
        i++
        let optional = false
        if (src[i] === '?') { optional = true; i++ } else if (quantified()) fail('repeated group')
        seq.push({ group: inner, optional })
        continue
      }
      if (c === '[') {
        const end = src.indexOf(']', i + 1)
        if (end < 0) fail('open [')
        i = end + 1
        if (!quantified()) fail('single-character class')
        seq.push({ param: true })
        continue
      }
      if (c === '\\') {
        const e = src[i + 1]
        i += 2
        if (e === 'd' || e === 'w') { if (!quantified()) fail(`single \\${e}`); seq.push({ param: true }); continue }
        if (/[/.\-_]/.test(e)) { seq.push({ lit: e }); continue }
        fail(`escape \\${e}`)
      }
      if (c === '.' ) { i++; if (!quantified()) fail('single .'); seq.push({ param: true }); continue }
      if (/[?+*{]/.test(c)) fail(`quantifier ${c}`)
      seq.push({ lit: c })
      i++
    }
    return alts
  }
  const tree = alternatives()
  if (i !== src.length) fail('stray )')
  for (const seq of tree) {
    const inside = seq.slice(1, -1)
    if (seq.length < 2 || seq[0].anchor !== '^' || seq[seq.length - 1].anchor !== '$' || inside.some((n) => n.anchor)) {
      i = 0
      fail('not anchored at both ends')
    }
  }
  return tree
}

// Every string the tree can produce, with each parameter as ':p'.
function expand(alts) {
  const out = []
  for (const seq of alts) {
    let acc = ['']
    for (const node of seq) {
      let parts
      if (node.anchor) continue
      if (node.lit != null) parts = [node.lit]
      else if (node.param) parts = [':p']
      else parts = [...expand(node.group), ...(node.optional ? [''] : [])]
      acc = acc.flatMap((a) => parts.map((p) => a + p))
    }
    out.push(...acc)
  }
  return out
}

export const regexPaths = (src) => [...new Set(expand(parseRegex(src)))]

// ---- the scan -----------------------------------------------------------

const lineAt = (text, index) => text.slice(0, index).split('\n').length

// The `if (…)` that opens the innermost block around `index`, as the span
// from `if` to its `{`; null when that block is not an if's. Braces are
// counted without regard to strings or comments: a miscount finds no guard,
// and the comparison is then reported, never silently passed.
function enclosingIf(text, index) {
  let depth = 0
  let open = -1
  for (let i = index - 1; i >= 0; i--) {
    if (text[i] === '}') depth++
    else if (text[i] === '{') { if (depth === 0) { open = i; break } depth-- }
  }
  if (open < 0) return null
  // The condition is the parenthesised group just before the `{`, found by
  // matching its parentheses backwards (a leftmost regex match could start
  // at an earlier, unrelated `if (`).
  let close = open - 1
  while (close >= 0 && /\s/.test(text[close])) close--
  if (text[close] !== ')') return null
  let start = close
  for (let d = 0; start >= 0; start--) {
    if (text[start] === ')') d++
    else if (text[start] === '(' && --d === 0) break
    else if ('{};'.includes(text[start])) return null
  }
  if (start < 0) return null
  const head = /\bif\s*$/.exec(text.slice(0, start))
  return head ? { start: head.index, end: open, cond: text.slice(start + 1, close) } : null
}

// The paths `cond` pins `ref` to when it is only `ref === '/path'` terms
// joined by `||`, with any parentheses; null for any other condition.
function exactSet(cond, ref) {
  const bare = cond.replace(/'[^'\\\n]*'|[()]/g, (t) => (t[0] === "'" ? t : ' '))
  const r = ref.replace(/[.$]/g, '\\$&')
  const term = `${r}\\s*===\\s*'(\\/[^'\\\\]*)'`
  if (!new RegExp(`^\\s*${term}(?:\\s*\\|\\|\\s*${term})*\\s*$`).test(bare)) return null
  return [...bare.matchAll(new RegExp(`(?<![\\w.$])${term}`, 'g'))].map((x) => x[1])
}

// An operand read as a literal or a name must be the whole operand. These
// tell whether the text after `end` continues it (`'/a' + x`, `NAME.sub`,
// `f(…)`, a template, a tighter-binding operator), or the text before
// `start` does (`x + path`, `!path`), so the comparison is reported
// instead of read as the part it names.
const CONTINUES = /^\s*(?:\?\.|\*\*|[+\-*%.[(`<>]|\/(?![/*])|in(?:stanceof)?(?![\w$]))/
const EXTENDED = /(?:[+\-*/%~^<!]|[=!<>]=|(?<!=)>|(?<![\w$])(?:typeof|void|await|new|delete|in|instanceof))\s*$/
const continuesAfter = (text, end) => CONTINUES.test(text.slice(end, end + 16))
const extendedBefore = (text, start) => EXTENDED.test(text.slice(Math.max(0, start - 16), start))
// A list literal or name read off as `obj['/a']` or `obj.LIST`.
const memberBefore = (text, start, bracket) => {
  const before = text.slice(Math.max(0, start - 16), start)
  if (/\.\s*$/.test(before)) return true
  if (!bracket) return false
  if (/[)\]]\s*$/.test(before)) return true
  const word = /([\w$]+)\s*$/.exec(before)?.[1]
  return word != null && !/^(?:return|typeof|case|in|of|void|await|yield|else|do|throw)$/.test(word)
}

// → {atoms, pairs, methodsByFile, problems}
//   atoms: {file, line, kind: 'exact'|'prefix', path, via} — 'exact' paths
//          use ':p' for a parameter; 'prefix' is a startsWith guard.
//   pairs: {file, line, method, path} where one line names one path and the
//          methods it answers.
//   methodsByFile: file → Set of every method the file compares req.method to.
//   problems: comparisons of the path the scan could not read.
export function extractRoutes({ srcDir = SRC_DIR } = {}) {
  const names = fs.readdirSync(srcDir).filter((f) => f.endsWith('.js')).sort()
  const files = names.map((name) => ({ name, text: fs.readFileSync(path.join(srcDir, name), 'utf8') }))
  const atoms = []
  const pairs = []
  const problems = []
  const methodsByFile = new Map()
  const stale = Object.keys(NOT_JOURNAL_ROUTES).filter((f) => !names.includes(f))
  for (const f of stale) problems.push(`NOT_JOURNAL_ROUTES names ${f}, which is no longer in src/`)

  for (const { name, text } of files) {
    if (name in NOT_JOURNAL_ROUTES) continue
    const fileAtoms = []
    const consts = constantsOf(text)
    const add = (kind, p, index, via) => fileAtoms.push({ file: name, line: lineAt(text, index), kind, path: p, via })
    const seen = new Set() // indexes of path references a form has claimed
    const claim = (m, refOffset) => seen.add(m.index + refOffset)
    const resolveString = consts.string

    // REF === '/x', REF !== CONST
    for (const m of text.matchAll(new RegExp(`(${REF})\\s*[!=]==\\s*(?:${STR}|${IDENT})`, 'g'))) {
      claim(m, 0)
      if (extendedBefore(text, m.index) || continuesAfter(text, m.index + m[0].length)) {
        problems.push(`${name}:${lineAt(text, m.index)}: an operand of \`${m[0]}\` is part of a longer expression`)
        continue
      }
      const p = m[2] ?? resolveString(m[3])
      if (p == null) {
        // `path === null` and the like are not route matches.
        if (['null', 'undefined'].includes(m[3])) continue
        problems.push(`${name}:${lineAt(text, m.index)}: cannot resolve the path compared in \`${m[0]}\``)
        continue
      }
      add('exact', p, m.index, m[0])
    }
    // REF.startsWith('/x/'), REF.startsWith(CONST), xs.some((p) => REF.startsWith(p))
    for (const m of text.matchAll(new RegExp(`(${REF})\\.startsWith\\(\\s*(?:${STR}|${IDENT})\\s*\\)`, 'g'))) {
      claim(m, 0)
      if (m[2] != null) { add('prefix', m[2], m.index, m[0]); continue }
      const c = resolveString(m[3])
      if (c != null) { add('prefix', c, m.index, m[0]); continue }
      const lineStart = text.lastIndexOf('\n', m.index) + 1
      const before = text.slice(lineStart, m.index)
      const arr = before.match(new RegExp(`([A-Za-z_$][\\w$]*)\\.(?:some|every|find)\\(\\(?\\s*${m[3]}\\s*\\)?\\s*=>\\s*$`))
      const list = arr && consts.array(arr[1])
      if (list) { for (const p of list) add('prefix', p, m.index, `${arr[1]}: ${p}`); continue }
      problems.push(`${name}:${lineAt(text, m.index)}: cannot resolve the prefix in \`${m[0]}\``)
    }
    // REF.match(/re/), /re/.exec(REF), /re/.test(REF)
    const takeRegex = (m, reSrc) => {
      try {
        for (const p of regexPaths(reSrc)) add('exact', p, m.index, `/${reSrc}/`)
      } catch (e) { problems.push(`${name}:${lineAt(text, m.index)}: ${e.message}`) }
    }
    for (const m of text.matchAll(new RegExp(`(${REF})\\.match\\(\\s*\\/(${RE_BODY})\\/\\w*\\s*\\)`, 'g'))) {
      claim(m, 0)
      takeRegex(m, m[2])
    }
    for (const m of text.matchAll(new RegExp(`\\/(${RE_BODY})\\/\\w*\\.(?:exec|test)\\(\\s*(${REF})\\s*\\)`, 'g'))) {
      claim(m, m[0].lastIndexOf(m[2]))
      takeRegex(m, m[1])
    }
    // ['/x', '/y'].includes(REF), CONST.includes(REF): each path is a route.
    for (const m of text.matchAll(new RegExp(`(?:\\[([^\\]\\n]*)\\]|${IDENT})\\.includes\\(\\s*(${REF})\\s*\\)`, 'g'))) {
      claim(m, m[0].lastIndexOf(m[3]))
      if (memberBefore(text, m.index, m[1] != null)) {
        problems.push(`${name}:${lineAt(text, m.index)}: the list in \`${m[0]}\` is part of a longer expression`)
        continue
      }
      const literal = m[1] != null
      const items = literal ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : null
      const paths = literal
        ? (items.every((x) => /^'\/[^'\\]*'$/.test(x)) ? items.map((x) => x.slice(1, -1)) : null)
        : consts.array(m[2]) ?? null
      if (!paths || !paths.length) { problems.push(`${name}:${lineAt(text, m.index)}: cannot resolve the paths in \`${m[0]}\``); continue }
      for (const p of paths) add('exact', p, m.index, m[0])
    }
    // REF in OBJECT (a table of paths)
    for (const m of text.matchAll(new RegExp(`(${REF})\\s+in\\s+${IDENT}`, 'g'))) {
      claim(m, 0)
      if (extendedBefore(text, m.index) || continuesAfter(text, m.index + m[0].length)) {
        problems.push(`${name}:${lineAt(text, m.index)}: an operand of \`${m[0]}\` is part of a longer expression`)
        continue
      }
      const keys = consts.object(m[2])
      if (!keys) { problems.push(`${name}:${lineAt(text, m.index)}: cannot resolve the table in \`${m[0]}\``); continue }
      for (const k of keys) add('exact', k, m.index, `${m[2]}: ${k}`)
    }
    // REF.endsWith('/x') is no route of its own when it only tells apart
    // paths a guard already matched (federation-contacts-http.js:
    // `if (path === '/a/open' || path === '/a/accept') { … if
    // (path.endsWith('/open')) … }`). So it is read only when the innermost
    // block around it is opened by an `if (…)` whose condition pins the
    // same REF to a fixed set of paths: nothing but `REF === '/path'`
    // joined by `||` (parentheses and whitespace aside), one path ending
    // with the suffix. A negation, an `&&`, a constant or any other term
    // could let through paths the guard does not name: reported below.
    for (const m of text.matchAll(new RegExp(`(${REF})\\.endsWith\\(\\s*'([^'\\\\]*)'\\s*\\)`, 'g'))) {
      const guard = enclosingIf(text, m.index)
      const paths = guard && exactSet(guard.cond, m[1])
      if (paths?.some((p) => p.endsWith(m[2]))) claim(m, 0)
    }
    // Anything else that tests the path is a route match this scan does not
    // understand: say so rather than miss a route.
    const unread = [
      new RegExp(`(${REF})\\s*(?:[!=]==|\\.match\\(|\\.startsWith\\(|\\.endsWith\\(|\\s+in\\s)`, 'g'),
      new RegExp(`\\.(?:exec|test)\\(\\s*(${REF})\\s*\\)`, 'g'),
      new RegExp(`switch\\s*\\(\\s*(${REF})\\s*\\)`, 'g'),
      new RegExp(`[!=]==\\s*(${REF})(?![\\w$.])`, 'g'),
      new RegExp(`\\.(?:includes|indexOf)\\(\\s*(${REF})\\s*\\)`, 'g'),
    ]
    for (const re of unread) {
      for (const m of text.matchAll(re)) {
        const at = m.index + m[0].indexOf(m[1])
        const atRef = re === unread[0] ? m.index : at
        if (seen.has(atRef) || seen.has(at)) continue
        problems.push(`${name}:${lineAt(text, m.index)}: a route match the scan cannot read: \`${text.slice(m.index, m.index + 80).split('\n')[0]}\``)
      }
    }

    // Methods: every one the file compares, and per line where a single
    // path is named, the methods that line pairs with it.
    const methods = new Set([...text.matchAll(METHOD_RE)].map((m) => m[1]))
    if (fileAtoms.length) methodsByFile.set(name, methods)
    const byLine = new Map()
    for (const a of fileAtoms) {
      if (!byLine.has(a.line)) byLine.set(a.line, [])
      byLine.get(a.line).push(a)
    }
    // A path held in a variable (`const said = url.pathname.match(…)`) and
    // tested on a later line (`if (req.method === 'GET' && said)`).
    const vars = new Map()
    for (const m of text.matchAll(new RegExp(`const\\s+${IDENT}\\s*=\\s*(?:${REF})\\.match\\(`, 'g'))) {
      vars.set(m[1], fileAtoms.filter((a) => a.line === lineAt(text, m.index)))
    }
    const lines = text.split('\n')
    lines.forEach((ln, idx) => {
      const lineMethods = [...ln.matchAll(METHOD_RE)].map((m) => m[1])
      if (!lineMethods.length) return
      let named = byLine.get(idx + 1) ?? []
      if (!named.length) {
        const v = ln.match(new RegExp(`req\\.method\\s*===\\s*'[A-Z]+'\\s*&&\\s*${IDENT}\\s*\\)`))
        if (v && vars.has(v[1])) named = vars.get(v[1])
      }
      const distinct = [...new Set(named.filter((a) => a.kind === 'exact').map((a) => a.via))]
      if (distinct.length !== 1) return
      for (const a of named) for (const method of lineMethods) pairs.push({ file: name, line: idx + 1, method, path: a.path })
    })
    atoms.push(...fileAtoms)
  }
  return { atoms, pairs, methodsByFile, problems }
}
