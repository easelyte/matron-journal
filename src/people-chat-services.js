// What the server gives the people chat code for one database. Some of its
// callers (a trigger's follow-up, the relay from another journal) hold only
// the database and the hub.
const services = new WeakMap()
export const installChatServices = (db, given) => { services.set(db, given) }
export const chatServices = (db) => services.get(db) ?? {}
