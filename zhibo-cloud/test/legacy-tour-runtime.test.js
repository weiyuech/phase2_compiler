import test from 'node:test'
import assert from 'node:assert/strict'
import { createLegacyTourRuntime } from '../server/runtime/legacy-tour-runtime.js'
import { createApiRobot, createLegacyContext } from './legacy-test-helpers.js'

async function waitFor(predicate, message = 'condition') {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`Timed out waiting for ${message}`)
}

async function setup(t, { playMode = 'tts', transitMinMs = 20, arrivalTimeoutMs, extraPoints = 0 } = {}) {
  const calls = { commands: [], plays: [], stops: [], prefetches: [] }
  let online = true
  const robotRuntime = {
    legacyStatus: () => ({ online, sessionId: online ? 'session-1' : null }),
    async legacyCommand(input) { calls.commands.push(input); return true },
    async play(input) {
      const result = {
        tenantId: input.tenantId, roomId: input.roomId, deviceId: input.deviceId,
        pointId: input.pointId, source: input.source, sessionId: 'session-1',
        generation: `generation-${calls.plays.length + 1}`, streamId: `stream-${calls.plays.length + 1}`,
        status: 'dispatched', route: playMode,
      }
      calls.plays.push({ input, result })
      return result
    },
    async stop(input) { calls.stops.push(input); return { status: 'stopped' } },
    async prefetch(input) { calls.prefetches.push(input); return { prepared: true } },
  }
  const proxy = {}
  let runtime
  for (const method of ['isOnline', 'start', 'pause', 'resume', 'stop', 'skip']) {
    proxy[method] = (...args) => runtime[method](...args)
  }
  const x = await createLegacyContext(t, { runtime: proxy })
  x.app.robotRuntime = robotRuntime
  runtime = createLegacyTourRuntime(x.app, { transitMinMs, ...(arrivalTimeoutMs ? { arrivalTimeoutMs } : {}) })
  x.app.legacyTourRuntime = runtime
  t.after(async () => { await runtime.close() })

  const roomId = await x.room(x.a)
  const deviceId = await x.device(x.a, roomId, 'A00100000001')
  const robot = await createApiRobot(x, x.a, roomId, deviceId)
  const managed = x.managed(x.a.tenantId, roomId)
  const assetId = playMode === 'mp3' ? await x.audio(x.a, roomId, 'point.mp3') : null
  const created = await x.request(x.admin, 'POST', managed + '/points', {
    robotId: robot.id, mapName: 'map-a', pathName: 'path-a', goalId: '1', goalObject: '',
    name: 'Point A', body: playMode === 'tts' ? 'Point A narration' : '', playMode,
    ...(assetId ? { audioAssetIds: [assetId] } : {}),
  })
  assert.equal(created.statusCode, 201, created.body)
  const pointId = created.json().point.id
  assert.equal((await x.request(x.admin, 'POST', managed + `/points/${pointId}/verify`, { verified: true })).statusCode, 200)
  const pointIds = [pointId]
  for (let index = 0; index < extraPoints; index++) {
    const extra = await x.request(x.admin, 'POST', managed + '/points', {
      robotId: robot.id, mapName: 'map-a', pathName: 'path-a', goalId: String(index + 2), goalObject: '',
      name: `Point ${index + 2}`, body: `Point ${index + 2} narration`, playMode: 'tts',
    })
    assert.equal(extra.statusCode, 201, extra.body)
    const extraId = extra.json().point.id
    assert.equal((await x.request(x.admin, 'POST', managed + `/points/${extraId}/verify`, { verified: true })).statusCode, 200)
    pointIds.push(extraId)
  }
  const route = await x.request(x.a, 'POST', x.own(roomId) + '/routes', {
    robotId: robot.id, name: 'Tour A', pointIds,
  })
  const routeId = route.json().route.id
  assert.equal((await x.request(x.a, 'POST', x.own(roomId) + `/routes/${routeId}/publish`, { version: 0 })).statusCode, 200)
  const control = action => x.request(x.a, 'POST', x.own(roomId) + `/routes/${routeId}/control`, { action })
  const event = async event => runtime.handleLegacyEvent({ tenantId: x.a.tenantId, roomId, deviceId,
    sessionId: 'session-1', event })
  const ready = () => event({ type: 'robot_state', ts: Date.now(), state: 'READY', map_name: 'map-a', map_status: 'ready',
    system_status: 'ready', battery: 88, heartbeat_interval_ms: 1000 })
  const commandEvent = type => {
    const message = calls.commands.at(-1).message
    return event({ type, command_id: message.command_id, map_name: message.map_name,
      path_name: message.path_name, goal_id: message.goal_id, goal_object: message.goal_object,
      ...(type === 'goal_ack' ? { accepted: true } : {}) })
  }
  const run = async () => (await x.database.withTenant(x.a.tenantId, tx => tx.query(
    'SELECT * FROM legacy_tour_runs WHERE tenant_id=$1 ORDER BY started_at DESC,id DESC LIMIT 1', [x.a.tenantId]))).rows[0]
  return { x, runtime, calls, roomId, deviceId, robot, pointId, pointIds, routeId, control, event, ready, commandEvent, run,
    setOnline: value => { online = value } }
}

