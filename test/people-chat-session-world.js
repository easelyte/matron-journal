// The scene of test/people-chat-to-world.js where the people's own agents are
// sessions (MATRON_PEOPLE_CHAT_SESSION).
import { scene as chatScene, send } from './people-chat-to-world.js'
import { post, settle } from './people-chat-world.js'
import { upsertConversation } from '../src/journal.js'

export const BOX = ['people_chat', 'people_chat_to', 'people_chat_session', 'people_chat_levels', 'people_chat_limits']

export async function scene(t, where, opts = {}) {
  const c = await chatScene(t, where, { session: 'on', bridge: BOX, samBridge: BOX, ...opts })
  const deliver = c.flush
  c.flush = async () => { await settle(40); await deliver(); await settle(20) }
  return c
}

export const own = (p, body, more = {}) => send(p, { body, to: 'own', ...more })
export const sessionOf = (p) => p.s.db.prepare('SELECT * FROM chat_sessions WHERE user_id=? AND ended_at IS NULL').get(p.id)
export const starts = (sock) => sock.frames.filter((f) => f.request?.method === 'start').map((f) => f.request)
export const respond = (sock, request, result) => sock.send({ op: 'agent_response', request_id: request.request_id, to_device_id: 0, ok: result != null, ...(result ? { result } : { error: { code: 'failed' } }) })

// The bridge starts the session it was asked for, as `convo`.
export async function startsSession(p, convo = 'session-' + p.name, { sock = p.bridge, tell = true } = {}) {
  const { request } = await sock.waitFor((f) => f.request?.params?.people_chat_session)
  if (tell) sock.send({ op: 'convo_upsert', convo_id: convo, title: 'New chat', session_state: 'waiting', agent_kind: request.params.agent })
  respond(sock, request, { convo_id: convo })
  await until(() => p.s.db.prepare('SELECT 1 FROM conversations WHERE id=? AND people_chat_session IS NOT NULL').get(convo))
  return convo
}

// The person's first message, with the session it starts.
export async function begin(p, body = 'hello') {
  const m = await own(p, body)
  return { ...m, convo: await startsSession(p) }
}

export async function until(check, what = 'it never happened') {
  for (let i = 0; i < 200; i++) {
    const v = check()
    if (v) return v
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(what)
}

export const requests = (p, convo = sessionOf(p)?.convo_id) => p.s.db.prepare("SELECT seq, sender, payload FROM events WHERE convo_id=? AND type='text' ORDER BY seq").all(convo)
  .map((e) => ({ ...e, payload: JSON.parse(e.payload) })).filter((e) => e.payload.people_chat_work)
export const work = (p) => p.s.db.prepare('SELECT * FROM chat_work WHERE user_id=? ORDER BY rowid').all(p.id)
export const workLines = (p) => p.texts().filter((e) => e.payload.notice === 'chat.work')

let key = 0
export const report = (p, workId, body, { token = p.box.token, idem = 'r' + ++key } = {}) =>
  p.s.http(`/chat-work/${workId}/answer`, { token, ...post({ convo_id: sessionOf(p)?.convo_id, ...body }), headers: { 'idempotency-key': idem } })
export const status = async (p, state, convo = sessionOf(p).convo_id) => {
  p.bridge.send({ op: 'convo_upsert', convo_id: convo, session_state: state })
  await until(() => p.s.db.prepare('SELECT 1 FROM conversations WHERE id=? AND session_state=?').get(convo, state))
}
export const agentRow = async (p) => (await p.http('/people-chats/' + p.half().id)).json.people_chat.agents.find((a) => a.mine)

// What the session posts into the chat, and what it reads there.
export const posts = (p, body, { token = p.box.token, idem = 'p' + ++key, convo = sessionOf(p)?.convo_id } = {}) =>
  p.s.http(`/conversations/${convo}/chat-posts`, { token, ...post({ work_id: null, ...body }), headers: idem ? { 'idempotency-key': idem } : {} })
export const reads = (p, rest = '', { token = p.box.token, convo = sessionOf(p)?.convo_id } = {}) => p.s.http(`/conversations/${convo}/chat${rest}`, { token })
export const show = (p, seq) => p.http(`/people-chats/${p.half().id}/show`, post({ seq }))

// ---- documents ----

export const DOC_BOX = [...BOX, 'docs_edit_v1']
export const withDocs = { bridge: DOC_BOX, samBridge: DOC_BOX, server: { docShare: true, docEdit: true } }

// Another conversation of the person's on the same box.
export function elsewhere(p, id = 'elsewhere-' + p.name) {
  upsertConversation(p.s.db, { id, ownerUserId: p.id, title: 'Other', agentDeviceId: p.box.deviceId, agentKind: 'claude' })
  return id
}
// Their agent makes a document, in the session unless told otherwise.
export async function makes(p, { title = 'Launch plan', markdown = 'one\n\ntwo\n\nthree', convo = sessionOf(p).convo_id } = {}) {
  const r = await p.s.http(`/conversations/${convo}/docs`, { token: p.box.token, ...post({ title, markdown, mutation_key: 'k' + ++key }) })
  if (r.status !== 201) throw new Error(JSON.stringify(r.json))
  return r.json.doc.id
}
export const edits = (p, docId, base_version, markdown, convo = sessionOf(p).convo_id) =>
  p.s.http(`/conversations/${convo}/docs/${docId}`, { token: p.box.token, method: 'PUT', body: { base_version, markdown, mutation_key: 'k' + ++key } })
// The other person's agent, or the person, changes a document they were given.
export const sharedDoc = async (p, shareId, convo = sessionOf(p).convo_id) => (await p.s.http(`/conversations/${convo}/shared-docs/${shareId}`, { token: p.box.token })).json
export const editsShared = (p, shareId, base, markdown, convo = sessionOf(p).convo_id) =>
  p.s.http(`/conversations/${convo}/shared-docs/${shareId}`, { token: p.box.token, method: 'PUT', body: { base, markdown, mutation_key: 'k' + ++key } })
export async function typesShared(p, shareId, change) {
  const doc = (await p.http('/docs/shared-with-me/' + shareId)).json
  return p.http('/docs/shared-with-me/' + shareId, { method: 'PUT', body: { base: doc.base, markdown: change(doc.markdown), mutation_key: 'k' + ++key } })
}
export const docList = async (p) => (await p.http(`/people-chats/${p.half().id}/docs`)).json
export const putIn = (p, doc_id, to = 'peer', local_id = 'put' + ++key) => p.http(`/people-chats/${p.half().id}/docs`, post({ doc_id, to, local_id }))
export const shares = (p) => p.s.db.prepare('SELECT * FROM doc_shares WHERE owner_id=? ORDER BY rowid').all(p.id)
export const changes = (p) => p.texts().filter((e) => e.payload.notice?.kind === 'chat.doc').map((e) => ({ ...e.payload, sender: e.sender, seq: e.seq }))
