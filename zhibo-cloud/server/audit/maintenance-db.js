import pg from 'pg'
import { isUuid } from './policy.js'

/** Separate non-owner login with membership ONLY in livecast_audit_maintenance. */
export async function createAuditMaintenanceDatabase({ databaseUrl } = {}) {
  if (!databaseUrl) return null
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5000 })
  try {
    const { rows } = await pool.query(`SELECT r.rolsuper,r.rolbypassrls,r.rolcreaterole,
      EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE c.relowner=r.oid AND n.nspname='public' AND c.relkind IN ('r','p')) AS owns_tables
      FROM pg_roles r WHERE r.rolname=current_user OR r.rolname='livecast_audit_maintenance'`)
    if (rows.length !== 2 || rows.some(row => row.rolsuper || row.rolbypassrls || row.rolcreaterole || row.owns_tables)) throw new Error()
    const privileges = (await pool.query(`SELECT
      pg_has_role(current_user,'livecast_audit_maintenance','MEMBER') AS maintenance,
      pg_has_role(current_user,'livecast_app','MEMBER') AS app,
      pg_has_role('livecast_app','livecast_audit_maintenance','MEMBER') AS app_maintenance`)).rows[0]
    if (!privileges.maintenance || privileges.app || privileges.app_maintenance) throw new Error()
  } catch {
    await pool.end()
    throw new Error('Audit maintenance requires a separate restricted non-owner database login')
  }
  return {
    async withTenant(tenantId, fn) {
      if (!isUuid(tenantId)) throw new TypeError('Invalid audit tenant')
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL ROLE livecast_audit_maintenance')
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId])
        const result = await fn({ query: (sql, values = []) => client.query(sql, values) })
        await client.query('COMMIT')
        return result
      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error }
      finally { client.release() }
    },
    close: () => pool.end(),
  }
}

/** Explicit opt-in for the same serialized local PGlite database; never production. */
export function createDevelopmentAuditMaintenance(database, { allowDevelopmentMaintenance = false, production = process.env.NODE_ENV === 'production' } = {}) {
  if (production || !allowDevelopmentMaintenance || database?.mode !== 'pglite') throw new Error('Development audit maintenance requires explicit local PGlite opt-in')
  return {
    withTenant: (tenantId, fn) => database.withTenant(tenantId, async tx => {
      await tx.query('SET LOCAL ROLE livecast_audit_maintenance')
      return fn(tx)
    }),
  }
}
