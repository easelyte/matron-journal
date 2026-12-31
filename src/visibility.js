import { projectMissionSql } from './project-shares.js'

// The one cross-user read rule (spec 2026-09-23 tracker web/teams,
// "Visibility rule"): a viewer may read another user's conversation — and
// so the items, missions, milestones and prose excerpts hanging off it —
// when the conversation has a repo whose `host/org` scope both the viewer
// and the owner are verified members of (an `ok` GitHub link each), and
// the conversation's agent device is known, belongs to the conversation's
// owner (devices.id is a reusable rowid: a revoked id later handed to
// another user's public box must confer nothing), and is not private — a revoked
// device fails closed. One SQL fragment, one function; every widened route
// uses these and nothing else, the way privacy.js is the only copy of the
// private-device sieve.
//
// The fragment binds the viewer as the NAMED parameter @viewer, so a caller
// can splice it into a larger statement without counting positional
// placeholders. It expresses the ORG rule only: callers that also want the
// owner to pass add `<alias>.owner_user_id = @viewer OR (...)`.
export const sharedConvoSql = (c) => `(
  ${c}.repo_scope IS NOT NULL
  AND (${c}.system IS NULL OR (${c}.system NOT LIKE 'people\\_chat:%' ESCAPE '\\' AND ${c}.system NOT LIKE 'people\\_chat\\_agent:%' ESCAPE '\\'))
  AND ${c}.owner_user_id <> @viewer
  AND EXISTS (SELECT 1 FROM github_orgs gv
              JOIN github_accounts av ON av.user_id = gv.user_id AND av.state = 'ok'
              WHERE gv.user_id = @viewer AND gv.scope = ${c}.repo_scope)
  AND EXISTS (SELECT 1 FROM github_orgs go
              JOIN github_accounts ao ON ao.user_id = go.user_id AND ao.state = 'ok'
              WHERE go.user_id = ${c}.owner_user_id AND go.scope = ${c}.repo_scope)
  AND (${c}.agent_device_id IS NULL
       OR EXISTS (SELECT 1 FROM devices d WHERE d.id = ${c}.agent_device_id
                  AND d.user_id = ${c}.owner_user_id AND d.private = 0))
)`

// The grant rule (spec 2026-10-02 matron-to-matron sharing, "Grants"): the
// second way across the user boundary, alongside the org rule above. A
// viewer may read a MISSION when its owner holds an active grant on it for
// a contact that is the viewer, and the two contact rows — the owner's and
// the viewer's own — are both active. Either side ending the contact, or
// either side revoking the grant, closes it at once: nothing is cached.
//
// It is a mission rule, not a conversation rule. A grant shares the tracker
// record (title, body, status, milestones as text, items, comments and
// their attachments) and never a transcript (spec decision 6), so
// canReadConvo is deliberately NOT widened: /convo/:id/messages and the
// per-conversation milestone list stay closed to a grantee. What a grantee
// sees of a granted mission is built in missions.js (grantedMissionDetail)
// and items.js (getGrantedItem), which apply the private-device sieve.
//
// An `owner` grant is never a way in. Once accepted it is the record of a
// hand-over (src/handover.js): the subject is the old owner's closed
// original, and the new owner works on their own copy. So the rule — and
// missionAccess below — admits `read` and `contribute` only.
//
// Same named @viewer parameter as sharedConvoSql. `m` is the missions alias.
// Same-journal contacts only (peer_journal IS NULL) until federation.
const missionGrantContact = `JOIN contacts oc ON oc.id = g.contact_id AND oc.user_id = g.owner_user_id AND oc.state = 'active'`
const mutualContact = `EXISTS (SELECT 1 FROM contacts vc
  WHERE vc.user_id = oc.peer_user_id AND vc.peer_user_id = oc.user_id
    AND vc.state = 'active' AND vc.peer_journal IS NULL)`
const visibleMissionOrigin = (m) => `NOT EXISTS (
  SELECT 1 FROM conversations cv JOIN private_devices pd ON pd.id = cv.agent_device_id
  WHERE cv.id = ${m}.origin_convo_id)`

// Separate subject lookups let SQLite use idx_grants_subject for both kinds.
const grantLookup = (m, kind, filter, fromMission = false) => `FROM ${fromMission ? `missions ${m} JOIN ` : ''}grants g INDEXED BY idx_grants_subject ${missionGrantContact}
  WHERE g.subject_kind = '${kind}' AND g.subject_id = ${m}.${kind === 'mission' ? 'id' : 'project_id'}
    AND g.owner_user_id = ${m}.user_id AND g.state = 'active' AND g.level IN ('read', 'contribute')
    AND ${filter}`
