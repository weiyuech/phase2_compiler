import pg from 'pg'
import { PGlite } from '@electric-sql/pglite'
import { randomUUID } from 'node:crypto'
import { access, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REQUIRED_MIGRATION = '004_set_settings'
const HELP = `Usage: node scripts/platform-admin.js grant|revoke --user-id UUID
       node scripts/platform-admin.js grant|revoke --email EMAIL

Use the existing staff account's user ID. --email remains an alternate login identifier.

Required operator environment:
  PLATFORM_ADMIN_OPERATOR       Staff identity or operational ticket for the audit log
  MIGRATION_DATABASE_URL        Dedicated privileged PostgreSQL connection
  OR PLATFORM_ADMIN_LOCAL_DB    Absolute path to an existing, stopped development PGlite database

Production accepts MIGRATION_DATABASE_URL only. DATABASE_URL is never used.
Stop the local website before opening its PGlite database with this command.
This command changes an existing account's platform role; it never creates accounts or passwords.`

class OperatorError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

export function parseArguments(argv) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: true }
  if (argv.length !== 3 || !['grant', 'revoke'].includes(argv[0]) || !['--user-id', '--email'].includes(argv[1])
    || typeof argv[2] !== 'string') {
    throw new OperatorError('INVALID_ARGUMENTS', 'Expected grant|revoke with exactly one of --user-id UUID or --email EMAIL. Use --help for operator setup.')
  }
  if (argv[1] === '--user-id') {
    const userId = argv[2].trim().toLowerCase()
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(userId)) {
      throw new OperatorError('INVALID_USER_ID', 'Provide the UUID of an existing staff account.')
    }
    return { action: argv[0], userId }
  }
  const email = argv[2].trim().toLowerCase()
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || /[\x00-\x1f\x7f]/.test(email)) {
    throw new OperatorError('INVALID_EMAIL', 'Provide the email of an existing account.')
  }
  return { action: argv[0], email }
}

export function operatorConfiguration(env) {
  const actor = env.PLATFORM_ADMIN_OPERATOR?.trim()
  if (!actor || actor.length > 160 || /[\x00-\x1f\x7f]/.test(actor)) {
    throw new OperatorError('OPERATOR_REQUIRED', 'Set PLATFORM_ADMIN_OPERATOR to a staff identity or operational ticket, without secrets.')
  }
  const connectionString = env.MIGRATION_DATABASE_URL
  const localPath = env.PLATFORM_ADMIN_LOCAL_DB
  if (connectionString && localPath) throw new OperatorError('AMBIGUOUS_DATABASE', 'Choose exactly one operator database connection.')
  if (localPath) {
    if (env.NODE_ENV === 'production') throw new OperatorError('PRODUCTION_POSTGRES_REQUIRED', 'Production administrator changes require MIGRATION_DATABASE_URL.')
    if (!isAbsolute(localPath)) throw new OperatorError('ABSOLUTE_PATH_REQUIRED', 'PLATFORM_ADMIN_LOCAL_DB must be an absolute existing database path.')
    return { mode: 'local', actor, localPath }
  }
  if (!connectionString) throw new OperatorError('DATABASE_REQUIRED', 'Set MIGRATION_DATABASE_URL or PLATFORM_ADMIN_LOCAL_DB; DATABASE_URL is not an operator connection.')
  try {
    const url = new URL(connectionString)
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname || url.pathname === '/') throw new Error()
  } catch { throw new OperatorError('INVALID_DATABASE_URL', 'MIGRATION_DATABASE_URL must identify a PostgreSQL database.') }
  return { mode: 'postgres', actor, connectionString }
}

