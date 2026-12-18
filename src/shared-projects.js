// "Shared with you" on Projects: what a shared mission row adds for the
// person it is shared with, so an app can group shares by owner and by the
// owner's project. Additive: every field the shared rows already had keeps
// its meaning (project_id and project_num stay null, needs_you is still the
// owner-side count). Three fields:
//
// - `access`: 'read' or 'contribute', the level the viewer holds. A
//   mission seen only through the org rule reads 'read' (a colleague never
//   writes); a copy from another journal reads its grant's level.
// - `for_you`: the viewer's own Needs-you count. Only a contributor is ever
//   waited on: an open item they filed into the mission whose newest reply
//   is from the owner's side (the owner or the owner's agent). 0 for a read
//   share, an org-visible row and a copy from another journal.
// - `owner_project`: { id, num, title, sentence, media } for the owner's
//   project the mission is filed in, or null. Only through a grant (the org
//   rule never shares projects), never for a project born on a private box,
//   and nothing the owner's ordinary agent could not see:
//   - `sentence` is the first sentence of the project's status, null when
//     there is none or the status was written privately;
//   - `media` is the newest picture or video among the project's files that
//     the viewer may already read through a share (canReadBlob), else null.
//     No other mission's content crosses.
// (Not through timeline-project.js: importing it here closes an import
// cycle with week-stories.js, which builds its SQL at load.)
//
// A share its owner closed stays in the list with state 'closed' and its
// closed_at, under its project; a revoked share is gone.
import { getProject } from './projects.js'
import { filesSql } from './projects-feed.js'
import { missionAccess, canReadBlob } from './visibility.js'

const LEVELS = new Set(['read', 'contribute'])
// The newest pictures looked at for a readable one.
const PICTURES_TRIED = 20

function firstSentence(text) {
  const t = text.trim()
  const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(t)
  return (m ? m[0] : t).trim()
}

// Open items the viewer filed into the mission whose newest reply is not
// theirs: the owner's side spoke last. A contributor's reply carries its
// contributor meta; the item's own body row is not a reply.
const FOR_YOU_SQL = `SELECT COUNT(*) AS n FROM items i
  WHERE i.mission_id = @mission AND i.state = 'open' AND i.contributor_user_id = @viewer AND i.consent IS NULL AND i.private = 0
    AND EXISTS (
      SELECT 1 FROM item_comments c WHERE c.id = (
        SELECT c2.id FROM item_comments c2
        WHERE c2.item_id = i.id AND c2.kind = 'comment' AND c2.withdrawn_at IS NULL
        ORDER BY c2.created_at DESC, c2.rowid DESC LIMIT 1)
      AND json_extract(COALESCE(c.meta, '{}'), '$.contributor') IS NULL)`

function ownerProject(db, viewerUserId, ownerUserId, projectId, cache) {
  const key = `${ownerUserId}|${projectId}`
  if (cache.has(key)) return cache.get(key)
  let out = null
  // As the owner's ordinary agent sees it: the origin and status sieves.
  const project = getProject(db, ownerUserId, projectId, { excludePrivateOwned: true })
  if (project) {
    const pictures = db.prepare(`SELECT f.blob_id, f.content_type, f.name FROM (${filesSql(true)}) f
      WHERE f.content_type LIKE 'image/%' OR f.content_type LIKE 'video/%'
      ORDER BY f.at DESC, f.sort_key DESC LIMIT ${PICTURES_TRIED}`).all({ userId: ownerUserId, projectId: project.id })
    const pick = pictures.find((f) => canReadBlob(db, viewerUserId, f.blob_id))
    const media = pick ? { blob_id: pick.blob_id, content_type: pick.content_type, name: pick.name } : null
    out = {
      id: project.id, num: project.num, title: project.title,
      sentence: project.status?.trim() ? firstSentence(project.status) : null,
      media,
    }
  }
  cache.set(key, out)
  return out
}

// The row with the three fields added. `cache` shares project summaries
// across the rows of one list.
export function withSharedFields(db, viewerUserId, mission, cache = new Map()) {
  // A copy from another journal: its grant says the level; the rest stays
  // on the owner's journal.
  if (mission.user_id === 0) {
    return { ...mission, access: LEVELS.has(mission.grant?.level) ? mission.grant.level : 'read', for_you: 0, owner_project: null }
  }
  const own = db.prepare('SELECT user_id, project_id FROM missions WHERE id=?').get(mission.id)
  const level = own ? missionAccess(db, viewerUserId, mission.id) : null
  const granted = LEVELS.has(level)
  const access = granted ? level : 'read'
  const forYou = access === 'contribute' ? db.prepare(FOR_YOU_SQL).get({ mission: mission.id, viewer: viewerUserId }).n : 0
  const project = granted && own.project_id ? ownerProject(db, viewerUserId, own.user_id, own.project_id, cache) : null
  return { ...mission, access, for_you: forYou, owner_project: project }
}

export function withSharedFieldsAll(db, viewerUserId, missions) {
  const cache = new Map()
  return missions.map((m) => withSharedFields(db, viewerUserId, m, cache))
}
