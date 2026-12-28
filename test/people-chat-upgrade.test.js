import test from 'node:test'
import assert from 'node:assert/strict'
import { serialize } from 'node:v8'
import { openDb, migratePersonRoomsForChat } from '../src/db.js'
import { append, eventsAfter } from '../src/journal.js'
import { legacySchema } from './people-chat-legacy.js'

function beforeChats(t) {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE name='person_rooms'").get().sql
  const indexes = db.prepare(`SELECT sql FROM sqlite_master WHERE tbl_name='person_rooms' AND type='index'
    AND name NOT LIKE 'idx_chat_%' AND sql IS NOT NULL`).all()
  const old = table.replace(/owner_device_id\s+INTEGER/, 'owner_device_id INTEGER NOT NULL')
    .replace(/,\s*hidden_at INTEGER[\s\S]*?UNIQUE\s*\(/, ', UNIQUE(')
  db.exec(`
    DROP VIEW chat_sides;
    DROP TABLE chat_agents;
    DROP TABLE person_rooms;
    ${old};
    CREATE INDEX keep_room ON person_rooms(topic) WHERE topic<>'';
    CREATE TRIGGER keep_trigger AFTER UPDATE OF topic ON person_rooms BEGIN
      UPDATE person_rooms SET updated_at=77 WHERE id=NEW.id;
    END;
    INSERT INTO users(id,name,password_hash,created_at) VALUES(1,'sam','x',1),(2,'priya','x',1);
    INSERT INTO person_rooms(id,owner_user_id,owner_room_id,owner_device_id,guest_user_id,state,created_at,updated_at)
      VALUES('pr_session',1,'normal',5,2,'awaiting_owner',1,1);
    CREATE TABLE room_child(id TEXT REFERENCES person_rooms(id));
    INSERT INTO room_child VALUES('pr_session');
  `)
  for (const { sql } of indexes) db.exec(sql)
  return db
}

function check(db) {
  assert.deepEqual(db.pragma('foreign_key_check'), [])
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
}

test('migration without the old tables preserves ordinary room objects and references', (t) => {
  const db = beforeChats(t)
  const refs = db.pragma('foreign_key_list(person_rooms)')
  migratePersonRoomsForChat(db)
  migratePersonRoomsForChat(db)
  assert.equal(db.pragma('table_info(person_rooms)').find((c) => c.name === 'owner_device_id').notnull, 0)
  assert.deepEqual(db.pragma('foreign_key_list(person_rooms)'), refs)
  assert.ok(db.pragma('index_list(person_rooms)').some((i) => i.name === 'keep_room'))
  db.exec("UPDATE person_rooms SET topic='chat' WHERE id='pr_session'")
  assert.deepEqual(db.prepare('SELECT kind,owner_device_id,updated_at FROM person_rooms').get(), { kind: 'session', owner_device_id: 5, updated_at: 77 })
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('people_chats','people_chat_agents')").get().n, 0)
  check(db)
})

// Capture the original columns, including rowids and SQLite's 64-bit
// integers. The seven new columns are outside this comparison.
function roomSnapshot(db, columns) {
  const read = db.prepare(`SELECT rowid, ${columns.join(',')} FROM person_rooms ORDER BY rowid`).raw().safeIntegers()
  const objects = db.prepare(`SELECT type,name,sql FROM sqlite_master WHERE tbl_name='person_rooms'
    AND type IN ('index','trigger') AND name NOT LIKE 'idx_chat_%' ORDER BY name`).all()
  return {
    bytes: serialize(read.all()),
    count: db.prepare('SELECT count(*) AS n FROM person_rooms').get().n,
    objects,
    keys: db.pragma('foreign_key_list(person_rooms)'),
    children: db.pragma('foreign_key_list(room_child)'),
  }
}

for (const legacy of [false, true]) {
  test(`talk and session rows survive with ${legacy ? 'empty' : 'absent'} part-one chat tables`, (t) => {
    const db = beforeChats(t)
    if (legacy) {
      legacySchema(db)
      db.exec(`
        CREATE UNIQUE INDEX idx_people_chats_live_pair ON people_chats(user_id,peer_user_id)
          WHERE peer_host IS NULL AND state IN ('invited','waiting','not_delivered','open');
        CREATE UNIQUE INDEX idx_people_chats_twin ON people_chats(user_id,ref);
        CREATE UNIQUE INDEX idx_people_chat_agents_local ON people_chat_agents(chat_id) WHERE remote=0;
      `)
    }
    const columns = db.pragma('table_info(person_rooms)')
    const add = db.prepare(`INSERT INTO person_rooms(rowid,id,kind,owner_room_id,owner_device_id,owner_user_id,guest_user_id,
      topic,justification,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    db.transaction(() => {
      for (let n = 1; n <= 512; n++) {
        const talk = n % 2 === 0
        add.run(n * 3, 'pr_' + n, talk ? 'talk' : 'session', 'room_' + n, 5 + n, talk ? 1 : 2, talk ? 2 : 1,
          'Topic ' + n, 'Sam and Priya — ' + n, talk ? 'awaiting_guest' : 'joined', 9007199254740993n + BigInt(n), n)
      }
    })()
    for (const c of columns.filter((c) => !c.notnull && !c.pk)) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM person_rooms WHERE ${c.name} IS NOT NULL`).get().n, 0, c.name)
    }
    const names = columns.map((c) => c.name)
    const before = roomSnapshot(db, names)
    assert.equal(before.count, 513)
    migratePersonRoomsForChat(db)
    const after = roomSnapshot(db, names)
    assert.ok(after.bytes.equals(before.bytes), 'original room bytes changed')
    assert.deepEqual(after, before)
    assert.equal(db.prepare('SELECT count(*) AS n FROM chat_agents').get().n, 0)
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('people_chats','people_chat_agents')").get().n, 0)
    assert.equal(db.pragma('table_info(person_rooms)').find((c) => c.name === 'owner_device_id').notnull, 0)
    migratePersonRoomsForChat(db)
    assert.deepEqual(roomSnapshot(db, names), before)
    check(db)
  })
}

