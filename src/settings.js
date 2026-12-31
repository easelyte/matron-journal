// Per-user settings that are neither the Coordinator's nor the notification
// screen's (mission: For you). Pure reads and writes over user_settings;
// src/settings-http.js is the surface, and hello_ok carries settingsView.
//
import { homeTimeZone, validTz, setHomeTimeZone } from './time-zone.js'
import { getAutoArchiveDays } from './archive.js'
import { contactsOnList, getPeopleChatLimits } from './people-chat-level.js'
import { chatSettingWaits } from './people-chat-view.js'
import { peopleChatSessionCovers } from './people-chats.js'

// notices — "Send things I need to read to For you". On: bridges tell new
// sessions to file what the user should read as `notice` items, and the
// unseen lists skip what an open item already covers (src/seen.js). Off:
// both behave as before the kind existed. No row, or a row from before the
// column, reads as ON — the default.
export function getNoticesEnabled(db, userId) {
  const row = db.prepare('SELECT notices FROM user_settings WHERE user_id=?').get(userId)
  return row ? Number(row.notices) !== 0 : true
}

export function setNoticesEnabled(db, userId, on, now = Date.now()) {
  db.prepare(`INSERT INTO user_settings(user_id, notices, updated_at) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET notices=excluded.notices, updated_at=excluded.updated_at`)
    .run(userId, on ? 1 : 0, now)
}

// Explicit opt-in: no settings row means Coordinator spawns still need approval.
export function getAutoApproveCoordinatorSpawns(db, userId) {
  const row = db.prepare('SELECT auto_approve_coordinator_spawns FROM user_settings WHERE user_id=?').get(userId)
  return Number(row?.auto_approve_coordinator_spawns) === 1
}

export function setAutoApproveCoordinatorSpawns(db, userId, on, now = Date.now()) {
  db.prepare(`INSERT INTO user_settings(user_id, auto_approve_coordinator_spawns, updated_at) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET auto_approve_coordinator_spawns=excluded.auto_approve_coordinator_spawns, updated_at=excluded.updated_at`)
    .run(userId, on ? 1 : 0, now)
}

export function getCoordinatorAvatar(db, userId) {
  return db.prepare('SELECT coordinator_avatar FROM user_settings WHERE user_id=?').get(userId)?.coordinator_avatar ?? null
}

export function setCoordinatorAvatar(db, userId, blobId, now = Date.now()) {
  db.prepare(`INSERT INTO user_settings(user_id, coordinator_avatar, updated_at) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET coordinator_avatar=excluded.coordinator_avatar, updated_at=excluded.updated_at`)
    .run(userId, blobId, now)
}

// display_mode — how much of Matron's working a person sees, one value for
// every device: 'quiet' (their messages, their agent's replies, cards to
// answer, failures), 'standard' or 'developer'. It changes only what is
// shown, never what is approved. NULL (no choice yet) reads as 'quiet'.
export const DISPLAY_MODES = ['quiet', 'standard', 'developer']
export const DEFAULT_DISPLAY_MODE = 'quiet'
export const isDisplayMode = (v) => DISPLAY_MODES.includes(v)

export function getDisplayMode(db, userId) {
  const v = db.prepare('SELECT display_mode FROM user_settings WHERE user_id=?').get(userId)?.display_mode
  return isDisplayMode(v) ? v : DEFAULT_DISPLAY_MODE
}

export function setDisplayMode(db, userId, mode, now = Date.now()) {
  db.prepare(`INSERT INTO user_settings(user_id, display_mode, updated_at) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET display_mode=excluded.display_mode, updated_at=excluded.updated_at`)
    .run(userId, mode, now)
}

// auto_archive_days — archive conversations idle this long (src/archive.js);
// 0 = off.
export const settingsView = (db, userId) => ({
  notices: getNoticesEnabled(db, userId),
  auto_approve_coordinator_spawns: getAutoApproveCoordinatorSpawns(db, userId),
  auto_archive_days: getAutoArchiveDays(db, userId),
  coordinator_avatar: getCoordinatorAvatar(db, userId),
  display_mode: getDisplayMode(db, userId),
  time_zone: homeTimeZone(db, userId),
})

// people_chat — how much the person's agent may do in their people chats, and
// people_chat_with, whose chats that counts for (src/people-chat-level.js).
// people_chat_needs_update: the least counts until a computer is updated.
// For the person's apps alone: a box is told with each request.
export const appSettingsView = (db, userId) => ({
  ...settingsView(db, userId),
  ...(peopleChatSessionCovers(db, userId) ? { people_chat: getPeopleChatLimits(db, userId), people_chat_with: contactsOnList(db, userId),
    ...(chatSettingWaits(db, userId) ? { people_chat_needs_update: true } : {}) } : {}),
})
export const settingsFor = (db, who) => who.kind === 'client' ? appSettingsView(db, who.userId) : settingsView(db, who.userId)

// → what the apps got.
export function broadcastSettings(db, hub, userId) {
  const view = appSettingsView(db, userId)
  const boxes = settingsView(db, userId)
  for (const c of hub.connsOf(userId)) {
    if (c.ws.readyState === 1) c.ws.send(JSON.stringify({ kind: 'control', op: 'settings', settings: c.kind === 'client' ? view : boxes }))
  }
  return view
}

// A device reports its current zone on each request. Only the first
// geographic zone can initialise home, and a later trip never moves it.
// Servers and privacy browsers report UTC under several names.
const PLACELESS_ZONE = /^(UTC|UCT|GMT([+-]?0)?|Zulu|Universal|Greenwich|Etc\/.*)$/i
export function noteClientZone(db, hub, userId, tz) {
  if (!validTz(tz)) return null
  if (PLACELESS_ZONE.test(tz)) return tz
  if (homeTimeZone(db, userId) == null && setHomeTimeZone(db, userId, tz, { onlyIfUnset: true })) {
    broadcastSettings(db, hub, userId)
  }
  return tz
}
