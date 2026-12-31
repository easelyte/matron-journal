// Side effects of contacts and grants (spec 2026-10-02 matron-to-matron
// sharing, phase 1): the consent cards, their tracker mirrors, the audit
// events and the live frames. src/contacts.js and src/grants.js decide what
// happened; every function here is called AFTER their transaction committed
// and is best-effort by contract — a card or an audit line that fails to
// write is logged, and the contact or grant stands.
//
// Three rules hold for everything written here:
//   1. Nothing reaches an agent. The cards and the audit events are
//      client-only (isClientOnlyEvent), the mirrors' markers carry
//      `consent`, and the People conversation has no agent at all. A card
//      that comes from another person — or sends data to one — is answered
//      by a tap on the user's own device; the Coordinator is an agent and
//      never hears of it.
//   2. Each user's log gets its own copy. One transition writes one audit
//      event into EACH side's People conversation, in that side's words.
//   3. Another person's words are peer text: single-line, capped, and
//      stripped of markdown before they sit in a sentence of the journal's.
import { noticeTime } from './time-zone.js'
import { isPrivateDevice, getBoxLogin, markBoxLoginWorked, markBoxLoginNotified } from './db.js'
import { appendAndBroadcast, toEventShape, fanRetitled, PEOPLE_EVENT_TYPE } from './journal.js'
import { createItem, closeItem, TITLE_MAX } from './items.js'
import { consentMarkerPayload, itemMarkerPayload, ITEM_EVENT_TYPE } from './items-marker.js'
import { sanitizePeerText, plainText as plain } from './peer-text.js'
import { ensurePeopleConvo, PEOPLE_TITLE, PEOPLE_SYSTEM } from './people-convo.js'
import { setContactItem, peerRowOf } from './contacts.js'
import { setGrantItem, sharePreview, activeGranteeIds, askOf, getGrantRaw, hiddenGrantProject } from './grants.js'
import { handoverPreview } from './handover.js'
import { handoverChoices, pickableBoxes } from './handover-session.js'
import { getMission } from './missions.js'
import { MISSION_EVENT_TYPE, missionMarkerPayload } from './missions-marker.js'
import { getItem, insertComment, promoteAskingNotices } from './items.js'
import { withdrawOnClose } from './item-handover-http.js'
import { CONSENT_LABEL, consentLink } from './consent-items.js'
import { onIncomingEnded } from './federation-grants.js'
import { settleEndedLinks } from './people-chat-links.js'
import { fedRoomsOf } from './federation-rooms.js'

import { missionGrantees, sharedWithContact } from './visibility.js'
import { projectShareMissions } from './project-shares.js'
import { onGrantEndedRooms } from './person-rooms-events.js'

export const CONTACT_CARD_KIND = 'contact_request'
export const SHARE_CARD_KIND = 'mission_share'
export const HANDOVER_CARD_KIND = 'mission_handover'
export const OWNER_ACTIONS = ['Approve', 'Decline']
export const PEER_ACTIONS = ['Accept', 'Decline']
const JOURNAL = 'journal'
const MISSION_TITLE_CAP = 120

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const safely = (what, fn) => { try { return fn() } catch (err) { console.error(`sharing: ${what} failed (the contact or grant stands)`, err); return null } }
// The four asks below run after the contact or grant has committed. Reaching
// the user (the People conversation, the preview, the card, its mirror) must
// never fail the request that made the row: a failure is logged and the row
// stands, still listed by GET /contacts and GET /grants.
const asking = (what, fn) => (...args) => { safely(what, () => fn(...args)) }
const userName = (db, id) => db.prepare('SELECT name FROM users WHERE id=?').get(id)?.name ?? `user ${id}`
const deviceName = (db, id) => db.prepare('SELECT name FROM devices WHERE id=?').get(id)?.name ?? null
export const addressOf = (row) => (row.peer_journal ? `${row.peer_user}@${row.peer_journal}` : row.peer_user)
const titleOf = (t) => plain(sanitizePeerText(t, MISSION_TITLE_CAP))

// The user's People conversation, announced to connected clients the first
// time it exists (a client lists a conversation from its convo_meta).
export function peopleConvo({ db, hub, safe = safely }, userId) {
  const { id, created } = ensurePeopleConvo(db, userId)
  if (created) {
    safe('people convo announce', () => appendAndBroadcast(db, hub, {
      userId, convoId: id, sender: JOURNAL, type: 'convo_meta', payload: { title: PEOPLE_TITLE, parent_convo_id: null, system: PEOPLE_SYSTEM },
    }))
  }
  return id
}

// A card. `push`: the recipient's pocket rings for a card from another
// person (permission_request is an attention push); the asking side's own
// card rings too, like a spawn card. No sender device: nothing is excluded.
export function card({ db, hub, pushPipeline }, { userId, convoId, sender, payload }) {
  return safely('card', () => {
    const r = appendAndBroadcast(db, hub, { userId, convoId, sender, type: 'permission_request', payload })
    if (!r.duplicate && pushPipeline) {
      safely('card push', () => pushPipeline.onAppend(userId, toEventShape({ seq: r.seq, convo_id: convoId, ts: r.ts, sender, type: 'permission_request', payload }), null))
    }
    return r
  })
}

// One line of the audit trail, in the reader's own People conversation.
// `event` is `contact.<what>` or `grant.<what>`; `summary` is the sentence
// an app that knows nothing else can still show.
export function audit(ctx, userId, { event, summary, contact = null, grant = null, by = null, extra = null }) {
  const { db, hub } = ctx
  safely('audit event', () => {
    const hideProject = grant && userId !== grant.owner_user_id && hiddenGrantProject(grant)
    const payload = {
      event, summary,
      ...(contact ? { contact_id: contact.id, peer: { name: contact.peer_user, address: addressOf(contact) } } : {}),
      ...(grant ? {
        grant_id: grant.id, level: grant.level, subject_kind: grant.subject_kind,
        ...(!hideProject ? { subject_id: grant.subject_id } : {}),
        ...(grant.mission_num != null ? { mission: { id: grant.subject_id, num: grant.mission_num, title: sanitizePeerText(grant.mission_title, MISSION_TITLE_CAP) } } : {}),
        ...(!hideProject && grant.project_num != null ? { project: { id: grant.subject_id, num: grant.project_num, title: sanitizePeerText(grant.project_title, MISSION_TITLE_CAP) } } : {}),
        owner: { user_id: grant.owner_user_id, name: grant.owner_name },
      } : {}),
      ...(by ? { by } : {}),
      ...(extra ?? {}),
    }
    appendAndBroadcast(db, hub, { userId, convoId: peopleConvo(ctx, userId), sender: JOURNAL, type: PEOPLE_EVENT_TYPE, payload })
  })
}

// "Something about your contacts or grants changed": the apps' cue to
// refetch GET /contacts and GET /grants. Client sockets only.
export function changed({ hub }, userId, extra = {}) {
  safely('people frame', () => hub.sendToClients(userId, { kind: 'people', event: 'changed', ...extra }))
}

// File a consent mirror. `sender` is who the marker is from — the asking
// agent for an ask it parked, the journal for a card from another person.
// The marker carries `consent`, so no agent hears of it; it never pushes
// (the card did) and never wakes anything.
export function fileMirror({ db, hub }, { userId, convoId, deviceId, sender, consent, title, body, link, actions, idemKey }) {
  return safely('consent item', () => {
    const { item, duplicate } = createItem(db, {
      userId, kind: 'question', title: cut(title, TITLE_MAX), body, labels: [CONSENT_LABEL], links: [link], actions,
      awaiting: 'user', position: 'top', originConvoId: convoId, originDeviceId: deviceId ?? 0, createdBy: 'agent', consent, idemKey,
    })
    if (!duplicate) {
      appendAndBroadcast(db, hub, {
        userId, convoId, sender, type: ITEM_EVENT_TYPE,
        payload: consentMarkerPayload(item, 'created', 'agent'),
      })
    }
    return item
  })
}

