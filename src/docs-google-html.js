import { micromark, parse, postprocess, preprocess } from 'micromark'
import { gfmAutolinkLiteral, gfmAutolinkLiteralHtml } from 'micromark-extension-gfm-autolink-literal'
import { gfmStrikethrough, gfmStrikethroughHtml } from 'micromark-extension-gfm-strikethrough'
import { gfmTable, gfmTableHtml } from 'micromark-extension-gfm-table'
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item'
import { defaultTreeAdapter as tree, parseFragment, serialize } from 'parse5'
import { SaxesParser } from 'saxes'
import { blocks } from './docs-google-compare.js'
import { PAYLOAD_MAX, refuse } from './docs-google-wire.js'

const extensions = [gfmAutolinkLiteral(), gfmStrikethrough(), gfmTable(), gfmTaskListItem()]
const htmlExtensions = [gfmAutolinkLiteralHtml(), gfmStrikethroughHtml(), gfmTableHtml(), {
  enter: {
    htmlFlow() {
      this.lineEndingIfNeeded()
      this.tag('<p>')
      this.setData('slurpAllLineEndings')
    },
  },
  exit: {
    htmlFlow() { this.tag('</p>') },
    taskListCheckValueChecked() { this.raw('<span data-task="☑"></span>') },
    taskListCheckValueUnchecked() { this.raw('<span data-task="☐"></span>') },
  },
}]

const HTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'
const TAGS = new Set(('p h1 h2 h3 h4 h5 h6 ul ol li blockquote pre code hr table thead tbody tr th td ' +
  'strong em del a br').split(' '))
const ELEMENTS = new Set(('svg g defs title desc path rect circle ellipse line polyline polygon text tspan ' +
  'linearGradient radialGradient stop clipPath marker').split(' '))
const RENDERABLE = new Set('path rect circle ellipse line polyline polygon text tspan'.split(' '))
const RESOURCE = new Set('defs linearGradient radialGradient clipPath marker'.split(' '))
const ATTRIBUTES = new Set(('id aria-label role x y x1 y1 x2 y2 cx cy r rx ry fx fy fr dx dy rotate width height viewBox ' +
  'preserveAspectRatio d points pathLength transform gradientUnits gradientTransform spreadMethod offset clipPathUnits ' +
  'markerWidth markerHeight markerUnits refX refY orient textLength lengthAdjust').split(' '))
const PRESENTATION = new Set(('fill fill-opacity fill-rule stroke stroke-opacity stroke-width stroke-linecap stroke-linejoin ' +
  'stroke-dasharray stroke-dashoffset stroke-miterlimit opacity color font-family font-size font-weight font-style ' +
  'text-anchor dominant-baseline alignment-baseline letter-spacing word-spacing text-decoration stop-color stop-opacity ' +
  'clip-path clip-rule marker-start marker-mid marker-end visibility display vector-effect').split(' '))
const REFERENCES = {
  fill: ['linearGradient', 'radialGradient'], stroke: ['linearGradient', 'radialGradient'],
  'clip-path': ['clipPath'], 'marker-start': ['marker'], 'marker-mid': ['marker'], 'marker-end': ['marker'],
}
const identifier = /^[a-zA-Z_][\w.-]*$/
const SVG_MAX_BYTES = 32 * 1024
const MAX_SIDE = 2048
const MAX_PIXELS = 2 * 1024 * 1024
const MAX_DRAWINGS = 8
const unsupported = () => refuse(400, 'unsupported_content')
const tooLarge = () => refuse(413, 'too_large', { limit: PAYLOAD_MAX })
const attr = (node, name) => node.attrs.find(a => a.name === name)
const xml = value => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c])

