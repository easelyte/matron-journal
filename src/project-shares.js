import { SHARED_COMMENT_SIEVE } from './visibility.js'

export const projectSharingEnabled = () => process.env.MATRON_PROJECT_SHARE === '1'

export const privateOriginSql = (alias) => `(
  EXISTS (SELECT 1 FROM private_devices pd WHERE pd.id = ${alias}.origin_device_id)
  OR EXISTS (SELECT 1 FROM conversations cv JOIN private_devices pd ON pd.id = cv.agent_device_id
    WHERE cv.id = ${alias}.origin_convo_id)
)`

export const missionKeptOutSql = (m) => `EXISTS (SELECT 1 FROM project_share_exclusions e WHERE e.mission_id = ${m}.id)`
export const projectPrivateSql = (p) => `(EXISTS (SELECT 1 FROM project_share_private_origins o WHERE o.project_id = ${p}.id)
  OR ${privateOriginSql(p)})`
export const projectMissionSql = (m) => `NOT ${missionKeptOutSql(m)} AND NOT ${privateOriginSql(m)}
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id = ${m}.project_id AND p.user_id = ${m}.user_id
    AND p.merged_into IS NULL AND NOT ${projectPrivateSql('p')})`

export function migrateProjectShares(db) {
  db.transaction(() => {
    const backfillMissions = !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='project_share_exclusions'").get()
    const backfillProjects = !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='project_share_private_origins'").get()
    db.exec(`CREATE TABLE IF NOT EXISTS project_share_exclusions (
        mission_id TEXT PRIMARY KEY NOT NULL REFERENCES missions(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS project_share_private_origins (
        project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE
      );`)
    // Older servers serialize whole mission and project rows. Move the
    // privacy state out of those rows and keep the triggers active on rollback.
    if (db.pragma('table_info(missions)').some(({ name }) => name === 'kept_out')) {
      db.exec(`DROP TRIGGER IF EXISTS missions_keep_out_private;
        DROP TRIGGER IF EXISTS devices_keep_out_missions;
        INSERT OR IGNORE INTO project_share_exclusions SELECT id FROM missions WHERE kept_out = 1;
        ALTER TABLE missions DROP COLUMN kept_out;`)
    }
    if (db.pragma('table_info(projects)').some(({ name }) => name === 'share_origin_private')) {
      db.exec(`DROP TRIGGER IF EXISTS projects_keep_private_origin;
        INSERT OR IGNORE INTO project_share_private_origins SELECT id FROM projects WHERE share_origin_private = 1;
        ALTER TABLE projects DROP COLUMN share_origin_private;`)
    }
    if (backfillMissions) db.exec(`INSERT OR IGNORE INTO project_share_exclusions SELECT m.id FROM missions m WHERE ${privateOriginSql('m')}`)
    if (backfillProjects) db.exec(`INSERT OR IGNORE INTO project_share_private_origins SELECT p.id FROM projects p WHERE ${privateOriginSql('p')}`)
    db.exec(`CREATE TRIGGER IF NOT EXISTS projects_keep_private_origin AFTER INSERT ON projects
      WHEN ${privateOriginSql('NEW')}
      BEGIN INSERT OR IGNORE INTO project_share_private_origins VALUES (NEW.id); END;
      CREATE TRIGGER IF NOT EXISTS missions_keep_out_private AFTER INSERT ON missions
      WHEN ${privateOriginSql('NEW')}
      BEGIN INSERT OR IGNORE INTO project_share_exclusions VALUES (NEW.id); END;
      CREATE TRIGGER IF NOT EXISTS devices_keep_out_missions AFTER UPDATE OF private ON devices
      WHEN NEW.private = 1 AND OLD.private <> 1
      BEGIN
        INSERT OR IGNORE INTO project_share_exclusions
          SELECT id FROM missions WHERE user_id = NEW.user_id
            AND (origin_device_id = NEW.id OR origin_convo_id IN (SELECT id FROM conversations WHERE agent_device_id = NEW.id));
      END;
      CREATE TRIGGER IF NOT EXISTS conversations_keep_out_missions AFTER UPDATE OF agent_device_id ON conversations
      WHEN OLD.agent_device_id IS NOT NEW.agent_device_id
        AND EXISTS (SELECT 1 FROM private_devices WHERE id = NEW.agent_device_id)
      BEGIN
        INSERT OR IGNORE INTO project_share_exclusions
          SELECT id FROM missions WHERE user_id = NEW.owner_user_id AND origin_convo_id = NEW.id;
      END;`)
  })()
}