// A notice in the user's People conversation: something about their
// contacts they need to read but not decide (another journal's answer, a
// changed key). It awaits the user with the built-in Seen button. Like a
// mirror, its marker never wakes an agent; `idemKey` makes it once only.
// `push`: it also pushes to every one of the user's devices, as an item an
// agent files for the user does (an approval key added or removed).
export function fileNotice({ db, hub, pushPipeline, safe = safely }, { userId, title, body, idemKey, push = false }) {
  return safe('notice', () => {
    const convoId = peopleConvo({ db, hub, safe }, userId)
    const { item, duplicate } = createItem(db, {
      userId, kind: 'notice', title: cut(title, TITLE_MAX), body, awaiting: 'user', position: 'top',
      originConvoId: convoId, originDeviceId: 0, createdBy: 'agent', idemKey,
    })
    if (!duplicate) {
      const payload = itemMarkerPayload({ item, action: 'created', by: 'agent' })
      const r = appendAndBroadcast(db, hub, { userId, convoId, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload })
      if (push && pushPipeline && !r.duplicate) {
        safe('notice push', () => pushPipeline.onAppend(userId, toEventShape({ seq: r.seq, convo_id: convoId, ts: r.ts, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload }), null))
      }
    }
    return item
  })
}

// Login notice failures must not log user content or cost the box report.
function safelyLoginNotice(what, fn) {
  try { return fn() } catch {
    console.warn(`box_status: ${what} failed`)
    return null
  }
}

const LOGIN_TIME = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })
const loginTime = (db, userId, ms) => noticeTime(db, userId, ms) ?? `${LOGIN_TIME.format(ms)} UTC`

// Claude shares the bridge's daily notice key; Codex uses one per streak. Only
// providers in the new report participate; a missing provider is not recovery.
//
// A notice means "a login that worked has broken", once per break. The
// journal, not the bridge, remembers both halves (box_logins), because a
// bridge forgets them on restart and then reports the same break again as a
// new one:
// - a login never reported working files nothing: that box does not use the
//   provider (Codex installed but never logged in), so there is nothing to fix;
// - once a break's notice is filed, no other is filed until a report says the
//   login works again, even if the user has closed the notice since.
export function reconcileBoxLoginNotices(ctx, { userId, deviceId, logins }) {
  if (!logins) return
  const { db, hub } = ctx
  // A private box's name must never reach an ordinary agent, and a journal
  // notice lives in the People conversation, which has no private owner. So
  // the journal files nothing for a private box; its own bridge files its
  // login-expired notice in its own (private-owned) conversation, and a
  // recovery report still closes that one.
  const isPrivate = isPrivateDevice(db, deviceId)
  for (const [provider, login] of Object.entries(logins)) {
    try {
      const name = provider === 'claude' ? 'Claude' : 'Codex'
      const prefix = `login-broken:${deviceId}:${provider}:`
      const claudePrefix = `${deviceId}:claude-login-expired-`
      const open = db.prepare("SELECT id FROM items WHERE user_id=? AND kind='notice' AND state='open' AND (idem_key LIKE ? OR idem_key LIKE ?)").all(userId, prefix + '%', provider === 'claude' ? claudePrefix + '%' : null)
      if (login.state === 'ok') {
        markBoxLoginWorked(db, { userId, deviceId, provider, at: login.checked_at })
        // Close every still-open streak, including one whose recovery report
        // was missed. A notice already closed by the user stays as it was.
        for (const { id } of open) {
          const out = closeItem(db, {
            userId, itemId: id, resolution: 'done', author: 'agent', deviceId: 0,
            comment: `${name} is signed in again (since ${loginTime(db, userId, login.checked_at)}).`,
          })
          if (out) appendAndBroadcast(db, hub, {
            userId, convoId: out.item.origin_convo_id, sender: JOURNAL, type: ITEM_EVENT_TYPE,
            payload: itemMarkerPayload({ item: out.item, action: 'closed', by: 'agent', comment: out.comment }),
          })
        }
      } else if (login.since !== undefined && !isPrivate) {
        const memory = getBoxLogin(db, deviceId, provider)
        if (memory?.worked_at == null || memory.notified_at != null) continue
        // One open notice per box and provider: `since` lives only in the
        // bridge's memory, so a bridge restart mid-break (or a break that
        // crosses UTC midnight) reports a new streak for the same break. An
        // open notice from before box_logins existed counts as filed.
        if (open.length) {
          markBoxLoginNotified(db, { deviceId, provider, at: login.checked_at, noticeId: open[0].id })
          continue
        }
        const box = plain(sanitizePeerText(deviceName(db, deviceId), 80)) || 'Box'
        const since = new Date(login.since).toISOString()
        const instruction = 'Open a chat there and tap Log in. If that does not work, ask for help.'
        const filed = fileNotice({ ...ctx, safe: safelyLoginNotice }, {
          userId, title: `${name} on ${box} needs you to sign in again`,
          body: [
            `${name} on ${box} signed out at ${loginTime(db, userId, login.since)}.`,
            '',
            instruction,
            '',
            `Until you sign in again, chats on ${box} that use ${name} can't reply.`,
          ].join('\n'),
          idemKey: provider === 'claude' ? claudePrefix + since.split('T')[0] : prefix + login.since, push: true,
        })
        // The idempotency key can bring back the last break's notice (a
        // Claude login that breaks again the same UTC day). That one was
        // already answered by a recovery, so it does not count for this
        // break; a later report, on another day, can still file one.
        if (filed && filed.id !== memory.notice_id) markBoxLoginNotified(db, { deviceId, provider, at: login.checked_at, noticeId: filed.id })
      }
    } catch {
      console.warn('box_status: login notice update failed')
    }
  }
}

// Close a mirror with what happened. `author` 'user' for the user's own
// tap (attributed to the tapping device), 'agent' for everything the
// journal or the other person did. An item the user closed by hand is left
// as they left it. Returns {item, comment} or null.
// `choice`: the answer given (on a card, not on the item's own buttons), kept
// on the mirror so that card still says it after the share is asked again.
export function closeMirror({ db, hub }, { userId, itemId, consent, resolution, author, deviceId = 0, comment, hideProject = false, choice = null }) {
  if (!itemId) return null
  return safely('consent item close', () => {
    const out = closeItem(db, { userId, itemId, resolution, author, deviceId: deviceId ?? 0, comment })
    if (!out) return null
    if (choice) {
      db.prepare('UPDATE items SET chosen_action=?, chosen_actions=? WHERE id=? AND chosen_action IS NULL').run(choice, JSON.stringify([choice]), itemId)
      out.item = getItem(db, userId, itemId)
    }
    appendAndBroadcast(db, hub, {
      userId, convoId: out.item.origin_convo_id, sender: author === 'user' ? `user:${userName(db, userId)}` : JOURNAL, type: ITEM_EVENT_TYPE,
      payload: consentMarkerPayload(hideProject ? { ...out.item, title: 'a project' } : out.item, 'closed', author, out.comment),
    })
    return out
  })
}

// --- Contacts ---------------------------------------------------------------

const contactLink = (id) => ({ url: consentLink('contact', id), title: 'Contact request' })

const contactOwnerAsk = asking('contact approval card', (ctx, who, own) => {
  const peer = plain(own.peer_user)
  const box = plain(sanitizePeerText(who.name, 80))
  const payload = {
    kind: CONTACT_CARD_KIND, direction: 'out', contact_id: own.id,
    peer: { name: own.peer_user, address: addressOf(own) },
    from_device_id: who.deviceId, from_name: sanitizePeerText(who.name, 80), from_convo_id: own.origin_convo_id,
  }
  card(ctx, { userId: own.user_id, convoId: own.origin_convo_id, sender: `agent:${who.name}`, payload })
  const item = fileMirror(ctx, {
    userId: own.user_id, convoId: own.origin_convo_id, deviceId: who.deviceId, sender: `agent:${who.name}`, consent: 'contact',
    title: `Connect with ${peer}?`,
    body: [
      `Your assistant (${box}) wants to connect you with **${peer}**.`,
      '',
      `${peer} will get a request to accept. Connecting doesn't share anything. You can undo it at any time.`,
      '',
      'Tap **Approve** to send the request, or **Decline**. If you do nothing, it goes away after a day and nothing is sent.',
    ].join('\n'),
    link: contactLink(own.id), actions: OWNER_ACTIONS, idemKey: `consent:contact:${own.id}:${own.updated_at}`,
  })
  if (item) setContactItem(ctx.db, own.id, item.id)
})

