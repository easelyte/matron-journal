// The text embedding model (src/embedder.js) in a process of its own.
// onnxruntime-node runs the model on the thread that calls it, tens to
// hundreds of milliseconds a text and more on a busy box, so in the
// journal's process every text held up every request and socket. It is a
// process and not a worker thread for the reasons in src/search-reader.js,
// and because a crash in the native runtime then ends only the child.
//
// `ready` resolves to the same embedder loadEmbedder gives, or to null when
// there is no model ("no similar tier"). After that a failure only fails the
// call it happened to: a search answers without its similar matches, and the
// indexer tries again on a later sweep.
//
// One text is with the child at a time and the rest wait here, so a query
// goes ahead of any docs the indexer still has waiting.
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MAX_CHARS } from './embedder.js'

const CHILD = fileURLToPath(new URL('./embedder-child.js', import.meta.url))
const LOADER = new URL('./embedder.js', import.meta.url).href

// The child gets what it needs to run and to download the model, and none
// of the journal's secrets.
const CHILD_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'LD_LIBRARY_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']
const childEnv = () => Object.fromEntries(CHILD_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]))

// `unavailable` marks a call that never reached the model: nothing is wrong
// with its text.
const unavailable = (why = 'embedding process unavailable') => Object.assign(new Error(why), { unavailable: true })

// queryWaitMs: a search is worth answering without similar matches rather
// than late. hangMs: no text takes this long, starting the process included.
// maxCrashes in a row and the process is left alone for restMs.
export function startEmbedder({
  modelDir, allowDownload = true, loader = LOADER, log = console.error, now = Date.now,
  queryWaitMs = 5_000, hangMs = 60_000, maxCrashes = 5, restMs = 600_000,
}) {
  let child = null
  let loaded = false // has the child got its model?
  let closed = false
  let running = null
  let nextId = 1
  let crashes = 0
  let restUntil = 0
  const queries = []
  const docs = []
  // Set until the first load has ended, one way or the other.
  let loading = Promise.withResolvers()
  const { promise: ready } = loading

  const loadEnded = (embedder) => {
    loading?.resolve(embedder)
    loading = null
  }

  const start = () => {
    const c = fork(CHILD, [loader, JSON.stringify({ modelDir, allowDownload })], { env: childEnv(), execArgv: [], serialization: 'advanced' })
    let noModel = false
    loaded = false
    const gone = (why) => {
      if (child !== c) return
      child = null
      if (loading) {
        // The child has already said why it found no model.
        if (!noModel) log(`semantic search off: the embedding process ${why} while loading its model`)
        return loadEnded(null)
      }
      const what = `embedding process ${noModel ? 'could not load its model' : why}`
      if (++crashes >= maxCrashes) {
        restUntil = now() + restMs
        log(`${what}, ${crashes} times in a row: not starting it again for ${Math.round(restMs / 1000)} s`)
        crashes = 0
      } else log(what)
      settle((call) => call.reject(loaded ? new Error(what) : unavailable(what)))
    }
    c.on('message', (m) => {
      if (child !== c) return
      if ('loaded' in m) {
        loaded = !!m.loaded
        noModel = !loaded
        if (!loaded) return
        if (loading) loadEnded(embedderOf(m.loaded))
        if (running) send()
        else next()
        return
      }
      if (running?.id !== m.id) return
      crashes = 0
      settle((call) => (m.error !== undefined ? call.reject(new Error(m.error)) : call.resolve(m.vec)))
    })
    c.on('error', (err) => gone(`failed: ${err.message}`))
    c.on('exit', (code, signal) => gone(`exited (${signal ?? code})`))
    return c
  }

  // Ends the running text, then starts the next.
  const settle = (how) => {
    const call = running
    running = null
    if (call) { clearTimeout(call.hang); how(call) }
    next()
  }

  // Only a load or a text in progress keeps this process alive. The child
  // itself is held too, not just its channel, so its exit is always heard.
  const hold = (on) => {
    child?.[on ? 'ref' : 'unref']()
    child?.channel?.[on ? 'ref' : 'unref']()
  }

  // A failed send is followed by the child's `exit`, which fails the call.
  const send = () => {
    const { id, kind, text } = running
    child.send({ id, kind, text }, () => {})
  }

  const next = () => {
    if (running) return
    if (closed || now() < restUntil) for (const call of [...queries.splice(0), ...docs.splice(0)]) call.reject(unavailable())
    running = queries.shift() ?? docs.shift() ?? null
    if (!running) { hold(false); return }
    child ??= start()
    hold(true)
    const c = child
    running.hang = setTimeout(() => c.kill('SIGKILL'), hangMs)
    // A child just started gets the text once it says its model is loaded, so
    // a crash before that is known not to be the text's doing.
    if (loaded) send()
  }

  const call = (kind, queue, text) => {
    const c = { id: nextId++, kind, text: text.slice(0, MAX_CHARS), ...Promise.withResolvers() }
    queue.push(c)
    next()
    return c
  }

  const embedderOf = ({ model, dim }) => ({
    model,
    dim,
    embedDocs: async (texts) => {
      const vecs = []
      for (const text of texts) vecs.push(await call('doc', docs, text).promise)
      return vecs
    },
    // A query given up while it runs is left to finish; its answer goes nowhere.
    embedQuery: async (text) => {
      const c = call('query', queries, text)
      const timer = setTimeout(() => {
        const at = queries.indexOf(c)
        if (at !== -1) queries.splice(at, 1)
        c.reject(new Error('embedding the query took too long'))
      }, queryWaitMs)
      try {
        return await c.promise
      } finally {
        clearTimeout(timer)
      }
    },
  })

  child = start()

  return {
    ready,
    // Kills the child, mid-text or not: it holds nothing but the model.
    async close() {
      closed = true
      const c = child
      child = null
      loadEnded(null)
      settle((call) => call.reject(unavailable()))
      if (!c || c.exitCode !== null || c.signalCode !== null) return
      c.ref()
      await new Promise((done) => { c.once('exit', done); c.kill('SIGKILL') })
    },
  }
}
