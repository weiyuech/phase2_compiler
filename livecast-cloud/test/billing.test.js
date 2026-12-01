import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { BEAN_UNITS, billingPeriod, createBillingService, formatBeans, parseCredit } from '../server/billing.js'

async function fixture(t, { audit } = {}) {
  const database = await createDatabase()
  await database.migrate()
  t.after(() => database.close())
  const tenantId = randomUUID(), otherTenantId = randomUUID(), adminTenantId = randomUUID(), actorUserId = randomUUID()
  for (const id of [tenantId, otherTenantId, adminTenantId]) await database.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [id, '账单测试'])
  await database.withTenant(adminTenantId, tx => tx.query('INSERT INTO users(id,tenant_id,email,name,password_hash) VALUES($1,$2,$3,$4,$5)',
    [actorUserId, adminTenantId, `${actorUserId}@example.test`, '管理员', 'not-used']))
  await database.transaction(async tx => { await tx.query('RESET ROLE'); await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [actorUserId]) })
  const roomId = randomUUID(), room2Id = randomUUID(), foreignRoomId = randomUUID()
  for (const [tenant, room] of [[tenantId, roomId], [tenantId, room2Id], [otherTenantId, foreignRoomId]]) {
    await database.withTenant(tenant, tx => tx.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [room, tenant, '充值前的直播间']))
  }
  const billing = createBillingService({ database, audit })
  const credit = (amount = '100', key = randomUUID(), note = '', discountBps = undefined) => billing.credit({ tenantId, actorUserId, amount, idempotencyKey: key, note, discountBps })
  const begin = (category = 'mp3', durationMs = 3600000, options = {}) => billing.begin({ tenantId, roomId, streamId: randomUUID(), category, durationMs, ...options })
  return { database, tenantId, otherTenantId, adminTenantId, actorUserId, roomId, room2Id, foreignRoomId, billing, credit, begin }
}

test('bean arithmetic remains integral, rejects floating inputs and formats decimal strings', () => {
  assert.equal(parseCredit('12.345678'), 12n * BEAN_UNITS + 345678n * 36000n)
  assert.equal(formatBeans(parseCredit('12.345678')), '12.345678')
  assert.equal(formatBeans(BEAN_UNITS * 100000000n), '100000000')
  assert.equal(formatBeans(50000n), '0.000001389')
  for (const value of [1, 0, '-1', '0', '1e3', '01', '0.0000001', '100000001', 'NaN', 'Infinity']) {
    assert.throws(() => parseCredit(value), { statusCode: 400 })
  }
})

test('Shanghai day, Monday week and leap month boundaries are explicit and half-open', () => {
  assert.deepEqual(billingPeriod('day', '2024-02-29T16:00:00Z'), {
    kind: 'day', anchor: '2024-03-01', timeZone: 'Asia/Shanghai', start: '2024-02-29T16:00:00.000Z', end: '2024-03-01T16:00:00.000Z',
  })
  assert.equal(billingPeriod('month', '2024-02-29T15:59:59Z').start, '2024-01-31T16:00:00.000Z')
  assert.equal(billingPeriod('month', '2024-02-29T15:59:59Z').end, '2024-02-29T16:00:00.000Z')
  assert.equal(billingPeriod('week', '2026-11-15T15:59:59Z').start, '2026-11-08T16:00:00.000Z')
  assert.equal(billingPeriod('week', '2026-11-15T16:00:00Z').start, '2026-11-15T16:00:00.000Z')
  assert.throws(() => billingPeriod('year'), { statusCode: 400 })
  assert.equal(billingPeriod('month', '2026-11-14T00:00:00Z', '2024-02-29').start, '2024-01-31T16:00:00.000Z')
  assert.equal(billingPeriod('week', '2026-11-14T00:00:00Z', '2024-02-29').start, '2024-02-25T16:00:00.000Z')
  assert.equal(billingPeriod('day', '2026-11-13T16:00:00Z', '2026-11-14').anchor, '2026-11-14')
  for (const anchor of ['', null, 20240229, '2024-2-29', '2023-02-29', '2024-04-31', '2024-13-01', '1999-12-31', '2101-01-01', '2026-11-15']) {
    assert.throws(() => billingPeriod('month', '2026-11-14T00:00:00Z', anchor), { statusCode: 400 })
  }
})

test('new and preexisting accounts have zero balance, no invented history and cannot play before first credit', async t => {
  const { billing, tenantId, begin } = await fixture(t)
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '0')
  assert.equal(summary.wallet.firstTopupAt, null)
  assert.equal('discountBps' in summary.wallet, false)
  assert.equal(summary.allTime.credited, '0')
  assert.deepEqual(summary.ledger, [])
  await assert.rejects(billing.assertCanPlay({ tenantId }), { code: 'BILLING_INSUFFICIENT' })
  await assert.rejects(begin(), { code: 'BILLING_INSUFFICIENT' })
})

