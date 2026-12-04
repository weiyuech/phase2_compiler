import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createApiRobot, createLegacyContext } from './legacy-test-helpers.js'

const BUSINESS_TABLES = [
  'legacy_tour_robots', 'legacy_tour_points', 'legacy_tour_point_audio',
  'legacy_tour_routes', 'legacy_tour_route_items', 'legacy_tour_runs', 'legacy_tour_run_events',
]

test('legacy migration forces RLS and composite keys reject cross-room references', async t => {
  const x = await createLegacyContext(t)
  const roomA = await x.room(x.a), roomB = await x.room(x.b)
  const boardA = await x.device(x.a, roomA, 'A00100000001')
  await x.device(x.b, roomB, 'B00200000002')
  const robot = await createApiRobot(x, x.a, roomA, boardA)

  const { rows } = await x.database.query(`SELECT relname,relrowsecurity,relforcerowsecurity
    FROM pg_class WHERE relname=ANY($1::text[]) ORDER BY relname`, [BUSINESS_TABLES])
  assert.equal(rows.length, BUSINESS_TABLES.length)
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, row.relname)
    assert.equal(row.relforcerowsecurity, true, row.relname)
  }
  const oldPoints = await x.database.query(`SELECT count(*)::int AS count FROM information_schema.columns
    WHERE table_name='points' AND column_name IN ('map_name','path_name','goal_id','robot_id')`)
  assert.equal(oldPoints.rows[0].count, 0)

  await assert.rejects(x.database.withTenant(x.a.tenantId, tx => tx.query(`INSERT INTO legacy_tour_points(
    id,tenant_id,room_id,robot_id,map_name,path_name,goal_id,name)
    VALUES($1,$2,$3,$4,'map','path','1','Invalid room')`, [randomUUID(), x.a.tenantId, roomB, robot.id])), { code: '23503' })
  await assert.rejects(x.database.withTenant(x.b.tenantId, tx => tx.query(`INSERT INTO legacy_tour_points(
    id,tenant_id,room_id,robot_id,map_name,path_name,goal_id,name)
    VALUES($1,$2,$3,$4,'map','path','1','Invalid robot')`, [randomUUID(), x.b.tenantId, roomB, robot.id])), { code: '23503' })
  assert.equal((await x.database.withTenant(x.b.tenantId, tx => tx.query('SELECT id FROM legacy_tour_robots'))).rows.length, 0)
})

