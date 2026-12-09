// HTTP surface of marked unread conversations (src/unread-marks.js).
// Client tokens only, like /archive: this is the user's own view flag.
// Every change is sent live to the user's open apps ({kind:'unread_marks'}).
//
//   GET  /unread-marks?since=ms   → {changes, at}
//   POST /unread-marks            {convo_ids: [...], unread: bool} → {changes}
//
// POST answers with no `at`: an app advances its `since` only from GET,
// hello_ok and live frames, which never skip a change it has not seen.
import { json, readBody } from './http-body.js'
import { badRequest } from './http-who.js'
import { CONVO_ID_MAX_CHARS } from './journal.js'
import { UNREAD_MARK_BATCH_MAX, unreadMarkChanges, setMarkedUnread, sendUnreadMarkFrame, markVersion } from './unread-marks.js'

const isConvoId = (s) => typeof s === 'string' && !!s && s.length <= CONVO_ID_MAX_CHARS

export async function handleUnreadMarksRoute(ctx, req, res, url, who) {
  if (url.pathname !== '/unread-marks') return false
  const { db, hub } = ctx
  if (who.kind !== 'client') { json(res, 403, { error: 'forbidden' }); return true }

  if (req.method === 'GET') {
    let since = null
    if (url.searchParams.has('since')) {
      const raw = url.searchParams.get('since')
      since = Number(raw)
      // Number('') is 0: an empty `since` is a mistake, not "everything".
      if (raw.trim() === '' || !Number.isInteger(since) || since < 0) return badRequest(res)
    }
    json(res, 200, unreadMarkChanges(db, who.userId, since))
    return true
  }
  if (req.method !== 'POST') return false
  const body = await readBody(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return badRequest(res)
  const { convo_ids: ids, unread } = body
  if (typeof unread !== 'boolean' || !Array.isArray(ids) || !ids.length || ids.length > UNREAD_MARK_BATCH_MAX || !ids.every(isConvoId)) {
    return badRequest(res)
  }
  const now = markVersion(db, who.userId)
  const changes = setMarkedUnread(db, who.userId, ids, unread, { now })
  sendUnreadMarkFrame(hub, who.userId, changes, now)
  json(res, 200, { changes })
  return true
}