const contactPeerAsk = asking('contact request card', (ctx, peerRow) => {
  const from = plain(peerRow.peer_user)
  const convoId = peopleConvo(ctx, peerRow.user_id)
  card(ctx, {
    userId: peerRow.user_id, convoId, sender: JOURNAL,
    payload: { kind: CONTACT_CARD_KIND, direction: 'in', contact_id: peerRow.id, peer: { name: peerRow.peer_user, address: addressOf(peerRow) } },
  })
  const item = fileMirror(ctx, {
    userId: peerRow.user_id, convoId, deviceId: 0, sender: JOURNAL, consent: 'contact',
    title: `${from} wants to connect with you`,
    body: [
      `**${from}** wants to connect with you.`,
      '',
      'If you accept, you can share missions and projects with each other. Nothing is shared until you choose. You can remove or block them at any time.',
      '',
      'Tap **Accept** or **Decline**.',
    ].join('\n'),
    link: contactLink(peerRow.id), actions: PEER_ACTIONS, idemKey: `consent:contact:${peerRow.id}:${peerRow.updated_at}`,
  })
  if (item) setContactItem(ctx.db, peerRow.id, item.id)
})

// After requestContact or answerContact. `who` is the caller (the asking
// agent, or the client that tapped); `out` is what the pure layer returned.
// Returns the closed mirror ({item, comment}) of the card the caller just
// answered, when there was one — the item-tap route answers with it.
export function onContactOutcome(ctx, who, out) {
  const own = out.contact
  const peer = plain(addressOf(own))
  const before = out.before ?? null
  const tapped = (comment, resolution = 'decided') => closeMirror(ctx, {
    userId: own.user_id, itemId: before?.item_id, consent: 'contact', resolution, author: 'user', deviceId: who.deviceId, comment,
  })
  let closed = null
  switch (out.outcome) {
    case 'parked':
      contactOwnerAsk(ctx, who, own)
      break
    case 'sent':
    case 'silent':
      closed = tapped(`Approved. The request was sent to ${peer}.`)
      audit(ctx, own.user_id, { event: 'contact.requested', summary: `You asked ${peer} to be your contact`, contact: own, by: own.requested_by })
      if (out.outcome === 'sent' && out.peer) {
        // Their own agent's parked ask is overtaken by this request: one
        // card for them, the accept card.
        if (out.superseded) {
          closeMirror(ctx, {
            userId: out.peer.user_id, itemId: out.superseded.item_id, consent: 'contact', resolution: 'cancelled', author: 'agent',
            comment: `${plain(out.peer.peer_user)} asked you first. Answer their request instead.`,
          })
        }
        contactPeerAsk(ctx, out.peer)
        audit(ctx, out.peer.user_id, { event: 'contact.received', summary: `${plain(out.peer.peer_user)} asked to be your contact`, contact: out.peer })
        changed(ctx, out.peer.user_id, { contact_id: out.peer.id })
      }
      break
    case 'crossed':
    case 'accepted':
      closed = tapped(out.outcome === 'accepted' ? `Accepted. You are now connected with ${peer}.` : `Approved. ${peer} had already asked you, so you are now connected.`)
      audit(ctx, own.user_id, { event: 'contact.accepted', summary: `You and ${peer} are now connected`, contact: own })
      if (out.peer) {
        audit(ctx, out.peer.user_id, { event: 'contact.accepted', summary: `You and ${plain(out.peer.peer_user)} are now connected`, contact: out.peer })
        changed(ctx, out.peer.user_id, { contact_id: out.peer.id })
      }
      break
    case 'withdrawn':
      closed = tapped('Declined. Nothing was sent.')
      break
    case 'declined':
      closed = tapped('Declined.')
      audit(ctx, own.user_id, { event: 'contact.declined', summary: `You declined ${peer}'s contact request`, contact: own })
      if (out.peer) {
        audit(ctx, out.peer.user_id, { event: 'contact.declined', summary: `${plain(out.peer.peer_user)} declined your contact request`, contact: out.peer })
        changed(ctx, out.peer.user_id, { contact_id: out.peer.id })
      }
      break
    case 'expired':
      closeMirror(ctx, { userId: own.user_id, itemId: before?.item_id, consent: 'contact', resolution: 'cancelled', author: 'agent', deviceId: before?.origin_device_id, comment: 'No answer within a day. Nothing was sent.' })
      break
    default: break
  }
  changed(ctx, own.user_id, { contact_id: own.id })
  return closed
}

// After removeContact / blockContact. `verb` is 'removed' or 'blocked'.
// The other person is told only that the contact ended — never that it was
// a block (spec: a block must not be an oracle).
export function onContactEnded(ctx, who, out, verb) {
  const own = out.contact
  const peer = plain(addressOf(own))
  const pendingIn = out.before.state === 'pending_in'
  const awaiting = out.before.state === 'awaiting_user'
  // A card of mine that was still open is answered by this.
  if (pendingIn || awaiting) {
    closeMirror(ctx, {
      userId: own.user_id, itemId: out.before.item_id, consent: 'contact', resolution: 'cancelled',
      author: who.kind === 'agent' ? 'agent' : 'user', deviceId: who.deviceId,
      comment: verb === 'blocked' ? `Blocked ${peer}.` : (awaiting ? 'Cancelled. Nothing was sent.' : 'Declined.'),
    })
  }
  audit(ctx, own.user_id, {
    event: `contact.${verb}`, contact: own, by: who.kind === 'agent' ? 'agent' : 'user',
    summary: verb === 'blocked' ? `You blocked ${peer}` : `You removed ${peer} from your contacts`,
  })
  if (out.peer) {
    const me = plain(out.peer.peer_user)
    // Their open accept card (we withdrew our request) closes with us.
    if (out.peerBefore.state === 'pending_in') {
      closeMirror(ctx, { userId: out.peer.user_id, itemId: out.peerBefore.item_id, consent: 'contact', resolution: 'cancelled', author: 'agent', comment: `${me} withdrew the request.` })
    }
    audit(ctx, out.peer.user_id, {
      event: 'contact.removed', contact: out.peer, by: 'peer',
      summary: out.peerBefore.state === 'active' ? `${me} is no longer your contact` : `${me}'s contact request ended`,
    })
    changed(ctx, out.peer.user_id, { contact_id: out.peer.id })
  }
  for (const g of out.revokedGrants) onGrantRevoked(ctx, g, 'contact_removed')
  for (const r of out.endedIncoming ?? []) onIncomingEnded(ctx, r, 'contact_ended')
  if (own.peer_journal) fedRoomsOf(ctx.db)?.onContactEnded(own.id)
  changed(ctx, own.user_id, { contact_id: own.id })
}

export function onContactUnblocked(ctx, out) {
  audit(ctx, out.contact.user_id, { event: 'contact.unblocked', summary: `You unblocked ${plain(addressOf(out.contact))}`, contact: out.contact, by: 'user' })
  changed(ctx, out.contact.user_id, { contact_id: out.contact.id })
}

// --- Grants -----------------------------------------------------------------

// What makes a card's mirror a new one: the ask's own time (a raise keeps
// the share's updated_at while it waits, so it has its own).
const askStamp = (g) => (g.pending_state ? g.pending_at ?? g.updated_at : g.updated_at)
const shareLink = (id) => ({ url: consentLink('share', id), title: 'Project share' })
const ownerContact = (db, g) => db.prepare('SELECT * FROM contacts WHERE id=?').get(g.contact_id)