test('scoped point and route CRUD enforces admin references, verification and publish gates', async t => {
  const x = await createLegacyContext(t)
  const roomA = await x.room(x.a), roomB = await x.room(x.b)
  const boardA = await x.device(x.a, roomA, 'A00100000001')
  const boardB = await x.device(x.b, roomB, 'B00200000002')
  const robotA = await createApiRobot(x, x.a, roomA, boardA)
  await createApiRobot(x, x.b, roomB, boardB)
  const asset1 = await x.audio(x.a, roomA, 'first.mp3')
  const asset2 = await x.audio(x.a, roomA, 'second.mp3')
  const managedA = x.managed(x.a.tenantId, roomA)

  assert.equal((await x.request(x.a, 'POST', x.own(roomA) + '/points', {
    robotId: robotA.id, mapName: 'map', pathName: 'path', goalId: '1', name: 'Point',
  })).statusCode, 403)
  assert.equal((await x.request(x.a, 'GET', managedA)).statusCode, 403)

  const created = await x.request(x.admin, 'POST', managedA + '/points', {
    robotId: robotA.id, mapName: 'map', pathName: 'path', goalId: '1', goalObject: 'car', name: 'Car', body: '', playMode: 'tts',
  })
  assert.equal(created.statusCode, 201, created.body)
  const pointId = created.json().point.id
  assert.deepEqual(created.json().point, {
    id: pointId, robotId: robotA.id, deviceId: boardA, mapName: 'map', pathName: 'path', goalId: '1', goalObject: 'car',
    name: 'Car', body: '', playMode: 'tts', audioAssetIds: [], verified: false, verifiedAt: null, sourceHash: null,
  })

  const routeCreated = await x.request(x.a, 'POST', x.own(roomA) + '/routes', {
    robotId: robotA.id, name: 'Tour', repeatCount: 2, pointIds: [pointId],
  })
  assert.equal(routeCreated.statusCode, 201, routeCreated.body)
  const routeId = routeCreated.json().route.id
  assert.equal(routeCreated.json().route.version, 0)
  assert.equal(routeCreated.json().route.status, 'draft')
  assert.equal((await x.request(x.a, 'POST', x.own(roomA) + `/routes/${routeId}/publish`, { version: 0 })).statusCode, 409)

  assert.equal((await x.request(x.a, 'POST', x.own(roomA) + `/points/${pointId}/verify`, { verified: true })).statusCode, 403)
  const emptyVerified = await x.request(x.admin, 'POST', managedA + `/points/${pointId}/verify`, { verified: true })
  assert.equal(emptyVerified.statusCode, 200, emptyVerified.body)
  assert.equal((await x.request(x.a, 'POST', x.own(roomA) + `/routes/${routeId}/publish`, { version: 0 })).statusCode, 409)

  assert.equal((await x.request(x.a, 'PATCH', x.own(roomA) + `/points/${pointId}`, { verified: true })).statusCode, 400)
  assert.equal((await x.request(x.a, 'PATCH', x.own(roomA) + `/points/${pointId}`, { mapName: 'other' })).statusCode, 400)
  const edited = await x.request(x.a, 'PATCH', x.own(roomA) + `/points/${pointId}`, { name: 'Car ready', body: 'A ready script', playMode: 'tts' })
  assert.equal(edited.statusCode, 200, edited.body)
  assert.equal(edited.json().point.verified, false)
  const verified = await x.request(x.admin, 'POST', managedA + `/points/${pointId}/verify`, { verified: true })
  assert.equal(verified.statusCode, 200, verified.body)
  assert.ok(verified.json().point.verifiedAt)
  const verification = await x.database.withTenant(x.a.tenantId, tx => tx.query(
    'SELECT verified_by FROM legacy_tour_points WHERE tenant_id=$1 AND id=$2', [x.a.tenantId, pointId]))
  assert.equal(verification.rows[0].verified_by, x.admin.id)

  const published = await x.request(x.a, 'POST', x.own(roomA) + `/routes/${routeId}/publish`, { version: 0 })
  assert.equal(published.statusCode, 200, published.body)
  assert.equal(published.json().route.version, 1)
  assert.equal(published.json().route.status, 'published')
  assert.equal((await x.request(x.a, 'POST', x.own(roomA) + `/routes/${routeId}/publish`, { version: 0 })).statusCode, 409)
  assert.equal((await x.request(x.a, 'PUT', x.own(roomA) + `/routes/${routeId}`, {
    name: 'Tour updated', repeatCount: 3, pointIds: [pointId], version: 0,
  })).statusCode, 409)
  const updated = await x.request(x.a, 'PUT', x.own(roomA) + `/routes/${routeId}`, {
    name: 'Tour updated', repeatCount: 3, pointIds: [pointId, pointId], version: 1,
  })
  assert.equal(updated.statusCode, 200, updated.body)
  assert.equal(updated.json().route.status, 'draft')
  assert.deepEqual(updated.json().route.pointIds, [pointId, pointId])
  assert.equal((await x.request(x.a, 'POST', x.own(roomA) + `/routes/${routeId}/publish`, { version: 1 })).json().route.version, 2)

  const mp3Created = await x.request(x.admin, 'POST', managedA + '/points', {
    robotId: robotA.id, mapName: 'map', pathName: 'path', goalId: '2', name: 'Recording', playMode: 'mp3',
  })
  const mp3Id = mp3Created.json().point.id
  const mp3Route = await x.request(x.a, 'POST', x.own(roomA) + '/routes', {
    robotId: robotA.id, name: 'MP3 tour', pointIds: [mp3Id],
  })
  const mp3RouteId = mp3Route.json().route.id
  await x.request(x.admin, 'POST', managedA + `/points/${mp3Id}/verify`, { verified: true })
  assert.equal((await x.request(x.a, 'POST', x.own(roomA) + `/routes/${mp3RouteId}/publish`, { version: 0 })).statusCode, 409)
  const audioEdit = await x.request(x.a, 'PATCH', x.own(roomA) + `/points/${mp3Id}`, { audioAssetIds: [asset2, asset1] })
  assert.equal(audioEdit.statusCode, 200, audioEdit.body)
  assert.deepEqual(audioEdit.json().point.audioAssetIds, [asset2, asset1])
  await x.request(x.admin, 'POST', managedA + `/points/${mp3Id}/verify`, { verified: true })
  assert.equal((await x.request(x.a, 'POST', x.own(roomA) + `/routes/${mp3RouteId}/publish`, { version: 0 })).statusCode, 200)

  const refs = await x.request(x.admin, 'PATCH', managedA + `/points/${pointId}`, { mapName: 'map-2', goalId: '9', goalObject: 'screen' })
  assert.equal(refs.statusCode, 200, refs.body)
  assert.equal(refs.json().point.mapName, 'map-2')
  assert.equal(refs.json().point.goalId, '9')
  assert.equal(refs.json().point.verified, false)

  const listed = await x.request(x.a, 'GET', x.own(roomA))
  assert.equal(listed.statusCode, 200, listed.body)
  assert.deepEqual(Object.keys(listed.json()), ['robots', 'points', 'routes', 'activeRun'])
  assert.equal(listed.json().robots[0].online, null)
  assert.equal(listed.json().points.find(point => point.id === mp3Id).audioAssetIds[0], asset2)
  assert.equal((await x.request(x.b, 'GET', x.own(roomA))).statusCode, 404)
  assert.equal((await x.request(x.a, 'GET', x.own(roomB))).statusCode, 404)
  assert.equal((await x.request(x.b, 'PATCH', x.own(roomA) + `/points/${pointId}`, { body: 'stolen' })).statusCode, 404)
  assert.equal((await x.request(x.b, 'POST', x.own(roomB) + `/routes/${routeId}/publish`, { version: 2 })).statusCode, 404)
})