async function startAndNavigate(s) {
  const started = await s.control('start')
  assert.equal(started.statusCode, 200, started.body)
  await s.ready()
  await waitFor(() => s.calls.commands.length === 1, 'set_goal')
  assert.equal(s.calls.commands[0].message.goal_object, null)
  await s.commandEvent('goal_ack')
}

async function arriveAndSpeak(s) {
  await startAndNavigate(s)
  await s.commandEvent('arrived')
  await waitFor(() => s.calls.plays.some(play => play.input.source === 'tour'), 'tour audio')
  return s.calls.plays.find(play => play.input.source === 'tour')
}

test('single-point TTS tour fences duplicate and late events and completes from a device receipt', async t => {
  const s = await setup(t)
  const play = await arriveAndSpeak(s)
  await s.commandEvent('arrived')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(s.calls.plays.filter(item => item.input.source === 'tour').length, 1)
  await s.runtime.handlePlaybackAdvance({ ...play.result, status: 'completed', completionBasis: 'device' })
  await s.runtime.handlePlaybackAdvance({ ...play.result, status: 'completed', completionBasis: 'device' })
  await waitFor(async () => (await s.run()).state === 'completed', 'completed run')
  const run = await s.run()
  assert.equal(run.phase, 'completed')
  assert.equal(run.current_point_id, s.pointId)
  assert.equal(run.completion_basis, 'device')
  assert.ok(run.ended_at)
  assert.equal(s.calls.commands.length, 1)
  await s.commandEvent('arrived')
  assert.equal(s.calls.commands.length, 1)
})

test('single-point MP3 tour advances once and preserves estimated completion provenance', async t => {
  const s = await setup(t, { playMode: 'mp3' })
  const play = await arriveAndSpeak(s)
  assert.equal(play.input.pointId, s.pointId)
  assert.equal(play.result.route, 'mp3')
  assert.equal(s.calls.plays.filter(item => item.input.source === 'transit').length, 0)
  await s.runtime.handlePlaybackAdvance({ ...play.result, status: 'completed', completionBasis: 'estimated' })
  await waitFor(async () => (await s.run()).state === 'completed', 'completed MP3 run')
  assert.equal((await s.run()).completion_basis, 'estimated')
  assert.equal(s.calls.commands.length, 1)
})

test('enabled transit loops with a minimum delay and arrival stops it before point narration', async t => {
  const s = await setup(t)
  const saved = await s.x.request(s.x.a, 'PUT', `/api/v1/rooms/${s.roomId}/program`, { revision: 0,
    tourTransitSpeech: { route: 'tts', playbackMode: 'repeat-one', audioAssetIds: [], enabled: true, text: 'Moving to the exhibit' } })
  assert.equal(saved.statusCode, 200, saved.body)
  await startAndNavigate(s)
  await waitFor(() => s.calls.plays.length === 1, 'first transit')
  const first = s.calls.plays[0]
  assert.equal(first.input.source, 'transit')
  assert.equal(first.input.text, 'Moving to the exhibit')
  const started = Date.now()
  await s.runtime.handlePlaybackAdvance({ ...first.result, status: 'completed' })
  await s.runtime.handlePlaybackAdvance({ ...first.result, status: 'completed' })
  await waitFor(() => s.calls.plays.length === 2, 'second transit')
  assert.ok(Date.now() - started >= 15)
  await s.commandEvent('arrived')
  await waitFor(() => s.calls.plays.some(play => play.input.source === 'tour'), 'point narration after transit')
  assert.ok(s.calls.stops.some(stop => stop.source === 'transit'))
})

