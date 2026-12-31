// HTTP surface of src/settings.js. Either device kind may read (a bridge
// reads `notices` to decide what new sessions are told); only the user — a
// client token — may change it. A change goes live to every connected
// device, agents included, as {kind:'control', op:'settings'}: nothing to
// replay, since hello_ok carries the current view on every connect.
import { validTz, setHomeTimeZone } from './time-zone.js'
import { json, readBody } from './http-body.js'
import { badRequest } from './http-who.js'
import { avatarError } from './avatar.js'
import { settingsFor, broadcastSettings, setNoticesEnabled, setAutoApproveCoordinatorSpawns, setCoordinatorAvatar, isDisplayMode, setDisplayMode } from './settings.js'
import { isAutoArchiveDays, setAutoArchiveDays } from './archive.js'
import { isLimits, setPeopleChatLimits } from './people-chat-level.js'
import { endPeerRequests, tellStates } from './people-chat-session.js'
import { peopleChatSessionCovers } from './people-chats.js'

export const SETTINGS_KEYS = ['notices', 'auto_approve_coordinator_spawns', 'auto_archive_days', 'coordinator_avatar', 'display_mode', 'time_zone', 'people_chat']

export async function handleSettingsRoute(ctx, req, res, url, who) {
  if (url.pathname !== '/settings') return false
  const { db, hub } = ctx
  if (req.method === 'GET') {
    json(res, 200, settingsFor(db, who))
    return true
  }
  if (req.method !== 'PATCH' && req.method !== 'PUT') return false
  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }
  const body = await readBody(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return badRequest(res)
  const keys = Object.keys(body)
  if (!keys.length || keys.some((k) => !SETTINGS_KEYS.includes(k))) return badRequest(res)
  if ('notices' in body && typeof body.notices !== 'boolean') return badRequest(res)
  if ('auto_approve_coordinator_spawns' in body && typeof body.auto_approve_coordinator_spawns !== 'boolean') return badRequest(res)
  if ('display_mode' in body && !isDisplayMode(body.display_mode)) return badRequest(res)
  if ('auto_archive_days' in body && !isAutoArchiveDays(body.auto_archive_days)) return badRequest(res)
  if ('time_zone' in body && !validTz(body.time_zone)) return badRequest(res)
  if ('people_chat' in body && !(isLimits(body.people_chat) && peopleChatSessionCovers(db, who.userId))) return badRequest(res)
  const now = Date.now()
  const error = db.transaction(() => {
    if ('coordinator_avatar' in body) {
      const error = avatarError(db, who.userId, body.coordinator_avatar, 'coordinator_avatar')
      if (error) return error
    }
    if ('notices' in body) setNoticesEnabled(db, who.userId, body.notices, now)
    if ('auto_approve_coordinator_spawns' in body) setAutoApproveCoordinatorSpawns(db, who.userId, body.auto_approve_coordinator_spawns, now)
    if ('auto_archive_days' in body) setAutoArchiveDays(db, who.userId, body.auto_archive_days, now)
    if ('coordinator_avatar' in body) setCoordinatorAvatar(db, who.userId, body.coordinator_avatar, now)
    if ('time_zone' in body) setHomeTimeZone(db, who.userId, body.time_zone, { now })
    if ('people_chat' in body) setPeopleChatLimits(db, who.userId, body.people_chat, now)
    if ('display_mode' in body) setDisplayMode(db, who.userId, body.display_mode, now)
  }).immediate()
  if (error) { json(res, 400, { error }); return true }
  const view = broadcastSettings(db, hub, who.userId)
  if ('people_chat' in body) {
    if (body.people_chat.theirs === 'never') endPeerRequests(ctx, who.userId, now)
    tellStates(ctx, who.userId)
  }
  json(res, 200, view)
  return true
}
