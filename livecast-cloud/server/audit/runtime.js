import { createAuditArchive } from './archive.js'
import { createAuditMaintenanceDatabase, createDevelopmentAuditMaintenance } from './maintenance-db.js'
import { createAuditStore } from './store.js'
import { authorizeAuditRead } from './integration.js'

const enabled = (env, name) => {
  if (env[name] !== undefined && !['', '0', '1'].includes(env[name])) throw new Error(`${name} must be 0 or 1`)
  return env[name] === '1'
}

export function auditRuntimeOptions({ env = process.env, production, databaseMode }) {
  const pruning = enabled(env, 'AUDIT_MAINTENANCE_ENABLED')
  const localMaintenance = enabled(env, 'AUDIT_ALLOW_DEVELOPMENT_MAINTENANCE')
  const intervalMs = Number(env.AUDIT_MAINTENANCE_INTERVAL_MS || 60000)
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 || intervalMs > 86400000) throw new Error('Invalid AUDIT_MAINTENANCE_INTERVAL_MS')
  if (production && localMaintenance) throw new Error('Development audit maintenance is prohibited in production')
  if (pruning) {
    if (!env.AUDIT_ARCHIVE_DIR) throw new Error('Audit maintenance requires AUDIT_ARCHIVE_DIR')
    if (production || databaseMode !== 'pglite') {
      if (!env.AUDIT_MAINTENANCE_DATABASE_URL
        || [env.DATABASE_URL, env.MIGRATION_DATABASE_URL].includes(env.AUDIT_MAINTENANCE_DATABASE_URL)) {
        throw new Error('Audit maintenance requires a separate AUDIT_MAINTENANCE_DATABASE_URL')
      }
    } else if (!localMaintenance) throw new Error('Local audit pruning requires AUDIT_ALLOW_DEVELOPMENT_MAINTENANCE=1')
  }
  return { pruning, localMaintenance, intervalMs }
}

/** Bounded, non-overlapping maintenance using trusted database tenant inventory. */
export async function createAuditRuntime({ database, production = false, localDir, env = process.env,
  onMaintenanceFailure = () => console.error('Security audit maintenance failed; online records retained.') } = {}) {
  const options = auditRuntimeOptions({ env, production, databaseMode: database.mode })
  const archive = await createAuditArchive({ directory: env.AUDIT_ARCHIVE_DIR || '', encodedKey: env.CREDENTIALS_KEY,
    developmentDataDir: localDir, production })
  let maintenance = null
  if (options.pruning) maintenance = database.mode === 'pglite'
    ? createDevelopmentAuditMaintenance(database, { allowDevelopmentMaintenance: options.localMaintenance, production })
    : await createAuditMaintenanceDatabase({ databaseUrl: env.AUDIT_MAINTENANCE_DATABASE_URL })
  const store = createAuditStore({ database, archive, maintenance, authorizeRead: authorizeAuditRead(database) })
  let cursor = null, timer = null, active = null, stopped = false
  async function runBatch() {
    const { rows } = await database.query('SELECT id FROM tenants WHERE ($1::uuid IS NULL OR id>$1::uuid) ORDER BY id LIMIT 25', [cursor])
    for (const row of rows) {
      if (stopped) break
      try { await store.maintainTenant(row.id) }
      catch { onMaintenanceFailure() }
      cursor = row.id
    }
    if (rows.length < 25) cursor = null
  }
  function tick() {
    if (active || stopped) return
    active = runBatch().catch(() => onMaintenanceFailure()).finally(() => { active = null })
  }
  return {
    store,
    start() {
      if (!options.pruning || timer || stopped) return
      timer = setInterval(tick, options.intervalMs)
      timer.unref()
      tick()
    },
    async close() {
      stopped = true
      clearInterval(timer)
      if (active) await active
      await maintenance?.close?.()
      archive?.destroy()
    },
  }
}
