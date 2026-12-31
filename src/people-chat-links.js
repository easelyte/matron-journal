// A people chat linked to a mission the two people share
// (MATRON_PEOPLE_CHAT_WORK). This file holds the link: who may set it, what
// each person's app and chat agent see of it, and how it reaches a contact
// on another journal. Work handed over from a linked chat is in
// src/people-chat-work.js.
//
// Each person has a row of their own, because each has their own work chat
// and their own id for the mission (its owner's, or that of the copy from
// another journal). A link is a label: setting one starts nothing.
import { randomBytes } from 'node:crypto'
import { append, broadcastAppended } from './journal.js'
import { deviceFeatures } from './db.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { getItem, grantedItemsExport, listComments } from './items.js'
import { grantedMissionExport, missionIsGrantable } from './missions.js'
import { getReplicaItem, getReplicaMission, listReplicaMissionItems, replicaMissionDetail } from './federation-replica.js'
import { sanitizePeerText } from './peer-text.js'
import { chatsOf } from './federation-chats.js'
import { chatMetaEvent, dedicatedAgent, ownAgentName, setLinkView, userName } from './people-chat-view.js'
import { getHalf, peopleChatCovers, peopleChatView, peopleChatWorkCovers, twinOf } from './people-chats.js'
import { closeWorkCard, openWork } from './people-chat-work.js'
import { chatWay } from './people-chat-session.js'

export const LINKED = 'chat.linked'
export const UNLINKED = 'chat.unlinked'
// The bridge features this needs: its chat agent can hand work over; its
// Claude work sessions can answer; its Codex ones can too.
export const WORK_AGENT_FEATURE = 'people_chat_work'
export const ANSWER_FEATURE = 'chat_work_answer'
export const ANSWER_CODEX_FEATURE = 'chat_work_answer_codex'
const TITLE_MAX = 120
const MISSIONS_MAX = 100
const WORK_CHATS_MAX = 50
// A journal that can't be reached gets the message by the outbox, which
// tries for 7 days, as with a share taken back. One that answers but does
// not take it (older, or switched off) is asked again: soon, then every six
// hours, for 7 days in all.
const PEER_RETRY_SOON = [60_000, 600_000, 3600_000]
const PEER_RETRY_SLOW = 6 * 3600_000
export const PEER_TRIES_MAX = PEER_RETRY_SOON.length + 7 * 24 * 3600_000 / PEER_RETRY_SLOW
const retryIn = (tries) => tries >= PEER_TRIES_MAX ? null : PEER_RETRY_SOON[tries] ?? PEER_RETRY_SLOW

export const newWorkId = (prefix) => `${prefix}_${randomBytes(9).toString('hex')}`
const result = (status, body) => ({ status, body })
const conflict = (detail, message) => result(409, { error: 'conflict', detail, ...(message ? { message } : {}) })
const missing = () => result(404, { error: 'not_found' })
const parse = (s, dflt) => { try { return JSON.parse(s) ?? dflt } catch { return dflt } }
export const titleText = (s) => sanitizePeerText(s, TITLE_MAX)

export const activeLink = (db, h) => db.prepare('SELECT * FROM chat_links WHERE chat_id=? AND user_id=? AND ended_at IS NULL').get(h.id, h.user_id) ?? null
export const linkById = (db, id) => db.prepare('SELECT * FROM chat_links WHERE id=?').get(id) ?? null
const newest = (db, h) => db.prepare('SELECT * FROM chat_links WHERE chat_id=? AND user_id=? ORDER BY rev DESC, created_at DESC LIMIT 1').get(h.id, h.user_id) ?? null

// Whether this side of a chat can be linked: not when the person's own agent
// there is a session of theirs.
export const linksWork = (db, h) => peopleChatWorkCovers(db, h.user_id) && chatWay(db, h) !== 'session'

// ---- the missions two people share ------------------------------------------

