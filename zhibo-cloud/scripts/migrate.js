import pg from 'pg'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// Run as a separate one-off process. The web service never needs admin credentials.
if (!process.env.MIGRATION_DATABASE_URL) throw new Error('MIGRATION_DATABASE_URL is required')
const password = process.env.APP_DB_PASSWORD
if (!password || !/^[a-f0-9]{64}$/.test(password)) throw new Error('APP_DB_PASSWORD must be 32 random bytes encoded as 64 hex characters')
const directory = fileURLToPath(new URL('../migrations/', import.meta.url))
const admin = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
try {
  await admin.connect(); await admin.query('BEGIN')
  await admin.query("SELECT pg_advisory_xact_lock(hashtext('miaofei-schema'))")
  const present = (await admin.query("SELECT to_regclass('public.schema_migrations') AS name")).rows[0].name
  const versions = new Set(present ? (await admin.query('SELECT version FROM schema_migrations')).rows.map(row => row.version) : [])
  for (const file of (await readdir(directory)).filter(name => /^\d+_[a-z_]+\.sql$/.test(name)).sort()) {
    if (versions.has(file.slice(0, -4))) continue
    await admin.query(await readFile(join(directory, file), 'utf8'))
    console.log(`Applied ${file}`)
  }
  const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname='livecast_runtime'")).rows.length
  // Password is hex-validated above, never accepted as arbitrary SQL.
  if (!exists) await admin.query(`CREATE ROLE livecast_runtime LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
  else await admin.query(`ALTER ROLE livecast_runtime LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
  await admin.query('GRANT livecast_app TO livecast_runtime')
  await admin.query('COMMIT')
  console.log('Schema ready. Run the web process with the restricted livecast_runtime login.')
} catch (error) { await admin.query('ROLLBACK').catch(() => {}); throw new Error(`Migration failed (${error.code || 'configuration'}). Review database access and schema; no credentials were printed.`) }
finally { await admin.end() }