test('internal accounts play every category at full duration with no wallet or an existing zero wallet and no accounting writes', async t => {
  const { database, billing, adminTenantId: tenantId, foreignRoomId } = await fixture(t)
  const roomId = randomUUID()
  await database.withTenant(tenantId, tx => tx.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [roomId, tenantId, '内部直播间']))
  for (const existingWallet of [false, true]) {
    if (existingWallet) await database.withTenant(tenantId, tx => tx.query('INSERT INTO billing_wallets(tenant_id) VALUES($1)', [tenantId]))
    const permission = await billing.assertCanPlay({ tenantId })
    assert.equal(permission.billingExempt, true)
    assert.equal(permission.funded, false)
    assert.equal(permission.wallet.balance, '0')
    for (const category of ['mp3', 'tts', 'barrage']) {
      for (const transport of ['browser', 'native', 'vendor']) {
        const request = { tenantId, roomId, streamId: randomUUID(), category, durationMs: 3600000, transport }
        const stream = await billing.begin(request)
        assert.equal(stream.billingExempt, true)
        assert.equal(stream.allowedDurationMs, request.durationMs)
        assert.equal(stream.exhausted, false)
        assert.equal(stream.funded, false)
        assert.deepEqual(await billing.begin(request), stream)
        for (const playedMs of [1000, 1000, 500, request.durationMs]) {
          const progress = await billing.progress({ tenantId, streamId: stream.streamId, playedMs, terminal: playedMs === request.durationMs })
          assert.equal(progress.billingExempt, true)
          assert.equal(progress.exhausted, false)
        }
      }
    }
    await assert.rejects(billing.begin({ tenantId, roomId: foreignRoomId, streamId: randomUUID(), category: 'tts', durationMs: 1000 }), { statusCode: 404 })
    await database.withTenant(tenantId, async tx => {
      assert.equal((await tx.query('SELECT * FROM billing_streams')).rows.length, 0)
      assert.equal((await tx.query('SELECT * FROM billing_ledger')).rows.length, 0)
      const wallets = (await tx.query('SELECT * FROM billing_wallets')).rows
      assert.equal(wallets.length, Number(existingWallet))
      if (existingWallet) {
        assert.equal(String(wallets[0].balance_units), '0')
        assert.equal(wallets[0].first_topup_at, null)
      }
    })
  }
})

test('customer exemption flags and an administrator actor cannot bypass customer billing', async t => {
  const { billing, tenantId, actorUserId, credit, begin } = await fixture(t)
  const spoof = { actorUserId, billingExempt: true, internal: true, platformAdmin: true }
  await assert.rejects(billing.assertCanPlay({ tenantId, ...spoof }), { code: 'BILLING_INSUFFICIENT' })
  await assert.rejects(begin('barrage', 1000, spoof), { code: 'BILLING_INSUFFICIENT' })
  await credit('0.01')
  const stream = await begin('barrage', 2000, spoof)
  assert.equal(stream.allowedDurationMs, 1000)
  await billing.progress({ tenantId, streamId: stream.streamId, playedMs: 1000, terminal: true, ...spoof })
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '0')
  assert.equal(summary.allTime.net, '0.01')
  assert.equal(summary.ledger.filter(row => row.kind === 'usage').length, 1)
})

test('exemption is checked against current database identity on every operation', async t => {
  const { database, billing, adminTenantId: tenantId, actorUserId } = await fixture(t)
  const roomId = randomUUID(), streamId = randomUUID()
  await database.withTenant(tenantId, tx => tx.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [roomId, tenantId, '内部直播间']))
  assert.equal((await billing.begin({ tenantId, roomId, streamId, category: 'tts', durationMs: 1000 })).billingExempt, true)
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('DELETE FROM platform_admins WHERE user_id=$1', [actorUserId])
  })
  await assert.rejects(billing.assertCanPlay({ tenantId }), { code: 'BILLING_INSUFFICIENT' })
  await assert.rejects(billing.begin({ tenantId, roomId, streamId, category: 'tts', durationMs: 1000 }), { code: 'BILLING_INSUFFICIENT' })
  await assert.rejects(billing.progress({ tenantId, streamId, playedMs: 1000, terminal: true, billingExempt: true }), { statusCode: 404 })
})

