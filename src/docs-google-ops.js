import { randomUUID } from 'node:crypto'
import { isPanicLocked } from './panic.js'
import { shareableDoc } from './docs-share-state.js'
import { HAS_ACCESS } from './docs-google-schema.js'
import { DAY, TTL, creates, digest, encode, error, hash, missing, parse, pending,
  refuse, requireInput, sameTags, validateResult } from './docs-google-wire.js'

const opFields = ['op_id', 'request_id', 'after_op_id', 'doc_id', 'doc_version', 'account_id', 'file_id', 'format',
  'title', 'sha256', 'signature', 'kind', 'created_at', 'expires_at', 'state']
export function envelope(op) {
  return { ...Object.fromEntries(opFields.map(key => [key, op[key]])), owner_id: String(op.owner_id),
    device_id: String(op.device_id), args: parse(op.intent_json), ...(op.resolved_by && { resolved_by: op.resolved_by }) }
}

export function projectOp(op, now) {
  if (!op) return null
  const result = parse(op.result_json)
  const d = result?.data
  return { op_id: op.op_id, after_op_id: op.after_op_id, kind: op.kind, state: op.state, file_id: op.file_id,
    error: parse(op.error_json), result: d && result.state !== 'awaiting_oauth' ? {
      published: d.published ?? null, not_added: d.not_added ?? d.access?.not_added ?? [],
      view_only_complete: d.view_only_complete ?? null, external_people: d.external_people ?? null,
      posted_ids: d.posted ? [d.posted.id] : [],
    } : null,
    authorize_url: result?.state === 'awaiting_oauth' && op.callback_hash && !op.callback_used_at && d.expires_at > now ? d.authorize_url : null }
}

const accountFields = 'account_id AS id,email,company,state,app_id'
export const getAccount = (db, owner, id) => db.prepare(
  `SELECT ${accountFields} FROM google_accounts WHERE owner_id=? AND account_id=?`).get(owner, id)
export const getDoc = (db, owner, id) => shareableDoc(db, id, owner)
export const getFile = (db, owner, doc) => db.prepare(`SELECT f.* FROM google_doc_state s JOIN google_files f ON
  f.id=s.current_file_id AND f.owner_id=s.owner_id AND f.doc_id=s.doc_id WHERE s.owner_id=? AND s.doc_id=?`).get(owner, doc)
// Any file of this document, the current one or one from an earlier round.
export const fileOf = (db, owner, doc, fileId) => db.prepare(
  'SELECT * FROM google_files WHERE owner_id=? AND doc_id=? AND file_id=? ORDER BY created_at DESC LIMIT 1').get(owner, doc, fileId)
// Earlier files whose access was never stopped, oldest first.
export const olderFiles = (db, owner, doc) => db.prepare(`SELECT * FROM google_files WHERE owner_id=? AND doc_id=? AND ${HAS_ACCESS}
  AND id IS NOT (SELECT current_file_id FROM google_doc_state WHERE owner_id=? AND doc_id=?) ORDER BY created_at,rowid`)
  .all(owner, doc, owner, doc)
export const hasDoc = (db, owner, doc) => !!db.prepare('SELECT 1 FROM docs WHERE user_id=? AND id=?').get(owner, doc)
export const deviceHash = (db, owner, device) => db.prepare(
  "SELECT token_hash FROM devices WHERE user_id=? AND id=? AND kind='client'").pluck().get(owner, device)
// The hash of the last version that went out and was read back. It is null
// after a send during which the client typed: that text has no baseline.
export const baselineHash = file => file.sent_sha256
export const changedWhileSending = file => file?.state === 'active' && file.baseline_json !== null && baselineHash(file) === null
export const seen = (file, revision) => !!file && file.review_revision === revision && file.shown_revision === revision &&
  !!file.checked_stamp_json && !file.check_error
