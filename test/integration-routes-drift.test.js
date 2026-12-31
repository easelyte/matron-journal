import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ROUTES, UNROUTED_REGEX_PATHS, WS_OPS } from './integration-routes.fixture.js'
import { extractRoutes, regexPaths, SRC_DIR } from './integration-routes.extract.js'

// The hand-built route fixture against the routes the router matches
// (spec: integration identities §4.1 "Test"). Paths are compared with every
// parameter written ':p'. Methods are compared where the source pairs one
// path with its methods on one line, and file by file otherwise.

const CLASSES = new Set(['gated', 'pre-auth', 'allowlisted'])
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const norm = (p) => p.replace(/:[A-Za-z_]\w*/g, ':p')
const live = ROUTES.filter((r) => !r.planned)
const wild = (r) => r.path.endsWith('*')

const scan = extractRoutes()
const exact = scan.atoms.filter((a) => a.kind === 'exact')
const prefixes = scan.atoms.filter((a) => a.kind === 'prefix')
const where = (atoms) => [...new Set(atoms.map((a) => `${a.file}:${a.line}`))].join(', ')

// The fixture entries that stand for router path `p`.
const listedFor = (p) => live.filter((r) => !wild(r) && norm(r.path) === p)

test('the fixture is well formed', () => {
  const seen = new Set()
  for (const r of ROUTES) {
    const key = `${r.method} ${r.path}`
    assert.ok(METHODS.has(r.method), `${key}: unknown method`)
    assert.ok(CLASSES.has(r.class), `${key}: class must be gated, pre-auth or allowlisted`)
    assert.ok(r.path.startsWith('/'), `${key}: path must start with /`)
    assert.ok(!seen.has(`${r.method} ${norm(r.path)}`), `${key} is listed twice`)
    seen.add(`${r.method} ${norm(r.path)}`)
    if (r.planned) assert.equal(r.class, 'allowlisted', `${key}: only an allowlisted route can be planned`)
    if (r.class === 'allowlisted') assert.ok(r.path.startsWith('/integration/v1/'), `${key}: allowlisted routes are the /integration/v1 ones`)
  }
  assert.deepEqual(ROUTES.filter((r) => r.class === 'allowlisted').map((r) => `${r.method} ${r.path}`).sort(), [
    'GET /integration/v1/whoami',
    'POST /integration/v1/items',
    'POST /integration/v1/items/:id/close',
    'POST /integration/v1/items/:id/comments',
    'POST /integration/v1/items/:id/reopen',
    'POST /integration/v1/messages',
  ], 'the allowlist is the six routes of §6')
  for (const op of WS_OPS) assert.equal(typeof op.op, 'string')
})

// The write case of the canary sweep calls every route flagged itemWrite:
// every change to an existing item is one, and nothing else is.
test('every write to an existing item is flagged itemWrite', () => {
  const onItem = (r) => r.class === 'gated' && r.method !== 'GET' && r.path.startsWith('/items/:id')
  const unflagged = live.filter((r) => onItem(r) && !r.itemWrite).map((r) => `${r.method} ${r.path}`)
  const stray = ROUTES.filter((r) => r.itemWrite && !onItem(r)).map((r) => `${r.method} ${r.path}`)
  assert.deepEqual(unflagged, [], 'flag these itemWrite in test/integration-routes.fixture.js')
  assert.deepEqual(stray, [], 'these are not writes to an existing item: drop itemWrite, or widen this test with a reason')
})

test('the route scan reads every comparison of the request path in src/', () => {
  assert.deepEqual(scan.problems, [], 'teach integration-routes.extract.js the new form, or list the file in NOT_JOURNAL_ROUTES with a reason')
  // A sanity floor: the scan sees the router at all.
  assert.ok(exact.length > 150, `only ${exact.length} paths found: the scan is broken`)
  assert.ok(exact.some((a) => a.file === 'http.js' && a.path === '/login'))
  assert.ok(exact.some((a) => a.file === 'items-http.js' && a.path === '/items/:p/comments/:p'))
})

