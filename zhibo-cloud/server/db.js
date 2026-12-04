import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'

const migrationDirectory = fileURLToPath(new URL('../migrations/', import.meta.url))
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const normalize = result => ({ ...result,
  rowCount: result.rowCount ?? (result.fields?.length ? result.rows.length : result.affectedRows ?? 0) })

/** PGlite is an explicit development store. A configured PostgreSQL failure never falls back. */
export async function createDatabase({ databaseUrl, dataDir, migrationDatabaseUrl, production = false } = {}) {
  if (production && !databaseUrl) throw new Error('Production requires DATABASE_URL with a restricted PostgreSQL login')
  let local, pool
  if (databaseUrl) pool = new pg.Pool({ connectionString: databaseUrl, max: 8, connectionTimeoutMillis: 5000 })
  else local = await PGlite.create(dataDir || 'memory://')
  let serial = Promise.resolve()
  const serialize = operation => {
    const pending = serial.then(operation)
    serial = pending.catch(() => {})
    return pending
  }
  const transaction = async (tenantId, fn) => {
    if (tenantId !== null && !uuid.test(tenantId)) throw new TypeError('Invalid tenant ID')
    const run = async tx => {
      await tx.query('SET LOCAL ROLE livecast_app')
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId || ''])
      return fn({ query: async (sql, params = []) => normalize(await tx.query(sql, params)) })
    }
    if (local) return serialize(() => local.transaction(run))
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await run(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }
  const migrateWith = async connection => {
    const exists = await connection.query("SELECT to_regclass('public.schema_migrations') AS name")
    const applied = new Set(exists.rows[0].name ? (await connection.query('SELECT version FROM schema_migrations')).rows.map(row => row.version) : [])
    const files = (await readdir(migrationDirectory)).filter(file => /^\d+_[a-z_]+\.sql$/.test(file)).sort()
    for (const file of files) {
      if (applied.has(file.slice(0, -4))) continue
      const sql = await readFile(join(migrationDirectory, file), 'utf8')
      if (connection.exec) await connection.exec(sql)
      else await connection.query(sql)
    }
  }
  return {
    mode: local ? 'pglite' : 'postgres',
    query: (sql, params = []) => transaction(null, tx => tx.query(sql, params)),
    transaction: fn => transaction(null, fn),
    withTenant: (tenantId, fn) => transaction(tenantId, fn),
    async migrate() {
      if (local) return serialize(() => local.transaction(migrateWith))
      if (migrationDatabaseUrl) {
        const admin = new pg.Client({ connectionString: migrationDatabaseUrl, connectionTimeoutMillis: 5000 })
        try {
          await admin.connect()
          await admin.query('BEGIN')
          await migrateWith(admin)
          await admin.query('COMMIT')
        } catch (error) { await admin.query('ROLLBACK').catch(() => {}); throw error }
        finally { await admin.end() }
      }
      // The serving connection is never allowed to use a superuser, BYPASSRLS,
      // or a table-owning identity, even if migration credentials were supplied.
      const result = await pool.query(`SELECT r.rolsuper, r.rolbypassrls, r.rolcreaterole,
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE c.relowner=r.oid AND n.nspname='public' AND c.relkind IN ('r','p')) AS owns_tables
        FROM pg_roles r WHERE r.rolname=current_user OR r.rolname='livecast_app'`)
      if (!result.rows.length || result.rows.some(role => role.rolsuper || role.rolbypassrls || role.rolcreaterole || role.owns_tables)) {
        throw new Error('DATABASE_URL must use a non-owner role without SUPERUSER or BYPASSRLS; migrate with a separate admin connection')
      }
      const applied = await pool.query("SELECT to_regclass('public.rooms') AS name")
      if (!applied.rows[0].name) throw new Error('Database is not migrated; provide a separate MIGRATION_DATABASE_URL')
      const versions = await transaction(null, tx => tx.query('SELECT version FROM schema_migrations'))
      const expected = (await readdir(migrationDirectory)).filter(file => /^\d+_[a-z_]+\.sql$/.test(file)).map(file => file.slice(0, -4))
      if (expected.some(version => !versions.rows.some(row => row.version === version))) {
        throw new Error('Database migrations are incomplete; run migrations with separate admin credentials')
      }
      await transaction(null, tx => tx.query('SELECT id FROM rooms LIMIT 1'))
    },
    async close() { await serial; if (local) await local.close(); else await pool.end() },
  }
}