export const recipient = file => {
  const people = parse(file.people_json)
  return people.length === 1 ? people[0].email : people.length ? `${people.length} people` : 'Google Doc'
}
const conflict = code => refuse(409, code)
const freshness = (file, expected) => !!file && sameTags(parse(file.checked_stamp_json), expected)
const sameFile = (op, file) => file && file.file_id === op.file_id && file.account_id === op.account_id

export function makeGoogleOps(db, now) {
  const lookup = id => db.prepare('SELECT *,rowid AS op_order FROM google_ops WHERE op_id=?').get(id)
  const patch = (id, values) => db.prepare(`UPDATE google_ops SET ${Object.keys(values).map(key => `${key}=@${key}`).join(',')}
    WHERE op_id=@id`).run({ ...values, id })
  const successors = id => db.prepare(`WITH RECURSIVE chain(op_id) AS (
    SELECT op_id FROM google_ops WHERE after_op_id=? UNION ALL
    SELECT o.op_id FROM google_ops o JOIN chain c ON o.after_op_id=c.op_id)
    UPDATE google_ops SET state='failed',finished_at=?,payload_bytes=NULL,source_markdown=NULL,intent_json='{}',error_json=?
    WHERE state='queued' AND op_id IN chain`).run(id, now(), encode(error('dependency_failed')))
  const finish = (op, state, code) => {
    patch(op.op_id, { state, finished_at: now(), payload_bytes: null, source_markdown: null, intent_json: '{}',
      device_token_hash: null, callback_hash: null, result_json: null, error_json: encode(error(code)) })
    successors(op.op_id)
  }
  const parkCallback = op => {
    const envelope = { op_id: op.op_id, claim_id: op.claim_id, state: 'reconciling', data: null, error: error('outcome_unknown') }
    patch(op.op_id, { result_json: encode(envelope), result_hash: digest(envelope), error_json: encode(envelope.error) })
  }
  const sweep = db.transaction(() => {
    const cutoff = now()
    for (const op of db.prepare("SELECT * FROM google_ops WHERE state='queued' AND expires_at<=? ORDER BY rowid").all(cutoff)) {
      if (lookup(op.op_id).state === 'queued') finish(op, 'expired', op.after_op_id ? 'dependency_failed' : 'offline')
    }
    for (const op of db.prepare(`SELECT * FROM google_ops WHERE state='claimed' AND kind='connect_account' AND
      json_extract(result_json,'$.state')='awaiting_oauth' AND json_extract(result_json,'$.data.expires_at')<=?`).all(cutoff)) {
      if (!op.callback_used_at) finish(op, 'failed', 'sign_in_expired')
      else parkCallback(op)
    }
    db.prepare(`UPDATE google_ops SET intent_json='{}',result_json=NULL,error_json=NULL,tap_error_json=NULL,
      title=NULL,sha256=NULL,file_id=NULL,account_id=NULL,doc_version=NULL,result_hash=NULL,claim_id=NULL
      WHERE finished_at<=? AND (claim_id IS NOT NULL OR error_json IS NOT NULL OR result_json IS NOT NULL)`).run(cutoff - 7 * DAY)
  }).immediate
  const chain = head => db.prepare(`WITH RECURSIVE chain(op_id) AS (
    SELECT ? UNION ALL SELECT o.op_id FROM google_ops o JOIN chain c ON o.after_op_id=c.op_id)
    SELECT o.* FROM google_ops o JOIN chain c ON o.op_id=c.op_id ORDER BY o.rowid`).all(head)
  const byRequest = (owner, key) => db.prepare(
    'SELECT * FROM google_ops WHERE owner_id=? AND request_id=? AND after_op_id IS NULL').get(owner, key)
  const resolution = (owner, key) => db.prepare(
    'SELECT * FROM google_resolutions WHERE owner_id=? AND request_id=?').get(owner, key)

  function insert(values) {
    const op = { op_id: randomUUID(), after_op_id: null, doc_id: null, doc_version: null, account_id: null,
      file_id: null, format: null, title: null, sha256: null, payload_bytes: null, source_markdown: null,
      intent_json: '{}', callback_hash: null, created_at: now(), expires_at: now() + TTL, state: 'queued',
      ...values }
    db.prepare(`INSERT INTO google_ops(${Object.keys(op).join(',')}) VALUES(${Object.keys(op).map(k => '@' + k).join(',')})`).run(op)
    return lookup(op.op_id)
  }

  function supersedeConnect(owner) {
    const earlier = db.prepare(`SELECT * FROM google_ops WHERE owner_id=? AND kind='connect_account'
      AND state IN ('queued','claimed') ORDER BY rowid`).all(owner)
    for (const op of earlier) {
      if (op.state === 'queued') finish(op, 'failed', 'sign_in_expired')
      else if (parse(op.result_json)?.state === 'awaiting_oauth' && op.callback_used_at == null) {
        patch(op.op_id, { callback_hash: null })
      } else conflict('busy')
    }
  }

  function busy(owner, { kind, doc_id: doc, account_id: account, file_id: file }) {
    const recovery = kind === 'stop' || kind === 'disconnect_account'
    const accountWrite = kind === 'connect_account' || kind === 'disconnect_account'
    const sql = `WITH RECURSIVE parked(op_id) AS (
        SELECT op_id FROM google_ops WHERE owner_id=? AND state='claimed' AND json_extract(result_json,'$.state')='reconciling'
        UNION ALL SELECT o.op_id FROM google_ops o JOIN parked p ON o.after_op_id=p.op_id
      )
      SELECT 1 FROM google_ops WHERE owner_id=? AND state IN ('queued','claimed')
      AND (?=0 OR op_id NOT IN parked)
      AND (?=0 OR NOT (kind='connect_account' AND state='claimed' AND callback_hash IS NULL AND
        callback_used_at IS NULL AND COALESCE(json_extract(result_json,'$.state'),'')='awaiting_oauth'))
      AND ((? IS NOT NULL AND doc_id=?) OR (? IS NOT NULL AND account_id=? AND
        (file_id=? OR kind IN ('connect_account','disconnect_account')))
        OR (?=1 AND ? IS NOT NULL AND account_id=?)
        OR (?=1 AND kind='connect_account' AND account_id IS NULL)) LIMIT 1`
    return !!db.prepare(sql).get(owner, owner, +recovery, +(kind === 'connect_account'), doc, doc, account, account, file,
      +accountWrite, account, account, +accountWrite)
  }

  function claim(id, sha) {
    sweep()
    const result = db.transaction(() => {
      const op = lookup(id)
      if (!op) missing()
      if (op.state === 'expired') refuse(410, 'expired')
      requireInput(sha === op.sha256)
      if (op.state === 'claimed') return op.claim_id
      if (op.kind === 'connect_account' && db.prepare(`SELECT 1 FROM google_ops WHERE owner_id=? AND kind='connect_account'
        AND state='claimed' AND rowid < (SELECT rowid FROM google_ops WHERE op_id=?)`).get(op.owner_id, op.op_id)) conflict('busy')
      if (op.state !== 'queued') conflict('invalid_state')
      if (op.sha256 && (!op.payload_bytes || hash(op.payload_bytes) !== op.sha256)) refuse(400, 'bad_hash')
      const predecessor = op.after_op_id && lookup(op.after_op_id)
      if (predecessor && predecessor.state !== 'succeeded') conflict('dependency_pending')
      const args = parse(op.intent_json)
      const doc = op.doc_id && getDoc(db, op.owner_id, op.doc_id)
      const file = op.doc_id && (op.kind === 'stop' ? fileOf(db, op.owner_id, op.doc_id, op.file_id) :
        getFile(db, op.owner_id, op.doc_id))
      const account = op.account_id && getAccount(db, op.owner_id, op.account_id)
      const currentDeviceHash = deviceHash(db, op.owner_id, op.device_id)
      let code
      if (!currentDeviceHash || currentDeviceHash !== op.device_token_hash || isPanicLocked(db, op.owner_id)) code = 'failed'
      else if (op.doc_id && op.kind !== 'stop' && !doc) code = 'file_deleted'
      else if (op.doc_id && account?.state !== 'connected') code = 'sign_in_expired'
      else if (op.doc_version != null && !predecessor && doc?.version !== op.doc_version) code = 'changed_since'
      else if (creates(op.kind) && (op.kind === 'new_copy' ?
        !file || file.file_id !== args.previous_file_id || file.state === 'active' : !!file)) code = 'changed_since'
      else if (op.file_id && (!sameFile(op, file) || (op.kind === 'stop' ? file.state === 'stopped' : file.state !== 'active'))) code = 'changed_since'
      else if (predecessor && file?.sent_version !== op.doc_version) code = 'changed_since'
      else if (args.expected && !freshness(file, args.expected)) code = 'changed_since'
      else if (args.seen && !seen(file, args.seen.review_revision)) code = 'changed_since'
      else if (op.kind === 'agree' && (file.checked_body_sha256 !== args.expected_body_sha256 ||
          file.checked_structure_sha256 !== args.expected_structure_sha256)) code = 'changed_since'
      else if (op.kind === 'agree' && file.suggestions_pending) code = 'suggestions_pending'
      if (code) { finish(op, 'failed', code); return null }
      const claim = randomUUID()
      patch(id, { state: 'claimed', claim_id: claim, claimed_at: now() })
      return claim
    }).immediate()
    if (!result) conflict('changed_since')
    return { claim_id: result, state: 'claimed' }
  }

  function recordAccess(op, file, access) {
    const managed = new Set(access.managed_ids)
    const people = access.access.filter(g => managed.has(g.id) && g.type === 'user' && g.email)
      .map(g => ({ email: g.email, role: g.role }))
    const anyone = access.access.find(g => g.type === 'anyone' && !g.inherited)?.role ?? null
    const recorded = now()
    db.prepare(`UPDATE google_files SET people_json=?,anyone=?,managed_permission_ids_json=?,checked_access_json=?,
      access_recorded_at=?,access_op_order=?,
      checked_stamp_json=COALESCE(?,checked_stamp_json),checked_at=?,check_error=NULL,shown_revision=? WHERE id=?`)
      .run(encode(people), anyone, encode(access.managed_ids), encode(access.access), recorded, op.op_order, encode(access.stamp), recorded,
        !file.check_error && sameTags(parse(file.checked_stamp_json), access.stamp) ? file.shown_revision : null, file.id)
  }

  // Without a snapshot the last stamp stays and a fresh review is due.
  function publish(op, file, snapshot, deleted, checkedStamp = snapshot?.stamp ?? null) {
    db.prepare(`UPDATE google_files SET sent_version=?,sent_at=?,sent_title=?,sent_sha256=?,sent_markdown=?,
      baseline_json=?,checked_stamp_json=COALESCE(?,checked_stamp_json),checked_body_sha256=?,checked_structure_sha256=?,
      checked_at=?,check_error=NULL,shown_revision=NULL,review_revision=review_revision+? WHERE id=?`)
      .run(op.doc_version, now(), deleted ? null : op.title, snapshot?.body_sha256 ?? null,
        deleted ? null : op.source_markdown, deleted ? null : encode({ snapshot, source_markdown: op.source_markdown, range_map: null }),
        encode(checkedStamp), snapshot?.body_sha256 ?? null, snapshot?.structure_sha256 ?? null, now(), Number(!snapshot), file.id)
    if (!snapshot) db.prepare('DELETE FROM google_checks WHERE google_file_id=?').run(file.id)
    // Edit points were about the version sent before.
    db.prepare("UPDATE google_feedback SET missing_at=? WHERE google_file_id=? AND kind='edit' AND missing_at IS NULL")
      .run(now(), file.id)
    if (!deleted) db.prepare(`INSERT INTO google_publications
      (id,owner_id,doc_id,google_file_id,op_id,version,title,sent_at,source_markdown,sha256,recipient_label,updated_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), op.owner_id, op.doc_id, file.id, op.op_id,
      op.doc_version, op.title, now(), op.source_markdown, snapshot?.body_sha256 ?? hash(op.source_markdown), recipient(file), op.updated_by)
  }

  function apply(op, r) {
    const data = r.data
    const args = parse(op.intent_json)
    if (r.error?.code === 'sign_in_expired' && op.account_id) db.prepare(
      "UPDATE google_accounts SET state='needs_sign_in',updated_at=? WHERE owner_id=? AND account_id=? AND state='connected'")
      .run(now(), op.owner_id, op.account_id)
    if (!data) return op.file_id
    if (data.account) {
      const a = data.account
      const old = getAccount(db, op.owner_id, a.id)
      requireInput((op.account_id === null || op.account_id === a.id) &&
        (op.kind !== 'connect_account' || args.app_id === a.app_id) &&
        (!old || old.app_id === a.app_id))
      if (op.kind === 'connect_account' && op.account_id && db.prepare(`SELECT 1 FROM google_ops
        WHERE owner_id=? AND account_id=? AND kind='disconnect_account' AND rowid>
          (SELECT rowid FROM google_ops WHERE op_id=?) AND state IN ('claimed','succeeded')`)
        .get(op.owner_id, op.account_id, op.op_id)) return null
      db.prepare(`INSERT INTO google_accounts(owner_id,account_id,email,company,state,app_id,updated_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(owner_id,account_id) DO UPDATE SET email=excluded.email,company=excluded.company,
        state=excluded.state,updated_at=excluded.updated_at`)
        .run(op.owner_id, a.id, a.email, a.company, a.state, a.app_id, now())
      return null
    }
    const current = getFile(db, op.owner_id, op.doc_id)
    let file = ['stop', 'agree', 'send_version'].includes(op.kind) ? fileOf(db, op.owner_id, op.doc_id, op.file_id) : current
    const deleted = !hasDoc(db, op.owner_id, op.doc_id)
    if (creates(op.kind)) {
      if (!data.snapshot) return op.file_id
      if (db.prepare('SELECT 1 FROM google_files WHERE account_id=? AND file_id=?').get(op.account_id, data.file_id)) conflict('invalid_state')
      const id = randomUUID()
      file = db.prepare(`INSERT INTO google_files(id,owner_id,doc_id,account_id,file_id,link,format,people_json,
        managed_permission_ids_json,sent_version,sent_at,checked_access_json,state,created_at)
        VALUES(?,?,?,?,?,?,'doc','[]','[]',?,?,'[]','active',?) RETURNING *`)
        .get(id, op.owner_id, op.doc_id, op.account_id, data.file_id, data.link, op.doc_version, now(), now())
      db.prepare(`INSERT INTO google_doc_state(owner_id,doc_id,current_file_id,deleted_at) VALUES(?,?,?,?)
        ON CONFLICT(owner_id,doc_id) DO UPDATE SET current_file_id=excluded.current_file_id,new_round_at=NULL`)
        .run(op.owner_id, op.doc_id, id, deleted ? now() : null)
      recordAccess(op, file, data.access)
      publish(op, getFile(db, op.owner_id, op.doc_id), data.snapshot, deleted, data.access.stamp)
      for (const ask of db.prepare("SELECT * FROM google_asks WHERE owner_id=? AND doc_id=? AND state='open'").all(op.owner_id, op.doc_id)) {
        const matches = !deleted && (!ask.account_id || ask.account_id === op.account_id) &&
          data.access.access.some(grant => data.access.managed_ids.includes(grant.id) && grant.email?.toLowerCase() === ask.email)
        db.prepare('UPDATE google_asks SET state=?,closed_at=? WHERE id=?').run(matches ? 'shared' : 'cancelled', now(), ask.id)
        db.prepare("UPDATE items SET state='closed',awaiting=NULL,resolution=?,closed_at=?,updated_at=? WHERE id=? AND user_id=?")
          .run(matches ? 'decided' : 'cancelled', now(), now(), ask.item_id, ask.owner_id)
      }
      return data.file_id
    }
    if (!sameFile(op, file) || file.state === 'stopped' && !['agree', 'send_version'].includes(op.kind)) return op.file_id
    // Older databases may have already cleared the result that recorded the access.
    const newerAccess = file.state === 'stopped' || file.access_op_order >= op.op_order ||
      file.access_op_order === 0 && file.access_recorded_at > op.claimed_at && parse(op.result_json)?.state === 'reconciling'
    if (op.kind === 'set_access' && !newerAccess) recordAccess(op, file, data)
    if (op.kind === 'send_version' && data.published && (data.snapshot || r.error?.code === 'changed_since')) {
      publish(op, file, data.snapshot, deleted, newerAccess ? null : data.snapshot?.stamp)
      db.prepare("UPDATE google_review_drafts SET state='sent' WHERE google_file_id=? AND state='ready' AND prepared_version=?")
        .run(file.id, op.doc_version)
    }
    if (op.kind === 'reply' && data.posted) {
      db.prepare("UPDATE google_reply_drafts SET state='sent',sent_google_id=?,updated_at=? WHERE id=? AND google_file_id=?")
        .run(data.posted.google_id, now(), data.posted.id, file.id)
      if (data.posted.thread_id) db.prepare(`UPDATE google_feedback SET state='answered',answered_at=?
        WHERE google_file_id=? AND kind='comment' AND google_id=?`).run(now(), file.id, data.posted.thread_id)
      if (!newerAccess) db.prepare('UPDATE google_files SET checked_stamp_json=?,checked_at=?,shown_revision=NULL WHERE id=?')
        .run(encode(data.stamp), now(), file.id)
    }
    if (op.kind === 'agree') {
      if (data.access && !newerAccess) recordAccess(op, file, data.access)
      if (data.pdf) {
        const { base64, sha256, bytes, revision_id: revision } = data.pdf
        requireInput(data.access.stamp.revision_id === revision)
        const pdf = Buffer.from(base64, 'base64')
        requireInput(pdf.length === bytes && pdf.toString('base64') === base64 && hash(pdf) === sha256 &&
          pdf.subarray(0, 5).toString() === '%PDF-')
        if (deleted) { data.pdf = null; return op.file_id }
        const invited = args.expected_access.filter(g => args.managed_ids.includes(g.id) && g.type === 'user' && g.email)
        db.prepare(`INSERT INTO google_agreed_pdfs(google_file_id,owner_id,doc_id,version,content_revision,sha256,
          byte_count,pdf_bytes,saved_at,recipient_label) VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(file.id, op.owner_id, op.doc_id, op.doc_version, revision, sha256, bytes, pdf, now(),
            recipient({ people_json: encode(invited) }))
        db.prepare("UPDATE google_files SET state=CASE state WHEN 'stopped' THEN state ELSE 'agreed' END,agreed_at=? WHERE id=?").run(now(), file.id)
        data.pdf = { sha256, bytes, revision_id: revision }
      }
    }
    if (op.kind === 'stop' && data.access && !newerAccess) {
      recordAccess(op, file, data.access)
      if (r.state === 'succeeded') {
        db.prepare("UPDATE google_files SET state='stopped',stopped_at=? WHERE id=?").run(now(), file.id)
        db.prepare("UPDATE google_reply_drafts SET state='discarded',text='' WHERE google_file_id=? AND state='draft'").run(file.id)
        db.prepare("UPDATE google_review_drafts SET state='cancelled' WHERE google_file_id=? AND state IN ('ready','requested')").run(file.id)
        // A deleted draft keeps its recovery card while any file has access.
        if (deleted ? !olderFiles(db, op.owner_id, op.doc_id).length && (current?.id === file.id || current?.state === 'stopped') :
          current?.id === file.id) db.prepare(`UPDATE items SET state='closed',awaiting=NULL,resolution='cancelled',closed_at=?,updated_at=?
          WHERE id=(SELECT feedback_item_id FROM google_doc_state WHERE owner_id=? AND doc_id=?) AND state='open'`)
          .run(now(), now(), op.owner_id, op.doc_id)
      }
    }
    return op.file_id
  }

  function getResult(op) {
    const r = parse(op.result_json)
    if (r?.data?.pdf) {
      const pdf = db.prepare(`SELECT p.pdf_bytes FROM google_agreed_pdfs p JOIN google_files f ON f.id=p.google_file_id
        WHERE p.owner_id=? AND p.doc_id=? AND f.account_id=? AND f.file_id=?`).pluck().get(op.owner_id, op.doc_id, op.account_id, op.file_id)
      if (!pdf) missing()
      r.data.pdf.base64 = pdf.toString('base64')
    }
    return r
  }

  const result = db.transaction((id, r) => {
    const op = lookup(id)
    if (!op) missing()
    if (!op.claim_id || op.claim_id !== r?.claim_id || op.resolved_by) conflict('invalid_state')
    validateResult(op, r, now())
    const fingerprint = digest(r)
    if (op.result_hash === fingerprint) return null
    if (op.state !== 'claimed') conflict('invalid_state')
    if (op.kind === 'connect_account' && !op.callback_used_at &&
        (op.callback_hash == null ? r.state !== 'failed' : r.data?.account)) conflict('invalid_state')
    if (r.state === 'awaiting_oauth' || r.state === 'reconciling') {
      if (r.state === 'awaiting_oauth' && op.result_json) conflict('invalid_state')
      patch(id, { result_hash: fingerprint, result_json: encode(r), error_json: encode(r.error) })
      return null
    }
    const file_id = apply(op, r)
    const deleted = op.doc_id && !hasDoc(db, op.owner_id, op.doc_id)
    patch(id, { file_id, state: r.state, finished_at: now(), result_hash: fingerprint,
      result_json: deleted ? null : encode(r), error_json: encode(r.error), payload_bytes: null,
      source_markdown: null, callback_hash: null, device_token_hash: null })
    if (r.state !== 'succeeded') { successors(id); return null }
    return db.prepare("SELECT op_id FROM google_ops WHERE after_op_id=? AND state='queued'").pluck().get(id)
  }).immediate

  const resolve = db.transaction((owner, id, request, outcome) => {
    const op = lookup(id)
    if (!op || op.owner_id !== owner) missing()
    const old = resolution(owner, request)
    if (byRequest(owner, request) || old && (old.op_id !== id || old.outcome !== outcome)) conflict('request_id_reused')
    if (old) return op
    requireInput(creates(op.kind) ? outcome === 'start_again' : ['went_through', 'did_not'].includes(outcome))
    if (op.state !== 'claimed' || parse(op.result_json)?.state !== 'reconciling') conflict('invalid_state')
    const state = outcome === 'went_through' ? 'partial' : 'failed'
    finish(op, state, 'outcome_unknown')
    patch(id, { resolved_by: 'owner', result_hash: null, result_json: encode({
      op_id: id, claim_id: op.claim_id, state, data: null, error: error('outcome_unknown'),
    }) })
    db.prepare('INSERT INTO google_resolutions VALUES(?,?,?,?)').run(owner, request, id, outcome)
    if (op.doc_id) db.prepare('UPDATE google_files SET shown_revision=NULL WHERE owner_id=? AND doc_id=?').run(owner, op.doc_id)
    return lookup(id)
  }).immediate

  return { lookup, sweep, chain, byRequest, resolution, insert, busy, claim, result, getResult, resolve, finish, patch, parkCallback, supersedeConnect }
}