test('the route scan reads a list of paths tested with includes(), and reports one it cannot resolve', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-scan-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'router.js'), [
    "const PAGES = ['/pages', '/pages/new']",
    "if (req.method === 'GET' && ['/new'].includes(url.pathname)) a()",
    "if (req.method === 'POST' && ['/one', '/two'].includes(path)) b()",
    'if (PAGES.includes(pathname)) c()',
    "if (req.method === 'GET' && url.pathname === '/me') d()",
    "if (['/x', other].includes(url.pathname)) e()",
    'if (UNKNOWN.includes(path)) f()',
    'if (list.indexOf(url.pathname) >= 0) g()',
    "const MIXED = ['/m', other]",
    'if (MIXED.includes(url.pathname)) h()',
    "const SPREAD = { '/known': page, ...EXTRA }",
    'if (path in SPREAD) i()',
    "const COMPUTED = { '/known': page, [EXTRA]: page }",
    'if (path in COMPUTED) j()',
    "const TABLE = { '/t1': make(a, b), '/t2': page }",
    'if (url.pathname in TABLE) k()',
    "if (path === '/s/open' || path === '/s/accept') {",
    "  if (path.endsWith('/open')) l()",
    '}',
    "if (path.endsWith('/close')) m()",
    "if (path === '/s/x') {",
    "  if (path.endsWith('/open')) n()",
    '}',
    "if (path !== '/s/known/open') {",
    "  if (path.endsWith('/open')) o()",
    '}',
    "if (path === '/s/open' && ok) {",
    "  if (path.endsWith('/open')) p()",
    '}',
    "if ((path === '/p/open') || (path === '/p/shut')) {",
    "  if (path.endsWith('/open')) q()",
    '}',
    "if (url.pathname === '/q/open') {",
    "  if (path.endsWith('/open')) r()",
    '}',
    "const LOGIN = '/login'",
  ].join('\n'))
  // A second file: constants resolve only from the file that uses them.
  fs.writeFileSync(path.join(dir, 'second.js'), [
    "const PAGES = ['/new', EXTRA]",
    'if (PAGES.includes(url.pathname)) a()',
    'if (path === LOGIN) b()',
    "const TWICE = '/one'",
    "function f() { const TWICE = '/two'; if (path === TWICE) c() }",
  ].join('\n'))
  // A third: a path read only in part. A constant whose initialiser goes on
  // past its literal, a regex not anchored at both ends, and a comparison
  // operand that is part of a longer expression are each reported.
  fs.writeFileSync(path.join(dir, 'partial.js'), [
    "const PAGE = '/reports' + '/daily'",
    'if (path === PAGE) a()',
    "const LIST = ['/l1', '/l2'].concat(more)",
    'if (LIST.includes(path)) b()',
    'if (path.match(/\\/example$/)) c()',
    'if (/^\\/a|\\/b$/.test(url.pathname)) d()',
    "if (path === '/known' + suffix) e()",
    "if (path === '/known'.toLowerCase()) f()",
    "if (prefix + path === '/known') g()",
    "if (path === ROOT[0]) h()",
    "if (lookup['/l3'].includes(path)) i()",
    'if (path in TABLES.pages) j()',
    "const ROOT = '/r'",
    "const TABLES = { '/t': page }",
    "return ['/ok'].includes(path) && path.match(/^(?:\\/r1|\\/r2)$/)",
  ].join('\n'))
  const out = extractRoutes({ srcDir: dir })
  const got = out.atoms.map((a) => `${a.file}:${a.line} ${a.kind} ${a.path}`)
  assert.deepEqual(got.filter((x) => x.startsWith('router.js')).sort(), ['2 exact /new', '3 exact /one', '3 exact /two', '4 exact /pages', '4 exact /pages/new', '5 exact /me',
    '16 exact /t1', '16 exact /t2', '17 exact /s/open', '17 exact /s/accept', '21 exact /s/x',
    '24 exact /s/known/open', '27 exact /s/open', '30 exact /p/open', '30 exact /p/shut', '33 exact /q/open'].map((x) => `router.js:${x}`).sort())
  assert.deepEqual(out.pairs.map((p) => `${p.method} ${p.path}`).sort(), ['GET /me', 'GET /new', 'POST /one', 'POST /two'])
  // The stale NOT_JOURNAL_ROUTES entry is this directory's, not the form's.
  const problems = out.problems.filter((p) => /^(router|second|partial)\.js/.test(p))
  assert.equal(problems.length, 24, problems.join('\n'))
  const has = (re) => assert.ok(problems.some((p) => re.test(p)), `${re} in:\n${problems.join('\n')}`)
  has(/router\.js:6: cannot resolve the paths/)
  has(/router\.js:7: cannot resolve the paths/)
  has(/router\.js:8: a route match the scan cannot read/)
  // A constant list with anything but path literals is not half-read.
  has(/router\.js:10: cannot resolve the paths/)
  // Nor is a table with a spread or a computed key.
  has(/router\.js:12: cannot resolve the table/)
  has(/router\.js:14: cannot resolve the table/)
  // A suffix test is read only inside a guard naming a path with that
  // suffix (line 18); outside any guard, or under one that names no such
  // path, it is reported.
  has(/router\.js:20: a route match the scan cannot read/)
  has(/router\.js:22: a route match the scan cannot read/)
  // Nor under a guard that does not pin the path to the paths it names:
  // a negation, an `&&` with another test, or another path expression.
  // Parentheses around the `===` terms are fine (line 31).
  has(/router\.js:25: a route match the scan cannot read/)
  has(/router\.js:28: a route match the scan cannot read/)
  has(/router\.js:34: a route match the scan cannot read/)
  // A name another file declares (PAGES, LOGIN), or that this file
  // declares twice (TWICE), is not resolved.
  has(/second\.js:2: cannot resolve the paths/)
  has(/second\.js:3: cannot resolve the path compared/)
  has(/second\.js:5: cannot resolve the path compared/)
  // Read in part: nothing of these is recorded, each is reported.
  has(/partial\.js:2: cannot resolve the path compared/)
  has(/partial\.js:4: cannot resolve the paths/)
  has(/partial\.js:5: cannot read route regex .*not anchored at both ends/)
  has(/partial\.js:6: cannot read route regex .*not anchored at both ends/)
  has(/partial\.js:7: an operand of .* is part of a longer expression/)
  has(/partial\.js:8: an operand of .* is part of a longer expression/)
  has(/partial\.js:9: an operand of .* is part of a longer expression/)
  has(/partial\.js:10: an operand of .* is part of a longer expression/)
  has(/partial\.js:11: the list in .* is part of a longer expression/)
  has(/partial\.js:12: an operand of .* is part of a longer expression/)
  // Whole literals after `return`, and a fully anchored alternation, read.
  assert.deepEqual(out.atoms.filter((a) => a.file === 'partial.js').map((a) => `${a.line} ${a.path}`).sort(), ['15 /ok', '15 /r1', '15 /r2'])
})

