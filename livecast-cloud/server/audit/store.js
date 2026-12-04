import { randomUUID } from 'node:crypto'
import { AUDIT_CATEGORIES, AuditArchiveError, AuditCapacityError, auditEvent, auditPolicy, isUuid, validateScope } from './policy.js'

const columns = `id,tenant_id,category,event_type,actor_user_id,target_id,revision,outcome,reason_code,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at`
async function lockScope(tx, tenantId, category) {
  await tx.query('INSERT INTO security_audit_locks(tenant_id,category) VALUES($1,$2) ON CONFLICT DO NOTHING', [tenantId, category])
  await tx.query('SELECT tenant_id FROM security_audit_locks WHERE tenant_id=$1 AND category=$2 FOR UPDATE', [tenantId, category])
}

/**
 * policyFor is trusted server configuration, never request data.
 * authorizeRead must explicitly authorize this principal for this tenant.
 * Platform administrators use that same callback and ordinary tenant RLS.
 */
export function createAuditStore({ database, archive = null, maintenance = null, policyFor = () => ({}), authorizeRead } = {}) {
  if (typeof database?.withTenant !== 'function' || typeof policyFor !== 'function') throw new TypeError('Audit store requires a tenant database and policy resolver')
  const policy = (tenantId, category) => auditPolicy(policyFor(tenantId, category))
  async function allowed(principal, tenantId) {
    if (!isUuid(tenantId)) throw new TypeError('Invalid audit tenant')
    if (typeof authorizeRead !== 'function' || await authorizeRead({ principal, tenantId }) !== true) {
      const error = new Error('Audit read access denied'); error.code = 'AUDIT_ACCESS_DENIED'; throw error
    }
  }
  async function maintainCategory(tenantId, category, { reserve = 0 } = {}) {
    validateScope(tenantId, category)
    tenantId = tenantId.toLowerCase()
    const limits = policy(tenantId, category)
    if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > limits.maxOnlineEvents) throw new TypeError('Invalid audit capacity reservation')
    if (!archive || !maintenance) throw new AuditArchiveError()
    // Each transaction writes ONE verified archive before deleting its exact rows.
    // Small transactions bound locks, disk writes and memory even after downtime.
    return maintenance.withTenant(tenantId, async tx => {
      await lockScope(tx, tenantId, category)
      const counts = (await tx.query(`SELECT count(*)::integer AS total,
        count(*) FILTER (WHERE created_at < CURRENT_TIMESTAMP - ($3 * INTERVAL '1 day'))::integer AS expired
        FROM security_audit_events WHERE tenant_id=$1 AND category=$2`, [tenantId, category, limits.maxAgeDays])).rows[0]
      const remove = Math.min(limits.batchSize, Math.max(counts.expired, counts.total - (limits.maxOnlineEvents - reserve), 0))
      if (!remove) return { archived: 0, remaining: counts.total, archiveId: null }
      const rows = (await tx.query(`SELECT ${columns} FROM security_audit_events
        WHERE tenant_id=$1 AND category=$2 ORDER BY created_at,id LIMIT $3`, [tenantId, category, remove])).rows
      if (rows.length !== remove) throw new AuditArchiveError()
      const receipt = await archive.write(tenantId, category, rows, limits)
      if (receipt?.count !== rows.length || typeof receipt.archiveId !== 'string') throw new AuditArchiveError()
      const archivedRows = await archive.read(tenantId, category, receipt.archiveId)
      if (JSON.stringify(archivedRows) !== JSON.stringify(rows)) throw new AuditArchiveError()
      const deleted = await tx.query(`DELETE FROM security_audit_events
        WHERE tenant_id=$1 AND category=$2 AND id=ANY($3::uuid[]) RETURNING id`, [tenantId, category, rows.map(row => row.id)])
      if (deleted.rows.length !== rows.length) throw new AuditArchiveError()
      return { archived: rows.length, remaining: counts.total - rows.length, archiveId: receipt.archiveId }
    })
  }
  async function writeEvent(tx, event, limits) {
    await lockScope(tx, event.tenantId, event.category)
    const total = (await tx.query('SELECT count(*)::integer AS total FROM security_audit_events WHERE tenant_id=$1 AND category=$2', [event.tenantId, event.category])).rows[0].total
    if (total >= limits.maxOnlineEvents) throw new AuditCapacityError()
    return (await tx.query(`INSERT INTO security_audit_events
      (id,tenant_id,category,event_type,actor_user_id,target_id,revision,outcome,reason_code)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${columns}`,
    [randomUUID(), event.tenantId, event.category, event.eventType, event.actorUserId, event.targetId, event.revision, event.outcome, event.reasonCode])).rows[0]
  }
  return {
    async record(input) {
      // No free text, arbitrary metadata, IP, email, credentials, prompts,
      // barrage content or audio can enter this event schema.
      const event = auditEvent(input), limits = policy(event.tenantId, event.category)
      const id = randomUUID()
      for (let attempt = 0; attempt < 3; attempt++) {
        const inserted = await database.withTenant(event.tenantId, async tx => {
          try { return await writeEvent(tx, event, limits) }
          catch (error) { if (error.code === 'AUDIT_CAPACITY') return null; throw error }
        })
        if (inserted) return inserted
        if (attempt === 2) break
        // Never hold the runtime lock while acquiring the maintenance lock.
        // Reserve a batch of headroom, so a busy category does not create a file
        // for every new event. Concurrent arrivals still recheck the hard cap.
        try {
          await maintainCategory(event.tenantId, event.category, { reserve: Math.min(limits.batchSize, limits.maxOnlineEvents) })
        } catch { throw new AuditCapacityError() }
      }
      throw new AuditCapacityError()
    },
    /** Make room before a separate business transaction. The final insert must
     * still use recordWithinTenant so capacity and the mutation commit atomically.
     */
    async prepare({ tenantId, eventType, reserve = 1 }) {
      const event = auditEvent({ tenantId, eventType, outcome: 'success' })
      const limits = policy(event.tenantId, event.category)
      if (!Number.isSafeInteger(reserve) || reserve < 1 || reserve > limits.maxOnlineEvents) throw new AuditCapacityError()
      const total = (await database.withTenant(event.tenantId, tx => tx.query(
        'SELECT count(*)::integer AS total FROM security_audit_events WHERE tenant_id=$1 AND category=$2', [event.tenantId, event.category]))).rows[0].total
      let remaining = total
      while (remaining + reserve > limits.maxOnlineEvents) {
        const result = await maintainCategory(event.tenantId, event.category, { reserve })
        remaining = result.remaining
      }
      return true
    },
    /** Append inside the same tenant-scoped PostgreSQL transaction as a
     * protected mutation. Call prepare() first so full categories can archive.
     */
    recordWithinTenant(tx, input) {
      const event = auditEvent(input)
      return writeEvent(tx, event, policy(event.tenantId, event.category))
    },
    maintainCategory,
    async maintainTenant(tenantId) {
      if (!isUuid(tenantId)) throw new TypeError('Invalid audit tenant')
      const results = []
      for (const category of AUDIT_CATEGORIES) results.push({ category, ...await maintainCategory(tenantId, category) })
      return results
    },
    async read({ principal, tenantId, category, limit = 100, before = null }) {
      validateScope(tenantId, category)
      tenantId = tenantId.toLowerCase()
      await allowed(principal, tenantId)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new TypeError('Invalid audit page size')
      if (before && (!isUuid(before.id) || typeof before.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(before.createdAt) || !Number.isFinite(Date.parse(before.createdAt)))) throw new TypeError('Invalid audit cursor')
      return database.withTenant(tenantId, async tx => (await tx.query(`SELECT ${columns} FROM security_audit_events
        WHERE tenant_id=$1 AND category=$2
          AND ($3::timestamptz IS NULL OR (created_at,id)<($3::timestamptz,$4::uuid))
        ORDER BY created_at DESC,id DESC LIMIT $5`, [tenantId, category, before?.createdAt || null, before?.id || null, limit])).rows)
    },
    async readArchive({ principal, tenantId, category, archiveId }) {
      validateScope(tenantId, category)
      tenantId = tenantId.toLowerCase()
      await allowed(principal, tenantId)
      if (!archive) throw new AuditArchiveError()
      return archive.read(tenantId, category, archiveId)
    },
    async listArchives({ principal, tenantId, category }) {
      validateScope(tenantId, category)
      tenantId = tenantId.toLowerCase()
      await allowed(principal, tenantId)
      if (typeof archive?.list !== 'function') return []
      return archive.list(tenantId, category)
    },
  }
}
