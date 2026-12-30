import { SHARED_COMMENT_SIEVE } from './visibility.js'

export const projectSharingEnabled = () => process.env.MATRON_PROJECT_SHARE === '1'

export const privateOriginSql = (alias) => `(
  EXISTS (SELECT 1 FROM private_devices pd WHERE pd.id = ${alias}.origin_device_id)
  OR EXISTS (SELECT 1 FROM conversations cv JOIN private_devices pd ON pd.id = cv.agent_device_id
    WHERE cv.id = ${alias}.origin_convo_id)
)`

export const projectMissionSql = (m) => `${m}.kept_out = 0 AND NOT ${privateOriginSql(m)}
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id = ${m}.project_id AND p.user_id = ${m}.user_id
    AND p.merged_into IS NULL AND p.share_origin_private = 0 AND NOT ${privateOriginSql('p')})`

export function migrateProjectShares(db) {
  db.transaction(() => {
    if (!db.pragma('table_info(missions)').some(({ name }) => name === 'kept_out')) {
      db.exec(`ALTER TABLE missions ADD COLUMN kept_out INTEGER NOT NULL DEFAULT 0 CHECK (kept_out IN (0,1));
        UPDATE missions AS m SET kept_out = 1 WHERE ${privateOriginSql('m')};`)
    }
    if (!db.pragma('table_info(projects)').some(({ name }) => name === 'share_origin_private')) {
      db.exec(`ALTER TABLE projects ADD COLUMN share_origin_private INTEGER NOT NULL DEFAULT 0;
        UPDATE projects AS p SET share_origin_private = 1 WHERE ${privateOriginSql('p')};`)
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS projects_keep_private_origin AFTER INSERT ON projects
      WHEN ${privateOriginSql('NEW')}
      BEGIN UPDATE projects SET share_origin_private = 1 WHERE id = NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS missions_keep_out_private AFTER INSERT ON missions
      WHEN ${privateOriginSql('NEW')}
      BEGIN UPDATE missions SET kept_out = 1 WHERE id = NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS devices_keep_out_missions AFTER UPDATE OF private ON devices
      WHEN NEW.private = 1 AND OLD.private <> 1
      BEGIN
        UPDATE missions SET kept_out = 1 WHERE user_id = NEW.user_id AND kept_out = 0
          AND (origin_device_id = NEW.id OR origin_convo_id IN (SELECT id FROM conversations WHERE agent_device_id = NEW.id));
      END;`)
  })()
}

export const liveProjectSharesSql = `FROM grants g
  JOIN contacts oc ON oc.id = g.contact_id AND oc.user_id = g.owner_user_id AND oc.state = 'active' AND oc.peer_journal IS NULL
  JOIN contacts vc ON vc.user_id = oc.peer_user_id AND vc.peer_user_id = oc.user_id AND vc.state = 'active' AND vc.peer_journal IS NULL
  WHERE g.subject_kind = 'project' AND g.level <> 'owner' AND g.state = 'active'`

export function sharedProjectPeople(db, ownerId) {
  const people = new Map()
  if (!projectSharingEnabled()) return people
  for (const { subject_id: id, name, level } of db.prepare(`SELECT g.subject_id, oc.peer_user AS name, g.level
    ${liveProjectSharesSql} AND g.owner_user_id = ? ORDER BY name`).all(ownerId)) {
    if (!people.has(id)) people.set(id, [])
    people.get(id).push({ name, level })
  }
  return people
}

export function projectShareMissions(db, projectId, ownerId) {
  return db.prepare(`SELECT m.id FROM missions m WHERE m.project_id = ? AND m.user_id = ? AND ${projectMissionSql('m')}`)
    .all(projectId, ownerId).map(({ id }) => id)
}

export function projectSharePreview(db, projectId, ownerId, { includeKeptOut = false } = {}) {
  const visibleConvo = (ref) => `NOT EXISTS (SELECT 1 FROM conversations cv JOIN private_devices pd ON pd.id = cv.agent_device_id WHERE cv.id = ${ref})`
  const { kept_out: keptOut, ...preview } = db.prepare(`WITH visible AS (
    SELECT m.id, m.state FROM missions m WHERE m.project_id = @project AND m.user_id = @owner AND ${projectMissionSql('m')}
  ), tasks AS (
    SELECT i.id FROM items i JOIN visible m ON m.id = i.mission_id
    WHERE i.user_id = @owner AND i.consent IS NULL AND i.private = 0 AND ${visibleConvo('i.origin_convo_id')}
  ), comments AS (
    SELECT ic.kind, ic.attachments FROM item_comments ic JOIN tasks i ON i.id = ic.item_id WHERE ${SHARED_COMMENT_SIEVE}
  )
  SELECT (SELECT COUNT(*) FROM visible) AS missions,
    (SELECT COUNT(*) FROM visible WHERE state = 'closed') AS finished,
    (SELECT COUNT(*) FROM missions m WHERE m.project_id = @project AND m.user_id = @owner
       AND (m.kept_out = 1 OR ${privateOriginSql('m')})) AS kept_out,
    (SELECT COUNT(*) FROM milestones l JOIN visible m ON m.id = l.mission_id WHERE ${visibleConvo('l.convo_id')}) AS milestones,
    (SELECT COUNT(*) FROM tasks) AS items,
    (SELECT COUNT(*) FROM comments WHERE kind = 'comment') AS comments,
    (SELECT COALESCE(SUM(json_array_length(attachments)), 0) FROM comments) AS attachments`).get({ project: projectId, owner: ownerId })
  return { ...preview, tasks: preview.items, files: preview.attachments, ...(includeKeptOut ? { kept_out: keptOut } : {}) }
}