test('runtime controls execute once, persist audit runs and never fake unavailable execution', async t => {
  const calls = []
  const runtime = { online: async () => true }
  for (const action of ['start', 'pause', 'resume', 'stop', 'skip']) {
    runtime[action] = async context => { calls.push({ action, context }); return { ok: true } }
  }
  const x = await createLegacyContext(t, { runtime })
  const roomId = await x.room(x.a)
  const boardId = await x.device(x.a, roomId, 'A00100000001')
  const robot = await createApiRobot(x, x.a, roomId, boardId)
  const managed = x.managed(x.a.tenantId, roomId)
  const point = await x.request(x.admin, 'POST', managed + '/points', {
    robotId: robot.id, mapName: 'map', pathName: 'path', goalId: '1', name: 'Ready', body: 'Ready body', playMode: 'tts',
  })
  const pointId = point.json().point.id
  await x.request(x.admin, 'POST', managed + `/points/${pointId}/verify`, { verified: true })
  const route = await x.request(x.a, 'POST', x.own(roomId) + '/routes', {
    robotId: robot.id, name: 'Ready route', repeatCount: 4, pointIds: [pointId],
  })
  const routeId = route.json().route.id
  const control = action => x.request(x.a, 'POST', x.own(roomId) + `/routes/${routeId}/control`, { action })

  assert.equal((await control('start')).statusCode, 409)
  assert.equal(calls.length, 0)
  await x.request(x.a, 'POST', x.own(roomId) + `/routes/${routeId}/publish`, { version: 0 })
  const start = runtime.start
  delete runtime.start
  assert.equal((await control('start')).statusCode, 503)
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT id FROM legacy_tour_runs'))).rows.length, 0)
  runtime.start = start

  const started = await control('start')
  assert.equal(started.statusCode, 200, started.body)
  assert.equal(started.json().run.status, 'running')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].context, {
    tenantId: x.a.tenantId, roomId, robotId: robot.id, deviceId: boardId, routeId,
    runId: started.json().run.id, version: 1, repeatCount: 4, pointIds: [pointId],
  })
  const active = await x.request(x.a, 'GET', x.own(roomId))
  assert.equal(active.json().activeRun.status, 'running')
  assert.equal(active.json().robots[0].online, true)
  assert.equal(calls.length, 1, 'reads must not resume or retry runtime execution')
  assert.equal((await control('pause')).json().run.status, 'paused')
  assert.equal((await control('resume')).json().run.status, 'running')
  assert.equal((await control('skip')).json().run.status, 'running')
  assert.equal((await control('stop')).json().run.status, 'stopped')
  assert.equal((await x.request(x.a, 'GET', x.own(roomId))).json().activeRun, null)
  assert.deepEqual(calls.map(call => call.action), ['start', 'pause', 'resume', 'skip', 'stop'])
  const events = await x.database.withTenant(x.a.tenantId, tx => tx.query(
    'SELECT action FROM legacy_tour_run_events WHERE tenant_id=$1 ORDER BY created_at,id', [x.a.tenantId]))
  assert.deepEqual(events.rows.map(row => row.action).sort(), ['pause', 'resume', 'skip', 'start', 'stop'])

  runtime.start = async () => { throw new Error('device unavailable') }
  assert.equal((await control('start')).statusCode, 502)
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT id FROM legacy_tour_runs'))).rows.length, 1)
})

