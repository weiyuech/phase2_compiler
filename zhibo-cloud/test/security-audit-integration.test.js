import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { requireFreshPassword } from '../server/auth.js'
import { createAuditStore } from '../server/audit/store.js'
import { AuditCapacityError } from '../server/audit/policy.js'
import { authorizeAuditRead } from '../server/audit/integration.js'
import { auditRuntimeOptions } from '../server/audit/runtime.js'

const origin = 'http://127.0.0.1:4173'
const password = 'never-include-this-password-in-audit'
async function fixture(t, makeStore) {
  const database = await createDatabase()
  await database.migrate()
  const app = await buildApp({ database, origin, auditStore: makeStore?.(database) })
  t.after(async () => { await app.close(); await database.close() })
  return { database, app }
}
async function register(app, email) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
    headers: { origin, 'x-livecast-request': '1' }, payload: { name: 'Private customer name', email, password } })
  assert.equal(response.statusCode, 201, response.body)
  return { ...response.json(), headers: { origin, cookie: response.headers['set-cookie'].split(';')[0],
    'x-csrf-token': response.json().csrfToken } }
}

test('tenant audit APIs isolate users and record authentication without content or secrets', async t => {
  const { app, database } = await fixture(t)
  const alice = await register(app, 'audit-alice@example.test')
  const bob = await register(app, 'audit-bob@example.test')
  const aliceTenant = alice.user.tenantId
  await requireFreshPassword(app, alice.user.id, password, aliceTenant)
  await assert.rejects(requireFreshPassword(app, alice.user.id, 'incorrect-password-value', aliceTenant), { statusCode: 403 })
  const failedLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login',
    headers: { origin, 'x-livecast-request': '1' }, payload: { email: 'audit-alice@example.test', password: 'incorrect-password-value' } })
  assert.equal(failedLogin.statusCode, 401)
  const response = await app.inject({ url: '/api/v1/security-audit?category=authentication', headers: alice.headers })
  assert.equal(response.statusCode, 200, response.body)
  const events = response.json().events
  assert.equal(events.length, 4)
  assert(events.every(event => event.tenant_id === aliceTenant))
  assert.equal(events.filter(event => event.event_type === 'auth.reauthentication').length, 2)
  for (const secret of [password, 'incorrect-password-value', 'Private customer name', 'audit-alice@example.test', alice.csrfToken]) {
    assert.equal(response.body.includes(secret), false)
  }
  const bobEvents = await app.inject({ url: '/api/v1/security-audit?category=authentication', headers: bob.headers })
  assert.equal(bobEvents.json().events.length, 1)
  assert.equal((await app.inject({ url: `/api/v1/admin/customers/${aliceTenant}/security-audit?category=authentication`, headers: bob.headers })).statusCode, 403)
  assert.equal((await app.inject({ url: `/api/v1/security-audit?category=authentication&tenantId=${aliceTenant}`, headers: bob.headers })).statusCode, 400)
  assert.equal((await app.inject({ url: '/api/v1/security-audit?category=authentication&limit=201', headers: alice.headers })).statusCode, 400)
  const page = await app.inject({ url: '/api/v1/security-audit?category=authentication&limit=1', headers: alice.headers })
  const cursor = page.json().nextCursor
  const next = await app.inject({ url: `/api/v1/security-audit?category=authentication&limit=1&beforeId=${cursor.id}&beforeCreatedAt=${encodeURIComponent(cursor.createdAt)}`, headers: alice.headers })
  assert.equal(next.statusCode, 200, next.body)
  assert.notEqual(next.json().events[0].id, page.json().events[0].id)
  const logout = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: alice.headers, payload: {} })
  assert.equal(logout.statusCode, 200, logout.body)
  assert.equal((await app.inject({ url: '/api/v1/security-audit?category=authentication', headers: alice.headers })).statusCode, 401)
  const recorded = await database.withTenant(aliceTenant, tx => tx.query("SELECT event_type FROM security_audit_events WHERE tenant_id=$1 AND event_type='auth.logout'", [aliceTenant]))
  assert.equal(recorded.rows.length, 1)
})

test('audit failure rolls back account/session creation and emits no login cookie', async t => {
  const { app, database } = await fixture(t, database => {
    const store = createAuditStore({ database })
    return { ...store, recordWithinTenant: async (tx, event) => {
      await store.recordWithinTenant(tx, event)
      throw new AuditCapacityError()
    } }
  })
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
    headers: { origin, 'x-livecast-request': '1' }, payload: { name: 'Rollback', email: 'rollback@example.test', password } })
  assert.equal(response.statusCode, 503)
  assert.equal(response.headers['set-cookie'], undefined)
  assert.equal((await database.query('SELECT id FROM users')).rows.length, 0)
  assert.equal((await database.query('SELECT token_hash FROM sessions')).rows.length, 0)
})

test('audit reads recheck admin membership instead of trusting a client/admin flag', async () => {
  const ownTenant = randomUUID(), otherTenant = randomUUID(), userId = randomUUID()
  let platformAdmin = false
  const authorize = authorizeAuditRead({ query: async () => ({ rows: platformAdmin ? [{ user_id: userId }] : [] }) })
  const principal = { userId, tenantId: ownTenant, user: { platformAdmin: true } }
  assert.equal(await authorize({ principal, tenantId: ownTenant }), true)
  assert.equal(await authorize({ principal, tenantId: otherTenant }), false)
  platformAdmin = true
  assert.equal(await authorize({ principal, tenantId: otherTenant }), true)
  platformAdmin = false
  assert.equal(await authorize({ principal, tenantId: otherTenant }), false)
})

test('pruning requires dedicated PostgreSQL credentials or explicit local PGlite opt-in', () => {
  const env = { AUDIT_MAINTENANCE_ENABLED: '1', AUDIT_ARCHIVE_DIR: '/private/audit', DATABASE_URL: 'postgres://runtime', MIGRATION_DATABASE_URL: 'postgres://owner' }
  for (const maintenance of [undefined, env.DATABASE_URL, env.MIGRATION_DATABASE_URL]) {
    assert.throws(() => auditRuntimeOptions({ env: { ...env, AUDIT_MAINTENANCE_DATABASE_URL: maintenance }, production: true, databaseMode: 'postgres' }), /separate/)
  }
  assert.equal(auditRuntimeOptions({ env: { ...env, AUDIT_MAINTENANCE_DATABASE_URL: 'postgres://maintenance' }, production: true, databaseMode: 'postgres' }).pruning, true)
  assert.throws(() => auditRuntimeOptions({ env, production: false, databaseMode: 'pglite' }), /opt-in|AUDIT_ALLOW/)
  assert.equal(auditRuntimeOptions({ env: { ...env, AUDIT_ALLOW_DEVELOPMENT_MAINTENANCE: '1' }, production: false, databaseMode: 'pglite' }).localMaintenance, true)
  assert.throws(() => auditRuntimeOptions({ env: { ...env, AUDIT_ALLOW_DEVELOPMENT_MAINTENANCE: '1' }, production: true, databaseMode: 'postgres' }), /prohibited/)
})