// The open missions shared between the two, either way, as `h`'s person
// knows them: {grant_id, grant_ref, mission_id, num, title, shared_by, at}.
// `ref` narrows it to one share by its owner's id for it.
function sharedMissions(db, h, { missionId = null, ref = null } = {}) {
  const args = { me: h.user_id, peer: h.peer_user_id, contact: h.contact_id, mission: missionId, ref, limit: MISSIONS_MAX }
  const local = (owner, contact, by) => `SELECT g.id AS grant_id, g.id AS grant_ref, m.id AS mission_id, m.num, m.title, '${by}' AS shared_by, m.updated_at AS at
    FROM grants g JOIN contacts c ON c.id=g.contact_id AND c.state='active' JOIN missions m ON m.id=g.subject_id AND m.user_id=g.owner_user_id
    WHERE g.owner_user_id=${owner} AND ${contact} AND g.subject_kind='mission' AND g.state='active' AND g.level<>'owner' AND m.state='open'
      AND (@mission IS NULL OR m.id=@mission) AND (@ref IS NULL OR g.id=@ref)`
  const both = h.peer_user_id == null
    ? `${local('@me', 'c.id=@contact', 'me')}
      UNION ALL SELECT g.id, g.peer_grant_ref, r.id, r.num, r.title, 'peer', r.updated_at
        FROM fed_grants_in g JOIN fed_replica_missions r ON r.fg_id=g.id AND r.complete=1
        WHERE g.user_id=@me AND g.contact_id=@contact AND g.state='active' AND r.state='open'
          AND (@mission IS NULL OR r.id=@mission) AND (@ref IS NULL OR g.peer_grant_ref=@ref)`
    : `${local('@me', 'c.peer_user_id=@peer AND c.peer_journal IS NULL', 'me')}
      UNION ALL ${local('@peer', 'c.peer_user_id=@me AND c.peer_journal IS NULL', 'peer')}`
  return db.prepare(`${both} ORDER BY at DESC LIMIT @limit`).all(args)
    // A mission begun on a private box is not shown to the other person.
    .filter((m) => m.grant_id.startsWith('fg_') || grantedMissionExport(db, m.mission_id))
}

// The linked mission as it is now: {mission_id, num, title, shared_by}. One
// that was made private keeps the title it was linked under.
export function linkedMission(db, link) {
  if (link.grant_id.startsWith('fg_')) {
    const r = db.prepare('SELECT id, num, title FROM fed_replica_missions WHERE fg_id=? AND user_id=?').get(link.grant_id, link.user_id)
    return { mission_id: r?.id ?? null, num: r?.num ?? link.num, title: titleText(r?.title ?? link.title), shared_by: 'peer' }
  }
  const m = db.prepare('SELECT num, title, user_id FROM missions WHERE id=?').get(link.subject_id)
  const title = m && missionIsGrantable(db, link.subject_id) ? m.title : link.title
  return { mission_id: link.subject_id, num: m?.num ?? link.num, title: titleText(title), shared_by: m && m.user_id !== link.user_id ? 'peer' : 'me' }
}

// Whether the chat is linked to something else than the chat agent took a
// message to be about. `ref` is the link it was told of when it was called.
// The other person can link the chat while it thinks, or before it is even
// called: what the person wrote was about the link they had then.
export function linkChanged(db, h, link, ref, askSeq) {
  const told = linkById(db, ref)
  if (told?.chat_id !== h.id || told.user_id !== h.user_id || told.grant_id !== link.grant_id) return true
  if (link.linked_by !== 'peer') return false
  const at = db.prepare('SELECT ts FROM events WHERE user_id=? AND seq=?').get(h.user_id, askSeq)?.ts ?? 0
  if (link.created_at < at) return false
  const then = db.prepare(`SELECT grant_id FROM chat_links WHERE chat_id=? AND user_id=? AND created_at<? AND (ended_at IS NULL OR ended_at>=?)
    ORDER BY rev DESC, created_at DESC LIMIT 1`).get(h.id, h.user_id, at, at)
  return then?.grant_id !== link.grant_id
}

// ---- work chats --------------------------------------------------------------