test('disconnect marks the run unknown without ended_at, blocks restart, and stop clears unknown', async t => {
  const s = await setup(t)
  await startAndNavigate(s)
  s.setOnline(false)
  await s.runtime.disconnect({ tenantId: s.x.a.tenantId, roomId: s.roomId, deviceId: s.deviceId, sessionId: 'session-1' })
  await waitFor(async () => (await s.run()).state === 'unknown', 'unknown run')
  assert.equal((await s.run()).ended_at, null)
  const listed = await s.x.request(s.x.a, 'GET', s.x.own(s.roomId))
  assert.equal(listed.json().activeRun.status, 'unknown')
  assert.equal(listed.json().activeRun.phase, 'unknown')
  assert.equal((await s.control('start')).statusCode, 409)
  const stopped = await s.control('stop')
  assert.equal(stopped.statusCode, 200, stopped.body)
  assert.equal(stopped.json().run.status, 'stopped')
  assert.equal((await s.run()).state, 'stopped')
  assert.equal(s.calls.commands.length, 1)
})

test('an active run on any route blocks a second start for the same robot', async t => {
  const s = await setup(t)
  const second = await s.x.request(s.x.a, 'POST', s.x.own(s.roomId) + '/routes', {
    robotId: s.robot.id, name: 'Tour B', pointIds: [s.pointId],
  })
  const secondId = second.json().route.id
  assert.equal((await s.x.request(s.x.a, 'POST', s.x.own(s.roomId) + `/routes/${secondId}/publish`, { version: 0 })).statusCode, 200)
  assert.equal((await s.control('start')).statusCode, 200)
  const blocked = await s.x.request(s.x.a, 'POST', s.x.own(s.roomId) + `/routes/${secondId}/control`, { action: 'start' })
  assert.equal(blocked.statusCode, 409)
  assert.equal((await s.control('stop')).statusCode, 200)
})

test('skip is rejected while navigating and never pretends to cancel chassis motion', async t => {
  const s = await setup(t)
  await startAndNavigate(s)
  const skipped = await s.control('skip')
  assert.equal(skipped.statusCode, 409)
  assert.equal(s.calls.commands.some(call => call.message.action === 'cancel_goal'), false)
  assert.equal((await s.run()).state, 'running')
  assert.equal((await s.control('stop')).statusCode, 200)
})

test('operator stop clears audio but records stopped rather than completed', async t => {
  const s = await setup(t)
  const play = await arriveAndSpeak(s)
  const stopped = await s.control('stop')
  assert.equal(stopped.statusCode, 200, stopped.body)
  assert.equal(stopped.json().run.status, 'stopped')
  assert.equal(stopped.json().run.phase, 'stopped')
  await s.runtime.handlePlaybackAdvance({ ...play.result, status: 'completed' })
  assert.equal((await s.run()).state, 'stopped')
  assert.notEqual((await s.run()).state, 'completed')
  assert.ok((await s.run()).ended_at)
  assert.ok(s.calls.stops.some(stop => stop.source === 'tour'))
})

test('runtime restart fences an old running row and never resumes or resends a goal', async t => {
  const s = await setup(t)
  await startAndNavigate(s)
  await s.runtime.close()
  await s.x.database.withTenant(s.x.a.tenantId, tx => tx.query(`UPDATE legacy_tour_runs
    SET state='running',phase='navigating',ended_at=NULL WHERE tenant_id=$1`, [s.x.a.tenantId]))
  const commands = s.calls.commands.length
  const replacement = createLegacyTourRuntime(s.x.app)
  t.after(async () => { await replacement.close() })
  await waitFor(async () => (await s.run()).state === 'unknown', 'restart fencing')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(s.calls.commands.length, commands)
  assert.equal(s.calls.plays.length, 0)
  assert.equal((await s.run()).ended_at, null)
})

test('point edits demote every published route and active-route edits and publish are rejected', async t => {
  const s = await setup(t)
  const second = await s.x.request(s.x.a, 'POST', s.x.own(s.roomId) + '/routes', {
    robotId: s.robot.id, name: 'Also published', pointIds: [s.pointId],
  })
  const secondId = second.json().route.id
  assert.equal((await s.x.request(s.x.a, 'POST', s.x.own(s.roomId) + `/routes/${secondId}/publish`, { version: 0 })).statusCode, 200)
  const edited = await s.x.request(s.x.a, 'PATCH', s.x.own(s.roomId) + `/points/${s.pointId}`, { body: 'Changed narration' })
  assert.equal(edited.statusCode, 200, edited.body)
  const routes = (await s.x.request(s.x.a, 'GET', s.x.own(s.roomId))).json().routes
  assert.equal(routes.length, 2)
  assert.ok(routes.every(item => item.status === 'draft'))
  assert.equal((await s.x.request(s.x.admin, 'POST', s.x.managed(s.x.a.tenantId, s.roomId) + `/points/${s.pointId}/verify`, { verified: true })).statusCode, 200)
  assert.equal((await s.x.request(s.x.a, 'POST', s.x.own(s.roomId) + `/routes/${s.routeId}/publish`, { version: 1 })).statusCode, 200)
  assert.equal((await s.control('start')).statusCode, 200)
  assert.equal((await s.x.request(s.x.a, 'PATCH', s.x.own(s.roomId) + `/points/${s.pointId}`, { body: 'Unsafe live edit' })).statusCode, 409)
  assert.equal((await s.x.request(s.x.a, 'POST', s.x.own(s.roomId) + `/routes/${s.routeId}/publish`, { version: 2 })).statusCode, 409)
  assert.equal((await s.x.request(s.x.a, 'PUT', s.x.own(s.roomId) + `/routes/${s.routeId}`, {
    name: 'Unsafe route edit', repeatCount: 1, pointIds: [s.pointId], version: 2,
  })).statusCode, 409)
  assert.equal((await s.control('stop')).statusCode, 200)
})

