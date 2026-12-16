export const REQUEST_PAGE_MAX = 200
const ANSWER_MAX = 20
const ANSWER_SCAN_MAX = 4000
const VOICE_SCAN_MAX = 50
const VOICE_PREFIX = '[Voice note transcription]:'
const MESSAGE_TYPES = "('text', 'image', 'file')"

const trimmed = (value) => typeof value === 'string' ? value.trim() : ''
const summary = ({ seq, ts }, text) => ({ seq, ts, text })

// Count all events in the window, including rows that cannot be replies.
function following(db) {
  return db.prepare(`SELECT seq, ts, sender, type, CASE WHEN type IN ${MESSAGE_TYPES} THEN payload END AS payload
    FROM events INDEXED BY idx_events_convo
    WHERE convo_id=? AND user_id=? AND seq>? ORDER BY seq LIMIT ?`)
}

function voiceNoteText(db, userId, convoId, sender, seq) {
  for (const row of following(db).iterate(convoId, userId, seq, VOICE_SCAN_MAX)) {
    if (row.sender === sender && ['text', 'image', 'file'].includes(row.type)) break
    if (row.type !== 'text' || !row.sender.startsWith('agent:')) continue
    const body = JSON.parse(row.payload)?.body
    if (typeof body === 'string' && body.startsWith(VOICE_PREFIX)) {
      return trimmed(body.slice(VOICE_PREFIX.length)) || 'Voice note'
    }
  }
  return 'Voice note'
}

function requestText(db, userId, convoId, sender, row) {
  const payload = JSON.parse(row.payload)
  if (!payload || payload.fallback_for !== undefined) return ''
  if (row.type === 'text') return trimmed(payload.body)
  const caption = trimmed(payload.caption)
  if (caption) return caption
  if (typeof payload.content_type === 'string' && payload.content_type.startsWith('audio/')) {
    return voiceNoteText(db, userId, convoId, sender, row.seq)
  }
  return trimmed(payload.name)
}

export function coordinatorRequests(db, userId, convoId, sender, { beforeSeq, limit }) {
  const cursor = beforeSeq == null ? [] : [beforeSeq]
  const rows = db.prepare(`SELECT seq, ts, type, payload FROM events INDEXED BY idx_events_convo
    WHERE convo_id=? AND user_id=? AND sender=? AND type IN ${MESSAGE_TYPES}
    ${beforeSeq == null ? '' : 'AND seq<?'} ORDER BY seq DESC`)
  const requests = []
  for (const row of rows.iterate(convoId, userId, sender, ...cursor)) {
    const text = requestText(db, userId, convoId, sender, row)
    if (!text) continue
    requests.push(summary(row, text))
    if (requests.length === limit) break
  }
  return requests
}

export function coordinatorAnswers(db, userId, convoId, sender, seq) {
  const anchor = db.prepare(`SELECT seq, type, payload FROM events
    WHERE user_id=? AND seq=? AND convo_id=? AND sender=? AND type IN ${MESSAGE_TYPES}`)
    .get(userId, seq, convoId, sender)
  if (!anchor || !requestText(db, userId, convoId, sender, anchor)) return null

  const ref = `${convoId}:${seq}`
  const answers = []
  let contiguous = true
  for (const row of following(db).iterate(convoId, userId, seq, ANSWER_SCAN_MAX)) {
    if (!['text', 'image', 'file'].includes(row.type)) continue
    const payload = JSON.parse(row.payload)
    if (!payload || payload.fallback_for !== undefined) continue
    if (row.sender === sender) {
      contiguous = false
      continue
    }
    if (row.type !== 'text') continue
    if (payload.notice !== undefined) {
      if (payload.notice?.kind !== 'queue') contiguous = false
      continue
    }
    if (!row.sender.startsWith('agent:') || !trimmed(payload.body) || payload.body.startsWith(VOICE_PREFIX)) continue
    const causes = payload.turn_causes
    const tagged = Array.isArray(causes) && causes.length > 0 && causes.every((cause) =>
      cause && typeof cause === 'object' && !Array.isArray(cause))
    const matches = tagged ? causes.some((cause) => cause.kind === 'user_message' && cause.ref === ref) : contiguous
    if (!matches) continue
    answers.push(summary(row, payload.body))
    if (answers.length === ANSWER_MAX) break
  }
  return answers
}