test('concurrent offline credits serialize, retry once and reject mismatched idempotent payloads', async t => {
  const { credit, billing, tenantId, database } = await fixture(t)
  const key = randomUUID()
  const results = await Promise.all([credit('10', key, '线下收款'), credit('10.000000', key, '线下收款'), credit('7'), credit('3')])
  assert.equal(results.filter(result => result.replayed).length, 1)
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '20')
  assert.equal(summary.allTime.credited, '20')
  assert.equal(summary.ledger.filter(row => row.kind === 'credit').length, 3)
  const firstTopup = String(summary.wallet.firstTopupAt)
  await assert.rejects(credit('11', key, '线下收款'), { statusCode: 409 })
  await assert.rejects(credit('10', key, '不同备注'), { statusCode: 409 })
  await credit('1')
  assert.equal(String((await billing.summary({ tenantId })).wallet.firstTopupAt), firstTopup)
  assert.equal((await database.query('SELECT * FROM billing_wallets')).rows.length, 0)
})

test('three prices debit at face value and repeated cumulative receipts never double charge', async t => {
  const { credit, billing, tenantId, begin } = await fixture(t)
  await credit('100')
  const mp3 = await begin(), tts = await begin('tts'), barrage = await begin('barrage', 1000)
  await credit('1')
  await Promise.all([1000, 1000, 500, 2000].map(playedMs => billing.progress({ tenantId, streamId: mp3.streamId, playedMs })))
  for (const stream of [mp3, tts, barrage]) {
    await billing.progress({ tenantId, streamId: stream.streamId, playedMs: stream.durationMs, terminal: true })
    await billing.progress({ tenantId, streamId: stream.streamId, playedMs: stream.durationMs, terminal: true })
  }
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.allTime.gross, '25.01')
  assert.equal(summary.allTime.saved, '0')
  assert.equal(summary.allTime.net, '25.01')
  assert.equal(summary.wallet.balance, '75.99')
  assert.equal(summary.wallet.reserved, '0')
  assert.deepEqual(summary.categories.map(row => [row.category, row.gross, row.net]), [
    ['mp3', '5', '5'], ['tts', '20', '20'], ['barrage', '0.01', '0.01'],
  ])
})

test('parallel rooms reserve one wallet atomically and exhaustion caps actual charges at funded duration', async t => {
  const { credit, billing, tenantId, room2Id, begin } = await fixture(t)
  await credit('0.01')
  const streams = await Promise.allSettled([begin('barrage', 2000), begin('barrage', 2000, { roomId: room2Id })])
  assert.equal(streams.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(streams.find(result => result.status === 'rejected').reason.code, 'BILLING_INSUFFICIENT')
  const stream = streams.find(result => result.status === 'fulfilled').value
  assert.equal(stream.allowedDurationMs, 1000)
  assert.equal((await billing.summary({ tenantId })).wallet.reserved, '0.01')
  const stopped = await billing.progress({ tenantId, streamId: stream.streamId, playedMs: 1200, terminal: true })
  assert.equal(stopped.playedMs, 1000)
  assert.equal(stopped.exhausted, true)
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '0')
  assert.equal(summary.allTime.net, '0.01')
  await assert.rejects(begin(), { code: 'BILLING_INSUFFICIENT' })
})

test('public ledger groups playback checkpoints before pagination while retaining every internal receipt', async t => {
  const { credit, billing, tenantId, database, begin } = await fixture(t)
  await credit('10')
  const stream = await begin('barrage', 3000)
  for (let playedMs = 100; playedMs <= 3000; playedMs += 100) {
    await billing.progress({ tenantId, streamId: stream.streamId, playedMs, terminal: playedMs === 3000 })
  }
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.ledger.length, 2)
  assert.equal(summary.hasMore, false)
  assert.equal(summary.ledger.filter(row => row.kind === 'credit').length, 1)
  const usage = summary.ledger.filter(row => row.kind === 'usage')
  assert.equal(usage.length, 1)
  assert.equal(usage[0].streamId, stream.streamId)
  assert.equal(usage[0].durationMs, 3000)
  assert.equal(usage[0].gross, '0.03')
  assert.equal(usage[0].net, '0.03')
  assert.equal(usage[0].balance, '9.97')
  const internal = (await database.withTenant(tenantId, tx => tx.query(`SELECT id,created_at FROM billing_ledger
    WHERE tenant_id=$1 AND kind='usage' ORDER BY created_at DESC,id DESC`, [tenantId]))).rows
  assert.equal(internal.length, 30)
  assert.equal(usage[0].id, internal[0].id)
  assert.equal(String(usage[0].createdAt), String(internal[0].created_at))
  const next = await billing.summary({ tenantId, page: 2 })
  assert.deepEqual(next.ledger, [])
  assert.equal(next.hasMore, false)
})