const WHAT_CROSSES = "the mission's title, description and status, its steps, and its tasks with their comments and files"
const WHAT_NEVER = 'Your chats, notes, passwords and private computers stay private.'
const WHAT_CONTRIBUTORS_DO = 'add steps, add tasks, comment, close and reopen tasks, and change the mission\'s status'
// The same for the person offered it: what they tap themselves, and what goes through their agent.
const helpWords = (g) => `you can comment on, close and reopen tasks; through your agent you can also add steps and tasks, and ${wholeProject(g) ? 'set a mission’s status' : 'change the mission\'s status'}`
// A waiting raise of a share the person already has at Viewer.
const isRaise = (g) => !!g.pending_state && g.level === 'read' && askOf(g).level === 'contribute'
const RAISE_WORDS = 'You\'re a Viewer now. This makes you an Editor.'
// How a share's level reads in a sentence: the level asked for (a raise
// carries it in pending_level).
const levelWords = (g) => (askOf(g).level === 'contribute' ? 'can contribute' : 'read-only')

const wholeProject = (g) => g.subject_kind === 'project'
const shareTitle = (g) => wholeProject(g)
  ? `Whole project: ${sanitizePeerText(g.project_title, MISSION_TITLE_CAP - 31)}, now and later`
  : sanitizePeerText(g.mission_title, MISSION_TITLE_CAP)
const previewShare = (db, g, includeKeptOut = false) => sharePreview(db, g.subject_id,
  wholeProject(g) ? { ownerId: g.owner_user_id, includeKeptOut } : null)

function shareCardPayload(db, g, direction) {
  return {
    kind: SHARE_CARD_KIND, direction, grant_id: g.id, level: askOf(g).level,
    owner: { user_id: g.owner_user_id, name: g.owner_name },
    grantee: { name: g.grantee_name, address: g.grantee_journal ? `${g.grantee_name}@${g.grantee_journal}` : g.grantee_name },
    mission: { id: g.subject_id, num: wholeProject(g) ? g.project_num : g.mission_num, title: shareTitle(g) },
    ...(wholeProject(g) ? { subject: { kind: 'project', id: g.subject_id, num: g.project_num, title: sanitizePeerText(g.project_title, MISSION_TITLE_CAP) } } : {}),
    preview: previewShare(db, g, direction === 'out'),
    ...(direction === 'in' && isRaise(g) ? { raise: true, from_level: g.level } : {}),
  }
}

const shareOwnerAsk = asking('share approval card', (ctx, who, g) => {
  const { db } = ctx
  const to = plain(g.grantee_journal ? `${g.grantee_name}@${g.grantee_journal}` : g.grantee_name)
  const p = previewShare(db, g)
  card(ctx, {
    userId: g.owner_user_id, convoId: g.origin_convo_id, sender: `agent:${who.name}`,
    payload: { ...shareCardPayload(db, g, 'out'), from_device_id: who.deviceId, from_name: sanitizePeerText(who.name, 80), from_convo_id: g.origin_convo_id },
  })
  const item = fileMirror(ctx, {
    userId: g.owner_user_id, convoId: g.origin_convo_id, deviceId: who.deviceId, sender: `agent:${who.name}`, consent: 'share',
    title: wholeProject(g) ? `Share the whole project “${titleOf(g.project_title)}” with ${to}?` : `Share "${titleOf(shareTitle(g))}" with ${to}?`,
    body: [
      wholeProject(g)
        ? `${plain(sanitizePeerText(who.name, 80))} wants to share the whole project “${titleOf(g.project_title)}” with ${to}.`
        : `Your assistant (${plain(sanitizePeerText(who.name, 80))}) wants to share the mission **${titleOf(g.mission_title)}** with **${to}**.`,
      '',
      wholeProject(g)
        ? `${to} will see every eligible mission in this project: ${p.missions} now${p.finished ? `, ${p.finished} of them finished` : ''}. That includes tasks, comments and attached files.`
        : `- **What ${to} will see:** ${WHAT_CROSSES}.`,
      ...(wholeProject(g) ? ['**Anything you or Claude add to this project later is shared too, without asking you again.**', 'Your chats and documents stay private.'] : []),
      `- **Right now that is:** ${p.milestones} step(s), ${p.items} task(s) and ${p.comments} comment(s).`,
      `- **Stays up to date:** ${to} sees new changes as they happen, until you or ${to} stop sharing.`,
      askOf(g).level === 'contribute'
        ? `- **${to} can also help:** ${to} and ${to}'s assistants can ${wholeProject(g) ? 'add steps, tasks and comments, close and reopen tasks, and set a mission’s status' : WHAT_CONTRIBUTORS_DO}. Their changes are marked as theirs. They cannot rename, close or share the ${wholeProject(g) ? 'project' : 'mission'} with anyone else, or attach files.`
        : `- **View only:** ${to} cannot change anything.`,
      '',
      WHAT_NEVER,
      '',
      `Tap **Approve** to send it to ${to} to accept, or **Decline**. If you do nothing, it goes away after a day and nothing is shared.`,
    ].join('\n'),
    link: shareLink(g.id), actions: OWNER_ACTIONS, idemKey: `consent:share:${g.id}:owner:${askStamp(g)}`,
  })
  if (item) setGrantItem(db, g.id, 'owner', item.id)
})

const shareGranteeAsk = asking('share offer card', (ctx, g) => {
  const { db } = ctx
  const from = plain(g.owner_name)
  const convoId = peopleConvo(ctx, g.grantee_user_id)
  card(ctx, { userId: g.grantee_user_id, convoId, sender: JOURNAL, payload: shareCardPayload(db, g, 'in') })
  const item = fileMirror(ctx, {
    userId: g.grantee_user_id, convoId, deviceId: 0, sender: JOURNAL, consent: 'share',
    title: `${from} wants to share ${wholeProject(g) ? `the whole project “${titleOf(g.project_title)}”` : `"${titleOf(shareTitle(g))}"`} with you${askOf(g).level === 'contribute' ? ' (you can help)' : ''}`,
    body: [
      // A list row shows the first line: a raised mission says it is a raise there.
      ...(isRaise(g) && !wholeProject(g) ? [RAISE_WORDS, ''] : []),
      wholeProject(g)
        ? `${from} wants to share the whole project “${titleOf(g.project_title)}” with you.`
        : `**${from}** wants to share the mission **${titleOf(g.mission_title)}** with you${askOf(g).level === 'contribute' ? ', and lets you help' : ''}.`,
      '',
      ...(isRaise(g) && wholeProject(g) ? [RAISE_WORDS, ''] : []),
      wholeProject(g)
        ? `You will see its ${previewShare(db, g).missions} missions, and new ones as they are added.`
        : `- **You will see:** ${WHAT_CROSSES}. It stays up to date under "shared by ${from}".`,
      askOf(g).level === 'contribute'
        ? `- **You can help:** ${helpWords(g)}. Your changes are marked as yours. Nothing else of yours is shared.`
        : '- **View only:** you cannot change it, and nothing of yours is shared back.',
      `- Either of you can stop sharing at any time.`,
      '',
      'Tap **Accept** or **Decline**.',
    ].join('\n'),
    link: shareLink(g.id), actions: PEER_ACTIONS, idemKey: `consent:share:${g.id}:grantee:${askStamp(g)}`,
  })
  if (item) setGrantItem(db, g.id, 'grantee', item.id)
})

const verb = (g) => (askOf(g).level === 'contribute' ? 'help with' : 'view')

// The grantee's contact row for the owner — what their audit lines hang on.
const granteeContact = (db, g) => peerRowOf(db, ownerContact(db, g))

