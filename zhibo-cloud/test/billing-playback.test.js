import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { registerRobotDevices } from '../server/robot-devices.js'
import { createBillingService } from '../server/billing.js'
import { PlaybackCoordinator } from '../server/runtime/playback-coordinator.js'

const origin = 'https://billing-playback.example.test'

test('internal zero-balance playback dispatches and completes all live sources on browser and robot transports without charges', async t => {
  const database = await createDatabase()
  await database.migrate()
  t.after(() => database.close())
  const tenantId = randomUUID(), roomId = randomUUID(), userId = randomUUID()
  await database.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [tenantId, 'Internal playback'])
  await database.withTenant(tenantId, async tx => {
    await tx.query('INSERT INTO users(id,tenant_id,email,name,password_hash) VALUES($1,$2,$3,$4,$5)',
      [userId, tenantId, `${userId}@example.test`, 'Administrator', 'unused'])
    await tx.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [roomId, tenantId, 'Internal room'])
    await tx.query('INSERT INTO billing_wallets(tenant_id) VALUES($1)', [tenantId])
  })
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [userId])
  })
  const billing = createBillingService({ database })
  for (const transport of ['browser', 'native', 'vendor']) {
    for (const [source, route] of [['stationary', 'mp3'], ['stationary', 'tts'], ['shortcut', 'mp3'],
      ['point', 'mp3'], ['point', 'tts'], ['barrage', 'tts']]) {
      let command, advances = 0
      const coordinator = new PlaybackCoordinator({ billing,
        prepareAudio: async () => ({ url: `${origin}/test.mp3`, durationMs: 10000, route }),
        gateway: { play: async request => { command = request.message } },
        onAdvance: () => { advances++ } })
      const scope = { tenantId, roomId, deviceId: transport === 'browser' ? `browser:${roomId}` : `robot-${transport}`,
        pointId: randomUUID(), source, transport, sessionId: randomUUID() }
      const playback = await coordinator.select(scope)
      assert.equal(playback.status, 'dispatched')
      assert.equal(command.max_played_ms, 10000)
      await coordinator.receiptAsync({ ...scope, streamId: playback.streamId, type: 'audio_started', playedMs: 0 })
      await coordinator.receiptAsync({ ...scope, streamId: playback.streamId, type: 'audio_progress', playedMs: 5000 })
      const finished = await coordinator.receiptAsync({ ...scope, streamId: playback.streamId,
        type: 'audio_finished', reason: 'completed', playedMs: 10000 })
      assert.equal(finished.status, 'completed')
      assert.equal(finished.error, undefined)
      assert.equal(advances, 1)
    }
  }
  const summary = await billing.summary({ tenantId })
  assert.equal(summary.wallet.balance, '0')
  assert.equal(summary.wallet.firstTopupAt, null)
  assert.equal(summary.allTime.net, '0')
  assert.equal(summary.allTime.credited, '0')
  assert.deepEqual(summary.ledger, [])
})

