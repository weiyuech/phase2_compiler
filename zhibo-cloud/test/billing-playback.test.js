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

test('sentence-boundary insertion meters real narration position, excludes its pause, and cancels on budget exhaustion', { timeout: 30000 }, async t => {
  const database = await createDatabase()
  await database.migrate()
  const app = await buildApp({ database, origin, billingEnabled: true,
    extensionRoutes: server => registerRobotDevices(server, { prepareAudio: async input => ({
      url: `${origin}/robot-media/${input.source}`, durationMs: input.source === 'barrage' ? 2000 : 10000,
      route: 'tts', ...(input.source === 'stationary' ? { sentenceEndMs: [1800, 4000, 8000],
        stationaryPlan: { fingerprint: 'metered-boundaries', text: '第一句。第二句。第三句。', sentences: ['第一句。第二句。第三句。'] } } : {}),
    }) }) })
  t.after(async () => { await app.close(); await database.close() })
  const register = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
      headers: { origin, 'x-livecast-request': '1' }, payload: {
        name: 'Sentence billing', email: `${randomUUID()}@example.test`, password: 'sentence-billing-test-password',
      } })
    assert.equal(response.statusCode, 201, response.body)
    const body = response.json()
    return { user: body.user, headers: { origin, 'x-livecast-request': '1',
      cookie: response.headers['set-cookie'].split(';')[0], 'x-csrf-token': body.csrfToken } }
  }
  const admin = await register()
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.user.id])
  })
  const call = (actor, method, url, payload) => app.inject({ method, url, headers: actor.headers, payload })
  const setup = async amount => {
    const actor = await register()
    const created = await call(actor, 'POST', '/api/v1/rooms', { name: 'Sentence metering' })
    assert.equal(created.statusCode, 201, created.body)
    const roomId = created.json().room.id, tenantId = actor.user.tenantId
    const base = `/api/v1/rooms/${roomId}`
    assert.equal((await call(actor, 'PUT', base + '/output', { target: 'browser' })).statusCode, 200)
    const { revision } = (await call(actor, 'GET', base + '/program')).json().program
    assert.equal((await call(actor, 'PUT', base + '/program', { revision, barragePlaybackMode: 'interrupt' })).statusCode, 200)
    const claimed = await call(actor, 'POST', base + '/browser/claim', {})
    assert.equal(claimed.statusCode, 200, claimed.body)
    const { claimId } = claimed.json()
    const credit = async value => {
      const credited = await call(admin, 'POST', `/api/v1/admin/customers/${tenantId}/billing/credits`,
        { amount: value, note: 'Sentence boundary integration', idempotencyKey: randomUUID() })
      assert.equal(credited.statusCode, 201, credited.body)
    }
    await credit(amount)
    const ack = async (streamId, type, playedMs, extra = {}) => {
      const response = await call(actor, 'POST', base + '/browser/ack', { claimId, streamId, type, playedMs, ...extra })
      assert.equal(response.statusCode, 200, response.body)
      return response.json()
    }
    const poll = async () => {
      const response = await call(actor, 'POST', base + '/browser/poll', { claimId })
      assert.equal(response.statusCode, 200, response.body)
      return response.json()
    }
    const stream = streamId => database.withTenant(tenantId, async tx =>
      (await tx.query('SELECT played_ms,terminal FROM billing_streams WHERE tenant_id=$1 AND stream_id=$2', [tenantId, streamId])).rows[0])
    const usage = streamId => database.withTenant(tenantId, async tx =>
      (await tx.query("SELECT coalesce(sum(duration_ms),0) AS duration,coalesce(sum(net_units),0) AS net FROM billing_ledger WHERE tenant_id=$1 AND stream_id=$2 AND kind='usage'", [tenantId, streamId])).rows[0])
    const scope = { tenantId, roomId }
    const armReply = async () => {
      let prepared
      const ready = new Promise(resolve => { prepared = resolve })
      const pending = app.robotRuntime.play({ ...scope, source: 'barrage', text: '观众提问', onPrepared: prepared })
      await ready
      const snapshot = await poll()
      assert.ok(snapshot.pendingInsertion, 'a prepared reply arms a pause without selecting another billing stream')
      return { pending, snapshot }
    }
    return { scope, credit, ack, poll, stream, usage, armReply }
  }

  const funded = await setup('1')
  const narration = await app.robotRuntime.play({ ...funded.scope, source: 'stationary', loop: false })
  assert.equal(narration.status, 'dispatched')
  await funded.ack(narration.streamId, 'started', 0)
  await funded.ack(narration.streamId, 'progress', 1000)
  const armed = await funded.armReply()
  assert.equal(armed.snapshot.command.stream_id, narration.streamId)
  await funded.ack(narration.streamId, 'progress', 3000)
  assert.equal(Number((await funded.stream(narration.streamId)).played_ms), 3000, 'narration remains metered while waiting for the cue')
  const paused = await funded.ack(narration.streamId, 'paused', 4000, { insertionId: armed.snapshot.pendingInsertion.id })
  assert.equal(paused.status, 'paused')
  const reply = await armed.pending
  assert.equal(reply.status, 'dispatched')
  assert.equal((await funded.poll()).command.pause_stream_id, narration.streamId)
  assert.equal(Number((await funded.stream(narration.streamId)).played_ms), 4000, 'the actual pause receipt includes playback since the last progress receipt')
  assert.equal((await funded.stream(narration.streamId)).terminal, false)
  await funded.ack(reply.streamId, 'started', 0)
  await funded.ack(reply.streamId, 'progress', 1500)
  await funded.ack(narration.streamId, 'progress', 4000)
  await funded.ack(narration.streamId, 'progress', 3000)
  assert.equal(Number((await funded.usage(narration.streamId)).duration), 4000, 'reply playback and duplicate or older paused receipts add no narration usage')
  await funded.ack(reply.streamId, 'finished', 2000, { reason: 'completed' })
  await funded.ack(reply.streamId, 'finished', 2000, { reason: 'completed' })
  let resumed
  for (let attempt = 0; attempt < 50; attempt++) {
    resumed = (await funded.poll()).command
    if (resumed?.resume) break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(resumed?.resume, true)
  assert.equal(resumed.stream_id, narration.streamId, 'the original stream and cumulative meter resume')
  await funded.ack(narration.streamId, 'started', 4000)
  await funded.ack(narration.streamId, 'progress', 6500)
  await funded.ack(narration.streamId, 'progress', 6500)
  await funded.ack(narration.streamId, 'finished', 10000, { reason: 'completed' })
  await funded.ack(narration.streamId, 'finished', 10000, { reason: 'completed' })
  const narrationUsage = await funded.usage(narration.streamId), replyUsage = await funded.usage(reply.streamId)
  assert.equal(Number(narrationUsage.duration), 10000)
  assert.equal(Number(replyUsage.duration), 2000)
  assert.equal(BigInt(narrationUsage.net), 10000n * 200000n)
  assert.equal(BigInt(replyUsage.net), 2000n * 360000n)
  assert.equal((await funded.stream(narration.streamId)).terminal, true)
  assert.equal((await funded.stream(reply.streamId)).terminal, true)
  const summary = await app.billing.summary(funded.scope)
  assert.equal(summary.allTime.netUnits, '2720000000', 'only actual cumulative narration and reply audio are charged')
  assert.equal(summary.wallet.reserved, '0')

  const limited = await setup('0.01')
  const capped = await app.robotRuntime.play({ ...limited.scope, source: 'stationary', loop: false })
  assert.equal(capped.status, 'dispatched')
  assert.equal((await limited.poll()).command.max_played_ms, 1800)
  await limited.ack(capped.streamId, 'started', 0)
  // The original stream's cap is fixed. A later small credit lets a reply be
  // prepared, but cannot extend that narration or undo its exhausted stop.
  await limited.credit('0.001')
  const exhaustedArm = await limited.armReply()
  const exhausted = await limited.ack(capped.streamId, 'paused', 1800, { insertionId: exhaustedArm.snapshot.pendingInsertion.id })
  assert.equal(exhausted.status, 'stale')
  assert.equal(exhausted.resume, false)
  assert.equal((await exhaustedArm.pending).status, 'abandoned', 'budget exhaustion cancels the armed reply before dispatch')
  const stopped = await limited.poll()
  assert.equal(stopped.pendingInsertion, null)
  assert.equal(stopped.command.type, 'stop_audio')
  assert.equal(stopped.command.stream_id, capped.streamId)
  await limited.ack(capped.streamId, 'finished', 1800, { reason: 'stopped' })
  await limited.ack(capped.streamId, 'finished', 1800, { reason: 'stopped' })
  const latePause = await limited.ack(capped.streamId, 'paused', 1800, { insertionId: exhaustedArm.snapshot.pendingInsertion.id })
  assert.equal(latePause.resume, false, 'late pause acknowledgements cannot resurrect a cancelled, exhausted stream')
  const cappedUsage = await limited.usage(capped.streamId)
  assert.equal(Number(cappedUsage.duration), 1800)
  assert.equal(BigInt(cappedUsage.net), 360000000n)
  const limitedSummary = await app.billing.summary(limited.scope)
  assert.equal(limitedSummary.wallet.balance, '0.001')
  assert.equal(limitedSummary.wallet.reserved, '0')
  assert.equal(limitedSummary.allTime.net, '0.01')
  const streams = await database.withTenant(limited.scope.tenantId, async tx =>
    (await tx.query('SELECT category,terminal FROM billing_streams WHERE tenant_id=$1', [limited.scope.tenantId])).rows)
  assert.deepEqual(streams, [{ category: 'tts', terminal: true }], 'the cancelled answer never creates a billable stream')
})