// After shareMission / shareProject or answerGrant. Returns the closed
// mirror of the card the caller just answered, when there was one.
export function onGrantOutcome(ctx, who, out) {
  // What was asked: the row as it stood before an answer, else as it is.
  if (askOf(out.before ?? out.grant).level === 'owner') return onHandoverOutcome(ctx, who, out)
  const { db, hub } = ctx
  const g = out.grant
  const before = out.before ?? null
  // A grantee on another journal: their journal raises their card and
  // writes their log (src/federation-grants.js). Only the owner's side is
  // written here.
  const remote = !!g.grantee_journal
  const to = plain(remote ? `${g.grantee_name}@${g.grantee_journal}` : g.grantee_name)
  const from = plain(g.owner_name)
  const oc = ownerContact(db, g)
  const gc = remote ? null : granteeContact(db, g)
  const ownerTap = (comment, choice = 'Decline') => closeMirror(ctx, { userId: g.owner_user_id, itemId: before?.owner_item_id, consent: 'share', resolution: 'decided', author: 'user', deviceId: who.deviceId, comment, choice })
  const hideProject = hiddenGrantProject(g)
  const granteeTap = (comment, choice = 'Decline') => closeMirror(ctx, { userId: g.grantee_user_id, itemId: before?.grantee_item_id, consent: 'share', resolution: 'decided', author: 'user', deviceId: who.deviceId, comment, hideProject, choice })
  let closed = null
  switch (out.outcome) {
    case 'parked':
      shareOwnerAsk(ctx, who, g)
      break
    case 'sent':
      closed = ownerTap(`Approved. ${to} has been asked to accept.`, 'Approve')
      // `quiet`: sent without the owner's tap, to a trusted person
      // (sharing-http.js autoShare). The line is kept, but silent.
      audit(ctx, g.owner_user_id, {
        event: 'grant.offered', summary: `You offered ${to} ${subjectWords(g)} to ${verb(g)}`, contact: oc, grant: g, by: g.pending_by ?? g.requested_by,
        ...(out.quiet ? { extra: { silent: true, auto: 'trusted_person' } } : {}),
      })
      if (remote) break
      shareGranteeAsk(ctx, g)
      audit(ctx, g.grantee_user_id, { event: 'grant.received', summary: `${from} offered you ${subjectWordsFor(g)} to ${verb(g)}`, contact: gc, grant: g })
      changed(ctx, g.grantee_user_id, { grant_id: g.id })
      break
    case 'withdrawn':
      if (before?.pending_state === 'pending') {
        closed = closeMirror(ctx, { userId: g.grantee_user_id, itemId: before.grantee_item_id, consent: 'share', resolution: 'cancelled', author: 'agent', comment: `${from} took back the offer to help.${hideProject ? '' : ' You can still view it.'}`, hideProject })
        audit(ctx, g.owner_user_id, { event: 'grant.withdrawn', summary: `You took back the offer for ${to} to help with ${subjectWords(g)}`, contact: oc, grant: g, by: 'you' })
        audit(ctx, g.grantee_user_id, { event: 'grant.withdrawn', summary: `${from} took back the offer to help with ${subjectWordsFor(g)}`, contact: gc, grant: g, by: 'peer' })
        changed(ctx, g.grantee_user_id, { grant_id: g.id })
      } else {
        closed = ownerTap('Declined. Nothing was shared.')
      }
      break
    case 'unavailable':
      closed = ownerTap(`Approved, but you are no longer connected with ${to}. Nothing was shared.`, 'Approve')
      break
    case 'expired':
      closeMirror(ctx, { userId: g.owner_user_id, itemId: before?.owner_item_id, consent: 'share', resolution: 'cancelled', author: 'agent', deviceId: before?.origin_device_id, comment: 'No answer within a day. Nothing was shared.' })
      break
    case 'accepted':
      if (remote) {
        audit(ctx, g.owner_user_id, { event: 'grant.accepted', summary: `${to} accepted ${subjectWords(g)} (${g.level === 'contribute' ? 'they can help' : 'view only'})`, contact: oc, grant: g, by: 'peer' })
        break
      }
      closed = granteeTap(`Accepted. The ${kindOf(g)} is now in your shared list, shared by ${from}.`, 'Accept')
      audit(ctx, g.grantee_user_id, { event: 'grant.accepted', summary: `You accepted ${subjectWordsFor(g)} from ${from}`, contact: gc, grant: g })
      audit(ctx, g.owner_user_id, { event: 'grant.accepted', summary: `${to} accepted ${subjectWords(g)} (${g.level === 'contribute' ? 'they can help' : 'view only'})`, contact: oc, grant: g })
      // A raise (the grantee already had the mission) changes what they may
      // do with it; a new share adds it to their list.
      if (out.shareBefore) publishMissionShareDiff(ctx, out.shareBefore)
      else safely('shared frame', () => hub.sendToClients(g.grantee_user_id, before?.state === 'active'
        ? { kind: 'shared', event: 'mission_changed', mission_id: g.subject_id, what: 'grant', grant_id: g.id, owner: { user_id: g.owner_user_id, name: g.owner_name } }
        : { kind: 'shared', event: 'mission_added', mission_id: g.subject_id, grant_id: g.id, owner: { user_id: g.owner_user_id, name: g.owner_name } }))
      changed(ctx, g.owner_user_id, { grant_id: g.id })
      break
    case 'lowered':
      audit(ctx, g.owner_user_id, { event: 'grant.lowered', summary: `You changed ${to}'s access to ${subjectWords(g)} to view only`, contact: oc, grant: g, by: 'you' })
      audit(ctx, g.grantee_user_id, { event: 'grant.lowered', summary: `${from} changed your access to ${subjectWordsFor(g)} to view only`, contact: gc, grant: g, by: 'peer' })
      if (out.shareBefore) publishMissionShareDiff(ctx, out.shareBefore)
      else safely('shared frame', () => hub.sendToClients(g.grantee_user_id, { kind: 'shared', event: 'mission_changed', mission_id: g.subject_id, what: 'grant', grant_id: g.id, owner: { user_id: g.owner_user_id, name: g.owner_name } }))
      changed(ctx, g.grantee_user_id, { grant_id: g.id })
      break
    case 'declined':
      if (remote) {
        audit(ctx, g.owner_user_id, { event: 'grant.declined', summary: `${to} declined ${subjectWords(g)}`, contact: oc, grant: g, by: 'peer' })
        break
      }
      closed = granteeTap('Declined.')
      audit(ctx, g.grantee_user_id, { event: 'grant.declined', summary: `You declined ${subjectWordsFor(g)} from ${from}`, contact: gc, grant: g })
      audit(ctx, g.owner_user_id, { event: 'grant.declined', summary: `${to} declined ${subjectWords(g)}`, contact: oc, grant: g })
      changed(ctx, g.owner_user_id, { grant_id: g.id })
      break
    default: break
  }
  changed(ctx, !remote && (out.outcome === 'accepted' || out.outcome === 'declined') ? g.grantee_user_id : g.owner_user_id, { grant_id: g.id })
  return closed
}

