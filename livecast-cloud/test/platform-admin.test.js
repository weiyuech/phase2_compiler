import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { changePlatformAdmin, main } from '../scripts/platform-admin.js'

test('operator CLI persists idempotent grants/revokes and rolls back when audit or serving-role permissions reject a change', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'livecast-admin-cli-test-'))
  const dataDir = join(directory, 'database')
  const account = { id: randomUUID(), tenantId: randomUUID(), email: 'staff@example.test' }
  const env = { PLATFORM_ADMIN_LOCAL_DB: dataDir, PLATFORM_ADMIN_OPERATOR: 'company-ops/test-ticket' }
  let database
  const open = async () => { database = await PGlite.create(dataDir); return database }
  const close = async () => { await database?.close(); database = undefined }
  const invoke = async (action, { userId = account.id, email, operator = env.PLATFORM_ADMIN_OPERATOR } = {}) => {
    const logs = [], errors = []
    const selector = email === undefined ? ['--user-id', userId] : ['--email', email]
    const code = await main([action, ...selector], { ...env, PLATFORM_ADMIN_OPERATOR: operator },
      { log: value => logs.push(value), error: value => errors.push(value) })
    return { code, logs, errors }
  }
  try {
    await open()
    const migrationDir = new URL('../migrations/', import.meta.url)
    for (const name of (await readdir(migrationDir)).filter(name => /^\d+_[a-z_]+\.sql$/.test(name)).sort()) {
      await database.exec(await readFile(new URL(name, migrationDir), 'utf8'))
    }
    await database.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [account.tenantId, 'Operator test workspace'])
    await database.query('INSERT INTO users(id,tenant_id,email,name,password_hash) VALUES($1,$2,$3,$4,$5)',
      [account.id, account.tenantId, account.email, 'Operator test', 'not-a-login-password'])
    await database.query('INSERT INTO account_service_access(tenant_id) VALUES($1)', [account.tenantId])
    await close()

    const auditIds = []
    for (const [action, changed, selector] of [
      ['grant', true, { userId: account.id.toUpperCase() }],
      ['grant', false, { email: ' STAFF@EXAMPLE.TEST ' }],
      ['revoke', true, { userId: account.id }],
      ['revoke', false, { email: account.email }],
    ]) {
      const response = await invoke(action, selector)
      assert.equal(response.code, 0, response.errors.join('\n'))
      assert.deepEqual(response.errors, [])
      assert.equal(response.logs.length, 1)
      const result = JSON.parse(response.logs[0])
      assert.equal(result.action, action)
      assert.equal(result.userId, account.id)
      assert.equal(result.email, selector.email ? account.email : undefined)
      assert.equal(result.changed, changed)
      auditIds.push(result.auditId)
    }
    assert.equal(new Set(auditIds).size, 4)

    for (const selector of [{ userId: randomUUID() }, { email: 'missing@example.test' }]) {
      const missing = await invoke('grant', selector)
      assert.equal(missing.code, 1)
      assert.deepEqual(missing.logs, [])
      assert.match(missing.errors[0], /^ACCOUNT_NOT_FOUND:/)
    }

    await open()
    assert.deepEqual((await database.query('SELECT user_id FROM platform_admins')).rows, [])
    const events = (await database.query('SELECT id,actor,target_user_id,action FROM platform_admin_audit ORDER BY created_at,id')).rows
    assert.equal(events.length, 4)
    assert.deepEqual(new Set(events.map(row => row.id)), new Set(auditIds))
    assert.deepEqual(events.map(row => row.action), ['grant', 'grant', 'revoke', 'revoke'])
    assert(events.every(row => row.actor === env.PLATFORM_ADMIN_OPERATOR && row.target_user_id === account.id))
    assert.equal((await database.query('SELECT count(*)::int AS total FROM users')).rows[0].total, 1)
    const entitlement = (await database.query('SELECT byok_enabled,revision FROM account_service_access WHERE tenant_id=$1', [account.tenantId])).rows[0]
    assert.equal(entitlement.byok_enabled, false)
    assert.equal(Number(entitlement.revision), 0)

    await database.query('SET ROLE livecast_app')
    await assert.rejects(changePlatformAdmin(database, { action: 'grant', userId: account.id, actor: 'serving-role-test' }),
      error => error.code === '42501')
    await database.query('RESET ROLE')
    assert.equal((await database.query('SELECT count(*)::int AS total FROM platform_admins')).rows[0].total, 0)
    assert.equal((await database.query('SELECT count(*)::int AS total FROM platform_admin_audit')).rows[0].total, 4)

    // Make the mutation succeed and the subsequent audit write fail. The CLI
    // must roll back both, and must not expose the raw database error.
    await database.exec("ALTER TABLE platform_admin_audit ADD CONSTRAINT synthetic_audit_failure CHECK (actor <> 'force-rollback')")
    await close()
    const rejected = await invoke('grant', { operator: 'force-rollback' })
    assert.equal(rejected.code, 1)
    assert.deepEqual(rejected.logs, [])
    assert.match(rejected.errors[0], /^PROVISIONING_FAILED:/)
    assert(!rejected.errors.join('').includes('force-rollback'))
    assert(!rejected.errors.join('').includes('synthetic_audit_failure'))
    await open()
    assert.equal((await database.query('SELECT count(*)::int AS total FROM platform_admins')).rows[0].total, 0)
    assert.equal((await database.query('SELECT count(*)::int AS total FROM platform_admin_audit')).rows[0].total, 4)
  } finally {
    await close()
    await rm(directory, { recursive: true, force: true })
  }
})