test('actual partial playback releases unused allocation; unknown output survives restart without fabricated debits', async t => {
  const { credit, billing, database, tenantId, begin } = await fixture(t)
  await credit('1')
  const stream = await begin('barrage', 20000)
  await billing.progress({ tenantId, streamId: stream.streamId, playedMs: 3000 })
  const restarted = createBillingService({ database })
  let summary = await restarted.summary({ tenantId })
  assert.equal(summary.wallet.balance, '0.97')
  assert.equal(summary.wallet.reserved, '0.17')
  await restarted.progress({ tenantId, streamId: stream.streamId, playedMs: 3000, terminal: true, reason: 'stopped' })
  summary = await restarted.summary({ tenantId })
  assert.equal(summary.wallet.reserved, '0')
  assert.equal(summary.allTime.net, '0.03')
  const unknown = await begin('barrage', 20000)
  await database.withTenant(tenantId, tx => tx.query("UPDATE billing_streams SET updated_at=now()-interval '1 day' WHERE stream_id=$1", [unknown.streamId]))
  summary = await restarted.summary({ tenantId })
  assert.equal(summary.wallet.reserved, '0')
  const late = await restarted.progress({ tenantId, streamId: unknown.streamId, playedMs: 20000, terminal: true })
  assert.equal(late.terminal, true)
  assert.equal(late.reason, 'receipt_timeout')
  assert.equal(late.playedMs, 0)
  assert.equal((await restarted.summary({ tenantId })).allTime.net, '0.03')
})

test('a top-up cannot be priced by a discount, and dust remains owned without hidden debits', async t => {
  const { credit, billing, tenantId, begin, database } = await fixture(t)
  for (const discountBps of [0, 9000, 10001, 0.5, '9000']) {
    await assert.rejects(credit('1', randomUUID(), '', discountBps), { statusCode: 400 })
  }
  await credit('0.000001') // 36,000 exact units, less than one standard MP3 millisecond.
  await assert.rejects(begin('mp3', 1), { code: 'BILLING_INSUFFICIENT' })
  const before = await billing.summary({ tenantId })
  assert.equal(before.wallet.balanceUnits, '36000')
  assert.equal(before.allTime.netUnits, '0')
  await credit('0.0001') // 3,600,000 units, exactly 72ms of MP3.
  const stream = await begin('mp3', 72)
  await billing.progress({ tenantId, streamId: stream.streamId, playedMs: 72, terminal: true })
  const after = await billing.summary({ tenantId })
  assert.equal(after.wallet.balanceUnits, '36000')
  assert.equal(after.allTime.netUnits, '3600000')
  const lots = (await database.withTenant(tenantId, tx => tx.query('SELECT remaining_units FROM billing_credit_lots ORDER BY created_at,id'))).rows
  assert.deepEqual(lots.map(row => String(row.remaining_units)), ['36000', '0'])
  await assert.rejects(begin('mp3', 1), { code: 'BILLING_INSUFFICIENT' })
})

test('RLS, composite room references and append-only permissions preserve tenant history after room deletion', async t => {
  const { credit, billing, database, tenantId, otherTenantId, roomId, foreignRoomId, begin } = await fixture(t)
  await credit()
  const stream = await begin('mp3', 1000)
  await assert.rejects(begin('mp3', 1000, { roomId: foreignRoomId }), { statusCode: 404 })
  await assert.rejects(billing.progress({ tenantId: otherTenantId, streamId: stream.streamId, playedMs: 1000 }), { statusCode: 404 })
  await billing.progress({ tenantId, streamId: stream.streamId, playedMs: 1000, terminal: true })
  for (const table of ['billing_wallets', 'billing_streams', 'billing_ledger', 'billing_credit_lots', 'billing_stream_allocations']) {
    assert.deepEqual((await database.withTenant(otherTenantId, tx => tx.query(`SELECT * FROM ${table} WHERE tenant_id=$1`, [tenantId]))).rows, [])
  }
  await assert.rejects(database.withTenant(otherTenantId, tx => tx.query('INSERT INTO billing_wallets(tenant_id) VALUES($1)', [tenantId])), { code: '42501' })
  await assert.rejects(database.withTenant(tenantId, tx => tx.query('UPDATE billing_ledger SET note=$1 WHERE tenant_id=$2', ['篡改', tenantId])), { code: '42501' })
  await assert.rejects(database.withTenant(tenantId, tx => tx.query('DELETE FROM billing_ledger WHERE tenant_id=$1', [tenantId])), { code: '42501' })
  await assert.rejects(database.withTenant(tenantId, tx => tx.query(`INSERT INTO billing_streams
    (tenant_id,stream_id,room_id,room_snapshot_id,room_name,category,duration_ms,allowed_duration_ms,rate_units_per_ms,discount_bps,reserved_units)
    VALUES($1,$2,$3,$3,'foreign','mp3',1000,1000,50000,10000,50000000)`, [tenantId, randomUUID(), foreignRoomId])), { code: '23503' })
  await database.withTenant(tenantId, tx => tx.query('DELETE FROM rooms WHERE id=$1', [roomId]))
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.ledger.find(row => row.kind === 'usage').roomName, '充值前的直播间')
  assert.equal(summary.ledger.find(row => row.kind === 'usage').roomId, roomId)
})