// A grant ended: `before` is the row as it stood (with RAW's joined names),
// `by` is 'owner' | 'grantee' | 'contact_removed'. Closes whichever card
// was still open, writes both audit lines, and tells the grantee's apps to
// drop the mission at once.
export function onGrantRevoked(ctx, before, by, who = null, shareBefore = null) {
  const { db, hub } = ctx
  // revokeGrantsBetween hands back bare grants rows; the names come from
  // the same join every other path uses.
  // A merge changes project visibility after the grant snapshot was taken.
  const g = before.owner_name && !wholeProject(before) ? before : { ...before, ...namesOf(db, before.id) }
  const state = before.state
  // A grantee on another journal hears of it from their own journal.
  const remote = !!g.grantee_journal
  const to = plain(remote ? `${g.grantee_name}@${g.grantee_journal}` : g.grantee_name)
  const from = plain(g.owner_name)
  const oc = ownerContact(db, g)
  const gc = oc && !remote ? granteeContact(db, g) : null
  const why = by === 'contact_removed' ? 'You are no longer connected, so sharing stopped.' : (by === 'owner' ? 'Taken back.' : 'Stopped.')
  const actor = (side) => (by === side && who?.kind !== 'agent' ? { author: 'user', deviceId: who?.deviceId } : { author: 'agent' })
  // An ask still open (a share, a hand-over, or the raise of an active
  // share) closes its card with it.
  const ask = askOf(before)
  const consent = ask.level === 'owner' ? 'handover' : 'share'
  if (ask.state === 'awaiting_owner') {
    closeMirror(ctx, { userId: g.owner_user_id, itemId: before.owner_item_id, consent, resolution: 'cancelled', comment: `${why} Nothing was shared.`, ...actor('owner') })
  }
  if (ask.state === 'pending' && !remote) {
    closeMirror(ctx, { userId: g.grantee_user_id, itemId: before.grantee_item_id, consent, resolution: 'cancelled', comment: by === 'grantee' ? 'Declined.' : `${from} withdrew the offer.`, hideProject: hiddenGrantProject(g), ...actor('grantee') })
  }
  // The grantee was never told of a row that was never sent to them.
  if (before.sent_at != null && !remote) {
    audit(ctx, g.grantee_user_id, {
      event: 'grant.revoked', contact: gc, grant: g, by: by === 'grantee' ? 'you' : 'peer',
      summary: by === 'grantee' ? `You stopped the sharing of ${subjectWordsFor(g)} from ${from}` : `${from} stopped sharing ${subjectWordsFor(g)}`,
    })
    if (shareBefore) publishMissionShareDiff(ctx, shareBefore)
    else if (state === 'active' && g.level !== 'owner') {
      // Contact removal has already revoked the rows. The eligible project
      // members describe the former scope without identifying kept-out work.
      const ids = wholeProject(g) ? projectShareMissions(db, g.subject_id, g.owner_user_id) : [g.subject_id]
      for (const id of ids) {
        if (sharedWithContact(db, id, g.contact_id)) continue
        safely('shared frame', () => hub.sendToClients(g.grantee_user_id, { kind: 'shared', event: 'mission_removed', mission_id: id, grant_id: g.id }))
        onGrantEndedRooms(ctx, id, g.contact_id)
      }
    }
    changed(ctx, g.grantee_user_id, { grant_id: g.id })
  }
  audit(ctx, g.owner_user_id, {
    event: 'grant.revoked', contact: oc, grant: g, by: by === 'owner' ? 'you' : 'peer',
    summary: by === 'grantee' ? `${to} stopped the sharing of ${subjectWords(g)}` : `You stopped sharing ${subjectWords(g)} with ${to}`,
  })
  changed(ctx, g.owner_user_id, { grant_id: g.id })
  settleEndedLinks(ctx)
}

// The joined names of a grant row (getGrantRaw's columns), for a bare row.
function namesOf(db, id) {
  const r = getGrantRaw(db, id)
  if (!r) return {}
  const { grantee_user_id, grantee_name, grantee_journal, owner_name, mission_num, mission_title, project_num, project_title, project_visible } = r
  return { grantee_user_id, grantee_name, grantee_journal, owner_name, mission_num, mission_title, project_num, project_title, project_visible }
}

// --- Hand-over ----------------------------------------------------------------

const handoverLink = (id) => ({ url: consentLink('handover', id), title: 'Handing over' })
// The subject in the owner's words (their own number) and in the
// recipient's (the title alone: the number is not theirs).
const subjectWords = (g) => (g.subject_kind === 'project'
  ? `the project "${titleOf(g.project_title)}"`
  : `the mission "${titleOf(g.mission_title)}"`)
const kindOf = (g) => (g.subject_kind === 'project' ? 'project' : 'mission')
const subjectWordsFor = (g) => hiddenGrantProject(g) ? 'a project' : subjectWords(g)
const subjectOf = (g, direction) => {
  const title = sanitizePeerText(g.subject_kind === 'project' ? g.project_title : g.mission_title, MISSION_TITLE_CAP)
  if (direction === 'in') return { kind: g.subject_kind, title }
  return { kind: g.subject_kind, id: g.subject_id, num: g.subject_kind === 'project' ? g.project_num : g.mission_num, title }
}
const previewOf = (db, g) => handoverPreview(db, { kind: g.subject_kind, id: g.subject_id, ownerUserId: g.owner_user_id })
// The brief inside a mirror's body, which is markdown in the journal's own
// voice: quoted, one line at a time, with nothing that could format it.
const quoteBrief = (brief) => String(brief ?? '').split('\n').map((l) => `> ${plain(l)}`).join('\n')
const counts = (p, attachments) => `${p.missions} mission(s), ${p.milestones} step(s), ${p.items} task(s), ${p.comments} comment(s), ${attachments} file(s)`

// The card payloads. The owner's previews the attachment list, to untick
// (POST /grants/:id/answer {exclude_media}); the recipient's carries the
// counts of what will actually arrive, and nothing that names the owner's
// numbers, boxes or conversations.
function handoverCardPayload(db, g, direction) {
  const p = previewOf(db, g)
  const base = {
    kind: HANDOVER_CARD_KIND, direction, grant_id: g.id, level: 'owner',
    owner: { user_id: g.owner_user_id, name: g.owner_name },
    grantee: { name: g.grantee_name, address: g.grantee_journal ? `${g.grantee_name}@${g.grantee_journal}` : g.grantee_name },
    subject: subjectOf(g, direction), brief: g.brief ?? '',
    // What the owner keeps on the copy: 'read' or 'contribute'. The owner's
    // card can change it (POST /grants/:id/answer {keep_level}).
    keep_level: g.keep_level === 'contribute' ? 'contribute' : 'read',
  }
  if (direction === 'out') return { ...base, preview: p }
  const excluded = new Set(g.exclude_media ? JSON.parse(g.exclude_media) : [])
  // The recipient's choices, as a talk request's card offers them: Accept,
  // New session (on their Coordinator's box), Pick a box, Decline — with the
  // boxes "Pick a box" offers, so an app can show its own picker.
  return {
    ...base,
    preview: { missions: p.missions, milestones: p.milestones, items: p.items, comments: p.comments, attachments: p.attachments.filter((a) => !excluded.has(a.media_id)).length },
    choices: handoverChoices(db, g.grantee_user_id),
    pick_options: pickableBoxes(db, g.grantee_user_id),
  }
}

const handoverOwnerAsk = asking('hand-over approval card', (ctx, who, g) => {
  const { db } = ctx
  const to = plain(g.grantee_name)
  const payload = { ...handoverCardPayload(db, g, 'out'), from_device_id: who.deviceId, from_name: sanitizePeerText(who.name, 80), from_convo_id: g.origin_convo_id }
  card(ctx, { userId: g.owner_user_id, convoId: g.origin_convo_id, sender: `agent:${who.name}`, payload })
  const p = payload.preview
  const item = fileMirror(ctx, {
    userId: g.owner_user_id, convoId: g.origin_convo_id, deviceId: who.deviceId, sender: `agent:${who.name}`, consent: 'handover',
    title: `Give ${subjectWords(g).replace(/^the (project|mission) /, '')} to ${to}?`,
    body: [
      `Your assistant (${plain(sanitizePeerText(who.name, 80))}) wants to give **${subjectWords(g)}** to **${to}**.`,
      '',
      `- **What goes with it:** ${counts(p, p.attachments.length)}${p.attachments.length ? ` (${p.attachments.map((a) => plain(sanitizePeerText(a.name, 80)) || 'a file').join(', ')})` : ''}. Untick files on the card to leave them out.`,
      `- **Then:** ${to} gets their own copy. Your ${kindOf(g)} is closed as given to ${to}, its open tasks are cancelled, and you keep ${g.keep_level === 'contribute' ? 'helping on' : 'a view of'} the copy until ${to} ends it.${g.keep_level === 'contribute' ? '' : ' To keep helping instead, switch it on the card.'}`,
      '',
      WHAT_NEVER,
      '',
      '**The note your assistant wrote for them:**',
      '',
      quoteBrief(g.brief),
      '',
      `Tap **Approve** to send it to ${to} to accept, or **Decline**. To say why, decline and reply here. Your assistant will see it. If you do nothing, it goes away after a day and nothing is sent.`,
    ].join('\n'),
    link: handoverLink(g.id), actions: OWNER_ACTIONS, idemKey: `consent:handover:${g.id}:owner:${askStamp(g)}`,
  })
  if (item) setGrantItem(db, g.id, 'owner', item.id)
})