test('transit settings save independently, stationary rejects tour fields, and audio references stay tenant scoped', async t => {
  const s = await setup(t)
  const base = `/api/v1/rooms/${s.roomId}/program`
  const initial = (await s.x.request(s.x.a, 'GET', base)).json().program
  assert.equal((await s.x.request(s.x.a, 'PUT', base, { revision: initial.revision,
    stationarySpeech: { route: 'tts', playbackMode: 'repeat-one', audioAssetIds: [], enabled: true, text: 'not allowed' } })).statusCode, 400)
  const transit = await s.x.request(s.x.a, 'PUT', base, { revision: initial.revision,
    tourTransitSpeech: { route: 'tts', playbackMode: 'repeat-one', audioAssetIds: [], enabled: true, text: 'Independent transit text' } })
  assert.equal(transit.statusCode, 200, transit.body)
  assert.equal(transit.json().program.tourTransitSpeech.enabled, true)
  assert.equal(transit.json().program.tourTransitSpeech.text, 'Independent transit text')
  assert.equal(transit.json().program.stationarySpeech.route, 'tts')
  const stationary = await s.x.request(s.x.a, 'PUT', base, { revision: transit.json().program.revision, stationaryText: 'Stationary only' })
  assert.equal(stationary.statusCode, 200, stationary.body)
  assert.equal(stationary.json().program.tourTransitSpeech.text, 'Independent transit text')

  const otherRoom = await s.x.room(s.x.b)
  const otherBoard = await s.x.device(s.x.b, otherRoom, 'B00200000002')
  const otherRobot = await createApiRobot(s.x, s.x.b, otherRoom, otherBoard)
  const otherManaged = s.x.managed(s.x.b.tenantId, otherRoom)
  const otherPoint = await s.x.request(s.x.admin, 'POST', otherManaged + '/points', {
    robotId: otherRobot.id, mapName: 'map', pathName: 'path', goalId: '2', name: 'Other', playMode: 'mp3',
  })
  const foreignAsset = (await s.x.database.withTenant(s.x.a.tenantId, tx => tx.query(
    'SELECT asset_id FROM room_audio_assets WHERE tenant_id=$1 AND room_id=$2', [s.x.a.tenantId, s.roomId]))).rows[0]
  // The TTS fixture has no asset, so create one explicitly in tenant A.
  const assetId = foreignAsset?.asset_id ?? await s.x.audio(s.x.a, s.roomId, 'private.mp3')
  const foreign = await s.x.request(s.x.b, 'PATCH', s.x.own(otherRoom) + `/points/${otherPoint.json().point.id}`, { audioAssetIds: [assetId] })
  assert.equal(foreign.statusCode, 400)
  assert.equal((await s.x.request(s.x.b, 'GET', s.x.own(s.roomId))).statusCode, 404)
  assert.equal((await s.x.request(s.x.b, 'PATCH', s.x.own(s.roomId) + `/points/${s.pointId}`, { body: 'stolen' })).statusCode, 404)
})

test('pause and resume do not resend an acknowledged goal; speaking resumes from its audio start', async t => {
  const s = await setup(t)
  const play = await arriveAndSpeak(s)
  assert.equal((await s.control('pause')).statusCode, 200)
  assert.equal((await s.control('resume')).statusCode, 200)
  await waitFor(() => s.calls.plays.filter(item => item.input.source === 'tour').length === 2, 'resumed narration')
  assert.equal(s.calls.commands.length, 1)
  assert.notEqual(s.calls.plays.at(-1).result.generation, play.result.generation)
  assert.equal((await s.control('stop')).statusCode, 200)
})

