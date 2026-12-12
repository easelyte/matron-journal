import { avatarError } from './avatar.js'
import { isPrivateDevice } from './db.js'
import { json, readBody } from './http-body.js'
import { filteredAgent } from './privacy.js'

export async function handleBoxAvatarRoute({ db, hub }, req, res, url, who) {
  const match = url.pathname.match(/^\/devices\/(\d+)\/avatar$/)
  if (!match || req.method !== 'PUT') return false

  const deviceId = Number(match[1])
  const findDevice = db.prepare('SELECT kind, avatar FROM devices WHERE id=? AND user_id=?')
  const target = findDevice.get(deviceId, who.userId)
  if (!target || (filteredAgent(db, who) && isPrivateDevice(db, deviceId))) {
    json(res, 404, { error: 'not_found' })
    return true
  }
  if (who.kind !== 'client') {
    json(res, 403, { error: 'forbidden' })
    return true
  }
  if (target.kind !== 'agent') {
    json(res, 400, { error: 'not_agent_device' })
    return true
  }

  const body = await readBody(req)
  const { avatar } = body
  const result = db.transaction(() => {
    // Re-read after the request body arrives in case the box was revoked
    // or another client changed the picture while this request waited.
    const device = findDevice.get(deviceId, who.userId)
    if (!device) return { status: 404, error: 'not_found' }
    const error = Object.keys(body).length === 1
      ? avatarError(db, who.userId, avatar, 'box_avatar')
      : 'invalid_box_avatar'
    if (error) return { status: 400, error }

    if (device.avatar === avatar) return { changed: false }
    db.prepare('UPDATE devices SET avatar=? WHERE id=? AND user_id=?').run(avatar, deviceId, who.userId)
    return { changed: true }
  }).immediate()
  if (result.error) {
    json(res, result.status, { error: result.error })
    return true
  }
  const view = { device_id: deviceId, avatar }
  if (result.changed) {
    try {
      hub.sendToClients(who.userId, { kind: 'box_avatar', ...view })
    } catch (err) { console.error('box avatar: live frame failed (saved)', err) }
  }
  json(res, 200, view)
  return true
}
