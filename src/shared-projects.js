// "Shared with you" on Projects: what a shared mission row adds for the
// person it is shared with, so an app can group shares by owner and by the
// owner's project. Additive: every field the shared rows already had keeps
// its meaning (project_id and project_num stay null, needs_you is still the
// owner-side count). Three fields:
//
// - `access`: 'read' or 'contribute', the level the viewer holds: a
//   grant's level, also on a row listed through the org rule when the
//   viewer holds a grant on it too; 'read' for a row seen through the org
//   rule alone; a copy from another journal reads its grant's level.
// - `for_you`: the viewer's own Needs-you count. Only a contributor is ever
//   waited on: an open item they filed into the mission whose newest reply
//   the viewer's thread shows is from the owner's side (the owner or the
//   owner's agent). 0 for a read share, a row seen through the org rule
//   alone and a copy from another journal.
// - `owner_project`: { id, num, title, emoji?, colour?, media } for the
//   owner's project the mission is filed in, or null. Through a grant only (a row listed through
//   the org rule carries it when the viewer also holds a grant on the
//   mission), never for a project born on a private box. The project's
//   name and id are shown to someone holding a share in it — never its
//   status, its other missions or their files:
//   - `media` is the newest picture or video attached to an item of a
//     mission of that project shared with the viewer, under the grantee
//     read rule (one they can already open); else null.
//   A tile's sentence is the app's to take from the shared missions' own
//   statuses.
// A share its owner closed stays in the list with state 'closed' and its
// closed_at, under its project; a revoked share is gone.
import { projectVisibleSql } from './project-shares.js'
import { ORIGIN_SIEVE } from './missions.js'
import { projectLook } from './projects.js'
import { missionAccess, grantedMissionSql, SHARED_COMMENT_SIEVE } from './visibility.js'

const LEVELS = new Set(['read', 'contribute'])

// Open items the viewer filed into the mission whose newest reply, among
// the ones the viewer's own thread shows (SHARED_COMMENT_SIEVE: never a
// withdrawn one, never one an agent on a private box wrote), is not theirs:
// the owner's side spoke last. A contributor's reply carries its
// contributor meta; the item's own body row is not a reply.
const FOR_YOU_SQL = `SELECT COUNT(*) AS n FROM items i
  WHERE i.mission_id = @mission AND i.state = 'open' AND i.contributor_user_id = @viewer AND i.consent IS NULL AND i.private = 0
    AND EXISTS (
      SELECT 1 FROM item_comments c WHERE c.id = (
        SELECT ic.id FROM item_comments ic
        WHERE ic.item_id = i.id AND ic.kind = 'comment' AND ${SHARED_COMMENT_SIEVE}
        ORDER BY ic.created_at DESC, ic.rowid DESC LIMIT 1)
      AND json_extract(COALESCE(c.meta, '{}'), '$.contributor') IS NULL)`

// The newest picture or video attached to an item of a mission of this
// project that is granted to the viewer: the grantee branch of canReadBlob
// (visibility.js) as one query, so the picture is always one the viewer can
// already open. Missions through idx_missions_project, their items through
// idx_items_mission, the comments through idx_item_comments_item (the
// unary pluses keep SQLite off the user-wide indexes, as in filesSql). Built on
// first use: ORIGIN_SIEVE comes from missions.js, which this module's
// importers load first.
let pictureSql = null
export const PICTURE_SQL = () => (pictureSql ??= `SELECT json_extract(je.value, '$.blob_ref') AS blob_id,
    json_extract(je.value, '$.mime') AS content_type, json_extract(je.value, '$.name') AS name
  FROM missions m
  JOIN items i ON i.mission_id = m.id AND +i.user_id = +m.user_id
  JOIN item_comments ic ON ic.item_id = i.id, json_each(ic.attachments) je
  WHERE m.project_id = @project AND +m.user_id = @owner AND ${ORIGIN_SIEVE} AND ${grantedMissionSql('m')}
    AND +i.consent IS NULL AND +i.private = 0
    AND NOT EXISTS (SELECT 1 FROM conversations pc JOIN private_devices pd ON pd.id = pc.agent_device_id WHERE pc.id = i.origin_convo_id)
    AND ic.attachments <> '[]' AND ${SHARED_COMMENT_SIEVE}
    AND (json_extract(je.value, '$.mime') LIKE 'image/%' OR json_extract(je.value, '$.mime') LIKE 'video/%')
    AND EXISTS (SELECT 1 FROM blobs b WHERE b.id = json_extract(je.value, '$.blob_ref') AND b.owner_user_id = i.user_id)
  ORDER BY ic.created_at DESC, je.key DESC LIMIT 1`)

// The owner's project as a grantee sees it: its id, number and title, its
// emoji and colour when it has them, and a picture from the missions shared
// with them. Never its status, its other missions or its other files.
function ownerProject(db, viewerUserId, ownerUserId, projectId, cache) {
  const key = `${ownerUserId}|${projectId}`
  if (cache.has(key)) return cache.get(key)
  let out = null
  // Never a project born on a private box (the origin sieve).
  const project = db.prepare(`SELECT p.id, p.num, p.title, p.emoji, p.colour FROM projects p
    WHERE p.id = ? AND p.user_id = ? AND ${projectVisibleSql('p')}`).get(projectId, ownerUserId)
  if (project) {
    const pick = db.prepare(PICTURE_SQL()).get({ project: project.id, owner: ownerUserId, viewer: viewerUserId })
    out = {
      id: project.id, num: project.num, title: project.title, ...projectLook(project),
      media: pick ? { blob_id: pick.blob_id, content_type: pick.content_type ?? null, name: pick.name ?? null } : null,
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