test('isOnline follows the old app rule: open socket plus a fresh heartbeat', async () => {
  let status = { online: true, heartbeatFresh: false }
  const runtime = createLegacyTourRuntime({}, {
    robotRuntime: () => ({ connectionStatus: () => status, legacyStatus: () => ({ online: true, sessionId: 's' }) }),
  })
  const context = { tenantId: '11111111-1111-4111-8111-111111111111', roomId: '22222222-2222-4222-8222-222222222222', deviceId: 'AABBCCDDEEFF' }
  assert.equal(await runtime.isOnline(context), false, 'a silent socket must not count as online')
  status = { online: true, heartbeatFresh: true }
  assert.equal(await runtime.isOnline(context), true)
  status = { online: false, heartbeatFresh: false }
  assert.equal(await runtime.isOnline(context), false)
  await runtime.close()
})

async function heldRun(s) {
  await startAndNavigate(s)
  await waitFor(async () => (await s.run()).phase === 'needs_decision', 'needs decision')
  const row = await s.run()
  return { tenantId: s.x.a.tenantId, roomId: s.roomId, robotId: s.robot.id,
    deviceId: s.deviceId, routeId: s.routeId, runId: row.id }
}

test('an unconfirmed arrival waits for a person instead of failing', async t => {
  const s = await setup(t, { arrivalTimeoutMs: 30 })
  const row = await s.run()
  assert.equal(row, undefined, 'no run before start')
  const context = await heldRun(s)
  const current = await s.run()
  assert.equal(current.state, 'running', 'the run is not marked failed')
  assert.equal(current.ended_at, null, 'it never ends on its own')
  assert.equal(current.last_error, 'GOAL_ARRIVAL_TIMEOUT')

  const played = await s.runtime.decide(context, 'play-in-place')
  assert.equal(played.status, 'speaking')
  await waitFor(() => s.calls.plays.some(play => play.input.source === 'tour'), 'speaks in place')
  assert.equal(s.calls.commands.length, 1, 'playing in place never moves the robot')
})

test('skipping a held point discards its narration and moves on', async t => {
  const s = await setup(t, { arrivalTimeoutMs: 30 })
  const context = await heldRun(s)
  const result = await s.runtime.decide(context, 'skip')
  assert.equal(result.status, 'skipped')
  // A one-point route wraps and finishes; what matters is that the held point
  // never speaks and the run leaves the decision state.
  await waitFor(async () => (await s.run()).phase !== 'needs_decision', 'leaves the decision state')
  assert.equal(s.calls.plays.length, 0, 'the skipped narration is never played')
  assert.ok(s.calls.commands.length >= 1, 'the run moved on')
})

test('retrying a held point resends the goal, and a second decision is refused', async t => {
  const s = await setup(t, { arrivalTimeoutMs: 30 })
  const context = await heldRun(s)
  const retried = await s.runtime.decide(context, 'retry')
  assert.equal(retried.status, 'navigating')
  await waitFor(() => s.calls.commands.length === 2, 'goal resent')
  assert.equal(s.calls.commands[1].message.goal_id, s.calls.commands[0].message.goal_id)
  const again = await s.runtime.decide(context, 'skip')
  assert.equal(again.status, 'stale', 'the decision is one-shot')
})

test('stopping a held run records stopped rather than completed', async t => {
  const s = await setup(t, { arrivalTimeoutMs: 30 })
  const context = await heldRun(s)
  const result = await s.runtime.decide(context, 'stop')
  assert.equal(result.status, 'stopped')
  await waitFor(async () => (await s.run()).state === 'stopped', 'stopped row')
  assert.equal((await s.run()).completion_basis, null, 'a stop is not a completion')
})

test('the next point is prepared while the current one speaks', async t => {
  const s = await setup(t, { extraPoints: 1 })
  await arriveAndSpeak(s)
  await waitFor(() => s.calls.prefetches.length > 0, 'prefetch of the next point')
  const prefetch = s.calls.prefetches[0]
  assert.equal(prefetch.pointId, s.pointIds[1], 'the point that comes next, not the one playing')
  assert.equal(prefetch.source, 'tour')
  assert.equal(prefetch.text, 'Point 2 narration')
  assert.equal(s.calls.prefetches.length, 1, 'one prefetch per point spoken')
})

test('the last point of a route prefetches nothing', async t => {
  const s = await setup(t)
  await arriveAndSpeak(s)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(s.calls.prefetches.length, 0, 'there is no next point')
})