/** connection.query runs as the explicit operator identity, never livecast_app. */
export async function changePlatformAdmin(connection, { action, userId, email, actor }) {
  // Keep the exported operation safe for other operator tooling as well as this CLI.
  if ((userId !== undefined) === (email !== undefined)) {
    throw new OperatorError('INVALID_ARGUMENTS', 'Provide exactly one account identifier: user ID or email.')
  }
  const args = parseArguments([action, userId !== undefined ? '--user-id' : '--email', userId ?? email])
  operatorConfiguration({ PLATFORM_ADMIN_OPERATOR: actor, PLATFORM_ADMIN_LOCAL_DB: '/operator-validation-only' })
  await connection.query('BEGIN')
  try {
    await connection.query("SET LOCAL lock_timeout = '5s'")
    await connection.query("SET LOCAL statement_timeout = '10s'")
    const tables = (await connection.query(`SELECT to_regclass('public.schema_migrations') AS migrations,
      to_regclass('public.users') AS users, to_regclass('public.platform_admins') AS admins,
      to_regclass('public.platform_admin_audit') AS audit`)).rows[0]
    if (!tables?.migrations || !tables.users || !tables.admins || !tables.audit) {
      throw new OperatorError('SCHEMA_NOT_READY', 'Run the application migrations before provisioning a platform administrator.')
    }
    const migration = await connection.query('SELECT version FROM public.schema_migrations WHERE version=$1', [REQUIRED_MIGRATION])
    if (!migration.rows.length) throw new OperatorError('SCHEMA_NOT_READY', 'The platform administrator migration has not been applied.')
    // Serialize concurrent provisioning commands for this account, including first grant.
    const found = args.userId
      ? await connection.query('SELECT id FROM public.users WHERE id=$1 FOR UPDATE', [args.userId])
      : await connection.query('SELECT id FROM public.users WHERE email=$1 FOR UPDATE', [args.email])
    if (!found.rows.length) throw new OperatorError('ACCOUNT_NOT_FOUND', 'No existing account matches this identifier. Register its account first.')
    const targetUserId = found.rows[0].id
    const mutation = args.action === 'grant'
      ? await connection.query('INSERT INTO public.platform_admins(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING RETURNING user_id', [targetUserId])
      : await connection.query('DELETE FROM public.platform_admins WHERE user_id=$1 RETURNING user_id', [targetUserId])
    const auditId = randomUUID()
    await connection.query('INSERT INTO public.platform_admin_audit(id,actor,target_user_id,action) VALUES($1,$2,$3,$4)',
      [auditId, actor.trim(), targetUserId, args.action])
    await connection.query('COMMIT')
    return { ok: true, action: args.action, userId: targetUserId,
      ...(args.email ? { email: args.email } : {}), changed: mutation.rows.length > 0, auditId }
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {})
    throw error
  }
}

async function openOperatorConnection(config) {
  if (config.mode === 'postgres') {
    const client = new pg.Client({ connectionString: config.connectionString,
      connectionTimeoutMillis: 5000, application_name: 'livecast-platform-admin' })
    try { await client.connect() } catch (error) { await client.end().catch(() => {}); throw error }
    return { query: (sql, params) => client.query(sql, params), close: () => client.end() }
  }
  // Never accidentally bootstrap an empty PGlite cluster at a mistyped path.
  let directory
  try {
    directory = await realpath(config.localPath)
    if (!(await stat(directory)).isDirectory()) throw new Error()
    await access(join(directory, 'PG_VERSION'))
  } catch { throw new OperatorError('LOCAL_DATABASE_NOT_FOUND', 'The specified local database is not initialized; verify its path and stop the local website first.') }
  const database = await PGlite.create(directory)
  return { query: (sql, params) => database.query(sql, params), close: () => database.close() }
}

export async function main(argv = process.argv.slice(2), env = process.env, output = console) {
  let connection
  try {
    const args = parseArguments(argv)
    if (args.help) { output.log(HELP); return 0 }
    const config = operatorConfiguration(env)
    connection = await openOperatorConnection(config)
    const result = await changePlatformAdmin(connection, { ...args, actor: config.actor })
    output.log(JSON.stringify(result))
    return 0
  } catch (error) {
    // PostgreSQL connection and statement errors can contain connection credentials.
    // Only our fixed, operator-facing messages are safe to print.
    if (error instanceof OperatorError) output.error(`${error.code}: ${error.message}`)
    else output.error('PROVISIONING_FAILED: Check operator database access, migrations and permissions. No connection details were printed.')
    return 1
  } finally { await connection?.close().catch(() => {}) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