const handoverGranteeAsk = asking('hand-over offer card', (ctx, g) => {
  const { db } = ctx
  const from = plain(g.owner_name)
  const convoId = peopleConvo(ctx, g.grantee_user_id)
  const payload = handoverCardPayload(db, g, 'in')
  card(ctx, { userId: g.grantee_user_id, convoId, sender: JOURNAL, payload })
  const item = fileMirror(ctx, {
    userId: g.grantee_user_id, convoId, deviceId: 0, sender: JOURNAL, consent: 'handover',
    title: `${from} wants to give you "${titleOf(g.subject_kind === 'project' ? g.project_title : g.mission_title)}"`,
    body: [
      `**${from}** wants to give ${subjectWordsFor(g)} to you.`,
      '',
      `- **You would get:** ${counts(payload.preview, payload.preview.attachments)}, as your own ${kindOf(g)}.`,
      g.keep_level === 'contribute'
        ? `- ${from} stays on to help: they can add steps and tasks, comment, and change the status. You can end that at any time.`
        : `- ${from} can still view it. You can end that at any time.`,
      '',
      `**${from}'s note** (the first step of your copy):`,
      '',
      quoteBrief(g.brief),
      '',
      `Tap **Accept** or **Decline**.${payload.choices.includes('New session') ? ' **New session** also starts a new chat that reads the note and carries on.' : ''}${payload.choices.includes('Pick a box') ? ' **Pick a box** lets you choose which computer that chat runs on.' : ''}`,
    ].join('\n'),
    link: handoverLink(g.id), actions: payload.choices, idemKey: `consent:handover:${g.id}:grantee:${askStamp(g)}`,
  })
  if (item) setGrantItem(db, g.id, 'grantee', item.id)
})

// What applyHandover did, told to both logs: the old owner's original
// closes and its conversations leave it (each marker says where it went),
// its cancelled items say so, the new owner's copies appear, and the old
// owner gains the copies in their shared list.
function announceHandover(ctx, g, h) {
  const { db, hub } = ctx
  const to = g.grantee_name
  const owner = g.owner_user_id
  const marker = (userId, convoId, mission, action) => safely('handover marker', () => appendAndBroadcast(db, hub, {
    userId, convoId, sender: JOURNAL, type: MISSION_EVENT_TYPE,
    payload: { ...missionMarkerPayload({ mission, action, by: 'user' }), ...(userId === owner && action !== 'current_changed' ? { handed_over: { to } } : {}) },
  }))
  for (const o of h.originals) {
    const m = getMission(db, owner, o.missionId)
    if (!m) continue
    marker(owner, m.origin_convo_id, m, 'closed')
    for (const it of o.closedItems) {
      notifyGrantees(ctx, m.id, 'item', it.item.id)
      safely('handover item marker', () => {
        const item = withdrawOnClose(ctx, owner, it.item.id) ?? getItem(db, owner, it.item.id) ?? it.item
        appendAndBroadcast(db, hub, { userId: owner, convoId: item.origin_convo_id, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload: itemMarkerPayload({ item, action: 'closed', by: 'agent', comment: it.comment }) })
      })
    }
    for (const l of o.left) {
      marker(owner, l.convoId, m, 'left')
      if (l.currentMissionId) { const cur = getMission(db, owner, l.currentMissionId); if (cur) marker(owner, l.convoId, cur, 'current_changed') }
      safely('handover retitle', () => fanRetitled(db, hub, l.retitled))
    }
    notifyGrantees(ctx, m.id, 'mission')
  }
  if (h.peopleConvo.created) {
    safely('people convo announce', () => appendAndBroadcast(db, hub, {
      userId: g.grantee_user_id, convoId: h.peopleConvo.id, sender: JOURNAL, type: 'convo_meta', payload: { title: PEOPLE_TITLE, parent_convo_id: null, system: PEOPLE_SYSTEM },
    }))
  }
  for (const c of h.copies) {
    const m = getMission(db, g.grantee_user_id, c.id)
    if (m) marker(g.grantee_user_id, h.peopleConvo.id, m, 'created')
  }
  for (const r of h.reverse) {
    safely('shared frame', () => hub.sendToClients(owner, { kind: 'shared', event: 'mission_added', mission_id: r.missionId, grant_id: r.id, owner: { user_id: g.grantee_user_id, name: g.grantee_name } }))
  }
}

// Why a hand-over can no longer happen, in a sentence's words.
const REFUSAL_WORDS = {
  private_mission: 'it now comes from a private computer',
  mission_closed: 'the mission has been closed',
  project_closed: 'the project has been closed',
  empty_project: 'no open mission is left in it',
  handed_over: 'it has already been given away',
  pending: 'it is already being given to someone else',
  handover_changed: 'it has changed since you approved it',
  kept_out_missions: 'it still has open missions marked Keep out of sharing',
}

// A note on a card: closes its mirror when still open, else adds the line
// to its thread (an answered card still says what became of it).
function noteMirror(ctx, { userId, itemId, consent, comment, hideProject = false }) {
  if (!itemId) return
  if (closeMirror(ctx, { userId, itemId, consent, resolution: 'cancelled', author: 'agent', comment, hideProject })) return
  safely('card note', () => {
    const { db, hub } = ctx
    const item = getItem(db, userId, itemId)
    if (!item) return
    // A status line with a meta: listComments drops a status row whose meta is null.
    const c = insertComment(db, { itemId, userId, author: 'agent', deviceId: 0, kind: 'status', body: comment, attachments: [], meta: { note: 'ended' }, idemKey: null, now: Date.now() })
    appendAndBroadcast(db, hub, { userId, convoId: item.origin_convo_id, sender: JOURNAL, type: ITEM_EVENT_TYPE, payload: consentMarkerPayload(hideProject ? { ...item, title: 'a project' } : item, 'updated', 'agent', c) })
  })
}

// Another ask on a subject that has just been handed over ended with it
// (handover.js endOtherAsks): its open cards close and say so.
function onAskEndedByHandover(ctx, row, to) {
  const g = { ...row, ...namesOf(ctx.db, row.id) }
  const ask = askOf(row)
  const consent = ask.level === 'owner' ? 'handover' : 'share'
  const comment = `Ended. The ${kindOf(g)} was given to ${plain(to)}.`
  if (ask.state === 'awaiting_owner') noteMirror(ctx, { userId: g.owner_user_id, itemId: row.owner_item_id, consent, comment })
  if (ask.state === 'pending') {
    noteMirror(ctx, { userId: g.grantee_user_id, itemId: row.grantee_item_id, consent, comment, hideProject: hiddenGrantProject(g) })
    changed(ctx, g.grantee_user_id, { grant_id: g.id })
  }
  changed(ctx, g.owner_user_id, { grant_id: g.id })
}