// Use the browser's root and namespace rules, then rebuild a restricted XML tree for the native renderer.
function checkedSvg(source) {
  if (!source.isWellFormed() || Buffer.byteLength(source) > SVG_MAX_BYTES) unsupported()
  const stack = [], chunks = [], ids = new Map(), references = []
  let elements = 0, rootAttrs
  const parser = new SaxesParser({ xmlns: true })
  parser.on('error', unsupported)
  parser.on('doctype', unsupported)
  parser.on('processinginstruction', unsupported)
  parser.on('opentag', tag => {
    const root = stack.length === 0
    if (++elements > 512 || stack.length >= 32 || (root ? rootAttrs || tag.local !== 'svg' : tag.local === 'svg') ||
        !ELEMENTS.has(tag.local) || tag.prefix || (tag.uri !== SVG_NS && tag.uri !== '')) unsupported()
    const attributes = Object.values(tag.attributes)
    if (attributes.length > 40 || (!root && tag.uri !== stack[0].uri)) unsupported()
    const attrs = new Map(), styles = new Map()
    const inResource = RESOURCE.has(tag.local) || stack.some(parent => RESOURCE.has(parent.local))
    for (const { name, prefix, value } of attributes) {
      if (root && name === 'xmlns' && value === SVG_NS) continue
      if (prefix || value.length > 8192) unsupported()
      if (name === 'style') {
        for (const declaration of value.split(';').map(d => d.trim()).filter(Boolean)) {
          const match = /^([a-z-]+)\s*:\s*(\S.*)$/.exec(declaration)
          if (!match || !PRESENTATION.has(match[1])) unsupported()
          styles.set(match[1], match[2])
        }
      } else {
        if (!ATTRIBUTES.has(name) && !PRESENTATION.has(name)) unsupported()
        attrs.set(name, value)
      }
    }
    for (const [name, value] of styles) attrs.set(name, value)
    for (const [name, value] of attrs) {
      if (name === 'id') {
        if (!identifier.test(value) || ids.has(value)) unsupported()
        ids.set(value, tag.local)
      }
      const reference = /^url\(\s*#([a-zA-Z_][\w.-]*)\s*\)$/.exec(value)
      if (reference) {
        if (inResource || !RENDERABLE.has(tag.local) || !Object.hasOwn(REFERENCES, name)) unsupported()
        references.push([name, reference[1]])
      } else if (PRESENTATION.has(name) && (!/^[\w\s#.,%+'"-]*(?:(?:rgb|rgba|hsl|hsla)\([0-9.,% +\/-]+\))?$/i.test(value) ||
          /\burl\b/i.test(value))) unsupported()
    }
    if (root) {
      rootAttrs = attrs
      chunks.push(null)
    } else chunks.push(openTag(tag.local, attrs))
    stack.push(tag)
  })
  parser.on('closetag', tag => {
    stack.pop()
    chunks.push(`</${tag.local}>`)
  })
  const addText = value => { if (stack.length) chunks.push(xml(value)) }
  parser.on('text', addText)
  parser.on('cdata', addText)
  parser.write(source.trim()).close()

  if (!rootAttrs || references.some(([name, id]) => !REFERENCES[name].includes(ids.get(id)))) unsupported()
  const value = rootAttrs.get('viewBox')
  const viewBox = value?.trim().split(/[\s,]+/).map(Number)
  if (value !== undefined && (viewBox.length !== 4 || !viewBox.every(Number.isFinite) ||
      viewBox[2] <= 0 || viewBox[3] <= 0)) unsupported()
  const width = dimension(rootAttrs.get('width'), viewBox?.[2] ?? 300)
  const height = dimension(rootAttrs.get('height'), viewBox?.[3] ?? 150)
  if (Math.ceil(width) * Math.ceil(height) > MAX_PIXELS) unsupported()
  rootAttrs.set('xmlns', SVG_NS)
  rootAttrs.set('width', String(width))
  rootAttrs.set('height', String(height))
  chunks[0] = openTag('svg', rootAttrs)
  return chunks.join('')
}

function openTag(name, attrs) {
  return `<${name}${[...attrs].map(([key, value]) => ` ${key}="${xml(value)}"`).join('')}>`
}

function dimension(value, fallback) {
  if (value !== undefined && !/^\s*(?:\d+(?:\.\d*)?|\.\d+)(?:px)?\s*$/.test(value)) unsupported()
  const pixels = value === undefined ? fallback : Number.parseFloat(value)
  if (!(pixels >= 1 && pixels <= MAX_SIDE)) unsupported()
  return pixels
}

async function drawing(source) {
  const svg = checkedSvg(source)
  let result
  try {
    const { default: sharp } = await import('sharp')
    result = await sharp(Buffer.from(svg), { density: 72, limitInputPixels: MAX_PIXELS, failOn: 'warning' })
      .timeout({ seconds: 2 }).png({ compressionLevel: 9, adaptiveFiltering: false }).toBuffer({ resolveWithObject: true })
  } catch {
    unsupported()
  }
  const { width, height } = result.info
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) unsupported()
  return [
    { name: 'src', value: `data:image/png;base64,${result.data.toString('base64')}` },
    { name: 'alt', value: 'Drawing' }, { name: 'width', value: String(width) }, { name: 'height', value: String(height) },
  ]
}

// Preserve footnote-looking definitions as text, and catch images before redaction can remove their destinations.
function literalMarkdown(source, checkImages) {
  if (!source.includes('[^') && !(checkImages && source.includes('!['))) return source
  const events = postprocess(parse({ extensions }).document().write(preprocess()(source, 'utf8', true)))
  const positions = []
  for (const [phase, token] of events) {
    if (phase !== 'enter') continue
    if (checkImages && token.type === 'image') unsupported()
    if (token.type === 'definition' && source.startsWith('[^', token.start.offset)) positions.push(token.start.offset)
  }
  for (const offset of positions.reverse()) source = source.slice(0, offset) + '\\' + source.slice(offset)
  return source
}

function allowedLink(href) {
  if (!href || !/^(?:https?:\/\/|mailto:)/i.test(href)) return false
  try {
    const url = new URL(href)
    return url.protocol === 'mailto:' ? !!url.pathname : !!url.hostname && !url.username && !url.password
  } catch { return false }
}

const MAX_NESTING = 50
const MAX_CELLS = 5000
const MAX_COLUMNS = 100
const MAX_COST = 100
const containers = /^(?:\s*(?:>|[-+*](?=\s|$)|\d{1,9}[.)](?=\s|$)))+/

