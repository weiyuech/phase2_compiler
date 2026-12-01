import { acquireRobotLease } from './runtime/robot-lease.js'
import { loadRobotInventory, parseRobotSentenceInsertTrialScope } from './runtime/robot-gateway.js'
import { mkdir, access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { createDatabase } from './db.js'
import { buildApp } from './app.js'
import { loadVault } from './secrets.js'
import { createExtensions } from './extensions.js'
import { loadManagedServices } from './managed-services.js'
import { createAuditRuntime } from './audit/runtime.js'
import { unifyRoomConfigurations } from './unify-room-configurations.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const production = process.env.NODE_ENV === 'production'
const port = Number(process.env.PORT || 4173)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT')
const host = process.env.HOST || '127.0.0.1'
if (!production && !['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('Development data must be served on loopback only')
const origin = process.env.APP_ORIGIN || (production ? '' : `http://127.0.0.1:${port}`)
if (!origin) throw new Error('Production requires APP_ORIGIN=https://your-domain')
const localDir = resolve(process.env.LOCAL_DATA_DIR || join(root, '.local'))
if (!production) await mkdir(localDir, { recursive: true, mode: 0o700 })
const vault = await loadVault({ encodedKey: process.env.CREDENTIALS_KEY, dataDir: localDir, production })
const managedServices = await loadManagedServices(process.env.PLATFORM_SERVICES_FILE)
const robotInventory = await loadRobotInventory(process.env.ROBOT_DEVICES_FILE)
const robotSentenceInsertTrialScope = parseRobotSentenceInsertTrialScope(process.env.ROBOT_SENTENCE_INSERT_TRIAL_SCOPE)
const robotTlsProxyAddresses = process.env.ROBOT_TLS_PROXY_ADDRESSES?.split(',').map(value => value.trim()).filter(Boolean) || []
const webRoot = join(root, 'dist')
try { await access(join(webRoot, 'index.html')) }
catch { throw new Error('Website is not built. Run npm run build in livecast-cloud first.') }
const database = await createDatabase({ databaseUrl: process.env.DATABASE_URL,
  migrationDatabaseUrl: process.env.MIGRATION_DATABASE_URL, dataDir: join(localDir, 'database'), production })
let app, auditRuntime, robotLease
try {
  await database.migrate()
  if (database.mode === 'postgres') robotLease = await acquireRobotLease(process.env.DATABASE_URL, async () => {
    // Device sessions, webpage leases and temporary media share a single dispatch owner.
    process.exitCode = 1
    await app?.close()
    await auditRuntime?.close()
    await database.close()
    await robotLease?.close()
  })
  await unifyRoomConfigurations({ database, vault, managedServices })
  auditRuntime = await createAuditRuntime({ database, production, localDir })
  app = await buildApp({ database, origin, production, webRoot, billingEnabled: true,
    auditStore: auditRuntime.store,
    trustedProxy: process.env.TRUSTED_PROXY?.trim() ? process.env.TRUSTED_PROXY.split(',').map(value => value.trim()).filter(Boolean) : false,
    extensionRoutes: createExtensions({ vault, origin, managedServices, robotInventory, robotTlsProxyAddresses, production,
      vendorRobotStateUrl: process.env.VENDOR_ROBOT_STATE_URL,
      vendorPlaybackSocket: process.env.VENDOR_ROBOT_PLAYBACK_SOCKET,
      robotSentenceInsertEnabled: process.env.ROBOT_SENTENCE_INSERT_ENABLED === 'true',
      robotSentenceInsertTrialScope,
      barrageEnabled: process.env.ROBOT_BARRAGE_ENABLED === '1', robotVerifyOwnership: robotLease ? () => robotLease.assertOwned() : undefined }) })
  await app.listen({ port, host })
  auditRuntime.start()
  console.log(`Miaofei Livecast: ${origin} (${production ? 'production' : 'local development'}, ${database.mode})`)
  console.log('Authenticated robot gateway configured at /ws/livecast for installed and issued devices.')
} catch (error) { await app?.close(); await auditRuntime?.close(); await database.close(); await robotLease?.close(); throw error }
let closing = false
async function close() {
  if (closing) return
  closing = true
  const timeout = setTimeout(() => process.exit(1), 10000); timeout.unref()
  await app.close(); await auditRuntime.close(); await database.close(); await robotLease?.close(); clearTimeout(timeout)
}
process.once('SIGTERM', close)
process.once('SIGINT', close)