test('audit failure rolls credit back and administrator is rechecked after preparation', async t => {
  const f = await fixture(t)
  const failing = createBillingService({ database: f.database, audit: {
    prepare: async () => {}, recordWithinTenant: async () => { throw new Error('audit unavailable') },
  } })
  const input = { tenantId: f.tenantId, actorUserId: f.actorUserId, amount: '3', idempotencyKey: randomUUID() }
  await assert.rejects(failing.credit(input), /audit unavailable/)
  assert.equal((await f.billing.summary({ tenantId: f.tenantId })).wallet.balance, '0')
  const revoked = createBillingService({ database: f.database, audit: {
    prepare: () => f.database.transaction(async tx => { await tx.query('RESET ROLE'); await tx.query('DELETE FROM platform_admins WHERE user_id=$1', [f.actorUserId]) }),
    recordWithinTenant: async () => { throw new Error('must not record revoked mutation') },
  } })
  await assert.rejects(revoked.credit(input), { statusCode: 403 })
  assert.equal((await f.billing.summary({ tenantId: f.tenantId })).allTime.credited, '0')
})

test('period totals include boundary start, exclude next period and preserve all-time credit origin', async t => {
  const { billing, database, tenantId, credit } = await fixture(t)
  const times = ['2024-01-31T15:59:59Z', '2024-01-31T16:00:00Z', '2024-02-29T15:59:59Z', '2024-02-29T16:00:00Z']
  for (let index = 0; index < times.length; index++) {
    const result = await credit(String(index + 1))
    // The migration owner only adjusts fixture dates; serving role cannot edit ledger rows.
    await database.transaction(async tx => { await tx.query('RESET ROLE'); await tx.query('UPDATE billing_ledger SET created_at=$1 WHERE id=$2', [times[index], result.credit.id]) })
  }
  const summary = await billing.summary({ tenantId, period: 'month', now: '2024-02-29T15:00:00Z' })
  assert.equal(summary.totals.credited, '5')
  assert.equal(summary.allTime.credited, '10')
  assert.equal(summary.ledger.length, 2)
  assert.equal(summary.wallet.balance, '10')
  const historical = await billing.summary({ tenantId, period: 'month', anchor: '2024-02-29', now: '2024-04-01T00:00:00Z' })
  assert.equal(historical.period.anchor, '2024-02-29')
  assert.equal(historical.totals.credited, '5')
  assert.equal(historical.ledger.length, 2)
  const current = await billing.summary({ tenantId, period: 'month', now: '2024-04-01T00:00:00Z' })
  assert.equal(current.period.anchor, '2024-04-01')
  assert.equal(current.totals.credited, '0')
  assert.deepEqual(current.ledger, [])
  assert.equal(current.allTime.credited, '10')
  for (const anchor of ['2024-02-30', '2024-04-02']) {
    await assert.rejects(billing.summary({ tenantId, anchor, now: '2024-04-01T00:00:00Z' }), { statusCode: 400 })
  }
})