test('live browser metering requires credit, authenticates scope, and settles manual stop before release', async t => {
  const database = await createDatabase()
  await database.migrate()
  let prepared = 0
  const app = await buildApp({ database, origin, billingEnabled: true,
    extensionRoutes: server => registerRobotDevices(server, { prepareAudio: async () => {
      prepared++
      return { url: `${origin}/robot-media/test`, durationMs: 10000, route: 'tts' }
    } }) })
  t.after(async () => { await app.close(); await database.close() })
  async function register() {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
      headers: { origin, 'x-livecast-request': '1' }, payload: {
        name: 'Billing playback', email: `${randomUUID()}@example.test`, password: 'billing-playback-test-password',
      } })
    assert.equal(response.statusCode, 201, response.body)
    const body = response.json()
    return { user: body.user, headers: { origin, 'x-livecast-request': '1',
      cookie: response.headers['set-cookie'].split(';')[0], 'x-csrf-token': body.csrfToken } }
  }
  const admin = await register(), customer = await register(), other = await register()
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.user.id])
  })
  const call = (actor, method, url, payload) => app.inject({ method, url, headers: actor.headers, payload })
  const roomResponse = await call(customer, 'POST', '/api/v1/rooms', { name: 'Metered room' })
  assert.equal(roomResponse.statusCode, 201, roomResponse.body)
  const room = roomResponse.json().room
  const base = `/api/v1/rooms/${room.id}`
  assert.equal((await call(customer, 'PUT', base + '/output', { target: 'browser' })).statusCode, 200)
  const claim = await call(customer, 'POST', base + '/browser/claim', {})
  const { claimId } = claim.json()
  const scope = { tenantId: customer.user.tenantId, roomId: room.id, source: 'barrage', text: '介绍展厅' }
  const managedBase = `/api/v1/admin/customers/${scope.tenantId}/sets/${scope.roomId}`
  await assert.rejects(app.robotRuntime.play(scope), error => error.code === 'BILLING_INSUFFICIENT')
  assert.equal((await call(admin, 'POST', managedBase + '/playback', { source: 'barrage', text: scope.text })).statusCode, 402)
  assert.equal((await call(customer, 'POST', base + '/playback', { source: 'barrage', text: scope.text, billingExempt: true })).statusCode, 400)
  assert.equal(prepared, 0)
  const credit = await call(admin, 'POST', `/api/v1/admin/customers/${scope.tenantId}/billing/credits`,
    { amount: '10', note: 'Playback integration', idempotencyKey: randomUUID() })
  assert.equal(credit.statusCode, 201, credit.body)
  const managedPlayback = await call(admin, 'POST', managedBase + '/playback', { source: 'barrage', text: scope.text })
  assert.equal(managedPlayback.statusCode, 200, managedPlayback.body)
  const playback = managedPlayback.json().playback
  assert.equal(playback.status, 'dispatched')
  const command = (await call(customer, 'POST', base + '/browser/poll', { claimId })).json().command
  assert.equal(command.max_played_ms, 10000)
  const ack = (actor, body) => call(actor, 'POST', base + '/browser/ack', { claimId, streamId: playback.streamId, ...body })
  assert.equal((await ack(other, { type: 'progress', playedMs: 500 })).statusCode, 404)
  assert.equal((await ack(customer, { type: 'started', playedMs: 0 })).statusCode, 200)
  assert.equal((await ack(customer, { type: 'progress', playedMs: -1 })).statusCode, 400)
  assert.equal((await ack(customer, { type: 'progress', playedMs: 11001 })).statusCode, 400)
  assert.equal((await ack(customer, { type: 'progress', playedMs: 2500 })).statusCode, 200)
  assert.equal((await ack(customer, { type: 'progress', playedMs: 2500 })).statusCode, 200)
  await app.robotRuntime.stop(scope)
  assert.equal((await ack(customer, { type: 'finished', reason: 'stopped', playedMs: 3000 })).statusCode, 200)
  assert.equal((await ack(customer, { type: 'finished', reason: 'stopped', playedMs: 3000 })).statusCode, 200)
  const stream = await database.withTenant(scope.tenantId, async tx =>
    (await tx.query('SELECT played_ms,terminal FROM billing_streams WHERE tenant_id=$1 AND stream_id=$2', [scope.tenantId, playback.streamId])).rows[0])
  assert.equal(Number(stream.played_ms), 3000)
  assert.equal(stream.terminal, true)
  const usage = await database.withTenant(scope.tenantId, async tx =>
    (await tx.query("SELECT sum(duration_ms) AS duration FROM billing_ledger WHERE tenant_id=$1 AND kind='usage'", [scope.tenantId])).rows[0])
  assert.equal(Number(usage.duration), 3000)
  assert.equal((await call(customer, 'POST', base + '/browser/release', { claimId })).statusCode, 200)
})

