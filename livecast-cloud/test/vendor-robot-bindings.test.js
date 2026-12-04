import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createServer } from 'node:http'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { buildApp } from '../server/app.js'
import { createDatabase } from '../server/db.js'
import { createExtensions } from '../server/extensions.js'
import { createVault } from '../server/secrets.js'
import { deviceCode } from '../server/runtime/robot-gateway.js'
import { registerRobotDevices } from '../server/robot-devices.js'

const origin = 'http://127.0.0.1:4173'
const vendorUrl = 'http://factory.invalid:8080/api/v1/state'
const full = '10BDA3A890DC', code = deviceCode(full), nativeId = '223344556677'
const overlapToken = 'fixture-overlap-native-token-012345678901234567890'

async function nativeHello(app) {
  if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 })
  const clientId = randomUUID()
  const ws = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws/livecast`, { headers: {
    'device-id': full, 'device-code': code, authorization: 'Bearer ' + overlapToken, 'client-id': clientId, 'protocol-version': '1' } })
  await once(ws, 'open')
  const messages = []
  ws.on('message', data => messages.push(JSON.parse(data)))
  ws.send(JSON.stringify({ type: 'hello', version: 1, device_id: full, device_code: code, client_id: clientId }))
  try {
    for (let i = 0; i < 100; i++) {
      const points = messages.find(message => message.type === 'points_sync')
      if (points) return { ws, messages, points, ack: messages.find(message => message.type === 'hello_ack') }
      await delay(20)
    }
    throw new Error('Timed out waiting for native point sync')
  } catch (error) {
    ws.terminate()
    throw error
  }
}

async function setup(t, playback) {
  const database = await createDatabase()
  await database.migrate()
  let app = await buildApp({ database, origin })
  async function user(name) {
    const reply = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
      headers: { origin, 'x-livecast-request': '1' }, payload: { name, email: name + '@test.local', password: 'test-robot-registration' } })
    assert.equal(reply.statusCode, 201, reply.body)
    const { user, csrfToken } = reply.json()
    return { ...user, headers: { origin, 'x-livecast-request': '1', cookie: reply.headers['set-cookie'].split(';')[0], 'x-csrf-token': csrfToken } }
  }
  const admin = await user('factory-admin'), a = await user('factory-a'), b = await user('factory-b')
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.id])
  })
  await app.close()
  let state = { devices: [], bindings: {} }
  const requests = []
  const vendorRobotFetch = async (url, options) => {
    requests.push([url, options.method])
    if (!state) throw new Error('unreachable')
    return Response.json(state)
  }
  const inventory = [{ deviceId: nativeId, tenantId: a.tenantId, name: 'Gateway Robot', deviceCode: deviceCode(nativeId),
    tokenHash: createHash('sha256').update('factory-test-native-robot-token').digest('hex') }]
  const extensionRoutes = playback ? server => registerRobotDevices(server, { ...playback, inventory,
    vendorRobotStateUrl: vendorUrl, vendorRobotFetch }) : createExtensions({ vault: createVault(randomBytes(32)),
    robotInventory: inventory, vendorRobotStateUrl: vendorUrl, vendorRobotFetch })
  app = await buildApp({ database, origin, extensionRoutes })
  t.after(async () => { await app.close(); await database.close() })
  const call = (who, method, url, payload) => app.inject({ method, url, headers: who.headers, payload })
  async function room(who, name) {
    const reply = await call(who, 'POST', '/api/v1/rooms', { name })
    assert.equal(reply.statusCode, 201, reply.body)
    return reply.json().room.id
  }
  async function provisionNative(tenantId) {
    await app.close()
    inventory.push({ tenantId, deviceId: full, name: 'Provisioned board',
      tokenHash: createHash('sha256').update(overlapToken).digest('hex') })
    app = await buildApp({ database, origin, extensionRoutes })
    return app
  }
  return { admin, a, b, call, room, database, requests, provisionNative, state(value) { state = value } }
}

test('admin lookup without rooms, offline registration, refresh reconciliation, outage and ownership-preserving unlink', async t => {
  const x = await setup(t)
  const lookup = who => x.call(who, 'POST', '/api/v1/admin/devices/lookup', { deviceCode: code })
  const read = who => x.call(who, 'GET', '/api/v1/devices')
  assert.equal((await lookup(x.a)).statusCode, 403)
  assert.equal((await lookup(x.admin)).json().matchStatus, 'pending')
  const r1 = await x.room(x.a, 'Room A'), r2 = await x.room(x.a, 'Room B'), other = await x.room(x.b, 'Other')
  const put = (who, tenant, room, payload) => x.call(who, 'PUT', '/api/v1/admin/customers/' + tenant + '/sets/' + room + '/device', payload)
  const own = (who, room, payload) => x.call(who, 'PUT', '/api/v1/rooms/' + room + '/device', payload)
  assert.equal((await own(x.a, r1, { deviceCode: code })).statusCode, 404)
  assert.equal((await put(x.b, x.a.tenantId, r1, { deviceCode: code })).statusCode, 403)
  const pending = await put(x.admin, x.a.tenantId, r1, { deviceCode: code })
  assert.equal(pending.statusCode, 200, pending.body)
  assert.deepEqual([pending.json().device.matchStatus, pending.json().device.deviceId], ['pending', null])
  assert.equal((await own(x.a, r2, { deviceId: full, rebind: true })).statusCode, 404)
  assert.equal((await put(x.admin, x.b.tenantId, other, { deviceId: full })).statusCode, 409)
  const playback = await x.call(x.a, 'POST', '/api/v1/rooms/' + r1 + '/playback', { source: 'stationary' })
  assert.equal(playback.statusCode, 409, playback.body)
  assert.match(playback.body, /仅支持查看连接状态/)
  const binding = { device_id: full, room_id: 'upstream-private-room', token: 'upstream-private-token' }
  x.state({ devices: [], bindings: { 'LC-C300-0004': { device_id: 'C3000004' }, [code]: binding } })
  const legacy = await x.call(x.admin, 'POST', '/api/v1/admin/devices/lookup', { deviceCode: 'LC-C300-0004' })
  assert.deepEqual([legacy.json().vendorSource, legacy.json().matchStatus, legacy.json().deviceId], ['available', 'pending', null])
  const historical = await read(x.a)
  const matched = historical.json().devices.find(device => device.source === 'vendor')
  assert.deepEqual([matched.deviceId, matched.online, matched.matchStatus, matched.roomId], [full, false, 'matched', r1])
  assert.doesNotMatch(historical.body, /upstream-private/)
  assert.equal((await lookup(x.admin)).json().online, false)
  x.state({ devices: [{ ...binding, device_code: code }], bindings: { [code]: binding } })
  assert.equal((await read(x.a)).json().devices.find(device => device.source === 'vendor').online, true)
  assert.equal((await own(x.a, r2, { deviceId: full })).statusCode, 409)
  assert.equal((await own(x.a, r2, { deviceId: full, rebind: true })).statusCode, 200)
  const count = async () => (await x.database.withTenant(x.a.tenantId, tx => tx.query(
    "SELECT count(*)::int AS n FROM security_audit_events WHERE tenant_id=$1 AND target_id=$2 AND event_type='configuration.updated'", [x.a.tenantId, r2]))).rows[0].n
  const before = await count()
  assert.equal((await own(x.a, r2, { deviceId: full })).statusCode, 200)
  assert.equal(await count(), before)
  x.state(null)
  const outage = (await read(x.a)).json()
  assert.equal(outage.vendorSource, 'unavailable')
  assert.equal(outage.devices.find(device => device.source === 'vendor').online, null)
  assert.equal((await x.call(x.a, 'DELETE', '/api/v1/rooms/' + r2 + '/device')).statusCode, 200)
  assert.equal((await read(x.a)).json().devices.find(device => device.source === 'vendor').roomId, null)
  assert.equal((await put(x.admin, x.b.tenantId, other, { deviceId: full, rebind: true })).statusCode, 409)
  assert.deepEqual((await read(x.b)).json().devices, [])
  assert.equal((await x.call(x.b, 'GET', '/api/v1/admin/customers/' + x.a.tenantId + '/devices')).statusCode, 403)
  assert.ok(x.requests.every(([url, method]) => url === vendorUrl && method === 'GET'))
})

test('ambiguous code requires an explicit full ID, native and vendor share one room slot, parallel cross-tenant claims cannot both succeed', async t => {
  const x = await setup(t)
  const a = await x.room(x.a, 'Customer A'), b = await x.room(x.b, 'Customer B'), own = await x.room(x.admin, 'Staff room')
  const put = (tenant, room, payload) => x.call(x.admin, 'PUT', '/api/v1/admin/customers/' + tenant + '/sets/' + room + '/device', payload)
  assert.equal((await x.call(x.admin, 'PUT', '/api/v1/rooms/' + own + '/device', { deviceCode: code })).statusCode, 200)
  const second = 'BEEFA3A890DC'
  x.state({ devices: [{ device_id: second, device_code: code }], bindings: { [code]: { device_id: full } } })
  assert.equal((await x.call(x.admin, 'GET', '/api/v1/devices')).json().devices[0].matchStatus, 'ambiguous')
  assert.equal((await x.call(x.admin, 'POST', '/api/v1/admin/devices/lookup', { deviceCode: code })).json().matchStatus, 'ambiguous')
  assert.equal((await x.call(x.admin, 'PUT', '/api/v1/rooms/' + own + '/device', { deviceCode: code })).statusCode, 409)
  const exact = await x.call(x.admin, 'PUT', '/api/v1/rooms/' + own + '/device', { deviceId: full })
  assert.equal(exact.statusCode, 200, exact.body)
  assert.equal(exact.json().device.online, false)
  const race = await Promise.all([put(x.a.tenantId, a, { deviceId: second }), put(x.b.tenantId, b, { deviceId: second })])
  assert.deepEqual(race.map(reply => reply.statusCode).sort(), [200,409])
  assert.equal((await put(x.b.tenantId, b, { deviceId: nativeId, rebind: true })).statusCode, 409)
  const vendor = 'F00DAABBCCDD'
  const vendorBinding = await put(x.a.tenantId, a, { deviceId: vendor, rebind: true })
  assert.equal(vendorBinding.statusCode, 200, vendorBinding.body)
  assert.equal(vendorBinding.json().device.matchStatus, 'pending')
  assert.equal((await put(x.a.tenantId, a, { deviceId: nativeId })).statusCode, 409)
  assert.equal((await put(x.a.tenantId, a, { deviceId: nativeId, rebind: true })).statusCode, 200)
  const rows = (await x.call(x.admin, 'GET', '/api/v1/admin/customers/' + x.a.tenantId + '/devices')).json().devices
  assert.deepEqual(rows.filter(device => device.roomId === a).map(device => device.deviceId), [nativeId])
  assert.equal(rows.find(device => device.deviceId === vendor).roomId, null)
})

test('private inventory in another tenant keeps a matched vendor assignment in conflict', async t => {
  const x = await setup(t, {})
  const room = await x.room(x.a, 'Existing vendor room')
  x.state({ devices: [{ device_id: full, device_code: code }], bindings: {} })
  const bind = () => x.call(x.admin, 'PUT', '/api/v1/admin/customers/' + x.a.tenantId + '/sets/' + room + '/device', { deviceId: full })
  assert.equal((await bind()).json().device.matchStatus, 'matched')
  const app = await x.provisionNative(x.b.tenantId)
  const { ws, ack, points } = await nativeHello(app)
  assert.deepEqual([ack.bound, ack.room_id, points.room_id, points.points], [false, null, null, []])
  ws.terminate()
  const board = (await x.call(x.a, 'GET', '/api/v1/devices')).json().devices.find(device => device.deviceId === full)
  assert.deepEqual([board.matchStatus, board.playbackAvailable], ['conflict', false])
  assert.equal((await bind()).statusCode, 409)
  assert.equal((await x.call(x.a, 'GET', '/api/v1/rooms/' + room + '/playback')).json().device, null)
})

test('an unconfirmed full vendor ID cannot supply a room to an authenticated native hello', async t => {
  const x = await setup(t, {})
  const room = await x.room(x.a, 'Unconfirmed vendor board')
  const result = await x.call(x.admin, 'PUT', '/api/v1/admin/customers/' + x.a.tenantId + '/sets/' + room + '/device', { deviceId: full })
  assert.equal(result.json().device.matchStatus, 'pending')
  const app = await x.provisionNative(x.a.tenantId)
  const { ws, ack, points } = await nativeHello(app)
  assert.deepEqual([ack.bound, ack.room_id, points.room_id, points.points], [false, null, null, []])
  ws.terminate()
})

test('matched assignment plays over the vendor bridge until the authenticated native board connects', async t => {
  const dir = await mkdtemp('/tmp/livecast-vendor-')
  const socket = join(dir, 'playback.sock')
  let sessionId = 'first-session'
  const events = [], commands = []
  const bridge = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://unix')
    if (url.pathname === '/v1/state') {
      const after = url.searchParams.get('after')
      return res.end(JSON.stringify({ devices: [{ deviceId: full, sessionId }], cursor: events.length,
        events: after === null ? [] : events.slice(Number(after)) }))
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    commands.push({ path: url.pathname, ...JSON.parse(Buffer.concat(chunks)) })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolve, reject) => bridge.once('error', reject).listen(socket, resolve))
  t.after(async () => { await new Promise(resolve => bridge.close(resolve)); await rmdir(dir) })
  let lookaheadError
  const blocks = []
  const x = await setup(t, { vendorPlaybackSocket: socket, prepareAudio: async input => {
    if (input.source !== 'stationary') return { url: 'https://media.example/barrage.mp3', durationMs: 900 }
    const block = String(input.iteration)
    blocks.push({ block, speculative: !!input.speculative })
    if (lookaheadError && input.speculative) {
      const error = lookaheadError
      lookaheadError = null
      throw error
    }
    return { url: `https://media.example/${block}.mp3`, deviceUrl: `https://media.example/device-${block}.mp3`, durationMs: 900, route: 'tts',
      stationaryPlan: input.stationaryPlan || { text: 'One. Two.', sentences: ['One. Two.'], fingerprint: 'same-program' },
      validateForPlayback() { assert.ok(input.isCurrent()); input.signal.throwIfAborted() } }
  } })
  const room = await x.room(x.a, 'Vendor room'), other = await x.room(x.a, 'Other room')
  const path = '/api/v1/rooms/' + room
  const post = (payload, who = x.a) => x.call(who, 'POST', path + '/playback', payload)
  const status = async () => (await x.call(x.a, 'GET', path + '/playback')).json()
  const bind = (roomId, payload) => x.call(x.admin, 'PUT', '/api/v1/admin/customers/' + x.a.tenantId + '/sets/' + roomId + '/device', payload)
  const receipt = (type, command, override) => events.push({ type, deviceId: full, sessionId, streamId: command.streamId,
    ...(type === 'audio_finished' && { reason: 'completed' }), ...override })
  async function until(predicate) {
    for (let i = 0; i < 80; i++) {
      if (predicate(await status())) return
      await delay(20)
    }
    assert.fail('Timed out waiting for playback state')
  }
  assert.equal((await bind(room, { deviceId: full })).json().device.matchStatus, 'pending')
  assert.equal((await post({ source: 'stationary' })).statusCode, 409)
  x.state({ devices: [], bindings: { [code]: { device_id: full } } })
  const devices = (await x.call(x.a, 'GET', '/api/v1/devices')).json().devices
  const assigned = devices.find(device => device.deviceId === full)
  assert.deepEqual([assigned.online, assigned.playbackAvailable], [false, true])
  const app = await x.provisionNative(x.a.tenantId)
  const overlap = (await x.call(x.a, 'GET', '/api/v1/devices')).json().devices.filter(device => device.deviceId === full)
  assert.deepEqual(overlap.map(device => [device.source, device.roomId, device.playbackAvailable]), [['vendor', room, true]])
  assert.equal((await bind(room, { deviceId: full })).json().device.source, 'vendor')
  assert.equal((await post({ source: 'stationary' }, x.b)).statusCode, 404)
  assert.equal(commands.length, 0)
  const silent = await post({ source: 'stationary', loop: true })
  assert.equal(silent.statusCode, 200, silent.body)
  const silentCommand = commands[0]
  receipt('audio_finished', silentCommand, { playedMs: 0 })
  receipt('audio_finished', silentCommand, { playedMs: 900 })
  await until(s => s.playback.status === 'failed')
  const failed = await status()
  assert.equal(failed.stationaryEnabled, false)
  assert.equal(failed.playback.status, 'failed')
  assert.equal(failed.playback.error, 'ROBOT_ZERO_PLAYED')
  assert.match(failed.playback.detail, /0 毫秒/)
  assert.equal(failed.playback.diagnostics.audioStarted, false)
  assert.equal(commands.length, 1)
  blocks.length = 0
  lookaheadError = new Error('ROBOT_AUDIO_REWRITE_REJECTED')
  const rejected = await post({ source: 'stationary', loop: true })
  assert.equal(rejected.statusCode, 200, rejected.body)
  receipt('audio_finished', commands.at(-1), { playedMs: 900 })
  await until(s => !s.stationaryEnabled && s.playback.failureStage === 'rewrite')
  assert.deepEqual(blocks.filter(entry => entry.block === '2').map(entry => entry.speculative), [true])
  assert.match((await status()).playback.detail, /改写未生成可播讲解/)
  const beforeRestart = commands.length
  blocks.length = 0
  lookaheadError = new Error('ROBOT_AUDIO_TEMPORARILY_UNAVAILABLE')
  const start = await post({ source: 'stationary', loop: true })
  assert.equal(start.statusCode, 200, start.body)
  const first = commands.at(-1)
  assert.deepEqual([first.path, first.deviceId, first.sessionId, first.streamId, first.durationMs],
    ['/v1/play', full, sessionId, start.json().playback.streamId, 900])
  receipt('audio_finished', first, { sessionId: 'stale-session' })
  receipt('audio_finished', first, { replay: true })
  receipt('audio_finished', first, { streamId: 'stale-stream' })
  assert.equal((await status()).playback.status, 'dispatched')
  receipt('audio_started', first)
  await until(s => s.playback.status === 'playing')
  receipt('audio_finished', first, { playedMs: 900 })
  receipt('audio_finished', first, { playedMs: 900 })
  await until(s => s.playback.status === 'dispatched' && s.playback.streamId !== first.streamId)
  const nextBlock = commands.at(-1)
  assert.equal(nextBlock.url, 'https://media.example/2.mp3')
  assert.deepEqual(blocks.filter(entry => entry.block === '2').map(entry => entry.speculative), [true, false])
  receipt('audio_finished', nextBlock, { playedMs: 900 })
  await until(s => s.playback.status === 'dispatched' && s.playback.streamId !== nextBlock.streamId)
  const nextRound = commands.at(-1)
  assert.deepEqual(commands.slice(beforeRestart).map(cmd => cmd.url), ['https://media.example/1.mp3',
    'https://media.example/2.mp3', 'https://media.example/3.mp3'])
  assert.equal(new Set([first.streamId, nextBlock.streamId, nextRound.streamId]).size, 3)
  const barrage = post({ source: 'barrage', text: '哪里可以体验？' }).then(reply => reply)
  await until(s => s.pendingBarrage === 'waiting-for-boundary')
  receipt('audio_finished', nextRound, { playedMs: 900 })
  await until(s => s.playback.source === 'barrage' && s.playback.status === 'dispatched')
  assert.equal((await barrage).statusCode, 200)
  const second = commands.at(-1)
  assert.equal(second.pointId, 'barrage')
  const moved = await bind(other, { deviceId: full, rebind: true })
  assert.equal(moved.statusCode, 200, moved.body)
  assert.deepEqual(commands.at(-1), { path: '/v1/stop', deviceId: full, sessionId, streamId: second.streamId })
  assert.equal((await status()).device, null)
  assert.equal((await post({ source: 'stationary' })).statusCode, 409)
  const otherPath = '/api/v1/rooms/' + other + '/playback'
  const current = await x.call(x.a, 'POST', otherPath, { source: 'stationary' })
  assert.equal(current.statusCode, 200, current.body)
  sessionId = 'replacement-session'
  receipt('audio_finished', commands.at(-1), { sessionId: 'first-session' })
  const replacement = (await x.call(x.a, 'GET', otherPath)).json()
  assert.deepEqual([replacement.device.online, replacement.stationaryEnabled, replacement.playback.status], [true, false, 'unknown'])
  const before = commands.length
  await x.call(x.a, 'POST', otherPath + '/stop', {})
  assert.equal(commands.length, before, 'stale stop must never be sent to the replacement session')
  const vendorPlay = await x.call(x.a, 'POST', otherPath, { source: 'stationary' })
  assert.equal(vendorPlay.statusCode, 200, vendorPlay.body)
  const cutover = await nativeHello(app)
  assert.deepEqual([cutover.ack.bound, cutover.ack.room_id, cutover.points.room_id], [true, other, other])
  await until(() => commands.at(-1).path === '/v1/stop')
  assert.equal(commands.at(-1).streamId, vendorPlay.json().playback.streamId)
  const cutoverCommands = commands.length
  const listed = (await x.call(x.a, 'GET', '/api/v1/devices')).json().devices.filter(device => device.deviceId === full)
  assert.deepEqual(listed.map(device => [device.source, device.online, device.roomId, device.playbackAvailable]), [['native', true, other, true]])
  assert.equal((await x.call(x.a, 'GET', otherPath)).json().device.source, 'native')
  assert.equal((await bind(other, { deviceId: full })).json().device.source, 'native')
  const nativePlay = await x.call(x.a, 'POST', otherPath, { source: 'stationary', loop: false })
  assert.equal(nativePlay.statusCode, 200, nativePlay.body)
  await until(() => cutover.messages.some(message => message.type === 'play_audio' && message.stream_id === nativePlay.json().playback.streamId))
  receipt('audio_finished', { streamId: nativePlay.json().playback.streamId }, { playedMs: 900 })
  sessionId = 'unused-vendor-session'
  await x.call(x.a, 'GET', '/api/v1/devices')
  assert.equal((await x.call(x.a, 'GET', otherPath)).json().playback.status, 'dispatched')
  assert.equal(commands.length, cutoverCommands)
  assert.equal((await bind(room, { deviceId: full })).statusCode, 409)
  assert.equal((await bind(room, { deviceId: full, rebind: true })).json().device.source, 'native')
  await until(() => cutover.messages.some(message => message.type === 'points_sync' && message.room_id === room))
  assert.equal((await x.call(x.a, 'GET', otherPath)).json().device, null)
  assert.equal((await x.call(x.a, 'DELETE', path + '/device')).statusCode, 200)
  await until(() => cutover.messages.some(message => message.type === 'hello_ack' && !message.bound))
  const cutoverClosed = once(cutover.ws, 'close')
  cutover.ws.close()
  await cutoverClosed
})