test('customer/admin HTTP bills match, mutations require admin and own internal account is supported', async t => {
  const database = await createDatabase(); await database.migrate()
  const app = await buildApp({ database, billingEnabled: true })
  t.after(async () => { await app.close(); await database.close() })
  const request = (user, method, url, payload) => app.inject({ method, url, payload,
    headers: { origin: 'http://127.0.0.1:4173', 'x-livecast-request': '1', ...user?.headers } })
  async function register(name) {
    const response = await request(null, 'POST', '/api/v1/auth/register', { name, email: `${name}@example.test`, password: 'billing-tests-password-123' })
    const body = response.json()
    return { ...body.user, headers: { cookie: response.headers['set-cookie'].split(';')[0], 'x-csrf-token': body.csrfToken } }
  }
  const admin = await register('billing-admin'), customer = await register('billing-customer')
  await database.transaction(async tx => { await tx.query('RESET ROLE'); await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.id]) })
  const base = `/api/v1/admin/customers/${customer.tenantId}/billing`
  assert.equal((await request(customer, 'POST', `${base}/credits`, { amount: '10', idempotencyKey: 'forbidden' })).statusCode, 403)
  assert.equal((await request(customer, 'GET', base)).statusCode, 403)
  const credited = await request(admin, 'POST', `${base}/credits`, { amount: '10', note: '线下充值', idempotencyKey: 'paid-offline' })
  assert.equal(credited.statusCode, 201, credited.body)
  const own = (await request(customer, 'GET', '/api/v1/billing?period=day')).json()
  const managed = (await request(admin, 'GET', `${base}?period=day`)).json()
  assert.deepEqual(managed, own)
  const typo = await request(admin, 'POST', `${base}/credits`, { amount: '1', idempotencyKey: 'typo-credit' })
  assert.equal(typo.statusCode, 201, typo.body)
  const revokeUrl = `${base}/credits/${typo.json().credit.id}/revoke`
  assert.equal((await request(customer, 'POST', revokeUrl, {})).statusCode, 403)
  assert.equal((await request(admin, 'POST', revokeUrl, {})).statusCode, 201)
  assert.equal((await request(admin, 'POST', revokeUrl, {})).statusCode, 200)
  assert.equal((await request(customer, 'GET', '/api/v1/billing')).json().wallet.balance, '10')
  assert.equal((await request(admin, 'POST', `${base}/credits`, { amount: '1', idempotencyKey: 'legacy-discount', discountBps: 9000 })).statusCode, 400)
  const internal = await request(admin, 'POST', `/api/v1/admin/customers/${admin.tenantId}/billing/credits`, { amount: '2', idempotencyKey: 'own-account' })
  assert.equal(internal.statusCode, 201, internal.body)
  assert.equal((await request(admin, 'GET', '/api/v1/billing')).json().wallet.balance, '2')
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query("UPDATE billing_ledger SET created_at='2001-02-15T04:00:00Z' WHERE id=$1", [credited.json().credit.id])
  })
  const pastOwn = await request(customer, 'GET', '/api/v1/billing?period=month&anchor=2001-02-15')
  const pastManaged = await request(admin, 'GET', `${base}?period=month&anchor=2001-02-15`)
  assert.equal(pastOwn.statusCode, 200, pastOwn.body)
  assert.deepEqual(pastManaged.json(), pastOwn.json())
  assert.equal(pastOwn.json().period.anchor, '2001-02-15')
  assert.equal(pastOwn.json().totals.credited, '10')
  assert.equal(pastOwn.json().ledger.length, 1)
  assert.equal((await request(customer, 'GET', '/api/v1/billing?period=month')).json().totals.credited, '1')
  const tomorrow = new Date(Date.now() + 32 * 60 * 60 * 1000).toISOString().slice(0, 10)
  for (const anchor of ['2001-02-29', '2001-02', '1999-12-31', tomorrow]) {
    assert.equal((await request(customer, 'GET', `/api/v1/billing?anchor=${anchor}`)).statusCode, 400)
    assert.equal((await request(admin, 'GET', `${base}?anchor=${anchor}`)).statusCode, 400)
  }
  assert.equal((await request(customer, 'GET', '/api/v1/billing?tenantId=other')).statusCode, 400)
  assert.equal((await request(null, 'GET', '/api/v1/billing')).statusCode, 401)
  const audit = (await database.withTenant(customer.tenantId, tx => tx.query("SELECT event_type FROM security_audit_events WHERE event_type LIKE 'billing.%'"))).rows
  assert.deepEqual(new Set(audit.map(row => row.event_type)), new Set(['billing.credit_added', 'billing.credit_revoked']))
})


