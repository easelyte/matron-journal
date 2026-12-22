// Counts the changes that decide what an ordinary agent may read: a device
// becoming private or stopping being it, and a conversation moving to or from
// a private device. Counted for the whole journal,
// not per account: a room between two people is owned by one account and run
// by the other's device. A route that waits compares the count before and after, so
// it also sees a change that was undone meanwhile. The
// triggers are temporary, so they see this connection's writes only. For
// another process's (matron-admin) there is SQLite's data_version, which moves
// whenever any other connection commits.
const epochs = new WeakMap()

export function visibilityEpoch(db) {
  let e = epochs.get(db)
  if (!e) {
    e = { n: 0 }
    epochs.set(db, e)
    db.function('visibility_changed', () => { e.n += 1; return null })
    db.exec(`
      CREATE TEMP TRIGGER visibility_device AFTER UPDATE OF private ON main.devices
        WHEN old.private IS NOT new.private BEGIN SELECT visibility_changed(); END;
      CREATE TEMP TRIGGER visibility_convo AFTER UPDATE OF agent_device_id ON main.conversations
        WHEN old.agent_device_id IS NOT new.agent_device_id
          AND EXISTS(SELECT 1 FROM main.private_devices d WHERE d.id IN (old.agent_device_id, new.agent_device_id))
        BEGIN SELECT visibility_changed(); END;`)
  }
  return `${e.n}.${db.pragma('data_version', { simple: true })}`
}