const WORK_CHAT = `SELECT c.id, c.title, c.agent_device_id, c.agent_kind, c.session_state, d.name AS box, d.private, d.protected
  FROM conversations c JOIN devices d ON d.id=c.agent_device_id AND d.user_id=c.owner_user_id AND d.kind='agent'
  WHERE c.owner_user_id=@user AND c.system IS NULL AND c.parent_convo_id IS NULL
    AND c.id IS NOT (SELECT coordinator_convo_id FROM user_settings WHERE user_id=@user)
    AND NOT EXISTS (SELECT 1 FROM convo_agents a WHERE a.convo_id=c.id)`

export const workChat = (db, userId, convoId) => convoId == null ? null
  : db.prepare(`${WORK_CHAT} AND c.id=@id`).get({ user: userId, id: convoId }) ?? null

// Whether the sessions of this chat's box can report back.
export function canReport(db, chat) {
  const features = chat && deviceFeatures(db, chat.agent_device_id)
  if (!features) return false
  // A new chat says only later which agent runs in it.
  if (chat.agent_kind == null) return features.includes(ANSWER_FEATURE) || features.includes(ANSWER_CODEX_FEATURE)
  return features.includes(chat.agent_kind === 'codex' ? ANSWER_CODEX_FEATURE : ANSWER_FEATURE)
}

const lastAt = (db, convoId) => db.prepare('SELECT ts FROM events WHERE convo_id=? ORDER BY seq DESC LIMIT 1').get(convoId)?.ts ?? 0

// The person's own chats on the linked mission, the last active one first.
// Someone else's mission has none of theirs.
function chatsOnMission(db, link) {
  if (link.grant_id.startsWith('fg_')) return []
  return db.prepare(`${WORK_CHAT} AND c.id IN (SELECT convo_id FROM mission_conversations WHERE mission_id=@mission AND user_id=@user AND ended_at IS NULL)`)
    .all({ user: link.user_id, mission: link.subject_id })
    .map((c) => ({ ...c, last_at: lastAt(db, c.id) })).sort((a, b) => b.last_at - a.last_at)
}

// Never a private or a protected box's: the person has to choose one of those.
export const defaultWorkChat = (db, link) =>
  chatsOnMission(db, link).find((c) => !c.private && !c.protected && canReport(db, c)) ?? null

const chatView = (db, c) => c && { convo_id: c.id, title: c.title, box: c.box, can_report: canReport(db, c) }
export const workChatView = (db, link) => chatView(db, workChat(db, link.user_id, link.work_convo_id)) ?? null

// ---- what the app sees ---------------------------------------------------------

function agentCanWork(db, h) {
  const a = dedicatedAgent(db, h)
  if (a?.state !== 'active') return false
  if (a.device_id != null) return !!deviceFeatures(db, a.device_id)?.includes(WORK_AGENT_FEATURE)
  return db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='agent' AND private=0 AND protected=0 AND features IS NOT NULL").all(h.user_id)
    .some((d) => deviceFeatures(db, d.id)?.includes(WORK_AGENT_FEATURE))
}

export function linkView(db, h) {
  if (h.state !== 'open' || !linksWork(db, h)) return null
  const link = activeLink(db, h)
  if (!link) return null
  const m = linkedMission(db, link)
  return {
    kind: link.subject_kind, mission_id: m.mission_id, num: m.num, title: m.title,
    shared_by: m.shared_by, linked_by: link.linked_by, linked_at: link.created_at,
    peer_sees: link.peer_state === 'ok', agent: ownAgentName(db, h), can_work: agentCanWork(db, h),
    work_ok: link.work_ok_at != null, work_chat: workChatView(db, link),
  }
}
setLinkView(linkView)

