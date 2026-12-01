import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createDirectLegacyRuntime, parseDirectLegacyConfig } from '../server/runtime/direct-legacy-runtime.js'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ROOM = '22222222-2222-4222-8222-222222222222'
const DEVICE = 'AABBCCDDEEFF'

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.readyState = 1
    this.bufferedAmount = 0
    this.sent = []
  }

  send(message, callback) {
    this.sent.push(message)
    callback?.(null)
  }

  terminate() {
    this.readyState = 3
    this.emit('close')
  }
}

function config() {
  return parseDirectLegacyConfig([{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: 'ws://127.0.0.1:18765/robot' }])
}

test('direct legacy config rejects browser-style device credentials and cross-tenant rows', () => {
  assert.throws(() => parseDirectLegacyConfig([{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: 'wss://user:pass@example.invalid/robot' }]))
  assert.throws(() => parseDirectLegacyConfig([{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE }]))
  const parsed = config()
  assert.equal(parsed[0].deviceId, DEVICE)
  assert.equal(parsed[0].url, 'ws://127.0.0.1:18765/robot')
})

test('direct runtime stays offline with no socket and ignores another tenant', async () => {
  const runtime = await createDirectLegacyRuntime({}, {
    config: config(),
    prepareAudio: async () => { throw new Error('unexpected audio') },
    WebSocketImpl: class { constructor() { throw new Error('unexpected connect') } },
    reconnectMs: 100000,
  })
  const context = { tenantId: TENANT, roomId: ROOM, deviceId: DEVICE }
  assert.deepEqual(runtime.legacyStatus(context), { online: false, sessionId: null })
  assert.deepEqual(runtime.legacyStatus({ ...context, tenantId: '33333333-3333-4333-8333-333333333333' }),
    { online: false, sessionId: null })
  await assert.rejects(() => runtime.legacyCommand({ ...context, message: { command_id: 'c1', action: 'get_map_list' } }))
  await runtime.close()
})

test('direct runtime syncs database URLs without replacing unchanged links', async () => {
  const sockets = []
  class FakeSocket extends EventEmitter {
    constructor(url) {
      super()
      this.url = url
      this.readyState = 1
      this.bufferedAmount = 0
      sockets.push(this)
    }
    send(message, callback) { callback?.(null) }
    terminate() { this.readyState = 3; this.emit('close') }
  }
  let rows = config()
  const runtime = await createDirectLegacyRuntime({}, {
    loadConfig: async () => rows,
    prepareAudio: async () => { throw new Error('unexpected audio') },
    WebSocketImpl: FakeSocket,
    reconnectMs: 100000,
  })
  assert.equal(runtime.entries.size, 1)
  const first = [...runtime.entries.values()][0]
  await runtime.sync()
  assert.equal([...runtime.entries.values()][0], first)
  rows = [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: 'https://example.invalid' }]
  const afterInvalid = await runtime.sync()
  assert.equal(afterInvalid.robots, 0)
  assert.equal(runtime.entries.size, 0)
  await runtime.close()
})