test('releasing a vendor assignment frees the board for a different tenant', async t => {
  const x = await setup(t)
  const roomA = await x.room(x.a, 'Holder'), roomB = await x.room(x.b, 'Receiver')
  x.state({ devices: [{ device_id: full, device_code: code }], bindings: {} })
  const put = (who, tenant, room, payload) => x.call(who, 'PUT', '/api/v1/admin/customers/' + tenant + '/sets/' + room + '/device', payload)
  const release = (who, tenant, payload) => x.call(who, 'POST', '/api/v1/admin/customers/' + tenant + '/devices/release', payload)

  assert.equal((await put(x.admin, x.a.tenantId, roomA, { deviceCode: code })).statusCode, 200)
  const listed = (await x.call(x.admin, 'GET', '/api/v1/admin/customers/' + x.a.tenantId + '/devices')).json()
  assert.equal(listed.devices.find(device => device.source === 'vendor')?.deviceId, full)

  assert.equal((await release(x.a, x.a.tenantId, { deviceId: code })).statusCode, 403)
  assert.equal((await release(x.admin, x.a.tenantId, { deviceId: 'NOPE' })).statusCode, 400)
  assert.equal((await release(x.admin, x.b.tenantId, { deviceId: code })).json().released, false)

  const result = await release(x.admin, x.a.tenantId, { deviceId: code, reason: '转让' })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.json(), { released: true, deviceId: full, deviceCode: code })
  assert.equal(result.headers['cache-control'], 'no-store')

  const after = (await x.call(x.admin, 'GET', '/api/v1/admin/customers/' + x.a.tenantId + '/devices')).json()
  assert.equal(after.devices.some(device => device.deviceId === full), false,
    'the board no longer belongs to the old tenant')
  const tombstone = await x.database.withTenant(x.a.tenantId, tx => tx.query(
    'SELECT device_id,released_by,reason FROM released_vendor_devices'))
  assert.equal(tombstone.rows.length, 1)
  assert.deepEqual([tombstone.rows[0].device_id, tombstone.rows[0].released_by, tombstone.rows[0].reason],
    [full, x.admin.id, '转让'])

  assert.equal((await release(x.admin, x.a.tenantId, { deviceId: code })).json().released, false, 'idempotent')
  assert.equal((await put(x.admin, x.b.tenantId, roomB, { deviceId: full })).statusCode, 200,
    'the released board can be assigned to another tenant')
})