export function linkChoices(db, h) {
  const link = activeLink(db, h)
  const on = new Set(link ? chatsOnMission(db, link).map((c) => c.id) : [])
  const recent = db.prepare(`${WORK_CHAT} ORDER BY c.last_seq DESC LIMIT @limit`).all({ user: h.user_id, limit: WORK_CHATS_MAX })
  const chats = [...(link ? chatsOnMission(db, link) : []), ...recent.filter((c) => !on.has(c.id))].slice(0, WORK_CHATS_MAX)
  return {
    link: linkView(db, h),
    missions: sharedMissions(db, h).map(({ mission_id, num, title, shared_by }) => ({ mission_id, num, title: titleText(title), shared_by })),
    work_chats: chats.map((c) => ({ ...chatView(db, c), last_at: c.last_at ?? lastAt(db, c.id), on_mission: on.has(c.id) })),
  }
}

// ---- linking and unlinking --------------------------------------------------------

const say = (db, h, link, body, notice) => ({
  userId: h.user_id, convoId: h.convo_id, sender: 'journal', type: 'text',
  payload: { body, notice, silent: true, link: (({ mission_id, num, title }) => ({ mission_id, num, title }))(linkedMission(db, link)) },
})

// Every write below runs in one transaction and leaves its events in `saved`,
// sent after the commit in the order of their seq.
const save = (db, saved, args) => { saved.push({ ...args, ...append(db, args) }) }
const publish = ({ db, hub }, saved) => { for (const event of saved) broadcastAppended(db, hub, event) }
const saveMeta = (db, saved, h) => save(db, saved, chatMetaEvent(db, getHalf(db, h.id, h.user_id)))

function endRow(db, link, reason, now) {
  db.prepare(`UPDATE chat_links SET ended_at=?, end_reason=?, told_at=?, peer_next_at=NULL WHERE id=? AND ended_at IS NULL`).run(now, reason, now, link.id)
  return link
}

function insertRow(db, h, m, { by, rev, peerState, now }) {
  // Card 2 is asked once per chat; the work chat is kept only for the
  // mission it was chosen for.
  const before = db.prepare('SELECT work_ok_at, grant_ref, work_convo_id, work_new FROM chat_links WHERE chat_id=? AND user_id=? ORDER BY rev DESC, created_at DESC').all(h.id, h.user_id)
  const same = before.find((r) => r.grant_ref === m.grant_ref)
  const link = {
    id: newWorkId('cl'), chat_id: h.id, user_id: h.user_id, subject_id: m.mission_id, grant_id: m.grant_id, grant_ref: m.grant_ref,
    title: titleText(m.title), num: m.num, linked_by: by, rev, now, peer_state: peerState,
    ok: before.find((r) => r.work_ok_at != null)?.work_ok_at ?? null, convo: same?.work_convo_id ?? null, fresh: same?.work_new ?? 0,
  }
  db.prepare(`INSERT INTO chat_links(id,chat_id,user_id,subject_id,grant_id,grant_ref,title,num,linked_by,rev,work_convo_id,work_new,work_ok_at,peer_state,created_at)
    VALUES(@id,@chat_id,@user_id,@subject_id,@grant_id,@grant_ref,@title,@num,@linked_by,@rev,@convo,@fresh,@ok,@peer_state,@now)`).run(link)
  return linkById(db, link.id)
}

// One person's side of a new link: the old one ends, the line and the new
// state follow. → the link that ended, if any.
function linkSide(db, saved, h, m, { by, rev, peerState, now }) {
  const old = activeLink(db, h)
  if (old) endRow(db, old, 'replaced', now)
  const link = insertRow(db, h, m, { by, rev, peerState, now })
  const who = by === 'me' ? 'You' : h.peer_name
  save(db, saved, say(db, h, link, `${who} linked this chat to ${link.title}`, LINKED))
  saveMeta(db, saved, h)
  return old
}

function unlinkSide(db, saved, h, { by, rev, now }) {
  const old = activeLink(db, h)
  if (!old) return null
  endRow(db, old, 'unlinked', now)
  db.prepare('UPDATE chat_links SET rev=? WHERE id=?').run(rev, old.id)
  save(db, saved, say(db, h, old, `${by === 'me' ? 'You' : h.peer_name} unlinked this chat`, UNLINKED))
  saveMeta(db, saved, h)
  return old
}

const viewOf = (db, h) => result(200, { people_chat: peopleChatView(db, getHalf(db, h.id, h.user_id)) })

