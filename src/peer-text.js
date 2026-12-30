import { sessionShortFromTitle } from './room-title.js'
import { NONCHARACTER } from './federation-json.js'

// Bounds a sanitised device name wherever one is handed to a client — the
// `from_name` embedded in a consent card (ws.js) and the names on
// GET /agent-chat/pending (http.js). Lives here, beside the sieve it is
// always applied with, so the two surfaces cannot drift to different caps.
export const PEER_NAME_CAP = 80

// Flatten peer-written text to one safe line before storing or publishing
// it in the journal's own voice. A remote agent writes from_name/topic/
// justification; a '\n' in any of them is line forgery in the user's chat,
// not cosmetics. Mirror of matron-bridge lib/peer-text.js peerField —
// hand-synced copy, same stance as matron-admin's isValidServerUrl.
export function sanitizePeerText(value, max) {
  if (value == null) return ''
  return String(value)
    .replace(/\p{Cs}/gu, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/\p{Cs}$/u, '')
}
// For text shown on a consent card (an agent-room invite/join justification).
// sanitizePeerText leaves Unicode format characters alone, so a justification
// of only zero-width spaces passes the empty check and renders as a blank
// card, and a bidi override can reorder the text around it. Strip \p{Cf}
// first, keeping U+200C/U+200D (ZWNJ, ZWJ): emoji such as a ZWJ sequence need
// the joiner. The England, Scotland and Wales flags are the only place emoji
// tag characters (U+E0020-E007F) are kept: they are invisible anywhere else,
// so any other run could carry hidden text.
// Format-character stripping is specific to consent text.
const FLAG = '\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}'
const CARD_HIDDEN = new RegExp(`(${FLAG})|(?![\u200c\u200d])[\\p{Cf}\\p{Cs}\u{e0000}-\u{e007f}]`, 'gu')
const BODY_HIDDEN = new RegExp(`(${FLAG})|(?![\n\t\u200c\u200d])[\\p{Cc}\\p{Cf}\\p{Cs}\u{e0000}-\u{e007f}]`, 'gu')
const BLANK_TEXT = /^[\s\p{Default_Ignorable_Code_Point}]*$/u