test('ambiguous short code cannot release an arbitrary vendor board', async t => {
  const x = await setup(t)
  const roomA = await x.room(x.a, 'Holder')
  const another = 'BEEFA3A890DC'
  x.state({ devices: [{ device_id: full, device_code: code }, { device_id: another, device_code: code }], bindings: {} })
  assert.equal((await x.call(x.admin, 'PUT', '/api/v1/admin/customers/' + x.a.tenantId + '/sets/' + roomA + '/device', { deviceId: full })).statusCode, 200)
  const secondRoom = await x.room(x.a, 'Holder 2')
  assert.equal((await x.call(x.admin, 'PUT', '/api/v1/admin/customers/' + x.a.tenantId + '/sets/' + secondRoom + '/device', { deviceId: another })).statusCode, 200)
  const ambiguous = await x.call(x.admin, 'POST', '/api/v1/admin/customers/' + x.a.tenantId + '/devices/release', { deviceId: code })
  assert.equal(ambiguous.statusCode, 409)
  assert.match(ambiguous.body, /完整 12 位编号/)
  const exact = await x.call(x.admin, 'POST', '/api/v1/admin/customers/' + x.a.tenantId + '/devices/release', { deviceId: full })
  assert.equal(exact.statusCode, 200)
  assert.equal(exact.json().deviceId, full)
})