export function linkChat(ctx, h, missionId, now = Date.now()) {
  const { db } = ctx
  if (h.state !== 'open') return conflict('not_open')
  const [m] = sharedMissions(db, h, { missionId })
  if (!m) {
    const own = db.prepare('SELECT 1 FROM missions WHERE id=? AND user_id=?').get(missionId, h.user_id)
    return own || getReplicaMission(db, h.user_id, missionId) ? conflict('not_shared') : missing()
  }
  const cur = activeLink(db, h)
  const remote = h.peer_user_id == null
  if (cur?.grant_id === m.grant_id) {
    if (remote && cur.peer_state !== 'ok') {
      db.prepare("UPDATE chat_links SET peer_state='waiting', peer_tries=0, peer_next_at=? WHERE id=?").run(now, cur.id)
      offerToPeer(ctx, cur.id)
    }
    return viewOf(db, h)
  }
  const twin = remote ? null : twinOf(db, h)
  const reaches = !!twin && linksWork(db, twin)
  const saved = []
  const ended = []
  const rev = (newest(db, h)?.rev ?? 0) + 1
  db.transaction(() => {
    ended.push(linkSide(db, saved, h, m, { by: 'me', rev, peerState: remote ? 'waiting' : reaches ? 'ok' : 'none', now }))
    if (reaches) {
      const [theirs] = sharedMissions(db, twin, { ref: m.grant_ref })
      ended.push(linkSide(db, saved, twin, theirs, { by: 'peer', rev, peerState: 'ok', now }))
    }
  })()
  publish(ctx, saved)
  for (const link of ended) if (link) closeWorkCard(ctx, link)
  if (remote) offerToPeer(ctx, activeLink(db, h).id)
  return viewOf(db, h)
}

export function unlinkChat(ctx, h, now = Date.now()) {
  const { db } = ctx
  const cur = activeLink(db, h)
  if (!cur) return viewOf(db, h)
  const twin = h.peer_user_id == null ? null : twinOf(db, h)
  const saved = []
  const ended = []
  db.transaction(() => {
    ended.push(unlinkSide(db, saved, h, { by: 'me', rev: cur.rev + 1, now }))
    if (twin) ended.push(unlinkSide(db, saved, twin, { by: 'peer', rev: cur.rev + 1, now }))
  })()
  publish(ctx, saved)
  for (const link of ended) if (link) closeWorkCard(ctx, link)
  if (h.peer_user_id == null) offerToPeer(ctx, cur.id)
  return viewOf(db, h)
}

// Links whose share or chat ended (src/people-chat-work-schema.js ends the
// row): the person is told once, and an open card closes. Called after the
// share or the chat ended, which stands whatever happens here, and again by
// the sweep.
export function settleEndedLinks(ctx, now = Date.now()) {
  const { db } = ctx
  try {
    for (const link of db.prepare('SELECT * FROM chat_links WHERE ended_at IS NOT NULL AND told_at IS NULL ORDER BY ended_at LIMIT 100').all()) settleOne(ctx, link, now)
  } catch (err) { console.error('people chats: link not settled (tried again later)', err) }
}

function settleOne(ctx, link, now) {
  const { db } = ctx
  const saved = []
  db.transaction(() => {
    if (!db.prepare('UPDATE chat_links SET told_at=? WHERE id=? AND told_at IS NULL').run(now, link.id).changes) return
    const h = getHalf(db, link.chat_id, link.user_id)
    if (h?.state !== 'open' || !peopleChatCovers(db, h.user_id)) return
    if (link.end_reason === 'share') save(db, saved, say(db, h, link, `${link.title} is no longer shared. This chat is not linked any more.`, UNLINKED))
    saveMeta(db, saved, h)
  })()
  publish(ctx, saved)
  closeWorkCard(ctx, link)
}

// ---- between journals ----------------------------------------------------------------

