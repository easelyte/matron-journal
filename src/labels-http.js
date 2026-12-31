// HTTP surface of the user's own chat names and emoji (src/labels.js).
// Client tokens only, like /pins. A real change is sent live to the user's
// open apps ({kind:'labels'}), and as a fresh pin list when a pin shows it.
//
//   GET  /labels?since=version   → {changes, at}
//   PUT  /labels/:convo_id       {label?, emoji?} → {convo_id, label, emoji}
//
// '' clears a part; with both parts empty the chat has no label. PUT answers
// with no `at`: an app advances its `since` only from GET, /snapshot, hello_ok
// and live frames, which never skip a change it has not seen.
import { json, readBody } from './http-body.js'
import { badRequest, notFound } from './http-who.js'
import { CONVO_ID_MAX_CHARS } from './journal.js'
import { getLabel, labelChanges, labelVersion, sendLabelsFrame, setLabel } from './labels.js'
import { cleanEmoji, cleanLabel, sendPinsFrame, storeShownLabel } from './pins.js'

export async function handleLabelsRoute(ctx, req, res, url, who) {
  const m = url.pathname.match(/^\/labels(?:\/([^/]+))?$/)
  if (!m) return false
  const { db, hub } = ctx
  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }

  if (m[1] == null) {
    if (req.method !== 'GET') return false
    const raw = url.searchParams.get('since')
    const since = Number(raw)
    if (raw != null && (raw.trim() === '' || !Number.isInteger(since) || since < 0)) return badRequest(res)
    json(res, 200, labelChanges(db, who.userId, since))
    return true
  }
  if (req.method !== 'PUT') return false
  let convoId
  try { convoId = decodeURIComponent(m[1]) } catch { return badRequest(res) }
  if (convoId.length > CONVO_ID_MAX_CHARS) return badRequest(res)
  const body = await readBody(req)
  if (!body || typeof body !== 'object' || Array.isArray(body) || (!('label' in body) && !('emoji' in body))) return badRequest(res)
  let label
  if ('label' in body) {
    if (typeof body.label !== 'string') return badRequest(res)
    label = cleanLabel(body.label)
    if (!label && body.label.trim()) return badRequest(res)
  }
  let emoji
  if ('emoji' in body) {
    emoji = cleanEmoji(body.emoji)
    if (emoji == null) return badRequest(res)
  }
  const since = labelVersion(db, who.userId)
  let pinChanged
  try {
    pinChanged = db.transaction(() => {
      setLabel(db, who.userId, convoId, { label, emoji })
      return storeShownLabel(db, who.userId, convoId)
    })()
  } catch (err) {
    if (err.message === 'no_convo') return notFound(res)
    throw err
  }
  sendLabelsFrame(db, hub, who.userId, since)
  if (pinChanged) sendPinsFrame(db, hub, who.userId)
  json(res, 200, { convo_id: convoId, label: '', emoji: '', ...getLabel(db, who.userId, convoId) })
  return true
}
