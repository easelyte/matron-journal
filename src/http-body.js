// The two primitives every HTTP handler module needs: a JSON responder and
// the body reader with its size cap. Extracted from src/http.js when
// src/items-http.js became a second handler module — readBody carries
// security-relevant socket handling (the 1 MB cap, the unread-body 413 path
// http.js's outer catch pairs with, the non-object guard), and two
// hand-synced copies of that is exactly the kind of drift that turns into a
// hole. One copy, both callers.
import { StringDecoder } from 'node:string_decoder'

export const json = (res, status, obj) => {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

// A body that is JSON text already (GET /snapshot's list, src/chat-list.js).
export const jsonText = (res, status, text) => {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(text)
}

// The raw text of a request body, with the same 1 MB cap and socket
// handling as readBody. For the one non-JSON POST the journal accepts (the
// browser form on the GitHub confirm page). `maxBytes` lets a route cap
// tighter than the 1 MB default (the Alertmanager webhook takes 256 KiB);
// the overflow path is the same 413 either way.
//
// The cap counts bytes off the wire, not decoded characters: with
// setEncoding('utf8') a string's .length is UTF-16 code units, so a body
// of 3-byte characters (€) got three times the cap through (CodeRabbit,
// PR #104). Raw Buffer chunks are counted, then decoded with a
// StringDecoder, which carries a multibyte character split across two
// chunks over to the next write instead of mangling it. For an ASCII body
// (every JSON body the apps and bridges send in practice) bytes and
// characters are the same number, so the default cap is unchanged there.
// A check to run once a request's body has arrived, before any route acts
// on it (set by src/http.js on a client's request: the panic lock, which
// may have committed while the body was on its way). It throws to refuse,
// with a statusCode and a body for http.js's catch.
export const AFTER_BODY = Symbol('afterBody')
// The same for a route that waits on something else between the request's
// checks and its write (a password hash, an upload, another server): the
// caller checked again, right before the write. Set by src/http.js on a
// client's request; throws to refuse (the device signed out meanwhile →
// 401, its account locked → 423), with a statusCode and a body for
// http.js's catch. Call it after the last await, before the write.
export const RECHECK = Symbol('recheck')
export const recheckCaller = (req) => { req[RECHECK]?.() }
const afterBody = (req, value) => {
  req[AFTER_BODY]?.()
  return value
}

export const readRawBody = (req, opts) => readRawBodyOnly(req, opts).then((data) => afterBody(req, data))
const readRawBodyOnly = (req, { maxBytes = 1e6 } = {}) => new Promise((resolve, reject) => {
  const decoder = new StringDecoder('utf8')
  let data = ''
  let bytes = 0
  let settled = false
  const fail = (err) => { if (!settled) { settled = true; reject(err) } }
  req.on('data', (c) => {
    const chunk = typeof c === 'string' ? Buffer.from(c) : c
    bytes += chunk.length
    if (bytes > maxBytes) {
      req.removeAllListeners('data')
      req.pause()
      fail(Object.assign(new Error('body too large'), { statusCode: 413 }))
      return
    }
    data += decoder.write(chunk)
  })
  req.on('end', () => {
    if (settled) return
    settled = true
    resolve(data + decoder.end())
  })
  req.on('close', () => fail(new Error('connection closed')))
  req.on('error', fail)
})

// Whether a JSON text has more than `max` brackets, commas and colons outside
// its strings. Far cheaper than parsing one that is all structure.
function hasMoreParts(data, max) {
  let parts = 0
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i)
    if (code === 34) {
      for (let slashes = 1; slashes % 2;) {
        i = data.indexOf('"', i + 1)
        if (i < 0) return false
        for (slashes = 0; data.charCodeAt(i - 1 - slashes) === 92;) slashes++
      }
    } else if ((code === 44 || code === 58 || code === 91 || code === 123) && ++parts > max) return true
  }
  return false
}

// `maxParts` lets a route that takes large bodies refuse one with more
// structure than it can ever need (400) before it is parsed.
export const readBody = (req, opts) => readRawBody(req, opts).then((data) => new Promise((resolve, reject) => {
    if (!data) { resolve({}); return }
    if (opts?.maxParts && hasMoreParts(data, opts.maxParts)) {
      reject(Object.assign(new Error('too much structure in the body'), { statusCode: 400 }))
      return
    }
    let parsed
    try {
      parsed = JSON.parse(data)
    } catch {
      reject(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }))
      return
    }
    // Shared guard for every POST handler: any JSON value that isn't a
    // plain object (literal `null`, an array, or a bare string/number/bool)
    // would otherwise reach a handler's `const {x} = body` destructure and
    // either throw outright (null → 500) or silently produce `undefined`
    // fields that fail deeper and less legibly (e.g. as a DB bind-type
    // error → 500).
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      reject(Object.assign(new Error('request body must be a JSON object'), { statusCode: 400 }))
      return
    }
    resolve(parsed)
}))