// Tells the contact's journal what this chat is linked to now, or that it is
// not. Never through the chat's own messages: a journal that does not know
// this must not make the chat look undelivered.
export function offerToPeer(ctx, linkId, now = Date.now()) {
  const { db } = ctx
  const link = linkById(db, linkId)
  const h = link && getHalf(db, link.chat_id, link.user_id)
  if (!h || h.peer_user_id != null || newest(db, h)?.id !== link.id || (link.ended_at != null && link.end_reason !== 'unlinked')) return
  const wait = retryIn(link.peer_tries)
  db.prepare("UPDATE chat_links SET peer_state='waiting', peer_tries=peer_tries+1, peer_next_at=? WHERE id=?").run(wait == null ? null : now + wait, link.id)
  chatsOf(db)?.mission(h, { grant: link.ended_at == null ? link.grant_ref : null, rev: link.rev })
}

export function sweepLinks(ctx, now = Date.now()) {
  settleEndedLinks(ctx, now)
  for (const { id, user_id: userId } of ctx.db.prepare('SELECT id, user_id FROM chat_links WHERE peer_next_at<=? ORDER BY peer_next_at LIMIT 50').all(now)) {
    if (peopleChatWorkCovers(ctx.db, userId)) offerToPeer(ctx, id, now)
  }
}

// Whether `body`, as sent or waiting to be, still says what the chat is
// linked to. A later link or unlink replaces it.
export function linkIsCurrent(db, h, body) {
  const link = newest(db, h)
  return !!link && link.rev === body.rev && (link.ended_at == null || link.end_reason === 'unlinked')
    && (link.ended_at == null ? link.grant_ref : null) === body.grant
}

// The contact's journal took it: `body` is what was sent.
export function peerConfirmed(db, h, body) {
  if (!linkIsCurrent(db, h, body)) return false
  const link = newest(db, h)
  return db.prepare("UPDATE chat_links SET peer_state='ok', peer_next_at=NULL WHERE id=? AND peer_state<>'ok'").run(link.id).changes > 0 && link.ended_at == null
}

// `chat.mission` from the contact's journal, in its receipt transaction.
// Believed only for a share that is active between these two people. → the
// answer, and what is left to do after the commit.
export function receiveLink(db, h, { grant, rev }, saved, now) {
  const last = newest(db, h)
  const cur = last?.ended_at == null ? last : null
  const [mine, theirs] = [cur?.grant_ref ?? '', grant ?? '']
  if (last && (rev < last.rev || (rev === last.rev && theirs <= mine))) return { ok: true }
  if (grant == null) return { ok: true, ended: unlinkSide(db, saved, h, { by: 'peer', rev, now }) }
  if (mine === grant) {
    db.prepare("UPDATE chat_links SET rev=?, peer_state='ok', peer_next_at=NULL WHERE id=?").run(rev, cur.id)
    return { ok: true }
  }
  const [m] = sharedMissions(db, h, { ref: grant })
  if (!m) return { ok: false }
  return { ok: true, ended: linkSide(db, saved, h, m, { by: 'peer', rev, peerState: 'ok', now }) }
}

// ---- the shared view -------------------------------------------------------------------

const ITEMS_MAX = 100
const MILESTONES_MAX = 20
const COMMENTS_MAX = 50
const DOCS_MAX = 50
const TEXT_MAX = 4000

// Who wrote a text on the mission, for the reader: `own`, or `peer` for
// anybody else, with their name. Whatever can't be told apart is `peer`.
function authorship(db, h, link) {
  const mine = linkedMission(db, link).shared_by === 'me'
  const me = userName(db, h.user_id)
  const owner = mine ? me : h.peer_name
  return (contributor) => {
    const name = contributor?.name ?? owner
    const own = contributor ? !mine && link.grant_id.startsWith('gr_') && name === me : mine
    return own ? { by: 'own', name: me } : { by: 'peer', name: titleText(name) }
  }
}

const fileView = (a) => ({ name: titleText(a.name ?? a.filename ?? 'file'), mime: a.mime, size: a.size ?? null })
const filesOf = ({ item, comments }) => [...(item.attachments ?? []), ...comments.flatMap((c) => c.withdrawn ? [] : c.attachments ?? [])]

