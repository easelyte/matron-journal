// The process behind src/search-reader.js: its own read-only connection to
// the journal's database (argv[2]), running one message search at a time.
import Database from 'better-sqlite3'
import { defaultCacheMb } from './db.js'
import { searchMessages, searchChats, searchRecent } from './search.js'

const SEARCHES = { messages: searchMessages, chats: searchChats, recent: searchRecent }

const db = new Database(process.argv[2], { readonly: true, fileMustExist: true })
const cacheMb = Number(process.env.MATRON_SQLITE_CACHE_MB ?? defaultCacheMb())
if (Number.isFinite(cacheMb) && cacheMb > 0) db.pragma(`cache_size = -${Math.floor(cacheMb * 1024)}`)

process.on('message', ({ id, kind, userId, opts }) => {
  try {
    // One read transaction, so every statement of a search sees the same
    // moment: the journal goes on writing (and deleting) meanwhile, and a
    // rowid found by one statement must be the same message in the next.
    process.send({ id, result: db.transaction(() => SEARCHES[kind](db, userId, opts))() })
  } catch (err) {
    process.send({ id, error: String(err?.message || err) })
  }
})
// The journal is gone, however it ended.
process.on('disconnect', () => process.exit(0))
// Ctrl-C and a service stop signal the whole group: the journal ends this
// process itself, after the requests it is still answering.
process.on('SIGINT', () => {})
process.on('SIGTERM', () => {})
