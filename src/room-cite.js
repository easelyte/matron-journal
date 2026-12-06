// `room:<room id>#<idem>`: a room_message cause that names one message of a
// same-bridge room by the idem_key its bridge sent with that message's
// publish. A same-bridge room hands the message over directly (the journal
// drops own-device echoes), so the bridge never learns a seq; the idem is the
// handle it does have. The journal stores it as events.idem_key =
// `agent:<publishing device id>:<idem>` (src/ws.js publish).
//
// The ref is only parsed here; the claim is looked up again, scoped to the
// asking user and the room. A cite that does not resolve is read as the bare
// `room:<room id>` (src/cause-hops.js), never as something looser.

// room ids never hold `@` or `#`.
export const IDEM_ROOM_REF_RE = /^room:([^@#]+)#([A-Za-z0-9_-]{8,64})$/

// → the seq of the message `idem` names in `roomId`, or null when none does
// (or, with no citing conversation to name the device, when more than one of
// the user's agent devices holds that idem there).
// The device is the citing conversation's own: a same-bridge room's messages
// are published by the device its sessions share. With no citing conversation
// (or one with no agent device), every one of the user's agent devices is
// tried and the cite must name exactly one message.
export function seqOfIdemCite(db, { userId, roomId, idem, convoId }) {
  const pick = db.prepare('SELECT seq FROM events WHERE user_id=? AND convo_id=? AND idem_key=?')
  let deviceId = null
  if (typeof convoId === 'string' && convoId) {
    const c = db.prepare('SELECT owner_user_id, agent_device_id FROM conversations WHERE id=?').get(convoId)
    if (c && c.owner_user_id === userId) deviceId = c.agent_device_id ?? null
  }
  if (deviceId != null) {
    const r = pick.get(userId, roomId, `agent:${deviceId}:${idem}`)
    return r && Number.isSafeInteger(r.seq) && r.seq > 0 ? r.seq : null
  }
  const found = new Set()
  for (const d of db.prepare("SELECT id FROM devices WHERE user_id=? AND kind='agent'").all(userId)) {
    const r = pick.get(userId, roomId, `agent:${d.id}:${idem}`)
    if (r) found.add(r.seq)
  }
  if (found.size !== 1) return null
  const [seq] = found
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null
}