const localViewer = (m) => `oc.peer_journal IS NULL AND oc.peer_user_id = @viewer AND ${m}.user_id <> @viewer AND ${mutualContact}`

// Skip the project branch when the journal has no live project shares.
export const grantedMissionSql = (m) => `(
  (EXISTS (SELECT 1 ${grantLookup(m, 'mission', localViewer(m))}) AND ${visibleMissionOrigin(m)})
  OR (EXISTS (SELECT 1 FROM grants WHERE subject_kind = 'project' AND state = 'active' AND level IN ('read', 'contribute'))
    AND EXISTS (SELECT 1 ${grantLookup(m, 'project', localViewer(m))}) AND ${projectMissionSql(m)})
)`

const grantRows = (m, cols, filter, { projectOnly = false, fromMission = false, missionFilter = filter } = {}) => {
  const lookup = (kind, where) => grantLookup(m, kind, where, fromMission)
  const project = `SELECT ${cols} ${lookup('project', filter)} AND ${projectMissionSql(m)}`
  if (projectOnly) return project
  return `SELECT ${cols} ${lookup('mission', missionFilter)} AND ${visibleMissionOrigin(m)}
    UNION ALL ${project}`
}
const grantColumns = 'g.id, g.level, g.subject_kind'
const bestFirst = "ORDER BY level = 'contribute' DESC, subject_kind = 'mission' DESC, id LIMIT 1"
export const missionGrantValue = (m, value) => `(SELECT ${value}
  FROM (${grantRows(m, grantColumns, localViewer(m))}) g ${bestFirst})`

const accessStatement = new WeakMap()
export function missionAccess(db, viewerUserId, missionId) {
  let stmt = accessStatement.get(db)
  if (!stmt) {
    stmt = db.prepare(`SELECT m.user_id = @viewer AS own, ${missionGrantValue('m', 'g.level')} AS level
      FROM missions m WHERE m.id = @id`)
    accessStatement.set(db, stmt)
  }
  const row = stmt.get({ viewer: viewerUserId, id: missionId })
  return row?.own ? 'owner' : row?.level ?? null
}

export function sharedWithContact(db, missionId, contactId, { projectOnly = false } = {}) {
  const filter = 'm.id = @mission AND g.contact_id = @contact'
  const rows = grantRows('m', grantColumns, `${filter} AND oc.peer_journal IS NULL AND ${mutualContact}`, {
    projectOnly, fromMission: true, missionFilter: `${filter} AND (oc.peer_journal IS NOT NULL OR ${mutualContact})`,
  })
  return db.prepare(`SELECT * FROM (${rows}) ${bestFirst}`).get({ mission: missionId, contact: contactId }) ?? null
}

const granteesStatement = new WeakMap()
export function missionGrantees(db, missionId) {
  let stmt = granteesStatement.get(db)
  if (!stmt) {
    const cols = `${grantColumns}, oc.peer_user_id AS userId, g.contact_id AS contactId, g.owner_user_id AS ownerId`
    const filter = `m.id = @mission AND oc.peer_journal IS NULL AND ${mutualContact}`
    const rows = grantRows('m', cols, filter, { fromMission: true })
    stmt = db.prepare(`SELECT userId, id, level, contactId, ownerId FROM (${rows})
      ORDER BY level = 'contribute', subject_kind = 'mission', id`)
    granteesStatement.set(db, stmt)
  }
  return stmt.all({ mission: missionId })
}

export const canReadMission = (db, viewerUserId, missionId) => missionAccess(db, viewerUserId, missionId) != null

// Writes: the owner, or a `contribute` grantee (src/contribute.js says
// which writes); a `read` grant never passes.
export function canWriteMission(db, viewerUserId, missionId) {
  const level = missionAccess(db, viewerUserId, missionId)
  return level === 'owner' || level === 'contribute'
}

export function canReadConvo(db, viewerUserId, convoId) {
  const row = db.prepare(`SELECT c.owner_user_id = @viewer AS own, ${sharedConvoSql('c')} AS shared
    FROM conversations c WHERE c.id = @id`).get({ viewer: viewerUserId, id: convoId })
  return !!row && (!!row.own || !!row.shared)
}