// Refuses documents the parser would take too long on. Nesting and table size
// have their own limits. The rest is an estimate in milliseconds, dominated by
// the parser's quadratic parts: emphasis, brackets, unclosed code and other
// symbols within one paragraph, very long paragraphs, separate quotes and
// underlined headings, and link definitions. Ordinary documents stay far below it.
function checkShape(source) {
  const all = blocks(source)
  if (!all) tooLarge()
  // Raw HTML can hide where a code block really ends.
  const plainCode = !/^[ \t>]*<(?:pre|script|style|textarea|[!?])/im.test(source)
  let cells = 0, marks = 0, sections = 0, definitions = 0, brackets = 0, last = null
  let cost = all.length / 40, row = null, column = 0
  for (const line of source.split('\n')) {
    cost += 1 / 100
    if (/^[^a-z]*(?:```|~~~)/i.test(line)) sections++
  }
  const paragraphs = []
  for (const { kind, raw, start, end, depth } of all) {
    if (kind === 'cell') {
      column = start === row ? column + 1 : 1
      row = start
      if (++cells > MAX_CELLS || column > MAX_COLUMNS) tooLarge()
    }
    marks += depth
    if (kind === 'code' && plainCode) continue
    // Quote and HTML lines right after another line can continue its paragraph.
    const joins = kind === 'structure' && start === last?.end + 1
    const quote = kind === 'structure' && raw.trimStart()[0] === '>'
    if (quote || kind === 'list') for (const line of raw.split('\n')) {
      const prefix = containers.exec(line)?.[0] ?? ''
      if (/^(?:[-*]\s*){3,}$/.test(line.trim())) continue
      const count = prefix.match(/[^\s\d]/g)?.length ?? 0
      // Inside a quote, deeper lists only show in the indentation.
      const indented = quote && /[-+*.)]$/.test(prefix) ? Math.max(...prefix.match(/\s*/g).map(gap => gap.length)) >> 1 : 0
      if (depth + count + indented > MAX_NESTING) tooLarge()
      marks += count
    }
    if (kind === 'heading' && raw.includes('\n') || quote && !joins) sections++
    for (const line of raw.split('\n')) if (/^[\s>]*(?:=+\s*$|-+\s*$|<)/.test(line) || /[=-]{3}\s*$/.test(line)) sections++
    if (/^\s*\[[^\]]*\]:/.test(raw)) definitions += raw.split(']:').length - 1
    if (!joins) paragraphs.push(last = { runs: 0, scans: 0, links: 0, code: 0, lines: 0, length: 0, open: new Set(), end })
    last.end = end
    last.length += raw.length
    last.runs += raw.match(/\*{1,2}|~+|!?\[|\]|(?<![\p{L}\p{N}_])_{1,2}|_{1,2}(?![\p{L}\p{N}])/gu)?.length ?? 0
    last.scans += raw.match(/\]\(\s*[<"'(]|[<&!\\]/g)?.length ?? 0
    for (const [ticks] of raw.matchAll(/`+/g)) {
      last.code++
      if (!last.open.delete(ticks.length)) last.open.add(ticks.length)
    }
    last.links += raw.match(/@|www\.|https?:/gi)?.length ?? 0
    last.lines += raw.split('\n').length
  }
  for (const { runs, scans, links, code, lines, length, open } of paragraphs) {
    brackets += runs
    cost += runs * (runs + scans + links + code) / 4000 + links / 20 +
      (scans + open.size + (runs && links)) * length / 50_000 + code * length / 500_000 + lines ** 2 / 60_000
  }
  cost += marks / 200 + sections ** 2 / 6000 + definitions * (definitions + brackets) / 120_000
  if (source.includes('[^') || source.includes('![')) cost *= 2
  if (cost > MAX_COST) tooLarge()
}