export function sanitizeConsentText(value, max) {
  if (value == null) return ''
  // The cut can fall inside a flag.
  const text = sanitizePeerText(String(value).replace(CARD_HIDDEN, '$1'), max).replace(CARD_HIDDEN, '$1')
  return BLANK_TEXT.test(text) ? '' : text
}
// Peer text placed inside markdown the journal writes in its own voice (a
// consent item's body): the characters that would bold, link, image-load or
// close a code span from inside the sentence around it are dropped.
export const plainText = (s) => String(s ?? '').replace(/[*_`~[\]()<>!#|\\"]/g, '')

// Bound chat titles used as a participant name and the topic beside them.
export const CARD_TITLE_MAX_CHARS = 120
export const INVITE_TOPIC_MAX_CHARS = 200

export function chatConsentNames(card) {
  const clean = (value) => plainText(value).replace(/\s+/g, ' ').trim()
  const chat = (value) => {
    const title = sanitizeConsentText(value, CARD_TITLE_MAX_CHARS)
    const short = sessionShortFromTitle(title)
    return clean(short ? title.slice(title.indexOf(`[${short}] `) + short.length + 3) : title)
  }
  const fromBox = clean(sanitizeConsentText(card.from_name, PEER_NAME_CAP))
  const toBox = clean(sanitizeConsentText(card.to_name, PEER_NAME_CAP))
  const fromChat = chat(card.from_convo_title)
  const toChat = chat(card.to_convo_title)
  const join = card.request === 'join'
  return {
    fromBox, toBox, fromChat, toChat, join,
    from: fromChat || fromBox || 'A computer',
    to: toChat || toBox || (join ? "the chat's owner" : 'A computer'),
    topic: clean(sanitizeConsentText(card.topic, INVITE_TOPIC_MAX_CHARS)),
  }
}

export function chatConsentHeadline(names, name = (s) => s, subject = (s) => s) {
  const { from, to, toChat, toBox, topic, join } = names
  const destination = join && !toChat ? (toBox ? `${name(to)}'s chat` : 'this chat') : name(to)
  return `${name(from)} wants to ${join ? 'join' : 'chat with'} ${destination}${topic ? `: ${subject(topic)}` : ''}`
}

export const MESSAGE_BODY_MAX = 16000
export const MESSAGE_LINES_MAX = 300
const CUT_MARKER = '… (cut: too long)'
const NONCHARACTERS = new RegExp(NONCHARACTER.source, 'g')
const LINE_ENDS = /\r\n?|[\v\f\u0085\u2028\u2029]/g

// Letters of the scripts whose spelling uses joiners: Arabic and Persian,
// Syriac, Mongolian and the Indic ones.
const JOINED = String.raw`[[[\p{L}\p{M}]&&[\p{scx=Arab}\p{scx=Syrc}\p{scx=Mong}\p{scx=Deva}\p{scx=Beng}\p{scx=Guru}\p{scx=Gujr}` +
  String.raw`\p{scx=Orya}\p{scx=Taml}\p{scx=Telu}\p{scx=Knda}\p{scx=Mlym}\p{scx=Sinh}]]--\p{DI}]`
const PICTURE = String.raw`\p{Extended_Pictographic}`
// Any character that shows nothing, unless an emoji or a joined script needs
// it right there.
const INVISIBLE = new RegExp(`(${FLAG})|[[\\p{Cc}\\p{Cf}\\p{Cs}\\p{DI}]--[\\n\\t]](?<!` + [
  `${PICTURE}\\ufe0f`, '[0-9#*]\\ufe0f(?=\\u20e3)', `${PICTURE}[\\ufe0f\\p{EMod}]?\\u200d(?=${PICTURE})`,
  `${JOINED}\\u200d`, `${JOINED}\\u200c(?=${JOINED})`].join('|') + ')', 'gv')
const LETTER_JOINER = new RegExp(`${JOINED}[\\u200c\\u200d]`, 'v')

// Google text with its hidden characters removed, at any length. Stricter
// than cleanBody, which people's own messages go through.
export const visibleText = value => value.replace(LINE_ENDS, '\n').replace(INVISIBLE, '$1').replace(NONCHARACTERS, '')
// A joiner between letters is kept but can't be seen. It takes visible text.
export const hasLetterJoiner = value => LETTER_JOINER.test(value)
export const hasHiddenText = value => visibleText(value) !== value.replace(LINE_ENDS, '\n')

// Track UTF-16 mention boundaries through each edit. The same cleaned
// prefix serves a receiving journal that cuts and a sender that refuses.
export function cleanBody(input, spans = []) {
  let body = typeof input === 'string' ? input : ''
  let mentions = spans.map(m => ({ ...m, end: m.start + m.len }))
  function edit(pattern, value) {
    let delta = 0
    const map = (pos, start, end, size) => pos <= start ? pos : pos >= end ? pos + size - (end - start) : start
    body = body.replace(pattern, (match, ...args) => {
      // A whole flag, which BODY_HIDDEN matches to keep it.
      if (typeof args[0] === 'string') return match
      const offset = args.at(-2)
      const start = offset + delta
      const end = start + match.length
      mentions = mentions.map(m => ({
        ...m, start: map(m.start, start, end, value.length), end: map(m.end, start, end, value.length),
      }))
      delta += value.length - match.length
      return value
    })
  }
  // Normalize line separators before stripping other control characters.
  edit(LINE_ENDS, '\n')
  edit(BODY_HIDDEN, '')
  edit(NONCHARACTERS, '')
  edit(/(?<=^|\n)(?:[^\S\n]*\n){2,}[^\S\n]*(?=\n|$)/gu, '\n')

  const empty = BLANK_TEXT.test(body)
  const lineEnd = body.split('\n', MESSAGE_LINES_MAX).join('\n').length
  // One newline at the end doesn't start another line.
  const limit = lineEnd < body.replace(/\n$/, '').length ? '300 lines' : body.length > MESSAGE_BODY_MAX ? '16,000 characters' : null
  if (limit) {
    // The cut can fall inside a flag or another surrogate pair.
    body = body.slice(0, Math.min(lineEnd, MESSAGE_BODY_MAX - CUT_MARKER.length)).replace(BODY_HIDDEN, '$1')
  }
  return {
    body: limit ? body + CUT_MARKER : body,
    mentions: mentions.filter(m => m.end > m.start && m.end <= body.length)
      .map(({ end, ...m }) => ({ ...m, len: end - m.start })),
    empty, limit, limitError: limit ? `That message is too long: over ${limit}.` : null,
  }
}

export function flattenMessageText(body, max, separator = ' ') {
  const lines = cleanBody(body).body.split('\n').map(line => line.trim()).join('\n')
  return sanitizePeerText(lines.replace(/\n+/g, separator), max)
}

const MARKDOWN_SPECIAL = /!(?=\[)|[\\`*_~[\]()<>#|&]/g

// Escape Markdown images and raw HTML before rendering the blockquote.
export function quoteMessageText(body, max = MESSAGE_BODY_MAX) {
  const clean = cleanBody(body).body
  const quote = clean.length > max ? clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…' : clean
  return quote.split('\n').map(line => '> ' + line.replace(MARKDOWN_SPECIAL, '\\$&')).join('\n')
}

export function unquoteMessageText(body) {
  return body.split('\n').map(line => line.replace(/^> ?/, '').replace(/[\\]([\\`*_~![\]()<>#|&])/g, '$1')).join('\n')
}

export function isPersonText(event) {
  return event.type === 'text' && typeof event.sender === 'string' && event.sender.startsWith('person:')
}