test('money granted before discounts were removed keeps its original buying power', async t => {
  const { billing, tenantId, actorUserId, begin, database } = await fixture(t)
  await billing.summary({ tenantId }) // opens the wallet without inventing a credit
  const legacy = randomUUID(), amount = BEAN_UNITS * 100n
  await database.withTenant(tenantId, async tx => {
    // A lot written by the old 9 折 flow: the customer paid for 100 beans but
    // each bean buys 1/0.9 of the list price. New credits never look like this.
    await tx.query(`INSERT INTO billing_ledger(id,tenant_id,kind,discount_bps,credit_units,balance_units,idempotency_key,note,created_at)
      VALUES($1,$2,'credit',9000,$3,$3,'legacy-9000','旧版九折充值','2026-01-01T00:00:00Z')`, [legacy, tenantId, String(amount)])
    await tx.query(`INSERT INTO billing_credit_lots(id,tenant_id,original_units,remaining_units,discount_bps,created_at)
      VALUES($1,$2,$3,$3,9000,'2026-01-01T00:00:00Z')`, [legacy, tenantId, String(amount)])
    await tx.query('UPDATE billing_wallets SET balance_units=balance_units+$2,first_topup_at=now() WHERE tenant_id=$1', [tenantId, String(amount)])
  })
  const ordinary = await billing.credit({ tenantId, actorUserId, amount: '100', idempotencyKey: randomUUID() })
  assert.equal(ordinary.credit.credit, '100')
  const stream = await begin('mp3', 80001000)
  assert.equal(stream.allowedDurationMs, 80001000)
  await billing.progress({ tenantId, streamId: stream.streamId, playedMs: 40000000 })
  const restarted = createBillingService({ database })
  for (const playedMs of [40000000, 20000000, 80000500, 80000500, 80001000]) {
    await restarted.progress({ tenantId, streamId: stream.streamId, playedMs, terminal: playedMs === 80001000 })
  }
  const summary = await restarted.summary({ tenantId })
  const usage = summary.ledger.find(row => row.kind === 'usage')
  // 100 legacy beans covered 80,000,000ms, which at list price would have cost
  // 111.111111111 beans. The extra 11.11 is recorded as saved, not re-priced.
  assert.equal(usage.netUnits, String(100n * BEAN_UNITS + 50000000n))
  assert.equal(usage.grossUnits, String(80001000n * 50000n))
  assert.equal(usage.savedUnits, String(80001000n * 50000n - 100n * BEAN_UNITS - 50000000n))
  assert.equal('discountBps' in usage, false)
  assert.equal(summary.wallet.balanceUnits, String(100n * BEAN_UNITS - 50000000n))
  assert.equal(summary.wallet.reservedUnits, '0')
  const legacyLot = (await database.withTenant(tenantId, tx => tx.query('SELECT remaining_units FROM billing_credit_lots WHERE id=$1', [legacy]))).rows[0]
  assert.equal(String(legacyLot.remaining_units), '0')
  const next = await begin('mp3', 1000)
  await billing.progress({ tenantId, streamId: next.streamId, playedMs: 0, terminal: true, reason: 'cancelled' })
  const exact = (await database.withTenant(tenantId, tx => tx.query(`SELECT
    (SELECT sum(remaining_units) FROM billing_credit_lots) AS remaining,
    (SELECT sum(reserved_units) FROM billing_credit_lots) AS reserved,
    (SELECT sum(credit_units-net_units) FROM billing_ledger) AS ledger_balance`))).rows[0]
  assert.equal(String(exact.remaining), summary.wallet.balanceUnits)
  assert.equal(String(exact.ledger_balance), summary.wallet.balanceUnits)
  assert.equal(String(exact.reserved), '0')
})

test('a credit request that still carries a discount is rejected and idempotency covers amount and note', async t => {
  const { credit, billing, tenantId } = await fixture(t)
  const key = randomUUID()
  await credit('100', key)
  assert.equal((await credit('100.000000', key)).replayed, true)
  await assert.rejects(credit('100', key, '不同备注'), { statusCode: 409 })
  await assert.rejects(credit('100', randomUUID(), '', 9000), { statusCode: 400 })
  assert.equal((await billing.summary({ tenantId })).allTime.credited, '100')
})

test('revoking a top-up cancels that record and returns exactly what was not spent', async t => {
  const { credit, billing, tenantId, actorUserId } = await fixture(t)
  const kept = await credit('400', randomUUID(), '第一笔')
  const typo = await credit('100', randomUUID(), '充错了')
  const result = await billing.revokeCredit({ tenantId, creditId: typo.credit.id, actorUserId, note: '充错账号' })
  assert.equal(result.replayed, false)
  assert.equal(result.reversal.kind, 'revoke')
  assert.equal(result.reversal.revokedUnits, String(100n * BEAN_UNITS))
  assert.equal(result.reversal.revokedCreditId, typo.credit.id)
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '400')
  // History is not rewritten: both top-ups and the reversal stay visible.
  assert.equal(summary.allTime.credited, '500')
  assert.equal(summary.allTime.revoked, '100')
  const cancelled = summary.ledger.find(row => row.id === typo.credit.id)
  assert.equal(cancelled.revoked, '100')
  assert.equal(cancelled.revocable, false)
  assert.equal(summary.ledger.find(row => row.id === kept.credit.id).revocable, true)
  const replay = await billing.revokeCredit({ tenantId, creditId: typo.credit.id, actorUserId })
  assert.equal(replay.replayed, true)
  assert.equal((await billing.summary({ tenantId })).wallet.balance, '400')
})

