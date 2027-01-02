// GET /snapshot for a client: the chat list, whole or only what changed.
//
// The list is every conversation the user has, sub-chats included. On a large
// account that is tens of megabytes, and the apps ask for it at every connect
// while it is on screen, although only a few rows differ each time. So a
// client can send the version of the list it last got (`since`), and is sent
// the rows that differ from it.
//
// What counts as a change is the row as it would be sent, compared whole. A
// row draws on a dozen tables (its mission, its room's members, its archive
// state), and a "changed at" column would have to be kept by every write to
// any of them; one forgotten would leave a client wrong for good.
//
// This runs in the journal's list read process (src/search-reader.js READS),
// which remembers, for each user, a hash of every row and the version it last
// changed in. Nothing is stored: a version from before a restart is unknown,
// and is answered with the whole list.
import { createHash, randomBytes } from 'node:crypto'
import { snapshot } from './journal.js'

// Users remembered at once, the least recently asked for going first: an
// entry is about 200 bytes a conversation.
export const USERS_MAX = 50
const remembered = new WeakMap()

const hashOf = (text) => createHash('sha1').update(text).digest('base64')
const newList = () => ({ name: randomBytes(9).toString('base64url'), version: 0, rows: new Map() })

// Brings `list` up to these rows. The version goes up by one when any of them
// is new or different, and for a list's first use.
function update(list, ids, texts) {
  const next = list.version + 1
  if (list.version === 0) list.version = next
  ids.forEach((id, i) => {
    const hash = hashOf(texts[i])
    if (list.rows.get(id)?.hash === hash) return
    list.rows.set(id, { hash, version: next })
    list.version = next
  })
  return list
}

// The user's list as remembered, brought up to these rows.
function remember(db, userId, ids, texts) {
  if (!remembered.has(db)) remembered.set(db, new Map())
  const users = remembered.get(db)
  let list = update(users.get(userId) ?? newList(), ids, texts)
  // A row that is gone can't be sent as a changed one: start again under a
  // new name, so every client gets the whole list once.
  if (list.rows.size > ids.length) list = update(newList(), ids, texts)
  users.delete(userId)
  users.set(userId, list)
  if (users.size > USERS_MAX) users.delete(users.keys().next().value)
  return list
}

// The number in a version this list gave out, or null for any other text.
function versionIn(list, since) {
  const m = /^([\w-]{12})\.([1-9]\d{0,14})$/.exec(since)
  return m && m[1] === list.name && Number(m[2]) <= list.version ? Number(m[2]) : null
}

// `rows` is the conversations as JSON text: the journal sends it on as it is,
// without reading tens of megabytes into objects and writing them out again.
// `since` null: a client that doesn't ask for changes, which gets the whole
// list and no version. '' or a version this process doesn't know: the whole
// list and its version. Otherwise `partial`, and only the rows that changed
// after that version.
// `extras`: keys the journal adds to some rows, by conversation id (a people
// chat's state, src/people-chats.js), part of what is compared.
export function readChatList(db, userId, { since = null, extras = {} } = {}) {
  const { conversations, agents, seq } = snapshot(db, userId)
  for (const c of conversations) if (Object.hasOwn(extras, c.id)) Object.assign(c, extras[c.id])
  const texts = conversations.map((c) => JSON.stringify(c))
  const joined = (list) => `[${list.join(',')}]`
  if (since == null) return { rows: joined(texts), agents, seq }
  const ids = conversations.map((c) => c.id)
  const list = remember(db, userId, ids, texts)
  const from = versionIn(list, since)
  const version = { list_version: `${list.name}.${list.version}` }
  if (from == null) return { rows: joined(texts), agents, seq, ...version }
  return { rows: joined(texts.filter((_, i) => list.rows.get(ids[i]).version > from)), agents, seq, ...version, partial: true }
}