// An item of the linked mission exactly as the other person can open it:
// {item, comments}, by its id; null when it is not visible to both.
export function sharedItem(db, link, itemId) {
  if (typeof itemId !== 'string') return null
  if (!link.grant_id.startsWith('fg_')) return missionIsGrantable(db, link.subject_id) ? grantedItemsExport(db, link.subject_id, { only: itemId, limit: 1 })[0] ?? null : null
  const r = db.prepare('SELECT id FROM fed_replica_items WHERE id=? AND fg_id=?').get(itemId, link.grant_id)
  return r ? getReplicaItem(db, link.user_id, r.id) : null
}

// By number or id: numbers are the mission owner's.
export function sharedItemId(db, link, ref) {
  const n = typeof ref === 'number' ? ref : null
  if (link.grant_id.startsWith('fg_')) {
    return db.prepare('SELECT id FROM fed_replica_items WHERE fg_id=? AND (num=? OR id=?)').get(link.grant_id, n, String(ref))?.id ?? null
  }
  return db.prepare('SELECT id FROM items WHERE mission_id=? AND (num=? OR id=?) AND consent IS NULL').get(link.subject_id, n, String(ref))?.id ?? null
}

// What the owner's line says about an item: {id, num, title, shared, file?}.
// `file` is the newest one added since `since`. An item of the person's own
// that the other cannot see is `shared: false`.
export function workItem(db, link, itemId, since) {
  if (itemId == null) return null
  let seen = sharedItem(db, link, itemId)
  const shared = !!seen
  if (!seen) {
    const item = getItem(db, link.user_id, itemId)
    if (!item || item.mission_id !== link.subject_id) return null
    // Only the names of the files are used, for the person's own app.
    seen = { item, comments: listComments(db, itemId) }
  }
  const { item, comments } = seen
  const added = [...(item.created_at >= since ? item.attachments ?? [] : []),
    ...comments.filter((c) => c.created_at >= since && !c.withdrawn).flatMap((c) => c.attachments ?? [])].at(-1)
  return { id: item.id, num: item.num, title: titleText(item.title), shared,
    ...(added ? { file: { ...fileView(added), ...(added.blob_ref ? { blob_ref: added.blob_ref } : {}) } } : {}) }
}

// The owner journal's id for an item, and back: what crosses between two
// journals names an item by it.
export const itemRef = (db, link, itemId) => link.grant_id.startsWith('fg_')
  ? db.prepare('SELECT ref FROM fed_replica_items WHERE id=? AND fg_id=?').get(itemId, link.grant_id)?.ref ?? null : itemId

// An item the other person's line names, as this person can open it, or null.
// Looked up through any live share between the two, linked here or not.
export function itemFromPeer(db, h, ref) {
  if (typeof ref !== 'string' || !/^it_[a-zA-Z0-9_-]{1,64}$/.test(ref)) return null
  const remote = h.peer_user_id == null
  const copy = remote && db.prepare(`SELECT i.id, i.num, i.title FROM fed_grants_in g JOIN fed_replica_items i ON i.fg_id=g.id
    WHERE g.user_id=? AND g.contact_id=? AND g.state='active' AND i.ref=?`).get(h.user_id, h.contact_id, ref)
  if (copy) return { id: copy.id, num: copy.num, title: titleText(copy.title) }
  const mission = db.prepare('SELECT mission_id FROM items WHERE id=?').get(ref)?.mission_id
  const m = mission && sharedMissions(db, h, { missionId: mission })[0]
  const seen = m && grantedItemsExport(db, m.mission_id, { only: ref, limit: 1 })[0]
  return seen ? { id: seen.item.id, num: seen.item.num, title: titleText(seen.item.title) } : null
}