test('both top-ups can be revoked, and a partly used one only returns its remainder', async t => {
  const { credit, billing, tenantId, actorUserId, begin } = await fixture(t)
  const first = await credit('400', randomUUID(), '第一笔')
  const second = await credit('100', randomUUID(), '第二笔')
  await billing.revokeCredit({ tenantId, creditId: second.credit.id, actorUserId })
  await billing.revokeCredit({ tenantId, creditId: first.credit.id, actorUserId })
  let summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '0')
  assert.equal(summary.allTime.revoked, '500')
  assert.equal(summary.ledger.filter(row => row.kind === 'credit').every(row => row.revocable === false), true)

  const used = await credit('10', randomUUID(), '用了一部分')
  const stream = await begin('mp3', 3600000) // exactly 5 beans
  await billing.progress({ tenantId, streamId: stream.streamId, playedMs: 3600000, terminal: true })
  const partial = await billing.revokeCredit({ tenantId, creditId: used.credit.id, actorUserId })
  assert.equal(partial.reversal.revokedUnits, String(5n * BEAN_UNITS))
  summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '0')
  assert.equal(summary.allTime.net, '5')
  assert.equal(summary.allTime.revoked, '505')
})

test('a credit backing an in-flight playback cannot be revoked', async t => {
  const { credit, billing, tenantId, actorUserId, begin } = await fixture(t)
  const reserved = await credit('10', randomUUID(), '正在播放')
  await begin('mp3', 3600000)
  // Its beans are committed to a stream that may still play: revoking now would
  // pull money out from under an active reservation.
  await assert.rejects(billing.revokeCredit({ tenantId, creditId: reserved.credit.id, actorUserId }), { statusCode: 409, message: /正在播放/ })
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '10')
  assert.equal(summary.wallet.reserved, '5')
})

test('a credit that was fully spent cannot be revoked', async t => {
  const { credit, billing, tenantId, actorUserId, begin } = await fixture(t)
  const spent = await credit('5', randomUUID(), '用完了')
  const stream = await begin('mp3', 3600000)
  await billing.progress({ tenantId, streamId: stream.streamId, playedMs: 3600000, terminal: true })
  await assert.rejects(billing.revokeCredit({ tenantId, creditId: spent.credit.id, actorUserId }), { statusCode: 409, message: /全部用完/ })
  assert.equal((await billing.summary({ tenantId })).wallet.balance, '0')
})

test('revoking is scoped to the account that owns the record', async t => {
  const { credit, billing, tenantId, otherTenantId, actorUserId } = await fixture(t)
  const mine = await credit('10')
  await assert.rejects(billing.revokeCredit({ tenantId: otherTenantId, creditId: mine.credit.id, actorUserId }), { statusCode: 404 })
  await assert.rejects(billing.revokeCredit({ tenantId, creditId: randomUUID(), actorUserId }), { statusCode: 404 })
  const done = await billing.revokeCredit({ tenantId, creditId: mine.credit.id, actorUserId, note: '重复充值' })
  assert.equal(done.reversal.note, '重复充值')
  assert.equal((await billing.summary({ tenantId: otherTenantId })).wallet.balance, '0')
})

test('early stop and expiry release reservations back to each lot for concurrent rooms', async t => {
  const { credit, billing, tenantId, room2Id, begin, database } = await fixture(t)
  await credit('0.01')
  await credit('0.005')
  const first = await begin('barrage', 1200)
  const second = await begin('barrage', 1000, { roomId: room2Id })
  assert.equal(second.allowedDurationMs, 300)
  await assert.rejects(begin('barrage', 1), { code: 'BILLING_INSUFFICIENT' })
  await billing.progress({ tenantId, streamId: first.streamId, playedMs: 500, terminal: true, reason: 'stopped' })
  await billing.progress({ tenantId, streamId: second.streamId, playedMs: 0, terminal: true, reason: 'cancelled' })
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '0.01')
  assert.equal(summary.wallet.reservedUnits, '0')
  const replacement = await begin('barrage', 1500)
  assert.equal(replacement.allowedDurationMs, 1000)
  await database.withTenant(tenantId, tx => tx.query("UPDATE billing_streams SET updated_at=now()-interval '1 day' WHERE stream_id=$1", [replacement.streamId]))
  const expired = await billing.summary({ tenantId })
  assert.equal(expired.wallet.reservedUnits, '0')
  const lots = (await database.withTenant(tenantId, tx => tx.query('SELECT reserved_units FROM billing_credit_lots'))).rows
  assert(lots.every(lot => BigInt(lot.reserved_units) === 0n))
  await billing.progress({ tenantId, streamId: replacement.streamId, playedMs: 1500, terminal: true })
  assert.equal((await billing.summary({ tenantId })).wallet.balance, '0.01')
})
