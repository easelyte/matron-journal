// Search outside the journal's own process. Ranking a search reads
// the row of every doc that matches, body included, so a common word on a
// large journal with a cold page cache can read gigabytes and take many
// seconds. SQLite is synchronous here, so in the journal's process that held
// up every other request and socket. A child process with its own read-only
// connection does the same work while the journal keeps answering (WAL: a
// reader never blocks the writer, and it sees everything committed before it
// started).
//
// A process, not a worker thread: terminating a thread that has the native
// SQLite module loaded can abort the whole process, and a child can be killed
// in the middle of a search.
//
// One child, so searches queue behind each other and never use more than one
// core. It starts with the first search. If it dies, the search it was running
// fails and the next one gets a new child.
//
// The queue is kept here, not in the child: a search whose caller has gone is
// dropped before it runs, and past the caps below a new one is refused at once
// (`search_busy`) instead of waiting behind work nobody may read.
//
// The apps ask for the projects and missions lists again at every change, and
// for the timeline at every visit, on each of a user's devices at once. A list asked for while the same one is
// still waiting is read once for all of them: it hasn't started, so it will
// see everything committed before any of them asked. One already running may
// have started too early for that, so it is never shared.
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { searchMessages, searchChats, searchRecent } from './search.js'
import { listProjectsFor } from './projects.js'
import { readTracker } from './search-all.js'
import { listMissionsFor } from './missions.js'
import { listUnseenFor } from './seen.js'
import { readTimelineFor } from './timeline-reads.js'
import { readChatList } from './chat-list.js'

// What a read process can run. Besides message and tracker search, the projects and
// missions lists (GET /projects, GET /missions): each counts open items,
// links, activity and milestones for every mission the user has, a few
// hundred milliseconds on a large account, so they run here too. A journal
// makes one reader for searches and another for these lists, so a list never
// waits behind a long search. So does what the user hasn't seen (GET /unseen
// and the unseen nudge), which walks days of events: over a second on a busy
// account. And the timeline's reads over the whole account (GET
// /timeline/..., timeline-reads.js): an app opening Projects asks for six of
// them at once, together several seconds. And the chat list (GET /snapshot,
// chat-list.js), which is every conversation the user has; that read
// remembers each row's hash between calls, to send only what changed.
export const READS = { messages: searchMessages, chats: searchChats, recent: searchRecent, tracker: readTracker, projects: listProjectsFor, missions: listMissionsFor, unseen: listUnseenFor, timeline: readTimelineFor, chatList: readChatList }
const CHILD = fileURLToPath(new URL('./search-child.js', import.meta.url))

// The child gets what it needs and none of the journal's secrets.
const CHILD_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'LD_LIBRARY_PATH', 'MATRON_SQLITE_CACHE_MB']
const childEnv = () => Object.fromEntries(CHILD_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]))

// A private in-memory or temporary database can't be opened twice.
const isShareable = (dbPath) => typeof dbPath === 'string' && dbPath !== '' && !dbPath.startsWith(':memory:')

export const SEARCH_QUEUE_MAX = 100
export const SEARCH_QUEUE_MAX_PER_USER = 20

const failure = (code) => Object.assign(new Error(code), { statusCode: 503, body: { error: code } })

export function createSearchReader({ db, dbPath, queueMax = SEARCH_QUEUE_MAX, queueMaxPerUser = SEARCH_QUEUE_MAX_PER_USER, label = 'search' }) {
  let child = null
  let closed = false
  let nextId = 1
  let running = null
  let queue = []

  const start = () => {
    const c = fork(CHILD, [dbPath], { env: childEnv(), execArgv: [] })
    const gone = (why) => {
      if (child !== c) return
      child = null
      console.error(`${label} process ${why}`)
      settle((w) => w.reject(failure('search_unavailable')))
    }
    c.on('message', ({ id, result, error }) => {
      if (running?.id !== id) return
      if (error !== undefined) console.error(`${label} failed: ${error}`)
      settle((w) => (error !== undefined ? w.reject(failure('search_unavailable')) : w.resolve(result)))
    })
    c.on('error', (err) => gone(`failed: ${err.message}`))
    c.on('exit', (code, signal) => gone(`exited (${signal ?? code})`))
    return c
  }

  // Ends the running search, for everyone waiting on it, then starts the next.
  const settle = (how) => {
    const call = running
    running = null
    call?.waiters.forEach(how)
    next()
  }

  // Only a search in progress keeps this process alive. The child itself is
  // held too, not just its channel, so its exit is always heard.
  const hold = (on) => {
    child?.[on ? 'ref' : 'unref']()
    child?.channel?.[on ? 'ref' : 'unref']()
  }

  const next = () => {
    if (running || closed) return
    running = queue.shift() ?? null
    if (!running) { hold(false); return }
    child ??= start()
    hold(true)
    const { id, kind, userId, opts } = running
    // A failed send is followed by the child's `exit`, which fails the call.
    child.send({ id, kind, userId, opts }, () => {})
  }

  // `signal` aborts when the caller has gone. A search already running is
  // left to finish; its answer goes nowhere.
  // `shared` calls that are alike in every way wait as one (see the top).
  const run = (kind, { shared = false } = {}) => async (userId, opts, { signal } = {}) => {
    signal?.throwIfAborted()
    if (closed) throw failure('search_unavailable')
    if (!isShareable(dbPath)) return READS[kind](db, userId, opts)
    const key = shared ? JSON.stringify([kind, userId, opts]) : null
    let call = shared ? queue.find((c) => c.key === key) : undefined
    if (!call && (queue.length >= queueMax || queue.filter((c) => c.userId === userId).length >= queueMaxPerUser)) throw failure('search_busy')
    if (!call) queue.push(call = { id: nextId++, key, kind, userId, opts, waiters: new Set() })
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject }
      call.waiters.add(waiter)
      signal?.addEventListener('abort', () => {
        if (!queue.includes(call)) return
        call.waiters.delete(waiter)
        if (call.waiters.size === 0) queue = queue.filter((c) => c !== call)
        reject(signal.reason)
      }, { once: true })
      next()
    })
  }

  return {
    unseen: run('unseen'),
    messages: run('messages'),
    chats: run('chats'),
    recent: run('recent'),
    tracker: run('tracker'),
    projects: run('projects', { shared: true }),
    missions: run('missions', { shared: true }),
    timeline: run('timeline', { shared: true }),
    chatList: run('chatList', { shared: true }),
    // Kills the child, mid-search or not: it only ever reads.
    async close() {
      closed = true
      const c = child
      child = null
      for (const call of [running, ...queue]) call?.waiters.forEach((w) => w.reject(failure('search_unavailable')))
      running = null
      queue = []
      if (!c || c.exitCode !== null || c.signalCode !== null) return
      c.ref()
      await new Promise((done) => { c.once('exit', done); c.kill('SIGKILL') })
    },
  }
}