function sharedDocuments(db, h) {
  const local = h.peer_user_id == null
    ? db.prepare(`SELECT d.title FROM doc_shares s JOIN docs d ON d.id=s.doc_id
        WHERE s.owner_id=? AND s.contact_id=? AND s.ended_at IS NULL ORDER BY d.updated_at DESC LIMIT ?`).all(h.user_id, h.contact_id, DOCS_MAX + 1)
    : db.prepare(`SELECT d.title FROM doc_shares s JOIN docs d ON d.id=s.doc_id
        WHERE s.ended_at IS NULL AND ((s.owner_id=@me AND s.recipient_id=@peer) OR (s.owner_id=@peer AND s.recipient_id=@me))
        ORDER BY d.updated_at DESC LIMIT @limit`).all({ me: h.user_id, peer: h.peer_user_id, limit: DOCS_MAX + 1 })
  return local.map((d) => ({ title: titleText(d.title) }))
}

// The mission as both people see it, for the person's own chat agent. →
// the view, or null for an item that is not in it.
export function readSharedMission(db, h, link, itemRefOrNull) {
  const by = authorship(db, h, link)
  let truncated = false
  const text = (s) => {
    const v = String(s ?? '')
    if (v.length <= TEXT_MAX) return v
    truncated = true
    return v.slice(0, TEXT_MAX)
  }
  const cap = (list, max) => { if (list.length > max) truncated = true; return list.slice(0, max) }
  const written = (contributor) => { const { by: b, name } = by(contributor); return { written_by: b, name } }
  const row = (seen) => ({ num: seen.item.num, title: titleText(seen.item.title), kind: seen.item.kind, state: seen.item.state, ...written(seen.item.contributor),
    files: filesOf(seen).length, comments: seen.item.comment_count ?? seen.comments.length, updated_at: seen.item.updated_at })
  if (itemRefOrNull != null) {
    const seen = sharedItem(db, link, sharedItemId(db, link, itemRefOrNull))
    if (!seen) return null
    const comments = seen.comments.filter((c) => !c.withdrawn && (c.body || c.attachments?.length))
    const item = { ...row(seen), body: text(seen.item.body), files: cap(filesOf(seen), COMMENTS_MAX).map(fileView),
      comments: cap(comments.toReversed(), COMMENTS_MAX).reverse().map((c) => ({ ...by(c.contributor ?? c.meta?.contributor), via: c.author, body: text(c.body), files: (c.attachments ?? []).map(fileView), at: c.created_at })) }
    return { item, truncated }
  }
  const remote = link.grant_id.startsWith('fg_')
  const { mission_id: missionId, num, title } = linkedMission(db, link)
  const copy = remote ? getReplicaMission(db, h.user_id, missionId) : null
  const seen = remote ? copy && replicaMissionDetail(db, copy) : grantedMissionExport(db, missionId)
  const items = remote ? listReplicaMissionItems(db, h.user_id, link.grant_id, ITEMS_MAX + 1) : seen ? grantedItemsExport(db, missionId, { limit: ITEMS_MAX + 1 }) : []
  return {
    mission: { num, title, state: seen?.mission.state ?? 'open', status: text(seen?.mission.status), owner: linkedMission(db, link).shared_by === 'me' ? 'own' : 'peer', ...written(null), updated_at: seen?.mission.updated_at ?? null },
    items: cap(items, ITEMS_MAX).map(row).sort((a, b) => (a.state === 'closed') - (b.state === 'closed')),
    milestones: cap(seen?.milestones ?? [], MILESTONES_MAX).map((l) => ({ num: l.num, title: titleText(l.title), body: text(l.body), ...written(l.contributor), at: l.created_at })),
    documents: cap(sharedDocuments(db, h), DOCS_MAX),
    work: openWork(db, link), truncated,
  }
}

// What a call tells the chat agent about the link: labels and states, no
// words of a work session.
export function linkForAgent(db, h) {
  if (!linksWork(db, h)) return null
  const link = activeLink(db, h)
  if (!link) return null
  const m = linkedMission(db, link)
  return { mission: { ref: link.id, num: m.num, title: m.title, written_by: m.shared_by === 'me' ? 'own' : 'peer' }, work: openWork(db, link) }
}

export { conflict, missing, parse, result, viewOf }
