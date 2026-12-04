import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createDatabase } from '../server/db.js'
import { BEAN_UNITS, createBillingService } from '../server/billing.js'

const execute = promisify(execFile)
const configuredUrl = process.env.LIVECAST_TEST_POSTGRES_URL
const migrationScript = fileURLToPath(new URL('../scripts/migrate.js', import.meta.url))
const quoteIdentifier = value => `"${value.replaceAll('"', '""')}"`

// Opt-in only: point at an admin login in a disposable PostgreSQL cluster and a
// database ending _test. The supplied database is only inspected; this test
// creates and drops its own uniquely named database. The fixed migration roles
// must not exist beforehand, because production/global roles are never modified.
test('PostgreSQL migration, restricted runtime and pooled tenant isolation', {
  skip: configuredUrl ? false : 'LIVECAST_TEST_POSTGRES_URL is absent; real PostgreSQL verification requires a disposable admin database ending _test',
  timeout: 120000,
}, async () => {
  const supplied = new URL(configuredUrl)
  const suppliedDatabase = decodeURIComponent(supplied.pathname.slice(1))
  assert.match(suppliedDatabase, /^[a-zA-Z0-9_]+_test$/, 'Refusing PostgreSQL mutations: the supplied database must end _test')
  const admin = new pg.Client({ connectionString: supplied.toString(), connectionTimeoutMillis: 5000 })
  const nonce = randomBytes(6).toString('hex')
  const databaseName = `livecast_ci_${nonce}_test`
  const bypassRole = `livecast_ci_${nonce}_bypass`, ownerRole = `livecast_ci_${nonce}_owner`
  const createdRoles = []
  let databaseCreated = false, migrationRolesOwned = false, runtime, inspection
  const testUrl = new URL(supplied); testUrl.pathname = `/${databaseName}`
  const loginUrl = (username, password) => {
    const value = new URL(testUrl); value.username = username; value.password = password
    return value.toString()
  }
  const migrate = async password => {
    try {
      const { stdout } = await execute(process.execPath, [migrationScript], {
        env: { ...process.env, MIGRATION_DATABASE_URL: testUrl.toString(), APP_DB_PASSWORD: password },
        timeout: 30000, maxBuffer: 1024 * 1024,
      })
      assert.match(stdout, /Schema ready/)
    } catch {
      throw new Error('PostgreSQL migration subprocess failed; credentials and connection strings were omitted')
    }
  }
  const rejectRuntime = async databaseUrl => {
    const unsafe = await createDatabase({ databaseUrl, production: true })
    try { await assert.rejects(unsafe.migrate(), /non-owner role without SUPERUSER or BYPASSRLS/) }
    finally { await unsafe.close() }
  }
  try {
    await admin.connect()
    const identity = (await admin.query('SELECT current_database() AS database,rolsuper FROM pg_roles WHERE rolname=current_user')).rows[0]
    assert.equal(identity.database, suppliedDatabase)
    assert.equal(identity.rolsuper, true, 'Test provisioning requires a disposable-cluster administrator')
    const conflicts = await admin.query("SELECT rolname FROM pg_roles WHERE rolname IN ('livecast_app','livecast_runtime')")
    assert.deepEqual(conflicts.rows, [], 'Refusing to alter pre-existing Livecast roles; use a fresh disposable PostgreSQL cluster')
    await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)} TEMPLATE template0`)
    databaseCreated = true
    migrationRolesOwned = true // Both names were absent before our migration.
    const firstPassword = randomBytes(32).toString('hex')
    await migrate(firstPassword)
    inspection = new pg.Client({ connectionString: testUrl.toString(), connectionTimeoutMillis: 5000 })
    await inspection.connect()
    const applied = (await inspection.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(row => row.version)
    assert.ok(applied.includes('001_foundation'))
    assert.ok(applied.includes('002_profiles'))
    assert.ok(applied.includes('003_assets'))
    assert.ok(applied.includes('004_set_settings'))
    assert.ok(applied.includes('005_account_service_access'))
    assert.ok(applied.includes('006_program_prompts'))
    assert.ok(applied.includes('007_delivery_configuration'))
    assert.ok(applied.includes('024_miaofei_beans'))
    assert.ok(applied.includes('025_credit_lots'))
    runtime = await createDatabase({ databaseUrl: loginUrl('livecast_runtime', firstPassword), production: true })
    await runtime.migrate()
    assert.equal(runtime.mode, 'postgres')
    const role = (await runtime.query('SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]
    assert.equal(role.current_user, 'livecast_app')
    assert.equal(role.rolsuper, false)
    assert.equal(role.rolbypassrls, false)
    const tableOwners = (await inspection.query("SELECT tableowner FROM pg_tables WHERE schemaname='public'")).rows
    assert.ok(tableOwners.every(row => !['livecast_app', 'livecast_runtime'].includes(row.tableowner)))

    const tenants = [randomUUID(), randomUUID()], rooms = [randomUUID(), randomUUID()], auditIds = [randomUUID(), randomUUID()]
    for (let index = 0; index < tenants.length; index++) {
      await runtime.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [tenants[index], `Tenant ${index}`])
      await runtime.withTenant(tenants[index], async tx => {
        await tx.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [rooms[index], tenants[index], `Private ${index}`])
        await tx.query('INSERT INTO account_service_access(tenant_id,byok_enabled,revision) VALUES($1,$2,$3)', [tenants[index], index === 0, index + 1])
        await tx.query("INSERT INTO room_speech_profiles(tenant_id,room_id,kind,model,credentials_encrypted) VALUES($1,$2,'cruise',$3,$4)",
          [tenants[index], rooms[index], `private-model-${index}`, `test-envelope-${index}`])
        await tx.query("INSERT INTO managed_room_profiles(tenant_id,room_id,kind,model) VALUES($1,$2,'cruise',$3)",[tenants[index],rooms[index],`managed-${index}`])
        await tx.query("INSERT INTO room_service_selection(tenant_id,room_id,source) VALUES($1,$2,'managed')",[tenants[index],rooms[index]])
        await tx.query("INSERT INTO delivery_config_audit(id,tenant_id,room_id,actor_user_id,action,source,revision) VALUES($1,$2,$3,$4,'save','managed',1)",[randomUUID(),tenants[index],rooms[index],randomUUID()])
        await tx.query("INSERT INTO room_programs(tenant_id,room_id,mode,stationary_text) VALUES($1,$2,'stationary',$3)",[tenants[index],rooms[index],`stationary-${index}`])
        await tx.query("INSERT INTO account_prompts(tenant_id,kind,mode,content,revision) VALUES($1,'stationary','custom',$2,1)",[tenants[index],`prompt-${index}`])
        await tx.query('INSERT INTO account_service_audit(id,actor_user_id,tenant_id,old_byok_enabled,new_byok_enabled,revision) VALUES($1,$2,$3,$4,$5,$6)',
          [auditIds[index], randomUUID(), tenants[index], index !== 0, index === 0, index + 1])
      })
    }
    for (const table of ['rooms', 'account_service_access', 'room_speech_profiles', 'account_service_audit','room_programs','account_prompts','prompt_audit','managed_room_profiles','room_service_selection','delivery_config_audit']) {
      assert.deepEqual((await runtime.query(`SELECT * FROM ${table}`)).rows, [], `${table} must be invisible without tenant context`)
    }
    const results = await Promise.all(Array.from({ length: 16 }, async (_, index) => {
      const scope = index % 2
      return runtime.withTenant(tenants[scope], async tx => {
        const context = (await tx.query("SELECT pg_backend_pid() AS pid,current_setting('app.tenant_id') AS tenant")).rows[0]
        assert.equal(context.tenant, tenants[scope])
        await tx.query('SELECT pg_sleep(0.02)')
        assert.deepEqual((await tx.query('SELECT id FROM rooms')).rows.map(row => row.id), [rooms[scope]])
        assert.deepEqual((await tx.query('SELECT tenant_id,byok_enabled,revision::int FROM account_service_access')).rows,
          [{ tenant_id: tenants[scope], byok_enabled: scope === 0, revision: scope + 1 }])
        assert.deepEqual((await tx.query('SELECT room_id,model,credentials_encrypted FROM room_speech_profiles')).rows,
          [{ room_id: rooms[scope], model: `private-model-${scope}`, credentials_encrypted: `test-envelope-${scope}` }])
        assert.deepEqual((await tx.query('SELECT id FROM account_service_audit')).rows, [{ id: auditIds[scope] }])
        assert.deepEqual((await tx.query('SELECT stationary_text FROM room_programs')).rows,[{stationary_text:`stationary-${scope}`}])
        assert.deepEqual((await tx.query('SELECT content FROM account_prompts')).rows,[{content:`prompt-${scope}`}])
        assert.deepEqual((await tx.query('SELECT model FROM managed_room_profiles')).rows,[{model:`managed-${scope}`}])
        assert.deepEqual((await tx.query('SELECT room_id FROM room_service_selection')).rows,[{room_id:rooms[scope]}])
        assert.deepEqual((await tx.query('SELECT tenant_id FROM delivery_config_audit')).rows,[{tenant_id:tenants[scope]}])
        return context.pid
      })
    }))
    assert.ok(new Set(results).size > 1, 'The isolation test must use multiple real PostgreSQL pool connections')
    await assert.rejects(runtime.withTenant(tenants[0], async tx => {
      await tx.query('SELECT id FROM rooms')
      throw new Error('intentional pooled rollback')
    }), /intentional pooled rollback/)
    await assert.rejects(runtime.withTenant(tenants[1], tx => tx.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)',
      [randomUUID(), tenants[0], 'cross-tenant'])), /row-level security/)
    // Knowing another customer's IDs must neither reveal nor mutate their
    // account entitlement, room settings, or encrypted credential envelope.
    for (let scope = 0; scope < tenants.length; scope++) {
      const other = 1 - scope
      await runtime.withTenant(tenants[scope], async tx => {
        assert.deepEqual((await tx.query('SELECT * FROM account_service_access WHERE tenant_id=$1', [tenants[other]])).rows, [])
        assert.deepEqual((await tx.query('SELECT * FROM room_speech_profiles WHERE room_id=$1', [rooms[other]])).rows, [])
        assert.equal((await tx.query('UPDATE account_service_access SET byok_enabled=NOT byok_enabled WHERE tenant_id=$1', [tenants[other]])).rowCount, 0)
        assert.equal((await tx.query("UPDATE room_speech_profiles SET model='cross-tenant' WHERE room_id=$1", [rooms[other]])).rowCount, 0)
      })
      await assert.rejects(runtime.withTenant(tenants[scope], tx => tx.query('INSERT INTO account_service_access(tenant_id,byok_enabled) VALUES($1,true)',
        [tenants[other]])), error => error.code === '42501' && /row-level security/.test(error.message))
      await assert.rejects(runtime.withTenant(tenants[scope], tx => tx.query("INSERT INTO room_speech_profiles(tenant_id,room_id,kind,model) VALUES($1,$2,'transit','cross-tenant')",
        [tenants[other], rooms[other]])), error => error.code === '42501' && /row-level security/.test(error.message))
    }
    await assert.rejects(runtime.query('INSERT INTO account_service_access(tenant_id) VALUES($1)', [tenants[0]]),
      error => error.code === '42501' && /row-level security/.test(error.message))
    await assert.rejects(runtime.query("INSERT INTO room_speech_profiles(tenant_id,room_id,kind) VALUES($1,$2,'barrage')", [tenants[0], rooms[0]]),
      error => error.code === '42501' && /row-level security/.test(error.message))
    await assert.rejects(runtime.withTenant(tenants[1],tx=>tx.query("INSERT INTO account_prompts(tenant_id,kind,mode,content,revision) VALUES($1,'point','custom','forged',1)",[tenants[0]])),/row-level security/)
    await assert.rejects(runtime.withTenant(tenants[0],tx=>tx.query('DELETE FROM prompt_audit')),/permission denied/)
    await assert.rejects(runtime.withTenant(tenants[0],tx=>tx.query('DELETE FROM delivery_config_audit')),/permission denied/)
    await assert.rejects(runtime.withTenant(tenants[0],tx=>tx.query("INSERT INTO managed_room_profiles(tenant_id,room_id,kind) VALUES($1,$2,'barrage')",[tenants[1],rooms[1]])),/row-level security/)
    // Legacy room grants cannot be consulted or restored by the serving role,
    // and even a correctly scoped account audit remains append-only.
    await assert.rejects(runtime.withTenant(tenants[0], tx => tx.query('SELECT * FROM room_service_access')),
      error => error.code === '42501' && /permission denied/.test(error.message))
    await assert.rejects(runtime.withTenant(tenants[0], tx => tx.query('INSERT INTO room_service_access(tenant_id,room_id,byok_enabled) VALUES($1,$2,true)', [tenants[0], rooms[0]])),
      error => error.code === '42501' && /permission denied/.test(error.message))
    await assert.rejects(runtime.withTenant(tenants[0], tx => tx.query('UPDATE account_service_audit SET new_byok_enabled=false WHERE id=$1', [auditIds[0]])),
      error => error.code === '42501' && /permission denied/.test(error.message))
    await assert.rejects(runtime.withTenant(tenants[0], tx => tx.query('DELETE FROM account_service_audit WHERE id=$1', [auditIds[0]])),
      error => error.code === '42501' && /permission denied/.test(error.message))
    const resetChecks = await Promise.all(Array.from({ length: 16 }, () => runtime.query(`SELECT current_setting('app.tenant_id',true) AS tenant,
      (SELECT count(*)::int FROM rooms) AS rooms,
      (SELECT count(*)::int FROM account_service_access) AS access,
      (SELECT count(*)::int FROM room_speech_profiles) AS profiles,
      (SELECT count(*)::int FROM account_service_audit) AS audit`)))
    for (const check of resetChecks) assert.deepEqual(check.rows, [{ tenant: '', rooms: 0, access: 0, profiles: 0, audit: 0 }])

    // Repeated migration is idempotent and explicitly supplied credentials rotate
    // the runtime login without transferring table ownership or data.
    await runtime.close(); runtime = null
    const rotatedPassword = randomBytes(32).toString('hex')
    await migrate(rotatedPassword)
    assert.deepEqual((await inspection.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(row => row.version), applied)
    const staleLogin = new pg.Client({ connectionString: loginUrl('livecast_runtime', firstPassword), connectionTimeoutMillis: 5000 })
    try { await assert.rejects(staleLogin.connect(), error => error.code === '28P01') }
    finally { await staleLogin.end().catch(() => {}) }
    runtime = await createDatabase({ databaseUrl: loginUrl('livecast_runtime', rotatedPassword), production: true })
    await runtime.migrate()
    assert.deepEqual((await runtime.withTenant(tenants[0], tx => tx.query('SELECT id FROM rooms'))).rows.map(row => row.id), [rooms[0]])
    for (let scope = 0; scope < tenants.length; scope++) {
      await runtime.withTenant(tenants[scope], async tx => {
        assert.deepEqual((await tx.query('SELECT byok_enabled,revision::int FROM account_service_access')).rows,
          [{ byok_enabled: scope === 0, revision: scope + 1 }])
        assert.deepEqual((await tx.query('SELECT model,credentials_encrypted FROM room_speech_profiles')).rows,
          [{ model: `private-model-${scope}`, credentials_encrypted: `test-envelope-${scope}` }])
        assert.deepEqual((await tx.query('SELECT id,new_byok_enabled FROM account_service_audit')).rows,
          [{ id: auditIds[scope], new_byok_enabled: scope === 0 }])
      })
    }

    // Use real pooled transactions: duplicate offline credits and room starts
    // must serialize on the shared tenant wallet, not on a process-local queue.
    const billingActor = randomUUID(), secondBillingRoom = randomUUID()
    await inspection.query('INSERT INTO users(id,tenant_id,email,name,password_hash) VALUES($1,$2,$3,$4,$5)',
      [billingActor, tenants[1], `${billingActor}@example.test`, 'Billing operator', 'not-a-login-password'])
    await inspection.query('INSERT INTO platform_admins(user_id) VALUES($1)', [billingActor])
    await runtime.withTenant(tenants[0], tx => tx.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)',
      [secondBillingRoom, tenants[0], 'Concurrent billing room']))
    const billing = createBillingService({ database: runtime })
    const creditRequest = { tenantId: tenants[0], actorUserId: billingActor,
      amount: '0.01', note: 'Offline receipt', idempotencyKey: randomUUID() }
    const credits = await Promise.all(Array.from({ length: 4 }, () => billing.credit(creditRequest)))
    assert.equal(credits.filter(value => !value.replayed).length, 1)
    assert.equal(new Set(credits.map(value => value.credit.id)).size, 1)
    await assert.rejects(billing.credit({ ...creditRequest, amount: '0.02' }), { statusCode: 409 })
    assert.equal((await billing.summary({ tenantId: tenants[0] })).wallet.balanceUnits, String(BEAN_UNITS / 100n))
    const starts = await Promise.allSettled([rooms[0], secondBillingRoom].map(roomId => billing.begin({
      tenantId: tenants[0], roomId, streamId: randomUUID(), category: 'barrage', durationMs: 2000,
    })))
    assert.equal(starts.filter(value => value.status === 'fulfilled').length, 1)
    assert.equal(starts.filter(value => value.status === 'rejected').length, 1)
    assert.equal(starts.find(value => value.status === 'rejected').reason.code, 'BILLING_INSUFFICIENT')
    const allocated = starts.find(value => value.status === 'fulfilled').value
    assert.equal(allocated.allowedDurationMs, 1000)
    assert.equal((await billing.summary({ tenantId: tenants[0] })).wallet.availableUnits, '0')
    const checkpointResults = await Promise.all([250, 500, 1000, 1000].map(playedMs => billing.progress({
      tenantId: tenants[0], streamId: allocated.streamId, playedMs, terminal: playedMs === 1000,
    })))
    assert(checkpointResults.some(value => value.exhausted))
    const billingTotals = await billing.summary({ tenantId: tenants[0] })
    assert.equal(billingTotals.wallet.balanceUnits, '0')
    assert.equal(billingTotals.wallet.reserved, '0')
    assert.equal(billingTotals.allTime.netUnits, String(BEAN_UNITS / 100n))
    assert.equal(billingTotals.allTime.durationMs, 1000)
    const exactMoney = (await inspection.query(`SELECT
      (SELECT balance_units::text FROM billing_wallets WHERE tenant_id=$1) AS balance,
      (SELECT sum(credit_units)::text FROM billing_ledger WHERE tenant_id=$1) AS credited,
      (SELECT sum(net_units)::text FROM billing_ledger WHERE tenant_id=$1) AS spent,
      (SELECT sum(reserved_units)::text FROM billing_streams WHERE tenant_id=$1) AS reserved`, [tenants[0]])).rows[0]
    assert.deepEqual(exactMoney, { balance: '0', credited: '360000000', spent: '360000000', reserved: '0' })
    for (const table of ['billing_wallets', 'billing_streams', 'billing_ledger', 'billing_credit_lots', 'billing_stream_allocations']) {
      assert.deepEqual((await runtime.query(`SELECT * FROM ${table}`)).rows, [])
      assert.deepEqual((await runtime.withTenant(tenants[1], tx => tx.query(`SELECT * FROM ${table} WHERE tenant_id=$1`, [tenants[0]]))).rows, [])
    }
    await assert.rejects(runtime.withTenant(tenants[0], tx => tx.query('DELETE FROM billing_ledger WHERE tenant_id=$1', [tenants[0]])),
      error => error.code === '42501' && /permission denied/.test(error.message))
    await assert.rejects(runtime.withTenant(tenants[0], tx => tx.query("UPDATE billing_ledger SET note='changed' WHERE tenant_id=$1", [tenants[0]])),
      error => error.code === '42501' && /permission denied/.test(error.message))
    await assert.rejects(runtime.withTenant(tenants[1], tx => tx.query('INSERT INTO billing_wallets(tenant_id) VALUES($1)', [tenants[0]])),
      error => error.code === '42501' && /row-level security/.test(error.message))
    assert.equal((await inspection.query('SELECT count(*)::int AS count FROM billing_ledger WHERE tenant_id=$1 AND kind=$2',
      [tenants[0], 'credit'])).rows[0].count, 1)

    // Cross a recharge boundary while another real pool connection reserves
    // the same wallet. Only one room may own any funded millisecond.
    const firstLotKey = randomUUID()
    await assert.rejects(billing.credit({ ...creditRequest, amount: '0.009', discountBps: 9000,
      idempotencyKey: firstLotKey }), { statusCode: 400 })
    const firstLotId = randomUUID(), firstLotUnits = String(BEAN_UNITS * 9n / 1000n)
    await runtime.withTenant(tenants[0], async tx => {
      // Preserve an old nine-tenths-price lot without using the retired credit API.
      await tx.query(`INSERT INTO billing_ledger(id,tenant_id,kind,discount_bps,credit_units,balance_units,idempotency_key,note)
        VALUES($1,$2,'credit',9000,$3,$3,$4,$5)`,
      [firstLotId, tenants[0], firstLotUnits, firstLotKey, creditRequest.note])
      await tx.query(`INSERT INTO billing_credit_lots(id,tenant_id,original_units,remaining_units,discount_bps)
        VALUES($1,$2,$3,$3,9000)`, [firstLotId, tenants[0], firstLotUnits])
      await tx.query('UPDATE billing_wallets SET balance_units=balance_units+$2 WHERE tenant_id=$1', [tenants[0], firstLotUnits])
    })
    const secondLot = await billing.credit({ ...creditRequest, amount: '0.01', idempotencyKey: randomUUID() })
    await assert.rejects(billing.credit({ ...creditRequest, idempotencyKey: firstLotKey }), { statusCode: 409 })
    const lotStarts = await Promise.all([rooms[0], secondBillingRoom].map(roomId => billing.begin({
      tenantId: tenants[0], roomId, streamId: randomUUID(), category: 'barrage', durationMs: 1500,
    })))
    assert.deepEqual(lotStarts.map(row => row.allowedDurationMs).sort((a, b) => a-b), [500, 1500])
    assert.equal((await billing.summary({ tenantId: tenants[0] })).wallet.availableUnits, '0')
    const cross = lotStarts.find(row => row.allowedDurationMs === 1500)
    assert.equal('discountBps' in cross, false)
    await Promise.all(lotStarts.flatMap(row => [billing.progress({ tenantId: tenants[0], streamId: row.streamId,
      playedMs: row.allowedDurationMs, terminal: true }), billing.progress({ tenantId: tenants[0], streamId: row.streamId,
      playedMs: row.allowedDurationMs, terminal: true })]))
    const crossSummary = await billing.summary({ tenantId: tenants[0] })
    assert.equal(crossSummary.wallet.balanceUnits, '0')
    assert.equal(crossSummary.wallet.reservedUnits, '0')
    assert.equal('discountBps' in crossSummary.ledger.find(row => row.streamId === cross.streamId), false)
    const exactLots = (await inspection.query(`SELECT sum(remaining_units)::text AS remaining,
      sum(reserved_units)::text AS reserved FROM billing_credit_lots WHERE tenant_id=$1`, [tenants[0]])).rows[0]
    assert.deepEqual(exactLots, { remaining: '0', reserved: '0' })
    assert.equal(crossSummary.ledger.find(row => row.id === firstLotId).lotRemainingUnits, '0')
    assert.equal(crossSummary.ledger.find(row => row.id === secondLot.credit.id).lotRemainingUnits, '0')

    await rejectRuntime(testUrl.toString()) // Existing admin identity is superuser.
    const unsafePassword = randomBytes(32).toString('hex')
    await admin.query(`CREATE ROLE ${quoteIdentifier(bypassRole)} LOGIN PASSWORD '${unsafePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS`)
    createdRoles.push(bypassRole)
    await admin.query(`GRANT livecast_app TO ${quoteIdentifier(bypassRole)}`)
    await rejectRuntime(loginUrl(bypassRole, unsafePassword))
    await admin.query(`CREATE ROLE ${quoteIdentifier(ownerRole)} LOGIN PASSWORD '${unsafePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    createdRoles.push(ownerRole)
    await admin.query(`GRANT livecast_app TO ${quoteIdentifier(ownerRole)}`)
    await inspection.query('CREATE TABLE public.livecast_ci_owner_probe(id integer)')
    await inspection.query(`ALTER TABLE public.livecast_ci_owner_probe OWNER TO ${quoteIdentifier(ownerRole)}`)
    await rejectRuntime(loginUrl(ownerRole, unsafePassword))
  } finally {
    if (runtime) await runtime.close()
    if (inspection) await inspection.end()
    // Only objects with names created by this test are removed. Never DROP OWNED,
    // reset a supplied schema, or modify a pre-existing application role.
    try {
      if (databaseCreated) await admin.query(`DROP DATABASE ${quoteIdentifier(databaseName)} WITH (FORCE)`)
      for (const role of createdRoles.reverse()) await admin.query(`DROP ROLE ${quoteIdentifier(role)}`)
      if (migrationRolesOwned) {
        await admin.query('DROP ROLE IF EXISTS livecast_runtime')
        await admin.query('DROP ROLE IF EXISTS livecast_app')
      }
    } finally { await admin.end() }
  }
})