export const projectSharesSql = `FROM grants g
  JOIN contacts oc ON oc.id = g.contact_id AND oc.user_id = g.owner_user_id AND oc.state = 'active' AND oc.peer_journal IS NULL
  JOIN contacts vc ON vc.user_id = oc.peer_user_id AND vc.peer_user_id = oc.user_id AND vc.state = 'active' AND vc.peer_journal IS NULL
  WHERE g.subject_kind = 'project' AND g.level IN ('read', 'contribute')`
export const liveProjectSharesSql = `${projectSharesSql} AND g.state = 'active'`
export const hasLiveProjectShareSql = (projectId, ownerId) =>
  `EXISTS (SELECT 1 ${liveProjectSharesSql} AND g.subject_id = ${projectId} AND g.owner_user_id = ${ownerId})`

export function sharedProjectPeople(db, ownerId) {
  const people = new Map()
  for (const { subject_id: id, name, level } of db.prepare(`SELECT g.subject_id, oc.peer_user AS name, g.level
    ${liveProjectSharesSql} AND g.owner_user_id = ? ORDER BY name`).all(ownerId)) {
    if (!people.has(id)) people.set(id, [])
    people.get(id).push({ name, level })
  }
  return people
}

// A change of origin can only affect live readers when either subject has a grant.
export const missionHasShareSql = (m) => `(
  EXISTS (SELECT 1 FROM grants g WHERE g.subject_kind = 'mission' AND g.subject_id = ${m}.id
    AND g.state = 'active' AND g.level IN ('read', 'contribute'))
  OR EXISTS (SELECT 1 FROM grants g WHERE g.subject_kind = 'project' AND g.subject_id = ${m}.project_id
    AND g.state = 'active' AND g.level IN ('read', 'contribute'))
)`

export function projectShareMissions(db, projectId, ownerId) {
  return db.prepare(`SELECT m.id FROM missions m WHERE m.project_id = ? AND m.user_id = ? AND ${projectMissionSql('m')}`)
    .all(projectId, ownerId).map(({ id }) => id)
}

export function projectSharePreview(db, projectId, ownerId, { includeKeptOut = false } = {}) {
  const visibleConvo = (ref) => `NOT EXISTS (SELECT 1 FROM conversations cv JOIN private_devices pd ON pd.id = cv.agent_device_id WHERE cv.id = ${ref})`
  const { kept_out: keptOut, ...preview } = db.prepare(`WITH visible AS MATERIALIZED (
    SELECT m.id, m.state FROM missions m WHERE m.project_id = @project AND m.user_id = @owner AND ${projectMissionSql('m')}
  ), tasks AS MATERIALIZED (
    SELECT i.id FROM items i JOIN visible m ON m.id = i.mission_id
    WHERE +i.user_id = @owner AND i.consent IS NULL AND i.private = 0 AND ${visibleConvo('i.origin_convo_id')}
  ), comments AS (
    SELECT ic.kind, ic.attachments FROM item_comments ic JOIN tasks i ON i.id = ic.item_id WHERE ${SHARED_COMMENT_SIEVE}
  )
  SELECT (SELECT COUNT(*) FROM visible) AS missions,
    (SELECT COUNT(*) FROM visible WHERE state = 'closed') AS finished,
    (SELECT COUNT(*) FROM missions m WHERE m.project_id = @project AND m.user_id = @owner
       AND (${missionKeptOutSql('m')} OR ${privateOriginSql('m')})) AS kept_out,
    (SELECT COUNT(*) FROM milestones l JOIN visible m ON m.id = l.mission_id WHERE ${visibleConvo('l.convo_id')}) AS milestones,
    (SELECT COUNT(*) FROM tasks) AS items,
    (SELECT COUNT(*) FROM comments WHERE kind = 'comment') AS comments,
    (SELECT COALESCE(SUM(json_array_length(attachments)), 0) FROM comments) AS attachments`).get({ project: projectId, owner: ownerId })
  return { ...preview, tasks: preview.items, files: preview.attachments, ...(includeKeptOut ? { kept_out: keptOut } : {}) }
}