function onHandoverOutcome(ctx, who, out) {
  const { db } = ctx
  const g = out.grant
  const before = out.before ?? null
  const to = plain(g.grantee_name)
  const from = plain(g.owner_name)
  const oc = ownerContact(db, g)
  const gc = granteeContact(db, g)
  const tap = (side, comment) => closeMirror(ctx, {
    userId: side === 'owner' ? g.owner_user_id : g.grantee_user_id, itemId: side === 'owner' ? before?.owner_item_id : before?.grantee_item_id,
    consent: 'handover', resolution: 'decided', author: 'user', deviceId: who.deviceId, comment, hideProject: side === 'grantee' && hiddenGrantProject(g),
  })
  let closed = null
  switch (out.outcome) {
    case 'parked':
      handoverOwnerAsk(ctx, who, g)
      break
    case 'sent':
      closed = tap('owner', `Approved. ${to} has been asked to accept.`)
      audit(ctx, g.owner_user_id, { event: 'grant.handover_offered', summary: `You offered to give ${to} ${subjectWords(g)}`, contact: oc, grant: g, by: g.pending_by ?? g.requested_by })
      handoverGranteeAsk(ctx, g)
      audit(ctx, g.grantee_user_id, { event: 'grant.handover_received', summary: `${from} offered to give you ${subjectWordsFor(g)}`, contact: gc, grant: g })
      changed(ctx, g.grantee_user_id, { grant_id: g.id })
      break
    case 'withdrawn':
      closed = tap('owner', 'Declined. Nothing was sent.')
      break
    case 'unavailable':
      closed = tap('owner', `Approved, but you are no longer connected with ${to}. Nothing was sent.`)
      break
    case 'expired':
      closeMirror(ctx, { userId: g.owner_user_id, itemId: before?.owner_item_id, consent: 'handover', resolution: 'cancelled', author: 'agent', deviceId: before?.origin_device_id, comment: 'No answer within a day. Nothing was sent.' })
      break
    case 'refused': {
      // At the owner's approval (nothing reached the recipient) or at the
      // recipient's accept (both cards are told).
      const why = REFUSAL_WORDS[out.reason] ?? 'it can no longer be given away'
      const ownerWhy = out.keptOut
        ? `it still has ${out.keptOut} open ${out.keptOut === 1 ? 'mission' : 'missions'} marked Keep out of sharing` : why
      const atAccept = askOf(before).state === 'pending'
      noteMirror(ctx, { userId: g.owner_user_id, itemId: before?.owner_item_id, consent: 'handover', comment: `Ended: ${ownerWhy}. Nothing was given.` })
      if (atAccept) {
        noteMirror(ctx, { userId: g.grantee_user_id, itemId: before?.grantee_item_id, consent: 'handover', comment: `Ended: ${why}. Nothing was given.`, hideProject: hiddenGrantProject(g) })
        audit(ctx, g.owner_user_id, { event: 'grant.handover_ended', summary: `Giving ${subjectWords(before)} to ${to} ended: ${ownerWhy}`, contact: oc, grant: g })
        audit(ctx, g.grantee_user_id, { event: 'grant.handover_ended', summary: `Getting ${subjectWordsFor(before)} from ${from} ended: ${why}`, contact: gc, grant: g })
        changed(ctx, g.owner_user_id, { grant_id: g.id })
      }
      break
    }
    case 'handed_over': {
      const h = out.handover
      closed = tap('grantee', `Accepted. It is now yours.`)
      // The owner's own card, if a client asked, never existed; if an agent
      // asked, it was closed when the owner approved.
      audit(ctx, g.grantee_user_id, { event: 'grant.handover_accepted', summary: `You took over ${subjectWordsFor(before ?? g)} from ${from}`, contact: gc, grant: g })
      audit(ctx, g.owner_user_id, { event: 'grant.handover_accepted', summary: `${to} took over ${subjectWords(before ?? g)}`, contact: oc, grant: g })
      announceHandover(ctx, before ?? g, h)
      for (const row of h.endedAsks) onAskEndedByHandover(ctx, row, g.grantee_name)
      // A raised mission share ends here. A project grant can still cover
      // the original while the recipient owns the copy.
      if (out.shareBefore) publishMissionShareDiff(ctx, out.shareBefore)
      else if (before?.state === 'active' && g.subject_kind === 'mission') {
        safely('shared frame', () => ctx.hub.sendToClients(g.grantee_user_id, { kind: 'shared', event: 'mission_removed', mission_id: g.subject_id, grant_id: g.id }))
      }
      changed(ctx, g.owner_user_id, { grant_id: g.id })
      break
    }
    case 'declined':
      closed = tap('grantee', 'Declined.')
      audit(ctx, g.grantee_user_id, { event: 'grant.handover_declined', summary: `You declined ${subjectWordsFor(g)} from ${from}`, contact: gc, grant: g })
      audit(ctx, g.owner_user_id, { event: 'grant.handover_declined', summary: `${to} declined ${subjectWords(g)}`, contact: oc, grant: g })
      changed(ctx, g.owner_user_id, { grant_id: g.id })
      break
    default: break
  }
  changed(ctx, ['handed_over', 'declined'].includes(out.outcome) || (out.outcome === 'refused' && askOf(before).state === 'pending') ? g.grantee_user_id : g.owner_user_id, { grant_id: g.id })
  return closed
}

// --- Live -------------------------------------------------------------------

export function snapshotMissionShares(db, ids) {
  return new Map(ids.map((id) => [id, new Map(missionGrantees(db, id).map((g) => [g.userId, g]))]))
}

export function snapshotGrantShares(db, g) {
  if (!g || g.grantee_journal) return null
  return snapshotMissionShares(db, wholeProject(g) ? projectShareMissions(db, g.subject_id, g.owner_user_id) : [g.subject_id])
}

export function publishMissionShareDiff(ctx, before, { projectChanged = false } = {}) {
  const { db, hub } = ctx
  safely('live share change', () => {
    const after = snapshotMissionShares(db, [...before.keys()])
    for (const [missionId, old] of before) {
      const current = after.get(missionId)
      for (const userId of new Set([...old.keys(), ...current.keys()])) {
        const previous = old.get(userId)
        const next = current.get(userId)
        const grantChanged = previous?.id !== next?.id || previous?.level !== next?.level
        if (!grantChanged && !projectChanged) continue
        const event = !next ? 'mission_removed' : previous ? 'mission_changed' : 'mission_added'
        const grant = next ?? previous
        if (!next) onGrantEndedRooms(ctx, missionId, grant.contactId)
        const owner = next ? { user_id: next.ownerId, name: userName(db, next.ownerId) } : null
        hub.sendToClients(userId, { kind: 'shared', event, mission_id: missionId, grant_id: grant.id,
          ...(owner ? { owner } : {}), ...(event === 'mission_changed' ? { what: grantChanged ? 'grant' : 'mission' } : {}) })
      }
    }
  })
}

// A write landed on a mission: tell every active grantee's apps, so the
// shared view follows the owner's as it happens. An invalidation, not the
// content — the grantee refetches through the sieved reads, so nothing
// here can leak what those reads would withhold. `what` is 'mission' |
// 'milestone' | 'item'. Client sockets only; never throws.
//
// Contacts on other journals get the record itself instead
// (federation-grants.js registers here): `ref` names the milestone or item
// that changed; for 'mission' the mission's own fields.
const remoteWriters = new WeakMap()
export function onRemoteMissionWrite(db, fn) { remoteWriters.set(db, fn) }

export function notifyGrantees({ db, hub }, missionId, what, ref = null, { local = true, remote = true } = {}) {
  if (!missionId) return
  if (remote) safely('remote events', () => remoteWriters.get(db)?.(missionId, what, ref))
  if (!local) return
  safely('live frame', () => {
    const ids = activeGranteeIds(db, missionId)
    if (!ids.length) return
    const owner = db.prepare('SELECT u.id AS user_id, u.name FROM missions m JOIN users u ON u.id = m.user_id WHERE m.id=?').get(missionId)
    for (const id of ids) hub.sendToClients(id, { kind: 'shared', event: 'mission_changed', mission_id: missionId, what, owner })
  })
}

// The one-off of src/items.js promoteAskingNotices, run at startup once the
// share writers are in place: each item it turned into a question is sent on
// to the copies of its shared mission, here and on other journals. Apps on
// the owner's side see it in their next items delta (updated_at moved).
export function promoteAskingNoticesAndTell({ db, hub }, now = Date.now()) {
  const items = promoteAskingNotices(db, now)
  for (const item of items) {
    if (item.mission_id && item.consent == null && !item.private) notifyGrantees({ db, hub }, item.mission_id, 'item', item.id)
  }
  return items
}

// The sweep's half: asks an agent parked that nobody answered in 24 h.
export function onContactAskExpired(ctx, before) {
  const row = ctx.db.prepare('SELECT * FROM contacts WHERE id=?').get(before.id)
  onContactOutcome(ctx, { kind: 'agent', deviceId: before.origin_device_id, name: deviceName(ctx.db, before.origin_device_id) ?? 'agent' }, { outcome: 'expired', contact: row, before })
}

export function onGrantAskExpired(ctx, before) {
  const g = before.pending_state ? { ...before, pending_state: null, pending_level: null } : { ...before, state: 'expired' }
  onGrantOutcome(ctx, { kind: 'agent', deviceId: before.origin_device_id, name: 'agent' }, { outcome: 'expired', grant: g, before })
}