test('old states, gaps, refs and agent conversations move together after an interrupted rebuild', (t) => {
  const db = beforeChats(t)
  legacySchema(db)
  const add = db.prepare(`INSERT INTO people_chats(id,user_id,convo_id,role,peer_user_id,peer_name,ref,state,created_at,updated_at,invite_sent_at)
    VALUES(?,?,?,?,?,?,?,?,1,2,?)`)
  function seed(ref, state, guest = false) {
    const id = ref + (guest ? '_g' : '')
    const u = guest ? 2 : 1
    db.prepare(`INSERT INTO conversations(id,owner_user_id,title,session_state,created_at,system,chat_kind)
      VALUES(?,?,'Chat','done',1,?,'people')`).run(id, u, 'people_chat:' + id)
    add.run(id, u, id, guest ? 'invitee' : 'starter', 3 - u, guest ? 'sam' : 'priya', ref, state, state === 'not_delivered' ? null : 1)
  }
  seed('pc_open', 'open')
  seed('pc_open', 'open', true)
  seed('pc_end', 'ended')
  seed('pc_end', 'ended', true)
  seed('pc_wait', 'waiting')
  seed('pc_lost', 'not_delivered')
  seed('pc_guest', 'invited', true)
  db.exec(`
    UPDATE people_chats SET crossed_seq=user_id+3,undelivered_seq=user_id+8 WHERE ref='pc_open';
    UPDATE people_chats SET ended_by='expired' WHERE ref='pc_end';
    INSERT INTO people_chat_agents(chat_id,agent_ref,remote,name,state,created_at,updated_at)
      VALUES('pc_open','pa_local',0,'private','active',1,1),('pc_open_g','r:pa_local',1,'mirror','idle',1,1);
    INSERT INTO conversations(id,owner_user_id,title,session_state,created_at,system)
      VALUES('agent',1,'Agent','done',1,'people_chat_agent:pc_open');
    CREATE TRIGGER interrupt_chat BEFORE UPDATE OF system ON conversations WHEN OLD.id='pc_wait'
      BEGIN SELECT RAISE(ABORT, 'stop'); END;
  `)
  assert.throws(() => migratePersonRoomsForChat(db), /stop/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM people_chats').get().n, 7)
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type='convo_meta'").get().n, 0)
  assert.equal(db.pragma('table_info(person_rooms)').find((c) => c.name === 'owner_device_id').notnull, 1)
  assert.equal(db.prepare("SELECT system FROM conversations WHERE id='pc_open'").get().system, 'people_chat:pc_open')
  check(db)
  db.exec('DROP TRIGGER interrupt_chat')
  migratePersonRoomsForChat(db)
  const rows = db.prepare("SELECT * FROM person_rooms WHERE kind='chat' ORDER BY id").all()
  assert.equal(rows.length, 5)
  const r = rows.find((x) => x.owner_room_id === 'pc_open')
  assert.equal(r.state, 'joined')
  assert.equal(r.guest_room_id, 'pc_open_g')
  assert.equal(r.owner_device_id, null)
  assert.deepEqual([r.owner_crossed_seq, r.guest_crossed_seq, r.owner_gap_seq, r.guest_gap_seq], [4, 5, 9, 10])
  for (const id of ['pc_wait', 'pc_lost', 'pc_guest_g', 'pc_end']) assert.equal(rows.find((x) => x.owner_room_id === id).state, 'expired')
  assert.deepEqual(db.prepare('SELECT link_id,user_id,ordinal,agent_ref,state FROM chat_agents').all(),
    [{ link_id: r.id, user_id: 1, ordinal: 1, agent_ref: 'pa_local', state: 'active' }])
  assert.equal(db.prepare("SELECT system FROM conversations WHERE id='agent'").get().system, 'people_chat_agent:' + r.id)
  assert.equal(db.prepare("SELECT count(*) AS n FROM conversations WHERE system=?").get('people_chat:' + r.id).n, 2)
  assert.throws(() => db.prepare(`INSERT INTO person_rooms(id,kind,owner_room_id,owner_user_id,guest_user_id,state,created_at,updated_at)
    VALUES('pr_reverse','chat','other',2,1,'awaiting_guest',1,1)`).run(), /UNIQUE/)
  migratePersonRoomsForChat(db)
  assert.deepEqual(db.prepare("SELECT * FROM person_rooms WHERE kind='chat' ORDER BY id").all(), rows)
  check(db)
})

for (const dependency of ['view', 'trigger']) {
  test(`rebuild preserves a dependent ${dependency} and restores the rename setting`, (t) => {
    const db = beforeChats(t)
    db.exec(dependency === 'view' ? 'CREATE VIEW room_ids AS SELECT id FROM person_rooms' : `
      CREATE TRIGGER read_rooms AFTER UPDATE ON users BEGIN
        UPDATE person_rooms SET topic=NEW.name WHERE owner_user_id=NEW.id;
      END;`)
    db.pragma('legacy_alter_table = OFF')
    migratePersonRoomsForChat(db)
    assert.equal(db.pragma('legacy_alter_table', { simple: true }), 0)
    if (dependency === 'view') assert.equal(db.prepare('SELECT id FROM room_ids').get().id, 'pr_session')
    else {
      db.exec("UPDATE users SET name='sam2' WHERE id=1")
      assert.equal(db.prepare('SELECT topic FROM person_rooms').get().topic, 'sam2')
    }
    check(db)
  })
}

test('the rename setting survives an exception during the room rename', (t) => {
  const db = beforeChats(t)
  const exec = db.exec.bind(db)
  db.exec = (sql) => {
    if (sql.includes('RENAME TO person_rooms')) {
      assert.equal(db.pragma('legacy_alter_table', { simple: true }), 1)
      throw new Error('interrupted rename')
    }
    return exec(sql)
  }
  for (const prior of [0, 1]) {
    db.pragma(`legacy_alter_table = ${prior}`)
    assert.throws(() => migratePersonRoomsForChat(db), /interrupted rename/)
    assert.equal(db.pragma('legacy_alter_table', { simple: true }), prior)
    check(db)
  }
})

function oldInvite(db) {
  legacySchema(db)
  db.exec(`
    INSERT INTO conversations(id,owner_user_id,title,session_state,created_at,system,chat_kind)
      VALUES('c_one',1,'priya','done',1,'people_chat:pc_one','people'),('c_two',2,'sam','done',1,'people_chat:pc_two','people');
    INSERT INTO people_chats(id,user_id,convo_id,role,peer_user_id,peer_name,ref,state,created_at,updated_at,invite_sent_at,item_id)
      VALUES('pc_one',1,'c_one','starter',2,'priya','pc_one','waiting',1,2,1,NULL),
            ('pc_two',2,'c_two','invitee',1,'sam','pc_one','invited',1,2,1,'it_old');
    INSERT INTO items(id,user_id,num,kind,state,awaiting,rank,title,body,origin_convo_id,origin_device_id,created_by,created_at,updated_at,consent)
      VALUES('it_old',2,1,'question','open','user',1,'Chat','','c_two',0,'agent',1,1,'people_chat');
    INSERT INTO item_counters(user_id,next_num) VALUES(2,2);
  `)
}

test('rollback preserves the current live pair and ends the reverse legacy invite and its item', (t) => {
  const db = beforeChats(t)
  migratePersonRoomsForChat(db)
  db.exec(`INSERT INTO person_rooms(id,kind,owner_room_id,guest_room_id,owner_user_id,guest_user_id,state,created_at,updated_at)
    VALUES('pr_current','chat','c_current','c_guest',2,1,'awaiting_guest',1,2)`)
  oldInvite(db)
  migratePersonRoomsForChat(db)
  assert.deepEqual(db.prepare("SELECT owner_room_id,state FROM person_rooms WHERE kind='chat' ORDER BY owner_room_id").all(),
    [{ owner_room_id: 'c_current', state: 'awaiting_guest' }, { owner_room_id: 'c_one', state: 'expired' }])
  assert.equal(db.prepare("SELECT state FROM items WHERE id='it_old'").get().state, 'closed')
  assert.equal(db.prepare("SELECT count(*) AS n FROM items WHERE state='open'").get().n, 0)
  migratePersonRoomsForChat(db)
  check(db)
})

test('rollback through a room refusal ends the chat even with empty legacy tables', (t) => {
  const db = beforeChats(t)
  migratePersonRoomsForChat(db)
  legacySchema(db)
  db.exec(`INSERT INTO person_rooms(id,kind,owner_room_id,guest_room_id,owner_user_id,guest_user_id,state,created_at,updated_at)
    VALUES('pr_old','chat','c_old','c_guest',1,2,'refused',1,2)`)
  migratePersonRoomsForChat(db)
  assert.equal(db.prepare("SELECT state FROM person_rooms WHERE id='pr_old'").get().state, 'expired')
  check(db)
})

test('replay from zero and from the last old cursor ends with the shared chat metadata for each half', (t) => {
  const db = beforeChats(t)
  oldInvite(db)
  const cursors = [1, 2].map((userId) => append(db, {
    userId, convoId: userId === 1 ? 'c_one' : 'c_two', sender: 'journal', type: 'convo_meta',
    payload: { system: userId === 1 ? 'people_chat:pc_one' : 'people_chat:pc_two' },
  }).seq)
  migratePersonRoomsForChat(db)
  const id = db.prepare("SELECT id FROM person_rooms WHERE kind='chat'").get().id
  for (const user of [1, 2]) {
    const replay = eventsAfter(db, user, 0).filter((e) => e.type === 'convo_meta')
    assert.equal(replay.length, 2)
    const fresh = eventsAfter(db, user, cursors[user - 1]).filter((e) => e.type === 'convo_meta')
    assert.deepEqual(fresh, replay.slice(1))
    const { system, people_chat: chat } = fresh[0].payload
    assert.equal(system, 'people_chat:' + id)
    assert.equal(chat.id, id)
    assert.equal(chat.convo_id, user === 1 ? 'c_one' : 'c_two')
    assert.equal(chat.state, user === 1 ? 'waiting' : 'invited')
  }
  migratePersonRoomsForChat(db)
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type='convo_meta'").get().n, 4)
})
