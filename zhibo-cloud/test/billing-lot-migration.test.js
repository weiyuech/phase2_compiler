import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { BEAN_UNITS, createBillingService } from '../server/billing.js'

const migrations = new URL('../migrations/', import.meta.url)
async function legacyFixture(t) {
  const sql = await PGlite.create('memory://')
  t.after(() => sql.close())
  for (const file of (await readdir(migrations)).filter(file => /^\d+_[a-z_]+\.sql$/.test(file) && file < '025').sort()) {
    await sql.exec(await readFile(new URL(file, migrations), 'utf8'))
  }
  const tenantId = randomUUID(), roomId = randomUUID(), first = randomUUID(), second = randomUUID()
  await sql.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [tenantId, 'Legacy customer'])
  await sql.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [roomId, tenantId, 'Legacy room'])
  await sql.query('INSERT INTO billing_wallets(tenant_id,balance_units,discount_bps,first_topup_at) VALUES($1,$2,5000,now())', [tenantId, String(BEAN_UNITS * 3n / 2n)])
  for (const [index, creditId, amount, discount] of [[0, first, 1n, 9000], [1, second, 2n, 10000]]) {
    await sql.query(`INSERT INTO billing_ledger(id,tenant_id,kind,discount_bps,credit_units,balance_units,idempotency_key,created_at)
      VALUES($1,$2,'credit',$3,$4,$5,$6,$7)`,
    [creditId, tenantId, discount, String(amount * BEAN_UNITS), String((index ? 3n : 1n) * BEAN_UNITS), `legacy-credit-${index}`, `2026-01-0${index + 1}T00:00:00Z`])
  }
  const spent = BEAN_UNITS * 3n / 2n
  await sql.query(`INSERT INTO billing_streams(tenant_id,stream_id,room_id,room_snapshot_id,room_name,category,
    duration_ms,allowed_duration_ms,played_ms,rate_units_per_ms,discount_bps,reserved_units,terminal)
    VALUES($1,'historical',$2,$2,'Legacy room','mp3',1080000,1080000,1080000,50000,10000,0,true)`, [tenantId, roomId])
  await sql.query(`INSERT INTO billing_ledger(id,tenant_id,kind,stream_id,category,room_snapshot_id,room_name,
    duration_ms,gross_units,discount_bps,saved_units,net_units,balance_units)
    VALUES($1,$2,'usage','historical','mp3',$3,'Legacy room',1080000,$4,10000,0,$4,$4)`, [randomUUID(), tenantId, roomId, String(spent)])
  for (const [stream, discount, reserved] of [['legacy-paid', 5000, '25000000'], ['legacy-free', 0, '0']]) {
    await sql.query(`INSERT INTO billing_streams(tenant_id,stream_id,room_id,room_snapshot_id,room_name,category,
      duration_ms,allowed_duration_ms,rate_units_per_ms,discount_bps,reserved_units)
      VALUES($1,$2,$3,$3,'Legacy room','mp3',1000,1000,50000,$4,$5)`, [tenantId, stream, roomId, discount, reserved])
  }
  // Apply 025 and everything after it, in the same order production uses.
  // Returns the ledger as it stood right after 025, before later migrations
  // only add columns.
  const migrate = async () => {
    let after025
    for (const file of (await readdir(migrations)).filter(file => /^\d+_[a-z_]+\.sql$/.test(file) && file >= '025').sort()) {
      const migration = await readFile(new URL(file, migrations), 'utf8')
      await sql.transaction(tx => tx.exec(migration))
      if (file.startsWith('025')) after025 = (await sql.query('SELECT * FROM billing_ledger ORDER BY id')).rows
    }
    return after025
  }
  const database = { withTenant: (tenant, fn) => sql.transaction(async tx => {
    await tx.query('SET LOCAL ROLE livecast_app')
    await tx.query("SELECT set_config('app.tenant_id',$1,true)", [tenant])
    return fn(tx)
  }) }
  return { sql, database, tenantId, roomId, first, second, migrate }
}

test('025 reconstructs FIFO remaining from immutable actual debits and retains late legacy paid/free receipts', async t => {
  const { sql, database, tenantId, roomId, first, second, migrate } = await legacyFixture(t)
  const history = (await sql.query('SELECT * FROM billing_ledger ORDER BY id')).rows
  assert.deepEqual(await migrate(), history)
  // Baseline after every migration, for the append-only check at the end.
  const settled = (await sql.query('SELECT * FROM billing_ledger ORDER BY id')).rows
  const lots = (await sql.query('SELECT * FROM billing_credit_lots ORDER BY created_at,id')).rows
  assert.equal(lots[0].id, first)
  assert.equal(String(lots[0].remaining_units), '0')
  assert.equal(lots[0].discount_bps, 9000)
  assert.equal(lots[1].id, second)
  assert.equal(String(lots[1].remaining_units), String(BEAN_UNITS * 3n / 2n))
  assert.equal(String(lots[1].reserved_units), '25000000')
  const billing = createBillingService({ database })
  await billing.progress({ tenantId, streamId: 'legacy-paid', playedMs: 500 })
  await billing.progress({ tenantId, streamId: 'legacy-paid', playedMs: 1000, terminal: true })
  await billing.progress({ tenantId, streamId: 'legacy-paid', playedMs: 1000, terminal: true })
  await billing.progress({ tenantId, streamId: 'legacy-free', playedMs: 1000, terminal: true })
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balanceUnits, String(BEAN_UNITS * 3n / 2n - 25000000n))
  assert.equal(summary.wallet.reservedUnits, '0')
  assert.equal(summary.ledger.find(row => row.streamId === 'legacy-paid').netUnits, '25000000')
  assert.equal(summary.ledger.find(row => row.streamId === 'legacy-free').netUnits, '0')
  const fresh = await billing.begin({ tenantId, roomId, streamId: 'new-price', category: 'mp3', durationMs: 1000 })
  assert.equal(fresh.allowedDurationMs, 1000)
  await billing.progress({ tenantId, streamId: 'new-price', playedMs: 0, terminal: true })
  assert.deepEqual((await sql.query('SELECT * FROM billing_ledger WHERE id=ANY($1::uuid[]) ORDER BY id', [settled.map(row => row.id)])).rows, settled)
})

test('025 refuses to silently reprice a zero-price remaining credit and rolls back cleanly', async t => {
  const { sql, second, migrate } = await legacyFixture(t)
  await sql.query('UPDATE billing_ledger SET discount_bps=0 WHERE id=$1', [second])
  await assert.rejects(migrate(), /remaining zero-price credit requires explicit resolution/)
  assert.equal((await sql.query("SELECT to_regclass('billing_credit_lots') AS name")).rows[0].name, null)
})

test('025 fails on ledger imbalance or uncovered legacy reservations instead of inventing money', async t => {
  const { sql, tenantId, migrate } = await legacyFixture(t)
  await sql.query('UPDATE billing_wallets SET balance_units=balance_units+1 WHERE tenant_id=$1', [tenantId])
  await assert.rejects(migrate(), /wallet and immutable ledger disagree/)
  await sql.query('UPDATE billing_wallets SET balance_units=balance_units-1 WHERE tenant_id=$1', [tenantId])
  await sql.query("UPDATE billing_streams SET reserved_units=$1 WHERE stream_id='legacy-paid'", [String(2n * BEAN_UNITS)])
  await assert.rejects(migrate(), /reservations exceed balance/)
  assert.equal((await sql.query("SELECT to_regclass('billing_credit_lots') AS name")).rows[0].name, null)
})