test('the regex reader expands the forms routes use', () => {
  assert.deepEqual(regexPaths(String.raw`^\/pins(?:\/([^/]+)(?:\/(move|dismiss))?)?$`).sort(),
    ['/pins', '/pins/:p', '/pins/:p/dismiss', '/pins/:p/move'])
  assert.deepEqual(regexPaths(String.raw`^\/devices\/(\d+)\/tag$`), ['/devices/:p/tag'])
  assert.deepEqual(regexPaths(String.raw`^\/media\/([^/]+)(\/preview)?$`).sort(), ['/media/:p', '/media/:p/preview'])
  assert.throws(() => regexPaths(String.raw`^\/a(?=b)$`), /cannot read route regex/)
})

test('every route the router matches is in the fixture', () => {
  const missing = []
  const byPath = new Map()
  for (const a of exact) {
    if (!byPath.has(a.path)) byPath.set(a.path, [])
    byPath.get(a.path).push(a)
  }
  for (const [p, atoms] of byPath) {
    if (UNROUTED_REGEX_PATHS.includes(p)) continue
    // `/` is matched exactly, and stands for the static `/*` entry too.
    if (listedFor(p).length || (p === '/' && live.some((r) => r.path === '/'))) continue
    missing.push(`route ${p} (${where(atoms)}) is not in the fixture: classify it in test/integration-routes.fixture.js`)
  }
  for (const a of prefixes) {
    if (live.some((r) => r.path.startsWith(a.path) || (wild(r) && r.path.slice(0, -1) === a.path))) continue
    missing.push(`routes under ${a.path}* (${a.file}:${a.line}) are not in the fixture: classify them in test/integration-routes.fixture.js`)
  }
  for (const pr of scan.pairs) {
    if (live.some((r) => r.method === pr.method && norm(r.path) === pr.path)) continue
    missing.push(`route ${pr.method} ${pr.path} (${pr.file}:${pr.line}) is not in the fixture: classify it in test/integration-routes.fixture.js`)
  }
  // Every method a route file answers appears on one of its routes.
  for (const [file, methods] of scan.methodsByFile) {
    const owned = new Set(exact.filter((a) => a.file === file).map((a) => a.path))
    const prefixed = prefixes.filter((a) => a.file === file).map((a) => a.path)
    const listed = live.filter((r) => owned.has(norm(r.path)) || prefixed.some((x) => r.path.startsWith(x)) ||
      (wild(r) && owned.has(r.path.slice(0, -1))))
    for (const m of methods) {
      if (listed.some((r) => r.method === m)) continue
      missing.push(`${file} answers ${m} on a route the fixture lists without ${m}: find that route and classify it in test/integration-routes.fixture.js`)
    }
  }
  assert.deepEqual(missing, [])
})