export function sharedOrgScopes(db, viewerUserId) {
  return db.prepare(`SELECT g.scope FROM github_orgs g JOIN github_accounts a ON a.user_id = g.user_id AND a.state='ok'
    WHERE g.user_id = ? ORDER BY g.scope`).all(viewerUserId).map((r) => r.scope)
}

// A colleague may fetch a blob only through a row they can already read:
// a prose event (text/diff — the excerpt types) in a shared conversation,
// an attachment on a non-consent item filed from one, or an attachment on
// an item of a mission granted to them. The referencing
// row's owner must also own the blob, so attaching someone else's blob id
// to your own item opens nothing. Anything else is the owner's alone.
//
// The owner is the blob's, or, once the reaper has deleted the blob, its
// kept preview's (kept_previews): the item comments still name the id.
// The comments another person's view of a thread shows (listSharedComments
// in items.js), as SQL over item_comments `ic`: never one the user withdrew,
// never a reply an agent on a private box wrote. The item's own body row (a
// 'status' comment with meta.role 'body', holding the item's attachments)
// is not a reply: it follows the item, whose own sieve already applies. A
// blob is another person's to read only through a comment that passes this.
export const SHARED_COMMENT_SIEVE = `ic.withdrawn_at IS NULL
  AND (NOT (ic.author = 'agent' AND ic.device_id IN (SELECT id FROM private_devices))
       OR (ic.kind = 'status' AND ic.meta LIKE '%"role":"body"%'))`

export function canReadBlob(db, viewerUserId, blobId) {
  const row = db.prepare(`WITH b AS (SELECT owner_user_id FROM blobs WHERE id = @id
                    UNION ALL SELECT owner_user_id FROM kept_previews WHERE id = @id)
    SELECT 1 AS ok WHERE EXISTS (
      -- A file in a people chat of the viewer's (src/people-chat-files.js).
      SELECT 1 FROM chat_files WHERE blob_id = @id AND user_id = @viewer)
    OR EXISTS (
      SELECT 1 FROM events e
      JOIN b
      JOIN conversations c ON c.id = e.convo_id
      WHERE e.blob_ref = @id AND e.type IN ('text', 'diff') AND b.owner_user_id = +e.user_id
        AND ${sharedConvoSql('c')})
    OR EXISTS (
      SELECT 1 FROM item_comments ic
      JOIN items i ON i.id = ic.item_id
      JOIN b
      JOIN conversations c ON c.id = i.origin_convo_id
      WHERE ic.attachments LIKE '%"blob_ref":"' || @id || '"%' AND i.consent IS NULL AND i.private = 0 AND b.owner_user_id = i.user_id
        AND ${sharedConvoSql('c')}
        -- An item an integration filed is never an org peer's to read
        -- (integration-text.js notIntegrationFiledSql; inlined: importing it
        -- here would close an import cycle).
        AND NOT EXISTS (SELECT 1 FROM devices ifd WHERE ifd.id = i.filed_by_device_id AND ifd.kind = 'integration'))
    OR EXISTS (
      -- A grantee: an attachment on an item of a granted mission, under the
      -- same sieve as GRANTED_ITEM in items.js (never a consent mirror,
      -- never an owner-only item, never an item filed from a private box,
      -- never a mission whose origin box is private), through a comment the
      -- grantee's thread shows (SHARED_COMMENT_SIEVE).
      SELECT 1 FROM item_comments ic
      JOIN items i ON i.id = ic.item_id
      JOIN missions m ON m.id = i.mission_id
      JOIN b
      WHERE ic.attachments LIKE '%"blob_ref":"' || @id || '"%' AND i.consent IS NULL AND i.private = 0 AND b.owner_user_id = i.user_id
        AND m.user_id = i.user_id
        AND ${SHARED_COMMENT_SIEVE}
        AND NOT EXISTS (SELECT 1 FROM conversations pc JOIN private_devices pd ON pd.id = pc.agent_device_id
                        WHERE pc.id = i.origin_convo_id)
        AND NOT EXISTS (SELECT 1 FROM conversations mo JOIN private_devices md ON md.id = mo.agent_device_id
                        WHERE mo.id = m.origin_convo_id)
        AND ${grantedMissionSql('m')})`).get({ viewer: viewerUserId, id: blobId })
  return !!row
}
