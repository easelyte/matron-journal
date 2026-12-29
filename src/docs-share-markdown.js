const HIDDEN = '‹private address›'

// Keep in step with the bridge's viewer-link-redaction.js privateRoute.
const viewerRoute = /\/(?:l|secret|sensitive(?:-download)?)(?=[/?#]|$)/i
const journalRoute = /(?:^|[([=])\/(?:api|conversations|docs|media|files|items|missions|projects|shared-with-me|private|attachments)(?=[/?#]|$)/i
const signedQuery = /[?&#](?:access[_-]?token|token|key|auth|authorization|signature|sig|expires|x-amz-[\w-]+|x-goog-[\w-]+)=/i
const relativeTarget = /^(?!#)[^:/?#\s]+(?:\/[^/]+)*$/
const localPath = /(?:^|[([=])(?:~\/|\.\.?\/|[a-z]:\/|\/(?!\/))[^\s)\]]/i
const entities = { amp: '&', apos: "'", bsol: '\\', colon: ':', equals: '=', gt: '>', lt: '<',
  newline: '\n', num: '#', percnt: '%', period: '.', quest: '?', quot: '"', sol: '/', tab: '\t' }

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
    const next = text.replace(/\\u([\da-f]{4})|\\x([\da-f]{2})/gi,
      (_, unicode, hex) => String.fromCharCode(parseInt(unicode ?? hex, 16)))
      .replace(/(?:%[\da-f]{2})+/gi, decodePercent)
      .replace(/&#(?:x([\da-f]{1,6})|(\d{1,7}));?|&([a-z]+);/gi, (whole, hex, decimal, name) => {
        if (name) return Object.hasOwn(entities, name.toLowerCase()) ? entities[name.toLowerCase()] : whole
        const code = hex ? parseInt(hex, 16) : Number(decimal)
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
      })
    if (text === next) return text.replace(/\\+(?=[!"#$%&'()*+,./:;<=>?@[\]^_`{|}~-])/g, '')
      .replace(/[\r\n\t]/g, '').replaceAll('\\', '/')
    text = next
  }
  return null
}

export function makeShareFilter(origins = []) {
  const hosts = new Set(origins.flatMap(origin => {
    try { return [new URL(origin.includes('://') ? origin : `https://${origin}`).hostname.replace(/\.$/, '')] }
    catch { return [] }
  }))

  function privateAddress(candidate) {
    // Drop surrounding Markdown punctuation for route tests, including a
    // closing paren on a target with no query or trailing slash.
    const normalized = normalize(candidate)
    if (normalized === null) return true
    const text = normalized.replace(/^[<(]+|[>)\]},.;]+$/g, '')
    if (/\b(?:matron|file|attachment|blob|javascript|data):(?=\S)|#files=/i.test(text) ||
      viewerRoute.test(text) || journalRoute.test(text) || localPath.test(text) || signedQuery.test(text) ||
      /(?:https?:)?\/\/\[[\da-f:.]+\]/i.test(normalized)) return true
    const target = /\]\(<?([^()<>]+)>?\)/.exec(normalized)
    if (target && relativeTarget.test(target[1])) return true
    for (const match of text.matchAll(/(?:https?:\/{0,2}|\/\/|www\.)([^\s/?#<>()[\]"']+)/gi)) {
      try {
        const { hostname, username, password } = new URL(`https://${match[1]}`)
        if (username || password || !hostname.includes('.') || hosts.has(hostname.replace(/\.$/, '')) ||
            /^(?:localhost|.*\.(?:localhost|local|internal)|\[.*\]|\d+\.\d+\.\d+\.\d+)$/i.test(hostname)) return true
      } catch { /* Punctuation next to an address can invalidate the candidate. */ }
    }
    // A configured journal/viewer host written without a scheme.
    const host = /(?:^|[=(])([\w.-]+)(?::\d+)?(?:[/?#]|$)/gi
    return [...text.matchAll(host)].some(match => hosts.has(match[1].toLowerCase().replace(/\.$/, '')))
  }

  function redactToken(token) {
    if (!privateAddress(token)) return token
    const link = /^(.*?\]\()(.*?)(\).*)$/s.exec(token)
    if (link && !privateAddress(link[1]) && !privateAddress(link[3])) return link[1] + HIDDEN + link[3]
    return HIDDEN
  }

  return (source, markdown = false) => {
    // Browser URL parsing ignores tabs and line breaks inside a destination.
    // Review the joined token too, while keeping unrelated lines intact
    // whenever each private address can be located independently.
    const redacted = source.replace(/(?:[^\s<>"'`]|[\t\r\n])+/g, (token, offset) => {
      // XML closing tags are part of the drawing, even when the element
      // name also looks like an absolute path.
      if (source[offset - 1] === '<' && /^\/[a-z][\w:-]*$/i.test(token) &&
          /^\s*>/.test(source.slice(offset + token.length))) return token
      if (!privateAddress(token)) return token.split(/([\t\r\n]+)/)
        .map((part, i) => i % 2 ? part : redactToken(part)).join('')
      const parts = token.split(/([\t\r\n]+)/)
      const redacted = parts.map((part, i) => i % 2 ? part : redactToken(part))
      if (redacted.join('') === token) return redactToken(token)
      for (let i = 0; i + 2 < parts.length; i += 2) {
        if (redacted[i] !== parts[i] && /^(?:[/?&#]|%[\da-f]{2})/i.test(parts[i + 2])) {
          redacted[i + 1] = redacted[i + 2] = ''
        }
      }
      return redacted.join('')
    })
    if (!markdown) return redacted
    return redacted
      .replace(/^([ \t]{0,3}\[[^\]\n]+\]:)[ \t]*<?([^\s<>]+)>?[^\n]*$/gm,
        (line, label, url) => relativeTarget.test(normalize(url) ?? '') ? `${label} ${HIDDEN}` : line)
      .replace(/^([ \t]{0,3}\[[^\]\n]+\]:)[ \t]*<?‹private address›>?[^\n]*$/gm, '$1 ‹private address›')
      .replace(/\]\(<([^<>\n]+)>[ \t]*\)/g,
        (link, url) => relativeTarget.test(normalize(url) ?? '') ? ']' : link)
      .replace(/\]\(<?‹private address›>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^\n]*?\)))?[ \t]*\)/g, ']')
      .replace(/(^|[^\\])((?:\\\\)*)!\[/g, '$1$2\\![')
  }
}