export async function renderGoogleHtml(source, { filter = s => s, drawings = new Map() } = {}) {
  checkShape(source)
  const filtered = filter(source)
  if (source !== filtered) literalMarkdown(source, true)
  const fragment = parseFragment(micromark(literalMarkdown(filtered, false), { extensions, htmlExtensions }), { scriptingEnabled: false })
  let drawingCount = 0, drawingBytes = 0

  async function visit(parent) {
    for (const node of [...parent.childNodes]) {
      if (node.nodeName === '#text') continue
      const tag = node.tagName
      const checkbox = tag === 'span' && attr(node, 'data-task')?.value
      if (checkbox === '☐' || checkbox === '☑') {
        const next = parent.childNodes[parent.childNodes.indexOf(node) + 1]
        if (next?.nodeName === '#text') next.value = next.value.replace(/^[ \t]/, '')
        tree.insertTextBefore(parent, checkbox + ' ', node)
        tree.detachNode(node)
        continue
      }
      if (node.namespaceURI !== HTML_NS || !TAGS.has(tag)) unsupported()
      const code = tag === 'pre' && node.childNodes[0]
      if (code?.tagName === 'code' && attr(code, 'class')?.value === 'language-svg') {
        if (++drawingCount > MAX_DRAWINGS) unsupported()
        const source = code.childNodes.map(n => n.value).join('').trim()
        if (!drawings.has(source)) drawings.set(source, drawing(source))
        const attrs = await drawings.get(source)
        drawingBytes += attrs[0].value.length
        if (drawingBytes > PAYLOAD_MAX) tooLarge()
        node.nodeName = node.tagName = 'p'
        node.attrs = []
        tree.detachNode(code)
        tree.appendChild(node, tree.createElement('img', HTML_NS, attrs))
        continue
      }
      if (tag === 'a') {
        const href = attr(node, 'href')
        await visit(node)
        if (!allowedLink(href?.value)) {
          for (const child of [...node.childNodes]) {
            tree.detachNode(child)
            tree.insertBefore(parent, child, node)
          }
          tree.detachNode(node)
        } else node.attrs = [href]
        continue
      }
      node.attrs = node.attrs.filter(({ name, value }) =>
        (tag === 'ol' && name === 'start' && /^(?:0|[2-9]|[1-9]\d+)$/.test(value)) ||
        ((tag === 'th' || tag === 'td') && name === 'align' && ['left', 'center', 'right'].includes(value)))
      await visit(node)
    }
  }

  await visit(fragment)
  const html = serialize(fragment)
  if (Buffer.byteLength(html) > PAYLOAD_MAX) tooLarge()
  return html
}