test('direct runtime reports old-app connection health from real heartbeats only', async t => {
  let clock = 1_000_000
  const sockets = []
  const app = { legacyTourRuntime: { handleLegacyEvent: () => {} } }
  const runtime = await createDirectLegacyRuntime(app, {
    config: config(),
    prepareAudio: async () => { throw new Error('unexpected audio') },
    WebSocketImpl: class extends EventEmitter {
      constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; this.sent = []; sockets.push(this) }
      send(message, callback) { this.sent.push(message); callback?.(null) }
      terminate() { this.readyState = 3; this.emit('close') }
    },
    reconnectMs: 100000,
    now: () => clock,
  })
  const context = { tenantId: TENANT, roomId: ROOM, deviceId: DEVICE }

  const offline = runtime.connectionStatus(context)
  assert.equal(offline.online, false)
  assert.equal(offline.heartbeatFresh, false)
  assert.equal(offline.heartbeatAgeMs, null)
  assert.equal(offline.state, 'UNKNOWN')

  const socket = sockets[0]
  socket.emit('open')
  const noHeartbeat = runtime.connectionStatus(context)
  assert.equal(noHeartbeat.online, true)
  assert.equal(noHeartbeat.heartbeatFresh, false)
  assert.equal(noHeartbeat.mapName, null)

  const waiting = runtime.waitForConnection(context, { timeoutMs: 0 })
  assert.equal((await waiting).ok, false)
  assert.match((await waiting).reason, /心跳/)
  assert.deepEqual(socket.sent, [], 'health checks must never write to the robot socket')

  socket.emit('message', Buffer.from(JSON.stringify({
    system: { status: 'ready', battery: 88 },
    map: { name: 'F1', status: 'ready' },
    task: { path_file: 'P1', goal_id: 7, goal_status: 'idle', object_status: 'aligned' },
  })))
  const fresh = runtime.connectionStatus(context)
  assert.equal(fresh.online, true)
  assert.equal(fresh.heartbeatFresh, true)
  assert.equal(fresh.state, 'READY')
  assert.equal(fresh.mapName, 'F1')
  assert.equal(fresh.mapStatus, 'ready')
  assert.equal(fresh.battery, 88)
  assert.equal(fresh.pathName, 'P1')
  assert.equal(fresh.goalId, 7)
  assert.equal(fresh.goalStatus, 'idle')
  assert.equal(fresh.objectStatus, 'aligned')
  assert.equal(fresh.heartbeatAgeMs, 0)

  clock += 11_000
  const stale = runtime.connectionStatus(context)
  assert.equal(stale.online, true)
  assert.equal(stale.heartbeatFresh, false)
  assert.equal(stale.heartbeatAgeMs, 11_000)

  const recovered = runtime.waitForConnection(context, { timeoutMs: 2_000 })
  const timer = setTimeout(() => {
    socket.emit('message', Buffer.from(JSON.stringify({ system: { status: 'ready', battery: 80 }, map: { name: 'F1', status: 'ready' }, task: {} })))
  }, 40)
  t.after(() => clearTimeout(timer))
  const result = await recovered
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.status.heartbeatFresh, true)
  assert.deepEqual(socket.sent, [], 'health checks must never write to the robot socket')
  await runtime.close()
})

test('direct runtime forwards old frames and sends original wire commands', async () => {
  const events = []
  const sockets = []
  const app = { legacyTourRuntime: { handleLegacyEvent: input => events.push(input.event) } }
  const runtime = await createDirectLegacyRuntime(app, {
    config: config(),
    prepareAudio: async () => { throw new Error('unexpected audio') },
    WebSocketImpl: class extends EventEmitter {
      constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; this.sent = []; sockets.push(this) }
      send(message, callback) { this.sent.push(message); callback?.(null) }
      terminate() { this.readyState = 3; this.emit('close') }
    },
    reconnectMs: 100000,
  })
  const socket = sockets[0]
  socket.emit('open')
  const context = { tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, sessionId: runtime.legacyStatus({ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE }).sessionId }
  assert.equal(runtime.legacyStatus(context).online, true)

  socket.emit('message', Buffer.from(JSON.stringify({ system: { status: 'ready' }, map: { name: 'F1', status: 'ready' }, task: {} })))
  assert.equal(events[0].type, 'robot_state')
  assert.equal(events[0].map_name, 'F1')

  await runtime.legacyCommand({ ...context, message: { command_id: 'cmd-1', action: 'set_goal', map_name: 'F1', path_name: 'P1', goal_id: 7, goal_object: null } })
  assert.deepEqual(JSON.parse(socket.sent[0]), { set_goal: { path_name: 'P1', goal_id: 7, goal_object: null } })

  socket.emit('message', Buffer.from(JSON.stringify({ robot_goal: { path_file: 'P1', goal_id: 7, goal_check: true } })))
  assert.ok(events.some(event => event.type === 'goal_ack'))
  socket.emit('message', Buffer.from(JSON.stringify({ system: { status: 'ready' }, map: { name: 'F1', status: 'ready' }, task: { path_file: 'P1', goal_id: 7, goal_status: 'done' } })))
  assert.ok(events.some(event => event.type === 'arrived'))
  await runtime.close()
})