test('room-level robot link is admin-only for writes and never exposes the URL to customers', async t => {
  const healthy = { online: true, heartbeatFresh: true, sessionId: 'sess_test', state: 'READY',
    mapName: 'floor-1', mapStatus: 'ready', battery: 88, pathName: 'p1', goalId: '3',
    goalStatus: 'idle', objectStatus: 'aligned', heartbeatAgeMs: 120 }
  const offline = { online: false, heartbeatFresh: false, sessionId: null, state: 'UNKNOWN',
    mapName: null, mapStatus: null, battery: null, pathName: null, goalId: null,
    goalStatus: null, objectStatus: null, heartbeatAgeMs: null }
  const calls = []
  const syncs = []
  const x = await createLegacyContext(t, { directLegacyRuntime: {
    connectionStatus: () => (calls.length ? healthy : offline),
    waitForConnection: async () => { calls.push('test'); return { ok: true, status: healthy } },
    sync: async () => { syncs.push('sync'); return { robots: 1 } },
  } })
  const roomA = await x.room(x.a)
  const roomB = await x.room(x.b, 'Other tenant room')
  const managedA = x.managed(x.a.tenantId, roomA)
  const ownA = x.own(roomA)
  const path = managedA + '/robot-link'

  const before = await x.request(x.admin, 'GET', path)
  assert.equal(before.statusCode, 200, before.body)
  assert.deepEqual(before.json(), { url: '', configured: false, online: false, heartbeatFresh: false,
    state: 'UNKNOWN', mapName: null, mapStatus: null, battery: null, pathName: null, goalId: null,
    goalStatus: null, objectStatus: null, heartbeatAgeMs: null })

  // Customers may read connection health (no URL) but can never write.
  const customerBefore = await x.request(x.a, 'GET', ownA + '/robot-link')
  assert.equal(customerBefore.statusCode, 200, customerBefore.body)
  assert.ok(!Object.hasOwn(customerBefore.json(), 'url'))
  assert.equal(customerBefore.json().configured, false)
  assert.ok([403, 404].includes((await x.request(x.a, 'PUT', ownA + '/robot-link', { url: 'ws://127.0.0.1:1' })).statusCode))
  assert.ok([403, 404].includes((await x.request(x.a, 'POST', ownA + '/robot-link/test', {})).statusCode))

  assert.equal((await x.request(x.admin, 'PUT', path, { url: 'https://example.invalid' })).statusCode, 400)
  assert.equal((await x.request(x.admin, 'PUT', path, { url: 'ws://user:pass@127.0.0.1:18765' })).statusCode, 400)
  assert.equal((await x.request(x.admin, 'PUT', path, { url: 'ws://127.0.0.1:18765/#frag' })).statusCode, 400)
  assert.equal((await x.request(x.admin, 'POST', path + '/test', {})).statusCode, 409)


  const saved = await x.request(x.admin, 'PUT', path, { url: 'ws://127.0.0.1:18765/robot' })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(saved.json().robot.wsUrl, 'ws://127.0.0.1:18765/robot')
  assert.equal(saved.json().robot.wsConfigured, true)
  assert.equal(saved.json().synced, true)
  assert.deepEqual(syncs, ['sync'], 'saving a URL must resync the runtime immediately')

  const stored = await x.database.withTenant(x.a.tenantId, tx => tx.query(
    'SELECT ws_url,device_id FROM legacy_tour_robots WHERE tenant_id=$1 AND room_id=$2', [x.a.tenantId, roomA]))
  assert.equal(stored.rows.length, 1)
  assert.equal(stored.rows[0].ws_url, 'ws://127.0.0.1:18765/robot')
  // The room had no robot, so saving must create exactly one usable binding.
  const bound = await x.database.withTenant(x.a.tenantId, tx => tx.query(
    'SELECT device_id FROM robot_room_bindings WHERE tenant_id=$1 AND room_id=$2', [x.a.tenantId, roomA]))
  assert.equal(bound.rows.length, 1)
  assert.equal(bound.rows[0].device_id, stored.rows[0].device_id)

  // Another tenant's room must never inherit this URL or its health.
  const otherRoom = await x.request(x.admin, 'GET', x.managed(x.b.tenantId, roomB) + '/robot-link')
  assert.equal(otherRoom.statusCode, 200, otherRoom.body)
  assert.equal(otherRoom.json().url, '')
  assert.equal(otherRoom.json().configured, false)
  assert.equal(otherRoom.json().online, false)

  const adminView = await x.request(x.admin, 'GET', managedA)
  assert.equal(adminView.statusCode, 200, adminView.body)
  assert.equal(adminView.json().robots[0].wsUrl, 'ws://127.0.0.1:18765/robot')
  const customerView = await x.request(x.a, 'GET', ownA)
  assert.equal(customerView.statusCode, 200, customerView.body)
  assert.ok(!Object.hasOwn(customerView.json().robots[0], 'wsUrl'))
  assert.ok(!Object.hasOwn(customerView.json().robots[0], 'wsConfigured'))

  const customerAfter = await x.request(x.a, 'GET', ownA + '/robot-link')
  assert.equal(customerAfter.statusCode, 200, customerAfter.body)
  assert.ok(!Object.hasOwn(customerAfter.json(), 'url'))
  assert.equal(customerAfter.json().configured, true)

  const tested = await x.request(x.admin, 'POST', path + '/test', {})
  assert.equal(tested.statusCode, 200, tested.body)
  assert.equal(tested.json().ok, true)
  assert.equal(tested.json().status.mapName, 'floor-1')
  const audit = await x.database.withTenant(x.a.tenantId, tx => tx.query(
    "SELECT outcome FROM security_audit_events WHERE event_type='admin.function_test_run' ORDER BY created_at DESC LIMIT 1"))
  assert.equal(audit.rows[0]?.outcome, 'success')

  const cleared = await x.request(x.admin, 'DELETE', path)
  assert.equal(cleared.statusCode, 200, cleared.body)
  assert.equal(cleared.json().synced, true)
  assert.deepEqual(syncs, ['sync', 'sync'], 'clearing a URL must resync the runtime immediately')
  const after = await x.database.withTenant(x.a.tenantId, tx => tx.query(
    'SELECT ws_url FROM legacy_tour_robots WHERE tenant_id=$1 AND room_id=$2', [x.a.tenantId, roomA]))
  assert.equal(after.rows[0].ws_url, null)
  assert.equal((await x.request(x.admin, 'GET', path)).json().configured, false)
})