test('every route in the fixture is one the router matches (planned ones excepted)', () => {
  const stale = []
  const exactPaths = new Set(exact.map((a) => a.path))
  const allMethods = new Set([...scan.methodsByFile.values()].flatMap((s) => [...s]))
  for (const r of live) {
    const key = `${r.method} ${r.path}`
    const p = norm(r.path)
    let found
    if (wild(r)) {
      const base = r.path.slice(0, -1)
      found = prefixes.some((a) => a.path === base) || exactPaths.has(base)
    } else {
      // A path a prefix guard owns with no exact route under it (an upload
      // secret) is matched by the prefix alone.
      found = exactPaths.has(p) || prefixes.some((a) => p.startsWith(a.path) &&
        !exact.some((e) => e.path.startsWith(a.path)))
    }
    if (!found) stale.push(`${key} is in the fixture but the router does not match it: remove it, or mark it planned if it is a §6 route`)
    else if (!allMethods.has(r.method)) stale.push(`${key}: no route file compares req.method to ${r.method}`)
  }
  for (const p of UNROUTED_REGEX_PATHS) {
    if (!exactPaths.has(p)) stale.push(`UNROUTED_REGEX_PATHS lists ${p}, which no route regex admits any more: remove it`)
  }
  assert.deepEqual(stale, [])
})

// Routes http.js answers itself: before the device token is read they are
// pre-auth, after it gated.
test('http.js routes are classed by where they sit against device auth', () => {
  const text = fs.readFileSync(path.join(SRC_DIR, 'http.js'), 'utf8')
  const authLine = text.split('\n').findIndex((l) => /const who = bearer\(req\) && authToken\(/.test(l)) + 1
  assert.ok(authLine > 0, 'http.js: the device auth line moved; update this test')
  const wrong = []
  for (const a of exact.filter((x) => x.file === 'http.js')) {
    const want = a.line < authLine ? 'pre-auth' : 'gated'
    for (const r of listedFor(a.path)) {
      if (r.class !== want) wrong.push(`${r.method} ${r.path} is ${r.class} in the fixture, but http.js:${a.line} matches it ${want === 'gated' ? 'after' : 'before'} device auth`)
    }
  }
  assert.deepEqual(wrong, [])
})
