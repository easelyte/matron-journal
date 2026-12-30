export const PRIVATE_ADDRESS = '‹private address›'

// Keep in step with the bridge's viewer-link-redaction.js privateRoute.
const viewerRoute = /\/(?:l|secret|sensitive(?:-download)?)(?=[/?#]|$)/i
const signedQuery = /[?&#](?:access[_-]?token|token|key|auth|authorization|signature|sig|expires|api_?key|client_secret|password|jwt|id_token|session[_-]?token|rlkey|x-amz-[\w-]+|x-goog-[\w-]+)=/i
const publicTarget = /^(?:https?:|mailto:|tel:|#)/i
const privateWeb = text => (/[?&]code=/i.test(text) && /\/(?:reset|oauth\/callback)\?/i.test(text)) ||
  (/[?&]hm=/i.test(text) && /\/attachments\//i.test(text))
const localPath = /(?:^|[([=:*|,~→“‘«{;&])(?:~\/|\.\.?\/|[a-z]:\/|\/(?!\/))[^\s)\]]/i
// A folder at the root of a disk counts after anything but a letter or digit.
// Any other path counts after non-ASCII punctuation, such as a dash. A closing
// quote is left out: “yes”/no is no path.
const rootPath = /(?<![\p{L}\p{N}])\/(?:home|users|root|etc|var|tmp|srv|opt|mnt|usr)\/[^\s)\]]/iu
const symbolPath = /(?![\x00-\x7f]|\p{Pf})[\p{P}\p{Sm}]\/[\w.][^\s/]*\/[\w.]/u
// The same after an emoji, another picture or a hidden character. Signs that
// belong to words and numbers, such as ° and ™, don't count.
const picturePath = /(?![°©®™℃℉№])[\p{So}\p{EMod}\p{Cf}\p{DI}\u20e3](?:\.\.?)?\/[\w.][^\s/]*\/[\w.]/u
const homeVariable = /\$(?:HOME|\{HOME\})\//
// Web addresses, with or without a scheme. Their paths are not local ones.
const webAddress = /(?:https?:\/\/|(?<![a-z0-9.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/)[\w.~:/?#@!$&'()*+,;=%[\]-]*/gi
// The same, with pictures in the path.
const pictureAddress = new RegExp(webAddress.source.slice(0, -'-]*'.length) + '\\p{So}\\p{EMod}\\u200d\\ufe0f\\u20e3-]*', 'giu')
const regexLiteral = /^\/(?=[^/]*[+*?^$[\]])[^/]*\/[a-z]*$/i
const isLocalPath = text => {
  if (localPath.test(text) || homeVariable.test(text)) return true
  const rest = text.replace(webAddress, 'x')
  return rootPath.test(rest) || symbolPath.test(rest) || picturePath.test(text.replace(pictureAddress, 'x'))
}
const internalHost = /^(?:localhost|.*\.(?:localhost|local|internal|lan|corp|home\.arpa|ts\.net)|\d+\.\d+\.\d+\.\d+)$/i
const entities = { amp: '&', apos: "'", bsol: '\\', colon: ':', equals: '=', gt: '>', lt: '<',
  newline: '\n', num: '#', percnt: '%', period: '.', quest: '?', quot: '"', sol: '/', tab: '\t' }

export const decodeEntities = text => text.replace(/&#(?:x([\da-f]{1,6})|(\d{1,7}));?|&([a-z]+);/gi, (whole, hex, decimal, name) => {
  if (name) return Object.hasOwn(entities, name.toLowerCase()) ? entities[name.toLowerCase()] : whole
  const code = hex ? parseInt(hex, 16) : Number(decimal)
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
})

function decodePercent(run) {
  try { return decodeURIComponent(run) }
  catch {
    // Invalid UTF-8 cannot hide an ASCII route or scheme delimiter.
    return run.replace(/%([\da-f]{2})/gi, (whole, hex) => {
      const code = parseInt(hex, 16)
      return code <= 0x7f ? String.fromCharCode(code) : whole
    })
  }
}

function normalize(token) {
  let text = token
  // Return null for unusually deep escaping, so a private address never
  // becomes eligible to cross just because it has another encoding layer.
  for (let pass = 0; pass < 8; pass++) {
    const next = decodeEntities(text.replace(/\\u([\da-f]{4})|\\x([\da-f]{2})/gi,
      (_, unicode, hex) => String.fromCharCode(parseInt(unicode ?? hex, 16)))
      .replace(/(?:%[\da-f]{2})+/gi, decodePercent))
    if (text === next) return text.replace(/\\+/g, (run, offset) => /[!"#$%&'()*+,./:;<=>?@[\]^_`{|}~-]/.test(text[offset + run.length] ?? '') ? '' : '/'.repeat(Math.min(run.length, 2)))
      .replace(/[\r\n\t]/g, '')
    text = next
  }
  return null
}

export function makeShareFilter(origins = []) {
  const hosts = origins.flatMap(origin => {
    try { return [new URL(origin.includes('://') ? origin : `https://${origin}`).hostname.replace(/\.$/, '')] }
    catch { return [] }
  })

  const blockedHost = host => internalHost.test(host) || hosts.some(parent => host === parent || host.endsWith('.' + parent))
  function privateAddress(candidate, code) {
    const normalized = normalize(candidate)
    if (normalized === null) return true
    let end = normalized.length
    while (end && '>)]},.;*_~|'.includes(normalized[end - 1])) end--
    const text = normalized.slice(0, end).replace(/^[<(]+/, '')
    if (/\b(?:matron|file|attachment|blob|javascript|data):(?=\S)|#files=/i.test(text) ||
      viewerRoute.test(text) || signedQuery.test(text) || privateWeb(text) ||
      /(?:https?:)?\/\/\[[\da-f:.]+\]/i.test(normalized)) return true
    // Recognizable regex literals are code, including ones with slash delimiters.
    if (isLocalPath(text) && !(code && regexLiteral.test(text))) return true
    for (const match of text.matchAll(/(?:https?:\/{0,2}|\/\/|www\.)([^\s/?#<>()[\]"']+)/gi)) {
      try {
        const { hostname, username, password } = new URL(`https://${match[1]}`)
        if (username || password || !hostname.includes('.') || blockedHost(hostname.replace(/\.$/, ''))) return true
      } catch { /* Punctuation next to an address can invalidate the candidate. */ }
    }
    // A configured journal/viewer host written without a scheme.
    const host = /(?:^|[=(*_~|@])([a-z0-9.-]+)(?::\d+)?(?:[/?#*~|]|$)/gi
    for (const [, value] of text.matchAll(host)) {
      const hostname = value.toLowerCase().replace(/\.$/, '')
      if (blockedHost(hostname)) return true
    }
    return false
  }

  function redact(source, code = false) {
    // Keep split addresses together within a paragraph, ending the token
    // before a blank line or heading.
    return source.replace(/(?:[^\s<>"'`]|\t|\r?\n(?![ \t]*(?:\r?\n|#(?:[ \t]|#)))|\r(?!\n|[ \t]*(?:\r|#(?:[ \t]|#))))+/g, (token, offset) => {
      if (source[offset - 1] === '<' && /^\/[a-z][\w:-]*$/i.test(token.trimEnd()) &&
          /^\s*>/.test(source.slice(offset + token.length))) return token
      if (!code && token.startsWith('|')) return token.split('|').map(cell => redact(cell)).join('|')
      const parts = token.split(/([\t\r\n]+)/)
      let changed = false
      for (let i = 0; i < parts.length; i += 2) {
        if (!privateAddress(parts[i], code)) continue
        changed = true
        parts[i] = PRIVATE_ADDRESS
        if (/^(?:[/?&#]|%[\da-f]{2})/i.test(parts[i + 2] ?? '')) parts[i + 1] = parts[i + 2] = ''
      }
      return changed ? parts.join('') : parts.length > 1 && privateAddress(token, code) ? PRIVATE_ADDRESS : token
    })
  }

  function prose(text) {
    // Pair parentheses once, including nested parentheses in file names.
    const opens = [], ends = new Map()
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\\') i++
      else if (text[i] === '(') opens.push(i)
      else if (text[i] === ')' && opens.length) ends.set(opens.pop(), i)
    }
    let from = 0, scanned = 0
    const parts = []
    for (const { index } of text.matchAll(/\]\(/g)) {
      if (index < scanned) continue
      const end = ends.get(index + 1)
      if (end === undefined) continue
      const target = text.slice(index + 2, end).trimStart()
      const url = /^(?:<([^<>]*)>|([^\s]+))/.exec(target)
      const address = url?.[1] ?? url?.[2] ?? ''
      scanned = end + 1
      if (publicTarget.test(normalize(address) ?? '') && redact(address) === address) continue
      parts.push(text.slice(from, index + 1))
      from = scanned
    }
    const definitions = /^([ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)*\[(?!\^)[^\]\n]+\]:)(?:[ \t]*\r?\n)?[ \t]*(?:<([^<>\r\n]+)>|([^\s<>]+))(?:[ \t]+(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\((?:\\.|[^()\\\r\n])*\)))?[ \t]*(?=\r?$)/gm
    const withDefinitions = (parts.join('') + text.slice(from)).replace(definitions, (line, label, enclosed, bare) => {
      const address = enclosed ?? bare
      if (publicTarget.test(normalize(address) ?? '') && redact(address) === address) return line
      const gap = /\s/.test(line[label.length]) ? ' ' : ''
      return label + gap + PRIVATE_ADDRESS
    })
    return redact(withDefinitions)
  }

  function inline(text) {
    const ticks = [...text.matchAll(/`+/g)]
    const next = new Map(), closing = new Map(), parts = []
    for (const { index, 0: run } of ticks.reverse()) {
      closing.set(index, next.get(run.length))
      next.set(run.length, index)
    }
    let from = 0
    for (const { index, 0: run } of ticks.reverse()) {
      const end = closing.get(index)
      if (index < from || end === undefined) continue
      parts.push(prose(text.slice(from, index)), redact(text.slice(index, end + run.length), true))
      from = end + run.length
    }
    return parts.join('') + prose(text.slice(from))
  }
  return (source, markdown = false) => {
    if (!markdown) return redact(source)
    const parts = []
    let from = 0, fence
    for (const match of source.matchAll(/^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)(?:\n|$)/gm)) {
      const [line, marks, rest] = match
      if (!fence && marks[0] === '`' && rest.includes('`')) continue
      if (fence && (fence[0] !== marks[0] || marks.length < fence.length || rest.trim())) continue
      parts.push(fence ? redact(source.slice(from, match.index), true) : inline(source.slice(from, match.index)), redact(line))
      from = match.index + line.length
      fence = fence ? null : marks
    }
    return parts.join('') + (fence ? redact(source.slice(from), true) : inline(source.slice(from)))
  }
}