test('the cross-tenant URL reader stays closed to tenant transactions', async t => {
  const x = await createLegacyContext(t)
  const roomA = await x.room(x.a)
  await x.device(x.a, roomA, 'A00100000001')
  await createApiRobot(x, x.a, roomA, 'A00100000001')
  const saved = await x.request(x.admin, 'PUT', x.managed(x.a.tenantId, roomA) + '/robot-link', { url: 'ws://10.0.0.9:8765/robot' })
  assert.equal(saved.statusCode, 200, saved.body)

  // A tenant transaction can execute the function but must never see a row.
  const leaked = await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT * FROM public.livecast_direct_legacy_urls()'))
  assert.equal(leaked.rows.length, 0)
  const leakedGlobal = await x.database.query('SELECT * FROM public.livecast_direct_legacy_urls()')
  assert.equal(leakedGlobal.rows.length, 0)

  // Only the backend startup path, which opts in inside its own transaction, reads it.
  const synced = await x.database.transaction(async tx => {
    await tx.query("SELECT set_config('app.direct_legacy_sync', 'on', true)")
    return tx.query('SELECT tenant_id,room_id,device_id,ws_url FROM public.livecast_direct_legacy_urls()')
  })
  assert.equal(synced.rows.length, 1)
  assert.equal(synced.rows[0].ws_url, 'ws://10.0.0.9:8765/robot')
  assert.equal(synced.rows[0].tenant_id, x.a.tenantId)
})

test('a room drives exactly one robot', async t => {
  const x = await createLegacyContext(t)
  const roomA = await x.room(x.a)
  await x.device(x.a, roomA, 'A00100000001')
  const managedA = x.managed(x.a.tenantId, roomA)
  const first = await x.request(x.admin, 'POST', managedA + '/robots', { deviceId: 'A00100000001' })
  assert.equal(first.statusCode, 201, first.body)
  const second = await x.request(x.admin, 'POST', managedA + '/robots', { deviceId: 'A00100000001' })
  assert.equal(second.statusCode, 409, second.body)
  assert.match(second.json().error, /一台机器人/)
})
